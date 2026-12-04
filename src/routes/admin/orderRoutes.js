import express from 'express';
import { getOrders, updateOrderStatus } from '../../controllers/admin/orderController.js';
import { authenticateToken, requireAdmin } from '../../middleware/auth.js';

const router = express.Router();
// Auth applies only to this router's own routes. (router.use() here would also run for
// every other /api/admin request that passes through this router and wrongly 401/403 it.)
const routeGuard = [authenticateToken, requireAdmin];


  
router.get('/orders', routeGuard, getOrders);
router.put('/orders/:id/status', routeGuard, updateOrderStatus);

export default router;
