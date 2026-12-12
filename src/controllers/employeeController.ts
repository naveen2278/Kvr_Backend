import { Response } from 'express';
import bcrypt from 'bcryptjs';
import prisma from '../config/db';
import { AuthRequest, createAuditLog } from '../middleware/auth';
import { takeNext } from '../utils/sequence';

/** Which employees may the caller see? HR -> strictly own supervisors' staff, Supervisor -> own team, Employee -> self. */
async function visibilityFilter(req: AuthRequest): Promise<any | null> {
  const u = req.user!;
  if (u.role === 'SUPER_ADMIN') return null;
  if (u.role === 'HR') {
    // Strictly show only employees assigned under this HR or reporting to this HR's supervisors.
    // Exclude HR accounts from the employee directory.
    return {
      AND: [
        { user: { role: { name: { not: 'HR' } } } },
        {
          OR: [
            { hrUserId: u.id },
            { supervisor: { hrUserId: u.id } },
          ],
        },
      ],
    };
  }
  if (u.role === 'MANAGER') {
    return {
      AND: [
        { user: { role: { name: { notIn: ['SUPER_ADMIN', 'HR', 'MANAGER'] } } } },
        {
          OR: [
            { managerUserId: u.id },
            { supervisor: { managerUserId: u.id } },
          ],
        },
      ],
    };
  }
  if (u.role === 'SUPERVISOR') return { supervisorId: u.supervisorId ?? '__none__' };
  return { id: u.employeeId ?? '__none__' };
}

export async function getEmployees(req: AuthRequest, res: Response) {
  try {
    const { type, department, status, shopId, search, role } = req.query;

    const where: any = {};
    const scope = await visibilityFilter(req);
    if (scope) where.AND = [scope];
    if (type && type !== 'ALL') where.employeeType = String(type);
    if (role && role !== 'ALL') {
      if (role === 'EMPLOYEE') {
        where.user = { role: { name: { in: ['EMPLOYEE', 'MARKETING_EXECUTIVE'] } } };
      } else {
        where.user = { role: { name: String(role) } };
      }
    }
    if (department) where.department = String(department);
    if (status) {
      where.employmentStatus = String(status);
    } else {
      where.employmentStatus = { not: 'TERMINATED' };
    }
    if (shopId) where.currentShopId = String(shopId);

    if (search) {
      where.OR = [
        { fullName: { contains: String(search), mode: 'insensitive' } },
        { employeeCode: { contains: String(search), mode: 'insensitive' } },
        { email: { contains: String(search), mode: 'insensitive' } },
        { phone: { contains: String(search), mode: 'insensitive' } },
      ];
    }

    const employees = await prisma.employee.findMany({
      where,
      include: {
        user: { select: { id: true, username: true, avatarUrl: true, role: { select: { name: true, displayName: true } } } },
        shopAssignments: { include: { shop: true } },
        employeeShifts: { include: { shift: true } },
        supervisor: true,
        hrUser: { select: { id: true, name: true, username: true, avatarUrl: true } },
        leaveBalances: { include: { leaveType: true } },
        leaveRequests: {
          where: { status: { in: ['PENDING', 'APPROVED'] } },
          include: { leaveType: true },
          orderBy: { startDate: 'desc' },
          take: 2,
        },
        tempReplacements: {
          include: {
            originalEmployee: true,
            shop: true,
            shift: true,
          },
        },
        tempReplacedFor: {
          include: {
            assignedEmployee: true,
            shop: true,
            shift: true,
          },
        },
      },
      orderBy: { id: 'desc' },
    });

    const enriched = employees.map((emp: any) => {
      const resolvedPhoto = emp.user?.avatarUrl || emp.profilePhoto || null;
      return {
        ...emp,
        profilePhoto: resolvedPhoto,
        avatarUrl: resolvedPhoto,
      };
    });

    return res.json({ success: true, count: enriched.length, employees: enriched });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function getEmployeeById(req: AuthRequest, res: Response) {
  try {
    const id = String(req.params.id);
    const scope = await visibilityFilter(req);
    if (scope && !(await prisma.employee.findFirst({ where: { AND: [{ id }, scope] }, select: { id: true } }))) {
      return res.status(403).json({ success: false, message: 'You do not have access to this employee' });
    }
    const employee = await prisma.employee.findUnique({
      where: { id },
      include: {
        user: { select: { id: true, email: true, username: true, name: true, phone: true, status: true, avatarUrl: true } },
        shopAssignments: { include: { shop: true } },
        employeeShifts: { include: { shift: true } },
        supervisor: true,
        hrUser: { select: { id: true, name: true, username: true, avatarUrl: true } },
        leaveBalances: { include: { leaveType: true } },
        attendances: {
          take: 30,
          orderBy: { date: 'desc' },
          include: { shop: true, shift: true },
        },
        leaveRequests: {
          orderBy: { appliedAt: 'desc' },
          include: { leaveType: true },
        },
        tempReplacements: {
          include: { originalEmployee: true, shop: true, shift: true },
        },
      },
    });

    if (!employee) {
      return res.status(404).json({ success: false, message: 'Employee not found' });
    }

    return res.json({ success: true, employee });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function createEmployee(req: AuthRequest, res: Response) {
  try {
    const {
      fullName,
      email,
      phone,
      department,
      designation,
      employeeType, // PERMANENT, TEMPORARY, MARKETING_EXECUTIVE
      currentShopId,
      supervisorId,
      shiftId,
      password,
      address,
    } = req.body;

    if (!fullName || !email || !phone) {
      return res.status(400).json({ success: false, message: 'Name, email, and phone are required' });
    }

    const cleanPhone = String(phone).replace(/\D/g, '').slice(-10);
    const cleanEmail = String(email).toLowerCase().trim();
    if (!/^\d{10}$/.test(cleanPhone)) {
      return res.status(400).json({ success: false, message: 'Phone number must be exactly 10 digits' });
    }
    if (!/^[a-zA-Z0-9._%+-]+@gmail\.com$/i.test(cleanEmail)) {
      return res.status(400).json({ success: false, message: 'Email must be a valid @gmail.com address (e.g. name@gmail.com)' });
    }

    // Determine Role
    let roleName = req.body.role || req.body.roleName || 'EMPLOYEE';
    if (employeeType === 'MARKETING_EXECUTIVE') {
      roleName = 'MARKETING_EXECUTIVE';
    }

    const role = await prisma.role.findUnique({ where: { name: roleName } });
    if (!role) {
      return res.status(500).json({ success: false, message: 'Role not found' });
    }

    // Generate code
    let employeeCode: string;
    if (roleName === 'HR') {
      const seq = await takeNext('HR');
      employeeCode = `HR-${seq.username.toUpperCase()}`;
    } else if (roleName === 'SUPERVISOR') {
      const seq = await takeNext('SUPERVISOR');
      employeeCode = seq.employeeCode || `SUP${Date.now().toString().slice(-3)}`;
    } else if (employeeType === 'MARKETING_EXECUTIVE') {
      employeeCode = (await takeNext('EMPLOYEE', 'MARKETING')).employeeCode!;
    } else if (employeeType === 'TEMPORARY') {
      const count = await prisma.employee.count();
      employeeCode = `TMP${String(count + 1).padStart(3, '0')}`;
    } else {
      employeeCode = (await takeNext('EMPLOYEE', 'SHOP')).employeeCode!; // shared with Role Management
    }

    const passwordHash = await bcrypt.hash(password || 'kvrbe123', 10);

    const user = await prisma.user.create({
      data: {
        email: cleanEmail,
        username: `kvrb${employeeCode.replace(/[^a-zA-Z0-9]/g, '')}`,
        passwordHash,
        name: fullName,
        phone: cleanPhone,
        roleId: role.id,
        status: 'ACTIVE',
        mustChangePassword: true,
      },
    });

    let createdSupervisorId = supervisorId ? String(supervisorId) : null;
    if (roleName === 'SUPERVISOR') {
      const supervisor = await prisma.supervisor.create({
        data: {
          supervisorCode: employeeCode,
          userId: user.id,
          fullName,
          phone: cleanPhone,
          department: department || 'Field Operations',
          status: 'ACTIVE',
        },
      });
      createdSupervisorId = supervisor.id;
      if (currentShopId) {
        await prisma.supervisorShop.create({
          data: {
            supervisorId: supervisor.id,
            shopId: String(currentShopId),
          },
        }).catch(() => {});
      }
    }

    const employee = await prisma.employee.create({
      data: {
        employeeCode,
        userId: user.id,
        fullName,
        email: cleanEmail,
        phone: cleanPhone,
        address: address || '',
        department: department || (roleName === 'HR' ? 'Human Resources' : roleName === 'SUPERVISOR' ? 'Field Operations' : 'Operations'),
        designation: designation || (roleName === 'HR' ? 'HR Manager' : roleName === 'SUPERVISOR' ? 'Field Supervisor' : 'Associate'),
        employeeType: employeeType || 'PERMANENT',
        currentShopId: currentShopId ? String(currentShopId) : null,
        supervisorId: createdSupervisorId,
        employmentStatus: 'ACTIVE',
      },
    });

    // Assign Shop if provided
    if (currentShopId) {
      await prisma.employeeShopAssignment.create({
        data: {
          employeeId: employee.id,
          shopId: String(currentShopId),
          isPrimary: true,
        },
      });
    }

    // Assign Shift if provided
    if (shiftId) {
      await prisma.employeeShift.create({
        data: {
          employeeId: employee.id,
          shiftId: String(shiftId),
        },
      });
    }

    // Initialize Leave Balances
    const leaveTypes = await prisma.leaveType.findMany();
    for (const lt of leaveTypes) {
      await prisma.leaveBalance.create({
        data: {
          employeeId: employee.id,
          leaveTypeId: lt.id,
          year: new Date().getFullYear(),
          totalAllowed: lt.daysPerYear,
          usedDays: 0,
          pendingDays: 0,
          remainingDays: lt.daysPerYear,
        },
      });
    }

    await createAuditLog(
      req.user?.id,
      'CREATE_EMPLOYEE',
      'Employee',
      String(employee.id),
      `Created ${employeeType} employee ${fullName} (${employeeCode})`,
      req
    );

    return res.status(201).json({ success: true, message: 'Employee created successfully', employee });
  } catch (error: any) {
    console.error('Create employee error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function updateEmployee(req: AuthRequest, res: Response) {
  try {
    const id = String(req.params.id);
    const {
      fullName,
      phone,
      department,
      designation,
      currentShopId,
      supervisorId,
      shiftId,
      employmentStatus,
      address,
    } = req.body;

    const employee = await prisma.employee.update({
      where: { id },
      data: {
        fullName,
        phone,
        department,
        designation,
        address,
        currentShopId: currentShopId ? String(currentShopId) : undefined,
        supervisorId: supervisorId ? String(supervisorId) : undefined,
        employmentStatus,
      },
    });

    if (employee.userId) {
      const userUpdate: any = {};
      if (fullName) userUpdate.name = fullName;
      if (phone) userUpdate.phone = phone;
      if (req.body.role) {
        const targetRole = await prisma.role.findUnique({ where: { name: req.body.role } });
        if (targetRole) userUpdate.roleId = targetRole.id;
      }
      if (Object.keys(userUpdate).length > 0) {
        await prisma.user.update({
          where: { id: employee.userId },
          data: userUpdate,
        }).catch(() => {});
      }
    }

    if (currentShopId) {
      await prisma.employeeShopAssignment.upsert({
        where: {
          employeeId_shopId: {
            employeeId: id,
            shopId: String(currentShopId),
          },
        },
        create: {
          employeeId: id,
          shopId: String(currentShopId),
          isPrimary: true,
        },
        update: {
          isPrimary: true,
        },
      });
    }

    if (shiftId) {
      await prisma.employeeShift.upsert({
        where: {
          employeeId_shiftId: {
            employeeId: id,
            shiftId: String(shiftId),
          },
        },
        create: {
          employeeId: id,
          shiftId: String(shiftId),
        },
        update: {
          status: 'ACTIVE',
        },
      });
    }

    await createAuditLog(req.user?.id, 'UPDATE_EMPLOYEE', 'Employee', String(id), `Updated details for ${employee.fullName}`, req);

    return res.json({ success: true, message: 'Employee updated successfully', employee });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function deleteEmployee(req: AuthRequest, res: Response) {
  try {
    const id = String(req.params.id);
    const emp = await prisma.employee.findUnique({ where: { id } });
    if (!emp) {
      return res.status(404).json({ success: false, message: 'Employee not found' });
    }

    // Cascade delete dependent child records
    await prisma.employeeShopAssignment.deleteMany({ where: { employeeId: id } });
    await prisma.employeeShift.deleteMany({ where: { employeeId: id } });
    await prisma.leaveBalance.deleteMany({ where: { employeeId: id } });
    await prisma.leaveRequest.deleteMany({ where: { employeeId: id } });
    await prisma.attendanceLocation.deleteMany({ where: { employeeId: id } });
    await prisma.attendance.deleteMany({ where: { employeeId: id } });
    await prisma.temporaryAssignment.deleteMany({ where: { OR: [{ originalEmployeeId: id }, { assignedEmployeeId: id }] } });
    await prisma.weeklySchedule.deleteMany({ where: { employeeId: id } });
    await prisma.marketingVisit.deleteMany({ where: { employeeId: id } });

    // Delete Employee record
    await prisma.employee.delete({ where: { id } });

    // Delete linked User account so it also vanishes from Role Management and login
    if (emp.userId) {
      await prisma.notification.deleteMany({ where: { userId: emp.userId } });
      await prisma.user.delete({ where: { id: emp.userId } }).catch(() => {});
    }

    await createAuditLog(req.user?.id, 'DELETE_EMPLOYEE', 'Employee', String(id), `Deleted employee ${emp.fullName} (${emp.employeeCode})`, req);

    return res.json({ success: true, message: 'Employee and user account deleted successfully' });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}
