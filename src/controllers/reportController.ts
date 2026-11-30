import { Response } from 'express';
import prisma from '../config/db';
import { AuthRequest } from '../middleware/auth';

export async function getEmployeeReports(req: AuthRequest, res: Response) {
  try {
    const { type, shopId, supervisorId, department } = req.query;

    const where: any = {};
    if (type) where.employeeType = String(type);
    if (shopId) where.currentShopId = String(shopId);
    if (supervisorId) where.supervisorId = String(supervisorId);
    if (department) where.department = String(department);

    const employees = await prisma.employee.findMany({
      where,
      include: {
        shopAssignments: { include: { shop: true } },
        employeeShifts: { include: { shift: true } },
        supervisor: true,
        attendances: { take: 10, orderBy: { date: 'desc' } },
        leaveBalances: { include: { leaveType: true } },
      },
    });

    return res.json({ success: true, count: employees.length, report: employees });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function getAttendanceReports(req: AuthRequest, res: Response) {
  try {
    const { startDate, endDate, shopId, shiftId, employeeId, filterType } = req.query;

    const where: any = {};
    if (startDate && endDate) {
      where.date = {
        gte: new Date(String(startDate)),
        lte: new Date(String(endDate)),
      };
    }
    if (shopId) where.shopId = String(shopId);
    if (shiftId) where.shiftId = String(shiftId);
    if (employeeId) where.employeeId = String(employeeId);

    if (filterType === 'LATE_ARRIVALS') where.isLateArrival = true;
    if (filterType === 'EARLY_DEPARTURES') where.isEarlyDeparture = true;
    if (filterType === 'MISSING_CHECKOUT') {
      where.checkInTime = { not: null };
      where.checkOutTime = null;
    }

    const attendances = await prisma.attendance.findMany({
      where,
      include: {
        employee: true,
        shop: true,
        shift: true,
      },
      orderBy: { date: 'desc' },
    });

    const rawInvalidGPSLogs = await prisma.attendanceLocation.findMany({
      where: { status: 'REJECTED' },
      include: { shop: true },
      orderBy: { timestamp: 'desc' },
      take: 50,
    });

    const empIds = [...new Set(rawInvalidGPSLogs.map((l) => l.employeeId).filter(Boolean))];
    const employees = await prisma.employee.findMany({
      where: { id: { in: empIds } },
      select: {
        id: true,
        fullName: true,
        employeeCode: true,
        department: true,
        designation: true,
        employeeType: true,
      },
    });
    const empMap = new Map(employees.map((e) => [e.id, e]));

    const invalidGPSLogs = rawInvalidGPSLogs.map((log) => ({
      ...log,
      employee: empMap.get(log.employeeId) || null,
    }));

    return res.json({
      success: true,
      count: attendances.length,
      report: attendances,
      invalidGPSCount: invalidGPSLogs.length,
      invalidGPSLogs,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function getShiftReports(req: AuthRequest, res: Response) {
  try {
    const [shifts, schedules, temporaryAssignments] = await Promise.all([
      prisma.shift.findMany({
        include: {
          employeeShifts: { include: { employee: true } },
        },
      }),
      prisma.weeklySchedule.findMany({
        include: { employee: true, shop: true, shift: true },
        take: 100,
        orderBy: { date: 'desc' },
      }),
      prisma.temporaryAssignment.findMany({
        include: {
          originalEmployee: true,
          assignedEmployee: true,
          shop: true,
          shift: true,
        },
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    return res.json({
      success: true,
      shifts,
      schedules,
      temporaryReplacements: temporaryAssignments,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function getLeaveReports(req: AuthRequest, res: Response) {
  try {
    const [leaveRequests, leaveBalances] = await Promise.all([
      prisma.leaveRequest.findMany({
        include: {
          employee: true,
          leaveType: true,
          supervisor: true,
          temporaryAssignment: { include: { assignedEmployee: true } },
        },
        orderBy: { appliedAt: 'desc' },
      }),
      prisma.leaveBalance.findMany({
        include: { employee: true, leaveType: true },
      }),
    ]);

    return res.json({
      success: true,
      leaveRequests,
      leaveBalances,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function getMarketingReports(req: AuthRequest, res: Response) {
  try {
    const visits = await prisma.marketingVisit.findMany({
      include: {
        employee: true,
        shop: true,
        remarks: true,
        travelRecords: true,
      },
      orderBy: { scheduledDate: 'desc' },
    });

    const total = visits.length;
    const completed = visits.filter((v) => v.status === 'COMPLETED').length;
    const delayed = visits.filter((v) => v.isDelayed).length;

    return res.json({
      success: true,
      summary: { total, completed, delayed },
      visits,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}
