import { Router } from 'express';
import { getAuditLogs, getRolesAndPermissions } from '../controllers/auditLogController';
import { authenticateToken, requireRole } from '../middleware/auth';

const router = Router();

router.use(authenticateToken);
router.use(requireRole(['SUPER_ADMIN']));

router.get('/', getAuditLogs);
router.get('/roles-permissions', getRolesAndPermissions);

export default router;
