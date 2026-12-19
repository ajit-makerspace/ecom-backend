import shiprocketService from './shiprocketService.js';

export const MAX_CART_ITEM_QUANTITY = 30;
export const DEFAULT_SHIPPING_FEE = 50.0;
const SHIPPING_CACHE_TTL_MS = 5 * 60 * 1000;
const shippingRateCache = new Map();

export class OrderPricingError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.name = 'OrderPricingError';
    this.statusCode = statusCode;
  }
}

export const round2 = (value) =>
  Math.round((Number(value) + Number.EPSILON) * 100) / 100;

export function clearShippingRateCache() {
  shippingRateCache.clear();
}

export function extractDeliveryPincode(source = {}) {
  if (!source || typeof source !== 'object') return '';
  const shipping = source.shipping_address || {};
  const raw =
    source.zip ||
    source.postal_code ||
    source.postalCode ||
    source.pincode ||
    source.deliveryPincode ||
    shipping.postal_code ||
    shipping.zip ||
    shipping.pincode ||
    '';
  return String(raw).trim().replace(/\D/g, '');
}

/**
 * Normalizes and aggregates order items by ascending productId to ensure
 * deterministic row locking order and prevent duplicate-item stock bypasses.
 */
export function normalizeOrderItems(rawItems) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    throw new OrderPricingError(400, 'Order must contain at least one item.');
  }

  const qtyByProductId = new Map();

  for (const item of rawItems) {
    const rawId = item?.productId ?? item?.product?.id ?? item?.id ?? item?.product_id;
    const idStr = rawId !== undefined && rawId !== null ? String(rawId).trim() : '';

    if (!/^\d+$/.test(idStr)) {
      throw new OrderPricingError(400, 'Invalid product ID in order items.');
    }

    const productId = Number(idStr);
    if (!Number.isSafeInteger(productId) || productId <= 0) {
      throw new OrderPricingError(400, 'Invalid product ID in order items.');
    }

    const rawQty = item?.quantity ?? 1;
    const qty = Number(rawQty);
    if (!Number.isInteger(qty) || qty <= 0) {
      throw new OrderPricingError(400, 'Each order item must have a positive integer quantity.');
    }

    const nextQty = (qtyByProductId.get(productId) || 0) + qty;
    if (nextQty > MAX_CART_ITEM_QUANTITY) {
      throw new OrderPricingError(
        400,
        `Maximum ${MAX_CART_ITEM_QUANTITY} units allowed per product.`
      );
    }

    qtyByProductId.set(productId, nextQty);
  }

  return Array.from(qtyByProductId.entries()).sort((a, b) => a[0] - b[0]);
}

/**
 * Validates products against the database, computes authoritative prices/weights,
 * and optionally locks rows and deducts stock within an active transaction.
 */
export async function resolveValidatedOrderItems(
  queryable,
  rawItems,
  { lockForUpdate = false, checkStock = true, deductStock = false } = {}
) {
  const normalizedEntries = normalizeOrderItems(rawItems);

  let subtotal = 0;
  let totalWeightKg = 0;
  const validatedItems = [];

  for (const [productId, qty] of normalizedEntries) {
    const lockClause = lockForUpdate ? ' FOR UPDATE' : '';
    const { rows } = await queryable.query(
      `SELECT id, name, sku, price, weight, image_url, stock
       FROM products
       WHERE id = $1 AND status = 1${lockClause}`,
      [productId]
    );

    if (rows.length === 0) {
      throw new OrderPricingError(
        400,
        `Product #${productId} is currently unavailable or out of stock.`
      );
    }

    const prod = rows[0];
    const currentStock = parseInt(prod.stock || 0, 10);

    if (checkStock && currentStock < qty) {
      throw new OrderPricingError(
        409,
        `Insufficient stock for product "${prod.name}". Only ${currentStock} unit(s) available.`
      );
    }

    const itemPrice = parseFloat(prod.price);
    if (!Number.isFinite(itemPrice) || itemPrice < 0) {
      throw new OrderPricingError(400, `Invalid pricing configuration for product "${prod.name}".`);
    }

    const lineTotal = round2(itemPrice * qty);
    subtotal = round2(subtotal + lineTotal);

    const parsedWeight = parseFloat(prod.weight);
    const unitWeightKg = Number.isFinite(parsedWeight) && parsedWeight > 0 ? parsedWeight : 0.5;
    totalWeightKg += unitWeightKg * qty;

    if (deductStock) {
      await queryable.query(
        'UPDATE products SET stock = stock - $1, updated_at = NOW() WHERE id = $2',
        [qty, prod.id]
      );
    }

    validatedItems.push({
      productId: prod.id,
      name: prod.name,
      sku: prod.sku,
      image: prod.image_url,
      price: itemPrice,
      quantity: qty,
      lineTotal,
      unitWeightKg,
    });
  }

  if (validatedItems.length === 0 || subtotal <= 0) {
    throw new OrderPricingError(400, 'Order subtotal must be greater than zero.');
  }

  return {
    validatedItems,
    subtotal,
    totalWeightKg: Math.max(0.5, totalWeightKg),
  };
}

/**
 * Computes authoritative shipping fee server-side from Shiprocket serviceability
 * (using the default active warehouse and calculated parcel weight) or the standard flat rate.
 * Never trusts client-supplied shipping_fee values.
 */
export async function calculateAuthoritativeShippingFee({
  queryable,
  deliveryPincode,
  totalWeightKg = 0.5,
  paymentMethod = 'Razorpay',
}) {
  const cleanDeliveryPin = String(deliveryPincode || '').trim().replace(/\D/g, '');
  if (!/^\d{6}$/.test(cleanDeliveryPin) || !shiprocketService.isConfigured()) {
    return DEFAULT_SHIPPING_FEE;
  }

  try {
    const { rows: warehouseRows } = await queryable.query(
      `SELECT postal_code
       FROM public.warehouse_locations
       WHERE is_default = TRUE AND is_active = TRUE
       LIMIT 1`
    );

    const pickupPincode = String(warehouseRows?.[0]?.postal_code || '').trim();
    if (!/^\d{6}$/.test(pickupPincode)) {
      return DEFAULT_SHIPPING_FEE;
    }

    const normalizedMethod = String(paymentMethod || '').trim().toLowerCase();
    const cod = normalizedMethod === 'cash on delivery' || normalizedMethod === 'cod' ? 1 : 0;
    const weight = Math.max(0.5, Number(totalWeightKg) || 0.5);
    const cacheKey = `${pickupPincode}:${cleanDeliveryPin}:${weight.toFixed(2)}:${cod}`;

    const cached = shippingRateCache.get(cacheKey);
    if (cached && Date.now() - cached.ts < SHIPPING_CACHE_TTL_MS) {
      return cached.fee;
    }

    const response = await shiprocketService.checkServiceability({
      pickupPincode,
      deliveryPincode: cleanDeliveryPin,
      weight,
      cod,
    });

    const couriers =
      response?.data?.available_courier_companies ||
      response?.available_courier_companies ||
      [];
    const estimates = shiprocketService.normalizeCourierEstimates(couriers);

    const validCharges = estimates
      .map((e) => e.shippingCharge)
      .filter((c) => typeof c === 'number' && Number.isFinite(c) && c > 0);

    if (validCharges.length === 0) {
      return DEFAULT_SHIPPING_FEE;
    }

    const lowestFee = round2(Math.min(...validCharges));
    shippingRateCache.set(cacheKey, { fee: lowestFee, ts: Date.now() });
    return lowestFee;
  } catch (err) {
    console.warn('[OrderPricingService] Shipping rate lookup fallback:', err.message);
    return DEFAULT_SHIPPING_FEE;
  }
}

export default {
  DEFAULT_SHIPPING_FEE,
  OrderPricingError,
  round2,
  clearShippingRateCache,
  extractDeliveryPincode,
  normalizeOrderItems,
  resolveValidatedOrderItems,
  calculateAuthoritativeShippingFee,
};
