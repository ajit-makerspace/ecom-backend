// Integration tests for the Razorpay checkout lifecycle.
// Uses the configured PostgreSQL database with a throwaway product; Razorpay and
// Shiprocket HTTP calls are mocked via global.fetch. All rows created here are removed.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

process.env.RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID || 'rzp_test_dummy';
process.env.RAZORPAY_KEY_SECRET = 'test_key_secret_for_checkout_suite';
process.env.RAZORPAY_WEBHOOK_SECRET = 'test_webhook_secret_for_checkout_suite';

const { default: db } = await import('../src/config/db.js');
const payments = await import('../src/controllers/user/userPaymentController.js');
const { ensurePaymentCheckoutsTable, PAYMENT_UPSERT_CONFLICT } = await import(
  '../src/services/razorpayCheckoutService.js'
);

const RUN = Date.now();
const EMAIL = `qa.checkout.${RUN}@example.test`;
const PRICE = 500;
const SHIPPING = 50; // Shiprocket is mocked to fail -> flat-rate fallback

let productId;
let gatewayOrderSeq = 0;
const capturedPayments = new Map(); // paymentId -> payment entity returned by mocked GET /payments/:id
const createdRzpOrders = [];
const realFetch = global.fetch;

function mockFetch(url, opts = {}) {
  const u = String(url);
  if (u === 'https://api.razorpay.com/v1/orders') {
    const body = JSON.parse(opts.body);
    const id = `order_QA${RUN}${++gatewayOrderSeq}`;
    createdRzpOrders.push(id);
    return Promise.resolve(new Response(JSON.stringify({ id, amount: body.amount, currency: 'INR' }), { status: 200 }));
  }
  const m = u.match(/^https:\/\/api\.razorpay\.com\/v1\/payments\/(.+)$/);
  if (m) {
    const p = capturedPayments.get(decodeURIComponent(m[1]));
    return Promise.resolve(
      p
        ? new Response(JSON.stringify(p), { status: 200 })
        : new Response(JSON.stringify({ error: { description: 'not found' } }), { status: 404 })
    );
  }
  // Shiprocket or anything else: simulate an outage
  return Promise.reject(new Error(`network disabled in tests: ${u}`));
}

function mockRes() {
  return {
    statusCode: 200,
    body: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(data) {
      this.body = data;
      return this;
    },
  };
}

async function call(handler, { body = {}, params = {}, user = null, headers = {}, rawBody } = {}) {
  const res = mockRes();
  await handler({ body, params, user, headers, rawBody, query: {} }, res);
  return res;
}

function orderPayload(qty = 1, overrides = {}) {
  return {
    firstName: 'QA',
    lastName: 'Checkout',
    email: EMAIL,
    phone: '9000000002',
    address: '42 Payment Lane',
    city: 'Noida',
    state: 'Uttar Pradesh',
    zip: '201309',
    country: 'India',
    paymentMethod: 'Razorpay',
    items: [{ productId, quantity: qty }],
    ...overrides,
  };
}

function sign(orderId, paymentId) {
  return crypto
    .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
    .update(`${orderId}|${paymentId}`)
    .digest('hex');
}

function capture(rzpOrderId, amountPaise, status = 'captured') {
  const paymentId = `pay_QA${RUN}${crypto.randomInt(1e6)}`;
  const entity = { id: paymentId, order_id: rzpOrderId, amount: amountPaise, currency: 'INR', status, method: 'upi' };
  capturedPayments.set(paymentId, entity);
  return entity;
}

async function createCheckout(qty = 1, overrides = {}) {
  const res = await call(payments.createRazorpayOrder, { body: { orderData: orderPayload(qty, overrides) } });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  return res.body;
}

async function verify(rzpOrderId, payment) {
  return call(payments.verifyRazorpayPayment, {
    body: {
      razorpay_order_id: rzpOrderId,
      razorpay_payment_id: payment.id,
      razorpay_signature: sign(rzpOrderId, payment.id),
    },
  });
}

async function stock() {
  const { rows } = await db.query('SELECT stock FROM products WHERE id = $1', [productId]);
  return rows[0].stock;
}

describe('Razorpay checkout lifecycle', () => {
  before(async () => {
    global.fetch = mockFetch;
    await ensurePaymentCheckoutsTable();
    const { rows: cat } = await db.query('SELECT id FROM categories ORDER BY id LIMIT 1');
    const { rows } = await db.query(
      `INSERT INTO products (category_id, name, slug, sku, price, stock, status)
       VALUES ($1, 'QA Checkout Test Product', $2, $3, $4, 10, 1) RETURNING id`,
      [cat[0].id, `qa-checkout-${RUN}`, `QA-CHK-${RUN}`, PRICE]
    );
    productId = rows[0].id;
  });

  after(async () => {
    global.fetch = realFetch;
    const { rows } = await db.query('SELECT id FROM orders WHERE customer_email = $1', [EMAIL]);
    const ids = rows.map((r) => r.id);
    if (ids.length) {
      await db.query('DELETE FROM payments WHERE order_id = ANY($1)', [ids]);
      await db.query('DELETE FROM order_items WHERE order_id = ANY($1)', [ids]);
    }
    await db.query('DELETE FROM payment_checkouts WHERE razorpay_order_id = ANY($1)', [createdRzpOrders]);
    await db.query('DELETE FROM orders WHERE customer_email = $1', [EMAIL]);
    await db.query('DELETE FROM products WHERE id = $1', [productId]);
    await db.pool.end();
  });

  test('payments upsert ON CONFLICT target works with the partial unique index', async () => {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query('SELECT id FROM orders ORDER BY id LIMIT 1');
      if (rows.length) {
        const sql = `INSERT INTO payments (order_id, provider, provider_order_id, amount, currency, status, payment_method)
                     VALUES ($1, 'razorpay', 'order_conflict_probe', 100, 'INR', 'PENDING', 'Razorpay')
                     ${PAYMENT_UPSERT_CONFLICT} DO UPDATE SET status = 'SUCCESS' RETURNING status`;
        await client.query(sql, [rows[0].id]);
        const second = await client.query(sql, [rows[0].id]);
        assert.equal(second.rows[0].status, 'SUCCESS');
      }
      // Same target must also infer a plain UNIQUE constraint (schema from initDb.js)
      await client.query(`CREATE TEMP TABLE pay_probe (order_id int, provider text, provider_order_id text, status text,
                          CONSTRAINT pay_probe_uq UNIQUE (order_id, provider, provider_order_id))`);
      const probe = `INSERT INTO pay_probe VALUES (1, 'razorpay', 'o1', 'PENDING')
                     ${PAYMENT_UPSERT_CONFLICT} DO UPDATE SET status = 'SUCCESS' RETURNING status`;
      await client.query(probe);
      assert.equal((await client.query(probe)).rows[0].status, 'SUCCESS');
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  test('create-order rejects an incomplete address before any gateway call', async () => {
    const before = createdRzpOrders.length;
    const res = await call(payments.createRazorpayOrder, { body: { orderData: orderPayload(1, { address: '' }) } });
    assert.equal(res.statusCode, 400);
    assert.equal(createdRzpOrders.length, before, 'no Razorpay order may be created');
  });

  test('create-order stores a server-priced snapshot and ignores client prices', async () => {
    const body = await createCheckout(2, { shipping_fee: 0, items: [{ productId: null, quantity: 2, price: 1 }] }).catch(
      () => null
    );
    assert.equal(body, null, 'invalid item must be rejected');

    const ok = await createCheckout(2);
    assert.equal(ok.amount, (PRICE * 2 + SHIPPING) * 100);
    const { rows } = await db.query('SELECT status, amount_paise, total_amount FROM payment_checkouts WHERE razorpay_order_id = $1', [
      ok.orderId,
    ]);
    assert.equal(rows[0].status, 'CREATED');
    assert.equal(Number(rows[0].amount_paise), ok.amount);
  });

  test('verify creates exactly one Processing/Paid order with a SUCCESS payment row', async () => {
    const stockBefore = await stock();
    const co = await createCheckout(1);
    const payment = capture(co.orderId, co.amount);

    const res = await verify(co.orderId, payment);
    assert.equal(res.statusCode, 201, JSON.stringify(res.body));
    assert.equal(res.body.order.status, 'Processing');
    assert.equal(res.body.order.paymentStatus, 'Paid');

    const { rows: orderRows } = await db.query('SELECT id FROM orders WHERE id = $1', [res.body.order.id]);
    assert.equal(orderRows.length, 1, 'order must really be persisted');
    const { rows: payRows } = await db.query('SELECT status, provider_payment_id FROM payments WHERE order_id = $1', [
      res.body.order.id,
    ]);
    assert.equal(payRows.length, 1);
    assert.equal(payRows[0].status, 'SUCCESS');
    assert.equal(payRows[0].provider_payment_id, payment.id);
    assert.equal(await stock(), stockBefore - 1);

    const again = await verify(co.orderId, payment);
    assert.equal(again.statusCode, 200);
    assert.equal(again.body.isDuplicate, true);
    assert.equal(again.body.order.id, res.body.order.id);
  });

  test('concurrent verify + webhook for the same payment produce a single order', async () => {
    const co = await createCheckout(1);
    const payment = capture(co.orderId, co.amount);
    const rawBody = Buffer.from(JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: payment } } }));
    const sig = crypto.createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET).update(rawBody).digest('hex');

    const [v1, v2, wh] = await Promise.all([
      verify(co.orderId, payment),
      verify(co.orderId, payment),
      call(payments.razorpayWebhook, {
        body: JSON.parse(rawBody.toString()),
        rawBody,
        headers: { 'x-razorpay-signature': sig },
      }),
    ]);
    assert.ok([v1, v2].every((r) => r.body.success), JSON.stringify([v1.body, v2.body]));
    assert.equal(wh.statusCode, 200);
    const { rows } = await db.query('SELECT COUNT(*)::int AS n FROM orders WHERE razorpay_order_id = $1', [co.orderId]);
    assert.equal(rows[0].n, 1);
  });

  test('price change after payment does not reject the order; snapshot price is used', async () => {
    const co = await createCheckout(1);
    await db.query('UPDATE products SET price = $1 WHERE id = $2', [PRICE * 3, productId]);
    try {
      const res = await verify(co.orderId, capture(co.orderId, co.amount));
      assert.equal(res.statusCode, 201, JSON.stringify(res.body));
      assert.equal(res.body.order.status, 'Processing');
      assert.equal(res.body.order.totalAmount, PRICE + SHIPPING);
    } finally {
      await db.query('UPDATE products SET price = $1 WHERE id = $2', [PRICE, productId]);
    }
  });

  test('stock running out after payment creates an On Hold order instead of rejecting it', async () => {
    const co = await createCheckout(2);
    await db.query('UPDATE products SET stock = 1 WHERE id = $1', [productId]);
    const res = await verify(co.orderId, capture(co.orderId, co.amount));
    assert.equal(res.statusCode, 201, JSON.stringify(res.body));
    assert.equal(res.body.onHold, true);
    assert.equal(res.body.order.status, 'On Hold');
    const { rows } = await db.query('SELECT notes FROM orders WHERE id = $1', [res.body.order.id]);
    assert.match(rows[0].notes, /Stock shortfall/);
    await db.query('UPDATE products SET stock = 10 WHERE id = $1', [productId]);
  });

  test('payment not yet captured returns 409 and the webhook completes the order later', async () => {
    const co = await createCheckout(1);
    const payment = capture(co.orderId, co.amount, 'authorized');
    const res = await verify(co.orderId, payment);
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.code, 'PAYMENT_NOT_CAPTURED');

    payment.status = 'captured';
    const rawBody = Buffer.from(JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: payment } } }));
    const sig = crypto.createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET).update(rawBody).digest('hex');
    const wh = await call(payments.razorpayWebhook, {
      body: JSON.parse(rawBody.toString()),
      rawBody,
      headers: { 'x-razorpay-signature': sig },
    });
    assert.equal(wh.statusCode, 200);
    assert.equal(wh.body.success, true);
    const { rows } = await db.query('SELECT status, payment_status FROM orders WHERE razorpay_order_id = $1', [co.orderId]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].payment_status, 'Paid');
  });

  test('payment started before snapshots existed is still recorded (On Hold for review)', async () => {
    const legacyOrderId = `order_QA${RUN}legacy`;
    createdRzpOrders.push(legacyOrderId);
    const payment = capture(legacyOrderId, (PRICE + SHIPPING) * 100);
    const res = await call(payments.verifyRazorpayPayment, {
      body: {
        razorpay_order_id: legacyOrderId,
        razorpay_payment_id: payment.id,
        razorpay_signature: sign(legacyOrderId, payment.id),
        orderData: orderPayload(1),
      },
    });
    assert.equal(res.statusCode, 201, JSON.stringify(res.body));
    assert.equal(res.body.order.status, 'On Hold');
    assert.equal(res.body.order.totalAmount, PRICE + SHIPPING);
  });

  test('webhook with a bad signature is rejected', async () => {
    const res = await call(payments.razorpayWebhook, {
      body: { event: 'payment.captured' },
      rawBody: Buffer.from('{"event":"payment.captured"}'),
      headers: { 'x-razorpay-signature': 'deadbeef' },
    });
    assert.equal(res.statusCode, 400);
  });

  test('verify rejects a forged signature', async () => {
    const co = await createCheckout(1);
    const payment = capture(co.orderId, co.amount);
    const res = await call(payments.verifyRazorpayPayment, {
      body: { razorpay_order_id: co.orderId, razorpay_payment_id: payment.id, razorpay_signature: 'f'.repeat(64) },
    });
    assert.equal(res.statusCode, 400);
  });

  test('record-failure cannot alter a completed checkout or its payment', async () => {
    const co = await createCheckout(1);
    const payment = capture(co.orderId, co.amount);
    const ok = await verify(co.orderId, payment);
    const res = await call(payments.recordPaymentFailure, {
      body: { razorpay_order_id: co.orderId, error_description: 'forged' },
    });
    assert.equal(res.statusCode, 200);
    const { rows } = await db.query('SELECT status FROM payment_checkouts WHERE razorpay_order_id = $1', [co.orderId]);
    assert.equal(rows[0].status, 'COMPLETED');
    const { rows: pay } = await db.query('SELECT status FROM payments WHERE order_id = $1', [ok.body.order.id]);
    assert.deepEqual(pay.map((p) => p.status), ['SUCCESS']);
  });

  test('order payments are hidden from other users', async () => {
    const co = await createCheckout(1);
    const ok = await verify(co.orderId, capture(co.orderId, co.amount));
    const stranger = await call(payments.getOrderPayments, {
      params: { orderId: String(ok.body.order.id) },
      user: { id: crypto.randomUUID(), email: 'someone.else@example.test' },
    });
    assert.equal(stranger.statusCode, 404);
    const owner = await call(payments.getOrderPayments, {
      params: { orderId: String(ok.body.order.id) },
      user: { id: crypto.randomUUID(), email: EMAIL },
    });
    assert.equal(owner.statusCode, 200);
    assert.equal(owner.body.count, 1);
  });
});
