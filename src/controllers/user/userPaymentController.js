import db from '../../config/db.js';
import emailService from '../../services/emailService.js';
import { OrderPricingError } from '../../services/orderPricingService.js';
import {
  ensurePaymentCheckoutsTable,
  normalizeOrderData,
  priceCheckout,
  saveCheckout,
  createRazorpayGatewayOrder,
  fetchRazorpayPayment,
  verifyCheckoutSignature,
  verifyWebhookSignature,
  finalizePaidCheckout,
  markCheckoutFailed,
} from '../../services/razorpayCheckoutService.js';

ensurePaymentCheckoutsTable().catch((err) => {
  console.error('Error ensuring payment_checkouts table:', err.message);
});

const isAdminUser = (user) =>
  Boolean(user && (user.adminId || user.user_type === 1 || user.roleName === 'SUPER_ADMIN'));

const getCustomerId = (user) => user?.customerId || user?.id || null;

function sendOrderEmail(email) {
  if (!email?.email) return;
  emailService.sendOrderConfirmationEmail(email).catch((emailErr) => {
    console.error(`Failed to send order confirmation email for order #${email.orderNumber}:`, emailErr.message);
  });
}

function sendError(res, err, fallbackMessage) {
  if (err instanceof OrderPricingError) {
    return res.status(err.statusCode).json({ success: false, message: err.message });
  }
  const status = err.statusCode && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
  if (status >= 500) console.error(fallbackMessage, err);
  return res.status(status).json({
    success: false,
    code: err.code,
    message: status >= 500 && !err.statusCode ? fallbackMessage : err.message,
  });
}

// Public Config (Returns Razorpay Key ID for client initialization)
export const getRazorpayConfig = async (req, res) => {
  const keyId = process.env.RAZORPAY_KEY_ID;
  if (!keyId) {
    return res.status(500).json({ success: false, message: 'Online payments are not configured.' });
  }
  return res.json({ success: true, keyId, currency: 'INR' });
};

/**
 * POST /api/user/payment/razorpay/create-order
 * Validates the full checkout (items, address, GST details), prices it once,
 * creates the Razorpay order for that amount and stores the snapshot that the
 * order will later be built from.
 */
export const createRazorpayOrder = async (req, res) => {
  try {
    const source = req.body?.orderData && typeof req.body.orderData === 'object' ? req.body.orderData : req.body || {};
    const items = source.items || req.body?.items;
    const orderData = normalizeOrderData(
      {
        ...source,
        email: source.email || req.body?.customerEmail,
        phone: source.phone || req.body?.customerPhone,
      },
      req.user
    );
    const pricing = await priceCheckout(db, items, orderData);

    if (!Number.isFinite(pricing.totalAmount) || pricing.totalAmount <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid order amount.' });
    }

    const customerId = getCustomerId(req.user);
    const rzpOrder = await createRazorpayGatewayOrder({
      amountPaise: pricing.amountPaise,
      notes: {
        customerName: `${orderData.firstName} ${orderData.lastName}`.trim(),
        customerEmail: orderData.email,
        customerPhone: orderData.phone,
        userId: customerId ? String(customerId) : 'guest',
        deliveryPincode: orderData.zip,
        shippingFee: String(pricing.shippingFee),
      },
    });

    await saveCheckout({
      razorpayOrderId: rzpOrder.id,
      userId: customerId,
      pricing,
      orderData,
    });

    return res.json({
      success: true,
      orderId: rzpOrder.id,
      amount: rzpOrder.amount, // paise
      amountInRupees: pricing.totalAmount,
      subtotal: pricing.subtotal,
      shippingFee: pricing.shippingFee,
      currency: rzpOrder.currency || 'INR',
      keyId: process.env.RAZORPAY_KEY_ID,
    });
  } catch (err) {
    return sendError(res, err, 'Internal server error while creating payment order.');
  }
};

/**
 * POST /api/user/payment/razorpay/verify
 * Browser callback after a successful Razorpay checkout. Verifies the
 * signature and the captured payment, then builds the order from the stored
 * snapshot. Once money is captured the order is always recorded (possibly
 * "On Hold"), never rejected.
 */
export const verifyRazorpayPayment = async (req, res) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature, orderData } = req.body || {};

    if (
      typeof razorpay_order_id !== 'string' ||
      typeof razorpay_payment_id !== 'string' ||
      typeof razorpay_signature !== 'string' ||
      !razorpay_order_id.trim() ||
      !razorpay_payment_id.trim() ||
      !razorpay_signature.trim()
    ) {
      return res.status(400).json({ success: false, message: 'Missing Razorpay payment verification parameters.' });
    }

    const cleanOrderId = razorpay_order_id.trim();
    const cleanPaymentId = razorpay_payment_id.trim();
    const cleanSignature = razorpay_signature.trim();

    if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
      return res.status(500).json({ success: false, message: 'Online payments are not configured.' });
    }

    if (!verifyCheckoutSignature(cleanOrderId, cleanPaymentId, cleanSignature)) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_SIGNATURE',
        message: 'Payment verification failed: Invalid transaction signature.',
      });
    }

    const payment = await fetchRazorpayPayment(cleanPaymentId);

    if (payment.id !== cleanPaymentId || payment.order_id !== cleanOrderId) {
      return res.status(400).json({ success: false, message: 'Payment does not belong to the supplied Razorpay order.' });
    }
    if (String(payment.currency || '').toUpperCase() !== 'INR') {
      return res.status(400).json({ success: false, message: 'Payment currency mismatch.' });
    }
    if (payment.status === 'failed') {
      await markCheckoutFailed(cleanOrderId, payment.error_description || 'Payment failed', { paymentId: cleanPaymentId });
      return res.status(400).json({
        success: false,
        code: 'PAYMENT_FAILED',
        message: 'Razorpay confirms that this payment failed.',
        razorpayStatus: 'failed',
      });
    }
    if (payment.status !== 'captured') {
      // Usually "authorized": the webhook creates the order once Razorpay captures it.
      return res.status(409).json({
        success: false,
        code: 'PAYMENT_NOT_CAPTURED',
        message:
          'Your payment is being confirmed by the bank. Your order will be created automatically once it is captured — please do not pay again.',
        razorpayStatus: payment.status,
      });
    }

    const fallbackUser = req.user ? { ...req.user, id: getCustomerId(req.user) } : null;
    const result = await finalizePaidCheckout({
      payment,
      signature: cleanSignature,
      fallbackOrderData: orderData || null,
      user: fallbackUser,
    });

    if (result.isDuplicate) {
      return res.status(200).json({
        success: true,
        message: 'Payment already verified and order confirmed.',
        isDuplicate: true,
        idempotentReplay: true,
        order: result.order,
      });
    }

    sendOrderEmail(result.email);

    return res.status(201).json({
      success: true,
      message: result.onHold
        ? 'Payment received and your order is placed. Our team will contact you shortly to confirm availability.'
        : 'Payment verified and order placed successfully!',
      onHold: result.onHold,
      order: result.order,
      payment: result.payment,
    });
  } catch (err) {
    return sendError(res, err, 'Payment verification failed.');
  }
};

/**
 * POST /api/payments/razorpay/webhook
 * Server-to-server confirmation from Razorpay. Needs RAZORPAY_WEBHOOK_SECRET and
 * the raw request body (captured in server.js). Responds 2xx once handled so
 * Razorpay stops retrying; 5xx makes Razorpay retry later.
 */
export const razorpayWebhook = async (req, res) => {
  if (!process.env.RAZORPAY_WEBHOOK_SECRET) {
    console.error('[Razorpay Webhook] RAZORPAY_WEBHOOK_SECRET is not configured; rejecting webhook.');
    return res.status(503).json({ success: false, message: 'Webhook not configured.' });
  }
  if (!verifyWebhookSignature(req.rawBody, req.headers['x-razorpay-signature'])) {
    return res.status(400).json({ success: false, message: 'Invalid webhook signature.' });
  }

  const event = req.body?.event;
  const payment = req.body?.payload?.payment?.entity;

  try {
    if ((event === 'payment.captured' || event === 'order.paid') && payment?.order_id) {
      if (payment.status !== 'captured' || String(payment.currency || '').toUpperCase() !== 'INR') {
        return res.json({ success: true, ignored: true });
      }
      const result = await finalizePaidCheckout({ payment });
      if (!result.isDuplicate) sendOrderEmail(result.email);
      return res.json({ success: true, orderId: result.order.id, duplicate: result.isDuplicate });
    }

    if (event === 'payment.failed' && payment?.order_id) {
      await markCheckoutFailed(payment.order_id, payment.error_description || 'Payment failed', {
        paymentId: payment.id,
      });
      return res.json({ success: true });
    }

    return res.json({ success: true, ignored: true });
  } catch (err) {
    if (err.code === 'CHECKOUT_NOT_FOUND') {
      // Nothing we can build an order from; retrying won't help. Needs manual reconciliation.
      console.error(`[Razorpay Webhook] ${err.message} (payment ${payment?.id})`);
      return res.json({ success: false, unreconciled: true });
    }
    console.error('[Razorpay Webhook] Processing error:', err);
    return res.status(500).json({ success: false, message: 'Webhook processing failed.' });
  }
};

/**
 * GET /api/user/payment/order/:orderId
 * Payments for an order, visible only to its owner or an admin.
 */
export const getOrderPayments = async (req, res) => {
  try {
    const orderId = String(req.params.orderId || '');
    if (!/^\d+$/.test(orderId)) {
      return res.status(400).json({ success: false, message: 'Invalid order id.' });
    }

    const { rows: orderRows } = await db.query('SELECT id, user_id, customer_email FROM orders WHERE id = $1', [orderId]);
    const order = orderRows[0];
    const email = req.user?.email ? String(req.user.email).toLowerCase() : null;
    const customerId = getCustomerId(req.user);
    const isOwner =
      order &&
      ((order.user_id && customerId && String(order.user_id) === String(customerId)) ||
        (!order.user_id && email && String(order.customer_email || '').toLowerCase() === email));

    if (!order || !(isOwner || isAdminUser(req.user))) {
      return res.status(404).json({ success: false, message: 'Order not found.' });
    }

    const { rows } = await db.query(
      `SELECT id, order_id, provider, provider_order_id, provider_payment_id, amount, currency,
              status, payment_method, failure_reason, created_at, updated_at
       FROM payments WHERE order_id = $1 ORDER BY created_at DESC`,
      [orderId]
    );
    return res.json({ success: true, count: rows.length, payments: rows });
  } catch (err) {
    console.error('Get Order Payments Error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch payment details.' });
  }
};

/**
 * POST /api/user/payment/record-failure
 * Client-reported checkout failure. Only marks the caller's own, not-yet-paid
 * checkout as failed; it can never alter an order's payment records.
 */
export const recordPaymentFailure = async (req, res) => {
  try {
    const razorpayOrderId = String(req.body?.razorpay_order_id || req.body?.provider_order_id || '').trim();
    if (!razorpayOrderId) {
      return res.status(400).json({ success: false, message: 'razorpay_order_id is required.' });
    }

    await ensurePaymentCheckoutsTable();
    const { rows } = await db.query('SELECT user_id FROM payment_checkouts WHERE razorpay_order_id = $1', [
      razorpayOrderId,
    ]);
    const checkout = rows[0];
    const customerId = getCustomerId(req.user);
    if (!checkout || (checkout.user_id && String(checkout.user_id) !== String(customerId || ''))) {
      return res.status(404).json({ success: false, message: 'Checkout not found.' });
    }

    const reason = String(
      req.body?.error_description || req.body?.error_reason || req.body?.error_code || 'Payment declined or failed'
    ).slice(0, 500);
    await markCheckoutFailed(razorpayOrderId, reason, {
      paymentId: typeof req.body?.provider_payment_id === 'string' ? req.body.provider_payment_id : null,
    });

    return res.json({ success: true, message: 'Payment failure logged.' });
  } catch (err) {
    console.error('Record Payment Failure Error:', err);
    return res.status(500).json({ success: false, message: 'Failed to record payment failure.' });
  }
};
