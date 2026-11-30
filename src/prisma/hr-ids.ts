import dotenv from 'dotenv';
import prisma from '../config/db';

dotenv.config();

/**
 * npm run hr:ids -> puts Employee IDs back to the standard format (only needed if an earlier version renamed them):
 *   HR EMP1001-style  -> HR-KVRBHR###   (from the username)
 *   EMPS### / EMPM### -> EMP###
 */
async function main() {
  const hrRole = await prisma.role.findUnique({ where: { name: 'HR' } });
  if (hrRole) {
    const hrs = await prisma.user.findMany({ where: { roleId: hrRole.id }, include: { employee: true } });
    for (const u of hrs) {
      if (!u.employee) continue;
      const code = `HR-${u.username.toUpperCase()}`;
      if (u.employee.employeeCode === code) continue;
      await prisma.employee.update({ where: { id: u.employee.id }, data: { employeeCode: code } });
      console.log(`${u.username}: ${u.employee.employeeCode} -> ${code}`);
    }
  }
  const staff = await prisma.employee.findMany({ where: { employeeCode: { startsWith: 'EMP' } } });
  for (const e of staff) {
    const m = /^EMP[SM](\d+)$/.exec(e.employeeCode);
    if (!m) continue;
    const code = `EMP${m[1]}`;
    const clash = await prisma.employee.findFirst({ where: { employeeCode: code }, select: { id: true } });
    if (clash) { console.log(`skip ${e.employeeCode}: ${code} already exists`); continue; }
    await prisma.employee.update({ where: { id: e.id }, data: { employeeCode: code } });
    console.log(`${e.fullName}: ${e.employeeCode} -> ${code}`);
  }
  console.log('Done.');
}

main().catch((e) => { console.error('Failed:', e.message); process.exitCode = 1; }).finally(() => prisma.$disconnect());
