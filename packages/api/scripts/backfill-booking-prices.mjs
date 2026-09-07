// Vult Booking.price / Booking.duration voor bestaande afspraken met de prijs en duur
// van de medewerker van die afspraak (EmployeeService-override, anders de basisdienst).
// Zo tonen bevestigings-, wijzigings- en herinneringsmails van oude afspraken ook de
// juiste prijs, en blijven ze kloppen als prijzen later wijzigen.
//
// Draai vanuit packages/api:  node scripts/backfill-booking-prices.mjs [--apply]
// Zonder --apply is het een droogloop (laat alleen zien wat er zou gebeuren).
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
const prisma = new PrismaClient();

const apply = process.argv.includes('--apply');

const links = await prisma.employeeService.findMany({
  select: { employeeId: true, serviceId: true, price: true, duration: true },
});
const overrides = new Map(links.map((l) => [`${l.employeeId}:${l.serviceId}`, l]));

const bookings = await prisma.booking.findMany({
  where: { OR: [{ price: null }, { duration: null }] },
  include: { service: true, employee: true },
  orderBy: { date: 'asc' },
});

console.log(`${bookings.length} afspraken zonder vastgelegde prijs/duur\n`);

let changed = 0;
let corrected = 0;
for (const b of bookings) {
  const ov = overrides.get(`${b.employeeId}:${b.serviceId}`);
  const price = b.price ?? ov?.price ?? b.service.price;
  const duration = b.duration ?? ov?.duration ?? b.service.duration;

  if (price !== b.service.price) corrected++;
  changed++;

  if (apply) {
    await prisma.booking.update({ where: { id: b.id }, data: { price, duration } });
  }
}

console.log(`${changed} afspraken ${apply ? 'bijgewerkt' : 'zouden worden bijgewerkt'}`);
console.log(`daarvan ${corrected} met een prijs die afwijkt van de basisprijs van de dienst`);
if (!apply) console.log('\nDroogloop. Draai met --apply om echt weg te schrijven.');

await prisma.$disconnect();
