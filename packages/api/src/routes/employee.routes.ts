import { Router, Response } from 'express';
import { z } from 'zod';
import bcrypt from 'bcryptjs';
import { prisma } from '../utils/prisma.js';
import { validate } from '../middleware/validate.js';
import {
  authenticate,
  optionalAuth,
  AuthRequest,
  isManager,
  requireManager,
  requireSelfOrManager,
} from '../middleware/auth.js';

const router = Router();

const employeeSchema = z.object({
  name: z.string().min(2),
  email: z.string().email(),
  phone: z.string().optional(),
  role: z.enum(['owner', 'admin', 'employee']).optional(),
  isActive: z.boolean().optional(),
  password: z.string().min(6).optional(),
});

const workingHoursSchema = z.array(
  z.object({
    dayOfWeek: z.number().int().min(0).max(6),
    startTime: z.string().regex(/^\d{2}:\d{2}$/),
    endTime: z.string().regex(/^\d{2}:\d{2}$/),
    isWorking: z.boolean(),
  }),
);

// Pauzes: meerdere per dag toegestaan, zolang ze elkaar niet overlappen.
const breakSchema = z
  .array(
    z.object({
      dayOfWeek: z.number().int().min(0).max(6),
      startTime: z.string().regex(/^\d{2}:\d{2}$/),
      endTime: z.string().regex(/^\d{2}:\d{2}$/),
      label: z.string().max(40).optional().nullable(),
    }),
  )
  .superRefine((breaks, ctx) => {
    const toMin = (t: string) => {
      const [h, m] = t.split(':').map(Number);
      return h * 60 + m;
    };

    breaks.forEach((b, i) => {
      if (toMin(b.endTime) <= toMin(b.startTime)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [i, 'endTime'],
          message: 'Eindtijd moet na de starttijd liggen',
        });
      }
    });

    // Overlap binnen dezelfde dag afwijzen - anders staan er twee pauzes over elkaar
    // en is niet te zien welk blok de agenda nu echt blokkeert.
    const perDay = new Map<number, Array<{ i: number; start: number; end: number }>>();
    breaks.forEach((b, i) => {
      const list = perDay.get(b.dayOfWeek) || [];
      list.push({ i, start: toMin(b.startTime), end: toMin(b.endTime) });
      perDay.set(b.dayOfWeek, list);
    });
    for (const list of perDay.values()) {
      const sorted = [...list].sort((a, b) => a.start - b.start);
      for (let k = 1; k < sorted.length; k++) {
        if (sorted[k].start < sorted[k - 1].end) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [sorted[k].i, 'startTime'],
            message: 'Deze pauze overlapt met een andere pauze op dezelfde dag',
          });
        }
      }
    }
  });

const specialDaySchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  isOff: z.boolean(),
  startTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  endTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  reason: z.string().optional(),
});

// GET /api/employees?salonId=...
router.get('/', optionalAuth, async (req, res: Response, next) => {
  try {
    const salonId = (req.query.salonId as string) || (req as AuthRequest).user?.salonId;
    if (!salonId) {
      res.status(400).json({ success: false, error: 'salonId is verplicht' });
      return;
    }

    const serviceId = req.query.serviceId as string | undefined;
    const includeInactive = req.query.includeInactive === 'true';

    const employees = await prisma.employee.findMany({
      where: {
        salonId,
        ...(includeInactive ? {} : { isActive: true }),
        ...(serviceId ? { employeeServices: { some: { serviceId } } } : {}),
      },
      select: {
        id: true, salonId: true, name: true, email: true, phone: true,
        avatarUrl: true, role: true, isActive: true, createdAt: true,
        employeeServices: { include: { service: true } },
        _count: { select: { bookings: true } },
      },
      orderBy: { name: 'asc' },
    });

    res.json({ success: true, data: employees });
  } catch (err) {
    next(err);
  }
});

// GET /api/employees/breaks?salonId=... - alle pauzes van de salon in een keer,
// zodat de agenda ze in een enkele call kan tekenen. Moet VOOR /:id staan.
router.get('/breaks', optionalAuth, async (req, res: Response, next) => {
  try {
    const salonId = (req.query.salonId as string) || (req as AuthRequest).user?.salonId;
    if (!salonId) {
      res.status(400).json({ success: false, error: 'salonId is verplicht' });
      return;
    }

    const breaks = await prisma.employeeBreak.findMany({
      where: { employee: { salonId } },
      orderBy: [{ dayOfWeek: 'asc' }, { startTime: 'asc' }],
    });

    res.json({ success: true, data: breaks });
  } catch (err) {
    next(err);
  }
});

// GET /api/employees/:id
router.get('/:id', async (req, res: Response, next) => {
  try {
    const employee = await prisma.employee.findUnique({
      where: { id: req.params.id },
      select: {
        id: true, salonId: true, name: true, email: true, phone: true,
        avatarUrl: true, role: true, isActive: true, createdAt: true,
        workingHours: true, breaks: true, specialDays: true,
        employeeServices: { include: { service: true } },
      },
    });

    if (!employee) {
      res.status(404).json({ success: false, error: 'Medewerker niet gevonden' });
      return;
    }

    res.json({ success: true, data: employee });
  } catch (err) {
    next(err);
  }
});

// POST /api/employees
router.post('/', authenticate, requireManager, validate(employeeSchema), async (req: AuthRequest, res: Response, next) => {
  try {
    const { password, ...data } = req.body;
    // Er is maar een eigenaar; die rol wordt niet via de medewerkerslijst uitgedeeld
    if (data.role === 'owner') {
      res.status(403).json({ success: false, error: 'Er kan geen tweede eigenaar worden aangemaakt.' });
      return;
    }
    const passwordHash = password ? await bcrypt.hash(password, 12) : undefined;
    const salonId = req.user!.salonId;

    const employee = await prisma.employee.create({
      data: {
        ...data,
        salonId,
        passwordHash,
      },
    });

    // Auto-link to all active services so the new employee appears in the widget
    const services = await prisma.service.findMany({
      where: { salonId, isActive: true },
      select: { id: true },
    });
    if (services.length > 0) {
      await prisma.employeeService.createMany({
        data: services.map((s: { id: string }) => ({
          employeeId: employee.id,
          serviceId: s.id,
        })),
      });
    }

    // Create default working hours (Tue-Sat 09:00-18:00, Sun-Mon off)
    await prisma.workingHours.createMany({
      data: [
        { employeeId: employee.id, dayOfWeek: 0, startTime: '09:00', endTime: '17:00', isWorking: false },
        { employeeId: employee.id, dayOfWeek: 1, startTime: '09:00', endTime: '17:00', isWorking: false },
        { employeeId: employee.id, dayOfWeek: 2, startTime: '09:00', endTime: '18:00', isWorking: true },
        { employeeId: employee.id, dayOfWeek: 3, startTime: '09:00', endTime: '18:00', isWorking: true },
        { employeeId: employee.id, dayOfWeek: 4, startTime: '09:00', endTime: '20:00', isWorking: true },
        { employeeId: employee.id, dayOfWeek: 5, startTime: '09:00', endTime: '18:00', isWorking: true },
        { employeeId: employee.id, dayOfWeek: 6, startTime: '09:00', endTime: '17:00', isWorking: true },
      ],
    });

    res.status(201).json({
      success: true,
      data: { ...employee, passwordHash: undefined },
    });
  } catch (err) {
    next(err);
  }
});

// PUT /api/employees/:id
router.put('/:id', authenticate, requireSelfOrManager, validate(employeeSchema.partial()), async (req: AuthRequest, res: Response, next) => {
  try {
    const existing = await prisma.employee.findFirst({
      where: { id: req.params.id, salonId: req.user!.salonId },
    });
    if (!existing) {
      res.status(404).json({ success: false, error: 'Medewerker niet gevonden' });
      return;
    }

    const { password, ...data } = req.body;

    // Rol en actief/inactief: alleen eigenaar of admin, en de eigenaar-rol verandert
    // nooit (anders kan iemand zichzelf eigenaar maken of de eigenaar degraderen).
    const roleChange = data.role !== undefined && data.role !== existing.role;
    const activeChange = data.isActive !== undefined && data.isActive !== existing.isActive;
    if ((roleChange || activeChange) && !isManager(req.user)) {
      res.status(403).json({ success: false, error: 'Alleen de eigenaar of een admin kan rollen en status aanpassen.' });
      return;
    }
    if (roleChange && (existing.role === 'owner' || data.role === 'owner')) {
      res.status(403).json({ success: false, error: 'De eigenaar-rol kan niet worden overgedragen of gewijzigd.' });
      return;
    }
    if (activeChange && existing.role === 'owner') {
      res.status(403).json({ success: false, error: 'De eigenaar kan niet op inactief worden gezet.' });
      return;
    }
    // Een admin past de gegevens of het wachtwoord van de eigenaar niet aan
    if (existing.role === 'owner' && req.user!.employeeId !== existing.id) {
      res.status(403).json({ success: false, error: 'Alleen de eigenaar kan zijn eigen gegevens aanpassen.' });
      return;
    }
    const updateData: Record<string, unknown> = { ...data };
    if (password) {
      updateData.passwordHash = await bcrypt.hash(password, 12);
    }

    const employee = await prisma.employee.update({
      where: { id: req.params.id },
      data: updateData,
    });

    res.json({
      success: true,
      data: { ...employee, passwordHash: undefined },
    });
  } catch (err) {
    next(err);
  }
});

// DELETE /api/employees/:id
router.delete('/:id', authenticate, requireManager, async (req: AuthRequest, res: Response, next) => {
  try {
    const existing = await prisma.employee.findFirst({
      where: { id: req.params.id, salonId: req.user!.salonId },
    });
    if (!existing) {
      res.status(404).json({ success: false, error: 'Medewerker niet gevonden' });
      return;
    }

    // De eigenaar kan niet verwijderd worden (zou salon-toegang breken).
    if (existing.role === 'owner') {
      res.status(400).json({ success: false, error: 'De eigenaar kan niet verwijderd worden.' });
      return;
    }

    // Definitief verwijderen. Gekoppelde afspraken/werkuren/vrije dagen verdwijnen
    // automatisch via cascade — het aantal afspraken geven we terug zodat de UI
    // het kan tonen (de waarschuwing wordt vooraf in het dashboard getoond).
    const deletedBookings = await prisma.booking.count({ where: { employeeId: req.params.id } });
    await prisma.employee.delete({ where: { id: req.params.id } });

    res.json({ success: true, message: 'Medewerker verwijderd', deletedBookings });
  } catch (err) {
    next(err);
  }
});

// GET /api/employees/:id/working-hours
router.get('/:id/working-hours', async (req, res: Response, next) => {
  try {
    const hours = await prisma.workingHours.findMany({
      where: { employeeId: req.params.id },
      orderBy: { dayOfWeek: 'asc' },
    });
    res.json({ success: true, data: hours });
  } catch (err) {
    next(err);
  }
});

// PUT /api/employees/:id/working-hours
router.put('/:id/working-hours', authenticate, requireSelfOrManager, (req, _res, next) => {
  if (!Array.isArray(req.body) && req.body.hours) req.body = req.body.hours;
  next();
}, validate(workingHoursSchema), async (req: AuthRequest, res: Response, next) => {
  try {
    const employeeId = req.params.id;

    const employee = await prisma.employee.findFirst({
      where: { id: employeeId, salonId: req.user!.salonId },
    });
    if (!employee) {
      res.status(404).json({ success: false, error: 'Medewerker niet gevonden' });
      return;
    }
    const hours: Array<{ dayOfWeek: number; startTime: string; endTime: string; isWorking: boolean }> = Array.isArray(req.body) ? req.body : req.body.hours;

    // Delete existing and recreate
    await prisma.workingHours.deleteMany({ where: { employeeId } });
    await prisma.workingHours.createMany({
      data: hours.map((h) => ({ ...h, employeeId })),
    });

    const result = await prisma.workingHours.findMany({
      where: { employeeId },
      orderBy: { dayOfWeek: 'asc' },
    });

    res.json({ success: true, data: result });
  } catch (err) {
    next(err);
  }
});

// GET /api/employees/:id/breaks - meerdere pauzes per dag, op tijd gesorteerd
router.get('/:id/breaks', async (req, res: Response, next) => {
  try {
    const breaks = await prisma.employeeBreak.findMany({
      where: { employeeId: req.params.id },
      orderBy: [{ dayOfWeek: 'asc' }, { startTime: 'asc' }],
    });
    res.json({ success: true, data: breaks });
  } catch (err) {
    next(err);
  }
});

// PUT /api/employees/:id/breaks - vervangt alle pauzes van deze medewerker
router.put('/:id/breaks', authenticate, requireSelfOrManager, (req, _res, next) => {
  if (!Array.isArray(req.body) && req.body.breaks) req.body = req.body.breaks;
  next();
}, validate(breakSchema), async (req: AuthRequest, res: Response, next) => {
  try {
    const employeeId = req.params.id;

    // Alleen pauzes van een medewerker uit de eigen salon aanpassen
    const employee = await prisma.employee.findFirst({
      where: { id: employeeId, salonId: req.user!.salonId },
    });
    if (!employee) {
      res.status(404).json({ success: false, error: 'Medewerker niet gevonden' });
      return;
    }

    const breaks: Array<{ dayOfWeek: number; startTime: string; endTime: string; label?: string | null }> =
      Array.isArray(req.body) ? req.body : req.body.breaks;

    // Pauzes moeten binnen de werkuren van die dag vallen, anders blokkeren ze niets
    // en ziet de medewerker een pauze staan die in de praktijk niets doet.
    const workingHours = await prisma.workingHours.findMany({ where: { employeeId } });
    const toMin = (t: string) => {
      const [h, m] = t.split(':').map(Number);
      return h * 60 + m;
    };
    for (const b of breaks) {
      const wh = workingHours.find((w: { dayOfWeek: number }) => w.dayOfWeek === b.dayOfWeek);
      if (!wh || !wh.isWorking) {
        res.status(400).json({
          success: false,
          error: `Er is een pauze ingesteld op een dag waarop ${employee.name} niet werkt. Zet eerst de werkuren goed.`,
        });
        return;
      }
      if (toMin(b.startTime) < toMin(wh.startTime) || toMin(b.endTime) > toMin(wh.endTime)) {
        res.status(400).json({
          success: false,
          error: `Pauze ${b.startTime}-${b.endTime} valt buiten de werkuren (${wh.startTime}-${wh.endTime}).`,
        });
        return;
      }
    }

    await prisma.$transaction([
      prisma.employeeBreak.deleteMany({ where: { employeeId } }),
      prisma.employeeBreak.createMany({
        data: breaks.map((b) => ({
          employeeId,
          dayOfWeek: b.dayOfWeek,
          startTime: b.startTime,
          endTime: b.endTime,
          label: b.label?.trim() || null,
        })),
      }),
    ]);

    const result = await prisma.employeeBreak.findMany({
      where: { employeeId },
      orderBy: [{ dayOfWeek: 'asc' }, { startTime: 'asc' }],
    });

    res.json({ success: true, data: result });
  } catch (err) {
    next(err);
  }
});

// POST /api/employees/:id/special-days
router.post('/:id/special-days', authenticate, requireSelfOrManager, validate(specialDaySchema), async (req: AuthRequest, res: Response, next) => {
  try {
    const employeeId = req.params.id;

    const employee = await prisma.employee.findFirst({
      where: { id: employeeId, salonId: req.user!.salonId },
    });
    if (!employee) {
      res.status(404).json({ success: false, error: 'Medewerker niet gevonden' });
      return;
    }

    const specialDay = await prisma.specialDay.upsert({
      where: { employeeId_date: { employeeId, date: req.body.date } },
      create: { ...req.body, employeeId },
      update: req.body,
    });

    res.status(201).json({ success: true, data: specialDay });
  } catch (err) {
    next(err);
  }
});

// DELETE /api/employees/:id/special-days/:dayId
router.delete('/:id/special-days/:dayId', authenticate, requireSelfOrManager, async (req: AuthRequest, res: Response, next) => {
  try {
    const employee = await prisma.employee.findFirst({
      where: { id: req.params.id, salonId: req.user!.salonId },
    });
    if (!employee) {
      res.status(404).json({ success: false, error: 'Medewerker niet gevonden' });
      return;
    }
    // Alleen een vrije dag van DEZE medewerker, niet een willekeurig id
    const { count } = await prisma.specialDay.deleteMany({
      where: { id: req.params.dayId, employeeId: req.params.id },
    });
    if (count === 0) {
      res.status(404).json({ success: false, error: 'Speciale dag niet gevonden' });
      return;
    }
    res.json({ success: true, message: 'Speciale dag verwijderd' });
  } catch (err) {
    next(err);
  }
});

// GET /api/employees/:id/special-days
router.get('/:id/special-days', async (req, res: Response, next) => {
  try {
    const specialDays = await prisma.specialDay.findMany({
      where: { employeeId: req.params.id },
      orderBy: { date: 'asc' },
    });
    res.json({ success: true, data: specialDays });
  } catch (err) {
    next(err);
  }
});

// GET /api/employees/:id/services - diensten met prijs/duur per medewerker
router.get('/:id/services', authenticate, requireSelfOrManager, async (req: AuthRequest, res: Response, next) => {
  try {
    const employee = await prisma.employee.findFirst({
      where: { id: req.params.id, salonId: req.user!.salonId },
    });
    if (!employee) {
      res.status(404).json({ success: false, error: 'Medewerker niet gevonden' });
      return;
    }

    const services = await prisma.service.findMany({
      where: { salonId: req.user!.salonId, isActive: true },
      orderBy: { sortOrder: 'asc' },
    });
    const links = await prisma.employeeService.findMany({ where: { employeeId: req.params.id } });
    const linkMap = new Map(links.map((l) => [l.serviceId, l]));

    const data = services.map((s) => {
      const l = linkMap.get(s.id);
      return {
        serviceId: s.id,
        name: s.name,
        category: s.category,
        basePrice: s.price,
        baseDuration: s.duration,
        price: l?.price ?? null, // null = gebruikt basisprijs
        duration: l?.duration ?? null, // null = gebruikt basisduur
        offered: !!l,
      };
    });

    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

// PUT /api/employees/:id/services/:serviceId - prijs/duur per medewerker instellen
const empServiceSchema = z.object({
  price: z.number().int().min(0).nullable().optional(),
  duration: z.number().int().min(0).nullable().optional(),
});
router.put('/:id/services/:serviceId', authenticate, requireSelfOrManager, validate(empServiceSchema), async (req: AuthRequest, res: Response, next) => {
  try {
    const employee = await prisma.employee.findFirst({
      where: { id: req.params.id, salonId: req.user!.salonId },
    });
    if (!employee) {
      res.status(404).json({ success: false, error: 'Medewerker niet gevonden' });
      return;
    }
    // Dienst moet bij dezelfde salon horen
    const service = await prisma.service.findFirst({
      where: { id: req.params.serviceId, salonId: req.user!.salonId },
    });
    if (!service) {
      res.status(404).json({ success: false, error: 'Dienst niet gevonden' });
      return;
    }

    const price = req.body.price ?? null;
    const duration = req.body.duration ?? null;

    const link = await prisma.employeeService.upsert({
      where: { employeeId_serviceId: { employeeId: req.params.id, serviceId: req.params.serviceId } },
      create: { employeeId: req.params.id, serviceId: req.params.serviceId, price, duration },
      update: { price, duration },
    });

    res.json({ success: true, data: link });
  } catch (err) {
    next(err);
  }
});

export default router;
