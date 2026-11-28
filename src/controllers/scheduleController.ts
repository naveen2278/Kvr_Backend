import { Response } from 'express';
import prisma from '../config/db';
import { AuthRequest, createAuditLog } from '../middleware/auth';

export async function getWeeklySchedule(req: AuthRequest, res: Response) {
  try {
    const { startDate, endDate, shopId, supervisorId } = req.query;

    const where: any = {};
    if (startDate && endDate) {
      where.date = {
        gte: new Date(String(startDate)),
        lte: new Date(String(endDate)),
      };
    }
    if (shopId) where.shopId = String(shopId);
    if (supervisorId) where.supervisorId = String(supervisorId);

    const schedules = await prisma.weeklySchedule.findMany({
      where,
      include: {
        employee: true,
        shop: true,
        shift: true,
        supervisor: true,
      },
      orderBy: [{ date: 'asc' }, { shiftId: 'asc' }],
    });

    return res.json({ success: true, count: schedules.length, schedules });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function createWeeklySchedule(req: AuthRequest, res: Response) {
  try {
    const { employeeId, shopId, shiftId, date, position, notes } = req.body;
    if (!employeeId || !shopId || !shiftId || !date) {
      return res.status(400).json({ success: false, message: 'Employee, shop, shift, and date are required' });
    }

    const scheduleDate = new Date(date);
    const dayOfWeek = scheduleDate.getDay();

    const schedule = await prisma.weeklySchedule.create({
      data: {
        employeeId: String(employeeId),
        shopId: String(shopId),
        shiftId: String(shiftId),
        supervisorId: req.user?.supervisorId || null,
        date: scheduleDate,
        dayOfWeek,
        position: position || 'General Staff',
        notes,
        status: 'SCHEDULED',
      },
      include: { employee: true, shop: true, shift: true },
    });

    return res.status(201).json({ success: true, message: 'Schedule entry created', schedule });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

/**
 * Bulk Shift Change:
 * Allows supervisor or admin to change shifts for multiple employees in one atomic operation
 */
export async function bulkShiftChange(req: AuthRequest, res: Response) {
  try {
    const { employeeIds, excludedEmployeeIds = [], newShiftId, effectiveDate, remarks } = req.body;

    if (!employeeIds || !Array.isArray(employeeIds) || !newShiftId) {
      return res.status(400).json({ success: false, message: 'Valid employeeIds array and newShiftId are required' });
    }

    const targetEmployeeIds = employeeIds
      .map(String)
      .filter((id) => !excludedEmployeeIds.map(String).includes(id));

    if (targetEmployeeIds.length === 0) {
      return res.status(400).json({ success: false, message: 'No eligible employees after exclusions' });
    }

    const shift = await prisma.shift.findUnique({ where: { id: String(newShiftId) } });
    if (!shift) {
      return res.status(404).json({ success: false, message: 'Target shift not found' });
    }

    // Process all updates in transaction
    const results = await prisma.$transaction(async (tx) => {
      const updatedList = [];
      for (const empId of targetEmployeeIds) {
        // Upsert employeeShift
        await tx.employeeShift.upsert({
          where: { employeeId_shiftId: { employeeId: empId, shiftId: String(newShiftId) } },
          create: { employeeId: empId, shiftId: String(newShiftId), status: 'ACTIVE' },
          update: { status: 'ACTIVE' },
        });

        // If date provided, also update/create weekly schedules
        if (effectiveDate) {
          const sDate = new Date(effectiveDate);
          await tx.weeklySchedule.updateMany({
            where: { employeeId: empId, date: sDate },
            data: { shiftId: String(newShiftId), notes: remarks || 'Bulk shift reassignment' },
          });
        }

        // Create notification for employee
        const emp = await tx.employee.findUnique({ where: { id: empId }, select: { userId: true, fullName: true } });
        if (emp?.userId) {
          await tx.notification.create({
            data: {
              userId: emp.userId,
              title: 'Shift Assignment Updated',
              message: `Your shift has been updated to ${shift.name} (${shift.startTime} - ${shift.endTime}).`,
              type: 'SHIFT_CHANGED',
            },
          });
        }

        updatedList.push(empId);
      }
      return updatedList;
    });

    await createAuditLog(
      req.user?.id,
      'BULK_SHIFT_CHANGE',
      'Shift',
      String(newShiftId),
      `Updated ${results.length} employees to ${shift.name}. Excluded: [${excludedEmployeeIds.join(', ')}]`,
      req
    );

    return res.json({
      success: true,
      message: `Bulk shift update applied successfully to ${results.length} employees`,
      affectedCount: results.length,
      affectedEmployeeIds: results,
    });
  } catch (error: any) {
    console.error('Bulk shift error:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
}
