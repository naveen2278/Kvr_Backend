import { Response } from 'express';
import prisma from '../config/db';
import { AuthRequest } from '../middleware/auth';

export interface RecipientItem {
  userId: string;
  name: string;
  role: 'SUPER_ADMIN' | 'ADMIN' | 'HR' | 'MANAGER' | 'SUPERVISOR' | 'EMPLOYEE';
  subtitle: string;
  shopIds?: string[];
}

export interface ShopOption {
  id: string;
  name: string;
  shopCode?: string;
}

export interface GroupOption {
  key: string;
  label: string;
  description: string;
  requiresShop?: boolean;
}

interface AuthorizedScope {
  role: string;
  recipients: RecipientItem[];
  shops: ShopOption[];
  groups: GroupOption[];
  /** Quick lookup of all userIds this sender is permitted to message */
  allowedUserIds: Set<string>;
  /** Role-bucketed userIds for fast group expansion */
  buckets: {
    supervisors: string[];
    managers: string[];
    hr: string[];
    admins: string[];
    employees: string[];
    /** shopId -> employee userIds in that shop (within sender's authorized scope) */
    shopEmployees: Map<string, string[]>;
  };
}

function addUniqueRecipient(
  list: RecipientItem[],
  seen: Set<string>,
  item: RecipientItem,
  selfUserId: string
) {
  if (!item.userId || item.userId === selfUserId || seen.has(item.userId)) return;
  seen.add(item.userId);
  list.push(item);
}

/**
 * Resolves the exact authorized recipients, shops, and groups for the logged-in user
 * based on the reporting hierarchy. Used by both GET /recipients and POST /send so
 * frontend options and backend authorization are always 100% consistent.
 */
async function resolveAuthorizedMessagingScope(
  userId: string,
  rawRole: string
): Promise<AuthorizedScope> {
  const role = (rawRole || '').toUpperCase();
  const recipients: RecipientItem[] = [];
  const seen = new Set<string>();
  const shopsMap = new Map<string, ShopOption>();
  const groups: GroupOption[] = [];

  const buckets = {
    supervisors: [] as string[],
    managers: [] as string[],
    hr: [] as string[],
    admins: [] as string[],
    employees: [] as string[],
    shopEmployees: new Map<string, string[]>(),
  };

  const addShopEmployee = (shopId: string | null | undefined, empUserId: string | null | undefined) => {
    if (!shopId || !empUserId || empUserId === userId) return;
    const arr = buckets.shopEmployees.get(shopId) || [];
    if (!arr.includes(empUserId)) {
      arr.push(empUserId);
      buckets.shopEmployees.set(shopId, arr);
    }
  };

  if (role === 'EMPLOYEE' || role === 'MARKETING_EXECUTIVE') {
    // Employee -> assigned Supervisor and assigned Manager (separated or group)
    const emp = await prisma.employee.findUnique({
      where: { userId },
      select: {
        id: true,
        managerUserId: true,
        supervisor: {
          select: {
            userId: true,
            fullName: true,
            supervisorCode: true,
            managerUserId: true,
          },
        },
      },
    });

    if (emp?.supervisor?.userId) {
      addUniqueRecipient(
        recipients,
        seen,
        {
          userId: emp.supervisor.userId,
          name: emp.supervisor.fullName || 'Supervisor',
          role: 'SUPERVISOR',
          subtitle: emp.supervisor.supervisorCode
            ? `Supervisor · ${emp.supervisor.supervisorCode}`
            : 'Assigned Supervisor',
        },
        userId
      );
      if (emp.supervisor.userId !== userId) {
        buckets.supervisors.push(emp.supervisor.userId);
      }
    }

    const mgrUserId = emp?.managerUserId || emp?.supervisor?.managerUserId || null;
    if (mgrUserId) {
      const mgr = await prisma.user.findUnique({
        where: { id: mgrUserId },
        select: { id: true, name: true, username: true, status: true },
      });
      if (mgr && mgr.status !== 'INACTIVE') {
        addUniqueRecipient(
          recipients,
          seen,
          {
            userId: mgr.id,
            name: mgr.name || 'Manager',
            role: 'MANAGER',
            subtitle: mgr.username ? `Manager · ${mgr.username}` : 'Assigned Manager',
          },
          userId
        );
        if (mgr.id !== userId) {
          buckets.managers.push(mgr.id);
        }
      }
    }

    groups.push({
      key: 'SUPERVISOR_AND_MANAGER',
      label: 'Supervisor & Manager',
      description: 'Send together to your assigned Supervisor and Manager',
    });
  } else if (role === 'SUPERVISOR') {
    // Supervisor -> assigned Employees, Shop-based Employees, and assigned Manager (separated or group)
    const sup = await prisma.supervisor.findUnique({
      where: { userId },
      select: {
        id: true,
        managerUserId: true,
        assignedShops: {
          select: {
            shopId: true,
            shop: { select: { id: true, name: true, shopCode: true } },
          },
        },
      },
    });

    const assignedShopIds: string[] = [];
    if (sup?.assignedShops) {
      for (const s of sup.assignedShops) {
        if (s.shop) {
          shopsMap.set(s.shop.id, {
            id: s.shop.id,
            name: s.shop.name,
            shopCode: s.shop.shopCode,
          });
          assignedShopIds.push(s.shop.id);
        }
      }
    }

    const [mgr, employees] = await Promise.all([
      sup?.managerUserId
        ? prisma.user.findUnique({
            where: { id: sup.managerUserId },
            select: { id: true, name: true, username: true, status: true },
          })
        : Promise.resolve(null),
      sup
        ? prisma.employee.findMany({
            where: {
              employmentStatus: { not: 'TERMINATED' },
              OR: [
                { supervisorId: sup.id },
                ...(assignedShopIds.length > 0
                  ? [
                      { currentShopId: { in: assignedShopIds } },
                      { shopAssignments: { some: { shopId: { in: assignedShopIds } } } },
                    ]
                  : []),
              ],
            },
            select: {
              userId: true,
              fullName: true,
              employeeCode: true,
              designation: true,
              currentShopId: true,
              shopAssignments: {
                select: {
                  shopId: true,
                  shop: { select: { id: true, name: true, shopCode: true } },
                },
              },
            },
            orderBy: { fullName: 'asc' },
          })
        : Promise.resolve([]),
    ]);

    if (mgr && mgr.status !== 'INACTIVE') {
      addUniqueRecipient(
        recipients,
        seen,
        {
          userId: mgr.id,
          name: mgr.name || 'Manager',
          role: 'MANAGER',
          subtitle: mgr.username ? `Manager · ${mgr.username}` : 'Assigned Manager',
        },
        userId
      );
      if (mgr.id !== userId) buckets.managers.push(mgr.id);
    }

    const extraShopIds = new Set<string>();
    for (const e of employees) {
      if (!e.userId) continue;
      const empShopIds = new Set<string>();
      if (e.currentShopId) {
        empShopIds.add(e.currentShopId);
        if (!shopsMap.has(e.currentShopId)) extraShopIds.add(e.currentShopId);
      }
      for (const a of e.shopAssignments) {
        empShopIds.add(a.shopId);
        if (a.shop && !shopsMap.has(a.shop.id)) {
          shopsMap.set(a.shop.id, {
            id: a.shop.id,
            name: a.shop.name,
            shopCode: a.shop.shopCode,
          });
        }
      }
      const shopIdArr = Array.from(empShopIds);
      shopIdArr.forEach((sid) => addShopEmployee(sid, e.userId));

      addUniqueRecipient(
        recipients,
        seen,
        {
          userId: e.userId,
          name: e.fullName || 'Employee',
          role: 'EMPLOYEE',
          subtitle: `${e.employeeCode || 'Staff'} · ${e.designation || 'Employee'}`,
          shopIds: shopIdArr,
        },
        userId
      );
      if (e.userId !== userId && !buckets.employees.includes(e.userId)) {
        buckets.employees.push(e.userId);
      }
    }

    if (extraShopIds.size > 0) {
      const extraShops = await prisma.shop.findMany({
        where: { id: { in: Array.from(extraShopIds) } },
        select: { id: true, name: true, shopCode: true },
      });
      extraShops.forEach((sh) =>
        shopsMap.set(sh.id, { id: sh.id, name: sh.name, shopCode: sh.shopCode })
      );
    }

    groups.push(
      {
        key: 'ALL_EMPLOYEES',
        label: 'All Assigned Employees',
        description: 'Send to all employees under your supervision',
      },
      {
        key: 'SHOP',
        label: 'Shop-Based Employees',
        description: 'Send to all employees assigned to a specific shop',
        requiresShop: true,
      },
      {
        key: 'EMPLOYEES_AND_MANAGER',
        label: 'Employees & Manager',
        description: 'Send to all your assigned employees and your Manager',
      }
    );
  } else if (role === 'MANAGER') {
    // Manager -> assigned Supervisors, Shop-based Employees, and HR (separated or group)
    const [mgrUser, assignedSups, mgrShops] = await Promise.all([
      prisma.user.findUnique({
        where: { id: userId },
        select: { hrUserId: true },
      }),
      prisma.supervisor.findMany({
        where: { managerUserId: userId, status: { not: 'INACTIVE' } },
        select: {
          id: true,
          userId: true,
          fullName: true,
          supervisorCode: true,
          assignedShops: {
            select: {
              shopId: true,
              shop: { select: { id: true, name: true, shopCode: true } },
            },
          },
        },
        orderBy: { fullName: 'asc' },
      }),
      prisma.managerShop.findMany({
        where: { managerId: userId },
        select: {
          shopId: true,
          shop: { select: { id: true, name: true, shopCode: true } },
        },
      }),
    ]);

    for (const ms of mgrShops) {
      if (ms.shop) {
        shopsMap.set(ms.shop.id, {
          id: ms.shop.id,
          name: ms.shop.name,
          shopCode: ms.shop.shopCode,
        });
      }
    }

    const supIds: string[] = [];
    for (const s of assignedSups) {
      supIds.push(s.id);
      const supShopIds: string[] = [];
      for (const a of s.assignedShops) {
        if (a.shop) {
          shopsMap.set(a.shop.id, {
            id: a.shop.id,
            name: a.shop.name,
            shopCode: a.shop.shopCode,
          });
          supShopIds.push(a.shop.id);
        }
      }
      addUniqueRecipient(
        recipients,
        seen,
        {
          userId: s.userId,
          name: s.fullName || 'Supervisor',
          role: 'SUPERVISOR',
          subtitle: s.supervisorCode ? `Supervisor · ${s.supervisorCode}` : 'Supervisor',
          shopIds: supShopIds,
        },
        userId
      );
      if (s.userId !== userId && !buckets.supervisors.includes(s.userId)) {
        buckets.supervisors.push(s.userId);
      }
    }

    const managedShopIds = Array.from(shopsMap.keys());

    const [hrUsers, employees] = await Promise.all([
      mgrUser?.hrUserId
        ? prisma.user.findMany({
            where: { id: mgrUser.hrUserId, status: { not: 'INACTIVE' } },
            select: { id: true, name: true, username: true },
          })
        : prisma.user.findMany({
            where: { status: { not: 'INACTIVE' }, role: { name: 'HR' } },
            select: { id: true, name: true, username: true },
            orderBy: { name: 'asc' },
          }),
      prisma.employee.findMany({
        where: {
          employmentStatus: { not: 'TERMINATED' },
          OR: [
            { managerUserId: userId },
            ...(supIds.length > 0 ? [{ supervisorId: { in: supIds } }] : []),
            ...(managedShopIds.length > 0
              ? [
                  { currentShopId: { in: managedShopIds } },
                  { shopAssignments: { some: { shopId: { in: managedShopIds } } } },
                ]
              : []),
          ],
        },
        select: {
          userId: true,
          fullName: true,
          employeeCode: true,
          designation: true,
          currentShopId: true,
          shopAssignments: {
            select: {
              shopId: true,
              shop: { select: { id: true, name: true, shopCode: true } },
            },
          },
        },
        orderBy: { fullName: 'asc' },
      }),
    ]);

    for (const h of hrUsers) {
      addUniqueRecipient(
        recipients,
        seen,
        {
          userId: h.id,
          name: h.name || 'HR',
          role: 'HR',
          subtitle: h.username ? `HR · ${h.username}` : 'HR Management',
        },
        userId
      );
      if (h.id !== userId && !buckets.hr.includes(h.id)) {
        buckets.hr.push(h.id);
      }
    }

    const extraShopIds = new Set<string>();
    for (const e of employees) {
      if (!e.userId) continue;
      const empShopIds = new Set<string>();
      if (e.currentShopId) {
        empShopIds.add(e.currentShopId);
        if (!shopsMap.has(e.currentShopId)) extraShopIds.add(e.currentShopId);
      }
      for (const a of e.shopAssignments) {
        empShopIds.add(a.shopId);
        if (a.shop && !shopsMap.has(a.shop.id)) {
          shopsMap.set(a.shop.id, {
            id: a.shop.id,
            name: a.shop.name,
            shopCode: a.shop.shopCode,
          });
        }
      }
      const shopIdArr = Array.from(empShopIds);
      shopIdArr.forEach((sid) => addShopEmployee(sid, e.userId));

      addUniqueRecipient(
        recipients,
        seen,
        {
          userId: e.userId,
          name: e.fullName || 'Employee',
          role: 'EMPLOYEE',
          subtitle: `${e.employeeCode || 'Staff'} · ${e.designation || 'Employee'}`,
          shopIds: shopIdArr,
        },
        userId
      );
      if (e.userId !== userId && !buckets.employees.includes(e.userId)) {
        buckets.employees.push(e.userId);
      }
    }

    if (extraShopIds.size > 0) {
      const extraShops = await prisma.shop.findMany({
        where: { id: { in: Array.from(extraShopIds) } },
        select: { id: true, name: true, shopCode: true },
      });
      extraShops.forEach((sh) =>
        shopsMap.set(sh.id, { id: sh.id, name: sh.name, shopCode: sh.shopCode })
      );
    }

    groups.push(
      {
        key: 'SUPERVISORS',
        label: 'All Assigned Supervisors',
        description: 'Send to all supervisors reporting to you',
      },
      {
        key: 'SHOP',
        label: 'Shop-Based Employees',
        description: 'Send to all employees in a selected shop',
        requiresShop: true,
      },
      {
        key: 'ALL_EMPLOYEES',
        label: 'All Team Employees',
        description: 'Send to all employees across your shops and supervisors',
      },
      {
        key: 'TEAM_ALL',
        label: 'Supervisors & Employees',
        description: 'Send to all your supervisors and employees together',
      },
      {
        key: 'HR',
        label: 'HR Management',
        description: 'Send to your assigned HR',
      }
    );
  } else if (role === 'HR') {
    // HR -> Managers and Admin / Super Admin (separated or group)
    const [assignedManagers, admins] = await Promise.all([
      prisma.user.findMany({
        where: {
          status: { not: 'INACTIVE' },
          role: { name: 'MANAGER' },
          hrUserId: userId,
        },
        select: { id: true, name: true, username: true },
        orderBy: { name: 'asc' },
      }),
      prisma.user.findMany({
        where: {
          status: { not: 'INACTIVE' },
          role: { name: { in: ['SUPER_ADMIN', 'ADMIN'] } },
        },
        select: { id: true, name: true, username: true, role: { select: { name: true } } },
        orderBy: { name: 'asc' },
      }),
    ]);

    // Fallback to all active managers if none explicitly linked via hrUserId yet
    const managers =
      assignedManagers.length > 0
        ? assignedManagers
        : await prisma.user.findMany({
            where: {
              status: { not: 'INACTIVE' },
              role: { name: 'MANAGER' },
            },
            select: { id: true, name: true, username: true },
            orderBy: { name: 'asc' },
          });

    for (const m of managers) {
      addUniqueRecipient(
        recipients,
        seen,
        {
          userId: m.id,
          name: m.name || 'Manager',
          role: 'MANAGER',
          subtitle: m.username ? `Manager · ${m.username}` : 'Manager',
        },
        userId
      );
      if (m.id !== userId && !buckets.managers.includes(m.id)) {
        buckets.managers.push(m.id);
      }
    }

    for (const a of admins) {
      addUniqueRecipient(
        recipients,
        seen,
        {
          userId: a.id,
          name: a.name || 'Admin',
          role: a.role?.name === 'SUPER_ADMIN' ? 'SUPER_ADMIN' : 'ADMIN',
          subtitle: a.role?.name === 'SUPER_ADMIN' ? 'Super Admin' : 'Admin',
        },
        userId
      );
      if (a.id !== userId && !buckets.admins.includes(a.id)) {
        buckets.admins.push(a.id);
      }
    }

    groups.push(
      {
        key: 'MANAGERS',
        label: 'All Managers',
        description: 'Send to all managers under your HR scope',
      },
      {
        key: 'ADMIN',
        label: 'Admin / Super Admin',
        description: 'Send to Admin / Super Admin',
      },
      {
        key: 'MANAGERS_AND_ADMIN',
        label: 'Managers & Admin',
        description: 'Send to both Managers and Admin together',
      }
    );
  } else {
    // SUPER_ADMIN / ADMIN -> Everyone
    const [allUsers, allShops, allEmps] = await Promise.all([
      prisma.user.findMany({
        where: { status: { not: 'INACTIVE' } },
        select: {
          id: true,
          name: true,
          username: true,
          role: { select: { name: true } },
        },
        orderBy: { name: 'asc' },
      }),
      prisma.shop.findMany({
        where: { status: { not: 'INACTIVE' } },
        select: { id: true, name: true, shopCode: true },
        orderBy: { name: 'asc' },
      }),
      prisma.employee.findMany({
        where: { employmentStatus: { not: 'TERMINATED' } },
        select: {
          userId: true,
          currentShopId: true,
          shopAssignments: { select: { shopId: true } },
        },
      }),
    ]);

    allShops.forEach((sh) =>
      shopsMap.set(sh.id, { id: sh.id, name: sh.name, shopCode: sh.shopCode })
    );

    const empShopsByUser = new Map<string, string[]>();
    for (const e of allEmps) {
      if (!e.userId) continue;
      const sids = new Set<string>();
      if (e.currentShopId) sids.add(e.currentShopId);
      e.shopAssignments.forEach((a) => sids.add(a.shopId));
      const arr = Array.from(sids);
      empShopsByUser.set(e.userId, arr);
      arr.forEach((sid) => addShopEmployee(sid, e.userId));
    }

    for (const u of allUsers) {
      const rName = (u.role?.name || 'EMPLOYEE').toUpperCase();
      const mappedRole: RecipientItem['role'] =
        rName === 'SUPER_ADMIN'
          ? 'SUPER_ADMIN'
          : rName === 'ADMIN'
          ? 'ADMIN'
          : rName === 'HR'
          ? 'HR'
          : rName === 'MANAGER'
          ? 'MANAGER'
          : rName === 'SUPERVISOR'
          ? 'SUPERVISOR'
          : 'EMPLOYEE';

      addUniqueRecipient(
        recipients,
        seen,
        {
          userId: u.id,
          name: u.name || u.username || 'User',
          role: mappedRole,
          subtitle: u.username ? `${rName} · ${u.username}` : rName,
          shopIds: empShopsByUser.get(u.id),
        },
        userId
      );

      if (u.id !== userId) {
        if (mappedRole === 'HR') buckets.hr.push(u.id);
        else if (mappedRole === 'MANAGER') buckets.managers.push(u.id);
        else if (mappedRole === 'SUPERVISOR') buckets.supervisors.push(u.id);
        else if (mappedRole === 'SUPER_ADMIN' || mappedRole === 'ADMIN') buckets.admins.push(u.id);
        else buckets.employees.push(u.id);
      }
    }

    groups.push(
      { key: 'ALL', label: 'All Staff', description: 'Broadcast to all active users' },
      { key: 'HR', label: 'All HR', description: 'Send to all HR users' },
      { key: 'MANAGERS', label: 'All Managers', description: 'Send to all Managers' },
      { key: 'SUPERVISORS', label: 'All Supervisors', description: 'Send to all Supervisors' },
      { key: 'ALL_EMPLOYEES', label: 'All Employees', description: 'Send to all active Employees' },
      {
        key: 'SHOP',
        label: 'Shop-Based Employees',
        description: 'Send to employees in a selected shop',
        requiresShop: true,
      }
    );
  }

  return {
    role,
    recipients,
    shops: Array.from(shopsMap.values()).sort((a, b) => a.name.localeCompare(b.name)),
    groups,
    allowedUserIds: seen,
    buckets,
  };
}

export async function getNotifications(req: AuthRequest, res: Response) {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }

    const [notifications, unreadCount] = await Promise.all([
      prisma.notification.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        take: 50,
      }),
      prisma.notification.count({
        where: { userId, isRead: false },
      }),
    ]);

    return res.json({ success: true, unreadCount, notifications });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function getMessageRecipients(req: AuthRequest, res: Response) {
  try {
    const userId = req.user?.id;
    const role = req.user?.role;
    if (!userId || !role) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }

    const scope = await resolveAuthorizedMessagingScope(userId, role);
    return res.json({
      success: true,
      role: scope.role,
      recipients: scope.recipients,
      shops: scope.shops,
      groups: scope.groups,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function markNotificationAsRead(req: AuthRequest, res: Response) {
  try {
    const id = String(req.params.id);
    await prisma.notification.update({
      where: { id },
      data: { isRead: true },
    });

    return res.json({ success: true, message: 'Marked as read' });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function markAllNotificationsAsRead(req: AuthRequest, res: Response) {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }

    await prisma.notification.updateMany({
      where: { userId, isRead: false },
      data: { isRead: true },
    });

    return res.json({ success: true, message: 'All marked as read' });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function sendNotification(req: AuthRequest, res: Response) {
  try {
    const senderId = req.user?.id;
    const senderRole = (req.user?.role || '').toUpperCase();
    if (!senderId || !senderRole) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }

    const { title, message, target, groupType, shopId, userIds, type, attachment } = req.body;
    if (!title || !String(title).trim() || (!message?.toString().trim() && !attachment)) {
      return res.status(400).json({ success: false, message: 'Title and message or file attachment are required' });
    }

    const scope = await resolveAuthorizedMessagingScope(senderId, senderRole);
    const allowedGroupKeys = new Set(scope.groups.map((g) => g.key));
    let recipientUserIds: string[] = [];

    const normalizedTarget = String(target || '').toUpperCase();
    const normalizedGroup = String(groupType || '').toUpperCase();

    if (normalizedTarget === 'INDIVIDUAL') {
      if (!Array.isArray(userIds) || userIds.length === 0) {
        return res.status(400).json({ success: false, message: 'Please select at least one recipient' });
      }
      const requested = userIds.map((x: any) => String(x)).filter(Boolean);
      const unauthorized = requested.filter((id) => !scope.allowedUserIds.has(id));
      if (unauthorized.length > 0) {
        return res.status(403).json({
          success: false,
          message: 'You are not authorized to message one or more selected recipients',
        });
      }
      recipientUserIds = requested;
    } else if (normalizedTarget === 'GROUP' || normalizedTarget === 'SHOP' || normalizedTarget === 'HR' || normalizedTarget === 'ADMIN' || normalizedTarget === 'ALL') {
      // Map legacy/direct target shorthands into the canonical group key
      const effectiveGroup =
        normalizedTarget === 'GROUP'
          ? normalizedGroup
          : normalizedTarget;

      if (!allowedGroupKeys.has(effectiveGroup)) {
        return res.status(403).json({
          success: false,
          message: `Your role (${senderRole}) is not authorized to send to group "${effectiveGroup}"`,
        });
      }

      switch (effectiveGroup) {
        case 'SUPERVISOR_AND_MANAGER':
          recipientUserIds = [...scope.buckets.supervisors, ...scope.buckets.managers];
          break;
        case 'ALL_EMPLOYEES':
          recipientUserIds = [...scope.buckets.employees];
          break;
        case 'EMPLOYEES_AND_MANAGER':
          recipientUserIds = [...scope.buckets.employees, ...scope.buckets.managers];
          break;
        case 'SUPERVISORS':
          recipientUserIds = [...scope.buckets.supervisors];
          break;
        case 'TEAM_ALL':
          recipientUserIds = [...scope.buckets.supervisors, ...scope.buckets.employees];
          break;
        case 'HR':
          recipientUserIds = [...scope.buckets.hr];
          break;
        case 'MANAGERS':
          recipientUserIds = [...scope.buckets.managers];
          break;
        case 'ADMIN':
          recipientUserIds = [...scope.buckets.admins];
          break;
        case 'MANAGERS_AND_ADMIN':
          recipientUserIds = [...scope.buckets.managers, ...scope.buckets.admins];
          break;
        case 'ALL':
          recipientUserIds = Array.from(scope.allowedUserIds);
          break;
        case 'SHOP': {
          const targetShopId = String(shopId || '');
          if (!targetShopId) {
            return res.status(400).json({ success: false, message: 'Please select a shop' });
          }
          const hasShop = scope.shops.some((s) => s.id === targetShopId);
          if (!hasShop) {
            return res.status(403).json({
              success: false,
              message: 'You are not authorized to message employees in this shop',
            });
          }
          recipientUserIds = scope.buckets.shopEmployees.get(targetShopId) || [];
          break;
        }
        default:
          return res.status(400).json({ success: false, message: 'Invalid recipient group' });
      }
    } else {
      return res.status(400).json({ success: false, message: 'Invalid recipient target' });
    }

    const uniqueIds = Array.from(new Set(recipientUserIds)).filter((id) => id && id !== senderId);
    if (uniqueIds.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'No recipients found for this selection',
      });
    }

    const safeAttachment =
      attachment && typeof attachment === 'object' && attachment.fileName && attachment.fileData
        ? {
            fileName: String(attachment.fileName).slice(0, 120),
            fileMime: String(attachment.fileMime || 'application/octet-stream').slice(0, 80),
            fileData: String(attachment.fileData),
            fileSize: Number(attachment.fileSize || 0),
          }
        : null;

    const notifType = type || 'ANNOUNCEMENT';
    const sender = await prisma.user.findUnique({
      where: { id: senderId },
      select: { name: true },
    });
    const dataJson = JSON.stringify({
      senderId,
      senderName: sender?.name || senderRole,
      senderRole,
      target: normalizedTarget,
      groupType: normalizedGroup || null,
      ...(safeAttachment ? { attachment: safeAttachment } : {}),
    });

    const msgBody = String(message || '').trim() || (safeAttachment ? `Sent file: ${safeAttachment.fileName}` : '');

    // Single bulk insert instead of N sequential creates
    await prisma.notification.createMany({
      data: uniqueIds.map((uId) => ({
        userId: uId,
        title: String(title).trim(),
        message: msgBody,
        type: notifType,
        isRead: false,
        dataJson,
      })),
    });

    return res.json({
      success: true,
      message: `Message sent successfully to ${uniqueIds.length} recipient${uniqueIds.length > 1 ? 's' : ''}`,
      recipientsCount: uniqueIds.length,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}
