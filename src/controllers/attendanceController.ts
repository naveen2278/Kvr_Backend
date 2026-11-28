import { Response } from 'express';
import prisma from '../config/db';
import { AuthRequest, createAuditLog } from '../middleware/auth';
import { validateGeofence } from '../utils/geo';

export async function getAttendance(req: AuthRequest, res: Response) {
  try {
    const { date, startDate, endDate, employeeId, shopId, shiftId, status } = req.query;

    const where: any = {};
    if (date) {
      where.date = new Date(String(date));
    } else if (startDate && endDate) {
      where.date = {
        gte: new Date(String(startDate)),
        lte: new Date(String(endDate)),
      };
    }
    if (employeeId) where.employeeId = String(employeeId);
    if (shopId) where.shopId = String(shopId);
    if (shiftId) where.shiftId = String(shiftId);
    if (status) where.status = String(status);

    const records = await prisma.attendance.findMany({
      where,
      include: {
        employee: true,
        shop: true,
        shift: true,
        locations: true,
      },
      orderBy: [{ date: 'desc' }, { checkInTime: 'desc' }],
    });

    return res.json({ success: true, count: records.length, attendances: records });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

/**
 * GPS CHECK-IN WORKFLOW:
 * 1. Request location coordinates & accuracy.
 * 2. Retrieve assigned shop coordinates & geofence radius.
 * 3. Server-side spherical distance calculation.
 * 4. Geofence radius validation.
 * 5. Reject if outside, log violation attempt & alert supervisor.
 * 6. Accept if inside, prevent duplicate, record timestamp & distance.
 */
export async function checkIn(req: AuthRequest, res: Response) {
  try {
    let { employeeId, shopId, shiftId, latitude, longitude, accuracy } = req.body;
    const isHr = req.user?.role === 'HR';

    // Default to authenticated employee if not supplied
    if (!employeeId && req.user?.employeeId) {
      employeeId = req.user.employeeId;
    }

    if (!employeeId && isHr && req.user?.id) {
      const hrEmp = await prisma.employee.findFirst({ where: { userId: req.user.id } });
      if (hrEmp) {
        employeeId = hrEmp.id;
      }
    }

    if (!employeeId) {
      return res.status(400).json({
        success: false,
        message: 'Employee ID is required for check-in',
      });
    }

    if (!isHr && (latitude === undefined || longitude === undefined)) {
      return res.status(400).json({
        success: false,
        message: 'Employee ID, latitude, and longitude are required for GPS check-in',
      });
    }

    // Default coordinates for HR if not provided
    if (latitude === undefined || longitude === undefined) {
      latitude = 0;
      longitude = 0;
    }

    let employee: any = employeeId
      ? await prisma.employee.findUnique({
          where: { id: String(employeeId) },
          include: {
            shopAssignments: { include: { shop: true } },
            employeeShifts: { include: { shift: true } },
          },
        })
      : null;

    if (!employee && isHr && req.user?.id) {
      employee = await prisma.employee.findFirst({
        where: { userId: req.user.id },
        include: {
          shopAssignments: { include: { shop: true } },
          employeeShifts: { include: { shift: true } },
        },
      });

      if (!employee) {
        employee = await prisma.employee.create({
          data: {
            userId: req.user.id,
            employeeCode: `HR-${Date.now().toString().slice(-4)}`,
            fullName: req.user.name || 'HR Manager',
            email: req.user.email || 'hr@kvrbest.com',
            phone: '+919999999999',
            designation: 'HR Operations Manager',
            department: 'Human Resources',
            employmentStatus: 'ACTIVE',
            employeeType: 'PERMANENT',
          },
          include: {
            shopAssignments: { include: { shop: true } },
            employeeShifts: { include: { shift: true } },
          },
        });
      }
    }

    if (!employee) {
      return res.status(404).json({ success: false, message: 'Employee not found' });
    }

    // Determine target shop
    let targetShopId = shopId ? String(shopId) : employee.currentShopId || employee.shopAssignments[0]?.shopId;
    if (!targetShopId && isHr) {
      const defaultShop = await prisma.shop.findFirst();
      targetShopId = defaultShop?.id;
    }

    if (!targetShopId) {
      return res.status(400).json({ success: false, message: 'No shop assigned to employee' });
    }

    const shop = await prisma.shop.findUnique({ where: { id: targetShopId } });
    if (!shop) {
      return res.status(404).json({ success: false, message: 'Target shop not found' });
    }

    // Determine target shift
    const targetShiftId = shiftId ? String(shiftId) : employee.employeeShifts[0]?.shiftId;
    const shift = targetShiftId
      ? await prisma.shift.findUnique({ where: { id: targetShiftId } })
      : await prisma.shift.findFirst();

    if (!shift) {
      return res.status(400).json({ success: false, message: 'No active shift found' });
    }

    // Server-side Geofence Validation: BYPASSED FOR HR
    let isWithin = true;
    let distance = 0;

    if (!isHr) {
      const geoCheck = validateGeofence(
        parseFloat(latitude),
        parseFloat(longitude),
        shop.latitude,
        shop.longitude,
        shop.geofenceRadius
      );
      isWithin = geoCheck.isWithin;
      distance = geoCheck.distance;
    }

    const now = new Date();
    // Use UTC midnight for exact MySQL @db.Date consistency
    const todayDateOnly = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));

    // If OUTSIDE geofence -> REJECT & LOG (Only for non-HR)
    if (!isWithin) {
      const errorMsg = `INVALID LOCATION: You are not at your assigned workplace. Please proceed to your assigned shop (${Math.round(distance)}m away, allowed radius ${shop.geofenceRadius}m).`;

      await prisma.attendanceLocation.create({
        data: {
          employeeId: employee.id,
          shopId: shop.id,
          latitude: parseFloat(latitude),
          longitude: parseFloat(longitude),
          accuracy: accuracy ? parseFloat(accuracy) : null,
          distanceMeters: distance,
          isWithinGeofence: false,
          eventType: 'CHECK_IN_ATTEMPT',
          status: 'REJECTED',
          errorMessage: errorMsg,
        },
      });

      // Notify supervisor if exists
      if (employee.supervisorId) {
        const sup = await prisma.supervisor.findUnique({
          where: { id: employee.supervisorId },
          include: { user: true },
        });
        if (sup?.userId) {
          await prisma.notification.create({
            data: {
              userId: sup.userId,
              title: 'GPS Geofence Violation',
              message: `${employee.fullName} attempted check-in ${Math.round(distance)}m outside ${shop.name}.`,
              type: 'GEOFENCE_VIOLATION',
            },
          });
        }
      }

      return res.status(400).json({
        success: false,
        isWithinGeofence: false,
        distanceMeters: distance,
        geofenceRadius: shop.geofenceRadius,
        shopName: shop.name,
        message: 'INVALID LOCATION: You are not at your assigned workplace. Please proceed to your assigned shop.',
      });
    }

    // Check existing attendance today
    const existing = await prisma.attendance.findFirst({
      where: {
        employeeId: employee.id,
        shiftId: shift.id,
        date: todayDateOnly,
      },
    });

    if (existing && existing.checkInTime) {
      return res.status(200).json({
        success: true,
        alreadyCheckedIn: true,
        message: `Already checked in for ${shift.name} today at ${new Date(existing.checkInTime).toLocaleTimeString()}`,
        attendance: existing,
        details: {
          checkInTime: existing.checkInTime.toISOString(),
          shopName: shop.name,
          gpsAccuracy: existing.checkInAccuracy ? `${existing.checkInAccuracy} m` : 'Accurate',
          distanceMeters: existing.checkInDistance,
          locationStatus: 'Within permitted geofence',
        },
      });
    }

    // Check late arrival
    const [startHour, startMin] = shift.startTime.split(':').map(Number);
    const shiftStartTime = new Date(todayDateOnly);
    shiftStartTime.setHours(startHour, startMin + shift.gracePeriodMinutes, 0);
    const isLate = now > shiftStartTime;

    let attendance;
    if (existing) {
      attendance = await prisma.attendance.update({
        where: { id: existing.id },
        data: {
          checkInTime: now,
          checkInLat: parseFloat(latitude),
          checkInLng: parseFloat(longitude),
          checkInAccuracy: accuracy ? parseFloat(accuracy) : null,
          checkInDistance: distance,
          status: isLate ? 'LATE' : 'PRESENT',
          isLateArrival: isLate,
          remarks: `Checked in within ${distance}m of ${shop.name}`,
        },
      });
    } else {
      attendance = await prisma.attendance.create({
        data: {
          employeeId: employee.id,
          shopId: shop.id,
          shiftId: shift.id,
          date: todayDateOnly,
          checkInTime: now,
          checkInLat: parseFloat(latitude),
          checkInLng: parseFloat(longitude),
          checkInAccuracy: accuracy ? parseFloat(accuracy) : null,
          checkInDistance: distance,
          status: isLate ? 'LATE' : 'PRESENT',
          isLateArrival: isLate,
          remarks: `Checked in within ${distance}m of ${shop.name}`,
        },
      });
    }

    // Record verified location
    await prisma.attendanceLocation.create({
      data: {
        attendanceId: attendance.id,
        employeeId: employee.id,
        shopId: shop.id,
        latitude: parseFloat(latitude),
        longitude: parseFloat(longitude),
        accuracy: accuracy ? parseFloat(accuracy) : null,
        distanceMeters: distance,
        isWithinGeofence: true,
        eventType: 'CHECK_IN_ATTEMPT',
        status: 'ACCEPTED',
      },
    });

    return res.status(200).json({
      success: true,
      message: 'CHECK-IN ACCEPTED',
      attendance,
      details: {
        checkInTime: now.toISOString(),
        shopName: shop.name,
        gpsAccuracy: accuracy ? `${accuracy} m` : 'Accurate',
        distanceMeters: distance,
        locationStatus: 'Within permitted geofence',
      },
    });
  } catch (error: any) {
    console.error('Check-in error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
}

/**
 * GPS CHECK-OUT WORKFLOW:
 * 1. Verify location.
 * 2. Record check-out timestamp.
 * 3. Calculate working hours.
 */
export async function checkOut(req: AuthRequest, res: Response) {
  try {
    let { employeeId, shopId, shiftId, latitude, longitude, accuracy } = req.body;
    const isHr = req.user?.role === 'HR';

    if (!employeeId && req.user?.employeeId) {
      employeeId = req.user.employeeId;
    }

    if (!employeeId && isHr && req.user?.id) {
      const hrEmp = await prisma.employee.findFirst({ where: { userId: req.user.id } });
      if (hrEmp) {
        employeeId = hrEmp.id;
      }
    }

    if (!employeeId) {
      return res.status(400).json({ success: false, message: 'Employee ID is required' });
    }

    const now = new Date();
    const todayDateOnly = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));

    const attendance = await prisma.attendance.findFirst({
      where: {
        employeeId: String(employeeId),
        date: todayDateOnly,
        checkInTime: { not: null },
      },
      include: { shop: true, shift: true },
      orderBy: { checkInTime: 'desc' },
    });

    if (!attendance || !attendance.checkInTime) {
      return res.status(400).json({
        success: false,
        message: 'No active check-in found for today to check-out from',
      });
    }

    // Calculate duration in minutes
    const diffMs = now.getTime() - new Date(attendance.checkInTime).getTime();
    const durationMinutes = Math.max(1, Math.round(diffMs / (1000 * 60)));

    let distance = 0;
    if (!isHr && latitude && longitude && attendance.shop) {
      const geoCheck = validateGeofence(
        parseFloat(latitude),
        parseFloat(longitude),
        attendance.shop.latitude,
        attendance.shop.longitude,
        attendance.shop.geofenceRadius
      );
      distance = geoCheck.distance;
    }

    const updated = await prisma.attendance.update({
      where: { id: attendance.id },
      data: {
        checkOutTime: now,
        checkOutLat: latitude ? parseFloat(latitude) : null,
        checkOutLng: longitude ? parseFloat(longitude) : null,
        checkOutAccuracy: accuracy ? parseFloat(accuracy) : null,
        checkOutDistance: distance,
        workDurationMinutes: durationMinutes,
      },
      include: { employee: true, shop: true, shift: true },
    });

    const hours = Math.floor(durationMinutes / 60);
    const mins = durationMinutes % 60;

    return res.json({
      success: true,
      message: 'CHECK-OUT RECORDED',
      attendance: updated,
      details: {
        checkOutTime: now.toISOString(),
        shopName: attendance.shop.name,
        workingHours: `${hours}h ${mins}m`,
        totalMinutes: durationMinutes,
      },
    });
  } catch (error: any) {
    console.error('Check-out error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
}

/**
 * Standalone Geofence Verification endpoint for UI live indicator
 */
export async function validateGPS(req: AuthRequest, res: Response) {
  try {
    const { shopId, latitude, longitude } = req.body;
    if (!shopId || latitude === undefined || longitude === undefined) {
      return res.status(400).json({ success: false, message: 'Shop ID and coordinates are required' });
    }

    const shop = await prisma.shop.findUnique({ where: { id: String(shopId) } });
    if (!shop) {
      return res.status(404).json({ success: false, message: 'Shop not found' });
    }

    const { isWithin, distance } = validateGeofence(
      parseFloat(latitude),
      parseFloat(longitude),
      shop.latitude,
      shop.longitude,
      shop.geofenceRadius
    );

    return res.json({
      success: true,
      shop: { id: shop.id, name: shop.name, radius: shop.geofenceRadius },
      distanceMeters: distance,
      isWithinGeofence: isWithin,
      status: isWithin ? 'INSIDE_GEOFENCE' : 'OUTSIDE_GEOFENCE',
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}
