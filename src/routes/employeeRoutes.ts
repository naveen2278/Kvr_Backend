import { Router } from 'express';
import {
  getEmployees,
  getEmployeeById,
  createEmployee,
  updateEmployee,
  deleteEmployee,
} from '../controllers/employeeController';
import { authenticateToken, requireRole } from '../middleware/auth';

const router = Router();

router.use(authenticateToken);
router.get('/', getEmployees);
router.get('/:id', getEmployeeById);
// Account creation / assignment is Super Admin and HR
router.post('/', requireRole(['SUPER_ADMIN', 'HR']), createEmployee);
router.put('/:id', requireRole(['SUPER_ADMIN', 'HR']), updateEmployee);
router.delete('/:id', requireRole(['SUPER_ADMIN']), deleteEmployee);

export default router;
