// Customer profile: GST numbers, addresses and validation. Uses the configured DB; cleans up.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';

const { default: db } = await import('../src/config/db.js');
const { ensureProfileSchema } = await import('../src/services/profileSchema.js');
const profile = await import('../src/controllers/user/userProfileController.js');
const { gstinError, normalizeIndianPhone } = await import('../src/utils/validators.js');

const RUN = Date.now();
const VALID_GSTIN = '27AAPFU0939F1ZV'; // real-format GSTIN with a correct check digit
let user;
let other;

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
async function call(handler, u, { body = {}, params = {} } = {}) {
  const r = res();
  await handler({ user: u, body, params }, r);
  return r;
}

const goodAddress = (over = {}) => ({
  address_type: 'shipping',
  first_name: 'Riya',
  last_name: 'Sharma',
  phone: '+91 98765 01234',
  address_line_1: '14 Sector 62 Road',
  city: 'Noida',
  state: 'uttar pradesh',
  postal_code: '201309',
  country: 'India',
  ...over,
});

describe('Customer profile validation & GST', () => {
  before(async () => {
    await ensureProfileSchema();
    const mk = async (tag) =>
      (
        await db.query(
          `INSERT INTO users (email, password_hash, first_name, status, role) VALUES ($1, 'x', 'QA', 1, 2) RETURNING id, email`,
          [`qa.profile.${tag}.${RUN}@example.test`]
        )
      ).rows[0];
    user = await mk('a');
    other = await mk('b');
  });

  after(async () => {
    await db.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [[user.id, other.id]]);
    await db.pool.end();
  });

  test('validators: GSTIN check digit and phone normalisation', () => {
    assert.equal(gstinError(VALID_GSTIN), null);
    assert.match(gstinError('29ABCDE1234F1Z5'), /check digit/);
    assert.match(gstinError('99ABCDE1234F1Z5'), /state code/);
    assert.equal(normalizeIndianPhone('+91 98765-01234'), '9876501234');
  });

  test('adding a GST number now saves (legal_name NOT NULL no longer blocks it)', async () => {
    const r = await call(profile.createUserGstNumber, user, {
      body: { gstin: VALID_GSTIN.toLowerCase(), legal_business_name: 'Acme Innovations Pvt Ltd' },
    });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    assert.equal(r.body.gstNumber.gstin, VALID_GSTIN);
    assert.equal(r.body.gstNumber.is_default, true, 'first GSTIN becomes default');
  });

  test('GST requires a real business name and a valid GSTIN', async () => {
    const noName = await call(profile.createUserGstNumber, user, { body: { gstin: VALID_GSTIN, legal_business_name: '' } });
    assert.equal(noName.statusCode, 400);
    assert.ok(noName.body.errors.legal_business_name);
    const badGst = await call(profile.createUserGstNumber, user, { body: { gstin: '29ABCDE1234F1Z5', legal_business_name: 'Acme' } });
    assert.equal(badGst.statusCode, 400);
    assert.ok(badGst.body.errors.gstin);
  });

  test('profile save with a GSTIN but no business name is rejected (no made-up default name)', async () => {
    const r = await call(profile.updateProfile, user, { body: { first_name: 'Riya', gstin: VALID_GSTIN } });
    assert.equal(r.statusCode, 400);
    assert.ok(r.body.errors.legal_business_name);
  });

  test('profile rejects letters in the phone and digits in names', async () => {
    const r = await call(profile.updateProfile, user, { body: { first_name: 'Riya2', phone: '98765abc10' } });
    assert.equal(r.statusCode, 400);
    assert.ok(r.body.errors.first_name);
    assert.ok(r.body.errors.phone);
    const ok = await call(profile.updateProfile, user, { body: { first_name: 'Riya', last_name: 'Sharma', phone: '098765 01234' } });
    assert.equal(ok.statusCode, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.user.phone, '9876501234');
  });

  test('address validation: phone, PIN, state and country', async () => {
    const r = await call(profile.createAddress, user, {
      body: goodAddress({ phone: 'abc', postal_code: '12AB', state: 'Atlantis', country: 'USA' }),
    });
    assert.equal(r.statusCode, 400);
    for (const f of ['phone', 'postal_code', 'state', 'country']) assert.ok(r.body.errors[f], `expected error for ${f}`);
  });

  test('default shipping and default billing addresses are independent', async () => {
    const ship = await call(profile.createAddress, user, { body: goodAddress({ is_default: true }) });
    assert.equal(ship.statusCode, 201, JSON.stringify(ship.body));
    assert.equal(ship.body.address.state, 'Uttar Pradesh', 'state normalised to the canonical name');
    assert.equal(ship.body.address.phone, '9876501234');
    const bill = await call(profile.createAddress, user, {
      body: goodAddress({ address_type: 'billing', address_line_1: '2 Office Park', is_default: true }),
    });
    assert.equal(bill.statusCode, 201);
    const { rows } = await db.query(
      'SELECT address_type, is_default FROM user_addresses WHERE user_id = $1 ORDER BY id',
      [user.id]
    );
    assert.deepEqual(rows, [
      { address_type: 'shipping', is_default: true },
      { address_type: 'billing', is_default: true },
    ]);
  });

  test("a GSTIN cannot be linked to another customer's address", async () => {
    const theirs = await call(profile.createAddress, other, { body: goodAddress() });
    const r = await call(profile.createUserGstNumber, user, {
      body: { gstin: VALID_GSTIN, legal_business_name: 'Acme', billing_address_id: theirs.body.address.id },
    });
    assert.equal(r.statusCode, 400);
    assert.ok(r.body.errors.billing_address_id);
  });

  test('editing a GST number can change the GSTIN', async () => {
    const { rows } = await db.query('SELECT id FROM user_gst_numbers WHERE user_id = $1', [user.id]);
    const r = await call(profile.updateUserGstNumber, user, {
      params: { id: String(rows[0].id) },
      body: { gstin: '27AAPFU0939F1ZV', legal_business_name: 'Acme Innovations Private Limited', trade_name: '' },
    });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    assert.equal(r.body.gstNumber.legal_business_name, 'Acme Innovations Private Limited');
    assert.equal(r.body.gstNumber.trade_name, null);
  });
});
