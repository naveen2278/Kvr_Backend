import { Router } from 'express';
import {
  getSummary,
  listUsers,
  getUser,
  checkDuplicates,
  getOptions,
  getSupervisorOptions,
  previewCredentials,
  createUser,
  updateUser,
  setUserStatus,
  deleteUser,
  resetUserPassword,
  listMarketingLocations,
  createMarketingLocation,
  getRoleMap,
} from '../controllers/roleManagementController';
import { getCountries, getStates, getDistricts, getPinCodes } from '../controllers/geoController';
import { authenticateToken, requireRole } from '../middleware/auth';

const router = Router();

// Server-side enforcement: ONLY the Super Admin may use anything under /api/role-management
router.use(authenticateToken);
router.use(requireRole(['SUPER_ADMIN']));

router.get('/summary', getSummary);
router.get('/role-map', getRoleMap);
router.get('/options', getOptions);
router.get('/supervisors', getSupervisorOptions);
router.get('/next-credentials', previewCredentials);
router.get('/marketing-locations', listMarketingLocations);
router.post('/marketing-locations', createMarketingLocation);

router.get('/geo/countries', getCountries);
router.get('/geo/states', getStates);
router.get('/geo/districts', getDistricts);
router.get('/geo/pincodes', getPinCodes);

router.get('/users', listUsers);
router.get('/users/check', checkDuplicates);
router.post('/users', createUser);
router.get('/users/:id', getUser);
router.put('/users/:id', updateUser);
router.delete('/users/:id', deleteUser);
router.post('/users/:id/status', setUserStatus);
router.post('/users/:id/reset-password', resetUserPassword);

export default router;
