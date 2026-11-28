import { Request, Response, NextFunction } from 'express';

/** Small in-memory brute-force guard for /auth/login: 10 failed attempts per IP+username per 15 minutes. */
const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILS = 10;
const fails = new Map<string, { n: number; first: number }>();

const keyOf = (req: Request) =>
  `${req.ip}|${String(req.body?.username ?? req.body?.email ?? req.body?.identifier ?? '').toLowerCase().slice(0, 80)}`;

export function loginRateLimit(req: Request, res: Response, next: NextFunction) {
  const k = keyOf(req);
  const rec = fails.get(k);
  if (rec && Date.now() - rec.first > WINDOW_MS) fails.delete(k);
  const cur = fails.get(k);
  if (cur && cur.n >= MAX_FAILS) {
    return res.status(429).json({ success: false, message: 'Too many failed attempts. Please wait 15 minutes and try again.' });
  }
  res.on('finish', () => {
    if (res.statusCode === 401) {
      const r = fails.get(k);
      if (r) r.n += 1; else fails.set(k, { n: 1, first: Date.now() });
    } else if (res.statusCode === 200) {
      fails.delete(k);
    }
  });
  next();
}
