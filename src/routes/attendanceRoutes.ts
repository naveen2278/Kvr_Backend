import { Router } from 'express';
import {
  getAttendance,
  getLateLogs,
  getPauseLogs,
  checkIn,
  checkOut,
  togglePause,
  supervisorPauseWithReport,
  supervisorUnpauseAtShop,
  validateGPS,
  requestCheckInApproval,
  getCheckInApprovalRequests,
  approveCheckInApproval,
  rejectCheckInApproval,
} from '../controllers/attendanceController';
import { authenticateToken, requireRole } from '../middleware/auth';

const router = Router();

router.use(authenticateToken);
router.get('/', getAttendance);
router.get('/late-logs', getLateLogs);
router.get('/pause-logs', getPauseLogs);
router.post('/check-in', checkIn);
router.post('/check-out', checkOut);
router.post('/pause/toggle', togglePause);
router.post('/pause/report', supervisorPauseWithReport);
router.post('/pause/unpause-shop', supervisorUnpauseAtShop);
router.post('/validate-gps', validateGPS);

// Check-In Approval (Accidental Check-Out Re-Check-In) workflow
router.post('/checkin-approval/request', requestCheckInApproval);
router.get('/checkin-approval', getCheckInApprovalRequests);
router.put('/checkin-approval/:id/approve', requireRole(['SUPER_ADMIN', 'ADMIN', 'HR', 'MANAGER', 'SUPERVISOR']), approveCheckInApproval);
router.put('/checkin-approval/:id/reject', requireRole(['SUPER_ADMIN', 'ADMIN', 'HR', 'MANAGER', 'SUPERVISOR']), rejectCheckInApproval);

export default router;
