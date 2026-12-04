import db from '../config/db.js';

/**
 * Single write path for customer GST numbers (profile, GST tab, checkout).
 *
 * Works on every schema variant seen in deployments, without depending on the
 * profile migration having run:
 *  - fills the legacy `legal_name` column (NOT NULL on older databases) when it exists;
 *  - doesn't rely on a (user_id, gstin) unique constraint for ON CONFLICT.
 */

let columnsPromise = null;
async function gstColumns(queryable) {
  if (!columnsPromise) {
    columnsPromise = queryable
      .query(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = 'user_gst_numbers'`
      )
      .then(({ rows }) => new Set(rows.map((r) => r.column_name)))
      .catch((err) => {
        columnsPromise = null;
        throw err;
      });
  }
  return columnsPromise;
}

/** Test hook: forget cached columns (after a schema change). */
export function resetGstColumnCache() {
  columnsPromise = null;
}

/**
 * Insert or update a user's GSTIN.
 * @param {{query: Function}} queryable db or a transaction client
 * @returns {Promise<object>} the saved row
 */
export async function upsertUserGst(
  queryable,
  userId,
  { gstin, legal_business_name, trade_name = null, billing_address_id = null, makeDefault = false }
) {
  const cols = await gstColumns(queryable);
  const hasLegalName = cols.has('legal_name');
  const name = String(legal_business_name).trim();

  // Only ever link the user's own address
  if (billing_address_id !== null && billing_address_id !== undefined && billing_address_id !== '') {
    const { rows: own } = await queryable.query(
      'SELECT id FROM user_addresses WHERE id = $1 AND user_id = $2',
      [Number(billing_address_id), userId]
    );
    billing_address_id = own.length ? own[0].id : null;
  } else {
    billing_address_id = null;
  }

  const { rows: countRows } = await queryable.query(
    'SELECT COUNT(*)::int AS n FROM user_gst_numbers WHERE user_id = $1 AND status = 1',
    [userId]
  );
  const shouldBeDefault = Boolean(makeDefault) || countRows[0].n === 0;
  if (shouldBeDefault) {
    await queryable.query('UPDATE user_gst_numbers SET is_default = FALSE WHERE user_id = $1', [userId]);
  }

  const { rows: existing } = await queryable.query(
    'SELECT id FROM user_gst_numbers WHERE user_id = $1 AND UPPER(gstin) = UPPER($2) ORDER BY id LIMIT 1',
    [userId, gstin]
  );

  if (existing.length > 0) {
    const { rows } = await queryable.query(
      `UPDATE user_gst_numbers
       SET gstin = $2,
           legal_business_name = $3::text,
           ${hasLegalName ? 'legal_name = LEFT($3::text, 200),' : ''}
           trade_name = COALESCE($4, trade_name),
           billing_address_id = COALESCE($5, billing_address_id),
           is_default = CASE WHEN $6 THEN TRUE ELSE is_default END,
           status = 1,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [existing[0].id, gstin, name, trade_name, billing_address_id, shouldBeDefault]
    );
    return rows[0];
  }

  const { rows } = await queryable.query(
    `INSERT INTO user_gst_numbers (
       user_id, gstin, legal_business_name, ${hasLegalName ? 'legal_name, ' : ''}trade_name,
       billing_address_id, is_default, status, created_at, updated_at
     ) VALUES ($1, $2, $3::text, ${hasLegalName ? 'LEFT($3::text, 200), ' : ''}$4, $5, $6, 1, NOW(), NOW())
     RETURNING *`,
    [userId, gstin, name, trade_name, billing_address_id, shouldBeDefault]
  );
  return rows[0];
}

/** SQL fragment for UPDATE statements that change the business name ($n = new name). */
export async function legalNameSetClause(queryable, paramRef) {
  const cols = await gstColumns(queryable);
  return cols.has('legal_name') ? `legal_name = COALESCE(LEFT(${paramRef}::text, 200), legal_name),` : '';
}

export default { upsertUserGst, legalNameSetClause, resetGstColumnCache };
