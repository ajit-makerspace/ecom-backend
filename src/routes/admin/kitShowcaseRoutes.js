import express from 'express';
import {
  getKitShowcases,
  creatKitShowcase,
  updateKitShowcase,
  deleteKitShowcase,
} from '../../controllers/admin/kitsShowcaseController.js';
import { authenticateToken, requireRole } from '../../middleware/auth.js';
 
const router = express.Router();
// Auth applies only to this router's own routes. (router.use() here would also run for
// every other /api/admin request that passes through this router and wrongly 401/403 it.)
const routeGuard = [authenticateToken, requireRole([1, 5])];

 
   
router.get('/kit-showcases', routeGuard, getKitShowcases);
router.post('/kit-showcases', routeGuard, creatKitShowcase);
router.put('/kit-showcases/:id', routeGuard, updateKitShowcase);
router.delete('/kit-showcases/:id', routeGuard, deleteKitShowcase);
 
export default router;