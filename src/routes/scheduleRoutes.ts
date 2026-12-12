import { Router } from 'express';
import {
  getWeeklySchedule,
  createWeeklySchedule,
  bulkShiftChange,
} from '../controllers/scheduleController';
import { authenticateToken, requireRole } from '../middleware/auth';

const router = Router();

router.use(authenticateToken);
router.get('/weekly', getWeeklySchedule);
router.post('/weekly', requireRole(['SUPER_ADMIN', 'HR', 'MANAGER', 'SUPERVISOR']), createWeeklySchedule);
router.post('/bulk-shift', requireRole(['SUPER_ADMIN', 'HR', 'MANAGER', 'SUPERVISOR']), bulkShiftChange);

export default router;
