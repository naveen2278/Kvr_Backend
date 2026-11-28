import { Response } from 'express';
import prisma from '../config/db';
import { AuthRequest, createAuditLog } from '../middleware/auth';

export async function getSettings(req: AuthRequest, res: Response) {
  try {
    const settings = await prisma.systemSetting.findMany();
    return res.json({ success: true, settings });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function updateSetting(req: AuthRequest, res: Response) {
  try {
    const { key, value } = req.body;
    if (!key) {
      return res.status(400).json({ success: false, message: 'Key is required' });
    }

    const setting = await prisma.systemSetting.upsert({
      where: { key },
      update: { value: String(value) },
      create: { key, value: String(value), category: 'GENERAL' },
    });

    await createAuditLog(req.user?.id, 'UPDATE_SETTING', 'Settings', key, `Updated ${key} to ${value}`, req);

    return res.json({ success: true, message: 'Setting updated successfully', setting });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}
