import { Router } from 'express';
import {
  getNotifications,
  getMessageRecipients,
  markNotificationAsRead,
  markAllNotificationsAsRead,
  sendNotification,
} from '../controllers/notificationController';
import { authenticateToken, requireRole } from '../middleware/auth';

const router = Router();

router.use(authenticateToken);
router.get('/', getNotifications);
router.get('/recipients', getMessageRecipients);
router.put('/:id/read', markNotificationAsRead);
router.put('/read-all', markAllNotificationsAsRead);
router.post(
  '/send',
  requireRole(['SUPER_ADMIN', 'ADMIN', 'HR', 'MANAGER', 'SUPERVISOR', 'EMPLOYEE', 'MARKETING_EXECUTIVE']),
  sendNotification
);

export default router;
