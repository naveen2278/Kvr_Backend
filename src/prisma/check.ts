import dotenv from 'dotenv';
import prisma from '../config/db';

dotenv.config();

/** npm run db:check  -> verifies the Atlas connection and that the GA collections are reachable. */
async function main() {
  const url = process.env.DATABASE_URL || '';
  if (!url || /YOUR_DB_(USER|PASSWORD)/.test(url)) {
    console.error('DATABASE_URL still has the YOUR_DB_USER / YOUR_DB_PASSWORD placeholders. Edit web/backend/.env first.');
    process.exit(1);
  }
  const host = url.replace(/^mongodb(\+srv)?:\/\/[^@]*@/, '').split('/')[0];
  console.log('Connecting to', host, '...');
  await prisma.$connect();
  const [roles, users, shops] = await Promise.all([prisma.role.count(), prisma.user.count(), prisma.shop.count()]);
  console.log(`Connected OK. Roles: ${roles}, Users: ${users}, Shops: ${shops}`);
  if (roles === 0) console.log('GA collections are empty -> run: npx prisma db push  then  npm run seed');
  await prisma.$disconnect();
}

main().catch((e) => {
  console.error('Connection failed:', e.message);
  console.error('Check: password correct and URL-encoded, Atlas Network Access allows your IP, user has read/write on "kvrb_Att".');
  process.exit(1);
});
