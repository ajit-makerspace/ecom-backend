
import express from 'express';

// import {
//   getCustomerLogos,
//   getCustomerLogoById,
//   createCustomerLogo,
//   updateCustomerLogo,
//   deleteCustomerLogo,
// } from '../../controllers/admin/customerLogoController.js';

import {
  authenticateToken,
  requireRole,
} from '../../middleware/auth.js';
import { getCustomerLogos, getCustomerLogoById,
   createCustomerLogo,
   updateCustomerLogo,
   deleteCustomerLogo, } from '../../controllers/admin/customerRibbonController.js';

const router = express.Router();
// Auth applies only to this router's own routes. (router.use() here would also run for
// every other /api/admin request that passes through this router and wrongly 401/403 it.)
const routeGuard = [authenticateToken, requireRole([1, 5])];


  
// Get all customer logos
router.get('/customer-logos', routeGuard, getCustomerLogos);

// Create a customer logo
router.post('/customer-logos', routeGuard, createCustomerLogo);

// Get one customer logo
router.get('/customer-logos/:id', routeGuard, getCustomerLogoById);

// Update a customer logo
router.put('/customer-logos/:id', routeGuard, updateCustomerLogo);
router.patch('/customer-logos/:id', routeGuard, updateCustomerLogo);

// Soft-delete a customer logo
router.delete('/customer-logos/:id', routeGuard, deleteCustomerLogo);

export default router;
