import { Response } from 'express';
import prisma from '../config/db';
import { AuthRequest, createAuditLog } from '../middleware/auth';
import { validateGeofence } from '../utils/geo';

export async function getMarketingVisits(req: AuthRequest, res: Response) {
  try {
    let { employeeId, date, status } = req.query;

    if (!employeeId && req.user?.role === 'MARKETING_EXECUTIVE' && req.user.employeeId) {
      employeeId = String(req.user.employeeId);
    }

    const where: any = {};
    if (employeeId) where.employeeId = String(employeeId);
    if (date) where.scheduledDate = new Date(String(date));
    if (status) where.status = String(status);

    const visits = await prisma.marketingVisit.findMany({
      where,
      include: {
        employee: true,
        shop: true,
        remarks: true,
        travelRecords: true,
      },
      orderBy: [{ scheduledDate: 'asc' }, { visitOrder: 'asc' }],
    });

    return res.json({ success: true, count: visits.length, visits });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function createMarketingVisit(req: AuthRequest, res: Response) {
  try {
    const { employeeId, shopId, scheduledDate, scheduledStartTime, scheduledEndTime, visitOrder } = req.body;

    if (!employeeId || !shopId || !scheduledDate || !scheduledStartTime || !scheduledEndTime) {
      return res.status(400).json({ success: false, message: 'All visit fields are required' });
    }

    const visit = await prisma.marketingVisit.create({
      data: {
        employeeId: String(employeeId),
        shopId: String(shopId),
        scheduledDate: new Date(scheduledDate),
        scheduledStartTime,
        scheduledEndTime,
        visitOrder: visitOrder ? Number(visitOrder) : 1,
        status: 'SCHEDULED',
      },
      include: { employee: true, shop: true },
    });

    return res.status(201).json({ success: true, message: 'Field visit scheduled', visit });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

/**
 * Field Visit GPS Check-In
 */
export async function checkInMarketingVisit(req: AuthRequest, res: Response) {
  try {
    const id = String(req.params.id);
    const { latitude, longitude, accuracy } = req.body;

    if (latitude === undefined || longitude === undefined) {
      return res.status(400).json({ success: false, message: 'GPS coordinates required' });
    }

    const visit = await prisma.marketingVisit.findUnique({
      where: { id },
      include: { shop: true, employee: true },
    });

    if (!visit) {
      return res.status(404).json({ success: false, message: 'Visit not found' });
    }

    const { isWithin, distance } = validateGeofence(
      parseFloat(latitude),
      parseFloat(longitude),
      visit.shop.latitude,
      visit.shop.longitude,
      visit.shop.geofenceRadius
    );

    if (!isWithin) {
      return res.status(400).json({
        success: false,
        isWithinGeofence: false,
        distanceMeters: distance,
        message: `INVALID LOCATION: You are ${Math.round(distance)}m away from ${visit.shop.name}. Allowed radius: ${visit.shop.geofenceRadius}m.`,
      });
    }

    const now = new Date();
    // Check if delayed against scheduledStartTime
    const [schedHour, schedMin] = visit.scheduledStartTime.split(':').map(Number);
    const scheduledDateTime = new Date(visit.scheduledDate);
    scheduledDateTime.setHours(schedHour, schedMin + 15, 0); // 15 min buffer
    const isDelayed = now > scheduledDateTime;
    const delayMinutes = isDelayed ? Math.round((now.getTime() - scheduledDateTime.getTime()) / (1000 * 60)) : 0;

    const updated = await prisma.marketingVisit.update({
      where: { id },
      data: {
        checkInTime: now,
        checkInLat: parseFloat(latitude),
        checkInLng: parseFloat(longitude),
        status: 'IN_PROGRESS',
        isDelayed,
        delayMinutes,
      },
      include: { shop: true },
    });

    if (isDelayed && visit.employee.supervisorId) {
      const sup = await prisma.supervisor.findUnique({ where: { id: visit.employee.supervisorId } });
      if (sup?.userId) {
        await prisma.notification.create({
          data: {
            userId: sup.userId,
            title: 'Field Visit Delayed',
            message: `${visit.employee.fullName} arrived at ${visit.shop.name} with ${delayMinutes} mins delay.`,
            type: 'VISIT_DELAY',
          },
        });
      }
    }

    return res.json({
      success: true,
      message: 'VISIT CHECK-IN ACCEPTED',
      visit: updated,
      distanceMeters: distance,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

/**
 * Field Visit GPS Check-Out with Mandatory Remarks
 */
export async function checkOutMarketingVisit(req: AuthRequest, res: Response) {
  try {
    const id = String(req.params.id);
    const { latitude, longitude, remarks, stockIssues, competitorNotes } = req.body;

    if (!remarks || remarks.trim() === '') {
      return res.status(400).json({
        success: false,
        message: 'Visit remarks are mandatory to complete the visit.',
      });
    }

    const visit = await prisma.marketingVisit.findUnique({
      where: { id },
      include: { shop: true },
    });

    if (!visit) {
      return res.status(404).json({ success: false, message: 'Visit not found' });
    }

    const now = new Date();

    const updated = await prisma.marketingVisit.update({
      where: { id },
      data: {
        checkOutTime: now,
        checkOutLat: latitude ? parseFloat(latitude) : null,
        checkOutLng: longitude ? parseFloat(longitude) : null,
        status: 'COMPLETED',
      },
    });

    // Save mandatory remarks
    const visitRemark = await prisma.visitRemark.create({
      data: {
        visitId: id,
        remarks,
        stockIssues: stockIssues || null,
        competitorNotes: competitorNotes || null,
      },
    });

    return res.json({
      success: true,
      message: 'VISIT COMPLETED SUCCESSFULLY',
      visit: updated,
      remarks: visitRemark,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}
