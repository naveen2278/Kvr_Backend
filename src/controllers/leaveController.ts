import { Response } from 'express';
import prisma from '../config/db';
import { AuthRequest, createAuditLog } from '../middleware/auth';

export async function getLeaveTypes(req: AuthRequest, res: Response) {
  try {
    const leaveTypes = await prisma.leaveType.findMany();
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
    const diffTime = Math.abs(end.getTime() - start.getTime());
    const totalDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24)) + 1;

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

    // Deduct leave balance
    await prisma.leaveBalance.updateMany({
      where: {
        employeeId: request.employeeId,
        leaveTypeId: request.leaveTypeId,
        year: request.startDate.getFullYear(),
      },
      data: {
        usedDays: { increment: request.totalDays },
        remainingDays: { decrement: request.totalDays },
      },
    });

    // Notify employee of approval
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
    let { employeeId } = req.query;
    if (!employeeId && req.user?.employeeId) {
      employeeId = String(req.user.employeeId);
    }

    const where: any = {};
    if (employeeId) where.employeeId = String(employeeId);

    const balances = await prisma.leaveBalance.findMany({
      where,
      include: { leaveType: true, employee: true },
    });

    return res.json({ success: true, balances });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}
