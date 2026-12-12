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
// Account creation / assignment is Super Admin, HR, Manager, and Supervisor
router.post('/', requireRole(['SUPER_ADMIN', 'HR', 'MANAGER', 'SUPERVISOR']), createEmployee);
router.put('/:id', requireRole(['SUPER_ADMIN', 'HR', 'MANAGER']), updateEmployee);
router.delete('/:id', requireRole(['SUPER_ADMIN']), deleteEmployee);

export default router;
