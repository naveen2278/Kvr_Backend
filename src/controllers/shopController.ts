import { Response } from 'express';
import prisma from '../config/db';
import { AuthRequest, createAuditLog } from '../middleware/auth';

export async function getShops(req: AuthRequest, res: Response) {
  try {
    const userRole = req.user?.role;
    const supervisorId = req.user?.supervisorId;

    let where: any = { status: 'ACTIVE' };
    if (userRole === 'SUPERVISOR' && supervisorId) {
      const supShops = await prisma.supervisorShop.findMany({
        where: { supervisorId },
        select: { shopId: true },
      });
      where.id = { in: supShops.map((s) => s.shopId) };
    } else if (userRole === 'MANAGER' && req.user?.id) {
      const mgrId = req.user.id;
      const [mgrShops, supShops] = await Promise.all([
        prisma.managerShop.findMany({
          where: { managerId: mgrId },
          select: { shopId: true },
        }),
        prisma.supervisorShop.findMany({
          where: { supervisor: { managerUserId: mgrId, status: 'ACTIVE' } },
          select: { shopId: true },
        }),
      ]);
      const allowedShopIds = new Set<string>();
      mgrShops.forEach((s) => allowedShopIds.add(s.shopId));
      supShops.forEach((s) => allowedShopIds.add(s.shopId));
      if (allowedShopIds.size > 0) {
        where.id = { in: Array.from(allowedShopIds) };
      }
    } else if (userRole === 'HR' && req.user?.id) {
      const hrId = req.user.id;
      const [supShops, mgrShops, hrEmp] = await Promise.all([
        prisma.supervisorShop.findMany({
          where: { supervisor: { hrUserId: hrId, status: 'ACTIVE' } },
          select: { shopId: true },
        }),
        prisma.managerShop.findMany({
          where: { manager: { hrUserId: hrId, status: 'ACTIVE' } },
          select: { shopId: true },
        }),
        prisma.employee.findUnique({
          where: { userId: hrId },
          include: { shopAssignments: true },
        }),
      ]);
      const allowedShopIds = new Set<string>();
      supShops.forEach((s) => allowedShopIds.add(s.shopId));
      mgrShops.forEach((s) => allowedShopIds.add(s.shopId));
      if (hrEmp?.currentShopId) allowedShopIds.add(hrEmp.currentShopId);
      hrEmp?.shopAssignments?.forEach((a) => allowedShopIds.add(a.shopId));
      if (allowedShopIds.size > 0) {
        where.id = { in: Array.from(allowedShopIds) };
      }
    }

    const shops = await prisma.shop.findMany({
      where,
      include: {
        vendor: true,
        supervisorShops: { include: { supervisor: true } },
        employeeShopAssignments: {
          where: { status: 'ACTIVE' },
          include: { employee: true },
        },
      },
      orderBy: { id: 'desc' },
    });

    const formatted = shops.map((s) => ({
      ...s,
      supervisors: s.supervisorShops.map((ss) => ss.supervisor),
      activeEmployeesCount: s.employeeShopAssignments.length,
    }));

    return res.json({ success: true, count: formatted.length, shops: formatted });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function getShopById(req: AuthRequest, res: Response) {
  try {
    const id = String(req.params.id);
    const shop = await prisma.shop.findUnique({
      where: { id },
      include: {
        vendor: true,
        supervisorShops: { include: { supervisor: true } },
        employeeShopAssignments: {
          include: { employee: { include: { employeeShifts: { include: { shift: true } } } } },
        },
        attendances: {
          take: 50,
          orderBy: { date: 'desc' },
          include: { employee: true, shift: true },
        },
      },
    });

    if (!shop) {
      return res.status(404).json({ success: false, message: 'Shop not found' });
    }

    return res.json({ success: true, shop });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function createShop(req: AuthRequest, res: Response) {
  try {
    const {
      name,
      vendorId,
      address,
      country,
      state,
      district,
      pinCode,
      location,
      phone,
      latitude,
      longitude,
      geofenceRadius,
      openingTime,
      closingTime,
      workingDays,
      dayTimings,
      hasShifts,
      shiftType,
      shiftSchedule,
      applicableShiftIds,
      supervisorIds,
    } = req.body;

    if (!name || latitude === undefined || longitude === undefined) {
      return res.status(400).json({ success: false, message: 'Shop name, latitude, and longitude are required' });
    }

    const count = await prisma.shop.count();
    const shopCode = `SHP${String(count + 1).padStart(3, '0')}`;
    const validWorkingDays = Array.isArray(workingDays) ? workingDays.map(String) : ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    const firstDay = validWorkingDays[0];
    const resolvedOpeningTime = (firstDay && dayTimings?.[firstDay]?.openingTime) || openingTime || '06:00';
    const resolvedClosingTime = (firstDay && dayTimings?.[firstDay]?.closingTime) || closingTime || '22:00';

    const shop = await prisma.shop.create({
      data: {
        shopCode,
        name,
        vendorId: vendorId ? String(vendorId) : null,
        address: address || '',
        country: country || 'India',
        state: state || null,
        district: district || null,
        pinCode: pinCode || null,
        location: location || null,
        phone,
        latitude: parseFloat(latitude),
        longitude: parseFloat(longitude),
        geofenceRadius: geofenceRadius ? parseFloat(geofenceRadius) : 100.0,
        openingTime: resolvedOpeningTime,
        closingTime: resolvedClosingTime,
        workingDays: validWorkingDays,
        dayTimings: dayTimings && typeof dayTimings === 'object' ? dayTimings : undefined,
        hasShifts: Boolean(hasShifts),
        shiftType: hasShifts ? (shiftType || 'DAY') : null,
        shiftSchedule: hasShifts && shiftSchedule && typeof shiftSchedule === 'object' ? shiftSchedule : undefined,
        applicableShiftIds: hasShifts && Array.isArray(applicableShiftIds) ? applicableShiftIds.map(String) : [],
        status: 'ACTIVE',
      },
    });

    if (req.user?.role === 'MANAGER' && req.user?.id) {
      await prisma.managerShop.create({
        data: { managerId: req.user.id, shopId: shop.id },
      }).catch(() => {});
    }

    if (supervisorIds && Array.isArray(supervisorIds)) {
      for (const supId of supervisorIds) {
        await prisma.supervisorShop.create({
          data: { supervisorId: String(supId), shopId: shop.id },
        });
      }
    }

    await createAuditLog(req.user?.id, 'CREATE_SHOP', 'Shop', String(shop.id), `Created shop ${name} with radius ${shop.geofenceRadius}m`, req);

    return res.status(201).json({ success: true, message: 'Shop created successfully', shop });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function updateShop(req: AuthRequest, res: Response) {
  try {
    const id = String(req.params.id);
    const {
      name,
      vendorId,
      address,
      country,
      state,
      district,
      pinCode,
      location,
      phone,
      latitude,
      longitude,
      geofenceRadius,
      openingTime,
      closingTime,
      workingDays,
      dayTimings,
      hasShifts,
      shiftType,
      shiftSchedule,
      applicableShiftIds,
      status,
      supervisorIds,
    } = req.body;

    const firstDay = Array.isArray(workingDays) && workingDays.length > 0 ? String(workingDays[0]) : undefined;
    const resolvedOpeningTime = (firstDay && dayTimings?.[firstDay]?.openingTime) || openingTime;
    const resolvedClosingTime = (firstDay && dayTimings?.[firstDay]?.closingTime) || closingTime;

    const shop = await prisma.shop.update({
      where: { id },
      data: {
        name,
        vendorId: vendorId ? String(vendorId) : undefined,
        address,
        country: country || undefined,
        state,
        district,
        pinCode,
        location,
        phone,
        latitude: latitude !== undefined ? parseFloat(latitude) : undefined,
        longitude: longitude !== undefined ? parseFloat(longitude) : undefined,
        geofenceRadius: geofenceRadius !== undefined ? parseFloat(geofenceRadius) : undefined,
        openingTime: resolvedOpeningTime,
        closingTime: resolvedClosingTime,
        workingDays: Array.isArray(workingDays) ? workingDays.map(String) : undefined,
        dayTimings: dayTimings && typeof dayTimings === 'object' ? dayTimings : undefined,
        hasShifts: hasShifts !== undefined ? Boolean(hasShifts) : undefined,
        shiftType: hasShifts !== undefined ? (hasShifts ? (shiftType || 'DAY') : null) : undefined,
        shiftSchedule: hasShifts !== undefined ? (hasShifts && shiftSchedule && typeof shiftSchedule === 'object' ? shiftSchedule : null) : undefined,
        applicableShiftIds: applicableShiftIds !== undefined ? (Array.isArray(applicableShiftIds) ? applicableShiftIds.map(String) : []) : undefined,
        status,
      },
    });

    if (req.user?.role === 'MANAGER' && req.user?.id) {
      await prisma.managerShop.create({
        data: { managerId: req.user.id, shopId: shop.id },
      }).catch(() => {});
    }

    if (supervisorIds && Array.isArray(supervisorIds)) {
      await prisma.supervisorShop.deleteMany({ where: { shopId: id } });
      for (const supId of supervisorIds) {
        await prisma.supervisorShop.create({
          data: { supervisorId: String(supId), shopId: id },
        });
      }
    }

    await createAuditLog(req.user?.id, 'UPDATE_SHOP', 'Shop', String(id), `Updated shop ${name}`, req);

    return res.json({ success: true, message: 'Shop updated successfully', shop });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function deleteShop(req: AuthRequest, res: Response) {
  try {
    const id = String(req.params.id);
    await prisma.supervisorShop.deleteMany({ where: { shopId: id } });
    await prisma.employeeShopAssignment.deleteMany({ where: { shopId: id } });
    await prisma.temporaryAssignment.deleteMany({ where: { shopId: id } });
    await prisma.shop.delete({ where: { id } }).catch(async () => {
      await prisma.shop.update({
        where: { id },
        data: { status: 'INACTIVE' },
      });
    });

    await createAuditLog(req.user?.id, 'DELETE_SHOP', 'Shop', String(id), `Deleted shop ${id}`, req);

    return res.json({ success: true, message: 'Shop deleted successfully' });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}
