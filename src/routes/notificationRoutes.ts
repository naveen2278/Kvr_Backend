import { Router } from 'express';
import {
  getNotifications,
  markNotificationAsRead,
  markAllNotificationsAsRead,
  sendNotification,
} from '../controllers/notificationController';
import { authenticateToken, requireRole } from '../middleware/auth';

const router = Router();

router.use(authenticateToken);
router.get('/', getNotifications);
router.put('/:id/read', markNotificationAsRead);
router.put('/read-all', markAllNotificationsAsRead);
router.post('/send', requireRole(['SUPER_ADMIN', 'ADMIN', 'HR', 'MANAGER', 'SUPERVISOR']), sendNotification);

export default router;
