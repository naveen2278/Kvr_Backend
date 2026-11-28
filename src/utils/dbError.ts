import { Response } from 'express';

/** Turns database connectivity failures into a clear 503 instead of an opaque 500. Returns true if handled. */
export function handleDbError(res: Response, error: any): boolean {
  const msg = String(error?.message || '');
  const name = String(error?.name || '');
  const isDb =
    name === 'PrismaClientInitializationError' ||
    name === 'PrismaClientRustPanicError' ||
    /Authentication failed|SCRAM|ServerSelection|Server selection timeout|ECONNREFUSED|connector|Can't reach database|P1001|P1010|P1011|P2010/i.test(msg);
  if (!isDb) return false;
  console.error('Database error:', msg.split('\n').slice(-3).join(' '));
  res.status(503).json({
    success: false,
    code: 'DB_UNAVAILABLE',
    message: 'Backend is running but cannot reach the database. Check DATABASE_URL in web/backend/.env (user/password) and Atlas Network Access, then run: npm run db:check',
  });
  return true;
}
