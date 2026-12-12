import { Router } from 'express';
import {
  getVendors,
  createVendor,
  updateVendor,
  deleteVendor,
} from '../controllers/vendorController';
import { authenticateToken, requireRole } from '../middleware/auth';

const router = Router();

router.use(authenticateToken);
router.get('/', getVendors);
router.post('/', requireRole(['SUPER_ADMIN', 'HR', 'MANAGER']), createVendor);
router.put('/:id', requireRole(['SUPER_ADMIN', 'HR', 'MANAGER']), updateVendor);
router.delete('/:id', requireRole(['SUPER_ADMIN']), deleteVendor);

export default router;
