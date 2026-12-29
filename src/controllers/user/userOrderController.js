import db from '../../config/db.js';
import { generateOrderNumber, getFiscalYearCode } from '../../utils/orderNumberGenerator.js';
import emailService from '../../services/emailService.js';
import {
  OrderPricingError,
  round2,
  extractDeliveryPincode,
  resolveValidatedOrderItems,
  calculateAuthoritativeShippingFee,
} from '../../services/orderPricingService.js';
import { withSavepoint, PAYMENT_UPSERT_CONFLICT } from '../../services/razorpayCheckoutService.js';
import { upsertUserGst } from '../../services/userGstService.js';
import { recordOrderPlaced, ORDER_STATUS } from '../../services/orderLifecycleService.js';
import { resolveOrderStatusId, dispatchOrderWhatsappMessage } from '../../services/orderStatusService.js';
import { normalizeIndianPhone, isValidIndianPhone, isValidPincode, gstinError, isValidBusinessName } from '../../utils/validators.js';
import { ensureLogisticsSchema } from '../../services/logisticsSchema.js';
import { recordUserConsent } from '../../services/consentService.js';

// Auto-migrate Razorpay & Delivery Date columns on orders table, and legacy order numbers
async function ensureOrderColumns() {
  try {
    await db.query(`
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES users(id) ON DELETE SET NULL;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS razorpay_order_id VARCHAR(255);
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS razorpay_payment_id VARCHAR(255);
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS razorpay_signature TEXT;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_date TIMESTAMPTZ;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(64) UNIQUE;
      UPDATE orders o
      SET delivery_date = o.updated_at
      FROM public.order_status_masters osm
      WHERE osm.id = o.status
        AND LOWER(osm.status_name) = 'delivered'
        AND o.delivery_date IS NULL;
      UPDATE orders o
      SET user_id = u.id
      FROM users u
      WHERE o.user_id IS NULL
        AND LOWER(o.customer_email) = LOWER(u.email);
    `);

    // Auto-migrate existing orders to MSM format e.g. MSM26271001
    const { rows: legacyOrders } = await db.query(`
      SELECT id, order_number, created_at 
      FROM orders 
      ORDER BY id ASC
    `);
    let orderSeq = 1001;
    for (const ord of legacyOrders) {
      if (!ord.order_number || !ord.order_number.startsWith('MSM')) {
        const fy = getFiscalYearCode(ord.created_at || new Date());
        const newNum = `MSM${fy}${orderSeq}`;
        await db.query('UPDATE orders SET order_number = $1 WHERE id = $2', [newNum, ord.id]);
        orderSeq++;
      } else {
        const match = ord.order_number.match(/^MSM\d{4}(\d+)$/);
        if (match) {
          const num = parseInt(match[1], 10);
          if (num >= orderSeq) orderSeq = num + 1;
        }
      }
    }
  } catch (err) {
    console.error('Error ensuring columns on orders table:', err.message);
  }
}
ensureOrderColumns();

// Customer Place Order Controller (Transactional SQL)
export const placeOrder = async (req, res) => {
  let client;
  let transactionStarted = false;

  try {
    client = await db.pool.connect();
    const idempotencyKey =
      req.headers['x-idempotency-key'] ||
      req.body.idempotency_key ||
      req.body.idempotencyKey ||
      null;

    // Idempotency check: If this exact request was already processed, return the existing order
    if (idempotencyKey) {
      const existingRes = await client.query(
        `SELECT 
          o.id,
          o.order_number AS "orderNumber",
          o.total_amount AS "totalAmount",
          COALESCE(osm.status_name, o.status::text) AS status,
          o.status AS "statusId",
          o.payment_status AS "paymentStatus",
          o.payment_method AS "paymentMethod",
          o.created_at AS "createdAt",
          COALESCE(
            json_agg(
              json_build_object(
                'productId', oi.product_id,
                'name', oi.product_name,
                'sku', oi.product_sku,
                'image', oi.product_image,
                'price', oi.price,
                'quantity', oi.quantity,
                'totalPrice', oi.total_price
              )
            ) FILTER (WHERE oi.id IS NOT NULL),
            '[]'
          ) AS items
        FROM orders o
        LEFT JOIN public.order_status_masters osm ON osm.id = o.status
        LEFT JOIN order_items oi ON o.id = oi.order_id
        WHERE o.idempotency_key = $1
        GROUP BY o.id, osm.status_name`,
        [idempotencyKey]
      );

      if (existingRes.rows.length > 0) {
        const existingOrder = existingRes.rows[0];
        return res.status(200).json({
          success: true,
          message: 'Order already placed (idempotent replay).',
          isDuplicate: true,
          idempotentReplay: true,
          order: {
            ...existingOrder,
            totalAmount: parseFloat(existingOrder.totalAmount || 0),
          },
        });
      }
    }

    const shipping = req.body.shipping_address || {};
    const finalFirstName = req.body.firstName || shipping.first_name || shipping.firstName || req.user?.first_name || req.user?.firstName || 'Customer';
    const finalLastName = req.body.lastName || shipping.last_name || shipping.lastName || req.user?.last_name || req.user?.lastName || '';
    const finalEmail = req.body.email || shipping.email || req.user?.email;
    const finalPhone = normalizeIndianPhone(req.body.phone || shipping.phone || req.user?.phone || '');
    const finalAddress = req.body.address || shipping.address_line_1 || shipping.address || '';
    const finalCity = req.body.city || shipping.city || '';
    const finalState = req.body.state || shipping.state || '';
    const finalZip = req.body.zip || shipping.postal_code || shipping.zip || '';
    const finalCountry = req.body.country || shipping.country || 'India';
    const finalPaymentMethod = req.body.paymentMethod || req.body.payment_method || 'Credit Card';
    const items = req.body.items;
    const notes = req.body.notes;

    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, message: 'Order must contain at least one item.' });
    }

    const isInvalidAddress =
      !finalAddress ||
      !finalCity ||
      !finalZip ||
      finalAddress.trim().toLowerCase() === 'primary delivery address' ||
      finalAddress.trim().length < 5;

    if (!finalEmail || !finalFirstName || isInvalidAddress) {
      return res.status(400).json({
        success: false,
        message: 'A complete delivery address (street address, city, and postal code) is required.',
      });
    }

    if (!isValidIndianPhone(finalPhone)) {
      return res.status(400).json({ success: false, message: 'A valid 10-digit mobile number is required for delivery.' });
    }
    if (!isValidPincode(String(finalZip).trim())) {
      return res.status(400).json({ success: false, message: 'A valid 6-digit delivery PIN code is required.' });
    }
    if (req.body.requires_gst_invoice || req.body.requiresGstInvoice) {
      const gErr = gstinError(req.body.customer_gstin);
      if (gErr) return res.status(400).json({ success: false, message: gErr });
      if (!isValidBusinessName(req.body.billing_business_name)) {
        return res.status(400).json({ success: false, message: 'Enter the legal business name registered for this GSTIN.' });
      }
    }

    // Ensure logistics lifecycle tables/columns exist before starting the transaction
    // (avoid running DDL inside the order transaction where it could deadlock).
    await ensureLogisticsSchema();

    // Compute authoritative shipping fee server-side before opening DB write locks
    const precheck = await resolveValidatedOrderItems(db, items, {
      lockForUpdate: false,
      checkStock: true,
      deductStock: false,
    });
    const deliveryPincode = extractDeliveryPincode({ ...req.body, zip: finalZip });
    const shippingFee = await calculateAuthoritativeShippingFee({
      queryable: db,
      deliveryPincode,
      totalWeightKg: precheck.totalWeightKg,
      paymentMethod: finalPaymentMethod,
    });

    await client.query('BEGIN');
    transactionStarted = true;

    // 1. Lock products, validate stock, and calculate verified totals from database
    const { validatedItems: rawValidatedItems, subtotal } = await resolveValidatedOrderItems(
      client,
      items,
      {
        lockForUpdate: true,
        checkStock: true,
        deductStock: true,
      }
    );

    const validatedItems = rawValidatedItems.map(({ unitWeightKg, ...rest }) => rest);
    const tax = 0.00;
    const totalAmount = round2(subtotal + shippingFee + tax);

    // Generate unique order number e.g. MSM26271001
    const orderNumber = await generateOrderNumber(client);

    const customerName = `${finalFirstName.trim()} ${(finalLastName || '').trim()}`.trim();
    const customerEmail = String(finalEmail).trim().toLowerCase();
    const customerPhone = finalPhone ? String(finalPhone).trim() : null;
    let userId = req.user?.customerId || req.user?.id || null;
    if (!userId && customerEmail) {
      try {
        const userLookup = await client.query('SELECT id FROM users WHERE LOWER(email) = LOWER($1)', [customerEmail]);
        if (userLookup.rows.length > 0) {
          userId = userLookup.rows[0].id;
        }
      } catch (e) {
        console.error('Error looking up user by email in placeOrder:', e);
      }
    }
    if (userId && customerPhone) {
      await withSavepoint(client, 'sp_user_phone', () =>
        client.query(
          `UPDATE users SET phone = $1, updated_at = NOW() WHERE id = $2 AND (phone IS NULL OR phone = '')`,
          [customerPhone, userId]
        )
      );
    }

    // 2. Insert into orders table
    const orderInsertSql = `
      INSERT INTO orders (
        order_number,
        user_id,
        customer_name,
        customer_email,
        customer_phone,
        shipping_address,
        shipping_city,
        shipping_state,
        shipping_postal_code,
        shipping_country,
        subtotal,
        shipping_fee,
        tax,
        total_amount,
        status,
        payment_status,
        payment_method,
        notes,
        razorpay_order_id,
        razorpay_payment_id,
        razorpay_signature,
        requires_gst_invoice,
        customer_gstin,
        billing_business_name,
        billing_address,
        place_of_supply_state_code,
        invoice_number,
        invoice_date,
        delivery_date,
        idempotency_key,
        created_at,
        updated_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
        $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26,
        $27, $28, $29, $30, NOW(), NOW()
      ) RETURNING id, order_number, total_amount, status, payment_status, requires_gst_invoice, customer_gstin, billing_business_name, invoice_number, invoice_date, delivery_date, idempotency_key, created_at;
    `;

    // Enforce server-side authoritative status (never trust client-supplied status or payment status)
    // Every new order enters the lifecycle at Processing; logistics can only approve
    // it for packing once payment_status is Paid.
    const finalStatus = ORDER_STATUS.PROCESSING;
    const finalStatusId = await resolveOrderStatusId(finalStatus, client);
    const finalPaymentStatus = 'Pending';
    const rzpOrderId = null;
    const rzpPaymentId = null;
    const rzpSignature = null;

    const requiresGstInvoice = Boolean(req.body.requires_gst_invoice || req.body.requiresGstInvoice);
    const customerGstin = requiresGstInvoice && req.body.customer_gstin ? String(req.body.customer_gstin).trim().toUpperCase() : null;
    const billingBusinessName = requiresGstInvoice && req.body.billing_business_name ? String(req.body.billing_business_name).trim() : null;
    const tradeName = requiresGstInvoice && req.body.trade_name ? String(req.body.trade_name).trim() : null;
    const billingAddress = requiresGstInvoice && req.body.billing_address ? req.body.billing_address : null;
    const placeOfSupply = customerGstin && customerGstin.length >= 2 ? customerGstin.slice(0, 2) : (req.body.place_of_supply_state_code || null);
    const invoiceNumber = requiresGstInvoice ? `INV-${Date.now().toString().slice(-6)}-${Math.floor(1000 + Math.random() * 9000)}` : null;
    const invoiceDate = requiresGstInvoice ? new Date() : null;
    const deliveryDate = String(finalStatus).trim().toLowerCase() === 'delivered' ? new Date() : (req.body.delivery_date ? new Date(req.body.delivery_date) : null);

    const orderValues = [
      orderNumber,
      userId,
      customerName,
      customerEmail,
      customerPhone,
      String(finalAddress).trim(),
      String(finalCity).trim(),
      finalState ? String(finalState).trim() : '',
      String(finalZip).trim(),
      finalCountry ? String(finalCountry).trim() : 'India',
      subtotal,
      shippingFee,
      tax,
      totalAmount,
      finalStatusId,
      finalPaymentStatus,
      String(finalPaymentMethod).trim(),
      notes ? String(notes).trim() : null,
      rzpOrderId,
      rzpPaymentId,
      rzpSignature,
      requiresGstInvoice,
      customerGstin,
      billingBusinessName,
      billingAddress ? JSON.stringify(billingAddress) : null,
      placeOfSupply,
      invoiceNumber,
      invoiceDate,
      deliveryDate,
      idempotencyKey ? String(idempotencyKey).trim() : null,
    ];

    const orderResult = await client.query(orderInsertSql, orderValues);
    const createdOrder = orderResult.rows[0];

    // If customer provided GST profile and is logged in, save it to their GST numbers
    if (userId && customerGstin && billingBusinessName) {
      await withSavepoint(client, 'sp_gst_upsert', () =>
        upsertUserGst(client, userId, {
          gstin: customerGstin,
          legal_business_name: billingBusinessName,
          trade_name: tradeName,
          billing_address_id: req.body.billing_address_id || null,
        })
      );
    }

    await withSavepoint(client, 'sp_order_history', () =>
      recordOrderPlaced(client, {
        orderId: createdOrder.id,
        status: finalStatus,
        paymentStatus: finalPaymentStatus,
        source: 'checkout',
        note: `Payment method: ${String(finalPaymentMethod).trim()}`,
      })
    );

    // 3. Insert order items
    for (const item of validatedItems) {
      await client.query(
        `INSERT INTO order_items (
          order_id,
          product_id,
          product_name,
          product_sku,
          product_image,
          price,
          quantity,
          total_price,
          created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())`,
        [
          createdOrder.id,
          item.productId,
          item.name,
          item.sku,
          item.image,
          item.price,
          item.quantity,
          item.lineTotal,
        ]
      );
    }

    // Insert payment record into payments table if online payment or provider IDs exist
    if (rzpOrderId || rzpPaymentId || finalPaymentMethod === 'Razorpay') {
      await withSavepoint(client, 'sp_pending_payment', async () => {
        const paymentStatus = finalPaymentStatus === 'Paid' ? 'SUCCESS' : 'PENDING';
        const amountInPaise = Math.round(totalAmount * 100);
        await client.query(
          `INSERT INTO payments (
            order_id,
            provider,
            provider_order_id,
            provider_payment_id,
            amount,
            currency,
            status,
            payment_method,
            failure_reason,
            created_at,
            updated_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW(), NOW())
          ${PAYMENT_UPSERT_CONFLICT}
          DO UPDATE SET
            provider_payment_id = COALESCE(EXCLUDED.provider_payment_id, payments.provider_payment_id),
            status = EXCLUDED.status,
            updated_at = NOW()`,
          [
            createdOrder.id,
            'razorpay',
            rzpOrderId || `rzp_order_${createdOrder.id}_${Date.now()}`,
            rzpPaymentId,
            amountInPaise,
            'INR',
            paymentStatus,
            finalPaymentMethod,
            null,
          ]
        );
      });
    }

    await client.query('COMMIT');
    transactionStarted = false;

    // Log DPDP Act, 2023 checkout consent audit record
    try {
      const reqIp = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip || null;
      const reqUa = req.headers['user-agent'] || null;
      await recordUserConsent({
        userId,
        email: customerEmail,
        purpose: 'ORDER_CHECKOUT',
        ipAddress: reqIp,
        userAgent: reqUa,
      });
    } catch (consentErr) {
      console.warn('[DPDP Consent] Failed to record checkout consent:', consentErr.message);
    }

    dispatchOrderWhatsappMessage(
      {
        id: createdOrder.id,
        order_number: createdOrder.order_number,
        customer_name: customerName,
        customer_phone: customerPhone,
        total_amount: totalAmount,
        status: finalStatus,
      },
      finalStatusId
    ).catch(() => {});

    // Trigger Order Confirmation Email
    if (customerEmail) {
      emailService
        .sendOrderConfirmationEmail({
          email: customerEmail,
          customerName: customerName || 'Valued Customer',
          orderNumber: createdOrder.order_number,
          items: validatedItems,
          totalAmount,
          subtotal,
          shippingFee,
          tax,
          paymentMethod: finalPaymentMethod,
          paymentStatus: finalPaymentStatus,
          shippingAddress: finalAddress,
          shippingCity: finalCity,
          shippingState: finalState,
          shippingPostalCode: finalZip,
          shippingCountry: finalCountry,
          createdAt: createdOrder.created_at,
        })
        .catch((emailErr) => {
          console.error(
            `Failed to send order confirmation email for order #${createdOrder.order_number}:`,
            emailErr.message
          );
        });
    }

    return res.status(201).json({
      success: true,
      message: 'Order placed successfully! Thank you for your purchase.',
      order: {
        id: createdOrder.id,
        orderNumber: createdOrder.order_number,
        totalAmount: parseFloat(createdOrder.total_amount),
        status: finalStatus,
        statusId: createdOrder.status,
        createdAt: createdOrder.created_at,
        itemCount: validatedItems.reduce((acc, it) => acc + it.quantity, 0),
        items: validatedItems,
      },
    });
  } catch (err) {
    if (transactionStarted && client) {
      try {
        await client.query('ROLLBACK');
      } catch (rbErr) {}
    }

    if (err instanceof OrderPricingError) {
      return res.status(err.statusCode).json({
        success: false,
        message: err.message,
      });
    }

    // Handle race condition: two identical clicks arrived simultaneously and hit the unique constraint
    if (err.code === '23505' && (err.constraint === 'orders_idempotency_key_key' || String(err.message || '').includes('idempotency_key'))) {
      const idempotencyKey =
        req.headers['x-idempotency-key'] ||
        req.body.idempotency_key ||
        req.body.idempotencyKey;

      if (idempotencyKey) {
        try {
          const raceRes = await db.query(
            `SELECT o.id, o.order_number AS "orderNumber", o.total_amount AS "totalAmount",
                    COALESCE(osm.status_name, o.status::text) AS status, o.status AS "statusId",
                    o.payment_status AS "paymentStatus", o.payment_method AS "paymentMethod", o.created_at AS "createdAt"
             FROM orders o
             LEFT JOIN public.order_status_masters osm ON osm.id = o.status
             WHERE o.idempotency_key = $1`,
            [idempotencyKey]
          );
          if (raceRes.rows.length > 0) {
            const o = raceRes.rows[0];
            return res.status(200).json({
              success: true,
              message: 'Order already placed (idempotent replay).',
              isDuplicate: true,
              idempotentReplay: true,
              order: {
                ...o,
                totalAmount: parseFloat(o.totalAmount || 0),
              },
            });
          }
        } catch (lookupErr) {
          console.error('Error recovering race order by idempotency key:', lookupErr);
        }
      }
    }

    console.error('Place Order Transaction Error:', err);
    return res.status(500).json({ success: false, message: err.message || 'Failed to place order.' });
  } finally {
    if (client) {
      client.release();
    }
  }
};

export const getUserOrders = async (req, res) => {
  try {
    const userId = req.user?.customerId || req.user?.id || null;
    const userEmail = req.user?.email ? String(req.user.email).trim().toLowerCase() : null;

    if (!userId && !userEmail) {
      return res.status(401).json({
        success: false,
        message: 'Authentication required to view your orders.',
        orders: [],
      });
    }

    await ensureLogisticsSchema();

    let queryText = `
      SELECT 
        o.id,
        o.order_number AS "orderNumber",
        o.customer_name AS "customerName",
        o.customer_email AS "customerEmail",
        o.customer_phone AS "customerPhone",
        o.shipping_address AS "shippingAddress",
        o.shipping_city AS "shippingCity",
        o.shipping_state AS "shippingState",
        o.shipping_postal_code AS "shippingPostalCode",
        o.shipping_country AS "shippingCountry",
        o.subtotal,
        o.shipping_fee AS "shippingFee",
        o.tax,
        o.total_amount AS "totalAmount",
        COALESCE(osm.status_name, o.status::text) AS status,
        o.status AS "statusId",
        o.payment_status AS "paymentStatus",
        o.payment_method AS "paymentMethod",
        o.razorpay_order_id AS "razorpayOrderId",
        o.razorpay_payment_id AS "razorpayPaymentId",
        o.requires_gst_invoice AS "requiresGstInvoice",
        o.customer_gstin AS "customerGstin",
        o.billing_business_name AS "billingBusinessName",
        o.billing_address AS "billingAddress",
        o.invoice_number AS "invoiceNumber",
        o.invoice_date AS "invoiceDate",
        o.delivery_date AS "deliveryDate",
        o.shiprocket_order_id AS "shiprocketOrderId",
        o.shiprocket_shipment_id AS "shiprocketShipmentId",
        o.shiprocket_awb_code AS "shiprocketAwbCode",
        o.shiprocket_courier_name AS "shiprocketCourierName",
        o.shipping_label_url AS "shippingLabelUrl",
        o.tracking_status AS "trackingStatus",
        o.tracking_url AS "trackingUrl",
        o.packed_at AS "packedAt",
        o.in_transit_at AS "inTransitAt",
        o.delivered_at AS "deliveredAt",
        o.cancelled_at AS "cancelledAt",
        p.id AS "paymentId",
        p.provider_payment_id AS "paymentProviderPaymentId",
        p.status AS "paymentRecordStatus",
        o.created_at AS "createdAt",
        o.updated_at AS "updatedAt",
        COALESCE(
          json_agg(
            json_build_object(
              'id', oi.id,
              'productId', oi.product_id,
              'name', oi.product_name,
              'sku', oi.product_sku,
              'image', oi.product_image,
              'price', oi.price,
              'quantity', oi.quantity,
              'totalPrice', oi.total_price
            )
          ) FILTER (WHERE oi.id IS NOT NULL),
          '[]'
        ) AS items
      FROM orders o
      LEFT JOIN public.order_status_masters osm ON osm.id = o.status
      LEFT JOIN order_items oi ON o.id = oi.order_id
      LEFT JOIN LATERAL (
        SELECT id, provider_payment_id, status FROM payments WHERE order_id = o.id ORDER BY created_at DESC LIMIT 1
      ) p ON true
    `;

    const params = [];
    if (userId && userEmail) {
      params.push(userId, userEmail);
      queryText += ` WHERE (o.user_id = $1 OR (o.user_id IS NULL AND LOWER(o.customer_email) = $2))`;
    } else if (userId) {
      params.push(userId);
      queryText += ` WHERE o.user_id = $1`;
    } else {
      params.push(userEmail);
      queryText += ` WHERE (o.user_id IS NULL AND LOWER(o.customer_email) = $1)`;
    }

    queryText += ` GROUP BY o.id, osm.status_name, p.id, p.provider_payment_id, p.status ORDER BY o.id DESC LIMIT 50`;

    const { rows } = await db.query(queryText, params);

    const orders = rows.map((ord) => ({
      ...ord,
      totalAmount: parseFloat(ord.totalAmount || 0),
      subtotal: parseFloat(ord.subtotal || 0),
      shippingFee: parseFloat(ord.shippingFee || 0),
    }));

    return res.json({
      success: true,
      count: orders.length,
      orders,
    });
  } catch (err) {
    console.error('Get User Orders Error:', err);
    const env = String(process.env.NODE_ENV || '').toLowerCase();
    const isProd = env === 'production' || env === 'prod';
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch customer orders.',
      ...(isProd ? {} : { detail: err?.message }),
    });
  }
};

// Customer Get Single Order Details (RBAC - User's Own Order Only)
export const getUserOrderById = async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user?.customerId || req.user?.id || null;
    const userEmail = req.user?.email ? String(req.user.email).trim().toLowerCase() : null;

    if (!userId && !userEmail) {
      return res.status(401).json({ success: false, message: 'Authentication required to view order details.' });
    }

    await ensureLogisticsSchema();

    let filterClause = '';
    const params = [String(id)];

    if (userId && userEmail) {
      params.push(userId, userEmail);
      filterClause = `AND (o.user_id = $2 OR (o.user_id IS NULL AND LOWER(o.customer_email) = $3))`;
    } else if (userId) {
      params.push(userId);
      filterClause = `AND o.user_id = $2`;
    } else {
      params.push(userEmail);
      filterClause = `AND (o.user_id IS NULL AND LOWER(o.customer_email) = $2)`;
    }

    const { rows } = await db.query(
      `SELECT 
        o.id,
        o.order_number AS "orderNumber",
        o.customer_name AS "customerName",
        o.customer_email AS "customerEmail",
        o.customer_phone AS "customerPhone",
        o.shipping_address AS "shippingAddress",
        o.shipping_city AS "shippingCity",
        o.shipping_state AS "shippingState",
        o.shipping_postal_code AS "shippingPostalCode",
        o.shipping_country AS "shippingCountry",
        o.subtotal,
        o.shipping_fee AS "shippingFee",
        o.tax,
        o.total_amount AS "totalAmount",
        COALESCE(osm.status_name, o.status::text) AS status,
        o.status AS "statusId",
        o.payment_status AS "paymentStatus",
        o.payment_method AS "paymentMethod",
        o.razorpay_order_id AS "razorpayOrderId",
        o.razorpay_payment_id AS "razorpayPaymentId",
        o.requires_gst_invoice AS "requiresGstInvoice",
        o.customer_gstin AS "customerGstin",
        o.billing_business_name AS "billingBusinessName",
        o.billing_address AS "billingAddress",
        o.invoice_number AS "invoiceNumber",
        o.invoice_date AS "invoiceDate",
        o.delivery_date AS "deliveryDate",
        o.shiprocket_order_id AS "shiprocketOrderId",
        o.shiprocket_shipment_id AS "shiprocketShipmentId",
        o.shiprocket_awb_code AS "shiprocketAwbCode",
        o.shiprocket_courier_name AS "shiprocketCourierName",
        o.shipping_label_url AS "shippingLabelUrl",
        o.tracking_status AS "trackingStatus",
        o.tracking_url AS "trackingUrl",
        o.packed_at AS "packedAt",
        o.in_transit_at AS "inTransitAt",
        o.delivered_at AS "deliveredAt",
        o.cancelled_at AS "cancelledAt",
        p.id AS "paymentId",
        p.provider_payment_id AS "paymentProviderPaymentId",
        p.status AS "paymentRecordStatus",
        o.created_at AS "createdAt",
        o.updated_at AS "updatedAt",
        COALESCE(
          json_agg(
            json_build_object(
              'id', oi.id,
              'productId', oi.product_id,
              'name', oi.product_name,
              'sku', oi.product_sku,
              'image', oi.product_image,
              'price', oi.price,
              'quantity', oi.quantity,
              'totalPrice', oi.total_price
            )
          ) FILTER (WHERE oi.id IS NOT NULL),
          '[]'
        ) AS items
      FROM orders o
      LEFT JOIN public.order_status_masters osm ON osm.id = o.status
      LEFT JOIN order_items oi ON o.id = oi.order_id
      LEFT JOIN LATERAL (
        SELECT id, provider_payment_id, status FROM payments WHERE order_id = o.id ORDER BY created_at DESC LIMIT 1
      ) p ON true
      WHERE (o.id::text = $1::text OR o.order_number::text = $1::text) ${filterClause}
      GROUP BY o.id, osm.status_name, p.id, p.provider_payment_id, p.status`,
      params
    );

    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Order not found.' });
    }

    const order = {
      ...rows[0],
      totalAmount: parseFloat(rows[0].totalAmount || 0),
      subtotal: parseFloat(rows[0].subtotal || 0),
    };

    return res.json({
      success: true,
      order,
    });
  } catch (err) {
    console.error('Get Order Detail Error:', err);
    const env = String(process.env.NODE_ENV || '').toLowerCase();
    const isProd = env === 'production' || env === 'prod';
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch order details.',
      ...(isProd ? {} : { detail: err?.message }),
    });
  }
};
