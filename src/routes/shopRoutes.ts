import { Router } from 'express';
import {
  getShops,
  getShopById,
  createShop,
  updateShop,
  deleteShop,
} from '../controllers/shopController';
import { authenticateToken, requireRole } from '../middleware/auth';

const router = Router();

router.use(authenticateToken);
router.get('/', getShops);
router.get('/:id', getShopById);
router.post('/', requireRole(['SUPER_ADMIN', 'HR', 'MANAGER', 'SUPERVISOR']), createShop);
router.put('/:id', requireRole(['SUPER_ADMIN', 'HR', 'MANAGER', 'SUPERVISOR']), updateShop);
router.delete('/:id', requireRole(['SUPER_ADMIN']), deleteShop);

export default router;
