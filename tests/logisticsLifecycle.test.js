// End-to-end lifecycle test: order placed -> processing -> packing -> packed ->
// Shiprocket shipment/AWB -> handover -> in transit (webhook) -> delivered (verified).
// Uses the configured PostgreSQL database; Shiprocket HTTP is mocked. Cleans up after itself.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.SMTP_HOST = '127.0.0.1';
process.env.SMTP_PORT = '1';
process.env.SHIPROCKET_EMAIL = 'qa-shiprocket@example.test';
process.env.SHIPROCKET_PASSWORD = 'qa-password';
process.env.SHIPROCKET_WEBHOOK_TOKEN = 'qa-webhook-token';

const { default: db } = await import('../src/config/db.js');
const { ensureLogisticsSchema } = await import('../src/services/logisticsSchema.js');
const logistics = await import('../src/controllers/admin/logisticsController.js');
const { placeOrder } = await import('../src/controllers/user/userOrderController.js');
const { updateOrderStatus } = await import('../src/controllers/admin/orderController.js');
const { stopTrackingSyncCron } = await import('../src/services/trackingService.js');

const RUN = Date.now();
const EMAIL = `qa.logistics.${RUN}@example.test`;
const AWB = `QAAWB${RUN}`;
let productId;
let adminId;
let admin;
let staffA;
let staffB;
let orderId;

// ---- Shiprocket mock ------------------------------------------------------
const calls = [];
const createPayloads = [];
let trackResponse = null;
let failCreate = false;
let srSeq = 0;
let awbSeq = 0;
const realFetch = global.fetch;
const json = (body, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status }));
function mockFetch(url, opts = {}) {
  const u = String(url);
  calls.push(u);
  if (u.endsWith('/v1/external/auth/login')) return json({ token: 'qa-token' });
  if (u.endsWith('/v1/external/orders/create/adhoc')) {
    if (opts.body) createPayloads.push(JSON.parse(String(opts.body)));
    if (failCreate) return json({ message: 'Pickup location not found' }, 422);
    srSeq++;
    return json({ order_id: 900000 + srSeq, shipment_id: 800000 + srSeq, status: 'NEW' });
  }
  if (u.endsWith('/v1/external/courier/assign/awb')) {
    const awb = awbSeq++ === 0 ? AWB : `${AWB}X${awbSeq}`;
    return json({ awb_assign_status: 1, response: { data: { awb_code: awb, courier_name: 'QA Express', courier_company_id: 42 } } });
  }
  if (u.endsWith('/v1/external/courier/generate/pickup')) {
    return json({ pickup_status: 1, response: { pickup_scheduled_date: '2026-12-05 10:00:00' } });
  }
  if (u.endsWith('/v1/external/orders/cancel/shipment/awbs')) return json({ message: 'Cancelled' });
  if (u.includes('/v1/external/courier/track/awb/')) return json(trackResponse || { tracking_data: { track_status: 0 } });
  return Promise.reject(new Error(`unmocked ${u}`));
}

function res() {
  return {
    statusCode: 200,
    body: null,
    status(c) {
      this.statusCode = c;
      return this;
    },
    json(b) {
      this.body = b;
      return this;
    },
  };
}
async function call(handler, { user = null, params = {}, body = {}, query = {}, headers = {}, rawBody } = {}) {
  const r = res();
  await handler({ user, params, body, query, headers, rawBody }, r);
  return r;
}
const act = (user, action, body = {}) =>
  call(logistics.runOrderAction, { user, params: { id: String(orderId), action }, body });
const detail = (user, id = orderId) => call(logistics.getOrderDetail, { user, params: { id: String(id) } });
const statusOf = async (id = orderId) => (await db.query('SELECT status FROM orders WHERE id = $1', [id])).rows[0].status;

async function webhook(payload, token = 'qa-webhook-token') {
  const rawBody = Buffer.from(JSON.stringify(payload));
  return call(logistics.trackingWebhook, { headers: { 'x-api-key': token }, rawBody, body: payload });
}

async function makePackedOrder(extraBody = {}) {
  const r = await call(placeOrder, {
    body: {
      email: EMAIL,
      firstName: 'QA',
      lastName: 'Logistics',
      phone: '9000000009',
      address: '7 Warehouse Road',
      city: 'Noida',
      state: 'Uttar Pradesh',
      zip: '201309',
      paymentMethod: 'Direct bank transfer',
      items: [{ productId, quantity: 1 }],
      ...extraBody,
    },
  });
  const id = r.body.order.id;
  await db.query(`UPDATE orders SET payment_status = 'Paid' WHERE id = $1`, [id]);
  const as = (action, body) => call(logistics.runOrderAction, { user: admin, params: { id: String(id), action }, body });
  await as('approve');
  await as('start_packing');
  await as('mark_packed', { packageWeightKg: 1, packageLengthCm: 20, packageBreadthCm: 15, packageHeightCm: 10 });
  return id;
}

describe('Order tracking & logistics lifecycle', () => {
  before(async () => {
    global.fetch = mockFetch;
    await ensureLogisticsSchema();
    const { rows: a } = await db.query(
      `INSERT INTO admin_users (email, password_hash, first_name, last_name, user_type, status)
       VALUES ($1, 'x', 'QA', 'Admin', 1, 1) RETURNING id`,
      [`qa.admin.${RUN}@example.test`]
    );
    adminId = a[0].id;
    admin = { id: adminId, adminId, user_type: 1, first_name: 'QA', last_name: 'Admin', email: `qa.admin.${RUN}@example.test` };
    const { rows: cat } = await db.query('SELECT id FROM categories ORDER BY id LIMIT 1');
    const { rows: p } = await db.query(
      `INSERT INTO products (category_id, name, slug, sku, price, stock, status)
       VALUES ($1, 'QA Logistics Product', $2, $3, 750, 20, 1) RETURNING id`,
      [cat[0].id, `qa-logistics-${RUN}`, `QA-LOG-${RUN}`]
    );
    productId = p[0].id;
  });

  after(async () => {
    global.fetch = realFetch;
    stopTrackingSyncCron();
    const { rows } = await db.query('SELECT id FROM orders WHERE customer_email = $1', [EMAIL]);
    const ids = rows.map((r) => r.id);
    await db.query("DELETE FROM shiprocket_webhook_receipts WHERE awb_code LIKE $1 || '%' OR order_id = ANY($2)", [AWB, ids]);
    await db.query('DELETE FROM payments WHERE order_id = ANY($1)', [ids]);
    await db.query('DELETE FROM order_items WHERE order_id = ANY($1)', [ids]);
    await db.query('DELETE FROM orders WHERE id = ANY($1)', [ids]); // cascades history/events/shipments/etc.
    await db.query('DELETE FROM products WHERE id = $1', [productId]);
    const staffIds = [staffA?.id, staffB?.id, adminId].filter(Boolean);
    await db.query('DELETE FROM refresh_tokens WHERE user_id = ANY($1::uuid[])', [staffIds]);
    await db.query('DELETE FROM admin_users WHERE id = ANY($1::uuid[])', [staffIds]);
    await db.pool.end();
  });

  test('admin creates logistics staff accounts (weak passwords rejected)', async () => {
    const weak = await call(logistics.createStaff, {
      user: admin,
      body: { email: `qa.staff.a.${RUN}@example.test`, firstName: 'Asha', password: 'short' },
    });
    assert.equal(weak.statusCode, 400);

    const a = await call(logistics.createStaff, {
      user: admin,
      body: { email: `qa.staff.a.${RUN}@example.test`, firstName: 'Asha', lastName: 'Packer', password: 'Packing123' },
    });
    assert.equal(a.statusCode, 201, JSON.stringify(a.body));
    const b = await call(logistics.createStaff, {
      user: admin,
      body: { email: `qa.staff.b.${RUN}@example.test`, firstName: 'Bala', password: 'Packing456' },
    });
    assert.equal(b.statusCode, 201);
    staffA = { id: a.body.staff.id, adminId: a.body.staff.id, user_type: 6, first_name: 'Asha', last_name: 'Packer', email: a.body.staff.email };
    staffB = { id: b.body.staff.id, adminId: b.body.staff.id, user_type: 6, first_name: 'Bala', last_name: '', email: b.body.staff.email };

    const dup = await call(logistics.createStaff, {
      user: admin,
      body: { email: staffA.email, firstName: 'Dup', password: 'Packing123' },
    });
    assert.equal(dup.statusCode, 409);
  });

  test('a placed order starts in Processing with an Order Placed history entry', async () => {
    const r = await call(placeOrder, {
      body: {
        email: EMAIL,
        firstName: 'QA',
        lastName: 'Logistics',
        phone: '9000000009',
        address: '7 Warehouse Road',
        city: 'Noida',
        state: 'Uttar Pradesh',
        zip: '201309',
        paymentMethod: 'Direct bank transfer',
        items: [{ productId, quantity: 2 }],
      },
    });
    assert.equal(r.statusCode, 201, JSON.stringify(r.body));
    orderId = r.body.order.id;
    assert.equal(await statusOf(), 'Processing');
    const d = await detail(admin);
    assert.equal(d.body.order.customer.name, 'QA Logistics');
    assert.equal(d.body.order.items[0].quantity, 2);
    assert.equal(d.body.statusHistory[0].event, 'ORDER_PLACED');
  });

  test('unpaid orders cannot be approved; only an admin can record the payment', async () => {
    const r = await act(staffA, 'approve');
    assert.equal(r.statusCode, 409);
    assert.equal(r.body.code, 'PAYMENT_PENDING');

    const byStaff = await act(staffA, 'mark_payment_received', { note: 'UTR123' });
    assert.equal(byStaff.statusCode, 403);
    const noNote = await act(admin, 'mark_payment_received');
    assert.equal(noNote.statusCode, 400);
    const ok = await act(admin, 'mark_payment_received', { note: 'Bank transfer UTR QA123456' });
    assert.equal(ok.statusCode, 200, JSON.stringify(ok.body));
  });

  test('stages cannot be skipped', async () => {
    assert.equal((await act(staffA, 'start_packing')).statusCode, 409);
    assert.equal((await act(staffA, 'mark_packed', { packageWeightKg: 1, packageLengthCm: 1, packageBreadthCm: 1, packageHeightCm: 1 })).statusCode, 409);
    assert.equal((await act(staffA, 'create_shipment')).statusCode, 409);
  });

  test('logistics approves (and claims) the order; other staff are locked out', async () => {
    const r = await act(staffA, 'approve');
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    assert.equal(await statusOf(), 'Packing');
    const d = await detail(admin);
    assert.equal(String(d.body.order.assignedStaff.id), String(staffA.id));

    const other = await act(staffB, 'start_packing');
    assert.equal(other.statusCode, 403);
    const hidden = await detail(staffB);
    assert.equal(hidden.statusCode, 404, 'staff B must not see staff A orders');
    const list = await call(logistics.listOrders, { user: staffB, query: { q: String(orderId) } });
    assert.ok(!list.body.orders.some((o) => o.id === orderId));
  });

  test('packing requires real package weight and dimensions', async () => {
    assert.equal((await act(staffA, 'start_packing')).statusCode, 200);
    const missing = await act(staffA, 'mark_packed', { packageWeightKg: 0 });
    assert.equal(missing.statusCode, 400);
    const ok = await act(staffA, 'mark_packed', {
      packageWeightKg: 1.2,
      packageLengthCm: 30,
      packageBreadthCm: 20,
      packageHeightCm: 12,
    });
    assert.equal(ok.statusCode, 200, JSON.stringify(ok.body));
    assert.equal(await statusOf(), 'Packed');
  });

  test('logistics cannot cancel, hold, or force a status', async () => {
    assert.equal((await act(staffA, 'cancel', { note: 'nope' })).statusCode, 403);
    assert.equal((await act(staffA, 'hold', { note: 'nope' })).statusCode, 403);
    assert.equal((await act(staffA, 'deliver')).statusCode, 400);
    const legacy = await call(updateOrderStatus, { user: admin, params: { id: String(orderId) }, body: { status: 'Delivered' } });
    assert.equal(legacy.statusCode, 409);
    const legacyTransit = await call(updateOrderStatus, { user: admin, params: { id: String(orderId) }, body: { status: 'In Transit' } });
    assert.equal(legacyTransit.statusCode, 409);
  });

  test('handover is refused before an AWB exists', async () => {
    const r = await act(staffA, 'mark_handed_over');
    assert.equal(r.statusCode, 409);
    assert.equal(r.body.code, 'AWB_REQUIRED');
  });

  test('creating the Shiprocket shipment stores the AWB but keeps the order Packed', async () => {
    const before = calls.filter((u) => u.endsWith('/create/adhoc')).length;
    const r = await act(staffA, 'create_shipment');
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    assert.equal(r.body.result.awbCode, AWB);
    assert.equal(await statusOf(), 'Packed', 'a shipment API call alone must not mean In Transit');

    const sent = createPayloads.at(-1);
    assert.equal(sent.shipping_is_billing, true);
    assert.equal(sent.billing_address, '7 Warehouse Road');
    assert.equal(sent.billing_city, 'Noida');
    assert.equal(sent.billing_state, 'Uttar Pradesh');
    assert.equal(sent.billing_pincode, '201309');
    assert.equal(sent.shipping_address, '7 Warehouse Road');
    assert.equal(sent.shipping_city, 'Noida');
    assert.equal(sent.shipping_state, 'Uttar Pradesh');
    assert.equal(sent.shipping_pincode, '201309');
    assert.equal(sent.shipping_customer_name, 'QA');
    assert.equal(sent.shipping_phone, '9000000009');

    const d = await detail(admin);
    assert.equal(d.body.order.awbCode, AWB);
    assert.match(d.body.order.trackingUrl, new RegExp(AWB));
    assert.equal(d.body.shipment.status, 'AWB_ASSIGNED');
    assert.ok(d.body.shipment.pickupRequestedAt, 'pickup is requested after AWB assignment');

    const again = await act(staffA, 'create_shipment');
    assert.equal(again.statusCode, 409);
    assert.equal(calls.filter((u) => u.endsWith('/create/adhoc')).length, before + 1, 'no duplicate Shiprocket order');
  });

  test('manual handover is recorded once with staff, time and AWB; status unchanged', async () => {
    const r = await act(staffA, 'mark_handed_over', { note: 'Given to QA Express rider' });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    assert.equal(await statusOf(), 'Packed');
    const d = await detail(admin);
    assert.equal(d.body.handovers.length, 1);
    assert.equal(d.body.handovers[0].awbCode, AWB);
    assert.equal(d.body.handovers[0].handedOverBy, 'Asha Packer');
    assert.equal((await act(staffA, 'mark_handed_over')).statusCode, 409);
  });

  test('webhook requires the token and moves the order to In Transit on pickup', async () => {
    assert.equal((await webhook({ awb: AWB, current_status: 'PICKED UP' }, 'wrong')).statusCode, 401);

    const payload = {
      awb: AWB,
      current_status: 'PICKED UP',
      current_status_id: 42,
      current_timestamp: '2026-12-05 11:30:00',
      scans: [
        { date: '2026-12-05 11:30:00', activity: 'Shipment picked up', location: 'Noida', 'sr-status': '42', 'sr-status-label': 'PICKED UP' },
      ],
    };
    const r = await webhook(payload);
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    assert.equal(r.body.outcome, 'PROCESSED');
    assert.equal(await statusOf(), 'In Transit');

    const dup = await webhook(payload);
    assert.equal(dup.body.duplicate, true);
    const { rows } = await db.query('SELECT COUNT(*)::int AS n FROM tracking_events WHERE order_id = $1', [orderId]);
    assert.ok(rows[0].n >= 1);
  });

  test('a "Delivered" webhook is not trusted until Shiprocket\'s API confirms it', async () => {
    trackResponse = {
      tracking_data: {
        track_status: 1,
        shipment_status: 18,
        shipment_track: [{ current_status: 'IN TRANSIT' }],
        shipment_track_activities: [{ date: '2026-12-06 09:00:00', status: 'IN TRANSIT', activity: 'Reached hub', location: 'Delhi' }],
      },
    };
    const r = await webhook({ awb: AWB, current_status: 'DELIVERED', current_status_id: 7, current_timestamp: '2026-12-06 18:00:00' });
    assert.equal(r.statusCode, 200);
    assert.equal(r.body.outcome, 'DELIVERY_UNCONFIRMED');
    assert.equal(await statusOf(), 'In Transit');
  });

  test('verified Shiprocket tracking marks the order Delivered and stores the confirmation', async () => {
    trackResponse = {
      tracking_data: {
        track_status: 1,
        shipment_status: 7,
        shipment_track: [{ current_status: 'DELIVERED', delivered_date: '2026-12-06 18:05:00' }],
        shipment_track_activities: [
          { date: '2026-12-06 18:05:00', status: 'DELIVERED', activity: 'Delivered to customer', location: 'Noida', 'sr-status': '7', 'sr-status-label': 'DELIVERED' },
        ],
      },
    };
    const r = await act(staffA, 'sync_tracking');
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    assert.equal(await statusOf(), 'Delivered');
    const d = await detail(admin);
    assert.ok(d.body.deliveryConfirmation);
    assert.equal(new Date(d.body.deliveryConfirmation.deliveredAt).toISOString(), '2026-12-06T12:35:00.000Z');
    assert.deepEqual(d.body.availableActions.filter((a) => ['cancel', 'mark_handed_over'].includes(a)), []);

    const events = d.body.statusHistory.map((h) => h.event);
    for (const e of ['ORDER_PLACED', 'PAYMENT_RECEIVED', 'ASSIGNED', 'APPROVED_FOR_PACKING', 'PACKING_STARTED', 'PACKED', 'SHIPMENT_CREATED', 'AWB_ASSIGNED', 'HANDED_OVER', 'IN_TRANSIT', 'DELIVERED']) {
      assert.ok(events.includes(e), `history must include ${e}; got ${events.join(',')}`);
    }
    const delivered = d.body.statusHistory.find((h) => h.event === 'DELIVERED');
    assert.equal(delivered.actorType, 'shiprocket');
  });

  test('delivered orders cannot be cancelled', async () => {
    const r = await act(admin, 'cancel', { note: 'Too late' });
    assert.equal(r.statusCode, 409);
  });

  test('a failed Shiprocket call leaves the order Packed and allows a retry', async () => {
    const id = await makePackedOrder();
    failCreate = true;
    const fail = await call(logistics.runOrderAction, { user: admin, params: { id: String(id), action: 'create_shipment' } });
    assert.equal(fail.statusCode, 400);
    assert.equal(await statusOf(id), 'Packed');
    failCreate = false;
    const retry = await call(logistics.runOrderAction, { user: admin, params: { id: String(id), action: 'create_shipment' } });
    assert.equal(retry.statusCode, 200, JSON.stringify(retry.body));
    const d = await detail(admin, id);
    assert.deepEqual(d.body.shipments.map((s) => s.status), ['AWB_ASSIGNED', 'FAILED']);
  });

  test('concurrent create-shipment clicks reach Shiprocket once', async () => {
    const id = await makePackedOrder();
    const before = calls.filter((u) => u.endsWith('/create/adhoc')).length;
    const [a, b] = await Promise.all([
      call(logistics.runOrderAction, { user: admin, params: { id: String(id), action: 'create_shipment' } }),
      call(logistics.runOrderAction, { user: admin, params: { id: String(id), action: 'create_shipment' } }),
    ]);
    assert.deepEqual([a.statusCode, b.statusCode].sort(), [200, 409]);
    assert.equal(calls.filter((u) => u.endsWith('/create/adhoc')).length, before + 1);
  });

  test('admin can cancel a packed order only after cancelling its shipment; stock is restored', async () => {
    const id = await makePackedOrder();
    const stock0 = (await db.query('SELECT stock FROM products WHERE id = $1', [productId])).rows[0].stock;
    await call(logistics.runOrderAction, { user: admin, params: { id: String(id), action: 'create_shipment' } });
    const blocked = await call(logistics.runOrderAction, { user: admin, params: { id: String(id), action: 'cancel' }, body: { note: 'Customer request' } });
    assert.equal(blocked.statusCode, 409);
    assert.equal(blocked.body.code, 'SHIPMENT_ACTIVE');
    const staffCancel = await call(logistics.runOrderAction, { user: staffA, params: { id: String(id), action: 'cancel_shipment' }, body: { note: 'x' } });
    assert.equal(staffCancel.statusCode, 403);
    const shipCancel = await call(logistics.runOrderAction, { user: admin, params: { id: String(id), action: 'cancel_shipment' }, body: { note: 'Customer request' } });
    assert.equal(shipCancel.statusCode, 200, JSON.stringify(shipCancel.body));
    const cancel = await call(logistics.runOrderAction, { user: admin, params: { id: String(id), action: 'cancel' }, body: { note: 'Customer request' } });
    assert.equal(cancel.statusCode, 200, JSON.stringify(cancel.body));
    assert.equal(await statusOf(id), 'Cancelled');
    const after = await db.query('SELECT stock, (SELECT payment_status FROM orders WHERE id = $2) AS ps FROM products WHERE id = $1', [productId, id]);
    assert.equal(after.rows[0].stock, stock0 + 1);
    assert.equal(after.rows[0].ps, 'Refund Pending');
  });

  test('distinct billing address maps to billing_* and sets shipping_is_billing false', async () => {
    const id = await makePackedOrder({
      requires_gst_invoice: true,
      customer_gstin: '09AAACR5055K1Z5',
      billing_business_name: 'Makerspace Billing Co',
      billing_address: {
        recipient_name: 'Billing Desk',
        phone: '9888888888',
        address_line_1: '99 Corporate Tower',
        address_line_2: 'Floor 4',
        city: 'Gurugram',
        state: 'Haryana',
        postal_code: '122001',
        country: 'India',
      },
    });
    const r = await call(logistics.runOrderAction, { user: admin, params: { id: String(id), action: 'create_shipment' } });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    const sent = createPayloads.at(-1);
    assert.equal(sent.shipping_is_billing, false);
    assert.equal(sent.billing_customer_name, 'Billing');
    assert.equal(sent.billing_last_name, 'Desk');
    assert.equal(sent.billing_address, '99 Corporate Tower');
    assert.equal(sent.billing_address_2, 'Floor 4');
    assert.equal(sent.billing_city, 'Gurugram');
    assert.equal(sent.billing_state, 'Haryana');
    assert.equal(sent.billing_pincode, '122001');
    assert.equal(sent.billing_phone, '9888888888');
    assert.equal(sent.shipping_address, '7 Warehouse Road');
    assert.equal(sent.shipping_city, 'Noida');
    assert.equal(sent.shipping_state, 'Uttar Pradesh');
    assert.equal(sent.shipping_pincode, '201309');
    assert.equal(sent.shipping_phone, '9000000009');
  });

  test('summary counts reflect the lifecycle', async () => {
    const r = await call(logistics.getSummary, { user: admin, query: { q: 'QA Logistics' } });
    assert.equal(r.statusCode, 200);
    assert.ok(r.body.summary.delivered >= 1);
    assert.ok(r.body.summary.packed >= 1);
  });
});
