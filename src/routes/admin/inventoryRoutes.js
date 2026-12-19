import express from 'express';
import {
  getAdminInventory,
  adjustAdminInventory,
  getAdminInventoryMovements,
} from '../../controllers/admin/adminInventoryController.js';
import { authenticateToken, requireAdmin } from '../../middleware/auth.js';

const router = express.Router();
// Auth applies only to this router's own routes. (router.use() here would also run for
// every other /api/admin request that passes through this router and wrongly 401/403 it.)
const routeGuard = [authenticateToken, requireAdmin];

router.get('/inventory', routeGuard, getAdminInventory);
router.post('/inventory/adjust', routeGuard, adjustAdminInventory);
router.get('/inventory/movements', routeGuard, getAdminInventoryMovements);

export default router;
