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

/**
 * Request Check-In Approval (Re-Check-In) when HR accidentally clicks Check-Out during duty hours
 */
export async function requestCheckInApproval(req: AuthRequest, res: Response) {
  try {
    const { attendanceId, reason } = req.body;
    const userId = req.user?.id;
    let employeeId = req.body.employeeId || req.user?.employeeId;

    if (!userId) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }

    if (!reason || !String(reason).trim()) {
      return res.status(400).json({
        success: false,
        message: 'Please provide a valid reason for the Check-In approval request',
      });
    }

    if (!employeeId) {
      const emp = await prisma.employee.findFirst({ where: { userId } });
      employeeId = emp?.id;
    }

    // Find the target attendance record (either explicit attendanceId or today's checked-out record)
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
          checkOutTime: { not: null },
        },
        include: { employee: true, shop: true, shift: true },
        orderBy: { checkOutTime: 'desc' },
      });
    }

    if (!attendance) {
      return res.status(404).json({
        success: false,
        message: 'No checked-out attendance record found for today',
      });
    }

    if (!attendance.checkOutTime) {
      return res.status(400).json({
        success: false,
        message: 'You are already checked in and on active duty',
      });
    }

    // Prevent duplicate pending requests for the same attendance record
    const existingPending = await prisma.checkInApprovalRequest.findFirst({
      where: {
        attendanceId: attendance.id,
        status: 'PENDING',
      },
    });

    if (existingPending) {
      return res.status(400).json({
        success: false,
        message: 'A Check-In approval request is already pending Admin review',
      });
    }

    const approvalRequest = await prisma.checkInApprovalRequest.create({
      data: {
        attendanceId: attendance.id,
        employeeId: attendance.employeeId,
        userId,
        reason: String(reason).trim(),
        status: 'PENDING',
      },
      include: {
        employee: true,
        attendance: { include: { shop: true, shift: true } },
      },
    });

    // Notify all active Admins / Super Admins
    const admins = await prisma.user.findMany({
      where: {
        status: { not: 'INACTIVE' },
        role: { name: { in: ['SUPER_ADMIN', 'ADMIN'] } },
      },
      select: { id: true },
    });

    if (admins.length > 0) {
      const requesterName = attendance.employee?.fullName || req.user?.name || 'HR Manager';
      await Promise.all(
        admins.map((admin) =>
          prisma.notification.create({
            data: {
              userId: admin.id,
              title: 'Check-In Approval Request',
              message: `${requesterName} requested Re-Check-In approval after accidental check-out. Reason: "${String(reason).trim()}"`,
              type: 'CHECKIN_APPROVAL',
              isRead: false,
            },
          })
        )
      );
    }

    return res.status(201).json({
      success: true,
      message: 'Check-In approval request submitted to Admin for review',
      request: approvalRequest,
    });
  } catch (error: any) {
    console.error('Request check-in approval error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
}

/**
 * List Check-In Approval Requests (Admin sees all; HR/staff with ?mine=true sees their own)
 */
export async function getCheckInApprovalRequests(req: AuthRequest, res: Response) {
  try {
    const { status, mine } = req.query;
    const where: any = {};

    if (status) {
      where.status = String(status);
    }

    if (mine === 'true' || (req.user?.role !== 'SUPER_ADMIN' && req.user?.role !== 'ADMIN')) {
      where.userId = req.user?.id;
    }

    const requests = await prisma.checkInApprovalRequest.findMany({
      where,
      include: {
        employee: { include: { user: { select: { avatarUrl: true } } } },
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

    return res.json({ success: true, requests });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

/**
 * Admin approves a Check-In Approval Request -> reopens today's duty session (clears accidental checkOutTime)
 */
export async function approveCheckInApproval(req: AuthRequest, res: Response) {
  try {
    const id = String(req.params.id);
    const adminRemarks = req.body?.remarks ? String(req.body.remarks).trim() : null;

    const existing = await prisma.checkInApprovalRequest.findUnique({
      where: { id },
      include: { employee: true, attendance: true },
    });

    if (!existing) {
      return res.status(404).json({ success: false, message: 'Check-In approval request not found' });
    }

    if (existing.status !== 'PENDING') {
      return res.status(400).json({ success: false, message: `Request is already ${existing.status}` });
    }

    const updatedRequest = await prisma.checkInApprovalRequest.update({
      where: { id },
      data: {
        status: 'APPROVED',
        adminRemarks,
        reviewedById: req.user?.id || null,
        reviewedAt: new Date(),
      },
      include: {
        employee: true,
        attendance: { include: { shop: true, shift: true } },
      },
    });

    // Reopen the attendance record so HR is back on active duty and can check out properly later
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
        remarks: `Re-Check-In approved by Admin (${existing.reason})`,
      },
    });

    // Notify the requesting HR user
    await prisma.notification.create({
      data: {
        userId: existing.userId,
        title: 'Check-In Approval Granted',
        message: `Admin approved your Re-Check-In request.${adminRemarks ? ` Remarks: ${adminRemarks}` : ''} Your duty session has been resumed.`,
        type: 'CHECKIN_APPROVAL',
        isRead: false,
      },
    });

    return res.json({
      success: true,
      message: 'Check-In approval granted. Duty session resumed.',
      request: updatedRequest,
    });
  } catch (error: any) {
    console.error('Approve check-in request error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
}

/**
 * Admin rejects a Check-In Approval Request
 */
export async function rejectCheckInApproval(req: AuthRequest, res: Response) {
  try {
    const id = String(req.params.id);
    const adminRemarks = req.body?.remarks ? String(req.body.remarks).trim() : null;

    const existing = await prisma.checkInApprovalRequest.findUnique({
      where: { id },
    });

    if (!existing) {
      return res.status(404).json({ success: false, message: 'Check-In approval request not found' });
    }

    if (existing.status !== 'PENDING') {
      return res.status(400).json({ success: false, message: `Request is already ${existing.status}` });
    }

    const updatedRequest = await prisma.checkInApprovalRequest.update({
      where: { id },
      data: {
        status: 'REJECTED',
        adminRemarks,
        reviewedById: req.user?.id || null,
        reviewedAt: new Date(),
      },
      include: {
        employee: true,
        attendance: { include: { shop: true, shift: true } },
      },
    });

    await prisma.notification.create({
      data: {
        userId: existing.userId,
        title: 'Check-In Approval Rejected',
        message: `Admin rejected your Re-Check-In request.${adminRemarks ? ` Reason: ${adminRemarks}` : ''}`,
        type: 'CHECKIN_APPROVAL',
        isRead: false,
      },
    });

    return res.json({
      success: true,
      message: 'Check-In approval request rejected.',
      request: updatedRequest,
    });
  } catch (error: any) {
    console.error('Reject check-in request error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
}
