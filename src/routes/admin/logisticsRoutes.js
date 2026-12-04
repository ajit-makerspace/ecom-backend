import express from 'express';
import { authenticateToken, requireRole, requireAdmin } from '../../middleware/auth.js';
import {
  listOrders,
  getSummary,
  getOrderDetail,
  runOrderAction,
  listStaff,
  createStaff,
  updateStaff,
  setStaffStatus,
  resetStaffPassword,
} from '../../controllers/admin/logisticsController.js';

const router = express.Router();

// Super admin (1) and logistics staff (6). Per-action role checks live in the services.
const logisticsGuard = [authenticateToken, requireRole([1, 6])];
const adminGuard = [authenticateToken, requireAdmin];

router.get('/logistics/summary', logisticsGuard, getSummary);
router.get('/logistics/orders', logisticsGuard, listOrders);
router.get('/logistics/orders/:id', logisticsGuard, getOrderDetail);
router.post('/logistics/orders/:id/actions/:action', logisticsGuard, runOrderAction);

// Staff account management: admin only
router.get('/logistics/staff', adminGuard, listStaff);
router.post('/logistics/staff', adminGuard, createStaff);
router.put('/logistics/staff/:id', adminGuard, updateStaff);
router.patch('/logistics/staff/:id/status', adminGuard, setStaffStatus);
router.post('/logistics/staff/:id/reset-password', adminGuard, resetStaffPassword);

export default router;
