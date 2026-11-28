import { Router } from 'express';
import {
  getAttendance,
  checkIn,
  checkOut,
  validateGPS,
} from '../controllers/attendanceController';
import { authenticateToken } from '../middleware/auth';

const router = Router();

router.use(authenticateToken);
router.get('/', getAttendance);
router.post('/check-in', checkIn);
router.post('/check-out', checkOut);
router.post('/validate-gps', validateGPS);

export default router;
