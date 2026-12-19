import db from '../config/db.js';
import { normalizeIndianPhone, isValidIndianPhone } from '../utils/validators.js';

export const ORDER_STATUS = Object.freeze({
  PENDING: 'Pending',
  ON_HOLD: 'On Hold',
  PROCESSING: 'Processing',
  PACKING: 'Packing',
  PACKED: 'Packed',
  IN_TRANSIT: 'In Transit',
  DELIVERED: 'Delivered',
  CANCELLED: 'Cancelled',
});

const CACHE_TTL_MS = 15 * 1000;
let cachedState = null;
let cachedAt = 0;

function normalizeKey(value) {
  return String(value || '').trim().toLowerCase();
}

export function invalidateOrderStatusCache() {
  cachedState = null;
  cachedAt = 0;
}

async function fetchStatusMap(queryable = db) {
  const { rows } = await queryable.query(
    `SELECT id, status_name, is_active
     FROM public.order_status_masters
     ORDER BY sort_order ASC, id ASC`
  );

  const byName = new Map();
  const byId = new Map();
  for (const row of rows) {
    const entry = {
      id: Number(row.id),
      statusName: row.status_name,
      isActive: Boolean(row.is_active),
    };
    byName.set(normalizeKey(row.status_name), entry);
    byId.set(entry.id, entry);
  }
  return { byName, byId };
}

async function getStatusMap(queryable = db, { forceRefresh = false } = {}) {
  const isDefaultPool = queryable === db;
  if (
    isDefaultPool &&
    !forceRefresh &&
    cachedState &&
    Date.now() - cachedAt < CACHE_TTL_MS
  ) {
    return cachedState;
  }

  const map = await fetchStatusMap(queryable);
  if (isDefaultPool) {
    cachedState = map;
    cachedAt = Date.now();
  }
  return map;
}

/**
 * Resolves a status name (e.g. 'Processing') or numeric ID into its canonical
 * integer ID in public.order_status_masters.
 */
export async function resolveOrderStatusId(statusNameOrId, queryable = db) {
  if (
    typeof statusNameOrId === 'number' &&
    Number.isSafeInteger(statusNameOrId) &&
    statusNameOrId > 0
  ) {
    const map = await getStatusMap(queryable);
    if (map.byId.has(statusNameOrId)) return statusNameOrId;
    const refreshed = await getStatusMap(queryable, { forceRefresh: true });
    if (refreshed.byId.has(statusNameOrId)) return statusNameOrId;
  }

  const key = normalizeKey(statusNameOrId);
  if (!key) {
    throw new Error('Order status value cannot be empty.');
  }

  if (/^\d+$/.test(key)) {
    const numId = Number(key);
    const map = await getStatusMap(queryable);
    if (map.byId.has(numId)) return numId;
    const refreshed = await getStatusMap(queryable, { forceRefresh: true });
    if (refreshed.byId.has(numId)) return numId;
  }

  let map = await getStatusMap(queryable);
  let entry = map.byName.get(key);
  if (!entry) {
    map = await getStatusMap(queryable, { forceRefresh: true });
    entry = map.byName.get(key);
  }
  if (!entry) {
    throw new Error(`Order status "${statusNameOrId}" was not found in order_status_masters.`);
  }
  return entry.id;
}

/** Resolves a list of status names to integer IDs (throws if any are missing). */
export async function resolveOrderStatusIds(names, queryable = db) {
  const out = [];
  for (const name of names) {
    out.push(await resolveOrderStatusId(name, queryable));
  }
  return out;
}

/**
 * Resolves a numeric status ID (or string) back to its canonical status_name.
 */
export async function resolveOrderStatusName(statusIdOrName, queryable = db) {
  if (statusIdOrName === null || statusIdOrName === undefined) return '';
  if (typeof statusIdOrName === 'string' && !/^\d+$/.test(statusIdOrName.trim())) {
    return statusIdOrName.trim();
  }
  const numId = Number(statusIdOrName);
  if (!Number.isSafeInteger(numId) || numId <= 0) return String(statusIdOrName);

  let map = await getStatusMap(queryable);
  let entry = map.byId.get(numId);
  if (!entry) {
    map = await getStatusMap(queryable, { forceRefresh: true });
    entry = map.byId.get(numId);
  }
  return entry?.statusName || String(statusIdOrName);
}

/** Normalizes a joined orders row so .status is always status_name and .status_id is the int ID. */
export function normalizeOrderStatusFields(row) {
  if (!row) return row;
  const numericId =
    row.status_id !== undefined && row.status_id !== null
      ? Number(row.status_id)
      : Number.isSafeInteger(Number(row.status))
        ? Number(row.status)
        : null;
  const statusName =
    row.status_name ||
    (typeof row.status === 'string' && !/^\d+$/.test(row.status) ? row.status : null);

  return {
    ...row,
    status: statusName || row.status,
    status_id: numericId,
  };
}

function buildTemplateVariables(order, statusName, template) {
  const vars = Array.isArray(template.variables) ? template.variables : [];
  const lookup = {
    customer_name: order.customer_name || 'Customer',
    order_number: order.order_number || String(order.id || ''),
    total_amount: order.total_amount !== undefined ? String(order.total_amount) : '',
    awb_number: order.shiprocket_awb_code || '',
    courier_name: order.shiprocket_courier_name || '',
    tracking_url: order.tracking_url || '',
    status: statusName || order.status || '',
  };
  return vars.map((key) => ({
    type: 'text',
    text: String(lookup[key] ?? ''),
  }));
}

async function sendMetaCloudTemplate({ toPhone, template, bodyParams }) {
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const accessToken = process.env.WHATSAPP_ACCESS_TOKEN;
  const apiVersion = process.env.WHATSAPP_API_VERSION || 'v21.0';
  if (!phoneNumberId || !accessToken) {
    return { skipped: true, reason: 'PROVIDER_NOT_CONFIGURED' };
  }

  const normalized = normalizeIndianPhone(toPhone);
  if (!isValidIndianPhone(normalized)) {
    return { skipped: true, reason: 'INVALID_PHONE' };
  }

  const components = [];
  if (bodyParams.length > 0) {
    components.push({ type: 'body', parameters: bodyParams });
  }

  const res = await fetch(
    `https://graph.facebook.com/${apiVersion}/${encodeURIComponent(phoneNumberId)}/messages`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: `91${normalized}`,
        type: 'template',
        template: {
          name: template.template_name,
          language: { code: template.language_code || 'en' },
          ...(components.length > 0 ? { components } : {}),
        },
      }),
    }
  );

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`WhatsApp Cloud API ${res.status}: ${errText.slice(0, 300)}`);
  }
  return res.json().catch(() => ({ ok: true }));
}

/**
 * Looks up the active template mapped to orders.status in whatsapp_message_masters
 * and dispatches customer/admin WhatsApp alerts if WhatsApp Cloud API env vars exist.
 * Non-blocking and fail-graceful: never throws or rolls back order transactions.
 */
export async function dispatchOrderWhatsappMessage(order, statusIdOrName) {
  try {
    if (!order?.id) return;
    const statusId = Number.isSafeInteger(Number(statusIdOrName))
      ? Number(statusIdOrName)
      : await resolveOrderStatusId(statusIdOrName).catch(() => null);
    if (!statusId) return;

    const { rows } = await db.query(
      `SELECT wm.*, osm.status_name
       FROM public.whatsapp_message_masters wm
       JOIN public.order_status_masters osm ON osm.id = wm.order_status_id
       WHERE wm.order_status_id = $1
         AND wm.is_active = TRUE
         AND osm.is_active = TRUE
       LIMIT 1`,
      [statusId]
    );
    const tpl = rows[0];
    if (!tpl) return;

    const bodyParams = buildTemplateVariables(order, tpl.status_name, tpl);

    if (tpl.notify_customer && order.customer_phone) {
      const result = await sendMetaCloudTemplate({
        toPhone: order.customer_phone,
        template: tpl,
        bodyParams,
      });
      if (result?.skipped && result.reason === 'PROVIDER_NOT_CONFIGURED') {
        console.info(
          `[WhatsApp] Matched template "${tpl.template_name}" for order ${order.order_number} (status #${statusId} "${tpl.status_name}"); set WHATSAPP_PHONE_NUMBER_ID & WHATSAPP_ACCESS_TOKEN to send.`
        );
      }
    }

    if (tpl.notify_admin && tpl.admin_phone) {
      await sendMetaCloudTemplate({
        toPhone: tpl.admin_phone,
        template: tpl,
        bodyParams,
      });
    }
  } catch (err) {
    console.error(
      `[WhatsApp] Dispatch failed for order ${order?.order_number || order?.id}:`,
      err.message
    );
  }
}

export default {
  ORDER_STATUS,
  invalidateOrderStatusCache,
  resolveOrderStatusId,
  resolveOrderStatusIds,
  resolveOrderStatusName,
  normalizeOrderStatusFields,
  dispatchOrderWhatsappMessage,
};
