import {
  applyInventoryAdjustments,
  listAdminInventory,
  listInventoryMovements,
  validateInventoryAdjustPayload,
} from '../../services/inventoryService.js';

function handleInventoryError(res, err, fallbackMessage) {
  const status =
    err?.statusCode && err.statusCode >= 400 && err.statusCode < 600
      ? err.statusCode
      : 500;
  if (status >= 500) {
    console.error('[AdminInventoryController]', err);
  }
  if (err?.code === '42P01' || err?.code === '42703') {
    return res.status(503).json({
      success: false,
      code: 'MIGRATION_REQUIRED',
      message: 'Inventory schema columns or tables are missing.',
    });
  }
  return res.status(status).json({
    success: false,
    message: status < 500 || err?.statusCode ? err.message : fallbackMessage,
  });
}

/**
 * GET /api/admin/inventory
 */
export const getAdminInventory = async (req, res) => {
  try {
    const result = await listAdminInventory(req.query);
    return res.json({
      success: true,
      ...result,
    });
  } catch (err) {
    return handleInventoryError(res, err, 'Failed to load inventory catalog.');
  }
};

/**
 * POST /api/admin/inventory/adjust
 */
export const adjustAdminInventory = async (req, res) => {
  try {
    const { error, data } = validateInventoryAdjustPayload(req.body);
    if (error) {
      return res.status(400).json({ success: false, message: error });
    }

    const adminId = req.user?.adminId || req.user?.id || null;
    const result = await applyInventoryAdjustments({
      ...data,
      adminId,
    });

    return res.json({
      success: true,
      message: `Updated inventory for ${result.updatedCount} ${
        result.updatedCount === 1 ? 'product' : 'products'
      }.`,
      ...result,
    });
  } catch (err) {
    return handleInventoryError(res, err, 'Failed to update inventory quantities.');
  }
};

/**
 * GET /api/admin/inventory/movements
 */
export const getAdminInventoryMovements = async (req, res) => {
  try {
    const result = await listInventoryMovements(req.query);
    return res.json({
      success: true,
      ...result,
    });
  } catch (err) {
    return handleInventoryError(res, err, 'Failed to load stock movement history.');
  }
};
