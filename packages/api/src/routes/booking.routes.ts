import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../utils/prisma.js';
import { validate } from '../middleware/validate.js';
import { authenticate, AuthRequest, isManager, requireManager } from '../middleware/auth.js';
import { getAvailableSlots } from '../services/availability.service.js';
import {
  sendBookingConfirmation,
  sendBookingNotification,
  sendBookingCancellation,
  sendBookingUpdate,
} from '../services/email.service.js';
import { syncBookingToGoogle } from '../services/calendar.service.js';
import { verifyManageToken } from '../utils/manageToken.js';
import { resolvePricing, pricingForBooking, bookingPriceFrom, loadOverrideMap } from '../utils/pricing.js';
import { today, weekRange, monthRange, isoWeekNumber, monthLabel } from '../utils/dates.js';
import crypto from 'crypto';

const router = Router();

/** Afspraken die doorgaan of doorgingen. Geannuleerd en niet-verschenen tellen niet mee. */
const COUNTED_STATUSES = ['pending', 'confirmed', 'completed'] as const;

function timeToMinutes(time: string): number {
  const [h, m] = time.split(':').map(Number);
  return h * 60 + m;
}

function minutesToTime(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${h.toString().padStart(2, '0')}:${m.toString().padStart(2, '0')}`;
}

// Normaliseer contactgegevens zodat dedup ook near-duplicates (hoofdletters, spaties, +31) pakt
function normEmail(email?: string | null): string {
  return (email || '').trim().toLowerCase();
}
function normPhone(phone?: string | null): string | null {
  if (!phone) return null;
  let p = phone.replace(/[\s\-()]/g, '');
  if (p.startsWith('+31')) p = '0' + p.slice(3);
  else if (p.startsWith('0031')) p = '0' + p.slice(4);
  p = p.replace(/[^\d]/g, '');
  return p || null;
}

// Vind bestaande klant of maak een nieuwe aan - kogelvrij tegen dubbele klikken (races),
// hoofdletter-/spatieverschillen en bestaande dubbele records. Geeft NOOIT een P2002 ("Dit
// record bestaat al") meer terug: bij een botsing wordt de bestaande klant opgehaald en gebruikt.
async function findOrCreateCustomer(
  salonId: string,
  input: { name: string; email: string; phone?: string }
) {
  const email = normEmail(input.email);
  const phone = normPhone(input.phone);
  const name = (input.name || '').trim();

  const findExisting = () => {
    const or: any[] = [];
    if (email) or.push({ email: { equals: email, mode: 'insensitive' } });
    if (phone) or.push({ phone });
    if (or.length === 0) return Promise.resolve(null);
    return prisma.customer.findFirst({ where: { salonId, OR: or } });
  };

  const existing = await findExisting();
  if (existing) {
    // Werk naam bij + vul ONTBREKENDE contactgegevens aan (niet overschrijven -> geen botsing)
    return prisma.customer.update({
      where: { id: existing.id },
      data: {
        name: name || existing.name,
        email: existing.email || email,
        phone: existing.phone || phone,
      },
    });
  }

  // Nieuwe klant: nummer op basis van het HOOGSTE bestaande nummer (niet de laatst aangemaakte)
  const nameParts = name.split(/\s+/);
  const firstName = nameParts[0] || '';
  const lastName = nameParts.slice(1).join(' ') || '';

  // Hoogste bestaande nummer bepalen: negeer NULLs en parse als getal
  // (string-sortering + NULLS-first zou een te laag nummer geven -> botsingen)
  const numbered = await prisma.customer.findMany({
    where: { salonId, customerNumber: { not: null } },
    select: { customerNumber: true },
  });
  const maxNum = numbered.reduce((mx, c) => {
    const n = parseInt((c.customerNumber || '').replace(/\D/g, '')) || 0;
    return n > mx ? n : mx;
  }, 0);

  for (let attempt = 0; attempt < 10; attempt++) {
    const customerNumber = `C${String(maxNum + 1 + attempt).padStart(6, '0')}`;
    try {
      return await prisma.customer.create({
        data: { salonId, customerNumber, firstName, lastName, name, email, phone },
      });
    } catch (e: any) {
      if (e?.code !== 'P2002') throw e;
      const target = (e.meta?.target as string[] | undefined) || [];
      // Botst op email/phone -> klant bestaat al (race of dedup-miss): haal op en gebruik die
      if (target.includes('email') || target.includes('phone')) {
        const found = await findExisting();
        if (found) return found;
      }
      // Anders botst customerNumber -> volgende iteratie probeert het volgende nummer
    }
  }
  throw new Error('Kon geen klant aanmaken na meerdere pogingen');
}

const createBookingSchema = z.object({
  salonId: z.string().uuid(),
  serviceId: z.string().uuid(),
  employeeId: z.string().uuid().optional(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  startTime: z.string().regex(/^\d{2}:\d{2}$/),
  customerName: z.string().min(2),
  customerEmail: z.string().email(),
  customerPhone: z.string().optional(),
  notes: z.string().optional(),
  privateNotes: z.string().optional(),
});

const updateBookingSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  startTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  employeeId: z.string().uuid().optional(),
  notes: z.string().optional(),
  privateNotes: z.string().optional(),
});

const recurringBookingSchema = z.object({
  salonId: z.string().uuid(),
  serviceId: z.string().uuid(),
  employeeId: z.string().uuid(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  startTime: z.string().regex(/^\d{2}:\d{2}$/),
  customerName: z.string().min(2),
  customerEmail: z.string().email(),
  customerPhone: z.string().optional(),
  notes: z.string().optional(),
  privateNotes: z.string().optional(),
  recurring: z.object({
    frequency: z.enum(['weekly', 'biweekly', 'monthly']),
    days: z.array(z.number().min(0).max(6)).optional(),
    endAfter: z.number().int().min(1).max(520).optional(),
    endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  }),
});

async function buildEmailData(bookingId: string) {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    include: { employee: true, service: true, customer: true, salon: true },
  });
  if (!booking) return null;
  // Prijs/duur zoals vastgelegd bij het boeken (per medewerker); alleen oude boekingen
  // vallen terug op de override en daarna op de basisprijs van de dienst.
  const pricing = await pricingForBooking(booking);
  return {
    bookingId: booking.id,
    customerName: booking.customer.name,
    customerEmail: booking.customer.email,
    salonId: booking.salon.id,
    salonName: booking.salon.name,
    salonEmail: booking.salon.email,
    salonAddress: booking.salon.address,
    salonCity: booking.salon.city,
    salonPhone: booking.salon.phone,
    salonLogo: booking.salon.logoUrl,
    employeeName: booking.employee.name,
    serviceName: booking.service.name,
    serviceDuration: pricing.duration,
    date: booking.date,
    startTime: booking.startTime,
    endTime: booking.endTime,
    price: pricing.price,
    currency: booking.service.currency,
  };
}

// POST /api/bookings - Public endpoint
router.post('/', validate(createBookingSchema), async (req: Request, res: Response, next) => {
  try {
    const { salonId, serviceId, date, startTime, customerName, customerEmail, customerPhone, notes, privateNotes } = req.body;
    let { employeeId } = req.body;

    // Get service
    const service = await prisma.service.findUnique({ where: { id: serviceId } });
    if (!service || !service.isActive) {
      res.status(404).json({ success: false, error: 'Dienst niet gevonden' });
      return;
    }

    // If no employee specified, find one who is available
    if (!employeeId) {
      const slots = await getAvailableSlots({ salonId, serviceId, date });
      const matchingSlot = slots.find((s) => s.time === startTime && s.available);
      if (!matchingSlot || !matchingSlot.employeeId) {
        res.status(400).json({ success: false, error: 'Geen beschikbare medewerker voor dit tijdstip' });
        return;
      }
      employeeId = matchingSlot.employeeId;
    } else {
      // Verify the slot is available for the specified employee
      const slots = await getAvailableSlots({ salonId, serviceId, employeeId, date });
      const isAvailable = slots.some((s) => s.time === startTime && s.available);
      if (!isAvailable) {
        res.status(400).json({ success: false, error: 'Dit tijdstip is niet meer beschikbaar' });
        return;
      }
    }

    // Prijs + duur van DEZE medewerker vastleggen op de boeking
    const pricing = await resolvePricing(employeeId, serviceId, service);
    const endTime = minutesToTime(timeToMinutes(startTime) + pricing.duration);

    // Vind of maak de klant aan - kogelvrij tegen dubbele klikken, hoofdletters en races
    const customer = await findOrCreateCustomer(salonId, {
      name: customerName,
      email: customerEmail,
      phone: customerPhone,
    });

    // Create booking
    const booking = await prisma.booking.create({
      data: {
        salonId,
        employeeId,
        serviceId,
        customerId: customer.id,
        date,
        startTime,
        endTime,
        price: pricing.price,
        duration: pricing.duration,
        notes,
        privateNotes,
        status: 'confirmed',
      },
      include: { employee: true, service: true, customer: true, salon: true },
    });

    // Update customer stats
    await prisma.customer.update({
      where: { id: customer.id },
      data: {
        totalBookings: { increment: 1 },
        lastVisit: new Date(),
      },
    });

    // Send emails (non-blocking)
    const emailData = await buildEmailData(booking.id);
    if (emailData) {
      sendBookingConfirmation(emailData).catch(console.error);
      sendBookingNotification(emailData).catch(console.error);
    }

    // Sync to Google Calendar (non-blocking)
    syncBookingToGoogle(booking.id).catch(console.error);

    res.status(201).json({ success: true, data: booking });
  } catch (err) {
    next(err);
  }
});

// POST /api/bookings/recurring - Authenticated endpoint for recurring bookings
router.post('/recurring', authenticate, validate(recurringBookingSchema), async (req: AuthRequest, res: Response, next) => {
  try {
    const {
      salonId, serviceId, employeeId, date, startTime,
      customerName, customerEmail, customerPhone, notes, privateNotes,
      recurring,
    } = req.body;

    // Get service
    const service = await prisma.service.findUnique({ where: { id: serviceId } });
    if (!service || !service.isActive) {
      res.status(404).json({ success: false, error: 'Dienst niet gevonden' });
      return;
    }

    // Vind of maak de klant aan - kogelvrij tegen dubbele klikken, hoofdletters en races
    const customer = await findOrCreateCustomer(salonId, {
      name: customerName,
      email: customerEmail,
      phone: customerPhone,
    });

    // Generate dates based on recurring rule
    const dates: string[] = [];
    const startDate = new Date(date + 'T00:00:00');
    const maxOccurrences = recurring.endAfter || 52;
    const endDate = recurring.endDate ? new Date(recurring.endDate + 'T23:59:59') : null;

    let current = new Date(startDate);
    while (dates.length < maxOccurrences) {
      if (endDate && current > endDate) break;

      const dayOfWeek = current.getDay(); // 0=Sun, 1=Mon...
      const shouldInclude =
        !recurring.days || recurring.days.length === 0 || recurring.days.includes(dayOfWeek);

      if (shouldInclude) {
        const y = current.getFullYear();
        const mo = String(current.getMonth() + 1).padStart(2, '0');
        const d = String(current.getDate()).padStart(2, '0');
        dates.push(`${y}-${mo}-${d}`);
      }

      // Advance based on frequency
      if (recurring.frequency === 'weekly') {
        if (recurring.days && recurring.days.length > 0) {
          current.setDate(current.getDate() + 1);
          // If we've gone past the week, jump to next week start
        } else {
          current.setDate(current.getDate() + 7);
        }
      } else if (recurring.frequency === 'biweekly') {
        current.setDate(current.getDate() + 14);
      } else if (recurring.frequency === 'monthly') {
        current.setMonth(current.getMonth() + 1);
      }
    }

    const recurringGroupId = crypto.randomUUID();
    const pricing = await resolvePricing(employeeId, serviceId, service);
    const endTime = minutesToTime(timeToMinutes(startTime) + pricing.duration);
    const createdBookings = [];

    for (const bookingDate of dates) {
      // Check availability
      const slots = await getAvailableSlots({ salonId, serviceId, employeeId, date: bookingDate, ignoreBookingWindow: true });
      const isAvailable = slots.some((s) => s.time === startTime && s.available);
      if (!isAvailable) continue; // Skip unavailable dates

      const booking = await prisma.booking.create({
        data: {
          salonId,
          employeeId,
          serviceId,
          customerId: customer.id,
          date: bookingDate,
          startTime,
          endTime,
          price: pricing.price,
          duration: pricing.duration,
          notes,
          privateNotes,
          status: 'confirmed',
          isRecurring: true,
          recurringRule: JSON.stringify(recurring),
          recurringGroupId,
        },
        include: { employee: true, service: true, customer: true, salon: true },
      });

      createdBookings.push(booking);
    }

    // Update customer stats
    if (createdBookings.length > 0) {
      await prisma.customer.update({
        where: { id: customer.id },
        data: {
          totalBookings: { increment: createdBookings.length },
          lastVisit: new Date(),
        },
      });

      // Send confirmation for first booking
      const emailData = await buildEmailData(createdBookings[0].id);
      if (emailData) {
        sendBookingConfirmation(emailData).catch(console.error);
        sendBookingNotification(emailData).catch(console.error);
      }
    }

    res.status(201).json({
      success: true,
      data: createdBookings,
      message: `${createdBookings.length} van ${dates.length} afspraken aangemaakt`,
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/bookings/stats
router.get('/stats', authenticate, async (req: AuthRequest, res: Response, next) => {
  try {
    const salonId = req.user!.salonId;
    // Eigenaar/admin zien de hele salon; een medewerker alleen zijn eigen cijfers.
    // Die beperking zit hier in de query, niet alleen in wat het dashboard toont.
    const ownOnly = !isManager(req.user);
    const scopeEmployeeId = ownOnly ? req.user!.employeeId : undefined;

    // Alle kalenderberekeningen in de tijdzone van de salon, niet in de UTC van de server
    const todayStr = today();
    const week = weekRange(todayStr);
    const month = monthRange(todayStr);

    // EEN set afspraken (week en maand kunnen over de maandgrens lopen) en EEN
    // statusregel voor alle cijfers, zodat aantallen en omzet altijd over dezelfde
    // afspraken gaan. Geannuleerd en niet-verschenen tellen nergens mee.
    const rangeStart = week.start < month.start ? week.start : month.start;
    const rangeEnd = week.end > month.end ? week.end : month.end;

    const [bookings, totalCustomers, employees] = await Promise.all([
      prisma.booking.findMany({
        where: {
          salonId,
          ...(scopeEmployeeId ? { employeeId: scopeEmployeeId } : {}),
          date: { gte: rangeStart, lte: rangeEnd },
          status: { in: [...COUNTED_STATUSES] },
        },
        select: {
          employeeId: true,
          serviceId: true,
          date: true,
          price: true,
          service: { select: { price: true } },
        },
      }),
      prisma.customer.count({
        where: {
          salonId,
          // Medewerker: alleen klanten die bij hem/haar zijn geweest of gepland staan
          ...(scopeEmployeeId
            ? { bookings: { some: { employeeId: scopeEmployeeId, status: { in: [...COUNTED_STATUSES] } } } }
            : {}),
        },
      }),
      prisma.employee.findMany({
        where: { salonId, ...(scopeEmployeeId ? { id: scopeEmployeeId } : {}) },
        select: { id: true, name: true, isActive: true },
        orderBy: { name: 'asc' },
      }),
    ]);

    const todayBookings = bookings.filter((b) => b.date === todayStr);
    const weekBookings = bookings.filter((b) => b.date >= week.start && b.date <= week.end);
    const monthBookings = bookings.filter((b) => b.date >= month.start && b.date <= month.end);

    // Omzet op basis van de prijs van de betrokken medewerker, niet de basisprijs
    const overrides = await loadOverrideMap(salonId);
    const priceOf = (b: typeof bookings[number]) => bookingPriceFrom(b, overrides);
    const sumPrice = (rows: typeof bookings) => rows.reduce((sum: number, b) => sum + priceOf(b), 0);
    const monthRevenue = sumPrice(monthBookings);

    // Deze maand valt uiteen in wat al geweest is en wat nog in de agenda staat.
    // Zonder die splitsing lijkt de omzet te hoog voor wie denkt aan "tot nu toe verdiend".
    const realized = monthBookings.filter((b) => b.date <= todayStr);
    const upcoming = monthBookings.filter((b) => b.date > todayStr);

    // Per medewerker tellen, zodat te zien is wie wat op de agenda heeft staan.
    // Ook een inactieve medewerker met afspraken in deze periode, anders telt de
    // uitsplitsing niet op tot het totaal.
    const withBookings = new Set(bookings.map((b) => b.employeeId));
    const perEmployee = employees
      .filter((e) => e.isActive || withBookings.has(e.id))
      .map((e) => {
        const mine = (rows: typeof bookings) => rows.filter((b) => b.employeeId === e.id);
        return {
          employeeId: e.id,
          name: e.name,
          todayCount: mine(todayBookings).length,
          weekCount: mine(weekBookings).length,
          monthCount: mine(monthBookings).length,
          monthRevenue: sumPrice(mine(monthBookings)),
        };
      });

    res.json({
      success: true,
      data: {
        scope: ownOnly ? 'own' : 'salon',
        todayCount: todayBookings.length,
        weekCount: weekBookings.length,
        monthRevenue,
        totalCustomers,
        // Context zodat op het dashboard te zien is welke periode geteld is
        date: todayStr,
        weekNumber: isoWeekNumber(todayStr),
        weekStart: week.start,
        weekEnd: week.end,
        monthLabel: monthLabel(todayStr),
        monthRevenueRealized: sumPrice(realized),
        monthRevenueUpcoming: sumPrice(upcoming),
        monthBookingCount: monthBookings.length,
        perEmployee,
      },
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/bookings - Auth required
router.get('/', authenticate, async (req: AuthRequest, res: Response, next) => {
  try {
    const { date, employeeId, status, startDate, endDate, page = '1', pageSize } = req.query;

    const where: Record<string, unknown> = { salonId: req.user!.salonId };
    const hasDateFilter = !!date || !!startDate || !!endDate;
    if (date) {
      where.date = date;
    } else if (startDate || endDate) {
      where.date = {};
      if (startDate) (where.date as Record<string, string>).gte = startDate as string;
      if (endDate) (where.date as Record<string, string>).lte = endDate as string;
    }
    if (employeeId) where.employeeId = employeeId;
    if (status) where.status = status;

    const pageNum = parseInt(page as string, 10);
    // Agenda-weergaven vragen een datumbereik op en hebben ALLE afspraken in dat
    // bereik nodig. Zonder datumfilter blijft de paginatie (20) actief.
    const size = pageSize
      ? parseInt(pageSize as string, 10)
      : hasDateFilter ? 5000 : 20;

    const [bookings, total] = await Promise.all([
      prisma.booking.findMany({
        where,
        include: { employee: true, service: true, customer: true },
        orderBy: [{ date: 'asc' }, { startTime: 'asc' }],
        skip: (pageNum - 1) * size,
        take: size,
      }),
      prisma.booking.count({ where }),
    ]);

    res.json({
      success: true,
      data: bookings,
      total,
      page: pageNum,
      pageSize: size,
      totalPages: Math.ceil(total / size),
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/bookings/manage/:token - Get booking details by token (public)
router.get('/manage/:token', async (req: Request, res: Response, next) => {
  try {
    const bookingId = verifyManageToken(req.params.token);
    if (!bookingId) {
      res.status(404).json({ success: false, error: 'Ongeldige of verlopen link' });
      return;
    }

    const booking = await prisma.booking.findUnique({
      where: { id: bookingId },
      include: {
        employee: { select: { id: true, name: true } },
        service: true,
        customer: { select: { name: true, email: true, phone: true } },
        salon: { select: { id: true, name: true, address: true, city: true, phone: true, email: true } },
      },
    });

    if (!booking) {
      res.status(404).json({ success: false, error: 'Afspraak niet gevonden' });
      return;
    }

    res.json({ success: true, data: booking });
  } catch (err) {
    next(err);
  }
});

// POST /api/bookings/manage/:token/cancel - Cancel booking by token (public)
router.post('/manage/:token/cancel', async (req: Request, res: Response, next) => {
  try {
    const bookingId = verifyManageToken(req.params.token);
    if (!bookingId) {
      res.status(404).json({ success: false, error: 'Ongeldige of verlopen link' });
      return;
    }

    const existing = await prisma.booking.findUnique({
      where: { id: bookingId },
      include: { service: true, salon: true },
    });
    if (!existing) {
      res.status(404).json({ success: false, error: 'Afspraak niet gevonden' });
      return;
    }

    if (existing.status === 'cancelled') {
      res.status(400).json({ success: false, error: 'Deze afspraak is al geannuleerd' });
      return;
    }

    const settings = await prisma.salonSettings.findUnique({ where: { salonId: existing.salonId } });
    const cancellationWindowHours = settings?.cancellationWindow || 24;
    const bookingDateTime = new Date(`${existing.date}T${existing.startTime}:00`);
    const hoursUntilBooking = (bookingDateTime.getTime() - Date.now()) / (1000 * 60 * 60);

    if (hoursUntilBooking < cancellationWindowHours) {
      res.status(400).json({
        success: false,
        error: `Annulering moet minimaal ${cancellationWindowHours} uur van tevoren. Neem contact op met de salon.`,
      });
      return;
    }

    const booking = await prisma.booking.update({
      where: { id: bookingId },
      data: { status: 'cancelled', cancelReason: req.body?.reason || 'Geannuleerd door klant' },
      include: { employee: true, service: true, customer: true, salon: true },
    });

    const emailData = await buildEmailData(booking.id);
    if (emailData) {
      sendBookingCancellation(emailData).catch(console.error);
    }

    res.json({ success: true, data: booking, message: 'Afspraak geannuleerd' });
  } catch (err) {
    next(err);
  }
});

// POST /api/bookings/manage/:token/reschedule - Reschedule booking by token (public)
router.post('/manage/:token/reschedule', async (req: Request, res: Response, next) => {
  try {
    const bookingId = verifyManageToken(req.params.token);
    if (!bookingId) {
      res.status(404).json({ success: false, error: 'Ongeldige of verlopen link' });
      return;
    }

    const { date, startTime } = req.body;
    if (!date || !startTime) {
      res.status(400).json({ success: false, error: 'Datum en tijd zijn verplicht' });
      return;
    }

    const existing = await prisma.booking.findUnique({
      where: { id: bookingId },
      include: { service: true },
    });
    if (!existing) {
      res.status(404).json({ success: false, error: 'Afspraak niet gevonden' });
      return;
    }

    if (existing.status === 'cancelled') {
      res.status(400).json({ success: false, error: 'Deze afspraak is geannuleerd' });
      return;
    }

    // Wijzigen mag tot X uur van tevoren (zelfde venster als annuleren)
    const rsSettings = await prisma.salonSettings.findUnique({ where: { salonId: existing.salonId } });
    const rsWindowHours = rsSettings?.cancellationWindow || 24;
    const rsBookingDateTime = new Date(`${existing.date}T${existing.startTime}:00`);
    const rsHoursUntil = (rsBookingDateTime.getTime() - Date.now()) / (1000 * 60 * 60);
    if (rsHoursUntil < rsWindowHours) {
      res.status(400).json({ success: false, error: `Wijzigen moet minimaal ${rsWindowHours} uur van tevoren. Neem contact op met de salon.` });
      return;
    }

    const slots = await getAvailableSlots({
      salonId: existing.salonId,
      serviceId: existing.serviceId,
      employeeId: existing.employeeId,
      date,
    });
    const isAvailable = slots.some((s) => s.time === startTime && s.available);
    if (!isAvailable) {
      res.status(400).json({ success: false, error: 'Dit tijdstip is niet meer beschikbaar' });
      return;
    }

    // Zelfde medewerker en dienst: prijs/duur van de boeking blijven ongewijzigd
    const reschedPricing = await pricingForBooking(existing);
    const endTime = minutesToTime(timeToMinutes(startTime) + reschedPricing.duration);

    const booking = await prisma.booking.update({
      where: { id: bookingId },
      data: { date, startTime, endTime },
      include: { employee: true, service: true, customer: true },
    });

    const emailData = await buildEmailData(booking.id);
    if (emailData) {
      sendBookingUpdate(emailData).catch(console.error);
    }

    res.json({ success: true, data: booking, message: 'Afspraak gewijzigd' });
  } catch (err) {
    next(err);
  }
});

// GET /api/bookings/:id
router.get('/:id', authenticate, async (req: AuthRequest, res: Response, next) => {
  try {
    const booking = await prisma.booking.findFirst({
      where: { id: req.params.id, salonId: req.user!.salonId },
      include: { employee: true, service: true, customer: true },
    });

    if (!booking) {
      res.status(404).json({ success: false, error: 'Afspraak niet gevonden' });
      return;
    }

    res.json({ success: true, data: booking });
  } catch (err) {
    next(err);
  }
});

// PUT /api/bookings/:id - Reschedule
router.put('/:id', authenticate, validate(updateBookingSchema), async (req: AuthRequest, res: Response, next) => {
  try {
    const existing = await prisma.booking.findFirst({
      where: { id: req.params.id, salonId: req.user!.salonId },
      include: { service: true },
    });
    if (!existing) {
      res.status(404).json({ success: false, error: 'Afspraak niet gevonden' });
      return;
    }

    // Verplaatsen naar een andere medewerker kan alleen binnen dezelfde salon
    if (req.body.employeeId && req.body.employeeId !== existing.employeeId) {
      const target = await prisma.employee.findFirst({
        where: { id: req.body.employeeId, salonId: req.user!.salonId },
      });
      if (!target) {
        res.status(404).json({ success: false, error: 'Medewerker niet gevonden' });
        return;
      }
    }

    const updateData: Record<string, unknown> = {};
    const effEmpId = req.body.employeeId || existing.employeeId;

    // Andere medewerker = andere prijs/duur: opnieuw vastleggen, anders die van de boeking houden
    const empChanged = !!req.body.employeeId && req.body.employeeId !== existing.employeeId;
    const pricing = empChanged
      ? await resolvePricing(effEmpId, existing.serviceId, existing.service)
      : await pricingForBooking(existing);
    if (empChanged) {
      updateData.price = pricing.price;
      updateData.duration = pricing.duration;
    }

    if (req.body.date) updateData.date = req.body.date;
    if (req.body.startTime || empChanged) {
      const newStart = req.body.startTime || existing.startTime;
      updateData.startTime = newStart;
      updateData.endTime = minutesToTime(timeToMinutes(newStart) + pricing.duration);
    }
    if (req.body.employeeId) updateData.employeeId = req.body.employeeId;
    if (req.body.notes !== undefined) updateData.notes = req.body.notes;
    if (req.body.privateNotes !== undefined) updateData.privateNotes = req.body.privateNotes;

    // Voorkom dubbelboeking bij verplaatsen: blokkeer overlap met een ANDERE afspraak
    // van dezelfde medewerker (pauze/werktijd blijft vrij, dat mag de kapper zelf bepalen).
    if (updateData.date || updateData.startTime || updateData.employeeId) {
      const checkDate = (updateData.date as string) || existing.date;
      const checkStart = timeToMinutes((updateData.startTime as string) || existing.startTime);
      const checkEnd = timeToMinutes((updateData.endTime as string) || existing.endTime);
      const others = await prisma.booking.findMany({
        where: {
          id: { not: existing.id },
          employeeId: effEmpId,
          date: checkDate,
          status: { notIn: ['cancelled'] },
        },
        select: { startTime: true, endTime: true, customer: { select: { name: true } } },
      });
      const clash = others.find((o) => checkStart < timeToMinutes(o.endTime) && checkEnd > timeToMinutes(o.startTime));
      if (clash) {
        res.status(400).json({
          success: false,
          error: `Dit tijdstip overlapt met een andere afspraak (${clash.startTime}-${clash.endTime}${clash.customer?.name ? ' - ' + clash.customer.name : ''}). Kies een vrij moment.`,
        });
        return;
      }
    }

    const booking = await prisma.booking.update({
      where: { id: req.params.id },
      data: updateData,
      include: { employee: true, service: true, customer: true },
    });

    const emailData = await buildEmailData(booking.id);
    if (emailData) {
      sendBookingUpdate(emailData).catch(console.error);
    }

    res.json({ success: true, data: booking });
  } catch (err) {
    next(err);
  }
});

// PUT /api/bookings/:id/cancel - vanuit het dashboard. Klanten annuleren via
// /manage/:token/cancel; zonder login mag niemand op id een afspraak annuleren.
router.put('/:id/cancel', authenticate, async (req: AuthRequest, res: Response, next) => {
  try {
    const { cancelReason } = req.body || {};

    const existing = await prisma.booking.findFirst({
      where: { id: req.params.id, salonId: req.user!.salonId },
    });
    if (!existing) {
      res.status(404).json({ success: false, error: 'Afspraak niet gevonden' });
      return;
    }

    const booking = await prisma.booking.update({
      where: { id: req.params.id },
      data: {
        status: 'cancelled',
        cancelReason,
      },
      include: { employee: true, service: true, customer: true },
    });

    const emailData = await buildEmailData(booking.id);
    if (emailData) {
      sendBookingCancellation(emailData).catch(console.error);
    }

    res.json({ success: true, data: booking, message: 'Afspraak geannuleerd' });
  } catch (err) {
    next(err);
  }
});

// PUT /api/bookings/:id/status
router.put('/:id/status', authenticate, async (req: AuthRequest, res: Response, next) => {
  try {
    const { status } = req.body;
    const validStatuses = ['pending', 'confirmed', 'cancelled', 'no_show', 'completed'];

    if (!validStatuses.includes(status)) {
      res.status(400).json({ success: false, error: 'Ongeldige status' });
      return;
    }

    const existing = await prisma.booking.findFirst({
      where: { id: req.params.id, salonId: req.user!.salonId },
    });
    if (!existing) {
      res.status(404).json({ success: false, error: 'Afspraak niet gevonden' });
      return;
    }

    const booking = await prisma.booking.update({
      where: { id: req.params.id },
      data: { status },
      include: { employee: true, service: true, customer: true },
    });

    // Update customer totalSpent when booking is completed
    if (status === 'completed' && booking.customer) {
      const completedBookings = await prisma.booking.findMany({
        where: { customerId: booking.customerId, status: 'completed' },
        include: { service: true },
      });
      const spentOverrides = await loadOverrideMap(booking.salonId);
      const totalSpent = completedBookings.reduce((sum: number, b) => sum + bookingPriceFrom(b, spentOverrides), 0);
      await prisma.customer.update({
        where: { id: booking.customerId },
        data: { totalSpent, lastVisit: new Date() },
      });
    }

    res.json({ success: true, data: booking });
  } catch (err) {
    next(err);
  }
});

// PATCH /api/bookings/:id/status
router.patch('/:id/status', authenticate, async (req: AuthRequest, res: Response, next) => {
  try {
    const { status, cancelReason } = req.body;
    const validStatuses = ['pending', 'confirmed', 'cancelled', 'no_show', 'completed'];
    if (!validStatuses.includes(status)) {
      res.status(400).json({ success: false, error: 'Ongeldige status' });
      return;
    }
    const existing = await prisma.booking.findFirst({
      where: { id: req.params.id, salonId: req.user!.salonId },
    });
    if (!existing) {
      res.status(404).json({ success: false, error: 'Afspraak niet gevonden' });
      return;
    }
    const booking = await prisma.booking.update({
      where: { id: req.params.id },
      data: { status, ...(cancelReason ? { cancelReason } : {}) },
      include: { employee: true, service: true, customer: true },
    });
    if (status === 'cancelled') {
      const emailData = await buildEmailData(booking.id);
      if (emailData) sendBookingCancellation(emailData).catch(console.error);
    }

    // Update customer totalSpent when booking is completed
    if (status === 'completed' && booking.customer) {
      const completedBookings = await prisma.booking.findMany({
        where: { customerId: booking.customerId, status: 'completed' },
        include: { service: true },
      });
      const spentOverrides = await loadOverrideMap(booking.salonId);
      const totalSpent = completedBookings.reduce((sum: number, b) => sum + bookingPriceFrom(b, spentOverrides), 0);
      await prisma.customer.update({
        where: { id: booking.customerId },
        data: { totalSpent, lastVisit: new Date() },
      });
    }

    res.json({ success: true, data: booking });
  } catch (err) {
    next(err);
  }
});

// DELETE /api/bookings/:id - definitief verwijderen (verdwijnt uit agenda,
// slot komt direct weer vrij in de widget)
router.delete('/:id', authenticate, requireManager, async (req: AuthRequest, res: Response, next) => {
  try {
    const existing = await prisma.booking.findFirst({
      where: { id: req.params.id, salonId: req.user!.salonId },
    });
    if (!existing) {
      res.status(404).json({ success: false, error: 'Afspraak niet gevonden' });
      return;
    }
    await prisma.booking.delete({ where: { id: req.params.id } });
    res.json({ success: true, message: 'Afspraak verwijderd' });
  } catch (err) {
    next(err);
  }
});

export default router;
