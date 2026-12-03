import { Router } from 'express';
import { getSettings, updateSetting, updateSettingsBulk } from '../controllers/settingsController';
import { authenticateToken, requireRole } from '../middleware/auth';

const router = Router();

router.use(authenticateToken);
router.get('/', getSettings);
router.post('/', requireRole(['SUPER_ADMIN']), updateSetting);
router.put('/bulk', requireRole(['SUPER_ADMIN']), updateSettingsBulk);

export default router;
