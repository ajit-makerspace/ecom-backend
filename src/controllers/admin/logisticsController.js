import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import db from '../../config/db.js';
import { ensureLogisticsSchema } from '../../services/logisticsSchema.js';
import {
  ORDER_STATUS,
  PACKING_STAGE,
  ACTOR_TYPE,
  LIFECYCLE_STEPS,
  LIVE_SHIPMENT_EXCLUDED,
  LifecycleError,
  actorFromUser,
  performOrderAction,
  availableActions,
  MANUAL_ACTIONS,
} from '../../services/orderLifecycleService.js';
import shipmentService from '../../services/shipmentService.js';
import { syncOrderTracking, processTrackingWebhook } from '../../services/trackingService.js';
import { revokeAllUserTokens } from '../../services/tokenService.js';
import { CUSTOMER_DISPLAY_NAME_SQL } from '../../utils/customerName.js';

ensureLogisticsSchema().catch((err) => console.error('[Logistics] Schema migration failed:', err.message));

const STAFF_TYPE = 6;

function sendError(res, err, fallback) {
  if (err instanceof LifecycleError) {
    return res.status(err.statusCode).json({ success: false, code: err.code, message: err.message });
  }
  console.error(fallback, err);
  const env = String(process.env.NODE_ENV || '').toLowerCase();
  const isProd = env === 'production' || env === 'prod';
  return res.status(500).json({
    success: false,
    message: fallback,
    ...(isProd ? {} : { detail: err?.message }),
  });
}

function requireActor(req, res) {
  const actor = actorFromUser(req.user);
  if (!actor) {
    res.status(403).json({ success: false, message: 'Logistics access required.' });
    return null;
  }
  return actor;
}

/**
 * Logistics staff see unassigned orders and their own; admins see everything.
 * Returns [sqlFragment, params] to AND into a WHERE clause.
 */
function scopeClause(actor, params) {
  if (actor.type === ACTOR_TYPE.ADMIN) return '';
  params.push(actor.id);
  return ` AND (o.assigned_logistics_id IS NULL OR o.assigned_logistics_id = $${params.length})
           AND osm.status_name IN ('Processing','Packing','Packed','In Transit','Delivered')`;
}

const BUCKETS = {
  awaiting_processing: `osm.status_name = 'Processing'`,
  awaiting_packing: `osm.status_name = 'Packing' AND o.packing_stage = '${PACKING_STAGE.AWAITING}'`,
  packing: `osm.status_name = 'Packing' AND o.packing_stage = '${PACKING_STAGE.IN_PROGRESS}'`,
  ready_for_shipment: `osm.status_name = 'Packed' AND o.handed_over_at IS NULL`,
  handed_over: `osm.status_name = 'Packed' AND o.handed_over_at IS NOT NULL`,
  in_transit: `osm.status_name = 'In Transit'`,
  history: `osm.status_name IN ('In Transit','Delivered')`,
};

function buildFilters(req, actor) {
  const params = [];
  let where = `WHERE 1=1${scopeClause(actor, params)}`;
  const { q, status, from, to, bucket, assigned } = req.query;

  if (q && String(q).trim()) {
    params.push(`%${String(q).trim().toLowerCase()}%`);
    const i = params.length;
    where += ` AND (LOWER(o.order_number) LIKE $${i} OR LOWER(o.customer_name) LIKE $${i} OR CAST(o.id AS TEXT) LIKE $${i}
               OR LOWER(CONCAT_WS(' ', u.first_name, u.last_name)) LIKE $${i}
               OR LOWER(COALESCE(o.shiprocket_awb_code,'')) LIKE $${i})`;
  }
  if (status && status !== 'All') {
    const list = String(status).split(',').map((s) => s.trim()).filter(Boolean);
    params.push(list);
    where += ` AND osm.status_name = ANY($${params.length}::text[])`;
  }
  if (from && /^\d{4}-\d{2}-\d{2}$/.test(from)) {
    params.push(from);
    where += ` AND o.created_at >= ($${params.length}::date AT TIME ZONE 'Asia/Kolkata')`;
  }
  if (to && /^\d{4}-\d{2}-\d{2}$/.test(to)) {
    params.push(to);
    where += ` AND o.created_at < (($${params.length}::date + 1) AT TIME ZONE 'Asia/Kolkata')`;
  }
  if (bucket && BUCKETS[bucket]) where += ` AND ${BUCKETS[bucket]}`;
  if (assigned === 'me') {
    params.push(actor.id);
    where += ` AND o.assigned_logistics_id = $${params.length}`;
  } else if (assigned === 'unassigned') {
    where += ' AND o.assigned_logistics_id IS NULL';
  } else if (assigned && /^[0-9a-f-]{36}$/i.test(assigned)) {
    params.push(assigned);
    where += ` AND o.assigned_logistics_id = $${params.length}`;
  }
  return { where, params };
}

const ORDER_LIST_COLUMNS = `
  o.id, o.order_number AS "orderNumber", ${CUSTOMER_DISPLAY_NAME_SQL} AS "customerName",
  o.customer_name AS "shipToName", o.customer_email AS "customerEmail",
  o.customer_phone AS "customerPhone", o.created_at AS "createdAt",
  COALESCE(osm.status_name, o.status::text) AS status, o.status AS "statusId", o.packing_stage AS "packingStage",
  o.payment_status AS "paymentStatus", o.payment_method AS "paymentMethod", o.total_amount AS "totalAmount",
  o.shipping_city AS "shippingCity", o.shipping_state AS "shippingState",
  o.shiprocket_awb_code AS "awbCode", o.shiprocket_courier_name AS "courierName", o.tracking_url AS "trackingUrl",
  o.tracking_status AS "trackingStatus", o.handed_over_at AS "handedOverAt", o.packed_at AS "packedAt",
  o.in_transit_at AS "inTransitAt", o.delivered_at AS "deliveredAt", o.assigned_logistics_id AS "assignedStaffId",
  NULLIF(TRIM(CONCAT(a.first_name, ' ', a.last_name)), '') AS "assignedStaffName",
  (SELECT COALESCE(SUM(quantity), 0)::int FROM order_items WHERE order_id = o.id) AS "itemCount"
`;

/** GET /api/admin/logistics/orders */
export const listOrders = async (req, res) => {
  const actor = requireActor(req, res);
  if (!actor) return;
  try {
    await ensureLogisticsSchema();
    const { where, params } = buildFilters(req, actor);
    const pageSize = Math.min(Math.max(parseInt(req.query.pageSize, 10) || 25, 1), 100);
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);

    const countRes = await db.query(
      `SELECT COUNT(*)::int AS n
       FROM orders o
       LEFT JOIN public.order_status_masters osm ON osm.id = o.status
       LEFT JOIN users u ON u.id = o.user_id
       ${where}`,
      params
    );
    const listParams = [...params, pageSize, (page - 1) * pageSize];
    const { rows } = await db.query(
      `SELECT ${ORDER_LIST_COLUMNS}
       FROM orders o
       LEFT JOIN public.order_status_masters osm ON osm.id = o.status
       LEFT JOIN admin_users a ON a.id = o.assigned_logistics_id
       LEFT JOIN users u ON u.id = o.user_id
       ${where}
       ORDER BY o.created_at DESC, o.id DESC
       LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams
    );
    return res.json({
      success: true,
      page,
      pageSize,
      total: countRes.rows[0].n,
      orders: rows.map((r) => ({ ...r, totalAmount: parseFloat(r.totalAmount || 0) })),
    });
  } catch (err) {
    return sendError(res, err, 'Failed to load orders.');
  }
};

/** GET /api/admin/logistics/summary — counts per status and per logistics bucket. */
export const getSummary = async (req, res) => {
  const actor = requireActor(req, res);
  if (!actor) return;
  try {
    await ensureLogisticsSchema();
    const { where, params } = buildFilters({ query: { q: req.query.q, from: req.query.from, to: req.query.to } }, actor);
    const bucketSelects = Object.entries(BUCKETS)
      .map(([k, cond]) => `COUNT(*) FILTER (WHERE ${cond})::int AS "${k}"`)
      .join(', ');
    const { rows } = await db.query(
      `SELECT COUNT(*)::int AS total,
         COUNT(*) FILTER (WHERE osm.status_name = 'Processing')::int AS processing,
         COUNT(*) FILTER (WHERE osm.status_name = 'Packing')::int AS packing,
         COUNT(*) FILTER (WHERE osm.status_name = 'Packed')::int AS packed,
         COUNT(*) FILTER (WHERE osm.status_name = 'In Transit')::int AS "inTransit",
         COUNT(*) FILTER (WHERE osm.status_name = 'Delivered')::int AS delivered,
         COUNT(*) FILTER (WHERE osm.status_name = 'On Hold')::int AS "onHold",
         COUNT(*) FILTER (WHERE osm.status_name = 'Pending')::int AS pending,
         COUNT(*) FILTER (WHERE osm.status_name = 'Cancelled')::int AS cancelled,
         ${bucketSelects}
       FROM orders o
       LEFT JOIN public.order_status_masters osm ON osm.id = o.status
       LEFT JOIN users u ON u.id = o.user_id
       ${where}`,
      params
    );
    return res.json({ success: true, summary: rows[0] });
  } catch (err) {
    return sendError(res, err, 'Failed to load summary.');
  }
};

/** GET /api/admin/logistics/orders/:id — full order, timeline, tracking and allowed actions. */
export const getOrderDetail = async (req, res) => {
  const actor = requireActor(req, res);
  if (!actor) return;
  try {
    await ensureLogisticsSchema();
    const id = String(req.params.id || '');
    if (!/^\d+$/.test(id)) return res.status(400).json({ success: false, message: 'Invalid order id.' });

    const params = [id];
    const scope = scopeClause(actor, params);
    const { rows } = await db.query(
      `SELECT o.*, COALESCE(osm.status_name, o.status::text) AS status_name, o.status AS status_id,
              NULLIF(TRIM(CONCAT(a.first_name, ' ', a.last_name)), '') AS assigned_staff_name, a.email AS assigned_staff_email,
              ${CUSTOMER_DISPLAY_NAME_SQL} AS customer_display_name
       FROM orders o
       LEFT JOIN public.order_status_masters osm ON osm.id = o.status
       LEFT JOIN admin_users a ON a.id = o.assigned_logistics_id
       LEFT JOIN users u ON u.id = o.user_id
       WHERE o.id = $1${scope}`,
      params
    );
    const o = rows[0];
    if (!o) return res.status(404).json({ success: false, message: 'Order not found.' });
    o.status = o.status_name || o.status;

    const [items, history, events, shipments, handovers, assignments, delivery] = await Promise.all([
      db.query(
        `SELECT id, product_id AS "productId", product_name AS name, product_sku AS sku, product_image AS image,
                price, quantity, total_price AS "totalPrice"
         FROM order_items WHERE order_id = $1 ORDER BY id`,
        [id]
      ),
      db.query(
        `SELECT id, event, from_status AS "fromStatus", to_status AS "toStatus", actor_type AS "actorType",
                actor_name AS "actorName", note, metadata, created_at AS "createdAt"
         FROM order_status_history WHERE order_id = $1 ORDER BY created_at, id`,
        [id]
      ),
      db.query(
        `SELECT id, status_label AS "statusLabel", status_code AS "statusCode", activity, location,
                event_time AS "eventTime", source, created_at AS "createdAt"
         FROM tracking_events WHERE order_id = $1 ORDER BY event_time DESC NULLS LAST, id DESC`,
        [id]
      ),
      db.query(
        `SELECT id, shiprocket_order_id AS "shiprocketOrderId", shipment_id AS "shipmentId", awb_code AS "awbCode",
                courier_name AS "courierName", status, current_status AS "currentStatus", current_location AS "currentLocation",
                etd, tracking_url AS "trackingUrl", label_url AS "labelUrl", pickup_requested_at AS "pickupRequestedAt",
                error_message AS "errorMessage", created_at AS "createdAt", updated_at AS "updatedAt"
         FROM shipments WHERE order_id = $1 ORDER BY id DESC`,
        [id]
      ),
      db.query(
        `SELECT id, shipment_id AS "shipmentId", awb_code AS "awbCode", courier_name AS "courierName", status,
                handed_over_by_name AS "handedOverBy", handed_over_at AS "handedOverAt", notes
         FROM shipment_handovers WHERE order_id = $1 ORDER BY handed_over_at DESC`,
        [id]
      ),
      db.query(
        `SELECT la.id, la.staff_id AS "staffId", NULLIF(TRIM(CONCAT(a.first_name, ' ', a.last_name)), '') AS "staffName",
                la.assigned_by_name AS "assignedBy", la.note, la.assigned_at AS "assignedAt", la.unassigned_at AS "unassignedAt"
         FROM logistics_assignments la LEFT JOIN admin_users a ON a.id = la.staff_id
         WHERE la.order_id = $1 ORDER BY la.assigned_at DESC`,
        [id]
      ),
      db.query(
        `SELECT awb_code AS "awbCode", delivered_at AS "deliveredAt", confirmed_via AS "confirmedVia",
                status_label AS "statusLabel", created_at AS "recordedAt"
         FROM delivery_confirmations WHERE order_id = $1`,
        [id]
      ),
    ]);

    const live = shipments.rows.find((s) => !LIVE_SHIPMENT_EXCLUDED.includes(s.status)) || null;
    const liveHandover = live ? handovers.rows.find((h) => String(h.shipmentId) === String(live.id)) : null;

    return res.json({
      success: true,
      lifecycleSteps: LIFECYCLE_STEPS,
      order: {
        id: o.id,
        orderNumber: o.order_number,
        status: o.status,
        statusId: o.status_id,
        packingStage: o.packing_stage,
        createdAt: o.created_at,
        customer: {
          name: o.customer_display_name || o.customer_name,
          shipToName: o.customer_name,
          email: o.customer_email,
          phone: o.customer_phone,
        },
        shippingAddress: {
          address: o.shipping_address,
          city: o.shipping_city,
          state: o.shipping_state,
          postalCode: o.shipping_postal_code,
          country: o.shipping_country,
        },
        payment: {
          status: o.payment_status,
          method: o.payment_method,
          razorpayPaymentId: o.razorpay_payment_id,
        },
        amounts: {
          subtotal: parseFloat(o.subtotal || 0),
          shippingFee: parseFloat(o.shipping_fee || 0),
          tax: parseFloat(o.tax || 0),
          total: parseFloat(o.total_amount || 0),
        },
        notes: o.notes,
        package:
          o.package_weight_kg != null
            ? {
                weightKg: parseFloat(o.package_weight_kg),
                lengthCm: parseFloat(o.package_length_cm),
                breadthCm: parseFloat(o.package_breadth_cm),
                heightCm: parseFloat(o.package_height_cm),
              }
            : null,
        assignedStaff: o.assigned_logistics_id
          ? { id: o.assigned_logistics_id, name: o.assigned_staff_name || o.assigned_staff_email }
          : null,
        timestamps: {
          placedAt: o.created_at,
          approvedAt: o.approved_at,
          packingStartedAt: o.packing_started_at,
          packedAt: o.packed_at,
          handedOverAt: o.handed_over_at,
          inTransitAt: o.in_transit_at,
          deliveredAt: o.delivered_at,
          cancelledAt: o.cancelled_at,
        },
        awbCode: o.shiprocket_awb_code,
        courierName: o.shiprocket_courier_name,
        trackingUrl: o.tracking_url,
        trackingStatus: o.tracking_status,
        trackingSyncedAt: o.tracking_synced_at,
        items: items.rows.map((it) => ({ ...it, price: parseFloat(it.price), totalPrice: parseFloat(it.totalPrice) })),
      },
      shipment: live,
      shipments: shipments.rows,
      handovers: handovers.rows,
      assignments: assignments.rows,
      statusHistory: history.rows,
      trackingEvents: events.rows,
      deliveryConfirmation: delivery.rows[0] || null,
      availableActions: availableActions(o, actor, {
        hasLiveShipment: Boolean(live),
        hasAwb: Boolean(live?.awbCode),
        hasHandover: Boolean(liveHandover),
      }),
    });
  } catch (err) {
    return sendError(res, err, 'Failed to load order.');
  }
};

/** POST /api/admin/logistics/orders/:id/actions/:action */
export const runOrderAction = async (req, res) => {
  const actor = requireActor(req, res);
  if (!actor) return;
  const { id, action } = req.params;
  const input = req.body || {};
  try {
    let result;
    let message;
    if (MANUAL_ACTIONS.includes(action)) {
      result = await performOrderAction({ orderId: id, action, actor, input });
      message = 'Order updated.';
    } else if (action === 'create_shipment') {
      result = await shipmentService.createShipment({ orderId: id, actor, courierId: input.courierId || null });
      message = result.message || `Shipment created. AWB ${result.awbCode}.`;
    } else if (action === 'assign_awb') {
      result = await shipmentService.assignAwb({ orderId: id, actor, courierId: input.courierId || null });
      message = `AWB ${result.awbCode} assigned.`;
    } else if (action === 'request_pickup') {
      result = await shipmentService.requestPickup({ orderId: id, actor });
      message = 'Pickup requested.';
    } else if (action === 'generate_label') {
      result = await shipmentService.generateLabel({ orderId: id, actor });
      message = 'Label ready.';
    } else if (action === 'cancel_shipment') {
      result = await shipmentService.cancelShipment({ orderId: id, actor, note: input.note });
      message = 'Shipment cancelled.';
    } else if (action === 'sync_tracking') {
      result = await syncOrderTracking(id);
      if (!result.synced) {
        return res.status(502).json({
          success: false,
          message:
            result.reason === 'NO_AWB'
              ? 'This order has no AWB yet.'
              : `Could not fetch tracking from Shiprocket${result.error ? `: ${result.error}` : ''}.`,
        });
      }
      message = result.change ? `Order moved to ${result.change.to}.` : 'Tracking refreshed.';
    } else {
      return res.status(400).json({ success: false, message: `Unknown action "${action}".` });
    }
    const partial = result && result.shipmentCreated && result.awbAssigned === false;
    return res.status(partial ? 202 : 200).json({ success: true, message, result });
  } catch (err) {
    return sendError(res, err, 'Action failed.');
  }
};

// ---------------------------------------------------------------------------
// Logistics staff accounts (admin only)
// ---------------------------------------------------------------------------

const staffRow = (u) => ({
  id: u.id,
  firstName: u.first_name || '',
  lastName: u.last_name || '',
  name: `${u.first_name || ''} ${u.last_name || ''}`.trim() || u.email,
  email: u.email,
  phone: u.phone || '',
  status: Number(u.status) === 1 ? 'Active' : 'Inactive',
  lastLoginAt: u.last_login_at,
  createdAt: u.created_at,
  activeOrders: u.active_orders != null ? Number(u.active_orders) : undefined,
});

function validatePassword(password) {
  const p = String(password || '');
  if (p.length < 8 || !/[A-Za-z]/.test(p) || !/\d/.test(p)) {
    throw new LifecycleError(400, 'Password must be at least 8 characters and include letters and numbers.', 'WEAK_PASSWORD');
  }
  return p;
}

export const listStaff = async (req, res) => {
  try {
    await ensureLogisticsSchema();
    const { rows } = await db.query(
      `SELECT a.*, (SELECT COUNT(*) FROM orders o
                     LEFT JOIN public.order_status_masters osm ON osm.id = o.status
                     WHERE o.assigned_logistics_id = a.id
                     AND osm.status_name IN ('Processing','Packing','Packed')) AS active_orders
       FROM admin_users a WHERE a.user_type = $1 ORDER BY a.created_at DESC`,
      [STAFF_TYPE]
    );
    return res.json({ success: true, staff: rows.map(staffRow) });
  } catch (err) {
    return sendError(res, err, 'Failed to load logistics staff.');
  }
};

export const createStaff = async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const firstName = String(req.body?.firstName || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, message: 'A valid email is required.' });
    }
    if (!firstName) return res.status(400).json({ success: false, message: 'First name is required.' });
    const password = validatePassword(req.body?.password);

    const { rows: existing } = await db.query('SELECT id FROM admin_users WHERE LOWER(email) = $1', [email]);
    if (existing.length) return res.status(409).json({ success: false, message: 'An account with this email already exists.' });

    const hash = await bcrypt.hash(password, 10);
    const { rows } = await db.query(
      `INSERT INTO admin_users (email, password_hash, first_name, last_name, phone, user_type, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, 1, NOW(), NOW()) RETURNING *`,
      [email, hash, firstName, String(req.body?.lastName || '').trim() || null, String(req.body?.phone || '').trim() || null, STAFF_TYPE]
    );
    console.log(`[Logistics] Staff account ${email} created by ${req.user?.email}`);
    return res.status(201).json({ success: true, message: 'Logistics staff account created.', staff: staffRow(rows[0]) });
  } catch (err) {
    return sendError(res, err, 'Failed to create logistics staff account.');
  }
};

async function loadStaff(id) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id))) return null;
  const { rows } = await db.query('SELECT * FROM admin_users WHERE id = $1 AND user_type = $2', [id, STAFF_TYPE]);
  return rows[0] || null;
}

export const updateStaff = async (req, res) => {
  try {
    const staff = await loadStaff(req.params.id);
    if (!staff) return res.status(404).json({ success: false, message: 'Logistics staff not found.' });
    const firstName = req.body?.firstName !== undefined ? String(req.body.firstName).trim() : staff.first_name;
    if (!firstName) return res.status(400).json({ success: false, message: 'First name is required.' });
    const { rows } = await db.query(
      `UPDATE admin_users SET first_name = $1, last_name = $2, phone = $3, updated_at = NOW() WHERE id = $4 RETURNING *`,
      [
        firstName,
        req.body?.lastName !== undefined ? String(req.body.lastName).trim() || null : staff.last_name,
        req.body?.phone !== undefined ? String(req.body.phone).trim() || null : staff.phone,
        staff.id,
      ]
    );
    return res.json({ success: true, message: 'Staff details updated.', staff: staffRow(rows[0]) });
  } catch (err) {
    return sendError(res, err, 'Failed to update staff.');
  }
};

export const setStaffStatus = async (req, res) => {
  try {
    const staff = await loadStaff(req.params.id);
    if (!staff) return res.status(404).json({ success: false, message: 'Logistics staff not found.' });
    const active = req.body?.status === 'Active' || req.body?.status === 1 || req.body?.active === true;
    const { rows } = await db.query('UPDATE admin_users SET status = $1, updated_at = NOW() WHERE id = $2 RETURNING *', [
      active ? 1 : 0,
      staff.id,
    ]);
    if (!active) await revokeAllUserTokens(1, staff.id);
    return res.json({
      success: true,
      message: active ? 'Account activated.' : 'Account deactivated and signed out.',
      staff: staffRow(rows[0]),
    });
  } catch (err) {
    return sendError(res, err, 'Failed to update account status.');
  }
};

export const resetStaffPassword = async (req, res) => {
  try {
    const staff = await loadStaff(req.params.id);
    if (!staff) return res.status(404).json({ success: false, message: 'Logistics staff not found.' });
    const password = validatePassword(req.body?.password);
    const hash = await bcrypt.hash(password, 10);
    await db.query('UPDATE admin_users SET password_hash = $1, updated_at = NOW() WHERE id = $2', [hash, staff.id]);
    await revokeAllUserTokens(1, staff.id);
    return res.json({ success: true, message: 'Password reset. Existing sessions were signed out.' });
  } catch (err) {
    return sendError(res, err, 'Failed to reset password.');
  }
};

// ---------------------------------------------------------------------------
// Shiprocket tracking webhook (public, token-authenticated)
// ---------------------------------------------------------------------------

/**
 * POST /api/logistics/tracking-webhook
 * Configure in Shiprocket > Settings > API > Webhooks with header x-api-key =
 * SHIPROCKET_WEBHOOK_TOKEN. (Shiprocket rejects URLs containing "shiprocket",
 * "kartrocket", "sr" or "kr", hence the neutral path.)
 */
export const trackingWebhook = async (req, res) => {
  const expected = process.env.SHIPROCKET_WEBHOOK_TOKEN;
  if (!expected) {
    console.error('[Tracking Webhook] SHIPROCKET_WEBHOOK_TOKEN is not configured; rejecting.');
    return res.status(503).json({ success: false, message: 'Webhook not configured.' });
  }
  const provided = String(req.headers['x-api-key'] || '');
  const a = Buffer.from(crypto.createHash('sha256').update(provided).digest('hex'));
  const b = Buffer.from(crypto.createHash('sha256').update(expected).digest('hex'));
  if (!crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ success: false, message: 'Invalid webhook token.' });
  }
  try {
    const result = await processTrackingWebhook(req.rawBody, req.body);
    return res.status(200).json({ success: true, ...result });
  } catch (err) {
    console.error('[Tracking Webhook] Processing error:', err);
    return res.status(500).json({ success: false, message: 'Processing failed; will retry.' });
  }
};

export default {
  listOrders,
  getSummary,
  getOrderDetail,
  runOrderAction,
  listStaff,
  createStaff,
  updateStaff,
  setStaffStatus,
  resetStaffPassword,
  trackingWebhook,
};

export { ORDER_STATUS };
