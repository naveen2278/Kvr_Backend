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

const DEFAULT_MATRIX: Record<string, string[]> = {
  HR: ['DASHBOARD_VIEW', 'EMPLOYEE_MANAGE', 'SHOP_MANAGE', 'VENDOR_MANAGE', 'SHIFT_MANAGE', 'ATTENDANCE_VIEW', 'LEAVE_MANAGE', 'REPORTS_VIEW'],
  SUPERVISOR: ['DASHBOARD_VIEW', 'SHIFT_MANAGE', 'ATTENDANCE_VIEW', 'LEAVE_MANAGE', 'REPORTS_VIEW'],
  EMPLOYEE: ['ATTENDANCE_PUNCH', 'LEAVE_APPLY'],
};

/** The matrix is fixed: every load re-applies the default permissions so the screen always shows them. */
async function ensureDefaultMatrix() {
  const roles = await prisma.role.findMany();
  const perms = await prisma.permission.findMany();
  const current = await prisma.rolePermission.findMany();
  const has = new Set(current.map((c) => `${c.roleId}:${c.permissionId}`));
  const want = new Set<string>();

  for (const r of roles) {
    if (r.name === 'MARKETING_EXECUTIVE') continue;
    const codes = r.name === 'SUPER_ADMIN' ? perms.map((p) => p.code) : DEFAULT_MATRIX[r.name] || [];
    for (const p of perms.filter((x) => codes.includes(x.code))) {
      const key = `${r.id}:${p.id}`;
      want.add(key);
      if (!has.has(key)) {
        await prisma.rolePermission.create({ data: { roleId: r.id, permissionId: p.id } }).catch(() => {});
      }
    }
  }
  for (const c of current) {
    const role = roles.find((r) => r.id === c.roleId);
    if (!role || role.name === 'MARKETING_EXECUTIVE') continue;
    if (!want.has(`${c.roleId}:${c.permissionId}`)) {
      await prisma.rolePermission.deleteMany({ where: { roleId: c.roleId, permissionId: c.permissionId } });
    }
  }
}

export async function getRolesAndPermissions(req: AuthRequest, res: Response) {
  try {
    // Best effort: keep the stored matrix in step with the defaults (errors are logged, not hidden)
    await ensureDefaultMatrix().catch((e) => console.error('Permission matrix sync failed:', e?.message || e));

    const permissions = await prisma.permission.findMany();

    // The matrix is fixed, so the response is built straight from the defaults.
    const roleNames = ['SUPER_ADMIN', 'HR', 'SUPERVISOR', 'EMPLOYEE'];
    const roles = roleNames.map((name) => {
      const codes = name === 'SUPER_ADMIN' ? permissions.map((p) => p.code) : DEFAULT_MATRIX[name] || [];
      return {
        name,
        permissions: permissions.filter((p) => codes.includes(p.code)).map((p) => ({ permission: p })),
      };
    });

    return res.json({ success: true, roles, permissions });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}
