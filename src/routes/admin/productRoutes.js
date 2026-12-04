import express from 'express';
import {
  getProducts,
  createProduct,
  updateProduct,
  deleteProduct,
  bulkImportProducts,
} from '../../controllers/admin/productController.js';
import { authenticateToken, requireRole } from '../../middleware/auth.js';

const router = express.Router();
// Auth applies only to this router's own routes. (router.use() here would also run for
// every other /api/admin request that passes through this router and wrongly 401/403 it.)
const routeGuard = [authenticateToken, requireRole([1, 5])];


  
router.get('/products', routeGuard, getProducts);
router.post('/products', routeGuard, createProduct);
router.post('/products/bulk-import', routeGuard, bulkImportProducts);
router.put('/products/:id', routeGuard, updateProduct);
router.delete('/products/:id', routeGuard, deleteProduct);

export default router;
