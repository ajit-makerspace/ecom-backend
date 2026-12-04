
import express from 'express';

import {
  createPrintRequestPaymentOrder,
  verifyPrintRequestPayment,
  recordPrintRequestPaymentFailure,
  getPrintRequestPayment,
} from '../../controllers/user/printRequestPaymentController.js';

import { authenticateToken } from '../../middleware/auth.js';

const router = express.Router();
// Auth applies only to this router's own routes. (router.use() here would also run for
// every other /api/admin request that passes through this router and wrongly 401/403 it.)
const routeGuard = [authenticateToken];


// All 3D printing payment routes require authentication.
 
// Create Razorpay order
router.post(
  '/print-requests/:id/payment/create-order', routeGuard,
  createPrintRequestPaymentOrder
);

// Verify Razorpay payment
router.post(
  '/print-requests/:id/payment/verify', routeGuard,
  verifyPrintRequestPayment
);

// Record failed payment
router.post(
  '/print-requests/:id/payment/failure', routeGuard,
  recordPrintRequestPaymentFailure
);

// Get payment history
router.get(
  '/print-requests/:id/payment', routeGuard,
  getPrintRequestPayment
);

export default router;
