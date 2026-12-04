// Customer name resolution for orders.
//
// orders.customer_name is a snapshot taken at checkout: the delivery recipient
// printed on the courier label and invoice. It must not change afterwards.
// Screens and later emails greet the customer by their *current* account name,
// so a rename after ordering (e.g. "aman.h" -> "Aman Hiranwal") shows up there.
//
// Accounts created via email OTP get first_name = the email's local part
// ("aman.h"). That placeholder is never preferred over a real recipient name.

/** SQL expression for the display name. Needs `o` (orders) LEFT JOIN `u` (users). */
export const CUSTOMER_DISPLAY_NAME_SQL = `
  CASE
    WHEN u.id IS NULL
      OR NULLIF(TRIM(CONCAT_WS(' ', NULLIF(TRIM(u.first_name), ''), NULLIF(TRIM(u.last_name), ''))), '') IS NULL
      OR (LOWER(TRIM(u.first_name)) = LOWER(SPLIT_PART(u.email, '@', 1)) AND COALESCE(TRIM(u.last_name), '') = '')
    THEN o.customer_name
    ELSE TRIM(CONCAT_WS(' ', NULLIF(TRIM(u.first_name), ''), NULLIF(TRIM(u.last_name), '')))
  END`;

export function isPlaceholderName(firstName, lastName, email) {
  const first = String(firstName || '').trim();
  if (!first) return true;
  const local = String(email || '').split('@')[0].toLowerCase();
  return first.toLowerCase() === local && !String(lastName || '').trim();
}

/**
 * Current display name for an order's customer (falls back to the snapshot).
 * @param {{query: Function}} queryable db or client
 * @param {{user_id?: string, customer_name?: string}} order
 */
export async function currentCustomerName(queryable, order) {
  if (order?.user_id) {
    try {
      const { rows } = await queryable.query('SELECT first_name, last_name, email FROM users WHERE id = $1', [
        order.user_id,
      ]);
      const u = rows[0];
      if (u && !isPlaceholderName(u.first_name, u.last_name, u.email)) {
        return `${String(u.first_name).trim()} ${String(u.last_name || '').trim()}`.trim();
      }
    } catch {
      // fall back to the snapshot
    }
  }
  return order?.customer_name || 'Valued Customer';
}

export default { CUSTOMER_DISPLAY_NAME_SQL, isPlaceholderName, currentCustomerName };
