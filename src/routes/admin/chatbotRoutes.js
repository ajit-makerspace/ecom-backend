import express from 'express';
import {
  getAdminChatbotIntents,
  createChatbotIntent,
  updateChatbotIntent,
  deleteChatbotIntent,
  toggleChatbotIntentStatus,
  bulkImportChatbotIntents,
} from '../../controllers/admin/adminChatbotController.js';
import { authenticateToken, requireAdmin } from '../../middleware/auth.js';

const router = express.Router();

router.get('/chatbot-intents', authenticateToken, requireAdmin, getAdminChatbotIntents);
router.post('/chatbot-intents/bulk-import', authenticateToken, requireAdmin, bulkImportChatbotIntents);
router.post('/chatbot-intents', authenticateToken, requireAdmin, createChatbotIntent);
router.put('/chatbot-intents/:id', authenticateToken, requireAdmin, updateChatbotIntent);
router.delete('/chatbot-intents/:id', authenticateToken, requireAdmin, deleteChatbotIntent);
router.patch('/chatbot-intents/:id/status', authenticateToken, requireAdmin, toggleChatbotIntentStatus);

export default router;
