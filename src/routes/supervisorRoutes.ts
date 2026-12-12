import { Router } from 'express';
import {
  getSupervisors,
  createSupervisor,
  updateSupervisorShops,
  deleteSupervisor,
  getManagers,
  createManager,
} from '../controllers/supervisorController';
import { authenticateToken, requireRole } from '../middleware/auth';

const router = Router();

router.use(authenticateToken);
router.get('/managers', requireRole(['SUPER_ADMIN', 'HR']), getManagers);
router.post('/managers', requireRole(['SUPER_ADMIN', 'HR']), createManager);

router.get('/', requireRole(['SUPER_ADMIN', 'HR', 'MANAGER']), getSupervisors);
router.post('/', requireRole(['SUPER_ADMIN', 'HR', 'MANAGER']), createSupervisor);
router.put('/:id/shops', requireRole(['SUPER_ADMIN', 'HR', 'MANAGER']), updateSupervisorShops);
router.delete('/:id', requireRole(['SUPER_ADMIN', 'HR', 'MANAGER']), deleteSupervisor);

export default router;
