import { prisma } from './prisma.js';

/**
 * Prijs- en duurbepaling op EEN plek.
 *
 * Regel: een dienst kan per medewerker een eigen prijs/duur hebben (EmployeeService).
 * Zonder override geldt de basisprijs van de dienst. Omdat de basisprijs vaak die van
 * een van de kappers is, mag een boeking NOOIT stilzwijgend op de basisprijs terugvallen
 * als de medewerker wel een eigen prijs heeft - dan zou de klant de prijs van een andere
 * kapper in zijn bevestigingsmail zien.
 */

export interface ResolvedPricing {
  price: number;
  duration: number;
}

/** Prijs + duur voor deze medewerker/dienst-combinatie, op dit moment. */
export async function resolvePricing(
  employeeId: string,
  serviceId: string,
  service?: { price: number; duration: number } | null
): Promise<ResolvedPricing> {
  const svc = service ?? (await prisma.service.findUnique({ where: { id: serviceId } }));
  if (!svc) throw new Error(`Dienst ${serviceId} niet gevonden`);

  const override = await prisma.employeeService.findUnique({
    where: { employeeId_serviceId: { employeeId, serviceId } },
  });

  return {
    price: override?.price ?? svc.price,
    duration: override?.duration ?? svc.duration,
  };
}

/**
 * Prijs + duur van een BESTAANDE boeking. Gebruikt wat bij het boeken is vastgelegd;
 * alleen voor oude boekingen (price/duration = null) wordt teruggevallen op de
 * medewerker-override en pas daarna op de basisprijs.
 */
export async function pricingForBooking(booking: {
  employeeId: string;
  serviceId: string;
  price: number | null;
  duration: number | null;
  service?: { price: number; duration: number } | null;
}): Promise<ResolvedPricing> {
  if (booking.price != null && booking.duration != null) {
    return { price: booking.price, duration: booking.duration };
  }
  const resolved = await resolvePricing(booking.employeeId, booking.serviceId, booking.service);
  return {
    price: booking.price ?? resolved.price,
    duration: booking.duration ?? resolved.duration,
  };
}

/**
 * Synchrone variant voor lijsten: prijs van een boeking waarvan de EmployeeService-rijen
 * al zijn opgehaald (bijv. omzetberekeningen). `overrides` is een map op
 * `${employeeId}:${serviceId}`.
 */
export function bookingPriceFrom(
  booking: { employeeId: string; serviceId: string; price: number | null; service: { price: number } },
  overrides: Map<string, { price: number | null }>
): number {
  if (booking.price != null) return booking.price;
  const ov = overrides.get(`${booking.employeeId}:${booking.serviceId}`);
  return ov?.price ?? booking.service.price;
}

/** Haal alle prijs-overrides van een salon op als lookup-map. */
export async function loadOverrideMap(salonId: string): Promise<Map<string, { price: number | null }>> {
  const links = await prisma.employeeService.findMany({
    where: { employee: { salonId } },
    select: { employeeId: true, serviceId: true, price: true },
  });
  return new Map(links.map((l) => [`${l.employeeId}:${l.serviceId}`, { price: l.price }]));
}
