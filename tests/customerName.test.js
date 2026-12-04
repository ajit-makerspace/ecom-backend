// Order customer names: snapshot for label/invoice, current account name for screens & later emails.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.SMTP_HOST = '127.0.0.1';
process.env.SMTP_PORT = '1';

const { default: db } = await import('../src/config/db.js');
const { ensureLogisticsSchema } = await import('../src/services/logisticsSchema.js');
const logistics = await import('../src/controllers/admin/logisticsController.js');
const { getOrders } = await import('../src/controllers/admin/orderController.js');
const { currentCustomerName, isPlaceholderName } = await import('../src/utils/customerName.js');
const { stopTrackingSyncCron } = await import('../src/services/trackingService.js');

const RUN = Date.now();
const EMAIL = `aman.h.${RUN}@example.test`;
const LOCAL = EMAIL.split('@')[0];
let user;
let orderId;
let admin;

const res = () => ({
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
});
const call = async (h, req) => {
  const r = res();
  await h({ query: {}, params: {}, body: {}, ...req }, r);
  return r;
};

describe('Order customer name after an account rename', () => {
  before(async () => {
    await ensureLogisticsSchema();
    // Email-code sign-up: first_name defaults to the email prefix
    user = (
      await db.query(
        `INSERT INTO users (email, password_hash, first_name, last_name, status, role) VALUES ($1, 'x', $2, '', 1, 2) RETURNING id`,
        [EMAIL, LOCAL]
      )
    ).rows[0];
    orderId = (
      await db.query(
        `INSERT INTO orders (order_number, user_id, customer_name, customer_email, status, payment_status, total_amount)
         VALUES ($1, $2, $3, $4, 'Processing', 'Paid', 100) RETURNING id`,
        [`QA-NAME-${RUN}`, user.id, LOCAL, EMAIL]
      )
    ).rows[0].id;
    const a = await db.query(
      `INSERT INTO admin_users (email, password_hash, first_name, user_type, status) VALUES ($1, 'x', 'QA', 1, 1) RETURNING id`,
      [`qa.name.admin.${RUN}@example.test`]
    );
    admin = { id: a.rows[0].id, adminId: a.rows[0].id, user_type: 1, first_name: 'QA', email: 'qa@example.test' };
  });

  after(async () => {
    stopTrackingSyncCron();
    await db.query('DELETE FROM orders WHERE id = $1', [orderId]);
    await db.query('DELETE FROM users WHERE id = $1', [user.id]);
    await db.query('DELETE FROM admin_users WHERE id = $1', [admin.id]);
    await db.pool.end();
  });

  test('email-prefix account names are treated as placeholders', () => {
    assert.equal(isPlaceholderName(LOCAL, '', EMAIL), true);
    assert.equal(isPlaceholderName('Aman', 'Hiranwal', EMAIL), false);
  });

  test('before the rename, screens show the order name', async () => {
    const r = await call(logistics.getOrderDetail, { user: admin, params: { id: String(orderId) } });
    assert.equal(r.body.order.customer.name, LOCAL);
  });

  test('after the rename, admin lists, order detail and emails use the new name', async () => {
    await db.query(`UPDATE users SET first_name = 'Aman', last_name = 'Hiranwal' WHERE id = $1`, [user.id]);

    const detail = await call(logistics.getOrderDetail, { user: admin, params: { id: String(orderId) } });
    assert.equal(detail.body.order.customer.name, 'Aman Hiranwal');
    assert.equal(detail.body.order.customer.shipToName, LOCAL, 'label/invoice snapshot is unchanged');

    const list = await call(logistics.listOrders, { user: admin, query: { q: 'hiranwal' } });
    const row = list.body.orders.find((o) => o.id === orderId);
    assert.ok(row, 'search by the new name finds the order');
    assert.equal(row.customerName, 'Aman Hiranwal');

    const dash = await call(getOrders, { user: admin });
    assert.equal(dash.body.orders.find((o) => String(o.id) === String(orderId)).customerName, 'Aman Hiranwal');

    const { rows } = await db.query('SELECT * FROM orders WHERE id = $1', [orderId]);
    assert.equal(await currentCustomerName(db, rows[0]), 'Aman Hiranwal');
    assert.equal(rows[0].customer_name, LOCAL, 'stored order name is not rewritten');
  });
});
