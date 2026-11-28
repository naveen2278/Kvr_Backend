import { Response } from 'express';
import prisma from '../config/db';
import { AuthRequest, createAuditLog } from '../middleware/auth';

export async function getShifts(req: AuthRequest, res: Response) {
  try {
    const shifts = await prisma.shift.findMany({
      where: { status: 'ACTIVE' },
      include: {
        employeeShifts: {
          include: { employee: true },
        },
      },
      orderBy: { startTime: 'asc' },
    });
    return res.json({ success: true, count: shifts.length, shifts });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function createShift(req: AuthRequest, res: Response) {
  try {
    const { name, startTime, endTime, isOvernight, gracePeriodMinutes, description } = req.body;
    if (!name || !startTime || !endTime) {
      return res.status(400).json({ success: false, message: 'Name, start time, and end time are required' });
    }

    const shiftCode = `SFT_${name.toUpperCase().replace(/\s+/g, '_')}_${Date.now().toString().slice(-4)}`;

    const shift = await prisma.shift.create({
      data: {
        shiftCode,
        name,
        startTime,
        endTime,
        isOvernight: Boolean(isOvernight),
        gracePeriodMinutes: gracePeriodMinutes ? Number(gracePeriodMinutes) : 15,
        description,
        status: 'ACTIVE',
      },
    });

    await createAuditLog(req.user?.id, 'CREATE_SHIFT', 'Shift', String(shift.id), `Created shift ${name} (${startTime} - ${endTime})`, req);

    return res.status(201).json({ success: true, message: 'Shift created successfully', shift });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function updateShift(req: AuthRequest, res: Response) {
  try {
    const id = String(req.params.id);
    const { name, startTime, endTime, isOvernight, gracePeriodMinutes, description, status } = req.body;

    const shift = await prisma.shift.update({
      where: { id },
      data: {
        name,
        startTime,
        endTime,
        isOvernight: isOvernight !== undefined ? Boolean(isOvernight) : undefined,
        gracePeriodMinutes: gracePeriodMinutes !== undefined ? Number(gracePeriodMinutes) : undefined,
        description,
        status,
      },
    });

    await createAuditLog(req.user?.id, 'UPDATE_SHIFT', 'Shift', String(id), `Updated shift ${name}`, req);

    return res.json({ success: true, message: 'Shift updated successfully', shift });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function deleteShift(req: AuthRequest, res: Response) {
  try {
    const id = String(req.params.id);
    await prisma.employeeShift.deleteMany({ where: { shiftId: id } });
    await prisma.shift.delete({ where: { id } }).catch(async () => {
      await prisma.shift.update({
        where: { id },
        data: { status: 'INACTIVE' },
      });
    });

    await createAuditLog(req.user?.id, 'DELETE_SHIFT', 'Shift', String(id), `Deleted shift ${id}`, req);

    return res.json({ success: true, message: 'Shift deleted successfully' });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}
