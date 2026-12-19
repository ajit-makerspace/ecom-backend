import db from '../config/db.js';

export const VALID_MANUAL_ACTIONS = new Set([
  'ADD_STOCK',
  'REMOVE_STOCK',
  'SET_STOCK',
]);

export const VALID_STOCK_FILTERS = new Set([
  'ALL',
  'IN_STOCK',
  'LOW_STOCK',
  'OUT_OF_STOCK',
]);

export const VALID_MOVEMENT_TYPES = new Set([
  'ADD_STOCK',
  'REMOVE_STOCK',
  'SET_STOCK',
  'ORDER_DEDUCT',
  'ORDER_CANCEL_RESTORE',
  'BULK_IMPORT',
]);

function parsePositiveInt(val) {
  if (val === undefined || val === null || val === '' || val === 'ALL') return null;
  const num = Number(val);
  return Number.isInteger(num) && num > 0 ? num : NaN;
}

function parsePositiveIntArray(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const v of raw) {
    const num = Number(v);
    if (Number.isInteger(num) && num > 0 && !seen.has(num)) {
      seen.add(num);
      out.push(num);
    }
  }
  return out;
}

function buildInventoryWhereClause({
  search = '',
  categoryId = null,
  subCategoryId = null,
  brandId = null,
  stockStatus = 'ALL',
}) {
  const clauses = ['p.status != 2'];
  const params = [];
  const add = (v) => {
    params.push(v);
    return `$${params.length}`;
  };

  if (categoryId) {
    clauses.push(`p.category_id = ${add(categoryId)}`);
  }
  if (subCategoryId) {
    clauses.push(`p.sub_category_id = ${add(subCategoryId)}`);
  }
  if (brandId) {
    clauses.push(`p.brand_id = ${add(brandId)}`);
  }

  const trimmed = String(search || '').trim().toLowerCase();
  if (trimmed) {
    const p = add(`%${trimmed}%`);
    clauses.push(`(
      LOWER(p.name) LIKE ${p} OR
      LOWER(COALESCE(p.sku, '')) LIKE ${p} OR
      LOWER(COALESCE(bl.name, p.brand, '')) LIKE ${p} OR
      LOWER(COALESCE(c.name, '')) LIKE ${p} OR
      LOWER(COALESCE(sc.name, '')) LIKE ${p} OR
      p.id::text = ${add(trimmed)}
    )`);
  }

  const normalizedStockStatus = String(stockStatus || 'ALL').toUpperCase();
  if (normalizedStockStatus === 'OUT_OF_STOCK') {
    clauses.push('COALESCE(p.stock, 0) <= 0');
  } else if (normalizedStockStatus === 'LOW_STOCK') {
    clauses.push(
      'COALESCE(p.stock, 0) > 0 AND COALESCE(p.stock, 0) <= COALESCE(p.low_stock_threshold, 10)'
    );
  } else if (normalizedStockStatus === 'IN_STOCK') {
    clauses.push(
      'COALESCE(p.stock, 0) > COALESCE(p.low_stock_threshold, 10)'
    );
  }

  return {
    whereSql: clauses.join(' AND '),
    params,
  };
}

export function validateInventoryAdjustPayload(body = {}) {
  const actionType = String(body.actionType ?? body.movementType ?? '')
    .trim()
    .toUpperCase();
  if (!VALID_MANUAL_ACTIONS.has(actionType)) {
    return {
      error: 'actionType must be one of ADD_STOCK, REMOVE_STOCK, or SET_STOCK.',
    };
  }

  const rawQty = body.quantity;
  const quantity = Number(rawQty);
  if (!Number.isSafeInteger(quantity)) {
    return { error: 'Quantity must be a whole integer.' };
  }
  if (actionType === 'SET_STOCK' && quantity < 0) {
    return { error: 'Stock quantity cannot be negative.' };
  }
  if (actionType !== 'SET_STOCK' && quantity <= 0) {
    return { error: 'Quantity must be greater than 0.' };
  }
  if (quantity > 1000000) {
    return { error: 'Quantity cannot exceed 1,000,000 units per operation.' };
  }

  let lowStockThreshold = undefined;
  if (
    body.lowStockThreshold !== undefined &&
    body.lowStockThreshold !== null &&
    body.lowStockThreshold !== ''
  ) {
    const parsedThreshold = Number(body.lowStockThreshold);
    if (!Number.isSafeInteger(parsedThreshold) || parsedThreshold < 0 || parsedThreshold > 100000) {
      return { error: 'Low-stock threshold must be an integer between 0 and 100,000.' };
    }
    lowStockThreshold = parsedThreshold;
  }

  const warehouseId = parsePositiveInt(body.warehouseId);
  if (Number.isNaN(warehouseId)) {
    return { error: 'Invalid warehouseId.' };
  }

  const productIds = parsePositiveIntArray(body.productIds ?? []);
  const rawScope = body.scope && typeof body.scope === 'object' ? body.scope : {};

  const categoryId = parsePositiveInt(rawScope.categoryId);
  const subCategoryId = parsePositiveInt(rawScope.subCategoryId);
  const brandId = parsePositiveInt(rawScope.brandId);
  if (Number.isNaN(categoryId) || Number.isNaN(subCategoryId) || Number.isNaN(brandId)) {
    return { error: 'Invalid category, subcategory, or brand filter.' };
  }

  const search = String(rawScope.search || '').trim();
  const stockStatus = String(rawScope.stockStatus || 'ALL').trim().toUpperCase();
  if (!VALID_STOCK_FILTERS.has(stockStatus)) {
    return { error: 'Invalid stockStatus filter.' };
  }

  const hasScopeFilter = Boolean(
    categoryId || subCategoryId || brandId || search || stockStatus !== 'ALL'
  );
  if (productIds.length === 0 && !hasScopeFilter) {
    return {
      error:
        'Select at least one product or filter by Category, Subcategory, or Brand before updating quantities.',
    };
  }

  const referenceNo = String(body.referenceNo || '').trim().slice(0, 100) || null;
  const reason = String(body.reason || '').trim().slice(0, 255) || null;

  return {
    error: null,
    data: {
      actionType,
      quantity,
      lowStockThreshold,
      warehouseId,
      productIds,
      scope: {
        categoryId,
        subCategoryId,
        brandId,
        search,
        stockStatus,
      },
      referenceNo,
      reason,
    },
  };
}

export async function listAdminInventory(query = {}) {
  const categoryId = parsePositiveInt(query.categoryId);
  const subCategoryId = parsePositiveInt(query.subCategoryId);
  const brandId = parsePositiveInt(query.brandId);

  if (Number.isNaN(categoryId) || Number.isNaN(subCategoryId) || Number.isNaN(brandId)) {
    const err = new Error('Invalid category, subcategory, or brand filter.');
    err.statusCode = 400;
    throw err;
  }

  const stockStatus = String(query.stockStatus || 'ALL').trim().toUpperCase();
  const { whereSql, params } = buildInventoryWhereClause({
    search: query.search || '',
    categoryId,
    subCategoryId,
    brandId,
    stockStatus: VALID_STOCK_FILTERS.has(stockStatus) ? stockStatus : 'ALL',
  });

  const [itemsRes, summaryRes, warehousesRes] = await Promise.all([
    db.query(
      `
      SELECT
        p.id,
        p.name,
        p.sku,
        p.price,
        p.stock,
        COALESCE(p.low_stock_threshold, 10)::int AS "lowStockThreshold",
        p.last_restocked_at AS "lastRestockedAt",
        GREATEST(im_last.last_movement_at, p.last_restocked_at) AS "lastStockUpdatedAt",
        p.category_id AS "categoryId",
        c.name AS "categoryName",
        p.sub_category_id AS "subCategoryId",
        sc.name AS "subCategoryName",
        p.brand_id AS "brandId",
        COALESCE(bl.name, p.brand) AS brand,
        p.image_url AS image,
        p.status,
        p.updated_at AS "updatedAt"
      FROM public.products p
      LEFT JOIN public.categories c ON c.id = p.category_id AND c.status != 2
      LEFT JOIN public.subcategories sc ON sc.id = p.sub_category_id AND sc.status != 2
      LEFT JOIN public.brand_logos bl ON bl.id = p.brand_id AND bl.status != 2
      LEFT JOIN (
        SELECT product_id, MAX(created_at) AS last_movement_at
        FROM public.inventory_movements
        GROUP BY product_id
      ) im_last ON im_last.product_id = p.id
      WHERE ${whereSql}
      ORDER BY p.stock ASC, p.id DESC
      `,
      params
    ),
    db.query(`
      SELECT
        COUNT(*)::int AS "totalSkus",
        COALESCE(SUM(GREATEST(COALESCE(stock, 0), 0)), 0)::bigint AS "totalUnits",
        COUNT(*) FILTER (
          WHERE COALESCE(stock, 0) > 0
            AND COALESCE(stock, 0) <= COALESCE(low_stock_threshold, 10)
        )::int AS "lowStockCount",
        COUNT(*) FILTER (WHERE COALESCE(stock, 0) <= 0)::int AS "outOfStockCount"
      FROM public.products
      WHERE status = 1
    `),
    db.query(`
      SELECT id, name, city, state, is_default AS "isDefault"
      FROM public.warehouse_locations
      WHERE is_active = TRUE
      ORDER BY is_default DESC, id ASC
    `),
  ]);

  return {
    products: itemsRes.rows.map((r) => ({
      ...r,
      price: Number(r.price || 0),
      stock: Number(r.stock ?? 0),
      lowStockThreshold: Number(r.lowStockThreshold ?? 10),
      status: r.status === 1 ? 'Active' : 'Inactive',
    })),
    summary: {
      totalSkus: Number(summaryRes.rows[0]?.totalSkus ?? 0),
      totalUnits: Number(summaryRes.rows[0]?.totalUnits ?? 0),
      lowStockCount: Number(summaryRes.rows[0]?.lowStockCount ?? 0),
      outOfStockCount: Number(summaryRes.rows[0]?.outOfStockCount ?? 0),
    },
    warehouses: warehousesRes.rows,
  };
}

export async function applyInventoryAdjustments({
  actionType,
  quantity,
  lowStockThreshold,
  warehouseId,
  productIds = [],
  scope = {},
  referenceNo = null,
  reason = null,
  adminId = null,
}) {
  const client = await db.pool.connect();
  let inTx = false;

  try {
    await client.query('BEGIN');
    inTx = true;

    if (warehouseId) {
      const whRes = await client.query(
        'SELECT id FROM public.warehouse_locations WHERE id = $1 AND is_active = TRUE',
        [warehouseId]
      );
      if (whRes.rows.length === 0) {
        const err = new Error('Selected warehouse does not exist or is inactive.');
        err.statusCode = 400;
        throw err;
      }
    }

    let lockQuery;
    let lockParams;
    if (productIds.length > 0) {
      lockQuery = `
        SELECT p.id, p.name, p.sku, COALESCE(p.stock, 0)::int AS stock,
               COALESCE(p.low_stock_threshold, 10)::int AS low_stock_threshold
        FROM public.products p
        WHERE p.id = ANY($1::int[]) AND p.status != 2
        ORDER BY p.id ASC
        FOR UPDATE OF p
      `;
      lockParams = [productIds];
    } else {
      const { whereSql, params } = buildInventoryWhereClause(scope);
      lockQuery = `
        SELECT p.id, p.name, p.sku, COALESCE(p.stock, 0)::int AS stock,
               COALESCE(p.low_stock_threshold, 10)::int AS low_stock_threshold
        FROM public.products p
        LEFT JOIN public.categories c ON c.id = p.category_id AND c.status != 2
        LEFT JOIN public.subcategories sc ON sc.id = p.sub_category_id AND sc.status != 2
        LEFT JOIN public.brand_logos bl ON bl.id = p.brand_id AND bl.status != 2
        WHERE ${whereSql}
        ORDER BY p.id ASC
        FOR UPDATE OF p
      `;
      lockParams = params;
    }

    const { rows: lockedRows } = await client.query(lockQuery, lockParams);
    if (lockedRows.length === 0) {
      const err = new Error('No matching products found for this inventory update.');
      err.statusCode = 404;
      throw err;
    }

    const adjustments = [];
    for (const prod of lockedRows) {
      const prevStock = Number(prod.stock ?? 0);
      let newStock = prevStock;
      let delta = 0;

      if (actionType === 'ADD_STOCK') {
        delta = quantity;
        newStock = prevStock + delta;
      } else if (actionType === 'REMOVE_STOCK') {
        delta = -quantity;
        newStock = prevStock + delta;
      } else {
        newStock = quantity;
        delta = newStock - prevStock;
      }

      if (newStock < 0) {
        const err = new Error(
          `Cannot deduct ${quantity} units from "${prod.name}" (current stock: ${prevStock}).`
        );
        err.statusCode = 400;
        throw err;
      }

      adjustments.push({
        productId: prod.id,
        name: prod.name,
        sku: prod.sku,
        prevStock,
        delta,
        newStock,
        nextThreshold:
          lowStockThreshold !== undefined ? lowStockThreshold : prod.low_stock_threshold,
      });
    }

    for (const adj of adjustments) {
      await client.query(
        `
        UPDATE public.products
        SET
          stock = $1,
          low_stock_threshold = $2,
          last_restocked_at = CASE WHEN $3 > 0 THEN NOW() ELSE last_restocked_at END,
          updated_at = NOW()
        WHERE id = $4
        `,
        [adj.newStock, adj.nextThreshold, adj.delta, adj.productId]
      );

      await client.query(
        `
        INSERT INTO public.inventory_movements (
          created_by,
          product_id,
          warehouse_id,
          previous_stock,
          quantity_change,
          new_stock,
          movement_type,
          reference_no,
          reason
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        `,
        [
          adminId,
          adj.productId,
          warehouseId || null,
          adj.prevStock,
          adj.delta,
          adj.newStock,
          actionType,
          referenceNo,
          reason,
        ]
      );
    }

    await client.query('COMMIT');
    inTx = false;

    return {
      updatedCount: adjustments.length,
      adjustments,
    };
  } catch (err) {
    if (inTx) await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function listInventoryMovements(query = {}) {
  const productId = parsePositiveInt(query.productId);
  if (Number.isNaN(productId)) {
    const err = new Error('Invalid productId.');
    err.statusCode = 400;
    throw err;
  }

  const movementType = String(query.movementType || 'ALL').trim().toUpperCase();
  const clauses = [];
  const params = [];
  const add = (v) => {
    params.push(v);
    return `$${params.length}`;
  };

  if (productId) {
    clauses.push(`im.product_id = ${add(productId)}`);
  }
  if (movementType !== 'ALL' && VALID_MOVEMENT_TYPES.has(movementType)) {
    clauses.push(`im.movement_type = ${add(movementType)}`);
  }

  const search = String(query.search || '').trim().toLowerCase();
  if (search) {
    const p = add(`%${search}%`);
    clauses.push(`(
      LOWER(COALESCE(p.name, '')) LIKE ${p} OR
      LOWER(COALESCE(p.sku, '')) LIKE ${p} OR
      LOWER(COALESCE(im.reference_no, '')) LIKE ${p} OR
      LOWER(COALESCE(im.reason, '')) LIKE ${p} OR
      LOWER(COALESCE(au.email, '')) LIKE ${p}
    )`);
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const rawLimit = parseInt(query.limit, 10);
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 100) : 50;
  const rawOffset = parseInt(query.offset, 10);
  const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? rawOffset : 0;

  const limitParam = add(limit);
  const offsetParam = add(offset);

  const { rows } = await db.query(
    `
    SELECT
      im.id,
      im.created_at AS "createdAt",
      im.product_id AS "productId",
      p.name AS "productName",
      p.sku AS "productSku",
      p.image_url AS "productImage",
      im.warehouse_id AS "warehouseId",
      wl.name AS "warehouseName",
      im.order_id AS "orderId",
      im.previous_stock AS "previousStock",
      im.quantity_change AS "quantityChange",
      im.new_stock AS "newStock",
      im.movement_type AS "movementType",
      im.reference_no AS "referenceNo",
      im.reason,
      COALESCE(
        NULLIF(TRIM(CONCAT(COALESCE(au.first_name, ''), ' ', COALESCE(au.last_name, ''))), ''),
        au.email,
        'System'
      ) AS "adminName"
    FROM public.inventory_movements im
    JOIN public.products p ON p.id = im.product_id
    LEFT JOIN public.warehouse_locations wl ON wl.id = im.warehouse_id
    LEFT JOIN public.admin_users au ON au.id = im.created_by
    ${whereSql}
    ORDER BY im.created_at DESC, im.id DESC
    LIMIT ${limitParam} OFFSET ${offsetParam}
    `,
    params
  );

  return { movements: rows };
}
