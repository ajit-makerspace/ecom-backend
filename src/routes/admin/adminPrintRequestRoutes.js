
import express from "express";

import {
  authenticateToken,
  requireRole,
} from "../../middleware/auth.js";

import {
  getAdminPrintRequests,
  getAdminPrintRequestById,
  updatePrintRequestStatus,
} from "../../controllers/admin/adminPrintRequestController.js";

const router = express.Router();
// Auth applies only to this router's own routes. (router.use() here would also run for
// every other /api/admin request that passes through this router and wrongly 401/403 it.)
const routeGuard = [authenticateToken, requireRole([1, 4])];


 
// SUPER_ADMIN (1) and 3D admin (4)
 
// Get all print orders
router.get("/print-requests", routeGuard, getAdminPrintRequests);

// Get individual print order
router.get("/print-requests/:id", routeGuard, getAdminPrintRequestById);

// Update print order status
router.patch("/print-requests/:id/status", routeGuard, updatePrintRequestStatus);


export default router;
