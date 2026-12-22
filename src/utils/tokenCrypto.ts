import crypto from 'crypto';
import jwt from 'jsonwebtoken';

const RAW_KEY =
  process.env.OAUTH_ENCRYPTION_KEY ||
  process.env.JWT_SECRET ||
  'geo_workforce_jwt_super_secret_key_2026_xyz';

function deriveKey(): Buffer {
  return crypto.createHash('sha256').update(RAW_KEY).digest();
}

export function encryptToken(plainText: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64')}.${tag.toString('base64')}.${encrypted.toString('base64')}`;
}

export function decryptToken(payload: string): string {
  const parts = String(payload || '').split('.');
  if (parts.length !== 3) {
    throw new Error('Invalid encrypted token payload');
  }
  const iv = Buffer.from(parts[0], 'base64');
  const tag = Buffer.from(parts[1], 'base64');
  const encrypted = Buffer.from(parts[2], 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', deriveKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
}

export function signOAuthState(data: { userId: string; provider: 'GMAIL' | 'OUTLOOK'; returnUrl?: string }): string {
  return jwt.sign(data, RAW_KEY, { expiresIn: '15m' });
}

export function verifyOAuthState(state: string): { userId: string; provider: 'GMAIL' | 'OUTLOOK'; returnUrl?: string } {
  return jwt.verify(state, RAW_KEY) as { userId: string; provider: 'GMAIL' | 'OUTLOOK'; returnUrl?: string };
}
