import db from '../../config/db.js';

// DPDP Act, 2023 (Sec. 8(5) / Rule 6) server-side PII masking helpers
function maskEmail(email) {
  const raw = String(email || '').trim();
  const atIndex = raw.indexOf('@');
  if (atIndex <= 0) return '—';
  const local = raw.slice(0, atIndex);
  const domain = raw.slice(atIndex + 1);
  const visible = local.length >= 2 ? local.slice(0, 2) : local.slice(0, 1);
  return `${visible}***@${domain}`;
}

function maskPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (!digits) return '—';
  if (digits.length <= 4) return '******';
  return `${'*'.repeat(Math.max(6, digits.length - 4))}${digits.slice(-4)}`;
}

function maskAddress(address) {
  const raw = String(address || '').trim();
  if (!raw || raw === 'No address on file') return 'No address on file';
  const parts = raw.split(',').map((p) => p.trim()).filter(Boolean);
  // Keep only city/state region in roster to avoid exposing street-level PII
  if (parts.length >= 2) {
    return parts.slice(-2).join(', ');
  }
  return 'Protected location';
}

// Get All Customers with Lifetime Spend, Masked PII & Orders Count
export const getCustomers = async (req, res) => {
  try {
    const { rows } = await db.query(`
      SELECT 
        u.id,
        CONCAT(u.first_name, ' ', COALESCE(u.last_name, '')) AS name,
        u.email,
        u.phone,
        u.profile_image_url AS avatar,
        u.status,
        u.deleted_at,
        u.created_at AS "joinedDate",
        u.last_login_at AS "lastLoginAt",
        COALESCE(o.orders_count, 0)::int AS "ordersCount",
        COALESCE(o.total_spent, 0)::numeric AS "totalSpent",
        COALESCE(
          (
            SELECT CONCAT(ua.address_line_1, ', ', ua.city, ', ', ua.state, ' ', ua.postal_code)
            FROM user_addresses ua
            WHERE ua.user_id = u.id
            ORDER BY ua.is_default DESC, ua.created_at DESC
            LIMIT 1
          ),
          'No address on file'
        ) AS address
      FROM users u
      LEFT JOIN (
        SELECT 
          user_id,
          COUNT(id)::int AS orders_count,
          SUM(total_amount)::numeric AS total_spent
        FROM orders
        GROUP BY user_id
      ) o ON u.id = o.user_id
      WHERE LOWER(u.email) NOT IN (SELECT LOWER(email) FROM admin_users)
        AND (u.password_hash IS NULL OR u.password_hash != 'LINKED_ADMIN')
      ORDER BY u.created_at DESC
    `);

    const customers = rows.map((c) => {
      const totalSpent = parseFloat(c.totalSpent || 0);
      const isActive = c.status === 1 && !c.deleted_at;
      let tier = isActive ? 'Active' : 'Inactive';
      if (isActive && totalSpent >= 5000) {
        tier = 'VIP';
      }

      return {
        id: c.id,
        name: c.name.trim() || maskEmail(c.email),
        email: maskEmail(c.email),
        phone: maskPhone(c.phone),
        avatar: c.avatar || 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=150&q=80',
        status: tier,
        isDeleted: Boolean(c.deleted_at),
        isMasked: true,
        joinedDate: new Date(c.joinedDate).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
        ordersCount: c.ordersCount,
        totalOrders: c.ordersCount,
        totalSpent,
        address: maskAddress(c.address),
      };
    });

    return res.json({
      success: true,
      count: customers.length,
      customers,
    });
  } catch (err) {
    console.error('Get Admin Customers Error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch customers roster.' });
  }
};

// Update Customer Status (Active / Inactive)
export const updateCustomerStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;

    const statusInt = String(status).toLowerCase() === 'active' || status === 1 ? 1 : 0;

    const { rows } = await db.query(
      `UPDATE users
       SET
         status = $1::smallint,
         deleted_at = CASE WHEN $1::smallint = 1 THEN NULL ELSE deleted_at END,
         first_name = CASE
           WHEN $1::smallint = 1 AND first_name = 'Deleted User' THEN split_part(email, '@', 1)
           ELSE first_name
         END,
         updated_at = NOW()
       WHERE id = $2
       RETURNING id, email, first_name, last_name, status`,
      [statusInt, id]
    );

    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Customer not found.' });
    }

    if (statusInt === 0) {
      await db.query('DELETE FROM public.refresh_tokens WHERE user_id = $1', [id]);
    }

    const c = rows[0];
    return res.json({
      success: true,
      message: 'Customer status updated.',
      customer: {
        id: c.id,
        status: c.status === 1 ? 'Active' : 'Inactive',
      },
    });
  } catch (err) {
    console.error('Update Customer Status Error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update customer status.' });
  }
};
