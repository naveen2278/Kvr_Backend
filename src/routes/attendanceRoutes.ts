import { Router } from 'express';
import {
  getAttendance,
  checkIn,
  checkOut,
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
router.post('/check-in', checkIn);
router.post('/check-out', checkOut);
router.post('/validate-gps', validateGPS);

// Check-In Approval (Accidental Check-Out Re-Check-In) workflow
router.post('/checkin-approval/request', requestCheckInApproval);
router.get('/checkin-approval', getCheckInApprovalRequests);
router.put('/checkin-approval/:id/approve', requireRole(['SUPER_ADMIN', 'ADMIN']), approveCheckInApproval);
router.put('/checkin-approval/:id/reject', requireRole(['SUPER_ADMIN', 'ADMIN']), rejectCheckInApproval);

export default router;
