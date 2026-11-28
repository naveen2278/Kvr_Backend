import { Router } from 'express';
import {
  getShifts,
  createShift,
  updateShift,
  deleteShift,
} from '../controllers/shiftController';
import { authenticateToken, requireRole } from '../middleware/auth';

const router = Router();

router.use(authenticateToken);
router.get('/', getShifts);
router.post('/', requireRole(['SUPER_ADMIN', 'HR']), createShift);
router.put('/:id', requireRole(['SUPER_ADMIN', 'HR', 'SUPERVISOR']), updateShift);
router.delete('/:id', requireRole(['SUPER_ADMIN']), deleteShift);

export default router;
