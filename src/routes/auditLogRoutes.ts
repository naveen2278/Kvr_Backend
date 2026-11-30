import { Router } from 'express';
import {
  getAuditLogs,
  getRolesAndPermissions,
  updateRolesAndPermissions,
  resetRolesAndPermissions,
} from '../controllers/auditLogController';
import { authenticateToken, requireRole } from '../middleware/auth';

const router = Router();

router.use(authenticateToken);
router.use(requireRole(['SUPER_ADMIN']));

router.get('/', getAuditLogs);
router.get('/roles-permissions', getRolesAndPermissions);
router.put('/roles-permissions', updateRolesAndPermissions);
router.post('/roles-permissions/reset', resetRolesAndPermissions);

export default router;
