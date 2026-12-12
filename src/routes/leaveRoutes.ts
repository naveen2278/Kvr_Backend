import { Router } from 'express';
import {
  getLeaveTypes,
  getLeaveRequests,
  applyLeave,
  approveLeave,
  rejectLeave,
  getLeaveBalances,
} from '../controllers/leaveController';
import { authenticateToken, requireRole } from '../middleware/auth';

const router = Router();

router.use(authenticateToken);
router.get('/types', getLeaveTypes);
router.get('/requests', getLeaveRequests);
router.post('/apply', applyLeave);
router.post('/requests/:id/approve', requireRole(['SUPER_ADMIN', 'HR', 'MANAGER', 'SUPERVISOR']), approveLeave);
router.post('/requests/:id/reject', requireRole(['SUPER_ADMIN', 'HR', 'MANAGER', 'SUPERVISOR']), rejectLeave);
router.get('/balances', getLeaveBalances);

export default router;
