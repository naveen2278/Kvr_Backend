import { Router } from 'express';
import { getDashboardStats, getDashboardCharts, getDashboardActivities } from '../controllers/dashboardController';
import { authenticateToken } from '../middleware/auth';

const router = Router();

router.use(authenticateToken);
router.get('/stats', getDashboardStats);
router.get('/charts', getDashboardCharts);
router.get('/activities', getDashboardActivities);

export default router;
