import express from 'express';
import { authenticateToken, requireRole } from '../../middleware/auth.js';
import {
  getAdminPrototypeRequests,
  getAdminPrototypeRequestById,
  updateAdminPrototypeRequestStatus,
  updateAdminPrototypeRequestQuote,
  deleteAdminPrototypeRequest,
} from '../../controllers/prototypeController.js';

const router = express.Router();
// Auth applies only to this router's own routes. (router.use() here would also run for
// every other /api/admin request that passes through this router and wrongly 401/403 it.)
const routeGuard = [authenticateToken, requireRole([1, 4])];


// All admin prototype endpoints require authentication and SUPER_ADMIN (1) or 3D staff (4)
  
// List with search, status filters, metrics, pagination
router.get('/prototype-requests', routeGuard, getAdminPrototypeRequests);

// Single request details
router.get('/prototype-requests/:id', routeGuard, getAdminPrototypeRequestById);

// Update status
router.patch('/prototype-requests/:id/status', routeGuard, updateAdminPrototypeRequestStatus);

// Set / Update Price Quote
router.post('/prototype-requests/:id/quote', routeGuard, updateAdminPrototypeRequestQuote);

// Delete request
router.delete('/prototype-requests/:id', routeGuard, deleteAdminPrototypeRequest);

export default router;
