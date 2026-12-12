import { Router } from 'express';
import {
  getEmployeeReports,
  getAttendanceReports,
  getShiftReports,
  getLeaveReports,
  getMarketingReports,
} from '../controllers/reportController';
import { authenticateToken, requireRole } from '../middleware/auth';

const router = Router();

router.use(authenticateToken);
router.use(requireRole(['SUPER_ADMIN', 'HR', 'MANAGER', 'SUPERVISOR']));

router.get('/employee', getEmployeeReports);
router.get('/attendance', getAttendanceReports);
router.get('/shifts', getShiftReports);
router.get('/leave', getLeaveReports);
router.get('/marketing', getMarketingReports);

export default router;
