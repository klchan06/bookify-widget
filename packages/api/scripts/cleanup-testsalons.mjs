// Ruimt de salons op die de testsuite aanmaakt (FuncTest Salon ... / test@barbershop.nl).
// Raakt NOOIT een echte salon aan. Droogloop tenzij --apply.
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
const prisma = new PrismaClient();

const apply = process.argv.includes('--apply');

const salons = await prisma.salon.findMany({
  where: {
    OR: [{ name: { startsWith: 'FuncTest Salon' } }, { email: 'test@barbershop.nl' }],
  },
});

console.log(`${salons.length} testsalon(s) gevonden:`);
for (const s of salons) console.log(`  - ${s.name} (${s.email}) aangemaakt ${s.createdAt.toISOString()}`);

if (apply) {
  for (const s of salons) {
    await prisma.booking.deleteMany({ where: { salonId: s.id } });
    await prisma.employeeService.deleteMany({ where: { employee: { salonId: s.id } } });
    await prisma.employeeBreak.deleteMany({ where: { employee: { salonId: s.id } } });
    await prisma.workingHours.deleteMany({ where: { employee: { salonId: s.id } } });
    await prisma.specialDay.deleteMany({ where: { employee: { salonId: s.id } } });
    await prisma.calendarConnection.deleteMany({ where: { employee: { salonId: s.id } } });
    await prisma.customer.deleteMany({ where: { salonId: s.id } });
    await prisma.service.deleteMany({ where: { salonId: s.id } });
    await prisma.emailTemplate.deleteMany({ where: { salonId: s.id } });
    await prisma.employee.deleteMany({ where: { salonId: s.id } });
    await prisma.salonSettings.deleteMany({ where: { salonId: s.id } });
    await prisma.salon.delete({ where: { id: s.id } });
    console.log(`  verwijderd: ${s.name}`);
  }
} else {
  console.log('\nDroogloop. Draai met --apply om te verwijderen.');
}

await prisma.$disconnect();
