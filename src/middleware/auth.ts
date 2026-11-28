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

export async function authenticateToken(req: AuthRequest, res: Response, next: NextFunction) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({ success: false, message: 'Access token required' });
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET) as any;
    const user = await prisma.user.findUnique({
      where: { id: decoded.id },
      include: {
        role: true,
        employee: true,
        supervisor: true,
      },
    });

    if (!user || user.status !== 'ACTIVE') {
      return res.status(401).json({ success: false, message: 'User not active or invalid. Please re-login.' });
    }

    // Temporary (default) credentials must be replaced before anything else can be used.
    if (user.mustChangePassword && !req.originalUrl.startsWith('/api/auth/')) {
      return res.status(403).json({
        success: false,
        code: 'PASSWORD_CHANGE_REQUIRED',
        message: 'You must change your temporary password before continuing',
      });
    }

    req.user = {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role.name,
      roleId: user.roleId,
      employeeId: user.employee?.id,
      supervisorId: user.supervisor?.id,
    };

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
