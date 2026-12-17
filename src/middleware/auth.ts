import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import prisma from '../config/db';

export interface AuthRequest extends Request {
  user?: {
    id: string;
    email: string;
    name: string;
    role: string;
    roleId: string;
    employeeId?: string;
    supervisorId?: string;
  };
}

const JWT_SECRET = process.env.JWT_SECRET || 'geo_workforce_jwt_super_secret_key_2026_xyz';

type CachedAuthUser = {
  user: NonNullable<AuthRequest['user']>;
  expiresAt: number;
};

// Short-lived in-memory auth cache (60s TTL) to avoid a 4-collection MongoDB lookup on every single request.
const AUTH_CACHE_TTL_MS = 60_000;
const authUserCache = new Map<string, CachedAuthUser>();

export function invalidateAuthCache(userId?: string) {
  if (userId) {
    authUserCache.delete(userId);
  } else {
    authUserCache.clear();
  }
}

export async function authenticateToken(req: AuthRequest, res: Response, next: NextFunction) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({ success: false, message: 'Access token required' });
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET) as any;
    const userId = String(decoded.id || '');
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Invalid token. Please re-login.' });
    }

    const now = Date.now();
    const cached = authUserCache.get(userId);
    if (cached && cached.expiresAt > now) {
      req.user = cached.user;
      return next();
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        name: true,
        status: true,
        roleId: true,
        role: { select: { name: true } },
        employee: { select: { id: true } },
        supervisor: { select: { id: true } },
      },
    });

    if (!user || user.status !== 'ACTIVE') {
      authUserCache.delete(userId);
      return res.status(401).json({ success: false, message: 'User not active or invalid. Please re-login.' });
    }

    // Users with a temporary password may choose "Later" and continue using the app;
    // the app shows a daily reminder until mustChangePassword is cleared via /api/auth/change-password.

    const authUser: NonNullable<AuthRequest['user']> = {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role.name,
      roleId: user.roleId,
      employeeId: user.employee?.id,
      supervisorId: user.supervisor?.id,
    };

    if (authUserCache.size > 2000) {
      authUserCache.clear();
    }
    authUserCache.set(userId, { user: authUser, expiresAt: now + AUTH_CACHE_TTL_MS });

    req.user = authUser;

    next();
  } catch (error) {
    return res.status(401).json({ success: false, message: 'Invalid or expired token. Please re-login.' });
  }
}

export function requireRole(allowedRoles: string[]) {
  return (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }

    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: `Forbidden: Requires one of [${allowedRoles.join(', ')}] role`,
      });
    }

    next();
  };
}

export async function createAuditLog(
  userId: string | undefined,
  action: string,
  entity: string,
  entityId?: string,
  details?: string,
  req?: Request
) {
  try {
    await prisma.auditLog.create({
      data: {
        userId: userId || null,
        action,
        entity,
        entityId: entityId ? String(entityId) : null,
        details: details || null,
        ipAddress: req?.ip || req?.socket.remoteAddress || '127.0.0.1',
        userAgent: req?.headers['user-agent'] || 'API Client',
      },
    });
  } catch (err) {
    console.error('Failed to write audit log:', err);
  }
}
