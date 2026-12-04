import express from 'express';
import { getCustomers, updateCustomerStatus } from '../../controllers/admin/customerController.js';
import { authenticateToken, requireAdmin } from '../../middleware/auth.js';

const router = express.Router();
// Auth applies only to this router's own routes. (router.use() here would also run for
// every other /api/admin request that passes through this router and wrongly 401/403 it.)
const routeGuard = [authenticateToken, requireAdmin];


  
router.get('/customers', routeGuard, getCustomers);
router.put('/customers/:id/status', routeGuard, updateCustomerStatus);

export default router;
