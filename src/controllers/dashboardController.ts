import { Response } from 'express';
import prisma from '../config/db';
import { AuthRequest } from '../middleware/auth';

export async function getDashboardStats(req: AuthRequest, res: Response) {
  try {
    const userRole = req.user?.role;
    const supervisorId = req.user?.supervisorId;

    const today = new Date();
    const todayDateOnly = new Date(today.getFullYear(), today.getMonth(), today.getDate());

    // If supervisor, find assigned shop IDs
    let shopFilter: any = {};
    let employeeFilter: any = {};
    if (userRole === 'SUPERVISOR' && supervisorId) {
      const assignedShops = await prisma.supervisorShop.findMany({
        where: { supervisorId },
        select: { shopId: true },
      });
      const shopIds = assignedShops.map((s) => s.shopId);
      shopFilter = { id: { in: shopIds } };
      employeeFilter = {
        OR: [
          { supervisorId },
          { currentShopId: { in: shopIds } },
        ],
      };
    }

    const [
      totalEmployees,
      permanentEmployees,
      temporaryEmployees,
      marketingExecutives,
      totalShops,
      totalSupervisors,
      todayAttendances,
      pendingLeaves,
      todayVisits,
      gpsViolationsCount,
    ] = await Promise.all([
      prisma.employee.count({ where: { employmentStatus: 'ACTIVE', ...employeeFilter } }),
      prisma.employee.count({ where: { employeeType: 'PERMANENT', employmentStatus: 'ACTIVE', ...employeeFilter } }),
      prisma.employee.count({ where: { employeeType: 'TEMPORARY', employmentStatus: 'ACTIVE', ...employeeFilter } }),
      prisma.employee.count({ where: { employeeType: 'MARKETING_EXECUTIVE', employmentStatus: 'ACTIVE', ...employeeFilter } }),
      prisma.shop.count({ where: { status: 'ACTIVE', ...shopFilter } }),
      prisma.supervisor.count({ where: { status: 'ACTIVE' } }),
      prisma.attendance.findMany({
        where: { date: todayDateOnly },
        select: { status: true },
      }),
      prisma.leaveRequest.count({ where: { status: 'PENDING' } }),
      prisma.marketingVisit.findMany({
        where: { scheduledDate: todayDateOnly },
        select: { status: true, isDelayed: true },
      }),
      prisma.attendanceLocation.count({
        where: { status: 'REJECTED' },
      }),
    ]);

    const presentCount = todayAttendances.filter((a) => a.status === 'PRESENT' || a.status === 'LATE').length;
    const onLeaveCount = todayAttendances.filter((a) => a.status === 'ON_LEAVE').length;
    const absentCount = Math.max(0, totalEmployees - presentCount - onLeaveCount);

    return res.json({
      success: true,
      data: {
        totalEmployees,
        permanentEmployees,
        temporaryEmployees,
        marketingExecutives,
        presentEmployees: presentCount,
        absentEmployees: absentCount,
        employeesOnLeave: onLeaveCount,
        totalShops,
        activeSupervisors: totalSupervisors,
        pendingLeaveRequests: pendingLeaves,
        gpsViolations: gpsViolationsCount,
        todayFieldVisits: todayVisits.length,
        completedFieldVisits: todayVisits.filter((v) => v.status === 'COMPLETED').length,
        delayedFieldVisits: todayVisits.filter((v) => v.isDelayed).length,
      },
    });
  } catch (error: any) {
    console.error('Dashboard stats error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function getDashboardCharts(req: AuthRequest, res: Response) {
  try {
    // 1. Weekly Attendance trend (last 7 days) — single range query instead of 7 sequential DB round-trips
    const today = new Date();
    const todayEnd = new Date(today.getFullYear(), today.getMonth(), today.getDate(), 23, 59, 59, 999);
    const startDay = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 6);

    const weekAttendances = await prisma.attendance.findMany({
      where: {
        date: { gte: startDay, lte: todayEnd },
      },
      select: {
        date: true,
        status: true,
        isLateArrival: true,
      },
    });

    const byDateKey = new Map<string, { present: number; late: number; onLeave: number }>();
    for (const a of weekAttendances) {
      const key = new Date(a.date).toISOString().split('T')[0];
      const bucket = byDateKey.get(key) || { present: 0, late: 0, onLeave: 0 };
      if (a.status === 'PRESENT') bucket.present += 1;
      if (a.isLateArrival) bucket.late += 1;
      if (a.status === 'ON_LEAVE') bucket.onLeave += 1;
      byDateKey.set(key, bucket);
    }

    const daysData = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date(today);
      d.setDate(today.getDate() - i);
      const dateOnly = new Date(d.getFullYear(), d.getMonth(), d.getDate());
      const dateKey = dateOnly.toISOString().split('T')[0];
      const counts = byDateKey.get(dateKey) || { present: 0, late: 0, onLeave: 0 };

      const dayName = d.toLocaleDateString('en-US', { weekday: 'short' });
      daysData.push({
        date: dateKey,
        day: dayName,
        present: counts.present,
        late: counts.late,
        onLeave: counts.onLeave,
      });
    }

    // 2. Shop-wise Attendance distribution
    const shops = await prisma.shop.findMany({
      where: { status: 'ACTIVE' },
      include: {
        attendances: {
          where: {
            date: new Date(today.getFullYear(), today.getMonth(), today.getDate()),
          },
        },
      },
      take: 6,
    });

    const shopAttendance = shops.map((s) => ({
      name: s.name.split('·')[0].trim(),
      present: s.attendances.filter((a) => a.status === 'PRESENT').length,
      capacity: 10,
    }));

    // 3. Shift distribution
    const shifts = await prisma.shift.findMany({
      include: {
        employeeShifts: true,
      },
    });

    const shiftDistribution = shifts.map((s) => ({
      name: s.name,
      count: s.employeeShifts.length,
      timing: `${s.startTime} - ${s.endTime}`,
    }));

    // 4. Leave Statistics
    const leaveTypes = await prisma.leaveType.findMany({
      include: {
        requests: true,
      },
    });

    const leaveStats = leaveTypes.map((lt) => ({
      type: lt.name,
      approved: lt.requests.filter((r) => r.status === 'APPROVED').length,
      pending: lt.requests.filter((r) => r.status === 'PENDING').length,
      rejected: lt.requests.filter((r) => r.status === 'REJECTED').length,
    }));

    return res.json({
      success: true,
      charts: {
        weeklyTrend: daysData,
        shopAttendance,
        shiftDistribution,
        leaveStats,
      },
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function getDashboardActivities(req: AuthRequest, res: Response) {
  try {
    const [recentPunches, invalidAttempts, pendingLeaves, delayedVisits] = await Promise.all([
      prisma.attendance.findMany({
        take: 8,
        orderBy: { updatedAt: 'desc' },
        include: { employee: true, shop: true, shift: true },
      }),
      prisma.attendanceLocation.findMany({
        where: { status: 'REJECTED' },
        take: 6,
        orderBy: { timestamp: 'desc' },
        include: { shop: true },
      }),
      prisma.leaveRequest.findMany({
        where: { status: 'PENDING' },
        take: 5,
        orderBy: { appliedAt: 'desc' },
        include: { employee: true, leaveType: true },
      }),
      prisma.marketingVisit.findMany({
        where: { isDelayed: true },
        take: 5,
        orderBy: { updatedAt: 'desc' },
        include: { employee: true, shop: true, travelRecords: true },
      }),
    ]);

    return res.json({
      success: true,
      activities: {
        recentPunches,
        invalidAttempts,
        pendingLeaves,
        delayedVisits,
      },
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}
