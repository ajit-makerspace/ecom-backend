import express from 'express';
import {
  getShowcases,
  createShowcase,
  updateShowcase,
  deleteShowcase,
} from '../../controllers/admin/showcaseController.js';
import { authenticateToken, requireRole } from '../../middleware/auth.js';

const router = express.Router();
// Auth applies only to this router's own routes. (router.use() here would also run for
// every other /api/admin request that passes through this router and wrongly 401/403 it.)
const routeGuard = [authenticateToken, requireRole([1, 5])];


  
router.get('/showcases', routeGuard, getShowcases);
router.post('/showcases', routeGuard, createShowcase);
router.put('/showcases/:id', routeGuard, updateShowcase);
router.delete('/showcases/:id', routeGuard, deleteShowcase);

export default router;
