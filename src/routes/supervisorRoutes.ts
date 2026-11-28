import { Router } from 'express';
import { getSupervisors, createSupervisor, deleteSupervisor } from '../controllers/supervisorController';
import { authenticateToken, requireRole } from '../middleware/auth';

const router = Router();

router.use(authenticateToken);
router.get('/', requireRole(['SUPER_ADMIN', 'HR']), getSupervisors);
router.post('/', requireRole(['SUPER_ADMIN', 'HR']), createSupervisor);
router.delete('/:id', requireRole(['SUPER_ADMIN', 'HR']), deleteSupervisor);

export default router;
