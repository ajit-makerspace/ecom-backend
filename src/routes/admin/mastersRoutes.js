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

export default router;
