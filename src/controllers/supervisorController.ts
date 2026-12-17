import { Response } from 'express';
import bcrypt from 'bcryptjs';
import prisma from '../config/db';
import { AuthRequest, createAuditLog } from '../middleware/auth';
import { DEFAULT_PASSWORD, takeNext } from '../utils/sequence';

export async function getSupervisors(req: AuthRequest, res: Response) {
  try {
    const userRole = req.user?.role;
    const userId = req.user?.id;

    let where: any = { status: 'ACTIVE' };
    if (userRole === 'HR' && userId) {
      where.hrUserId = userId;
    } else if (userRole === 'MANAGER' && userId) {
      where.managerUserId = userId;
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

    const isManagerCaller = req.user?.role === 'MANAGER';
    let hrUserId: string | undefined = req.user?.id;
    let managerUserId: string | undefined = req.body.managerUserId ? String(req.body.managerUserId) : undefined;
    if (isManagerCaller && req.user?.id) {
      managerUserId = req.user.id;
      const mgrUser = await prisma.user.findUnique({ where: { id: req.user.id }, select: { hrUserId: true } });
      hrUserId = mgrUser?.hrUserId || undefined;
    } else if (managerUserId) {
      const mgrUser = await prisma.user.findUnique({ where: { id: managerUserId }, select: { hrUserId: true } });
      if (mgrUser?.hrUserId && !hrUserId) hrUserId = mgrUser.hrUserId;
    }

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
          createdById: req.user?.id,
        },
      });

      const supervisor = await tx.supervisor.create({
        data: {
          supervisorCode: ids.supervisorCode!,
          userId: user.id,
          hrUserId: hrUserId,
          managerUserId: managerUserId,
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

      // Create shadow Employee record so Supervisor can check in, pause, and check out at assigned shops
      const morningShift = await tx.shift.findFirst({ where: { status: 'ACTIVE' }, orderBy: { id: 'asc' } });
      const shadowEmp = await tx.employee.create({
        data: {
          employeeCode: ids.supervisorCode!,
          userId: user.id,
          fullName: trimmedName,
          email: finalEmail,
          phone: phone.trim(),
          department: department || 'Field Operations',
          designation: 'Supervisor',
          employeeType: 'PERMANENT',
          employmentStatus: 'ACTIVE',
          currentShopId: targetShopIds[0] || null,
          hrUserId: hrUserId || null,
          managerUserId: managerUserId || null,
          assignmentType: 'SHOP',
        },
      });
      for (let i = 0; i < targetShopIds.length; i++) {
        await tx.employeeShopAssignment.create({
          data: {
            employeeId: shadowEmp.id,
            shopId: targetShopIds[i],
            isPrimary: i === 0,
            status: 'ACTIVE',
          },
        });
      }
      if (morningShift) {
        await tx.employeeShift.create({
          data: { employeeId: shadowEmp.id, shiftId: morningShift.id },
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

export async function updateSupervisorShops(req: AuthRequest, res: Response) {
  try {
    const id = String(req.params.id);
    const { shopIds } = req.body;
    if (!Array.isArray(shopIds)) {
      return res.status(400).json({ success: false, message: 'shopIds array is required' });
    }

    const supervisor = await prisma.supervisor.findUnique({ where: { id } });
    if (!supervisor) {
      return res.status(404).json({ success: false, message: 'Supervisor not found' });
    }

    const uniqueShopIds = Array.from(new Set(shopIds.map((s: any) => String(s)).filter(Boolean)));

    await prisma.$transaction(async (tx) => {
      await tx.supervisorShop.deleteMany({ where: { supervisorId: id } });
      for (const sId of uniqueShopIds) {
        await tx.supervisorShop.create({
          data: { supervisorId: id, shopId: sId },
        });
      }
      if (supervisor.userId) {
        let shadowEmp = await tx.employee.findUnique({ where: { userId: supervisor.userId } });
        if (!shadowEmp) {
          const supUser = await tx.user.findUnique({ where: { id: supervisor.userId } });
          const morningShift = await tx.shift.findFirst({ where: { status: 'ACTIVE' }, orderBy: { id: 'asc' } });
          shadowEmp = await tx.employee.create({
            data: {
              employeeCode: supervisor.supervisorCode,
              userId: supervisor.userId,
              fullName: supervisor.fullName,
              email: supUser?.email || `${supervisor.supervisorCode.toLowerCase()}@kvrbest.in`,
              phone: supervisor.phone,
              department: supervisor.department || 'Field Operations',
              designation: 'Supervisor',
              employeeType: 'PERMANENT',
              employmentStatus: 'ACTIVE',
              currentShopId: uniqueShopIds[0] || null,
              hrUserId: supervisor.hrUserId || null,
              managerUserId: supervisor.managerUserId || null,
              assignmentType: 'SHOP',
            },
          });
          if (morningShift) {
            await tx.employeeShift.create({
              data: { employeeId: shadowEmp.id, shiftId: morningShift.id },
            });
          }
        }
        await tx.employeeShopAssignment.deleteMany({ where: { employeeId: shadowEmp.id } });
        for (let i = 0; i < uniqueShopIds.length; i++) {
          await tx.employeeShopAssignment.create({
            data: { employeeId: shadowEmp.id, shopId: uniqueShopIds[i], isPrimary: i === 0, status: 'ACTIVE' },
          });
        }
        await tx.employee.update({
          where: { id: shadowEmp.id },
          data: { currentShopId: uniqueShopIds[0] || null },
        });
      }
    });

    await createAuditLog(
      req.user?.id,
      'UPDATE_SUPERVISOR_SHOPS',
      'Supervisor',
      id,
      `Assigned ${uniqueShopIds.length} shop(s) to supervisor ${supervisor.fullName}`,
      req
    );

    const updated = await prisma.supervisor.findUnique({
      where: { id },
      include: { assignedShops: { include: { shop: true } } },
    });

    return res.json({
      success: true,
      message: 'Supervisor shops updated successfully',
      assignedShops: (updated?.assignedShops || []).map((as) => as.shop),
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function getManagers(req: AuthRequest, res: Response) {
  try {
    const userRole = req.user?.role;
    const userId = req.user?.id;

    const where: any = {
      status: 'ACTIVE',
      role: { name: 'MANAGER' },
    };
    if (userRole === 'HR' && userId) {
      where.hrUserId = userId;
    }

    const managers = await prisma.user.findMany({
      where,
      include: {
        managerShops: {
          include: {
            shop: {
              select: { id: true, name: true, shopCode: true, district: true, address: true },
            },
          },
        },
        managerSupervisors: {
          where: { status: 'ACTIVE' },
          select: { id: true, fullName: true, supervisorCode: true },
        },
      },
      orderBy: { name: 'asc' },
    });

    const formatted = managers.map((m) => ({
      id: m.id,
      name: m.name,
      username: m.username,
      email: m.email,
      phone: m.phone,
      avatarUrl: m.avatarUrl || null,
      status: m.status,
      hrUserId: m.hrUserId,
      managedShops: (m.managerShops || []).map((ms) => ms.shop),
      supervisorsCount: (m.managerSupervisors || []).length,
      supervisors: m.managerSupervisors || [],
      createdAt: m.createdAt,
    }));

    return res.json({ success: true, count: formatted.length, managers: formatted });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function createManager(req: AuthRequest, res: Response) {
  try {
    const { fullName, firstName, lastName, email, phone, shopIds, password } = req.body;
    const trimmedName = (fullName || `${firstName || ''} ${lastName || ''}`).trim();
    if (!trimmedName) {
      return res.status(400).json({ success: false, message: 'Full name is required' });
    }
    if (!phone) {
      return res.status(400).json({ success: false, message: 'Phone number is required' });
    }

    const mgrRole = await prisma.role.findUnique({ where: { name: 'MANAGER' } });
    if (!mgrRole) {
      return res.status(500).json({ success: false, message: 'MANAGER role not found in database' });
    }

    let ids = await takeNext('MANAGER');
    for (let i = 0; i < 5 && (await prisma.user.findFirst({ where: { username: ids.username.toLowerCase() }, select: { id: true } })); i++) {
      ids = await takeNext('MANAGER');
    }

    const finalEmail = email && String(email).trim() ? String(email).trim().toLowerCase() : `${ids.username.toLowerCase()}@kvrbest.in`;
    const existing = await prisma.user.findFirst({
      where: { OR: [{ email: finalEmail }, { phone: String(phone).trim() }] },
      select: { id: true, email: true, phone: true },
    });
    if (existing) {
      const field = existing.email === finalEmail ? 'Email' : 'Phone number';
      return res.status(400).json({ success: false, message: `${field} is already in use by another account.` });
    }

    const defaultPwd = password && String(password).trim().length >= 6 ? String(password).trim() : DEFAULT_PASSWORD.MANAGER;
    const passwordHash = await bcrypt.hash(defaultPwd, 10);
    const nameParts = trimmedName.split(' ');
    const fName = firstName || nameParts[0];
    const lName = lastName || (nameParts.slice(1).join(' ') || '-');
    const hrUserId = req.user?.role === 'HR' ? req.user.id : (req.body.hrUserId ? String(req.body.hrUserId) : req.user?.id);
    const targetShopIds: string[] = Array.isArray(shopIds) ? Array.from(new Set(shopIds.map(String).filter(Boolean))) : [];

    const created = await prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          email: finalEmail,
          username: ids.username,
          passwordHash,
          name: trimmedName,
          firstName: fName,
          lastName: lName,
          phone: String(phone).trim(),
          roleId: mgrRole.id,
          hrUserId: hrUserId || null,
          status: 'ACTIVE',
          mustChangePassword: true,
          createdById: req.user?.id,
        },
      });

      const shadowEmp = await tx.employee.create({
        data: {
          employeeCode: ids.employeeCode || ids.managerCode!,
          userId: user.id,
          hrUserId: hrUserId || null,
          fullName: trimmedName,
          email: finalEmail,
          phone: String(phone).trim(),
          employeeType: 'PERMANENT',
          department: 'Operations Management',
          designation: 'Operations Manager',
          currentShopId: targetShopIds[0] || null,
          employmentStatus: 'ACTIVE',
        },
      });

      for (const sId of targetShopIds) {
        await tx.managerShop.create({
          data: { managerId: user.id, shopId: sId },
        });
        await tx.employeeShopAssignment.create({
          data: { employeeId: shadowEmp.id, shopId: sId, status: 'ACTIVE' },
        });
      }

      return { user, shadowEmp, tempPassword: defaultPwd };
    });

    await createAuditLog(
      req.user?.id,
      'CREATE_MANAGER',
      'User',
      created.user.id,
      `Created manager ${trimmedName} with username ${ids.username}`,
      req
    );

    return res.status(201).json({
      success: true,
      message: 'Manager created successfully',
      data: {
        id: created.user.id,
        fullName: created.user.name,
        username: ids.username,
        email: finalEmail,
        tempPassword: created.tempPassword,
      },
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}
