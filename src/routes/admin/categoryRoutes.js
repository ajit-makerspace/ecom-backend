import express from 'express';
import {
  getCategories,
  createCategory,
  updateCategory,
  deleteCategory,
  getSubCategories,
  createSubCategory,
  updateSubCategory,
  deleteSubCategory,
  bulkImportCategories,
  bulkImportSubCategories,
} from '../../controllers/admin/categoryController.js';
import { authenticateToken, requireRole } from '../../middleware/auth.js';

const router = express.Router();
// Auth applies only to this router's own routes. (router.use() here would also run for
// every other /api/admin request that passes through this router and wrongly 401/403 it.)
const routeGuard = [authenticateToken, requireRole([1, 5])];


  
// Main Category Routes
router.get('/categories', routeGuard, getCategories);
router.post('/categories', routeGuard, createCategory);
router.post('/categories/bulk-import', routeGuard, bulkImportCategories);
router.put('/categories/:id', routeGuard, updateCategory);
router.delete('/categories/:id', routeGuard, deleteCategory);

// Sub Category Routes
router.get('/subcategories', routeGuard, getSubCategories);
router.post('/subcategories', routeGuard, createSubCategory);
router.post('/subcategories/bulk-import', routeGuard, bulkImportSubCategories);
router.put('/subcategories/:id', routeGuard, updateSubCategory);
router.delete('/subcategories/:id', routeGuard, deleteSubCategory);

export default router;
