import express from 'express';
import {
  getBrandLogos,
  getBrandLogoById,
  createBrandLogo,
  updateBrandLogo,
  deleteBrandLogo,
} from '../../controllers/admin/brandRibbonController.js';

import { authenticateToken, requireRole } from '../../middleware/auth.js';

const router = express.Router();
// Auth applies only to this router's own routes. (router.use() here would also run for
// every other /api/admin request that passes through this router and wrongly 401/403 it.)
const routeGuard = [authenticateToken, requireRole([1, 5])];



  
// Keep this before /:id.


router.get('/brand-logos', routeGuard, getBrandLogos);
// router.get('/:id', getBrandLogoById);

router.post('/brand-logos', routeGuard, createBrandLogo);
router.put('/brand-logos/:id', routeGuard, updateBrandLogo);
router.patch('/brand-logos/:id', routeGuard, updateBrandLogo);
router.delete('/brand-logos/:id', routeGuard, deleteBrandLogo);




export default router;