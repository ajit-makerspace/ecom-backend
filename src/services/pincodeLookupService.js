import { INDIAN_STATES } from '../utils/validators.js';

const PINCODE_RE = /^[1-9]\d{5}$/;
const CACHE_TTL_FOUND_MS = 24 * 60 * 60 * 1000; // 24 hours
const CACHE_TTL_NOT_FOUND_MS = 5 * 60 * 1000; // 5 minutes
const MAX_CACHE_SIZE = 5000;

const pincodeCache = new Map();

const STATE_ALIASES = {
  'ANDAMAN & NICOBAR ISLANDS': 'Andaman and Nicobar Islands',
  'ANDAMAN AND NICOBAR': 'Andaman and Nicobar Islands',
  'DADRA & NAGAR HAVELI': 'Dadra and Nagar Haveli and Daman and Diu',
  'DAMAN & DIU': 'Dadra and Nagar Haveli and Daman and Diu',
  'DADRA & NAGAR HAVELI AND DAMAN & DIU': 'Dadra and Nagar Haveli and Daman and Diu',
  'NCT OF DELHI': 'Delhi',
  'NEW DELHI': 'Delhi',
  'JAMMU & KASHMIR': 'Jammu and Kashmir',
  'ORISSA': 'Odisha',
  'PONDICHERRY': 'Puducherry',
  'UTTARANCHAL': 'Uttarakhand',
};

const PREFIX3_FALLBACK = {
  '790': 'Arunachal Pradesh',
  '791': 'Arunachal Pradesh',
  '792': 'Arunachal Pradesh',
  '793': 'Meghalaya',
  '794': 'Meghalaya',
  '795': 'Manipur',
  '796': 'Mizoram',
  '797': 'Nagaland',
  '798': 'Nagaland',
  '799': 'Tripura',
};

const PREFIX2_FALLBACK = {
  '11': 'Delhi',
  '12': 'Haryana',
  '13': 'Haryana',
  '14': 'Punjab',
  '15': 'Punjab',
  '17': 'Himachal Pradesh',
  '18': 'Jammu and Kashmir',
  '20': 'Uttar Pradesh',
  '21': 'Uttar Pradesh',
  '22': 'Uttar Pradesh',
  '23': 'Uttar Pradesh',
  '25': 'Uttar Pradesh',
  '27': 'Uttar Pradesh',
  '28': 'Uttar Pradesh',
  '30': 'Rajasthan',
  '31': 'Rajasthan',
  '32': 'Rajasthan',
  '33': 'Rajasthan',
  '34': 'Rajasthan',
  '36': 'Gujarat',
  '37': 'Gujarat',
  '38': 'Gujarat',
  '41': 'Maharashtra',
  '42': 'Maharashtra',
  '43': 'Maharashtra',
  '44': 'Maharashtra',
  '45': 'Madhya Pradesh',
  '46': 'Madhya Pradesh',
  '47': 'Madhya Pradesh',
  '48': 'Madhya Pradesh',
  '49': 'Chhattisgarh',
  '50': 'Telangana',
  '56': 'Karnataka',
  '57': 'Karnataka',
  '58': 'Karnataka',
  '59': 'Karnataka',
  '61': 'Tamil Nadu',
  '62': 'Tamil Nadu',
  '63': 'Tamil Nadu',
  '64': 'Tamil Nadu',
  '67': 'Kerala',
  '69': 'Kerala',
  '70': 'West Bengal',
  '71': 'West Bengal',
  '72': 'West Bengal',
  '75': 'Odisha',
  '76': 'Odisha',
  '77': 'Odisha',
  '78': 'Assam',
  '80': 'Bihar',
  '82': 'Jharkhand',
  '83': 'Jharkhand',
  '84': 'Bihar',
  '85': 'Bihar',
};

function normalizeStateName(rawState) {
  const clean = String(rawState ?? '').trim();
  if (!clean) return null;
  const upper = clean.toUpperCase();
  if (STATE_ALIASES[upper]) return STATE_ALIASES[upper];
  const exact = INDIAN_STATES.find((s) => s.toUpperCase() === upper);
  return exact || null;
}

function setCached(pincode, value, ttlMs) {
  if (pincodeCache.size >= MAX_CACHE_SIZE) {
    const oldestKey = pincodeCache.keys().next().value;
    if (oldestKey !== undefined) pincodeCache.delete(oldestKey);
  }
  pincodeCache.set(pincode, { value, expiresAt: Date.now() + ttlMs });
}

/**
 * Resolves city (district) and canonical Indian state for a 6-digit PIN code
 * via India Post's public API, with in-memory caching and prefix fallback.
 */
export async function lookupIndianPincode(rawPincode) {
  const pincode = String(rawPincode ?? '').trim();
  if (!PINCODE_RE.test(pincode)) {
    return { validFormat: false, found: false, pincode, city: null, state: null };
  }

  const cached = pincodeCache.get(pincode);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }
  if (cached) pincodeCache.delete(pincode);

  try {
    const response = await fetch(`https://api.postalpincode.in/pincode/${pincode}`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(5000),
    });

    if (!response.ok) {
      throw new Error(`India Post API HTTP ${response.status}`);
    }

    const payload = await response.json();
    const entry = Array.isArray(payload) ? payload[0] : null;

    if (entry?.Status === 'Error') {
      const notFoundResult = {
        validFormat: true,
        found: false,
        pincode,
        city: null,
        state: null,
        source: 'india_post',
      };
      setCached(pincode, notFoundResult, CACHE_TTL_NOT_FOUND_MS);
      return notFoundResult;
    }

    const offices = Array.isArray(entry?.PostOffice) ? entry.PostOffice : [];
    const primary = offices[0];
    if (entry?.Status === 'Success' && primary) {
      const state = normalizeStateName(primary.State);
      const rawCity = String(primary.District || primary.Block || primary.Division || '').trim();
      const city = rawCity && rawCity.toUpperCase() !== 'NA' ? rawCity : null;
      const result = {
        validFormat: true,
        found: true,
        pincode,
        city,
        state,
        source: 'india_post',
      };
      setCached(pincode, result, CACHE_TTL_FOUND_MS);
      return result;
    }
  } catch (err) {
    console.warn(`[PincodeLookup] India Post API fallback for ${pincode}:`, err.message);
  }

  // Graceful fallback if external API is slow or unavailable
  const fallbackState =
    PREFIX3_FALLBACK[pincode.slice(0, 3)] || PREFIX2_FALLBACK[pincode.slice(0, 2)] || null;
  return {
    validFormat: true,
    found: Boolean(fallbackState),
    pincode,
    city: null,
    state: fallbackState,
    source: 'prefix_fallback',
  };
}
