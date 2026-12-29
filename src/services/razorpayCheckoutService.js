import crypto from 'crypto';
import db from '../config/db.js';
import { generateOrderNumber } from '../utils/orderNumberGenerator.js';
import { recordOrderPlaced } from './orderLifecycleService.js';
import { resolveOrderStatusId, dispatchOrderWhatsappMessage } from './orderStatusService.js';
import { upsertUserGst } from './userGstService.js';
import { recordUserConsent } from './consentService.js';
import { normalizeIndianPhone, isValidIndianPhone, isValidPincode, gstinError, isValidBusinessName } from '../utils/validators.js';
import {
  OrderPricingError,
  round2,
  extractDeliveryPincode,
  resolveValidatedOrderItems,
  calculateAuthoritativeShippingFee,
} from './orderPricingService.js';

/**
 * Razorpay checkout lifecycle
 * ---------------------------
 * 1. create-order: prices, shipping and customer details are validated ONCE and
 *    frozen into a `payment_checkouts` row keyed by the Razorpay order id.
 * 2. verify (browser) and webhook (Razorpay -> server) both call
 *    `finalizePaidCheckout`, which turns that frozen snapshot into an order.
 *
 * Once Razorpay has captured money we never reject the order: nothing is
 * re-priced, and a stock shortfall or amount mismatch creates the order
 * "On Hold" for an admin to fulfil or refund instead of dropping it.
 */

export const CHECKOUT_STATUS = {
  CREATED: 'CREATED',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
};

export const HOLD_ORDER_STATUS = 'On Hold';

let ensurePromise = null;
export function ensurePaymentCheckoutsTable() {
  if (!ensurePromise) {
    ensurePromise = db
      .query(`
        CREATE TABLE IF NOT EXISTS payment_checkouts (
          id SERIAL PRIMARY KEY,
          razorpay_order_id VARCHAR(100) NOT NULL UNIQUE,
          user_id UUID REFERENCES users(id) ON DELETE SET NULL,
          status VARCHAR(30) NOT NULL DEFAULT 'CREATED',
          items JSONB NOT NULL,
          order_data JSONB NOT NULL,
          subtotal NUMERIC(12,2) NOT NULL,
          shipping_fee NUMERIC(12,2) NOT NULL,
          tax NUMERIC(12,2) NOT NULL DEFAULT 0,
          total_amount NUMERIC(12,2) NOT NULL,
          amount_paise BIGINT NOT NULL,
          is_legacy BOOLEAN NOT NULL DEFAULT FALSE,
          order_id INTEGER REFERENCES orders(id) ON DELETE SET NULL,
          razorpay_payment_id VARCHAR(100),
          failure_reason TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_payment_checkouts_status ON payment_checkouts(status);
        CREATE INDEX IF NOT EXISTS idx_payment_checkouts_user_id ON payment_checkouts(user_id);
      `)
      .catch((err) => {
        ensurePromise = null;
        throw err;
      });
  }
  return ensurePromise;
}

/**
 * Runs an optional statement inside a SAVEPOINT so that its failure does not
 * abort the surrounding transaction (a caught error inside a Postgres
 * transaction otherwise turns the final COMMIT into a silent ROLLBACK).
 */
export async function withSavepoint(client, name, fn) {
  await client.query(`SAVEPOINT ${name}`);
  try {
    const result = await fn();
    await client.query(`RELEASE SAVEPOINT ${name}`);
    return result;
  } catch (err) {
    await client.query(`ROLLBACK TO SAVEPOINT ${name}`).catch(() => {});
    console.warn(`[Checkout] Optional step "${name}" skipped:`, err.message);
    return undefined;
  }
}

/**
 * Upsert into `payments`. The ON CONFLICT target carries the same predicate as
 * the partial unique index `uq_payments_order_provider`; Postgres also infers a
 * plain UNIQUE (order_id, provider, provider_order_id) constraint from it, so
 * this works on both schema variants in use.
 */
export const PAYMENT_UPSERT_CONFLICT =
  'ON CONFLICT (order_id, provider, provider_order_id) WHERE provider_order_id IS NOT NULL';

/**
 * Normalise customer / shipping / GST details from a checkout payload and
 * validate that a complete delivery address is present.
 */
export function normalizeOrderData(src = {}, user = null) {
  const shipping = src.shipping_address || {};
  const firstName = String(
    src.firstName || shipping.first_name || shipping.firstName || user?.first_name || user?.firstName || 'Customer'
  ).trim();
  const lastName = String(
    src.lastName || shipping.last_name || shipping.lastName || user?.last_name || user?.lastName || ''
  ).trim();
  const email = String(src.email || shipping.email || user?.email || '').trim().toLowerCase();
  const phone = normalizeIndianPhone(src.phone || shipping.phone || user?.phone || '');
  const address = String(src.address || shipping.address_line_1 || shipping.address || '').trim();
  const city = String(src.city || shipping.city || '').trim();
  const state = String(src.state || shipping.state || '').trim();
  const zip = String(src.zip || shipping.postal_code || shipping.zip || '').trim();
  const country = String(src.country || shipping.country || 'India').trim() || 'India';

  if (!address || !city || !zip || address.toLowerCase() === 'primary delivery address' || address.length < 5) {
    throw new OrderPricingError(
      400,
      'A complete delivery address (street address, city, and postal code) is required.'
    );
  }
  if (!email) {
    throw new OrderPricingError(400, 'An email address is required to place an order.');
  }

  if (!isValidIndianPhone(phone)) {
    throw new OrderPricingError(400, 'A valid 10-digit mobile number is required for delivery.');
  }
  if (!isValidPincode(zip)) {
    throw new OrderPricingError(400, 'A valid 6-digit delivery PIN code is required.');
  }

  const requiresGstInvoice = Boolean(src.requires_gst_invoice || src.requiresGstInvoice);
  const customerGstin =
    requiresGstInvoice && src.customer_gstin ? String(src.customer_gstin).trim().toUpperCase() : null;
  if (requiresGstInvoice) {
    const gErr = gstinError(customerGstin);
    if (gErr) throw new OrderPricingError(400, gErr);
    if (!isValidBusinessName(src.billing_business_name)) {
      throw new OrderPricingError(400, 'Enter the legal business name registered for this GSTIN.');
    }
  }

  return {
    firstName,
    lastName,
    email,
    phone,
    address,
    city,
    state,
    zip,
    country,
    notes: src.notes ? String(src.notes).trim() : null,
    paymentMethod: String(src.paymentMethod || src.payment_method || 'Razorpay').trim(),
    requiresGstInvoice,
    customerGstin,
    billingBusinessName:
      requiresGstInvoice && src.billing_business_name ? String(src.billing_business_name).trim() : null,
    tradeName: requiresGstInvoice && src.trade_name ? String(src.trade_name).trim() : null,
    billingAddress: requiresGstInvoice && src.billing_address ? src.billing_address : null,
    placeOfSupply:
      customerGstin && customerGstin.length >= 2
        ? customerGstin.slice(0, 2)
        : src.place_of_supply_state_code || null,
    billingAddressId: src.billing_address_id || null,
  };
}

/**
 * Validates items against the DB and computes the authoritative amount that
 * the Razorpay order will be created for.
 */
export async function priceCheckout(queryable, rawItems, orderData) {
  const { validatedItems, subtotal, totalWeightKg } = await resolveValidatedOrderItems(
    queryable,
    rawItems,
    { lockForUpdate: false, checkStock: true, deductStock: false }
  );
  const shippingFee = await calculateAuthoritativeShippingFee({
    queryable,
    deliveryPincode: extractDeliveryPincode({ zip: orderData.zip }),
    totalWeightKg,
    paymentMethod: 'Razorpay',
  });
  const tax = 0.0;
  const totalAmount = round2(subtotal + shippingFee + tax);
  return {
    items: validatedItems.map(({ unitWeightKg, ...rest }) => rest),
    subtotal,
    shippingFee,
    tax,
    totalAmount,
    amountPaise: Math.round(totalAmount * 100),
  };
}

export async function saveCheckout({ razorpayOrderId, userId, pricing, orderData, isLegacy = false }, queryable = db) {
  await ensurePaymentCheckoutsTable();
  await queryable.query(
    `INSERT INTO payment_checkouts (
      razorpay_order_id, user_id, status, items, order_data,
      subtotal, shipping_fee, tax, total_amount, amount_paise, is_legacy
    ) VALUES ($1, $2, 'CREATED', $3, $4, $5, $6, $7, $8, $9, $10)
    ON CONFLICT (razorpay_order_id) DO NOTHING`,
    [
      razorpayOrderId,
      userId || null,
      JSON.stringify(pricing.items),
      JSON.stringify(orderData),
      pricing.subtotal,
      pricing.shippingFee,
      pricing.tax,
      pricing.totalAmount,
      pricing.amountPaise,
      isLegacy,
    ]
  );
}

function razorpayAuthHeader() {
  const keyId = process.env.RAZORPAY_KEY_ID;
  const keySecret = process.env.RAZORPAY_KEY_SECRET;
  if (!keyId || !keySecret) return null;
  return `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`;
}

export async function createRazorpayGatewayOrder({ amountPaise, notes }) {
  const auth = razorpayAuthHeader();
  if (!auth) {
    const err = new Error('Razorpay keys (RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET) are not configured.');
    err.statusCode = 500;
    throw err;
  }
  const res = await fetch('https://api.razorpay.com/v1/orders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: auth },
    body: JSON.stringify({
      amount: amountPaise,
      currency: 'INR',
      receipt: `rcpt_${Date.now()}_${crypto.randomInt(1000, 10000)}`,
      notes,
    }),
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.id) {
    const err = new Error(data?.error?.description || 'Failed to initialize payment gateway order.');
    err.statusCode = res.status >= 400 && res.status < 500 ? 400 : 502;
    err.gatewayError = data?.error;
    throw err;
  }
  return data;
}

export async function fetchRazorpayPayment(paymentId) {
  const auth = razorpayAuthHeader();
  if (!auth) {
    const err = new Error('Razorpay keys are not configured.');
    err.statusCode = 500;
    throw err;
  }
  const res = await fetch(`https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}`, {
    headers: { Authorization: auth },
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) {
    const err = new Error(data?.error?.description || 'Unable to verify payment with Razorpay.');
    err.statusCode = res.status === 400 || res.status === 404 ? 400 : 502;
    throw err;
  }
  return data;
}

export function verifyCheckoutSignature(orderId, paymentId, signature) {
  const secret = process.env.RAZORPAY_KEY_SECRET;
  if (!secret) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${orderId}|${paymentId}`).digest('hex');
  return safeEqualHex(expected, signature);
}

export function verifyWebhookSignature(rawBody, signature, secret = process.env.RAZORPAY_WEBHOOK_SECRET) {
  if (!secret || !rawBody || typeof signature !== 'string') return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  return safeEqualHex(expected, signature.trim());
}

function safeEqualHex(expected, received) {
  const a = Buffer.from(String(expected), 'utf-8');
  const b = Buffer.from(String(received || ''), 'utf-8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function existingOrderResponse(row, paymentId) {
  return {
    id: row.id,
    orderNumber: row.order_number,
    totalAmount: parseFloat(row.total_amount || 0),
    status: row.status,
    statusId: row.status_id ?? null,
    paymentStatus: row.payment_status,
    paymentMethod: 'Razorpay',
    razorpayPaymentId: paymentId,
    createdAt: row.created_at,
  };
}

/**
 * Turns a captured Razorpay payment into an order, exactly once.
 *
 * @param {object} args
 * @param {object} args.payment        Razorpay payment entity (must be status "captured")
 * @param {string} [args.signature]    checkout signature (browser flow only)
 * @param {object} [args.fallbackOrderData] client order payload, used only when no
 *                                     checkout snapshot exists (orders created before
 *                                     snapshots were introduced)
 * @param {object} [args.user]         authenticated user, if any
 * @returns {Promise<{isDuplicate: boolean, order: object, payment?: object, onHold?: boolean, holdReasons?: string[], email?: object}>}
 */
export async function finalizePaidCheckout({ payment, signature = null, fallbackOrderData = null, user = null }) {
  await ensurePaymentCheckoutsTable();

  const razorpayOrderId = payment.order_id;
  const razorpayPaymentId = payment.id;
  const paidPaise = Number(payment.amount);

  // Legacy path: payment started before snapshots existed. Build the snapshot
  // now from the client payload so the paid order is still recorded.
  const { rows: snapRows } = await db.query(
    'SELECT id FROM payment_checkouts WHERE razorpay_order_id = $1',
    [razorpayOrderId]
  );
  if (snapRows.length === 0) {
    // A payment that was already finalised by the pre-snapshot code has a
    // payments row; never create a second order for it.
    const { rows: priorRows } = await db.query(
      `SELECT o.id, o.order_number, o.total_amount,
              COALESCE(osm.status_name, o.status::text) AS status, o.status AS status_id,
              o.payment_status, o.created_at
       FROM payments p
       JOIN orders o ON o.id = p.order_id
       LEFT JOIN public.order_status_masters osm ON osm.id = o.status
       WHERE p.provider_order_id = $1 OR p.provider_payment_id = $2
       LIMIT 1`,
      [razorpayOrderId, razorpayPaymentId]
    );
    if (priorRows.length > 0) {
      return { isDuplicate: true, order: existingOrderResponse(priorRows[0], razorpayPaymentId) };
    }
    if (!fallbackOrderData) {
      const err = new Error(
        `No checkout snapshot or order data for Razorpay order ${razorpayOrderId}; manual reconciliation required.`
      );
      err.statusCode = 404;
      err.code = 'CHECKOUT_NOT_FOUND';
      throw err;
    }
    const orderData = normalizeOrderData(fallbackOrderData, user);
    let pricing;
    try {
      pricing = await priceCheckout(db, fallbackOrderData.items, orderData);
    } catch (err) {
      if (!(err instanceof OrderPricingError)) throw err;
      // Items can't be fully validated (e.g. now out of stock). Price the
      // snapshot without the stock check so the paid order is still recorded.
      const { validatedItems, subtotal } = await resolveValidatedOrderItems(db, fallbackOrderData.items, {
        checkStock: false,
      });
      const shippingFee = round2(Math.max(0, paidPaise / 100 - subtotal));
      pricing = {
        items: validatedItems.map(({ unitWeightKg, ...rest }) => rest),
        subtotal,
        shippingFee,
        tax: 0,
        totalAmount: round2(subtotal + shippingFee),
        amountPaise: Math.round((subtotal + shippingFee) * 100),
      };
    }
    await saveCheckout({
      razorpayOrderId,
      userId: user?.id || null,
      pricing,
      orderData,
      isLegacy: true,
    });
  }

  const client = await db.pool.connect();
  let inTx = false;
  try {
    await client.query('BEGIN');
    inTx = true;

    // Row lock serialises concurrent verify + webhook calls for the same payment.
    const { rows } = await client.query(
      'SELECT * FROM payment_checkouts WHERE razorpay_order_id = $1 FOR UPDATE',
      [razorpayOrderId]
    );
    const checkout = rows[0];

    if (checkout.status === CHECKOUT_STATUS.COMPLETED && checkout.order_id) {
      const { rows: orderRows } = await client.query(
        `SELECT o.id, o.order_number, o.total_amount,
                COALESCE(osm.status_name, o.status::text) AS status, o.status AS status_id,
                o.payment_status, o.created_at
         FROM orders o
         LEFT JOIN public.order_status_masters osm ON osm.id = o.status
         WHERE o.id = $1`,
        [checkout.order_id]
      );
      await client.query('COMMIT');
      inTx = false;
      return { isDuplicate: true, order: existingOrderResponse(orderRows[0] || { id: checkout.order_id }, razorpayPaymentId) };
    }

    const orderData = checkout.order_data;
    const items = checkout.items;
    const holdReasons = [];

    if (checkout.is_legacy) {
      holdReasons.push('Created from a payment started before checkout snapshots; verify items and amount.');
    }
    if (!Number.isFinite(paidPaise) || paidPaise !== Number(checkout.amount_paise)) {
      holdReasons.push(
        `Amount mismatch: Razorpay captured ₹${(paidPaise / 100).toFixed(2)}, checkout total ₹${Number(checkout.total_amount).toFixed(2)}.`
      );
    }

    // Lock products in id order (deadlock-safe) and deduct stock. We deduct the
    // full quantity even on a shortfall so that a later admin "Cancelled"
    // (which adds the quantities back) leaves stock correct.
    const sortedItems = [...items].sort((a, b) => Number(a.productId) - Number(b.productId));
    for (const item of sortedItems) {
      const { rows: prodRows } = await client.query(
        'SELECT id, name, stock, status FROM products WHERE id = $1 FOR UPDATE',
        [item.productId]
      );
      const prod = prodRows[0];
      if (!prod) {
        holdReasons.push(`Product #${item.productId} ("${item.name}") no longer exists.`);
        continue;
      }
      if (prod.status !== 1) {
        holdReasons.push(`Product "${prod.name}" is no longer active.`);
      }
      const stock = parseInt(prod.stock || 0, 10);
      if (stock < item.quantity) {
        holdReasons.push(`Stock shortfall for "${prod.name}": ordered ${item.quantity}, available ${stock}.`);
      }
      await client.query('UPDATE products SET stock = stock - $1, updated_at = NOW() WHERE id = $2', [
        item.quantity,
        prod.id,
      ]);
    }

    const onHold = holdReasons.length > 0;
    let userId = checkout.user_id || null;
    if (!userId && orderData.email) {
      const { rows: userRows } = await client.query('SELECT id FROM users WHERE LOWER(email) = LOWER($1)', [
        orderData.email,
      ]);
      userId = userRows[0]?.id || null;
    }

    const orderNumber = await generateOrderNumber(client);
    const customerName = `${orderData.firstName} ${orderData.lastName || ''}`.trim();
    const notes = [orderData.notes, onHold ? `[ON HOLD] ${holdReasons.join(' ')}` : null]
      .filter(Boolean)
      .join('\n') || null;
    const invoiceNumber = orderData.requiresGstInvoice
      ? `INV-${Date.now().toString().slice(-6)}-${crypto.randomInt(1000, 10000)}`
      : null;

    const initialStatusName = onHold ? HOLD_ORDER_STATUS : 'Processing';
    const initialStatusId = await resolveOrderStatusId(initialStatusName, client);

    const { rows: orderRows } = await client.query(
      `INSERT INTO orders (
        order_number, user_id, customer_name, customer_email, customer_phone,
        shipping_address, shipping_city, shipping_state, shipping_postal_code, shipping_country,
        subtotal, shipping_fee, tax, total_amount,
        status, payment_status, payment_method, notes,
        razorpay_order_id, razorpay_payment_id, razorpay_signature,
        requires_gst_invoice, customer_gstin, billing_business_name, billing_address,
        place_of_supply_state_code, invoice_number, invoice_date, idempotency_key,
        created_at, updated_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
        $15, 'Paid', 'Razorpay', $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27,
        NOW(), NOW()
      ) RETURNING id, order_number, total_amount, status, payment_status, created_at`,
      [
        orderNumber,
        userId,
        customerName,
        orderData.email,
        orderData.phone || null,
        orderData.address,
        orderData.city,
        orderData.state || '',
        orderData.zip,
        orderData.country || 'India',
        checkout.subtotal,
        checkout.shipping_fee,
        checkout.tax,
        // Record what the customer actually paid.
        Number.isFinite(paidPaise) ? round2(paidPaise / 100) : checkout.total_amount,
        initialStatusId,
        notes,
        razorpayOrderId,
        razorpayPaymentId,
        signature,
        orderData.requiresGstInvoice,
        orderData.customerGstin,
        orderData.billingBusinessName,
        orderData.billingAddress ? JSON.stringify(orderData.billingAddress) : null,
        orderData.placeOfSupply,
        invoiceNumber,
        invoiceNumber ? new Date() : null,
        razorpayOrderId,
      ]
    );
    const createdOrder = orderRows[0];

    for (const item of items) {
      await client.query(
        `INSERT INTO order_items (
          order_id, product_id, product_name, product_sku, product_image,
          price, quantity, total_price, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())`,
        [createdOrder.id, item.productId, item.name, item.sku, item.image, item.price, item.quantity, item.lineTotal]
      );
    }

    // The payment row is required: if it fails, the whole order rolls back and
    // the caller (browser retry / webhook retry) tries again.
    const { rows: paymentRows } = await client.query(
      `INSERT INTO payments (
        order_id, provider, provider_order_id, provider_payment_id, amount,
        currency, status, payment_method, failure_reason, created_at, updated_at
      ) VALUES ($1, 'razorpay', $2, $3, $4, 'INR', 'SUCCESS', $5, NULL, NOW(), NOW())
      ${PAYMENT_UPSERT_CONFLICT}
      DO UPDATE SET
        provider_payment_id = EXCLUDED.provider_payment_id,
        status = EXCLUDED.status,
        payment_method = EXCLUDED.payment_method,
        updated_at = NOW()
      RETURNING id, order_id, provider, provider_order_id, provider_payment_id, amount, currency, status, payment_method, created_at`,
      [createdOrder.id, razorpayOrderId, razorpayPaymentId, paidPaise, payment.method || 'Razorpay']
    );

    await withSavepoint(client, 'sp_order_history', () =>
      recordOrderPlaced(client, {
        orderId: createdOrder.id,
        status: initialStatusName,
        paymentStatus: 'Paid',
        source: 'razorpay',
        note: onHold ? `On hold: ${holdReasons.join(' ')}` : `Razorpay payment ${razorpayPaymentId}`,
      })
    );

    if (userId && orderData.phone) {
      await withSavepoint(client, 'sp_user_phone', () =>
        client.query(
          `UPDATE users SET phone = $1, updated_at = NOW() WHERE id = $2 AND (phone IS NULL OR phone = '')`,
          [orderData.phone, userId]
        )
      );
    }

    if (userId && orderData.customerGstin && orderData.billingBusinessName) {
      await withSavepoint(client, 'sp_gst_upsert', () =>
        upsertUserGst(client, userId, {
          gstin: orderData.customerGstin,
          legal_business_name: orderData.billingBusinessName,
          trade_name: orderData.tradeName,
          billing_address_id: orderData.billingAddressId,
        })
      );
    }

    await client.query(
      `UPDATE payment_checkouts
       SET status = 'COMPLETED', order_id = $1, razorpay_payment_id = $2, failure_reason = NULL, updated_at = NOW()
       WHERE id = $3`,
      [createdOrder.id, razorpayPaymentId, checkout.id]
    );

    await client.query('COMMIT');
    inTx = false;

    // Log DPDP Act, 2023 checkout consent audit record for Razorpay order
    try {
      await recordUserConsent({
        userId,
        email: orderData.email,
        purpose: 'ORDER_CHECKOUT',
      });
    } catch (consentErr) {
      console.warn('[DPDP Consent] Failed to record Razorpay checkout consent:', consentErr.message);
    }

    dispatchOrderWhatsappMessage(
      {
        id: createdOrder.id,
        order_number: createdOrder.order_number,
        customer_name: customerName,
        customer_phone: orderData.phone || null,
        total_amount: createdOrder.total_amount,
        status: initialStatusName,
      },
      initialStatusId
    ).catch(() => {});

    if (onHold) {
      console.warn(
        `[Checkout] Order ${createdOrder.order_number} placed ON HOLD (Razorpay ${razorpayPaymentId}): ${holdReasons.join(' ')}`
      );
    }

    return {
      isDuplicate: false,
      onHold,
      holdReasons,
      order: {
        id: createdOrder.id,
        orderNumber: createdOrder.order_number,
        totalAmount: parseFloat(createdOrder.total_amount),
        status: initialStatusName,
        statusId: createdOrder.status,
        paymentStatus: createdOrder.payment_status,
        paymentMethod: 'Razorpay',
        razorpayPaymentId,
        paymentId: paymentRows[0]?.id,
        createdAt: createdOrder.created_at,
        itemCount: items.reduce((acc, it) => acc + Number(it.quantity || 0), 0),
        items,
      },
      payment: paymentRows[0],
      email: {
        email: orderData.email,
        customerName: customerName || 'Valued Customer',
        orderNumber: createdOrder.order_number,
        items,
        totalAmount: parseFloat(createdOrder.total_amount),
        subtotal: Number(checkout.subtotal),
        shippingFee: Number(checkout.shipping_fee),
        tax: Number(checkout.tax),
        paymentMethod: 'Razorpay',
        paymentStatus: 'Paid',
        shippingAddress: orderData.address,
        shippingCity: orderData.city,
        shippingState: orderData.state,
        shippingPostalCode: orderData.zip,
        shippingCountry: orderData.country,
        createdAt: createdOrder.created_at,
      },
    };
  } catch (err) {
    if (inTx) await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Marks an unfinished checkout as failed (never touches completed ones). */
export async function markCheckoutFailed(razorpayOrderId, reason, { paymentId = null } = {}) {
  await ensurePaymentCheckoutsTable();
  const { rows } = await db.query(
    `UPDATE payment_checkouts
     SET status = 'FAILED',
         failure_reason = LEFT($2, 500),
         razorpay_payment_id = COALESCE($3, razorpay_payment_id),
         updated_at = NOW()
     WHERE razorpay_order_id = $1 AND status = 'CREATED'
     RETURNING id`,
    [razorpayOrderId, reason || 'Payment failed', paymentId]
  );
  return rows.length > 0;
}

export default {
  CHECKOUT_STATUS,
  HOLD_ORDER_STATUS,
  ensurePaymentCheckoutsTable,
  withSavepoint,
  normalizeOrderData,
  priceCheckout,
  saveCheckout,
  createRazorpayGatewayOrder,
  fetchRazorpayPayment,
  verifyCheckoutSignature,
  verifyWebhookSignature,
  finalizePaidCheckout,
  markCheckoutFailed,
};
