import { Response } from 'express';
import prisma from '../config/db';
import { AuthRequest } from '../middleware/auth';

export async function getNotifications(req: AuthRequest, res: Response) {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }

    const notifications = await prisma.notification.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });

    const unreadCount = await prisma.notification.count({
      where: { userId, isRead: false },
    });

    return res.json({ success: true, unreadCount, notifications });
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
    const { title, message, target, groupType, shopId, userIds, type } = req.body;
    if (!title || !message) {
      return res.status(400).json({ success: false, message: 'Title and message are required' });
    }

    // Supervisors can only send messages to HR, Employee Groups, or Individual Employees
    if (req.user?.role === 'SUPERVISOR') {
      const allowedTargets = ['HR', 'GROUP', 'INDIVIDUAL', 'SHOP'];
      if (!allowedTargets.includes(target)) {
        return res.status(403).json({
          success: false,
          message: 'Supervisors can only send messages to HR or Employees',
        });
      }
      if (target === 'GROUP' && (groupType === 'ADMIN' || groupType === 'SUPERVISORS')) {
        return res.status(403).json({
          success: false,
          message: 'Supervisors can only send group messages to Employees',
        });
      }
    }

    let recipientUserIds: string[] = [];

    if (target === 'HR') {
      const hrUsers = await prisma.user.findMany({
        where: {
          status: { not: 'INACTIVE' },
          role: { name: 'HR' },
        },
        select: { id: true },
      });
      recipientUserIds = hrUsers.map((u) => u.id);
    } else if (target === 'ALL') {
      const users = await prisma.user.findMany({
        where: { status: { not: 'INACTIVE' } },
        select: { id: true },
      });
      recipientUserIds = users.map((u) => u.id);
    } else if (target === 'ADMIN' || (target === 'GROUP' && groupType === 'ADMIN')) {
      const admins = await prisma.user.findMany({
        where: {
          status: { not: 'INACTIVE' },
          role: { name: { in: ['SUPER_ADMIN', 'ADMIN'] } },
        },
        select: { id: true },
      });
      recipientUserIds = admins.map((u) => u.id);
    } else if (target === 'SHOP' || (target === 'GROUP' && groupType === 'SHOP')) {
      const targetShopId = String(shopId || '');
      if (!targetShopId) {
        return res.status(400).json({ success: false, message: 'Please select a shop' });
      }
      const [empAssignments, directEmps, supShops] = await Promise.all([
        prisma.employeeShopAssignment.findMany({
          where: { shopId: targetShopId },
          include: { employee: { select: { userId: true } } },
        }),
        prisma.employee.findMany({
          where: { currentShopId: targetShopId },
          select: { userId: true },
        }),
        prisma.supervisorShop.findMany({
          where: { shopId: targetShopId },
          include: { supervisor: { select: { userId: true } } },
        }),
      ]);
      const ids = new Set<string>();
      empAssignments.forEach((a) => { if (a.employee?.userId) ids.add(a.employee.userId); });
      directEmps.forEach((e) => { if (e.userId) ids.add(e.userId); });
      supShops.forEach((s) => { if (s.supervisor?.userId) ids.add(s.supervisor.userId); });
      recipientUserIds = Array.from(ids);
    } else if (target === 'GROUP') {
      if (groupType === 'ALL_EMPLOYEES') {
        const emps = await prisma.employee.findMany({
          where: { employmentStatus: { not: 'TERMINATED' } },
          select: { userId: true },
        });
        recipientUserIds = emps.map((e) => e.userId).filter(Boolean) as string[];
      } else if (groupType === 'SUPERVISORS') {
        const sups = await prisma.supervisor.findMany({
          select: { userId: true },
        });
        recipientUserIds = sups.map((s) => s.userId).filter(Boolean) as string[];
      } else if (groupType === 'PERMANENT') {
        const emps = await prisma.employee.findMany({
          where: { employeeType: 'PERMANENT', employmentStatus: { not: 'TERMINATED' } },
          select: { userId: true },
        });
        recipientUserIds = emps.map((e) => e.userId).filter(Boolean) as string[];
      } else if (groupType === 'TEMPORARY') {
        const emps = await prisma.employee.findMany({
          where: { employeeType: 'TEMPORARY', employmentStatus: { not: 'TERMINATED' } },
          select: { userId: true },
        });
        recipientUserIds = emps.map((e) => e.userId).filter(Boolean) as string[];
      } else if (groupType === 'MARKETING') {
        const emps = await prisma.employee.findMany({
          where: { employeeType: 'MARKETING_EXECUTIVE', employmentStatus: { not: 'TERMINATED' } },
          select: { userId: true },
        });
        recipientUserIds = emps.map((e) => e.userId).filter(Boolean) as string[];
      }
    } else if (target === 'INDIVIDUAL' && Array.isArray(userIds)) {
      const cleanIds = userIds.map((x) => String(x)).filter(Boolean);
      const foundUserIds = new Set<string>();

      // 1. Direct Users
      const directUsers = await prisma.user.findMany({
        where: { id: { in: cleanIds } },
        select: { id: true },
      });
      directUsers.forEach((u) => foundUserIds.add(u.id));

      // 2. Employees (by id or userId)
      const emps = await prisma.employee.findMany({
        where: { OR: [{ id: { in: cleanIds } }, { userId: { in: cleanIds } }] },
        select: { userId: true },
      });
      emps.forEach((e) => { if (e.userId) foundUserIds.add(e.userId); });

      // 3. Supervisors (by id or userId)
      const sups = await prisma.supervisor.findMany({
        where: { OR: [{ id: { in: cleanIds } }, { userId: { in: cleanIds } }] },
        select: { userId: true },
      });
      sups.forEach((s) => { if (s.userId) foundUserIds.add(s.userId); });

      recipientUserIds = Array.from(foundUserIds);
    }

    const uniqueIds = Array.from(new Set(recipientUserIds)).filter(Boolean);
    if (uniqueIds.length === 0) {
      return res.status(400).json({ success: false, message: 'No recipients found for this selection' });
    }

    const notifType = type || 'ANNOUNCEMENT';
    const creations = uniqueIds.map(uId =>
      prisma.notification.create({
        data: {
          userId: uId,
          title: title.trim(),
          message: message.trim(),
          type: notifType,
          isRead: false,
        },
      })
    );

    await Promise.all(creations);

    return res.json({
      success: true,
      message: `Message sent successfully to ${uniqueIds.length} recipient${uniqueIds.length > 1 ? 's' : ''}`,
      recipientsCount: uniqueIds.length,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}
