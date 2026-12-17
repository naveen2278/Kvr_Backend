import { Response } from 'express';
import prisma from '../config/db';
import { AuthRequest, createAuditLog } from '../middleware/auth';
import { validateGeofence } from '../utils/geo';

const WEEK_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function parseHHMM(raw?: string | null): number | null {
  if (!raw) return null;
  const parts = String(raw).trim().split(':');
  if (parts.length < 2) return null;
  const h = Number(parts[0]);
  const m = Number(parts[1]);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
  return h * 60 + m;
}

function formatMins12h(totalMins: number): string {
  const norm = ((totalMins % 1440) + 1440) % 1440;
  const h = Math.floor(norm / 60);
  const m = norm % 60;
  const period = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(m).padStart(2, '0')} ${period}`;
}

/**
 * Computes current IST (Asia/Kolkata, UTC+5:30) clock & resolves the shop's
 * fixed opening/closing window for today (dayTimings[today] -> openingTime/closingTime).
 */
function getShopTimeWindowIST(shop: any, now: Date) {
  const istMs = now.getTime() + 330 * 60 * 1000;
  const ist = new Date(istMs);
  const todayKey = WEEK_DAYS[ist.getUTCDay()];
  const nowMin = ist.getUTCHours() * 60 + ist.getUTCMinutes();

  const workingDays: string[] = Array.isArray(shop?.workingDays) ? shop.workingDays.map(String) : [];
  const isClosedToday = workingDays.length > 0 && !workingDays.includes(todayKey);

  const dayTimings = shop?.dayTimings && typeof shop.dayTimings === 'object' ? shop.dayTimings : null;
  const todayTiming = dayTimings?.[todayKey];
  const openRaw = todayTiming?.openingTime || shop?.openingTime || '06:00';
  const closeRaw = todayTiming?.closingTime || shop?.closingTime || '22:00';

  const openMin = parseHHMM(openRaw) ?? 360;
  const closeMin = parseHHMM(closeRaw) ?? 1320;
  const checkInOpenMin = Math.max(0, openMin - 30);

  return {
    todayKey,
    nowMin,
    isClosedToday,
    openMin,
    closeMin,
    checkInOpenMin,
    openLabel: formatMins12h(openMin),
    closeLabel: formatMins12h(closeMin),
    checkInOpenLabel: formatMins12h(checkInOpenMin),
  };
}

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
        employee: { include: { user: { select: { avatarUrl: true } } } },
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
    const isHr = req.user?.role === 'HR' || req.user?.role === 'MANAGER';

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

    // Shop Fixed Time Enforcement (for non-HR users):
    // - Check-in allowed from 30 minutes BEFORE shop opening up to shop closing time.
    // - Checking in AFTER the shop's regular opening time marks the punch as LATE ARRIVAL.
    const shopWindow = getShopTimeWindowIST(shop, now);
    let isLate = false;
    let lateByMinutes = 0;

    if (!isHr) {
      if (shopWindow.isClosedToday) {
        return res.status(400).json({
          success: false,
          code: 'SHOP_CLOSED',
          message: `Shop is closed today (${shopWindow.todayKey}). Check-in is not allowed on a weekly off.`,
        });
      }
      if (shopWindow.nowMin < shopWindow.checkInOpenMin) {
        return res.status(400).json({
          success: false,
          code: 'TOO_EARLY',
          message: `Check-in opens at ${shopWindow.checkInOpenLabel} (30 mins before shop opening at ${shopWindow.openLabel}).`,
        });
      }
      if (shopWindow.nowMin > shopWindow.closeMin) {
        return res.status(400).json({
          success: false,
          code: 'SHOP_HOURS_ENDED',
          message: `Shop hours (${shopWindow.openLabel} – ${shopWindow.closeLabel}) have ended. Check-in is closed for today.`,
        });
      }
      if (shopWindow.nowMin > shopWindow.openMin) {
        isLate = true;
        lateByMinutes = shopWindow.nowMin - shopWindow.openMin;
      }
    }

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
          remarks: isLate
            ? `Late arrival (${lateByMinutes}m after ${shopWindow.openLabel}) · within ${distance}m of ${shop.name}`
            : `Checked in within ${distance}m of ${shop.name}`,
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
          remarks: isLate
            ? `Late arrival (${lateByMinutes}m after ${shopWindow.openLabel}) · within ${distance}m of ${shop.name}`
            : `Checked in within ${distance}m of ${shop.name}`,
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
      message: isLate ? 'CHECK-IN ACCEPTED (LATE ARRIVAL)' : 'CHECK-IN ACCEPTED',
      isLateArrival: isLate,
      lateByMinutes,
      attendance,
      details: {
        checkInTime: now.toISOString(),
        shopName: shop.name,
        shopHours: `${shopWindow.openLabel} – ${shopWindow.closeLabel}`,
        isLateArrival: isLate,
        lateByMinutes,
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
    const isHr = req.user?.role === 'HR' || req.user?.role === 'MANAGER';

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

    // Enforce shop fixed time window for check-out (non-HR)
    if (!isHr && attendance.shop) {
      const shopWindow = getShopTimeWindowIST(attendance.shop, now);
      if (shopWindow.isClosedToday) {
        return res.status(400).json({
          success: false,
          code: 'SHOP_CLOSED',
          message: `Shop is closed today (${shopWindow.todayKey}). Check-out is not available.`,
        });
      }
      if (shopWindow.nowMin < shopWindow.checkInOpenMin || shopWindow.nowMin > shopWindow.closeMin) {
        return res.status(400).json({
          success: false,
          code: 'OUTSIDE_SHOP_HOURS',
          message: `Check-out is only allowed during shop hours (${shopWindow.openLabel} – ${shopWindow.closeLabel}).`,
        });
      }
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

    // Auto-close any active Break/Lunch pause on Check-Out
    let breakMinutes = attendance.breakMinutes || 0;
    let lunchMinutes = attendance.lunchMinutes || 0;
    const pauseLogs: any[] = Array.isArray(attendance.pauseLogs) ? [...(attendance.pauseLogs as any[])] : [];
    if (attendance.activePauseType && attendance.activePauseStart) {
      const pauseElapsedSec = Math.max(1, Math.round((now.getTime() - new Date(attendance.activePauseStart).getTime()) / 1000));
      const pauseElapsedMin = Math.max(1, Math.round(pauseElapsedSec / 60));
      if (attendance.activePauseType === 'BREAK') breakMinutes += pauseElapsedMin;
      else if (attendance.activePauseType === 'LUNCH') lunchMinutes += pauseElapsedMin;

      const openIdx = [...pauseLogs].reverse().findIndex((p) => !p.endTime && p.type === attendance.activePauseType);
      if (openIdx >= 0) {
        const realIdx = pauseLogs.length - 1 - openIdx;
        pauseLogs[realIdx] = {
          ...pauseLogs[realIdx],
          endTime: now.toISOString(),
          durationSeconds: pauseElapsedSec,
          durationMinutes: pauseElapsedMin,
        };
      }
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
        breakMinutes,
        lunchMinutes,
        activePauseType: null,
        activePauseStart: null,
        pauseLogs,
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

async function resolveEmployeeIdForUser(req: AuthRequest): Promise<string | null> {
  if (req.user?.employeeId) return req.user.employeeId;
  if (req.user?.id) {
    const emp = await prisma.employee.findFirst({
      where: { userId: req.user.id },
      select: { id: true },
    });
    if (emp) return emp.id;
  }
  return null;
}

export async function startPause(req: AuthRequest, res: Response) {
  try {
    const rawType = String(req.body?.type || '').toUpperCase();
    if (rawType !== 'BREAK' && rawType !== 'LUNCH') {
      return res.status(400).json({ success: false, message: 'Pause type must be BREAK or LUNCH' });
    }

    const employeeId = req.body?.employeeId ? String(req.body.employeeId) : await resolveEmployeeIdForUser(req);
    if (!employeeId) {
      return res.status(400).json({ success: false, message: 'Employee record not found' });
    }

    const now = new Date();
    const todayDateOnly = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
    const attendance = await prisma.attendance.findFirst({
      where: {
        employeeId,
        date: todayDateOnly,
        checkInTime: { not: null },
        checkOutTime: null,
      },
      orderBy: { checkInTime: 'desc' },
    });

    if (!attendance) {
      return res.status(400).json({ success: false, message: 'No active check-in found for today' });
    }

    let breakMinutes = attendance.breakMinutes || 0;
    let lunchMinutes = attendance.lunchMinutes || 0;
    const pauseLogs: any[] = Array.isArray(attendance.pauseLogs) ? [...(attendance.pauseLogs as any[])] : [];

    // If same pause type is already active, return it idempotently
    if (attendance.activePauseType === rawType && attendance.activePauseStart) {
      return res.json({ success: true, attendance });
    }

    // Close any different active pause before starting the new one
    if (attendance.activePauseType && attendance.activePauseStart) {
      const prevSec = Math.max(1, Math.round((now.getTime() - new Date(attendance.activePauseStart).getTime()) / 1000));
      const prevMin = Math.max(1, Math.round(prevSec / 60));
      if (attendance.activePauseType === 'BREAK') breakMinutes += prevMin;
      else if (attendance.activePauseType === 'LUNCH') lunchMinutes += prevMin;

      const openIdx = [...pauseLogs].reverse().findIndex((p) => !p.endTime);
      if (openIdx >= 0) {
        const realIdx = pauseLogs.length - 1 - openIdx;
        pauseLogs[realIdx] = {
          ...pauseLogs[realIdx],
          endTime: now.toISOString(),
          durationSeconds: prevSec,
          durationMinutes: prevMin,
        };
      }
    }

    pauseLogs.push({
      type: rawType,
      startTime: now.toISOString(),
      endTime: null,
      durationSeconds: 0,
      durationMinutes: 0,
    });

    const updated = await prisma.attendance.update({
      where: { id: attendance.id },
      data: {
        activePauseType: rawType,
        activePauseStart: now,
        breakMinutes,
        lunchMinutes,
        pauseLogs,
      },
    });

    return res.json({ success: true, attendance: updated });
  } catch (error: any) {
    console.error('Start pause error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function endPause(req: AuthRequest, res: Response) {
  try {
    const employeeId = req.body?.employeeId ? String(req.body.employeeId) : await resolveEmployeeIdForUser(req);
    if (!employeeId) {
      return res.status(400).json({ success: false, message: 'Employee record not found' });
    }

    const now = new Date();
    const todayDateOnly = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
    const attendance = await prisma.attendance.findFirst({
      where: {
        employeeId,
        date: todayDateOnly,
        checkInTime: { not: null },
      },
      orderBy: { checkInTime: 'desc' },
    });

    if (!attendance) {
      return res.status(400).json({ success: false, message: 'No attendance record found for today' });
    }

    if (!attendance.activePauseType || !attendance.activePauseStart) {
      return res.json({ success: true, attendance, elapsedSeconds: 0, elapsedMinutes: 0 });
    }

    const elapsedSec = Math.max(1, Math.round((now.getTime() - new Date(attendance.activePauseStart).getTime()) / 1000));
    const elapsedMin = Math.max(1, Math.round(elapsedSec / 60));

    let breakMinutes = attendance.breakMinutes || 0;
    let lunchMinutes = attendance.lunchMinutes || 0;
    if (attendance.activePauseType === 'BREAK') breakMinutes += elapsedMin;
    else if (attendance.activePauseType === 'LUNCH') lunchMinutes += elapsedMin;

    const pauseLogs: any[] = Array.isArray(attendance.pauseLogs) ? [...(attendance.pauseLogs as any[])] : [];
    const openIdx = [...pauseLogs].reverse().findIndex((p) => !p.endTime);
    if (openIdx >= 0) {
      const realIdx = pauseLogs.length - 1 - openIdx;
      pauseLogs[realIdx] = {
        ...pauseLogs[realIdx],
        endTime: now.toISOString(),
        durationSeconds: elapsedSec,
        durationMinutes: elapsedMin,
      };
    } else {
      pauseLogs.push({
        type: attendance.activePauseType,
        startTime: new Date(attendance.activePauseStart).toISOString(),
        endTime: now.toISOString(),
        durationSeconds: elapsedSec,
        durationMinutes: elapsedMin,
      });
    }

    const updated = await prisma.attendance.update({
      where: { id: attendance.id },
      data: {
        activePauseType: null,
        activePauseStart: null,
        breakMinutes,
        lunchMinutes,
        pauseLogs,
      },
    });

    return res.json({
      success: true,
      attendance: updated,
      elapsedSeconds: elapsedSec,
      elapsedMinutes: elapsedMin,
    });
  } catch (error: any) {
    console.error('End pause error:', error);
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

interface ApprovalHistoryEntry {
  stage: string;
  approverId: string;
  approverName: string;
  approverRole: string;
  action: 'APPROVED' | 'REJECTED';
  comments: string | null;
  timestamp: string;
}

function getHistoryArray(raw: any): ApprovalHistoryEntry[] {
  return Array.isArray(raw) ? (raw as ApprovalHistoryEntry[]) : [];
}

function canUserActOnRequest(
  actor: { id: string; role: string } | undefined,
  reqRow: {
    userId: string;
    status: string;
    currentStage: string;
    currentApproverId?: string | null;
    supervisorApproverId?: string | null;
    managerApproverId?: string | null;
    hrApproverId?: string | null;
  }
): boolean {
  if (!actor) return false;
  if (reqRow.status !== 'PENDING') return false;
  // Never allow self-approval / self-rejection
  if (reqRow.userId === actor.id) return false;

  const role = actor.role;
  const stage = reqRow.currentStage;

  if (stage === 'SUPER_ADMIN') {
    return role === 'SUPER_ADMIN' || role === 'ADMIN';
  }
  if (stage === 'HR') {
    if (role !== 'HR') return false;
    const targetHr = reqRow.currentApproverId || reqRow.hrApproverId;
    return !targetHr || targetHr === actor.id;
  }
  if (stage === 'MANAGER') {
    if (role !== 'MANAGER') return false;
    const targetMgr = reqRow.currentApproverId || reqRow.managerApproverId;
    return !targetMgr || targetMgr === actor.id;
  }
  if (stage === 'SUPERVISOR') {
    if (role !== 'SUPERVISOR') return false;
    const targetSup = reqRow.currentApproverId || reqRow.supervisorApproverId;
    return !targetSup || targetSup === actor.id;
  }
  return false;
}

/**
 * Role-based Late Log Visibility:
 * - SUPER_ADMIN / ADMIN: All late logs (HR, Managers, Supervisors, Employees)
 * - HR: Only Managers' late logs
 * - MANAGER: Only their assigned Supervisors' and Employees' late logs
 * - SUPERVISOR: Only their assigned Employees' late logs
 * - EMPLOYEE / MARKETING_EXECUTIVE: Only their own late logs
 */
export async function getLateLogs(req: AuthRequest, res: Response) {
  try {
    const actor = req.user;
    if (!actor) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }

    const { date, startDate, endDate } = req.query;
    const where: any = {
      OR: [{ isLateArrival: true }, { status: 'LATE' }],
    };

    if (date) {
      where.date = new Date(String(date));
    } else if (startDate && endDate) {
      where.date = {
        gte: new Date(String(startDate)),
        lte: new Date(String(endDate)),
      };
    }

    if (actor.role === 'SUPER_ADMIN' || actor.role === 'ADMIN') {
      // Full visibility across HR, Managers, Supervisors, and Employees
    } else if (actor.role === 'HR') {
      // HR can view ONLY Managers' late logs
      where.employee = {
        user: {
          role: { name: 'MANAGER' },
          OR: [{ hrUserId: actor.id }, { hrUserId: null }],
        },
      };
    } else if (actor.role === 'MANAGER') {
      // Manager can view ONLY their assigned Supervisors' and Employees' late logs
      where.employee = {
        AND: [
          {
            user: {
              role: { name: { in: ['SUPERVISOR', 'EMPLOYEE', 'MARKETING_EXECUTIVE'] } },
            },
          },
          {
            OR: [
              { managerUserId: actor.id },
              { supervisor: { managerUserId: actor.id } },
              { user: { supervisor: { managerUserId: actor.id } } },
            ],
          },
        ],
      };
    } else if (actor.role === 'SUPERVISOR') {
      // Supervisor can view ONLY their assigned Employees' late logs
      if (!actor.supervisorId) {
        return res.json({ success: true, count: 0, attendances: [] });
      }
      where.employee = {
        supervisorId: actor.supervisorId,
        user: {
          role: { name: { in: ['EMPLOYEE', 'MARKETING_EXECUTIVE'] } },
        },
      };
    } else {
      // Employee / Marketing Executive can view ONLY their own late logs
      where.employee = { userId: actor.id };
    }

    const attendances = await prisma.attendance.findMany({
      where,
      include: {
        employee: {
          include: {
            user: {
              select: {
                id: true,
                avatarUrl: true,
                role: { select: { name: true, displayName: true } },
              },
            },
          },
        },
        shop: true,
        shift: true,
      },
      orderBy: [{ date: 'desc' }, { checkInTime: 'desc' }],
      take: 200,
    });

    return res.json({ success: true, count: attendances.length, attendances });
  } catch (error: any) {
    console.error('getLateLogs error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
}

/**
 * Submit a Late / Re-Check-In Approval Request following the role-based approval hierarchy:
 * - HR -> Super Admin
 * - Manager -> HR
 * - Supervisor -> Assigned Manager
 * - Employee -> Assigned Supervisor -> Assigned Manager (2-step)
 */
export async function requestCheckInApproval(req: AuthRequest, res: Response) {
  try {
    const userId = req.user?.id;
    const requesterRole = req.user?.role || 'EMPLOYEE';
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }

    let { attendanceId, employeeId, reason, requestType } = req.body;
    if (!reason || String(reason).trim().length < 3) {
      return res.status(400).json({
        success: false,
        message: 'Please provide a valid reason for the late / check-in approval request',
      });
    }

    const requesterUser = await prisma.user.findUnique({
      where: { id: userId },
      include: {
        role: true,
        employee: {
          include: {
            supervisor: { include: { user: { select: { id: true, name: true } } } },
          },
        },
        supervisor: true,
      },
    });

    if (!employeeId) {
      employeeId = requesterUser?.employee?.id;
    }

    let attendance = attendanceId
      ? await prisma.attendance.findUnique({
          where: { id: String(attendanceId) },
          include: { employee: true, shop: true, shift: true },
        })
      : null;

    if (!attendance && employeeId) {
      const now = new Date();
      const todayDateOnly = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
      attendance = await prisma.attendance.findFirst({
        where: {
          employeeId: String(employeeId),
          date: todayDateOnly,
        },
        include: { employee: true, shop: true, shift: true },
        orderBy: { checkInTime: 'desc' },
      });
    }

    if (!attendance) {
      return res.status(404).json({
        success: false,
        message: 'No attendance record found for today to attach a late / check-in request',
      });
    }

    const resolvedType =
      requestType === 'RE_CHECKIN' || (attendance.checkOutTime != null && requestType !== 'LATE_CHECKIN')
        ? 'RE_CHECKIN'
        : 'LATE_CHECKIN';

    const existingPending = await prisma.checkInApprovalRequest.findFirst({
      where: {
        attendanceId: attendance.id,
        status: 'PENDING',
      },
    });

    if (existingPending) {
      return res.status(400).json({
        success: false,
        message: 'A request for this attendance record is already pending approval',
      });
    }

    let currentStage = 'SUPER_ADMIN';
    let currentApproverId: string | null = null;
    let supervisorApproverId: string | null = null;
    let managerApproverId: string | null = null;
    let hrApproverId: string | null = null;
    let notifyUserIds: string[] = [];
    let authorityLabel = 'Super Admin';

    if (requesterRole === 'HR') {
      currentStage = 'SUPER_ADMIN';
      authorityLabel = 'Super Admin';
      const admins = await prisma.user.findMany({
        where: { status: { not: 'INACTIVE' }, role: { name: { in: ['SUPER_ADMIN', 'ADMIN'] } } },
        select: { id: true },
      });
      notifyUserIds = admins.map((a) => a.id);
    } else if (requesterRole === 'MANAGER') {
      currentStage = 'HR';
      authorityLabel = 'HR';
      hrApproverId = requesterUser?.hrUserId || requesterUser?.employee?.hrUserId || null;
      currentApproverId = hrApproverId;
      if (hrApproverId) {
        notifyUserIds = [hrApproverId];
      } else {
        const hrs = await prisma.user.findMany({
          where: { status: { not: 'INACTIVE' }, role: { name: 'HR' } },
          select: { id: true },
        });
        notifyUserIds = hrs.map((h) => h.id);
      }
    } else if (requesterRole === 'SUPERVISOR') {
      currentStage = 'MANAGER';
      authorityLabel = 'Manager';
      managerApproverId =
        requesterUser?.supervisor?.managerUserId || requesterUser?.employee?.managerUserId || null;
      currentApproverId = managerApproverId;
      if (managerApproverId) {
        notifyUserIds = [managerApproverId];
      } else {
        const mgrs = await prisma.user.findMany({
          where: { status: { not: 'INACTIVE' }, role: { name: 'MANAGER' } },
          select: { id: true },
        });
        notifyUserIds = mgrs.map((m) => m.id);
      }
    } else {
      const emp = requesterUser?.employee;
      supervisorApproverId = emp?.supervisor?.userId || null;
      managerApproverId = emp?.managerUserId || emp?.supervisor?.managerUserId || null;

      if (!supervisorApproverId && !managerApproverId) {
        return res.status(400).json({
          success: false,
          message: 'No assigned Supervisor or Manager found in your reporting hierarchy',
        });
      }

      if (supervisorApproverId) {
        currentStage = 'SUPERVISOR';
        currentApproverId = supervisorApproverId;
        authorityLabel = 'Supervisor';
        notifyUserIds = [supervisorApproverId];
      } else {
        currentStage = 'MANAGER';
        currentApproverId = managerApproverId;
        authorityLabel = 'Manager';
        notifyUserIds = managerApproverId ? [managerApproverId] : [];
      }
    }

    const approvalRequest = await prisma.checkInApprovalRequest.create({
      data: {
        attendanceId: attendance.id,
        employeeId: attendance.employeeId,
        userId,
        requestType: resolvedType,
        requesterRole,
        reason: String(reason).trim(),
        status: 'PENDING',
        currentStage,
        currentApproverId,
        supervisorApproverId,
        managerApproverId,
        hrApproverId,
        approvalHistory: [],
      },
      include: {
        employee: { include: { user: { select: { avatarUrl: true, role: { select: { name: true } } } } } },
        attendance: { include: { shop: true, shift: true } },
      },
    });

    if (notifyUserIds.length > 0) {
      const requesterName = attendance.employee?.fullName || req.user?.name || requesterRole;
      const reqLabel = resolvedType === 'RE_CHECKIN' ? 'Re-Check-In' : 'Late Arrival';
      await Promise.all(
        notifyUserIds.map((targetId) =>
          prisma.notification.create({
            data: {
              userId: targetId,
              title: `${reqLabel} Approval Request`,
              message: `${requesterName} (${requesterRole}) submitted a ${reqLabel.toLowerCase()} request. Reason: "${String(reason).trim()}"`,
              type: 'CHECKIN_APPROVAL',
              isRead: false,
            },
          })
        )
      );
    }

    return res.status(201).json({
      success: true,
      message: `Late request submitted to ${authorityLabel} for approval`,
      request: { ...approvalRequest, canAct: false },
    });
  } catch (error: any) {
    console.error('Request check-in approval error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
}

/**
 * List Late / Check-In Approval Requests strictly scoped by role and reporting hierarchy.
 */
export async function getCheckInApprovalRequests(req: AuthRequest, res: Response) {
  try {
    const actor = req.user;
    if (!actor) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }

    const { status, mine } = req.query;
    const where: any = {};

    if (status) {
      where.status = String(status);
    }

    if (mine === 'true') {
      where.userId = actor.id;
    } else if (actor.role === 'SUPER_ADMIN' || actor.role === 'ADMIN') {
      // Super Admin sees all requests across the organization
    } else if (actor.role === 'HR') {
      where.OR = [
        { userId: actor.id },
        { requesterRole: 'MANAGER', hrApproverId: actor.id },
        { requesterRole: 'MANAGER', hrApproverId: null },
        { currentStage: 'HR', currentApproverId: actor.id },
      ];
    } else if (actor.role === 'MANAGER') {
      where.OR = [
        { userId: actor.id },
        { managerApproverId: actor.id, requesterRole: 'SUPERVISOR' },
        { managerApproverId: actor.id, currentStage: { in: ['MANAGER', 'COMPLETED'] } },
        { managerApproverId: actor.id, reviewedById: actor.id },
        { currentStage: 'MANAGER', currentApproverId: actor.id },
      ];
    } else if (actor.role === 'SUPERVISOR') {
      where.OR = [
        { userId: actor.id },
        { supervisorApproverId: actor.id },
        { currentStage: 'SUPERVISOR', currentApproverId: actor.id },
      ];
    } else {
      where.userId = actor.id;
    }

    const rawRequests = await prisma.checkInApprovalRequest.findMany({
      where,
      include: {
        employee: {
          include: {
            user: {
              select: {
                avatarUrl: true,
                role: { select: { name: true, displayName: true } },
              },
            },
          },
        },
        attendance: {
          include: {
            shop: true,
            shift: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });

    const requests = rawRequests.map((r) => ({
      ...r,
      approvalHistory: getHistoryArray(r.approvalHistory),
      canAct: canUserActOnRequest(actor, r),
    }));

    return res.json({ success: true, requests });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

/**
 * Role-based Multi-Stage Approval with automatic forwarding & history tracking.
 */
export async function approveCheckInApproval(req: AuthRequest, res: Response) {
  try {
    const actor = req.user;
    if (!actor) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }

    const id = String(req.params.id);
    const remarks = req.body?.remarks ? String(req.body.remarks).trim() : null;

    const existing = await prisma.checkInApprovalRequest.findUnique({
      where: { id },
      include: { employee: true, attendance: true },
    });

    if (!existing) {
      return res.status(404).json({ success: false, message: 'Late / Check-In approval request not found' });
    }

    if (existing.userId === actor.id) {
      return res.status(403).json({ success: false, message: 'You cannot approve your own late request' });
    }

    if (existing.status !== 'PENDING') {
      return res.status(400).json({ success: false, message: `Request is already ${existing.status}` });
    }

    if (!canUserActOnRequest(actor, existing)) {
      return res.status(403).json({
        success: false,
        message: `You are not authorized to approve this request at the current stage (${existing.currentStage})`,
      });
    }

    const now = new Date();
    const history = getHistoryArray(existing.approvalHistory);
    const nextHistory: ApprovalHistoryEntry[] = [
      ...history,
      {
        stage: existing.currentStage,
        approverId: actor.id,
        approverName: actor.name,
        approverRole: actor.role,
        action: 'APPROVED',
        comments: remarks,
        timestamp: now.toISOString(),
      },
    ];

    if (existing.currentStage === 'SUPERVISOR' && existing.managerApproverId) {
      const forwarded = await prisma.checkInApprovalRequest.update({
        where: { id },
        data: {
          status: 'PENDING',
          currentStage: 'MANAGER',
          currentApproverId: existing.managerApproverId,
          approvalHistory: nextHistory as any,
          adminRemarks: remarks,
        },
        include: {
          employee: { include: { user: { select: { avatarUrl: true } } } },
          attendance: { include: { shop: true, shift: true } },
        },
      });

      const empName = existing.employee?.fullName || 'Employee';
      await prisma.notification.create({
        data: {
          userId: existing.managerApproverId,
          title: 'Late Request Forwarded for Final Approval',
          message: `Supervisor ${actor.name} approved ${empName}'s late request and forwarded it to you for final approval.`,
          type: 'CHECKIN_APPROVAL',
          isRead: false,
        },
      });

      await prisma.notification.create({
        data: {
          userId: existing.userId,
          title: 'Supervisor Approved Your Late Request',
          message: `Your Supervisor (${actor.name}) approved your late request. It has been forwarded to your Manager for final approval.`,
          type: 'CHECKIN_APPROVAL',
          isRead: false,
        },
      });

      return res.json({
        success: true,
        forwarded: true,
        message: 'Approved by Supervisor and forwarded to Manager for final approval.',
        request: { ...forwarded, approvalHistory: nextHistory, canAct: false },
      });
    }

    const updatedRequest = await prisma.checkInApprovalRequest.update({
      where: { id },
      data: {
        status: 'APPROVED',
        currentStage: 'COMPLETED',
        currentApproverId: null,
        approvalHistory: nextHistory as any,
        adminRemarks: remarks,
        reviewedById: actor.id,
        reviewedAt: now,
      },
      include: {
        employee: { include: { user: { select: { avatarUrl: true } } } },
        attendance: { include: { shop: true, shift: true } },
      },
    });

    if (existing.requestType === 'RE_CHECKIN' && existing.attendance?.checkOutTime) {
      await prisma.attendance.update({
        where: { id: existing.attendanceId },
        data: {
          checkOutTime: null,
          checkOutLat: null,
          checkOutLng: null,
          checkOutAccuracy: null,
          checkOutDistance: null,
          workDurationMinutes: 0,
          status: 'PRESENT',
          remarks: `Re-Check-In approved by ${actor.name} (${existing.reason})`,
        },
      });
    } else {
      await prisma.attendance.update({
        where: { id: existing.attendanceId },
        data: {
          remarks: `Late request approved by ${actor.name} (${actor.role})${remarks ? ` · ${remarks}` : ''}`,
        },
      });
    }

    await prisma.notification.create({
      data: {
        userId: existing.userId,
        title: 'Late / Check-In Request Approved',
        message: `${actor.name} (${actor.role}) granted final approval for your request.${remarks ? ` Remarks: ${remarks}` : ''}`,
        type: 'CHECKIN_APPROVAL',
        isRead: false,
      },
    });

    return res.json({
      success: true,
      message: 'Request approved successfully.',
      request: { ...updatedRequest, approvalHistory: nextHistory, canAct: false },
    });
  } catch (error: any) {
    console.error('Approve check-in request error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
}

/**
 * Role-based Rejection (immediately sets status to REJECTED and halts forwarding).
 */
export async function rejectCheckInApproval(req: AuthRequest, res: Response) {
  try {
    const actor = req.user;
    if (!actor) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }

    const id = String(req.params.id);
    const remarks = req.body?.remarks ? String(req.body.remarks).trim() : null;

    const existing = await prisma.checkInApprovalRequest.findUnique({
      where: { id },
    });

    if (!existing) {
      return res.status(404).json({ success: false, message: 'Late / Check-In approval request not found' });
    }

    if (existing.userId === actor.id) {
      return res.status(403).json({ success: false, message: 'You cannot reject your own late request' });
    }

    if (existing.status !== 'PENDING') {
      return res.status(400).json({ success: false, message: `Request is already ${existing.status}` });
    }

    if (!canUserActOnRequest(actor, existing)) {
      return res.status(403).json({
        success: false,
        message: `You are not authorized to reject this request at the current stage (${existing.currentStage})`,
      });
    }

    const now = new Date();
    const history = getHistoryArray(existing.approvalHistory);
    const nextHistory: ApprovalHistoryEntry[] = [
      ...history,
      {
        stage: existing.currentStage,
        approverId: actor.id,
        approverName: actor.name,
        approverRole: actor.role,
        action: 'REJECTED',
        comments: remarks,
        timestamp: now.toISOString(),
      },
    ];

    const updatedRequest = await prisma.checkInApprovalRequest.update({
      where: { id },
      data: {
        status: 'REJECTED',
        currentStage: 'REJECTED',
        currentApproverId: null,
        approvalHistory: nextHistory as any,
        adminRemarks: remarks,
        reviewedById: actor.id,
        reviewedAt: now,
      },
      include: {
        employee: { include: { user: { select: { avatarUrl: true } } } },
        attendance: { include: { shop: true, shift: true } },
      },
    });

    await prisma.notification.create({
      data: {
        userId: existing.userId,
        title: 'Late / Check-In Request Rejected',
        message: `${actor.name} (${actor.role}) rejected your request.${remarks ? ` Reason: ${remarks}` : ''}`,
        type: 'CHECKIN_APPROVAL',
        isRead: false,
      },
    });

    return res.json({
      success: true,
      message: 'Request rejected.',
      request: { ...updatedRequest, approvalHistory: nextHistory, canAct: false },
    });
  } catch (error: any) {
    console.error('Reject check-in request error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
}
