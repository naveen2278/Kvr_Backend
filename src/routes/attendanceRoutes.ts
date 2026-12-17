import { Router } from 'express';
import {
  getAttendance,
  getLateLogs,
  checkIn,
  checkOut,
  startPause,
  endPause,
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
router.post('/check-in', checkIn);
router.post('/check-out', checkOut);
router.post('/pause/start', startPause);
router.post('/pause/end', endPause);
router.post('/validate-gps', validateGPS);

// Check-In Approval (Accidental Check-Out Re-Check-In) workflow
router.post('/checkin-approval/request', requestCheckInApproval);
router.get('/checkin-approval', getCheckInApprovalRequests);
router.put('/checkin-approval/:id/approve', requireRole(['SUPER_ADMIN', 'ADMIN', 'HR', 'MANAGER', 'SUPERVISOR']), approveCheckInApproval);
router.put('/checkin-approval/:id/reject', requireRole(['SUPER_ADMIN', 'ADMIN', 'HR', 'MANAGER', 'SUPERVISOR']), rejectCheckInApproval);

export default router;
