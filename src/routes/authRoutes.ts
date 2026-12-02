import { Router } from 'express';
import { login, getMe, forgotPassword, changePassword, updateProfilePhoto } from '../controllers/authController';
import { authenticateToken } from '../middleware/auth';
import { loginRateLimit } from '../middleware/loginRateLimit';

const router = Router();

router.post('/login', loginRateLimit, login);
router.get('/me', authenticateToken, getMe);
router.put('/profile-photo', authenticateToken, updateProfilePhoto);
router.post('/forgot-password', forgotPassword);
// NOTE: the former unauthenticated /reset-password endpoint was removed (it allowed account takeover).
// Admin resets: POST /api/role-management/users/:id/reset-password (Super Admin only).
router.post('/change-password', authenticateToken, changePassword);

export default router;
