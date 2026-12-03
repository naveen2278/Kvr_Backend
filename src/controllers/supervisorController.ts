import { Response } from 'express';
import bcrypt from 'bcryptjs';
import prisma from '../config/db';
import { AuthRequest, createAuditLog } from '../middleware/auth';
import { takeNext } from '../utils/sequence';

export async function getSupervisors(req: AuthRequest, res: Response) {
  try {
    const userRole = req.user?.role;
    const userId = req.user?.id;

    let where: any = { status: 'ACTIVE' };
    if (userRole === 'HR' && userId) {
      where.hrUserId = userId;
    }

    const supervisors = await prisma.supervisor.findMany({
      where,
      include: {
        user: {
          select: {
            id: true,
            username: true,
            email: true,
            phone: true,
            status: true,
            district: true,
            state: true,
            avatarUrl: true,
          },
        },
        assignedShops: {
          include: {
            shop: {
              select: {
                id: true,
                name: true,
                shopCode: true,
                district: true,
                address: true,
                geofenceRadius: true,
              },
            },
          },
        },
        employees: {
          where: { employmentStatus: 'ACTIVE' },
          select: {
            id: true,
            fullName: true,
            employeeCode: true,
            designation: true,
            employeeType: true,
            profilePhoto: true,
            user: { select: { avatarUrl: true } },
          },
        },
      },
      orderBy: { fullName: 'asc' },
    });

    const formatted = (supervisors as any[]).map((s) => ({
      id: s.id,
      supervisorCode: s.supervisorCode,
      fullName: s.fullName,
      phone: s.phone,
      department: s.department || 'Retail & Field Operations',
      status: s.status,
      avatarUrl: s.user?.avatarUrl || null,
      user: s.user,
      assignedShops: (s.assignedShops || []).map((as: any) => as.shop),
      employeesCount: (s.employees || []).length,
      employees: (s.employees || []).map((e: any) => ({
        ...e,
        profilePhoto: e.user?.avatarUrl || e.profilePhoto || null,
        avatarUrl: e.user?.avatarUrl || e.profilePhoto || null,
      })),
      createdAt: s.createdAt,
    }));

    return res.json({ success: true, count: formatted.length, supervisors: formatted });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function createSupervisor(req: AuthRequest, res: Response) {
  try {
    const {
      fullName,
      firstName,
      lastName,
      email,
      phone,
      shopId,
      shopIds,
      department,
      password,
    } = req.body;

    const trimmedName = (fullName || `${firstName || ''} ${lastName || ''}`).trim();
    if (!trimmedName) {
      return res.status(400).json({ success: false, message: 'Full name is required' });
    }
    if (!phone) {
      return res.status(400).json({ success: false, message: 'Phone number is required' });
    }

    const supRole = await prisma.role.findUnique({ where: { name: 'SUPERVISOR' } });
    if (!supRole) {
      return res.status(500).json({ success: false, message: 'SUPERVISOR role not found in database' });
    }

    let ids = await takeNext('SUPERVISOR');
    for (let i = 0; i < 5 && (await prisma.user.findFirst({ where: { username: ids.username.toLowerCase() }, select: { id: true } })); i++) {
      ids = await takeNext('SUPERVISOR');
    }

    const finalEmail = (email && email.trim()) ? email.trim().toLowerCase() : `${ids.username.toLowerCase()}@kvrbest.in`;

    const existing = await prisma.user.findFirst({
      where: {
        OR: [
          { email: finalEmail },
          { phone: phone.trim() },
        ],
      },
      select: { id: true, email: true, phone: true },
    });
    if (existing) {
      const field = existing.email === finalEmail ? 'Email' : 'Phone number';
      return res.status(400).json({ success: false, message: `${field} is already in use by another account.` });
    }

    const defaultPwd = password && password.trim().length >= 6 ? password.trim() : `${ids.username}@123`;
    const passwordHash = await bcrypt.hash(defaultPwd, 10);

    const nameParts = trimmedName.split(' ');
    const fName = firstName || nameParts[0];
    const lName = lastName || (nameParts.slice(1).join(' ') || '-');

    const hrUserId = req.user?.id;

    const targetShopIds: string[] = [];
    if (Array.isArray(shopIds)) {
      targetShopIds.push(...shopIds.filter(Boolean));
    } else if (shopId) {
      targetShopIds.push(shopId);
    }

    const created = await prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          email: finalEmail,
          username: ids.username,
          passwordHash,
          name: trimmedName,
          firstName: fName,
          lastName: lName,
          phone: phone.trim(),
          roleId: supRole.id,
          status: 'ACTIVE',
          mustChangePassword: true,
          createdById: hrUserId,
        },
      });

      const supervisor = await tx.supervisor.create({
        data: {
          supervisorCode: ids.supervisorCode!,
          userId: user.id,
          hrUserId: hrUserId,
          fullName: trimmedName,
          phone: phone.trim(),
          department: department || 'Retail & Field Operations',
          status: 'ACTIVE',
        },
      });

      for (const sId of targetShopIds) {
        await tx.supervisorShop.create({
          data: {
            supervisorId: supervisor.id,
            shopId: sId,
          },
        });
      }

      return { user, supervisor, tempPassword: defaultPwd };
    });

    await createAuditLog(
      req.user?.id,
      'CREATE_SUPERVISOR',
      'Supervisor',
      created.supervisor.id,
      `Created supervisor ${created.supervisor.supervisorCode} (${trimmedName}) with username ${ids.username}`,
      req
    );

    return res.status(201).json({
      success: true,
      message: 'Supervisor created successfully',
      data: {
        id: created.supervisor.id,
        supervisorCode: created.supervisor.supervisorCode,
        fullName: created.supervisor.fullName,
        username: ids.username,
        email: finalEmail,
        tempPassword: created.tempPassword,
      },
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function deleteSupervisor(req: AuthRequest, res: Response) {
  try {
    const { id } = req.params;
    const supervisor = await prisma.supervisor.findUnique({
      where: { id },
      include: { user: true },
    });

    if (!supervisor) {
      return res.status(404).json({ success: false, message: 'Supervisor not found' });
    }

    await prisma.supervisorShop.deleteMany({ where: { supervisorId: id } });
    await prisma.employee.updateMany({ where: { supervisorId: id }, data: { supervisorId: null } });
    await prisma.supervisor.delete({ where: { id } });

    if (supervisor.userId) {
      await prisma.notification.deleteMany({ where: { userId: supervisor.userId } });
      await prisma.user.delete({ where: { id: supervisor.userId } });
    }

    await createAuditLog(
      req.user?.id,
      'DELETE_SUPERVISOR',
      'Supervisor',
      id,
      `Deleted supervisor ${supervisor.supervisorCode} (${supervisor.fullName})`,
      req
    );

    return res.json({ success: true, message: 'Supervisor deleted successfully' });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}
