// Shared input validation for customer profile, addresses and GST details.
// Mirrored on the frontend in ecom-frontend/src/lib/validation.js; keep in sync.

export const INDIAN_STATES = [
  'Andaman and Nicobar Islands', 'Andhra Pradesh', 'Arunachal Pradesh', 'Assam', 'Bihar',
  'Chandigarh', 'Chhattisgarh', 'Dadra and Nagar Haveli and Daman and Diu', 'Delhi', 'Goa',
  'Gujarat', 'Haryana', 'Himachal Pradesh', 'Jammu and Kashmir', 'Jharkhand', 'Karnataka',
  'Kerala', 'Ladakh', 'Lakshadweep', 'Madhya Pradesh', 'Maharashtra', 'Manipur', 'Meghalaya',
  'Mizoram', 'Nagaland', 'Odisha', 'Puducherry', 'Punjab', 'Rajasthan', 'Sikkim', 'Tamil Nadu',
  'Telangana', 'Tripura', 'Uttar Pradesh', 'Uttarakhand', 'West Bengal',
];

const NAME_RE = /^[\p{L}][\p{L}\p{M} .'-]{0,99}$/u;
const EMAIL_RE = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/;
const BUSINESS_NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N}\p{M} .,&()'/-]{1,254}$/u;
const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const GSTIN_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** Reduces "+91 98765-43210" / "098765 43210" to "9876543210". */
export function normalizeIndianPhone(value) {
  let digits = String(value ?? '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  return digits;
}

export const isValidIndianPhone = (value) => /^[6-9]\d{9}$/.test(normalizeIndianPhone(value));
export const isValidEmail = (value) => {
  const v = String(value ?? '').trim();
  if (!v || v.length > 254 || v.includes('..') || !EMAIL_RE.test(v)) return false;
  const tld = v.split('.').pop() || '';
  return /^[a-zA-Z]{2,}$/.test(tld);
};
export const isValidPincode = (value) => /^[1-9]\d{5}$/.test(String(value ?? '').trim());
export const isValidPersonName = (value) => NAME_RE.test(String(value ?? '').trim());
export const isValidBusinessName = (value) => BUSINESS_NAME_RE.test(String(value ?? '').trim());

/** Format + state code + check digit (GSTN mod-36 algorithm). */
export function gstinError(value) {
  const g = String(value ?? '').trim().toUpperCase();
  if (!g) return 'GSTIN is required.';
  if (!GSTIN_RE.test(g)) return 'GSTIN must be 15 characters, e.g. 27AAPFU0939F1ZV.';
  const state = Number(g.slice(0, 2));
  if (!((state >= 1 && state <= 38) || state === 97)) return 'GSTIN starts with an invalid state code.';
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const product = GSTIN_CHARS.indexOf(g[i]) * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(product / 36) + (product % 36);
  }
  const expected = GSTIN_CHARS[(36 - (sum % 36)) % 36];
  if (g[14] !== expected) return 'GSTIN check digit does not match. Please re-check the number.';
  return null;
}

export const isValidGstin = (value) => gstinError(value) === null;

export class ValidationError extends Error {
  constructor(errors) {
    super(Object.values(errors)[0] || 'Invalid input.');
    this.name = 'ValidationError';
    this.statusCode = 400;
    this.errors = errors;
  }
}

/**
 * Validates and normalises an address payload. Throws ValidationError with a
 * per-field `errors` map.
 */
const PIN_PREFIX3_STATES = {
  '790': ['Arunachal Pradesh'],
  '791': ['Arunachal Pradesh'],
  '792': ['Arunachal Pradesh'],
  '793': ['Meghalaya'],
  '794': ['Meghalaya'],
  '795': ['Manipur'],
  '796': ['Mizoram'],
  '797': ['Nagaland'],
  '798': ['Nagaland'],
  '799': ['Tripura'],
};

const PIN_PREFIX2_STATES = {
  '11': ['Delhi'],
  '12': ['Haryana'],
  '13': ['Haryana'],
  '14': ['Punjab'],
  '15': ['Punjab'],
  '16': ['Chandigarh', 'Punjab'],
  '17': ['Himachal Pradesh'],
  '18': ['Jammu and Kashmir'],
  '19': ['Jammu and Kashmir', 'Ladakh'],
  '20': ['Uttar Pradesh'],
  '21': ['Uttar Pradesh'],
  '22': ['Uttar Pradesh'],
  '23': ['Uttar Pradesh'],
  '24': ['Uttar Pradesh', 'Uttarakhand'],
  '25': ['Uttar Pradesh'],
  '26': ['Uttar Pradesh', 'Uttarakhand'],
  '27': ['Uttar Pradesh'],
  '28': ['Uttar Pradesh'],
  '30': ['Rajasthan'],
  '31': ['Rajasthan'],
  '32': ['Rajasthan'],
  '33': ['Rajasthan'],
  '34': ['Rajasthan'],
  '36': ['Gujarat'],
  '37': ['Gujarat'],
  '38': ['Gujarat'],
  '39': ['Gujarat', 'Dadra and Nagar Haveli and Daman and Diu'],
  '40': ['Maharashtra', 'Goa'],
  '41': ['Maharashtra'],
  '42': ['Maharashtra'],
  '43': ['Maharashtra'],
  '44': ['Maharashtra'],
  '45': ['Madhya Pradesh'],
  '46': ['Madhya Pradesh'],
  '47': ['Madhya Pradesh'],
  '48': ['Madhya Pradesh'],
  '49': ['Chhattisgarh'],
  '50': ['Telangana'],
  '51': ['Andhra Pradesh', 'Telangana'],
  '52': ['Andhra Pradesh', 'Telangana'],
  '53': ['Andhra Pradesh', 'Telangana'],
  '56': ['Karnataka'],
  '57': ['Karnataka'],
  '58': ['Karnataka'],
  '59': ['Karnataka'],
  '60': ['Tamil Nadu', 'Puducherry'],
  '61': ['Tamil Nadu'],
  '62': ['Tamil Nadu'],
  '63': ['Tamil Nadu'],
  '64': ['Tamil Nadu'],
  '67': ['Kerala'],
  '68': ['Kerala', 'Lakshadweep'],
  '69': ['Kerala'],
  '70': ['West Bengal'],
  '71': ['West Bengal'],
  '72': ['West Bengal'],
  '73': ['West Bengal', 'Sikkim'],
  '74': ['West Bengal', 'Andaman and Nicobar Islands'],
  '75': ['Odisha'],
  '76': ['Odisha'],
  '77': ['Odisha'],
  '78': ['Assam'],
  '80': ['Bihar'],
  '81': ['Bihar', 'Jharkhand'],
  '82': ['Jharkhand'],
  '83': ['Jharkhand'],
  '84': ['Bihar'],
  '85': ['Bihar'],
};

export function validateAddress(body = {}) {
  const errors = {};
  const out = {
    address_type: body.address_type === 'billing' ? 'billing' : 'shipping',
    first_name: String(body.first_name ?? '').trim(),
    last_name: String(body.last_name ?? '').trim(),
    phone: normalizeIndianPhone(body.phone),
    address_line_1: String(body.address_line_1 ?? '').trim(),
    address_line_2: String(body.address_line_2 ?? '').trim(),
    city: String(body.city ?? '').trim(),
    state: String(body.state ?? '').trim(),
    postal_code: String(body.postal_code ?? '').trim(),
    country: 'India',
    is_default: Boolean(body.is_default),
  };

  if (!isValidPersonName(out.first_name)) errors.first_name = 'Enter a valid first name (letters only).';
  if (out.last_name && !isValidPersonName(out.last_name)) errors.last_name = 'Last name can only contain letters.';
  if (!isValidIndianPhone(out.phone)) errors.phone = 'Enter a valid 10-digit Indian mobile number.';
  if (out.address_line_1.length < 5 || out.address_line_1.length > 255 || !/[\p{L}\p{N}]/u.test(out.address_line_1)) {
    errors.address_line_1 = 'Enter the house/building and street (at least 5 characters).';
  }
  if (out.address_line_2.length > 255) errors.address_line_2 = 'Address line 2 is too long.';
  if (!isValidPersonName(out.city)) errors.city = 'Enter a valid city name.';
  const state = INDIAN_STATES.find((s) => s.toLowerCase() === out.state.toLowerCase());
  if (!state) errors.state = 'Select a valid state.';
  else out.state = state;
  if (!isValidPincode(out.postal_code)) errors.postal_code = 'Enter a valid 6-digit PIN code.';
  if (!errors.state && !errors.postal_code) {
    const expected = PIN_PREFIX3_STATES[out.postal_code.slice(0, 3)] || PIN_PREFIX2_STATES[out.postal_code.slice(0, 2)] || null;
    if (expected && !expected.includes(out.state)) {
      errors.state = `PIN code ${out.postal_code} belongs to ${expected.join(' / ')}, not ${out.state}.`;
    }
  }
  if (body.country && String(body.country).trim().toLowerCase() !== 'india') {
    errors.country = 'We currently deliver only within India.';
  }

  if (Object.keys(errors).length) throw new ValidationError(errors);
  return out;
}

/** Validates GST details; `requireGstin` false allows partial updates. */
export function validateGstDetails(body = {}, { requireGstin = true } = {}) {
  const errors = {};
  const out = {};
  if (body.gstin !== undefined || requireGstin) {
    out.gstin = String(body.gstin ?? '').trim().toUpperCase();
    const err = gstinError(out.gstin);
    if (err) errors.gstin = err;
  }
  if (body.legal_business_name !== undefined || requireGstin) {
    out.legal_business_name = String(body.legal_business_name ?? '').trim();
    if (!isValidBusinessName(out.legal_business_name)) {
      errors.legal_business_name = 'Enter the legal business name exactly as registered for GST.';
    }
  }
  if (body.trade_name !== undefined) {
    out.trade_name = String(body.trade_name ?? '').trim() || null;
    if (out.trade_name && !isValidBusinessName(out.trade_name)) errors.trade_name = 'Trade name contains invalid characters.';
  }
  if (body.billing_address_id !== undefined) {
    const id = body.billing_address_id === null || body.billing_address_id === '' ? null : Number(body.billing_address_id);
    if (id !== null && !Number.isSafeInteger(id)) errors.billing_address_id = 'Invalid billing address.';
    out.billing_address_id = id;
  }
  if (Object.keys(errors).length) throw new ValidationError(errors);
  return out;
}

export default {
  INDIAN_STATES,
  normalizeIndianPhone,
  isValidIndianPhone,
  isValidPincode,
  isValidPersonName,
  isValidBusinessName,
  gstinError,
  isValidGstin,
  validateAddress,
  validateGstDetails,
  ValidationError,
};
