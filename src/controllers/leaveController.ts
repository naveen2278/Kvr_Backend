import { Response } from 'express';
import prisma from '../config/db';
import { AuthRequest, createAuditLog } from '../middleware/auth';

const TOTAL_ANNUAL_LEAVE_DAYS = 40;

/**
 * Ensures all default LeaveTypes exist (totaling 40 days/year: CL 12 + SL 12 + AL 16)
 * and syncs LeaveBalance rows for the given employee & year from actual LeaveRequest records.
 */
async function syncEmployeeLeaveBalances(employeeId: string, year: number) {
  let leaveTypes = await prisma.leaveType.findMany({ orderBy: { code: 'asc' } });

  if (leaveTypes.length === 0) {
    await prisma.leaveType.createMany({
      data: [
        { code: 'CL', name: 'Casual Leave', daysPerYear: 12, paid: true, description: 'General personal matters' },
        { code: 'SL', name: 'Sick Leave', daysPerYear: 12, paid: true, description: 'Medical recovery' },
        { code: 'AL', name: 'Annual Leave', daysPerYear: 16, paid: true, description: 'Paid planned vacation' },
      ],
    });
    leaveTypes = await prisma.leaveType.findMany({ orderBy: { code: 'asc' } });
  } else {
    // If legacy seed had 12+12+15 = 39, bump AL to 16 so total allocation = 40
    const sumDays = leaveTypes.reduce((acc, lt) => acc + (lt.daysPerYear || 0), 0);
    if (sumDays === 39) {
      const al = leaveTypes.find((lt) => lt.code === 'AL');
      if (al && al.daysPerYear === 15) {
        await prisma.leaveType.update({ where: { id: al.id }, data: { daysPerYear: 16 } });
        al.daysPerYear = 16;
      }
    }
  }

  const yearStart = new Date(Date.UTC(year, 0, 1));
  const yearEnd = new Date(Date.UTC(year + 1, 0, 1));

  const [existingBalances, requests] = await Promise.all([
    prisma.leaveBalance.findMany({
      where: { employeeId, year },
    }),
    prisma.leaveRequest.findMany({
      where: {
        employeeId,
        startDate: { gte: yearStart, lt: yearEnd },
        status: { in: ['APPROVED', 'PENDING'] },
      },
      select: { leaveTypeId: true, totalDays: true, status: true },
    }),
  ]);

  const usedByType = new Map<string, number>();
  const pendingByType = new Map<string, number>();
  for (const r of requests) {
    if (r.status === 'APPROVED') {
      usedByType.set(r.leaveTypeId, (usedByType.get(r.leaveTypeId) || 0) + (r.totalDays || 0));
    } else if (r.status === 'PENDING') {
      pendingByType.set(r.leaveTypeId, (pendingByType.get(r.leaveTypeId) || 0) + (r.totalDays || 0));
    }
  }

  const existingByType = new Map(existingBalances.map((b) => [b.leaveTypeId, b]));
  const totalDefined = leaveTypes.reduce((acc, lt) => acc + (lt.daysPerYear || 0), 0);

  for (const lt of leaveTypes) {
    // Scale proportionally only if custom types don't already sum to 40
    const allowed =
      totalDefined === TOTAL_ANNUAL_LEAVE_DAYS || totalDefined === 0
        ? lt.daysPerYear
        : Math.max(1, Math.round((lt.daysPerYear / totalDefined) * TOTAL_ANNUAL_LEAVE_DAYS));
    const used = usedByType.get(lt.id) || 0;
    const pending = pendingByType.get(lt.id) || 0;
    const remaining = Math.max(0, allowed - used - pending);

    const existing = existingByType.get(lt.id);
    if (!existing) {
      await prisma.leaveBalance.create({
        data: {
          employeeId,
          leaveTypeId: lt.id,
          year,
          totalAllowed: allowed,
          usedDays: used,
          pendingDays: pending,
          remainingDays: remaining,
        },
      });
    } else if (
      existing.totalAllowed !== allowed ||
      existing.usedDays !== used ||
      existing.pendingDays !== pending ||
      existing.remainingDays !== remaining
    ) {
      await prisma.leaveBalance.update({
        where: { id: existing.id },
        data: {
          totalAllowed: allowed,
          usedDays: used,
          pendingDays: pending,
          remainingDays: remaining,
        },
      });
    }
  }
}

export async function getLeaveTypes(req: AuthRequest, res: Response) {
  try {
    let leaveTypes = await prisma.leaveType.findMany({ orderBy: { code: 'asc' } });
    if (leaveTypes.length === 0) {
      await prisma.leaveType.createMany({
        data: [
          { code: 'CL', name: 'Casual Leave', daysPerYear: 12, paid: true, description: 'General personal matters' },
          { code: 'SL', name: 'Sick Leave', daysPerYear: 12, paid: true, description: 'Medical recovery' },
          { code: 'AL', name: 'Annual Leave', daysPerYear: 16, paid: true, description: 'Paid planned vacation' },
        ],
      });
      leaveTypes = await prisma.leaveType.findMany({ orderBy: { code: 'asc' } });
    }
    return res.json({ success: true, leaveTypes });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function getLeaveRequests(req: AuthRequest, res: Response) {
  try {
    const { status, employeeId, supervisorId } = req.query;

    const where: any = {};
    if (status) where.status = String(status);
    if (employeeId) where.employeeId = String(employeeId);
    if (supervisorId) where.employee = { supervisorId: String(supervisorId) };

    const requests = await prisma.leaveRequest.findMany({
      where,
      include: {
        employee: {
          include: {
            user: { select: { avatarUrl: true } },
            shopAssignments: { include: { shop: true } },
            employeeShifts: { include: { shift: true } },
          },
        },
        leaveType: true,
        supervisor: true,
        temporaryAssignment: {
          include: { assignedEmployee: true },
        },
      },
      orderBy: { appliedAt: 'desc' },
    });

    return res.json({ success: true, count: requests.length, leaveRequests: requests });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function applyLeave(req: AuthRequest, res: Response) {
  try {
    let { employeeId, leaveTypeId, startDate, endDate, reason } = req.body;

    if (!employeeId && req.user?.employeeId) {
      employeeId = req.user.employeeId;
    }

    if (!employeeId || !leaveTypeId || !startDate || !endDate || !reason) {
      return res.status(400).json({ success: false, message: 'All leave fields are required' });
    }

    const start = new Date(startDate);
    const end = new Date(endDate);
    if (end.getTime() < start.getTime()) {
      return res.status(400).json({ success: false, message: 'End date cannot be before start date' });
    }
    const diffTime = Math.abs(end.getTime() - start.getTime());
    const totalDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24)) + 1;

    const year = start.getFullYear();
    await syncEmployeeLeaveBalances(String(employeeId), year);

    const typeBalance = await prisma.leaveBalance.findUnique({
      where: {
        employeeId_leaveTypeId_year: {
          employeeId: String(employeeId),
          leaveTypeId: String(leaveTypeId),
          year,
        },
      },
    });
    if (typeBalance && totalDays > typeBalance.remainingDays) {
      return res.status(400).json({
        success: false,
        message: `Insufficient leave balance. Available: ${typeBalance.remainingDays} day(s), Requested: ${totalDays} day(s).`,
      });
    }

    const leaveRequest = await prisma.leaveRequest.create({
      data: {
        employeeId: String(employeeId),
        leaveTypeId: String(leaveTypeId),
        startDate: start,
        endDate: end,
        totalDays,
        reason,
        status: 'PENDING',
      },
      include: { employee: true, leaveType: true },
    });

    await syncEmployeeLeaveBalances(String(employeeId), year);

    // Notify supervisor
    if (leaveRequest.employee.supervisorId) {
      const sup = await prisma.supervisor.findUnique({
        where: { id: leaveRequest.employee.supervisorId },
      });
      if (sup?.userId) {
        await prisma.notification.create({
          data: {
            userId: sup.userId,
            title: 'New Leave Request',
            message: `${leaveRequest.employee.fullName} applied for ${totalDays} day(s) ${leaveRequest.leaveType.name}.`,
            type: 'LEAVE_APPLIED',
          },
        });
      }
    }

    return res.status(201).json({ success: true, message: 'Leave application submitted successfully', leaveRequest });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

/**
 * Approve Leave with optional Temporary Employee Replacement
 */
export async function approveLeave(req: AuthRequest, res: Response) {
  try {
    const id = String(req.params.id);
    const { remarks, tempEmployeeId, shopId, shiftId } = req.body;

    const request = await prisma.leaveRequest.findUnique({
      where: { id },
      include: { employee: true, leaveType: true },
    });

    if (!request) {
      return res.status(404).json({ success: false, message: 'Leave request not found' });
    }

    const updated = await prisma.leaveRequest.update({
      where: { id },
      data: {
        status: 'APPROVED',
        reviewRemarks: remarks || 'Approved by Supervisor/Admin',
        reviewedAt: new Date(),
        approvedById: req.user?.supervisorId || null,
      },
    });

    // If temporary replacement employee is assigned
    if (tempEmployeeId) {
      const targetShopId = shopId || request.employee.currentShopId;
      const empShift = await prisma.employeeShift.findFirst({
        where: { employeeId: request.employeeId },
      });
      const targetShiftId = shiftId || empShift?.shiftId;

      if (targetShopId && targetShiftId) {
        await prisma.temporaryAssignment.create({
          data: {
            leaveRequestId: id,
            originalEmployeeId: request.employeeId,
            assignedEmployeeId: String(tempEmployeeId),
            shopId: String(targetShopId),
            shiftId: String(targetShiftId),
            startDate: request.startDate,
            endDate: request.endDate,
            status: 'ACTIVE',
            reason: `Temporary cover during approved leave for ${request.employee.fullName}`,
          },
        });

        // Notify temporary employee
        const tempEmp = await prisma.employee.findUnique({ where: { id: String(tempEmployeeId) } });
        if (tempEmp?.userId) {
          await prisma.notification.create({
            data: {
              userId: tempEmp.userId,
              title: 'Shift Replacement Assigned',
              message: `You are assigned to cover for ${request.employee.fullName} from ${request.startDate.toISOString().split('T')[0]} to ${request.endDate.toISOString().split('T')[0]}.`,
              type: 'SHIFT_CHANGED',
            },
          });
        }
      }
    }

    // Recalculate and persist leave balance (moves pending -> used)
    await syncEmployeeLeaveBalances(request.employeeId, request.startDate.getFullYear());

    // Notify employee of approval
    // Recalculate and persist leave balance (frees pending days back to remaining)
    await syncEmployeeLeaveBalances(request.employeeId, request.startDate.getFullYear());

    if (request.employee.userId) {
      await prisma.notification.create({
        data: {
          userId: request.employee.userId,
          title: 'Leave Request Approved',
          message: `Your leave request for ${request.startDate.toISOString().split('T')[0]} has been approved.`,
          type: 'LEAVE_APPROVED',
        },
      });
    }

    await createAuditLog(
      req.user?.id,
      'APPROVE_LEAVE',
      'Leave',
      String(id),
      `Approved leave for ${request.employee.fullName}${tempEmployeeId ? ' with temp replacement' : ''}`,
      req
    );

    return res.json({ success: true, message: 'Leave approved successfully', leaveRequest: updated });
  } catch (error: any) {
    console.error('Approve leave error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function rejectLeave(req: AuthRequest, res: Response) {
  try {
    const id = String(req.params.id);
    const { remarks } = req.body;

    const request = await prisma.leaveRequest.findUnique({
      where: { id },
      include: { employee: true },
    });

    if (!request) {
      return res.status(404).json({ success: false, message: 'Leave request not found' });
    }

    const updated = await prisma.leaveRequest.update({
      where: { id },
      data: {
        status: 'REJECTED',
        reviewRemarks: remarks || 'Rejected by supervisor/management',
        reviewedAt: new Date(),
        approvedById: req.user?.supervisorId || null,
      },
    });

    // Recalculate and persist leave balance (frees pending days back to remaining)
    await syncEmployeeLeaveBalances(request.employeeId, request.startDate.getFullYear());

    if (request.employee.userId) {
      await prisma.notification.create({
        data: {
          userId: request.employee.userId,
          title: 'Leave Request Rejected',
          message: `Your leave request was rejected. Remarks: ${remarks || 'None'}`,
          type: 'LEAVE_REJECTED',
        },
      });
    }

    return res.json({ success: true, message: 'Leave rejected', leaveRequest: updated });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function getLeaveBalances(req: AuthRequest, res: Response) {
  try {
    let { employeeId, year } = req.query;
    if (!employeeId && req.user?.employeeId) {
      employeeId = String(req.user.employeeId);
    }

    const targetYear = year ? parseInt(String(year), 10) : new Date().getFullYear();

    if (employeeId) {
      await syncEmployeeLeaveBalances(String(employeeId), targetYear);
    }

    const where: any = {};
    if (employeeId) where.employeeId = String(employeeId);
    where.year = targetYear;

    const balances = await prisma.leaveBalance.findMany({
      where,
      include: { leaveType: true, employee: true },
      orderBy: { leaveType: { code: 'asc' } },
    });

    const totalAllowed = balances.reduce((s, b) => s + (b.totalAllowed || 0), 0);
    const totalUsed = balances.reduce((s, b) => s + (b.usedDays || 0), 0);
    const totalPending = balances.reduce((s, b) => s + (b.pendingDays || 0), 0);
    const totalRemaining = balances.reduce((s, b) => s + (b.remainingDays || 0), 0);

    return res.json({
      success: true,
      totalAllowed,
      totalUsed,
      totalPending,
      totalRemaining,
      balances,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}
