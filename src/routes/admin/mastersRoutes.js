import express from 'express';
import {
  getOrderStatuses,
  createOrderStatus,
  updateOrderStatus,
  toggleOrderStatusActive,
  deleteOrderStatus,
  getWhatsappMasters,
  createWhatsappMaster,
  updateWhatsappMaster,
  toggleWhatsappMasterStatus,
  deleteWhatsappMaster,
} from '../../controllers/admin/adminMastersController.js';
import {
  getFeatureMasters,
  previewFeatureMaster,
  upsertFeatureMaster,
  deleteFeatureMaster,
} from '../../controllers/admin/adminFeatureMasterController.js';
import { authenticateToken, requireAdmin } from '../../middleware/auth.js';

const router = express.Router();

// Order Status Masters (public.order_status_masters)
router.get('/order-statuses', authenticateToken, requireAdmin, getOrderStatuses);
router.post('/order-statuses', authenticateToken, requireAdmin, createOrderStatus);
router.put('/order-statuses/:id', authenticateToken, requireAdmin, updateOrderStatus);
router.patch('/order-statuses/:id/status', authenticateToken, requireAdmin, toggleOrderStatusActive);
router.delete('/order-statuses/:id', authenticateToken, requireAdmin, deleteOrderStatus);

// WhatsApp Message Templates (public.whatsapp_message_masters)
router.get('/whatsapp-masters', authenticateToken, requireAdmin, getWhatsappMasters);
router.post('/whatsapp-masters', authenticateToken, requireAdmin, createWhatsappMaster);
router.put('/whatsapp-masters/:id', authenticateToken, requireAdmin, updateWhatsappMaster);
router.patch('/whatsapp-masters/:id/status', authenticateToken, requireAdmin, toggleWhatsappMasterStatus);
router.delete('/whatsapp-masters/:id', authenticateToken, requireAdmin, deleteWhatsappMaster);

// Storefront Feature Masters (public.feature_section_masters)
router.get('/feature-masters', authenticateToken, requireAdmin, getFeatureMasters);
router.post('/feature-masters/preview', authenticateToken, requireAdmin, previewFeatureMaster);
router.put('/feature-masters/:sectionKey', authenticateToken, requireAdmin, upsertFeatureMaster);
router.delete('/feature-masters/:sectionKey', authenticateToken, requireAdmin, deleteFeatureMaster);

export default router;
