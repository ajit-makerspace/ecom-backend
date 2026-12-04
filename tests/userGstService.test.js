// GST saving must work even where the profile migration could not run
// (old schema: legal_name NOT NULL, no (user_id, gstin) unique constraint).
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';

const { default: db } = await import('../src/config/db.js');
const { upsertUserGst, resetGstColumnCache } = await import('../src/services/userGstService.js');
const { gstinError } = await import('../src/utils/validators.js');

const SCHEMA = `qa_gst_${Date.now()}`;
const USER = '00000000-0000-4000-8000-000000000001';

describe('upsertUserGst on an un-migrated database', () => {
  after(async () => {
    resetGstColumnCache();
    await db.pool.end();
  });

  test('the GSTIN from the bug report is valid', () => {
    assert.equal(gstinError('09AATCM2276L1ZO'), null);
  });

  test('saves and re-saves with legal_name filled, without ON CONFLICT', async () => {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`CREATE SCHEMA ${SCHEMA}`);
      await client.query(`SET LOCAL search_path TO ${SCHEMA}, public`);
      // Schema as created by migrations_20261123.sql, before any fix
      await client.query(`
        CREATE TABLE user_gst_numbers (
          id SERIAL PRIMARY KEY,
          user_id UUID NOT NULL,
          gstin VARCHAR(20) NOT NULL,
          legal_name VARCHAR(200) NOT NULL,
          trade_name VARCHAR(200),
          is_verified BOOLEAN NOT NULL DEFAULT FALSE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          legal_business_name VARCHAR(255),
          billing_address_id INTEGER,
          is_default BOOLEAN NOT NULL DEFAULT FALSE,
          status SMALLINT NOT NULL DEFAULT 1
        )`);
      resetGstColumnCache();

      const first = await upsertUserGst(client, USER, {
        gstin: '09AATCM2276L1ZO',
        legal_business_name: 'Makerspace masters india pvt ltd',
        trade_name: 'Makerspace masters',
        billing_address_id: 999999999, // not the user's address -> ignored, not an error
        makeDefault: true,
      });
      assert.equal(first.legal_name, 'Makerspace masters india pvt ltd');
      assert.equal(first.legal_business_name, 'Makerspace masters india pvt ltd');
      assert.equal(first.is_default, true);
      assert.equal(first.billing_address_id, null);

      const again = await upsertUserGst(client, USER, {
        gstin: '09AATCM2276L1ZO',
        legal_business_name: 'Makerspace Masters India Private Limited',
      });
      assert.equal(again.id, first.id, 'same GSTIN updates the existing row');
      assert.equal(again.legal_name, 'Makerspace Masters India Private Limited');
      const { rows } = await client.query('SELECT COUNT(*)::int AS n FROM user_gst_numbers');
      assert.equal(rows[0].n, 1);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
