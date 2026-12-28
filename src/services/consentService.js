import db from '../config/db.js';

export const ALLOWED_CONSENT_PURPOSES = new Set([
  'ACCOUNT_SIGNUP',
  'ORDER_CHECKOUT',
  'BULK_ENQUIRY',
  'COMPETITION_ENROLLMENT',
  'SUPPORT_GRIEVANCE',
  'GUARDIAN_CONSENT',
  'MARKETING_EMAIL',
  'MARKETING_SMS',
  'MARKETING_WHATSAPP',
]);

/**
 * Returns the latest published consent notice for a purpose + language.
 */
export async function getActiveNotice(purpose, languageCode = 'en', queryable = db) {
  const cleanPurpose = String(purpose || '').trim().toUpperCase();
  if (!ALLOWED_CONSENT_PURPOSES.has(cleanPurpose)) return null;

  const lang = String(languageCode || 'en').trim().toLowerCase().slice(0, 20);
  const { rows } = await queryable.query(
    `SELECT id, purpose, policy_version, language_code, title, notice_content,
            purpose_description, personal_data_items, withdrawal_url,
            grievance_url, board_complaint_url, privacy_contact, published_at
     FROM public.consent_notices
     WHERE purpose = $1 AND language_code = $2 AND published_at IS NOT NULL
     ORDER BY published_at DESC, id DESC
     LIMIT 1`,
    [cleanPurpose, lang]
  );

  if (rows.length > 0) return rows[0];

  // Fallback to English published notice if requested language is unavailable
  if (lang !== 'en') {
    const fallback = await queryable.query(
      `SELECT id, purpose, policy_version, language_code, title, notice_content,
              purpose_description, personal_data_items, withdrawal_url,
              grievance_url, board_complaint_url, privacy_contact, published_at
       FROM public.consent_notices
       WHERE purpose = $1 AND language_code = 'en' AND published_at IS NOT NULL
       ORDER BY published_at DESC, id DESC
       LIMIT 1`,
      [cleanPurpose]
    );
    return fallback.rows[0] || null;
  }

  return null;
}

/**
 * Records an immutable consent audit row in public.user_consents.
 * Links strictly to the active published consent_notices(id, purpose).
 */
export async function recordUserConsent(
  {
    userId = null,
    email = null,
    purpose,
    languageCode = 'en',
    isMinor = false,
    guardianEmail = null,
    ipAddress = null,
    userAgent = null,
  },
  queryable = db
) {
  const notice = await getActiveNotice(purpose, languageCode, queryable);
  if (!notice) {
    console.warn(`[DPDP Consent] No published consent_notice found for purpose=${purpose}`);
    return null;
  }

  const cleanEmail = email ? String(email).trim().toLowerCase().slice(0, 255) : null;
  const cleanGuardianEmail = guardianEmail
    ? String(guardianEmail).trim().toLowerCase().slice(0, 255)
    : null;
  const cleanIp = ipAddress ? String(ipAddress).trim().slice(0, 64) : null;
  const cleanUa = userAgent ? String(userAgent).trim().slice(0, 255) : null;

  const { rows } = await queryable.query(
    `INSERT INTO public.user_consents (
       user_id, email, notice_id, purpose, policy_version, language_code,
       is_minor, guardian_email, consented_at, ip_address, user_agent
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW(), $9, $10)
     RETURNING id, purpose, policy_version, consented_at`,
    [
      userId || null,
      cleanEmail,
      notice.id,
      notice.purpose,
      notice.policy_version,
      notice.language_code,
      Boolean(isMinor),
      Boolean(isMinor) ? cleanGuardianEmail : null,
      cleanIp,
      cleanUa,
    ]
  );

  return rows[0] || null;
}

/**
 * Marks active consents for a user + purpose as withdrawn.
 */
export async function withdrawUserConsent({ userId, purpose }, queryable = db) {
  const cleanPurpose = String(purpose || '').trim().toUpperCase();
  if (!userId || !ALLOWED_CONSENT_PURPOSES.has(cleanPurpose)) return 0;

  const result = await queryable.query(
    `UPDATE public.user_consents
     SET withdrawn_at = NOW()
     WHERE user_id = $1 AND purpose = $2 AND withdrawn_at IS NULL`,
    [userId, cleanPurpose]
  );

  return result.rowCount || 0;
}
