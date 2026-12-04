import express from 'express';
import {
  getModules,
  createModule,
  updateModule,
  deleteModule,
  bulkImportModules,
} from '../../controllers/admin/moduleController.js';
import { authenticateToken, requireRole } from '../../middleware/auth.js';

const router = express.Router();
// Auth applies only to this router's own routes. (router.use() here would also run for
// every other /api/admin request that passes through this router and wrongly 401/403 it.)
const routeGuard = [authenticateToken, requireRole([1, 5])];


  
router.get('/modules', routeGuard, getModules);
router.post('/modules', routeGuard, createModule);
router.post('/modules/bulk-import', routeGuard, bulkImportModules);
router.put('/modules/:id', routeGuard, updateModule);
router.delete('/modules/:id', routeGuard, deleteModule);

export default router;
