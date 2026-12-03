import { Response } from 'express';
import prisma from '../config/db';
import { AuthRequest, createAuditLog } from '../middleware/auth';

const SETTING_CATEGORIES: Record<string, string> = {
  GEOFENCE_DEFAULT_RADIUS: 'GEOFENCE',
  MAX_GPS_ACCURACY_THRESHOLD: 'GEOFENCE',
  ALLOW_MOCK_LOCATION: 'SECURITY',
  TRAVEL_BUFFER_MINUTES: 'FIELD_VISIT',
};

export async function getSettings(req: AuthRequest, res: Response) {
  try {
    const settings = await prisma.systemSetting.findMany({
      orderBy: { key: 'asc' },
    });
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

    const cleanKey = String(key).trim();
    const cleanValue = String(value ?? '').trim();
    const category = SETTING_CATEGORIES[cleanKey] || 'GENERAL';

    const setting = await prisma.systemSetting.upsert({
      where: { key: cleanKey },
      update: { value: cleanValue, category },
      create: { key: cleanKey, value: cleanValue, category },
    });

    await createAuditLog(
      req.user?.id,
      'UPDATE_SETTING',
      'Settings',
      cleanKey,
      `Updated ${cleanKey} to ${cleanValue}`,
      req
    );

    return res.json({ success: true, message: 'Setting updated successfully', setting });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function updateSettingsBulk(req: AuthRequest, res: Response) {
  try {
    const { settings } = req.body;
    if (!settings || typeof settings !== 'object') {
      return res.status(400).json({ success: false, message: 'Expected { settings: { [key]: value } }' });
    }

    const entries = Object.entries(settings).filter(([k]) => Boolean(k && k.trim()));
    if (entries.length === 0) {
      return res.status(400).json({ success: false, message: 'No settings provided to update' });
    }

    const updatedKeys: string[] = [];
    for (const [rawKey, rawVal] of entries) {
      const key = String(rawKey).trim();
      const value = String(rawVal ?? '').trim();
      const category = SETTING_CATEGORIES[key] || 'GENERAL';
      await prisma.systemSetting.upsert({
        where: { key },
        update: { value, category },
        create: { key, value, category },
      });
      updatedKeys.push(`${key}=${value}`);
    }

    await createAuditLog(
      req.user?.id,
      'UPDATE_SETTINGS_BULK',
      'Settings',
      undefined,
      `Updated settings: ${updatedKeys.join(', ')}`,
      req
    );

    const allSettings = await prisma.systemSetting.findMany({ orderBy: { key: 'asc' } });
    return res.json({
      success: true,
      message: 'Settings saved successfully',
      settings: allSettings,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}
