import crypto from 'node:crypto';
import db from '../config/db.js';
import shiprocketService from './shiprocketService.js';
import { ensureLogisticsSchema } from './logisticsSchema.js';
import {
  ORDER_STATUS,
  LIVE_SHIPMENT_EXCLUDED,
  applyCarrierTransition,
  notifyCarrierTransition,
} from './orderLifecycleService.js';
import { resolveOrderStatusIds, normalizeOrderStatusFields } from './orderStatusService.js';

/**
 * Shiprocket tracking ingestion (webhook + API polling).
 *
 * Status mapping is by Shiprocket's status label first, numeric status id as a
 * fallback. Only these outcomes change the order:
 *   IN_TRANSIT -> Packed becomes In Transit
 *   DELIVERED  -> becomes Delivered, but ONLY when confirmed by Shiprocket's
 *                 authenticated tracking API (a webhook alone triggers a re-check).
 * Return-to-origin, cancellation and other exceptions are recorded, not applied.
 */

const IN_TRANSIT_LABELS = new Set([
  'PICKED UP',
  'SHIPPED',
  'IN TRANSIT',
  'OUT FOR DELIVERY',
  'REACHED AT DESTINATION HUB',
  'REACHED DESTINATION HUB',
  'REACHED AT DESTINATION',
  'IN FLIGHT',
  'REACHED WAREHOUSE',
  'MISROUTED',
  'DELAYED',
  'UNDELIVERED',
  'CONNECTION ALIGNED',
]);
const PRE_TRANSIT_LABELS = new Set([
  'NEW',
  'AWB ASSIGNED',
  'LABEL GENERATED',
  'PICKUP SCHEDULED',
  'PICKUP GENERATED',
  'PICKUP QUEUED',
  'OUT FOR PICKUP',
  'PICKUP RESCHEDULED',
  'PICKUP EXCEPTION',
  'PICKUP ERROR',
  'MANIFEST GENERATED',
  'READY TO SHIP',
  'SHIPMENT BOOKED',
]);
// Shiprocket status ids we are confident about
const IN_TRANSIT_CODES = new Set([6, 17, 18, 38, 42]);
const DELIVERED_CODES = new Set([7]);
const PRE_TRANSIT_CODES = new Set([13, 15, 19, 20, 52]);

export const TRACKING_CATEGORY = Object.freeze({
  PRE_TRANSIT: 'PRE_TRANSIT',
  IN_TRANSIT: 'IN_TRANSIT',
  DELIVERED: 'DELIVERED',
  EXCEPTION: 'EXCEPTION',
  UNKNOWN: 'UNKNOWN',
});

export function categorizeShiprocketStatus(label, code) {
  const l = String(label || '').trim().toUpperCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
  const c = code === null || code === undefined || code === '' ? null : Number(code);

  if (l.startsWith('RTO') || l.includes('RETURN') || l.includes('CANCEL') || l === 'LOST' || l === 'DAMAGED' || l === 'DESTROYED') {
    return TRACKING_CATEGORY.EXCEPTION;
  }
  if (l === 'DELIVERED') return TRACKING_CATEGORY.DELIVERED;
  if (l.includes('PARTIAL')) return TRACKING_CATEGORY.EXCEPTION;
  if (IN_TRANSIT_LABELS.has(l)) return TRACKING_CATEGORY.IN_TRANSIT;
  if (PRE_TRANSIT_LABELS.has(l)) return TRACKING_CATEGORY.PRE_TRANSIT;
  if (!l && c !== null) {
    if (DELIVERED_CODES.has(c)) return TRACKING_CATEGORY.DELIVERED;
    if (IN_TRANSIT_CODES.has(c)) return TRACKING_CATEGORY.IN_TRANSIT;
    if (PRE_TRANSIT_CODES.has(c)) return TRACKING_CATEGORY.PRE_TRANSIT;
  }
  if (l && c !== null) {
    if (DELIVERED_CODES.has(c) && l.includes('DELIVER')) return TRACKING_CATEGORY.DELIVERED;
    if (IN_TRANSIT_CODES.has(c)) return TRACKING_CATEGORY.IN_TRANSIT;
  }
  return TRACKING_CATEGORY.UNKNOWN;
}

/** Shiprocket sends "YYYY-MM-DD HH:mm:ss" (IST, no zone) or ISO strings. */
export function parseShiprocketDate(value) {
  if (!value) return null;
  const s = String(value).trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (m) {
    const d = new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6] || '00'}+05:30`);
    return isNaN(d) ? null : d;
  }
  const m2 = s.match(/^(\d{2})[-/ ](\d{2})[-/ ](\d{4})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (m2) {
    const d = new Date(`${m2[3]}-${m2[2]}-${m2[1]}T${m2[4]}:${m2[5]}:${m2[6] || '00'}+05:30`);
    return isNaN(d) ? null : d;
  }
  const d = new Date(s);
  return isNaN(d) ? null : d;
}

const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex');

function normalizeScan(scan) {
  return {
    label: scan['sr-status-label'] || scan.status || scan['sr-status'] || null,
    code: Number.isFinite(Number(scan['sr-status'])) ? Number(scan['sr-status']) : null,
    activity: scan.activity || scan.status || null,
    location: scan.location || null,
    time: parseShiprocketDate(scan.date),
    raw: scan,
  };
}

async function findOrderForAwb(client, { awb, srOrderId, channelOrderId }) {
  const { rows } = await client.query(
    `SELECT o.*, COALESCE(osm.status_name, o.status::text) AS status_name, o.status AS status_id, s.id AS live_shipment_id
     FROM orders o
     LEFT JOIN public.order_status_masters osm ON osm.id = o.status
     LEFT JOIN LATERAL (
       SELECT id FROM shipments WHERE order_id = o.id AND status <> ALL($4::text[]) ORDER BY id DESC LIMIT 1
     ) s ON true
     WHERE ($1::text IS NOT NULL AND o.shiprocket_awb_code = $1)
        OR ($2::text IS NOT NULL AND o.shiprocket_order_id = $2)
        OR ($3::text IS NOT NULL AND o.order_number = $3 AND o.shiprocket_awb_code IS NOT NULL)
     ORDER BY (o.shiprocket_awb_code = $1) DESC NULLS LAST
     LIMIT 1
     FOR UPDATE OF o`,
    [awb || null, srOrderId ? String(srOrderId) : null, channelOrderId ? String(channelOrderId) : null, LIVE_SHIPMENT_EXCLUDED]
  );
  return normalizeOrderStatusFields(rows[0]) || null;
}

async function storeEvents(client, order, { awb, scans, current, source }) {
  let inserted = 0;
  const all = [...scans];
  if (current?.label) all.push(current);
  for (const ev of all) {
    const key = sha256(
      [awb || '', ev.label || '', ev.activity || '', ev.location || '', ev.time ? ev.time.toISOString() : ''].join('|')
    );
    const r = await client.query(
      `INSERT INTO tracking_events (order_id, shipment_id, awb_code, status_label, status_code, activity, location, event_time, source, dedupe_key, raw)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (dedupe_key) DO NOTHING`,
      [
        order.id,
        order.live_shipment_id || null,
        awb || null,
        ev.label ? String(ev.label).slice(0, 150) : null,
        ev.code,
        ev.activity,
        ev.location,
        ev.time,
        source,
        key,
        JSON.stringify(ev.raw || {}),
      ]
    );
    inserted += r.rowCount;
  }
  return inserted;
}

/**
 * Applies one tracking snapshot to an order (inside the caller's transaction).
 * `verified` = data came from Shiprocket's authenticated API, which is required
 * for Delivered.
 */
async function applySnapshot(client, order, snapshot, { source, verified }) {
  const { awb, current, scans = [], etd = null } = snapshot;
  const category = categorizeShiprocketStatus(current?.label, current?.code);

  // The "current status" summary is only stored as an event when there are no real
  // scans, and never for an unverified "Delivered" claim (it is re-checked via the API).
  const storeCurrent = scans.length === 0 && !(category === TRACKING_CATEGORY.DELIVERED && !verified);
  const newEvents = await storeEvents(client, order, {
    awb,
    scans,
    current: storeCurrent ? current : null,
    source,
  });
  if (order.live_shipment_id) {
    await client.query(
      `UPDATE shipments
       SET current_status = COALESCE($1, current_status), current_status_code = COALESCE($2, current_status_code),
           current_location = COALESCE($3, current_location), etd = COALESCE($4, etd),
           tracking_data = COALESCE($5, tracking_data), updated_at = NOW()
       WHERE id = $6`,
      [
        current?.label ? String(current.label).slice(0, 100) : null,
        current?.code ?? null,
        current?.location || null,
        etd,
        snapshot.raw ? JSON.stringify(snapshot.raw) : null,
        order.live_shipment_id,
      ]
    );
  }
  await client.query(
    `UPDATE orders SET tracking_status = COALESCE($1, tracking_status), tracking_synced_at = NOW() WHERE id = $2`,
    [current?.label ? String(current.label).slice(0, 100) : null, order.id]
  );

  // Earliest scan that already shows movement gives the real In Transit time.
  const transitScan = scans
    .filter((s) => {
      const cat = categorizeShiprocketStatus(s.label, s.code);
      return cat === TRACKING_CATEGORY.IN_TRANSIT || cat === TRACKING_CATEGORY.DELIVERED;
    })
    .sort((a, b) => (a.time?.getTime() || 0) - (b.time?.getTime() || 0))[0];

  let change = null;
  if (category === TRACKING_CATEGORY.IN_TRANSIT || category === TRACKING_CATEGORY.DELIVERED || transitScan) {
    change =
      (await applyCarrierTransition(client, order, {
        target: ORDER_STATUS.IN_TRANSIT,
        eventTime: transitScan?.time || current?.time || new Date(),
        label: transitScan?.label || current?.label,
        metadata: { awb, source },
      })) || null;
  }

  let deliveryPending = false;
  if (category === TRACKING_CATEGORY.DELIVERED) {
    if (!verified) {
      deliveryPending = true; // caller re-checks via the API
    } else {
      const deliveredAt = snapshot.deliveredAt || current?.time || new Date();
      const deliveredChange = await applyCarrierTransition(client, order, {
        target: ORDER_STATUS.DELIVERED,
        eventTime: deliveredAt,
        label: current?.label,
        confirmedVia: snapshot.confirmedVia || source,
        metadata: { awb, source },
      });
      if (deliveredChange) {
        await client.query(
          `INSERT INTO delivery_confirmations (order_id, shipment_id, awb_code, delivered_at, confirmed_via, status_label, raw)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (order_id) DO NOTHING`,
          [
            order.id,
            order.live_shipment_id || null,
            awb,
            deliveredAt,
            snapshot.confirmedVia || source,
            current?.label || null,
            JSON.stringify(snapshot.raw || {}),
          ]
        );
        change = { from: change?.from || deliveredChange.from, to: ORDER_STATUS.DELIVERED };
      }
    }
  }

  return { category, newEvents, change, deliveryPending };
}

/** Parses Shiprocket's GET /courier/track/awb/:awb response. */
export function parseTrackingApiResponse(awb, apiResponse) {
  const td = apiResponse?.tracking_data || apiResponse?.[awb]?.tracking_data || {};
  const track = Array.isArray(td.shipment_track) ? td.shipment_track[0] || {} : {};
  const activities = Array.isArray(td.shipment_track_activities) ? td.shipment_track_activities : [];
  const scans = activities.map(normalizeScan);
  const latest = [...scans].sort((a, b) => (b.time?.getTime() || 0) - (a.time?.getTime() || 0))[0];
  const label = track.current_status || latest?.label || null;
  const code = Number.isFinite(Number(td.shipment_status)) ? Number(td.shipment_status) : null;
  return {
    awb,
    hasTracking: Number(td.track_status) === 1 || Boolean(label),
    current: label
      ? { label, code, activity: latest?.activity || label, location: latest?.location || track.destination || null, time: latest?.time || null, raw: track }
      : null,
    scans,
    etd: parseShiprocketDate(td.etd || track.edd),
    deliveredAt: parseShiprocketDate(track.delivered_date) || null,
    trackUrl: td.track_url || null,
    error: td.error || null,
    raw: td,
  };
}

/**
 * Pulls tracking from Shiprocket's API for one order and applies it. API data
 * is authenticated, so it can confirm delivery.
 */
export async function syncOrderTracking(orderId, { confirmedVia = 'api' } = {}) {
  await ensureLogisticsSchema();
  const { rows } = await db.query('SELECT shiprocket_awb_code FROM orders WHERE id = $1', [orderId]);
  const awb = rows[0]?.shiprocket_awb_code;
  if (!awb) return { synced: false, reason: 'NO_AWB' };

  let apiResponse;
  try {
    apiResponse = await shiprocketService.trackAWB(awb);
  } catch (err) {
    return { synced: false, reason: 'API_ERROR', error: err.message };
  }
  const snapshot = { ...parseTrackingApiResponse(awb, apiResponse), confirmedVia };

  const client = await db.pool.connect();
  let inTx = false;
  try {
    await client.query('BEGIN');
    inTx = true;
    const order = await findOrderForAwb(client, { awb });
    if (!order) {
      await client.query('ROLLBACK');
      inTx = false;
      return { synced: false, reason: 'ORDER_NOT_FOUND' };
    }
    const result = await applySnapshot(client, order, snapshot, { source: 'api', verified: true });
    await client.query('COMMIT');
    inTx = false;
    notifyCarrierTransition(order, result.change);
    return { synced: true, ...result, status: order.status };
  } catch (err) {
    if (inTx) await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Handles one Shiprocket tracking webhook. Authentication (x-api-key) is done
 * by the controller. Returns a result object; never throws for business cases.
 */
export async function processTrackingWebhook(rawBody, payload) {
  await ensureLogisticsSchema();
  const payloadHash = sha256(rawBody && rawBody.length ? rawBody : JSON.stringify(payload || {}));
  const awb = payload?.awb ? String(payload.awb).trim() : null;
  const label = payload?.current_status || payload?.shipment_status || null;

  // Duplicate protection: a payload is processed once unless the previous attempt errored.
  const { rows: receiptRows } = await db.query(
    `INSERT INTO shiprocket_webhook_receipts (payload_hash, awb_code, status_label, raw)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (payload_hash) DO UPDATE SET received_at = NOW(), error = NULL
       WHERE shiprocket_webhook_receipts.outcome = 'ERROR'
     RETURNING id`,
    [payloadHash, awb, label ? String(label).slice(0, 150) : null, JSON.stringify(payload || {})]
  );
  if (receiptRows.length === 0) return { duplicate: true };
  const receiptId = receiptRows[0].id;

  const finish = (outcome, extra = {}) =>
    db
      .query(
        `UPDATE shiprocket_webhook_receipts SET outcome = $1, order_id = $2, error = $3, processed_at = NOW() WHERE id = $4`,
        [outcome, extra.orderId || null, extra.error || null, receiptId]
      )
      .then(() => ({ outcome, ...extra }));

  if (!awb && !payload?.sr_order_id) return finish('IGNORED_NO_AWB');

  const snapshot = {
    awb,
    current: label
      ? {
          label,
          code: payload.current_status_id ?? payload.shipment_status_id ?? null,
          activity: label,
          location: null,
          time: parseShiprocketDate(payload.current_timestamp),
          raw: { current_status: label },
        }
      : null,
    scans: Array.isArray(payload?.scans) ? payload.scans.map(normalizeScan) : [],
    etd: parseShiprocketDate(payload?.etd),
    raw: payload,
  };

  let deliveryPending = false;
  let orderId = null;
  const client = await db.pool.connect();
  let inTx = false;
  try {
    await client.query('BEGIN');
    inTx = true;
    const order = await findOrderForAwb(client, { awb, srOrderId: payload?.sr_order_id, channelOrderId: payload?.order_id });
    if (!order) {
      await client.query('ROLLBACK');
      inTx = false;
      return finish('UNKNOWN_AWB');
    }
    orderId = order.id;
    const result = await applySnapshot(client, order, snapshot, { source: 'webhook', verified: false });
    await client.query('COMMIT');
    inTx = false;
    notifyCarrierTransition(order, result.change);
    deliveryPending = result.deliveryPending;
  } catch (err) {
    if (inTx) await client.query('ROLLBACK').catch(() => {});
    await finish('ERROR', { orderId, error: err.message.slice(0, 1000) });
    throw err;
  } finally {
    client.release();
  }

  if (deliveryPending) {
    // Webhook says delivered: confirm through the authenticated API before applying.
    const confirm = await syncOrderTracking(orderId, { confirmedVia: 'webhook+api' }).catch((err) => ({
      synced: false,
      error: err.message,
    }));
    const confirmed = confirm.status === ORDER_STATUS.DELIVERED;
    return finish(confirmed ? 'DELIVERED_CONFIRMED' : 'DELIVERY_UNCONFIRMED', {
      orderId,
      error: confirmed ? null : confirm.error || 'Shiprocket API did not confirm delivery yet; will retry on sync.',
    });
  }
  return finish('PROCESSED', { orderId });
}

/** Periodic sync for all shipped-but-not-delivered orders. */
export async function runTrackingSync({ limit = 50 } = {}) {
  await ensureLogisticsSchema();
  if (!shiprocketService.isConfigured()) return { checked: 0, skipped: 'NOT_CONFIGURED' };
  const targetStatusIds = await resolveOrderStatusIds([ORDER_STATUS.PACKED, ORDER_STATUS.IN_TRANSIT]);
  const { rows } = await db.query(
    `SELECT id FROM orders
     WHERE shiprocket_awb_code IS NOT NULL AND status = ANY($1::int[])
     ORDER BY tracking_synced_at ASC NULLS FIRST
     LIMIT $2`,
    [targetStatusIds, limit]
  );
  let changed = 0;
  for (const r of rows) {
    try {
      const res = await syncOrderTracking(r.id);
      if (res.change) changed++;
    } catch (err) {
      console.warn(`[Tracking Sync] Order ${r.id}: ${err.message}`);
    }
  }
  return { checked: rows.length, changed };
}

let syncTimer = null;
export function startTrackingSyncCron() {
  const interval = Number(process.env.SHIPROCKET_TRACKING_SYNC_MS || 30 * 60 * 1000);
  if (!Number.isFinite(interval) || interval <= 0 || syncTimer) return;
  syncTimer = setInterval(() => {
    runTrackingSync().catch((err) => console.warn('[Tracking Sync] Run failed:', err.message));
  }, interval);
  syncTimer.unref?.();
  console.log(`🚚 Shiprocket tracking sync scheduled every ${Math.round(interval / 60000)} min`);
}

export function stopTrackingSyncCron() {
  if (syncTimer) clearInterval(syncTimer);
  syncTimer = null;
}

export default {
  TRACKING_CATEGORY,
  categorizeShiprocketStatus,
  parseShiprocketDate,
  parseTrackingApiResponse,
  syncOrderTracking,
  processTrackingWebhook,
  runTrackingSync,
  startTrackingSyncCron,
  stopTrackingSyncCron,
};
