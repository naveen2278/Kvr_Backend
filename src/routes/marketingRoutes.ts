import { Router } from 'express';
import {
  getMarketingVisits,
  createMarketingVisit,
  checkInMarketingVisit,
  checkOutMarketingVisit,
} from '../controllers/marketingController';
import { authenticateToken } from '../middleware/auth';

const router = Router();

router.use(authenticateToken);
router.get('/visits', getMarketingVisits);
router.post('/visits', createMarketingVisit);
router.post('/visits/:id/check-in', checkInMarketingVisit);
router.post('/visits/:id/check-out', checkOutMarketingVisit);

export default router;
