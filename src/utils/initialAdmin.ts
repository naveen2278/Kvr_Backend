import bcrypt from 'bcryptjs';
import prisma from '../config/db';

/**
 * Creates the initial Super Admin from server-side environment variables (never from frontend code).
 *   ADMIN_USERNAME          default: kvrbestadmin
 *   ADMIN_INITIAL_PASSWORD  required (if missing, nothing is created)
 * The password is stored only as a bcrypt hash. An existing account is never overwritten, so a password
 * changed later from the admin panel survives restarts.
 */
export async function ensureInitialAdmin(opts: { reset?: boolean } = {}): Promise<'created' | 'exists' | 'reset' | 'skipped'> {
  // Always ensure core roles exist in MongoDB (including MANAGER)
  await prisma.role.upsert({
    where: { name: 'MANAGER' },
    update: {},
    create: {
      name: 'MANAGER',
      displayName: 'Operations Manager',
      description: 'Manages assigned shops, supervisors, and field operations under HR',
    },
  }).catch(() => {});

  const username = (process.env.ADMIN_USERNAME || 'kvrbestadmin').trim().toLowerCase();
  const password = process.env.ADMIN_INITIAL_PASSWORD || '';
  if (!password) {
    console.warn('⚠️  ADMIN_INITIAL_PASSWORD is not set - initial admin account was not created.');
    return 'skipped';
  }

  const existing = await prisma.user.findFirst({ where: { username: { equals: username, mode: 'insensitive' } } });
  if (existing) {
    if (!opts.reset) return 'exists';
    // Explicit reset (npm run admin:init -- --reset): put the .env password back and make sure the account is usable.
    await prisma.user.update({
      where: { id: existing.id },
      data: { passwordHash: await bcrypt.hash(password, 10), status: 'ACTIVE', mustChangePassword: false },
    });
    console.log(`🔁 Password for "${username}" reset from ADMIN_INITIAL_PASSWORD.`);
    return 'reset';
  }

  const role = await prisma.role.upsert({
    where: { name: 'SUPER_ADMIN' },
    update: {},
    create: { name: 'SUPER_ADMIN', displayName: 'Super Admin', description: 'Full system access' },
  });

  await prisma.user.create({
    data: {
      username,
      email: `${username}@kvrbest.com`,
      name: 'KVR Best Administrator',
      passwordHash: await bcrypt.hash(password, 10),
      roleId: role.id,
      status: 'ACTIVE',
      mustChangePassword: false,
    },
  });
  console.log(`✅ Initial admin account created: ${username}`);
  return 'created';
}
