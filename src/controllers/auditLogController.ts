import { Response } from 'express';
import prisma from '../config/db';
import { AuthRequest } from '../middleware/auth';

export async function getAuditLogs(req: AuthRequest, res: Response) {
  try {
    const { action, entity } = req.query;
    const where: any = {};
    if (action) where.action = String(action);
    if (entity) where.entity = String(entity);

    const logs = await prisma.auditLog.findMany({
      where,
      include: { user: true },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });

    return res.json({ success: true, count: logs.length, logs });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function getRolesAndPermissions(req: AuthRequest, res: Response) {
  try {
    const roles = await prisma.role.findMany({
      include: {
        permissions: { include: { permission: true } },
      },
    });
    const permissions = await prisma.permission.findMany();

    return res.json({ success: true, roles, permissions });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}
