import express from "express";

import {
  createMaterial,
  getAllMaterials,
  getMaterialById,
  updateMaterial,
  updateMaterialStatus,
} from "../../controllers/admin/printMaterialController.js";
import {
  createAdditionalCharge,
  getAllAdditionalCharges,
  getAdditionalChargeById,
  updateAdditionalCharge,
  updateAdditionalChargeStatus,
} from "../../controllers/admin/printAdditionalChargeController.js";

import { authenticateToken, requireRole } from '../../middleware/auth.js';
import { getPrintPricing, updatePrintPricing } from "../../controllers/admin/printPricingController.js";

const router = express.Router();
// Auth applies only to this router's own routes. (router.use() here would also run for
// every other /api/admin request that passes through this router and wrongly 401/403 it.)
const routeGuard = [authenticateToken, requireRole([1, 4])];


  // Add your existing admin authentication middleware here.

router.post("/materials", routeGuard, createMaterial);
router.get("/materials", routeGuard, getAllMaterials);
router.get("/materials/:id", routeGuard, getMaterialById);
router.put("/materials/:id", routeGuard, updateMaterial);
router.patch("/materials/:id/status", routeGuard, updateMaterialStatus);



router.get("/print-pricing", routeGuard, getPrintPricing);
router.put("/print-pricing", routeGuard, updatePrintPricing);


// ADDITIONAL CHARGES
router.post("/additional-charges", routeGuard, createAdditionalCharge);
router.get("/additional-charges", routeGuard, getAllAdditionalCharges);
router.get("/additional-charges/:id", routeGuard, getAdditionalChargeById);
router.put("/additional-charges/:id", routeGuard, updateAdditionalCharge);
router.patch(
  "/additional-charges/:id/status", routeGuard,
  updateAdditionalChargeStatus
);

export default router;