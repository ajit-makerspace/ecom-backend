
import express from 'express';
import {
  multerUpload,
  handleSingleUpload,
} from '../../controllers/uploadController.js';


import {
  authenticateToken,
  requireRole,
} from '../../middleware/auth.js';
import {
  createCompetition,
  deleteCompetition,
  getCompetitionBanners,
  getCompetitionById,
  getCompetitions,
  updateCompetition,
  createCompetitionBanner,
  updateCompetitionBanner,
  updateCompetitionBannerStatus,
  deleteCompetitionBanner,
} from '../../controllers/admin/competitionBannerController.js';

const router = express.Router();
// Auth applies only to this router's own routes. (router.use() here would also run for
// every other /api/admin request that passes through this router and wrongly 401/403 it.)
const routeGuard = [authenticateToken, requireRole([1, 5])];


  router.post(
  '/upload', routeGuard,
  multerUpload.single('file'),
  handleSingleUpload
);

// For banners
router.get('/competition-banners', routeGuard, getCompetitionBanners);
router.post('/competition-banners', routeGuard, createCompetitionBanner);
router.put('/competition-banners/:id', routeGuard, updateCompetitionBanner);
router.patch('/competition-banners/:id/status', routeGuard, updateCompetitionBannerStatus);
router.delete('/competition-banners/:id', routeGuard, deleteCompetitionBanner);


// For competitions
router.get("/competitions", routeGuard, getCompetitions);
router.get("/competitions/:id", routeGuard, getCompetitionById);
router.post("/competitions", routeGuard, createCompetition);
router.put("/competitions/:id", routeGuard, updateCompetition);
router.delete("/competitions/:id", routeGuard, deleteCompetition);



export default router;
