import express from 'express';
import {
  getBanners,
  createBanner,
  updateBanner,
  deleteBanner,
} from '../../controllers/admin/bannerController.js';
import { authenticateToken, requireRole } from '../../middleware/auth.js';

const router = express.Router();
// Auth applies only to this router's own routes. (router.use() here would also run for
// every other /api/admin request that passes through this router and wrongly 401/403 it.)
const routeGuard = [authenticateToken, requireRole([1, 5])];


  
router.get('/banners', routeGuard, getBanners);
router.post('/banners', routeGuard, createBanner);
router.put('/banners/:id', routeGuard, updateBanner);
router.delete('/banners/:id', routeGuard, deleteBanner);

export default router;
