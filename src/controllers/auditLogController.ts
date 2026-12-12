import { Response } from 'express';
import prisma from '../config/db';
import { AuthRequest, createAuditLog } from '../middleware/auth';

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

export const DEFAULT_MATRIX: Record<string, string[]> = {
  HR: [
    'DASHBOARD_VIEW',
    'EMPLOYEE_MANAGE',
    'SHOP_MANAGE',
    'VENDOR_MANAGE',
    'SHIFT_MANAGE',
    'ATTENDANCE_VIEW',
    'LEAVE_MANAGE',
    'REPORTS_VIEW',
  ],
  MANAGER: [
    'DASHBOARD_VIEW',
    'EMPLOYEE_MANAGE',
    'SHOP_MANAGE',
    'SHIFT_MANAGE',
    'ATTENDANCE_VIEW',
    'LEAVE_MANAGE',
    'REPORTS_VIEW',
  ],
  SUPERVISOR: [
    'DASHBOARD_VIEW',
    'SHIFT_MANAGE',
    'ATTENDANCE_VIEW',
    'LEAVE_MANAGE',
    'REPORTS_VIEW',
  ],
  EMPLOYEE: [
    'ATTENDANCE_PUNCH',
    'LEAVE_APPLY',
  ],
};

const PERMISSION_ORDER: string[] = [
  'DASHBOARD_VIEW',
  'EMPLOYEE_MANAGE',
  'SHOP_MANAGE',
  'VENDOR_MANAGE',
  'SHIFT_MANAGE',
  'ATTENDANCE_VIEW',
  'ATTENDANCE_PUNCH',
  'LEAVE_MANAGE',
  'LEAVE_APPLY',
  'MARKETING_MANAGE',
  'REPORTS_VIEW',
  'SETTINGS_MANAGE',
];

/**
 * Ensures default permissions exist in MongoDB.
 * force = false: only initializes roles that have 0 permissions (preserves saved customizations).
 * force = true: wipes and restores the system DEFAULT_MATRIX.
 */
export async function ensureDefaultMatrix(force = false) {
  const roles = await prisma.role.findMany();
  const perms = await prisma.permission.findMany();

  // Super Admin always maintains all permissions
  const superAdminRole = roles.find((r) => r.name === 'SUPER_ADMIN');
  if (superAdminRole) {
    const superAdminRps = await prisma.rolePermission.findMany({
      where: { roleId: superAdminRole.id },
    });
    const superAdminPermIds = new Set(superAdminRps.map((rp) => rp.permissionId));
    for (const p of perms) {
      if (!superAdminPermIds.has(p.id)) {
        await prisma.rolePermission.create({
          data: { roleId: superAdminRole.id, permissionId: p.id },
        }).catch(() => {});
      }
    }
  }

  // HR, Supervisor, Employee
  for (const r of roles) {
    if (r.name === 'SUPER_ADMIN' || r.name === 'MARKETING_EXECUTIVE') continue;
    const defaultCodes = DEFAULT_MATRIX[r.name] || [];
    const currentRps = await prisma.rolePermission.findMany({ where: { roleId: r.id } });

    if (force || currentRps.length === 0) {
      if (force && currentRps.length > 0) {
        await prisma.rolePermission.deleteMany({ where: { roleId: r.id } });
      }
      const targetPerms = perms.filter((p) => defaultCodes.includes(p.code));
      for (const p of targetPerms) {
        await prisma.rolePermission.create({
          data: { roleId: r.id, permissionId: p.id },
        }).catch(() => {});
      }
    }
  }
}

export async function getRolesAndPermissions(req: AuthRequest, res: Response) {
  try {
    // Only seed missing/empty roles, never overwrite saved changes
    await ensureDefaultMatrix(false).catch((e) =>
      console.error('Permission matrix check failed:', e?.message || e)
    );

    const rawPermissions = await prisma.permission.findMany();
    const permissions = [...rawPermissions].sort((a, b) => {
      const idxA = PERMISSION_ORDER.indexOf(a.code);
      const idxB = PERMISSION_ORDER.indexOf(b.code);
      if (idxA !== -1 && idxB !== -1) return idxA - idxB;
      if (idxA !== -1) return -1;
      if (idxB !== -1) return 1;
      return a.name.localeCompare(b.name);
    });

    const roleNames = ['SUPER_ADMIN', 'HR', 'MANAGER', 'SUPERVISOR', 'EMPLOYEE'];
    const rolesFromDb = await prisma.role.findMany({
      where: { name: { in: roleNames } },
      include: {
        permissions: {
          include: {
            permission: true,
          },
        },
      },
    });

    const roles = roleNames.map((name) => {
      const r = rolesFromDb.find((x) => x.name === name);
      if (name === 'SUPER_ADMIN') {
        return {
          id: r?.id,
          name,
          displayName: r?.displayName || 'Super Administrator',
          permissions: permissions.map((p) => ({ permission: p })),
        };
      }
      return {
        id: r?.id,
        name,
        displayName: r?.displayName || name,
        permissions: r?.permissions || [],
      };
    });

    return res.json({ success: true, roles, permissions });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function updateRolesAndPermissions(req: AuthRequest, res: Response) {
  try {
    const { matrix, reset } = req.body;

    if (reset) {
      await ensureDefaultMatrix(true);
      await createAuditLog(
        req.user?.id,
        'RESET_ROLES_PERMISSIONS',
        'RolePermission',
        undefined,
        'Reset role permissions matrix to system defaults',
        req
      );
      return getRolesAndPermissions(req, res);
    }

    if (!matrix || typeof matrix !== 'object') {
      return res.status(400).json({
        success: false,
        message: 'Invalid permissions matrix payload. Expected { matrix: { [role]: [permissionCodes] } }',
      });
    }

    const allRoles = await prisma.role.findMany();
    const allPerms = await prisma.permission.findMany();

    const allowedTargetRoles = ['HR', 'MANAGER', 'SUPERVISOR', 'EMPLOYEE'];
    const updatedRoleNames: string[] = [];

    for (const [roleName, codes] of Object.entries(matrix)) {
      if (!allowedTargetRoles.includes(roleName)) continue;
      if (!Array.isArray(codes)) continue;

      const role = allRoles.find((r) => r.name === roleName);
      if (!role) continue;

      const targetPerms = allPerms.filter((p) => (codes as string[]).includes(p.code));
      const targetPermIds = targetPerms.map((p) => p.id);

      // Remove current role permissions
      await prisma.rolePermission.deleteMany({
        where: { roleId: role.id },
      });

      // Insert updated role permissions
      if (targetPermIds.length > 0) {
        await prisma.rolePermission.createMany({
          data: targetPermIds.map((pId) => ({
            roleId: role.id,
            permissionId: pId,
          })),
        });
      }

      updatedRoleNames.push(roleName);
    }

    // Ensure SUPER_ADMIN has all permissions
    const superAdmin = allRoles.find((r) => r.name === 'SUPER_ADMIN');
    if (superAdmin) {
      const saExisting = await prisma.rolePermission.findMany({ where: { roleId: superAdmin.id } });
      const saHasIds = new Set(saExisting.map((x) => x.permissionId));
      for (const p of allPerms) {
        if (!saHasIds.has(p.id)) {
          await prisma.rolePermission.create({
            data: { roleId: superAdmin.id, permissionId: p.id },
          }).catch(() => {});
        }
      }
    }

    await createAuditLog(
      req.user?.id,
      'UPDATE_ROLES_PERMISSIONS',
      'RolePermission',
      undefined,
      `Updated permissions matrix for: ${updatedRoleNames.join(', ')}`,
      req
    );

    return getRolesAndPermissions(req, res);
  } catch (error: any) {
    console.error('Failed to update roles & permissions:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function resetRolesAndPermissions(req: AuthRequest, res: Response) {
  try {
    await ensureDefaultMatrix(true);
    await createAuditLog(
      req.user?.id,
      'RESET_ROLES_PERMISSIONS',
      'RolePermission',
      undefined,
      'Reset role permissions matrix to system defaults',
      req
    );
    return getRolesAndPermissions(req, res);
  } catch (error: any) {
    console.error('Failed to reset roles & permissions:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
}
