
import express from 'express';
import {
  getActiveCompetitionBanner,
  getPublicCompetitionById,
  getPublicCompetitions,
} from '../../controllers/admin/competitionBannerController.js';

const router = express.Router();

router.get('/competition/active', getActiveCompetitionBanner);


router.get('/competitions', getPublicCompetitions);
router.get('/competitions/:id', getPublicCompetitionById);

export default router;
