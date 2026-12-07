import express from 'express';
import { getPublicTerms } from '../../controllers/user/userTermsController.js';

const router = express.Router();

router.get('/terms', getPublicTerms);

export default router;
