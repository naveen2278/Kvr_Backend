import dotenv from 'dotenv';
import prisma from '../config/db';
import { ensureInitialAdmin } from '../utils/initialAdmin';

dotenv.config();

/**
 * npm run admin:init            -> creates the initial admin (ADMIN_USERNAME / ADMIN_INITIAL_PASSWORD) if missing.
 * npm run admin:init -- --reset -> also resets that account's password to ADMIN_INITIAL_PASSWORD.
 */
ensureInitialAdmin({ reset: process.argv.includes('--reset') })
  .then((r) => console.log('Result:', r))
  .catch((e) => { console.error('Failed:', e.message); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
