import express from 'express';
import {
  getAdminTermsConfig,
  saveAdminTermsDocument,
  createAdminTermsSection,
  updateAdminTermsSection,
  toggleAdminTermsSectionStatus,
  deleteAdminTermsSection,
} from '../../controllers/admin/adminTermsController.js';
import { authenticateToken, requireAdmin } from '../../middleware/auth.js';

const router = express.Router();

router.get('/terms', authenticateToken, requireAdmin, getAdminTermsConfig);
router.put('/terms/document', authenticateToken, requireAdmin, saveAdminTermsDocument);
router.post('/terms/sections', authenticateToken, requireAdmin, createAdminTermsSection);
router.put('/terms/sections/:id', authenticateToken, requireAdmin, updateAdminTermsSection);
router.patch('/terms/sections/:id/status', authenticateToken, requireAdmin, toggleAdminTermsSectionStatus);
router.delete('/terms/sections/:id', authenticateToken, requireAdmin, deleteAdminTermsSection);

export default router;
