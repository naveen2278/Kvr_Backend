import { Router } from 'express';
import { getSettings, updateSetting } from '../controllers/settingsController';
import { authenticateToken, requireRole } from '../middleware/auth';

const router = Router();

router.use(authenticateToken);
router.get('/', getSettings);
router.post('/', requireRole(['SUPER_ADMIN']), updateSetting);

export default router;
