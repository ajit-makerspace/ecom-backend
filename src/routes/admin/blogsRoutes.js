import express from 'express';

import {
  authenticateToken,
  requireAdmin,
} from '../../middleware/auth.js';

import {
  getBlogs,
  getBlogById,
  createBlog,
  updateBlog,
  deleteBlog,
} from '../../controllers/admin/adminBlogsController.js';

const router = express.Router();
// Auth applies only to this router's own routes. (router.use() here would also run for
// every other /api/admin request that passes through this router and wrongly 401/403 it.)
const routeGuard = [authenticateToken, requireAdmin];


// Protect all blog routes
  
// Blog CRUD routes
router.get('/blogs', routeGuard, getBlogs);
router.get('/blogs/:id', routeGuard, getBlogById);
router.post('/blogs', routeGuard, createBlog);
router.put('/blogs/:id', routeGuard, updateBlog);
router.delete('/blogs/:id', routeGuard, deleteBlog);

export default router;
