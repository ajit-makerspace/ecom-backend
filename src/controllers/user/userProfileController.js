import crypto from 'node:crypto';
import db from '../../config/db.js';
import { ensureProfileSchema } from '../../services/profileSchema.js';
import { upsertUserGst, legalNameSetClause } from '../../services/userGstService.js';
import { lookupIndianPincode } from '../../services/pincodeLookupService.js';
import {
  ValidationError,
  normalizeIndianPhone,
  isValidIndianPhone,
  isValidPersonName,
  validateAddress,
  validateGstDetails,
} from '../../utils/validators.js';

// Get Authenticated Customer Profile
export const getProfile = async (req, res) => {
  try {
    const userId = req.user.id;

    const { rows } = await db.query(
      `SELECT id, email, first_name, last_name, phone, date_of_birth, gender, profile_image_url, role, status, created_at, last_login_at
       FROM users WHERE id = $1`,
      [userId]
    );

    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }

    const user = rows[0];

    const addrRes = await db.query(
      `SELECT * FROM user_addresses WHERE user_id = $1 ORDER BY is_default DESC, created_at DESC`,
      [userId]
    );

    const gstRes = await db.query(
      `SELECT * FROM user_gst_numbers WHERE user_id = $1 AND status = 1 ORDER BY is_default DESC, created_at DESC`,
      [userId]
    );
    const gstNumbers = gstRes.rows;
    const defaultGst = gstNumbers.find((g) => g.is_default) || gstNumbers[0] || null;

    return res.json({
      success: true,
      user: {
        id: user.id,
        email: user.email,
        firstName: user.first_name,
        lastName: user.last_name,
        phone: user.phone,
        dateOfBirth: user.date_of_birth,
        gender: user.gender,
        profileImageUrl: user.profile_image_url,
        role: 'Customer',
        status: user.status === 1 ? 'Active' : 'Inactive',
        createdAt: user.created_at,
        lastLoginAt: user.last_login_at,
        addresses: addrRes.rows,
        gstin: defaultGst?.gstin || '',
        legalBusinessName: defaultGst?.legal_business_name || '',
        tradeName: defaultGst?.trade_name || '',
        gstProfile: defaultGst,
        gstNumbers: gstNumbers,
      },
    });
  } catch (err) {
    console.error('Get Profile Error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch user profile.' });
  }
};


// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

function sendValidation(res, err) {
  return res.status(400).json({ success: false, message: err.message, errors: err.errors });
}

function handleError(res, err, label, fallback) {
  if (err instanceof ValidationError) return sendValidation(res, err);
  if (err?.code === '23505') {
    return res.status(409).json({ success: false, message: 'This GSTIN is already saved on your account.', errors: { gstin: 'Already saved.' } });
  }
  console.error(`${label}:`, {
    code: err?.code,
    message: err?.message,
    detail: err?.detail,
    column: err?.column,
    constraint: err?.constraint,
  });
  return res.status(500).json({ success: false, message: fallback, code: err?.code });
}

/** The billing address linked to a GSTIN must belong to the same user. */
async function assertOwnAddress(userId, addressId) {
  if (addressId === null || addressId === undefined) return;
  const { rows } = await db.query('SELECT id FROM user_addresses WHERE id = $1 AND user_id = $2', [addressId, userId]);
  if (rows.length === 0) throw new ValidationError({ billing_address_id: 'Select one of your saved addresses.' });
}

/** Runs the profile migration but never blocks a request on it (logged in profileSchema.js). */
const tryProfileSchema = () => ensureProfileSchema().catch(() => {});

/** Insert or update a GSTIN for a user (shared by profile save and the GST tab). */
async function upsertGst(userId, details) {
  await tryProfileSchema();
  return upsertUserGst(db, userId, details);
}

// ---------------------------------------------------------------------------
// Profile
// ---------------------------------------------------------------------------

export const updateProfile = async (req, res) => {
  try {
    const userId = req.user.id;
    const { first_name, last_name, phone, date_of_birth, gender, profile_image_url, gstin, legal_business_name, trade_name } = req.body;

    const errors = {};
    const cleanFirstName = first_name !== undefined ? String(first_name).trim() : null;
    const cleanLastName = last_name !== undefined ? String(last_name).trim() : null;
    if (cleanFirstName !== null && !isValidPersonName(cleanFirstName)) errors.first_name = 'Enter a valid first name (letters only).';
    if (cleanLastName && !isValidPersonName(cleanLastName)) errors.last_name = 'Last name can only contain letters.';

    let cleanPhone = null;
    if (phone !== undefined && String(phone).trim() !== '') {
      cleanPhone = normalizeIndianPhone(phone);
      if (!isValidIndianPhone(cleanPhone)) errors.phone = 'Enter a valid 10-digit Indian mobile number.';
    }

    let cleanDob = null;
    if (date_of_birth) {
      const dobStr = String(date_of_birth).slice(0, 10);
      const d = new Date(`${dobStr}T00:00:00Z`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dobStr) || isNaN(d.getTime())) {
        errors.date_of_birth = 'Enter a valid date of birth.';
      } else {
        const now = new Date();
        const cutoff18 = new Date(Date.UTC(now.getUTCFullYear() - 18, now.getUTCMonth(), now.getUTCDate()));
        const cutoff120 = new Date(Date.UTC(now.getUTCFullYear() - 120, now.getUTCMonth(), now.getUTCDate()));
        if (d > cutoff18) {
          errors.date_of_birth = 'You must be at least 18 years old.';
        } else if (d < cutoff120) {
          errors.date_of_birth = 'Enter a valid date of birth.';
        } else {
          cleanDob = dobStr;
        }
      }
    }

    const allowedGenders = ['Male', 'Female', 'Other', 'Prefer not to say'];
    const cleanGender = gender ? String(gender).trim() : null;
    if (cleanGender && !allowedGenders.includes(cleanGender)) errors.gender = 'Select a valid gender.';

    // GSTIN is optional on the profile, but if given it needs a real business name (never a made-up default).
    let gstDetails = null;
    const gstinGiven = gstin !== undefined && String(gstin).trim() !== '';
    if (gstinGiven) {
      try {
        gstDetails = validateGstDetails({ gstin, legal_business_name: legal_business_name ?? '', trade_name });
      } catch (e) {
        if (e instanceof ValidationError) Object.assign(errors, e.errors);
        else throw e;
      }
    }

    if (Object.keys(errors).length) throw new ValidationError(errors);

    const { rows } = await db.query(
      `UPDATE users
       SET first_name = COALESCE($2, first_name),
           last_name = COALESCE($3, last_name),
           phone = COALESCE($4, phone),
           date_of_birth = COALESCE($5, date_of_birth),
           gender = COALESCE($6, gender),
           profile_image_url = COALESCE($7, profile_image_url),
           updated_at = NOW()
       WHERE id = $1
       RETURNING id, email, first_name, last_name, phone, date_of_birth, gender, profile_image_url, role, status`,
      [userId, cleanFirstName, cleanLastName, cleanPhone, cleanDob, cleanGender, profile_image_url !== undefined ? profile_image_url : null]
    );
    if (rows.length === 0) return res.status(404).json({ success: false, message: 'User not found.' });
    const u = rows[0];

    let gst = null;
    if (gstDetails) {
      gst = await upsertGst(userId, gstDetails);
    } else {
      const existing = await db.query(
        'SELECT * FROM user_gst_numbers WHERE user_id = $1 AND status = 1 ORDER BY is_default DESC, updated_at DESC LIMIT 1',
        [userId]
      );
      gst = existing.rows[0] || null;
    }

    return res.json({
      success: true,
      message: 'Profile updated successfully.',
      user: {
        id: u.id,
        email: u.email,
        firstName: u.first_name,
        lastName: u.last_name,
        phone: u.phone,
        dateOfBirth: u.date_of_birth,
        gender: u.gender,
        profileImageUrl: u.profile_image_url,
        role: 'Customer',
        status: u.status === 1 ? 'Active' : 'Inactive',
        gstin: gst?.gstin || '',
        legalBusinessName: gst?.legal_business_name || '',
        tradeName: gst?.trade_name || '',
      },
    });
  } catch (err) {
    return handleError(res, err, 'Update Profile Error', 'Failed to update profile.');
  }
};

// ---------------------------------------------------------------------------
// Addresses
// ---------------------------------------------------------------------------

export const getAddresses = async (req, res) => {
  try {
    const { rows } = await db.query(
      'SELECT * FROM user_addresses WHERE user_id = $1 ORDER BY is_default DESC, created_at DESC',
      [req.user.id]
    );
    return res.json({ success: true, count: rows.length, addresses: rows });
  } catch (err) {
    return handleError(res, err, 'Get Addresses Error', 'Failed to fetch addresses.');
  }
};

/** Only one default per address type (shipping / billing), not one overall. */
async function clearDefault(userId, addressType, exceptId = null) {
  await db.query(
    `UPDATE user_addresses SET is_default = FALSE
     WHERE user_id = $1 AND address_type = $2 AND ($3::int IS NULL OR id <> $3)`,
    [userId, addressType, exceptId]
  );
}

export const createAddress = async (req, res) => {
  try {
    const userId = req.user.id;
    const a = validateAddress(req.body);

    // First address of a type becomes its default automatically.
    const { rows: existing } = await db.query(
      'SELECT COUNT(*)::int AS n FROM user_addresses WHERE user_id = $1 AND address_type = $2',
      [userId, a.address_type]
    );
    const isDefault = a.is_default || existing[0].n === 0;
    if (isDefault) await clearDefault(userId, a.address_type);

    const { rows } = await db.query(
      `INSERT INTO user_addresses (user_id, address_type, first_name, last_name, phone, address_line_1, address_line_2,
                                   city, state, postal_code, country, is_default, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW(), NOW())
       RETURNING *`,
      [userId, a.address_type, a.first_name, a.last_name, a.phone, a.address_line_1, a.address_line_2, a.city, a.state, a.postal_code, a.country, isDefault]
    );
    return res.status(201).json({ success: true, message: 'Address added successfully.', address: rows[0] });
  } catch (err) {
    return handleError(res, err, 'Create Address Error', 'Failed to create address.');
  }
};

export const updateAddress = async (req, res) => {
  try {
    const userId = req.user.id;
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id)) return res.status(400).json({ success: false, message: 'Invalid address id.' });
    const a = validateAddress(req.body);

    if (a.is_default) await clearDefault(userId, a.address_type, id);

    const { rows } = await db.query(
      `UPDATE user_addresses
       SET address_type = $1, first_name = $2, last_name = $3, phone = $4, address_line_1 = $5, address_line_2 = $6,
           city = $7, state = $8, postal_code = $9, country = $10, is_default = $11, updated_at = NOW()
       WHERE id = $12 AND user_id = $13
       RETURNING *`,
      [a.address_type, a.first_name, a.last_name, a.phone, a.address_line_1, a.address_line_2, a.city, a.state, a.postal_code, a.country, a.is_default, id, userId]
    );
    if (rows.length === 0) return res.status(404).json({ success: false, message: 'Address not found or unauthorized.' });
    return res.json({ success: true, message: 'Address updated successfully.', address: rows[0] });
  } catch (err) {
    return handleError(res, err, 'Update Address Error', 'Failed to update address.');
  }
};

export const deleteAddress = async (req, res) => {
  try {
    const userId = req.user.id;
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id)) return res.status(400).json({ success: false, message: 'Invalid address id.' });
    const { rows } = await db.query(
      'DELETE FROM user_addresses WHERE id = $1 AND user_id = $2 RETURNING id, address_type, is_default',
      [id, userId]
    );
    if (rows.length === 0) return res.status(404).json({ success: false, message: 'Address not found or unauthorized.' });

    // Keep a default for that type if any addresses of it remain.
    if (rows[0].is_default) {
      await db.query(
        `UPDATE user_addresses SET is_default = TRUE
         WHERE id = (SELECT id FROM user_addresses WHERE user_id = $1 AND address_type = $2 ORDER BY updated_at DESC LIMIT 1)`,
        [userId, rows[0].address_type]
      );
    }
    return res.json({ success: true, message: 'Address removed successfully.' });
  } catch (err) {
    return handleError(res, err, 'Delete Address Error', 'Failed to delete address.');
  }
};

// ---------------------------------------------------------------------------
// GST numbers
// ---------------------------------------------------------------------------

export const getUserGstNumbers = async (req, res) => {
  try {
    await tryProfileSchema();
    const { rows } = await db.query(
      `SELECT ugn.*,
              ua.first_name AS addr_first_name, ua.last_name AS addr_last_name,
              ua.address_line_1, ua.address_line_2, ua.city, ua.state, ua.postal_code, ua.country
       FROM user_gst_numbers ugn
       LEFT JOIN user_addresses ua ON ugn.billing_address_id = ua.id AND ua.user_id = ugn.user_id
       WHERE ugn.user_id = $1 AND ugn.status = 1
       ORDER BY ugn.is_default DESC, ugn.created_at DESC`,
      [req.user.id]
    );
    return res.json({ success: true, gstNumbers: rows });
  } catch (err) {
    return handleError(res, err, 'Get GST Numbers Error', 'Failed to fetch GST numbers.');
  }
};

export const createUserGstNumber = async (req, res) => {
  try {
    const userId = req.user.id;
    const d = validateGstDetails(req.body);
    await assertOwnAddress(userId, d.billing_address_id);
    const gstNumber = await upsertGst(userId, { ...d, makeDefault: Boolean(req.body.is_default) });
    return res.json({ success: true, message: 'GST number saved successfully.', gstNumber });
  } catch (err) {
    return handleError(res, err, 'Create GST Number Error', 'Failed to save GST number.');
  }
};

export const updateUserGstNumber = async (req, res) => {
  try {
    await tryProfileSchema();
    const userId = req.user.id;
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id)) return res.status(400).json({ success: false, message: 'Invalid GST record.' });

    const d = validateGstDetails(req.body, { requireGstin: false });
    await assertOwnAddress(userId, d.billing_address_id);

    if (req.body.is_default) {
      await db.query('UPDATE user_gst_numbers SET is_default = FALSE WHERE user_id = $1 AND id <> $2', [userId, id]);
    }

    const legalNameSql = await legalNameSetClause(db, '$2');
    const { rows } = await db.query(
      `UPDATE user_gst_numbers
       SET gstin = COALESCE($1, gstin),
           legal_business_name = COALESCE($2::text, legal_business_name),
           ${legalNameSql}
           trade_name = CASE WHEN $3::boolean THEN $4 ELSE trade_name END,
           billing_address_id = CASE WHEN $5::boolean THEN $6::int ELSE billing_address_id END,
           is_default = COALESCE($7, is_default),
           updated_at = NOW()
       WHERE id = $8 AND user_id = $9
       RETURNING *`,
      [
        d.gstin ?? null,
        d.legal_business_name ?? null,
        d.trade_name !== undefined,
        d.trade_name ?? null,
        d.billing_address_id !== undefined,
        d.billing_address_id ?? null,
        req.body.is_default !== undefined ? Boolean(req.body.is_default) : null,
        id,
        userId,
      ]
    );
    if (rows.length === 0) return res.status(404).json({ success: false, message: 'GST number not found.' });
    return res.json({ success: true, message: 'GST number updated successfully.', gstNumber: rows[0] });
  } catch (err) {
    return handleError(res, err, 'Update GST Number Error', 'Failed to update GST number.');
  }
};

export const deleteUserGstNumber = async (req, res) => {
  try {
    const userId = req.user.id;
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id)) return res.status(400).json({ success: false, message: 'Invalid GST record.' });
    const { rows } = await db.query(
      'DELETE FROM user_gst_numbers WHERE id = $1 AND user_id = $2 RETURNING is_default',
      [id, userId]
    );
    if (rows.length === 0) return res.status(404).json({ success: false, message: 'GST number not found.' });
    if (rows[0].is_default) {
      await db.query(
        `UPDATE user_gst_numbers SET is_default = TRUE
         WHERE id = (SELECT id FROM user_gst_numbers WHERE user_id = $1 AND status = 1 ORDER BY updated_at DESC LIMIT 1)`,
        [userId]
      );
    }
    return res.json({ success: true, message: 'GST number deleted successfully.' });
  } catch (err) {
    return handleError(res, err, 'Delete GST Number Error', 'Failed to delete GST number.');
  }
};

export const setDefaultGstNumber = async (req, res) => {
  try {
    const userId = req.user.id;
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id)) return res.status(400).json({ success: false, message: 'Invalid GST record.' });
    const { rows: found } = await db.query('SELECT id FROM user_gst_numbers WHERE id = $1 AND user_id = $2', [id, userId]);
    if (found.length === 0) return res.status(404).json({ success: false, message: 'GST number not found.' });
    await db.query('UPDATE user_gst_numbers SET is_default = (id = $2), updated_at = NOW() WHERE user_id = $1', [userId, id]);
    const { rows } = await db.query('SELECT * FROM user_gst_numbers WHERE id = $1', [id]);
    return res.json({ success: true, message: 'Default GST number updated.', gstNumber: rows[0] });
  } catch (err) {
    return handleError(res, err, 'Set Default GST Number Error', 'Failed to set default GST number.');
  }
};

// Backwards-compatible: primary/default GST profile
export const getGstProfile = async (req, res) => {
  try {
    await tryProfileSchema();
    const { rows } = await db.query(
      'SELECT * FROM user_gst_numbers WHERE user_id = $1 AND status = 1 ORDER BY is_default DESC, updated_at DESC LIMIT 1',
      [req.user.id]
    );
    return res.json({ success: true, gstProfile: rows[0] || null });
  } catch (err) {
    return handleError(res, err, 'Get GST Profile Error', 'Failed to fetch GST profile.');
  }
};

// Backwards-compatible: save / upsert GST profile
export const saveGstProfile = async (req, res) => {
  try {
    const userId = req.user.id;
    const d = validateGstDetails(req.body);
    await assertOwnAddress(userId, d.billing_address_id);
    const gstProfile = await upsertGst(userId, d);
    return res.json({ success: true, message: 'GST Profile saved successfully.', gstProfile });
  } catch (err) {
    return handleError(res, err, 'Save GST Profile Error', 'Failed to save GST profile.');
  }
};

// Public PIN code lookup (proxies India Post API with caching & prefix fallback)
export const lookupPincode = async (req, res) => {
  try {
    const result = await lookupIndianPincode(req.params.pincode);
    if (!result.validFormat) {
      return res.status(400).json({
        success: false,
        message: 'Enter a valid 6-digit Indian PIN code.',
      });
    }
    if (!result.found) {
      return res.status(404).json({
        success: false,
        message: 'No post office found for this PIN code.',
      });
    }
    return res.json({
      success: true,
      pincode: result.pincode,
      city: result.city,
      state: result.state,
      source: result.source,
    });
  } catch (err) {
    return handleError(res, err, 'Pincode Lookup Error', 'Failed to look up PIN code.');
  }
};

// Soft-delete customer account (retains email & deactivated status, purges all user data)
export const deleteAccount = async (req, res) => {
  if (req.user?.adminId) {
    return res.status(403).json({
      success: false,
      message: 'Administrator accounts cannot be deleted from the customer portal.',
    });
  }

  const confirmation = String(req.body?.confirmation || '').trim().toUpperCase();
  if (confirmation !== 'DELETE') {
    return res.status(400).json({
      success: false,
      message: 'Type DELETE to confirm permanent account deletion.',
    });
  }

  const userId = req.user.id;
  const client = await db.pool.connect();
  let inTx = false;

  try {
    await client.query('BEGIN');
    inTx = true;

    const { rows: userRows } = await client.query(
      'SELECT id, email, status, deleted_at FROM public.users WHERE id = $1 FOR UPDATE',
      [userId]
    );

    if (userRows.length === 0 || userRows[0].status !== 1 || Boolean(userRows[0].deleted_at)) {
      await client.query('ROLLBACK');
      inTx = false;
      return res.status(404).json({
        success: false,
        message: 'Account not found or already deactivated.',
      });
    }

    const userEmail = userRows[0].email;

    // Purge all customer-owned data inside the same transaction
    await client.query('DELETE FROM public.wishlists WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM public.carts WHERE users_id = $1', [userId]);
    await client.query('DELETE FROM public.user_addresses WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM public.user_gst_numbers WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM public.refresh_tokens WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM public.user_logs WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM public.product_reviews WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM public.reviews WHERE customer_id = $1', [userId]);
    await client.query('DELETE FROM public.bulk_enquiries WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM public.print_requests WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM public.payment_checkouts WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM public.orders WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM public.email_otps WHERE LOWER(email) = LOWER($1)', [userEmail]);

    // Soft-delete profile: keep email stored, deactivate account, scrub PII & unusable password hash
    const unusableHash = `DELETED_${crypto.randomBytes(32).toString('hex')}`;
    await client.query(
      `UPDATE public.users
       SET
         status = 0,
         deleted_at = NOW(),
         first_name = 'Deleted User',
         last_name = NULL,
         phone = NULL,
         date_of_birth = NULL,
         gender = NULL,
         profile_image_url = NULL,
         google_id = NULL,
         password_hash = $2,
         updated_at = NOW()
       WHERE id = $1`,
      [userId, unusableHash]
    );

    await client.query('COMMIT');
    inTx = false;

    return res.json({
      success: true,
      message: 'Your account has been deactivated and your personal data has been deleted.',
    });
  } catch (err) {
    if (inTx) await client.query('ROLLBACK').catch(() => {});
    return handleError(res, err, 'Delete Account Error', 'Failed to delete account.');
  } finally {
    client.release();
  }
};
