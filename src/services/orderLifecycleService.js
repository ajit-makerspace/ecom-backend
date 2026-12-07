import db from '../config/db.js';
import emailService from './emailService.js';
import { ensureLogisticsSchema } from './logisticsSchema.js';
import { currentCustomerName } from '../utils/customerName.js';
import {
  ORDER_STATUS,
  resolveOrderStatusId,
  normalizeOrderStatusFields,
  dispatchOrderWhatsappMessage,
} from './orderStatusService.js';

/**
 * Order lifecycle
 * ---------------
 *   Order Placed ─► Processing ─approve─► Packing (awaiting) ─start─► Packing (in progress)
 *     ─mark packed─► Packed ─[Shiprocket shipment + AWB, manual handover]─►
 *     In Transit (Shiprocket only) ─► Delivered (verified Shiprocket only)
 *
 * Side states (admin only): On Hold, Cancelled. "Pending" is a legacy state for
 * orders placed before this lifecycle existed.
 *
 * Every change goes through this module: it locks the order row, validates the
 * transition and the actor's role, and writes order_status_history in the same
 * transaction.
 */

export { ORDER_STATUS };

export const LIFECYCLE_STEPS = [
  'Order Placed',
  ORDER_STATUS.PROCESSING,
  ORDER_STATUS.PACKING,
  ORDER_STATUS.PACKED,
  ORDER_STATUS.IN_TRANSIT,
  ORDER_STATUS.DELIVERED,
];

export const PACKING_STAGE = Object.freeze({
  AWAITING: 'AWAITING_PACKING',
  IN_PROGRESS: 'PACKING_IN_PROGRESS',
  PACKED: 'PACKED',
});

export const ACTOR_TYPE = Object.freeze({
  ADMIN: 'admin',
  LOGISTICS: 'logistics',
  SHIPROCKET: 'shiprocket',
  SYSTEM: 'system',
  CUSTOMER: 'customer',
});

export const LIVE_SHIPMENT_EXCLUDED = ['CANCELLED', 'FAILED', 'SUPERSEDED'];

export class LifecycleError extends Error {
  constructor(statusCode, message, code = 'LIFECYCLE_ERROR') {
    super(message);
    this.name = 'LifecycleError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

/** Maps an authenticated admin-panel user to a lifecycle actor (or null). */
export function actorFromUser(user) {
  if (!user) return null;
  const type = Number(user.user_type);
  const id = user.adminId || user.id;
  const name = `${user.first_name || ''} ${user.last_name || ''}`.trim() || user.email || 'Unknown';
  if (type === 1) return { type: ACTOR_TYPE.ADMIN, id, name, email: user.email };
  if (type === 6) return { type: ACTOR_TYPE.LOGISTICS, id, name, email: user.email };
  return null;
}

export const SHIPROCKET_ACTOR = Object.freeze({ type: ACTOR_TYPE.SHIPROCKET, id: null, name: 'Shiprocket' });

export async function lockOrder(client, orderId) {
  const id = String(orderId || '');
  if (!/^\d+$/.test(id)) throw new LifecycleError(400, 'Invalid order id.', 'INVALID_ORDER_ID');
  const { rows } = await client.query(
    `SELECT o.*, osm.status_name AS status_name, o.status AS status_id
     FROM orders o
     LEFT JOIN public.order_status_masters osm ON osm.id = o.status
     WHERE o.id = $1
     FOR UPDATE OF o`,
    [id]
  );
  if (rows.length === 0) throw new LifecycleError(404, 'Order not found.', 'ORDER_NOT_FOUND');
  return normalizeOrderStatusFields(rows[0]);
}

export async function recordHistory(client, { orderId, event, from = null, to = null, actor, note = null, metadata = {} }) {
  await client.query(
    `INSERT INTO order_status_history (order_id, event, from_status, to_status, actor_type, actor_id, actor_name, note, metadata)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [orderId, event, from, to, actor.type, actor.id || null, actor.name || null, note, JSON.stringify(metadata || {})]
  );
}

/**
 * Records the first lifecycle entries for a freshly created order. Call inside
 * the order-creation transaction (wrapped in a savepoint by callers so a
 * history failure never blocks a customer order).
 */
export async function recordOrderPlaced(client, { orderId, status, paymentStatus, source, note = null }) {
  // No ensureLogisticsSchema() here: we are inside the order transaction, and the
  // migration's ALTER TABLE orders would wait on it (deadlock). The schema is
  // applied at server start; callers wrap this in a savepoint.
  const actor = { type: ACTOR_TYPE.CUSTOMER, id: null, name: 'Customer' };
  await recordHistory(client, {
    orderId,
    event: 'ORDER_PLACED',
    from: null,
    to: status,
    actor,
    note,
    metadata: { paymentStatus, source },
  });
}

async function getLiveShipment(client, orderId) {
  const { rows } = await client.query(
    `SELECT * FROM shipments WHERE order_id = $1 AND status <> ALL($2::text[]) ORDER BY id DESC LIMIT 1`,
    [orderId, LIVE_SHIPMENT_EXCLUDED]
  );
  return rows[0] || null;
}

/**
 * Logistics staff may only act on orders assigned to them; acting on an
 * unassigned order claims it. Admins may act on anything.
 */
async function ensureCanActOn(client, order, actor) {
  if (actor.type === ACTOR_TYPE.ADMIN) return;
  if (actor.type !== ACTOR_TYPE.LOGISTICS) {
    throw new LifecycleError(403, 'Not authorized to manage logistics.', 'FORBIDDEN');
  }
  if (order.assigned_logistics_id && String(order.assigned_logistics_id) !== String(actor.id)) {
    throw new LifecycleError(403, 'This order is assigned to another logistics staff member.', 'ASSIGNED_TO_OTHER');
  }
  if (!order.assigned_logistics_id) {
    await assignStaff(client, order, { staffId: actor.id, by: actor, note: 'Self-assigned on first action' });
  }
}

async function assignStaff(client, order, { staffId, by, note = null }) {
  const { rows: staffRows } = await client.query(
    'SELECT id, first_name, last_name, email, user_type, status FROM admin_users WHERE id = $1',
    [staffId]
  );
  const staff = staffRows[0];
  if (!staff || Number(staff.user_type) !== 6 || Number(staff.status) !== 1) {
    throw new LifecycleError(400, 'Select an active logistics staff member.', 'INVALID_STAFF');
  }
  await client.query(
    'UPDATE logistics_assignments SET unassigned_at = NOW() WHERE order_id = $1 AND unassigned_at IS NULL',
    [order.id]
  );
  await client.query(
    `INSERT INTO logistics_assignments (order_id, staff_id, assigned_by, assigned_by_name, note)
     VALUES ($1, $2, $3, $4, $5)`,
    [order.id, staff.id, by.id || null, by.name || null, note]
  );
  await client.query('UPDATE orders SET assigned_logistics_id = $1, updated_at = NOW() WHERE id = $2', [
    staff.id,
    order.id,
  ]);
  const staffName = `${staff.first_name || ''} ${staff.last_name || ''}`.trim() || staff.email;
  await recordHistory(client, {
    orderId: order.id,
    event: 'ASSIGNED',
    from: order.status,
    to: order.status,
    actor: by,
    note,
    metadata: { staffId: staff.id, staffName },
  });
  order.assigned_logistics_id = staff.id;
}

const isPaid = (order) => String(order.payment_status || '').toLowerCase() === 'paid';

function requireStatus(order, allowed, message) {
  if (!allowed.includes(order.status)) {
    throw new LifecycleError(
      409,
      message || `Not allowed while the order is "${order.status}".`,
      'INVALID_TRANSITION'
    );
  }
}

function requireNote(input, label = 'A reason') {
  const note = String(input?.note || '').trim();
  if (note.length < 3) throw new LifecycleError(400, `${label} is required.`, 'NOTE_REQUIRED');
  return note.slice(0, 1000);
}

function parseDimension(value, label, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0 || n > max) {
    throw new LifecycleError(400, `${label} must be a number between 0 and ${max}.`, 'INVALID_PACKAGE');
  }
  return Math.round(n * 1000) / 1000;
}

/**
 * Manual actions. `roles` lists the actor types allowed to perform each one.
 * In Transit and Delivered are deliberately absent: only Shiprocket sets them.
 */
const ACTIONS = {
  approve: {
    roles: [ACTOR_TYPE.ADMIN, ACTOR_TYPE.LOGISTICS],
    async run(client, order, actor, input) {
      requireStatus(order, [ORDER_STATUS.PROCESSING], 'Only orders in "Processing" can be approved for packing.');
      if (!isPaid(order)) {
        throw new LifecycleError(409, 'Payment has not been received for this order yet.', 'PAYMENT_PENDING');
      }
      const packingStatusId = await resolveOrderStatusId(ORDER_STATUS.PACKING, client);
      await client.query(
        `UPDATE orders SET status = $1, packing_stage = $2, approved_at = NOW(), updated_at = NOW() WHERE id = $3`,
        [packingStatusId, PACKING_STAGE.AWAITING, order.id]
      );
      return { event: 'APPROVED_FOR_PACKING', to: ORDER_STATUS.PACKING, note: input?.note || null };
    },
  },

  start_packing: {
    roles: [ACTOR_TYPE.ADMIN, ACTOR_TYPE.LOGISTICS],
    async run(client, order, actor, input) {
      requireStatus(order, [ORDER_STATUS.PACKING], 'The order must be approved for packing first.');
      if (order.packing_stage !== PACKING_STAGE.AWAITING) {
        throw new LifecycleError(409, 'Packing has already started for this order.', 'INVALID_TRANSITION');
      }
      await client.query(
        `UPDATE orders SET packing_stage = $1, packing_started_at = NOW(), updated_at = NOW() WHERE id = $2`,
        [PACKING_STAGE.IN_PROGRESS, order.id]
      );
      return { event: 'PACKING_STARTED', to: ORDER_STATUS.PACKING, note: input?.note || null };
    },
  },

  mark_packed: {
    roles: [ACTOR_TYPE.ADMIN, ACTOR_TYPE.LOGISTICS],
    async run(client, order, actor, input) {
      requireStatus(order, [ORDER_STATUS.PACKING], 'The order must be in packing before it can be marked packed.');
      if (order.packing_stage !== PACKING_STAGE.IN_PROGRESS) {
        throw new LifecycleError(409, 'Start packing before marking the order as packed.', 'INVALID_TRANSITION');
      }
      const weight = parseDimension(input?.packageWeightKg, 'Package weight (kg)', 50);
      const length = parseDimension(input?.packageLengthCm, 'Package length (cm)', 200);
      const breadth = parseDimension(input?.packageBreadthCm, 'Package breadth (cm)', 200);
      const height = parseDimension(input?.packageHeightCm, 'Package height (cm)', 200);
      const packedStatusId = await resolveOrderStatusId(ORDER_STATUS.PACKED, client);
      await client.query(
        `UPDATE orders
         SET status = $1, packing_stage = $2, packed_at = NOW(),
             package_weight_kg = $3, package_length_cm = $4, package_breadth_cm = $5, package_height_cm = $6,
             updated_at = NOW()
         WHERE id = $7`,
        [packedStatusId, PACKING_STAGE.PACKED, weight, length, breadth, height, order.id]
      );
      return {
        event: 'PACKED',
        to: ORDER_STATUS.PACKED,
        note: input?.note || null,
        metadata: { weightKg: weight, lengthCm: length, breadthCm: breadth, heightCm: height },
      };
    },
  },

  mark_handed_over: {
    roles: [ACTOR_TYPE.ADMIN, ACTOR_TYPE.LOGISTICS],
    async run(client, order, actor, input) {
      requireStatus(
        order,
        [ORDER_STATUS.PACKED, ORDER_STATUS.IN_TRANSIT],
        'Only packed orders with a shipment can be handed over.'
      );
      const shipment = await getLiveShipment(client, order.id);
      if (!shipment?.awb_code) {
        throw new LifecycleError(409, 'Create the Shiprocket shipment and AWB before handing over.', 'AWB_REQUIRED');
      }
      const { rows: existing } = await client.query('SELECT id FROM shipment_handovers WHERE shipment_id = $1', [
        shipment.id,
      ]);
      if (existing.length > 0) {
        throw new LifecycleError(409, 'Handover has already been recorded for this shipment.', 'ALREADY_HANDED_OVER');
      }
      const note = input?.note ? String(input.note).trim().slice(0, 1000) : null;
      const { rows } = await client.query(
        `INSERT INTO shipment_handovers (order_id, shipment_id, awb_code, courier_name, handed_over_by, handed_over_by_name, notes)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id, handed_over_at`,
        [order.id, shipment.id, shipment.awb_code, shipment.courier_name, actor.id, actor.name, note]
      );
      await client.query('UPDATE orders SET handed_over_at = $1, updated_at = NOW() WHERE id = $2', [
        rows[0].handed_over_at,
        order.id,
      ]);
      // Status is NOT changed here: In Transit comes only from Shiprocket tracking.
      return {
        event: 'HANDED_OVER',
        to: order.status,
        note,
        metadata: { awb: shipment.awb_code, courier: shipment.courier_name, handoverId: rows[0].id },
      };
    },
  },

  assign: {
    roles: [ACTOR_TYPE.ADMIN],
    skipOwnership: true,
    async run(client, order, actor, input) {
      requireStatus(
        order,
        [ORDER_STATUS.PENDING, ORDER_STATUS.ON_HOLD, ORDER_STATUS.PROCESSING, ORDER_STATUS.PACKING, ORDER_STATUS.PACKED, ORDER_STATUS.IN_TRANSIT],
        'Completed or cancelled orders cannot be reassigned.'
      );
      await assignStaff(client, order, { staffId: input?.staffId, by: actor, note: input?.note || null });
      return { skipHistory: true, to: order.status };
    },
  },

  hold: {
    roles: [ACTOR_TYPE.ADMIN],
    skipOwnership: true,
    async run(client, order, actor, input) {
      requireStatus(order, [ORDER_STATUS.PROCESSING, ORDER_STATUS.PACKING]);
      const note = requireNote(input, 'A reason for putting the order on hold');
      const onHoldStatusId = await resolveOrderStatusId(ORDER_STATUS.ON_HOLD, client);
      await client.query(`UPDATE orders SET status = $1, packing_stage = NULL, updated_at = NOW() WHERE id = $2`, [
        onHoldStatusId,
        order.id,
      ]);
      return { event: 'ON_HOLD', to: ORDER_STATUS.ON_HOLD, note };
    },
  },

  release: {
    roles: [ACTOR_TYPE.ADMIN],
    skipOwnership: true,
    async run(client, order, actor, input) {
      requireStatus(order, [ORDER_STATUS.ON_HOLD, ORDER_STATUS.PENDING]);
      const note = requireNote(input, 'A note explaining the release');
      const processingStatusId = await resolveOrderStatusId(ORDER_STATUS.PROCESSING, client);
      await client.query(`UPDATE orders SET status = $1, packing_stage = NULL, updated_at = NOW() WHERE id = $2`, [
        processingStatusId,
        order.id,
      ]);
      return { event: 'RELEASED', to: ORDER_STATUS.PROCESSING, note };
    },
  },

  mark_payment_received: {
    roles: [ACTOR_TYPE.ADMIN],
    skipOwnership: true,
    async run(client, order, actor, input) {
      if (isPaid(order)) throw new LifecycleError(409, 'Payment is already marked as received.', 'ALREADY_PAID');
      requireStatus(order, [ORDER_STATUS.PENDING, ORDER_STATUS.ON_HOLD, ORDER_STATUS.PROCESSING]);
      const note = requireNote(input, 'A payment reference');
      const to = order.status === ORDER_STATUS.PENDING ? ORDER_STATUS.PROCESSING : order.status;
      const toStatusId = await resolveOrderStatusId(to, client);
      await client.query(`UPDATE orders SET payment_status = 'Paid', status = $1, updated_at = NOW() WHERE id = $2`, [
        toStatusId,
        order.id,
      ]);
      return { event: 'PAYMENT_RECEIVED', to, note, metadata: { previousPaymentStatus: order.payment_status } };
    },
  },

  cancel: {
    roles: [ACTOR_TYPE.ADMIN],
    skipOwnership: true,
    async run(client, order, actor, input) {
      requireStatus(
        order,
        [ORDER_STATUS.PENDING, ORDER_STATUS.ON_HOLD, ORDER_STATUS.PROCESSING, ORDER_STATUS.PACKING, ORDER_STATUS.PACKED],
        'Orders that are in transit or delivered cannot be cancelled here.'
      );
      const note = requireNote(input, 'A cancellation reason');
      const shipment = await getLiveShipment(client, order.id);
      if (shipment) {
        throw new LifecycleError(409, 'Cancel the Shiprocket shipment before cancelling the order.', 'SHIPMENT_ACTIVE');
      }
      const { rows: items } = await client.query(
        'SELECT product_id, quantity FROM order_items WHERE order_id = $1 AND product_id IS NOT NULL ORDER BY product_id',
        [order.id]
      );
      for (const item of items) {
        await client.query('UPDATE products SET stock = stock + $1, updated_at = NOW() WHERE id = $2', [
          item.quantity,
          item.product_id,
        ]);
      }
      // A paid order needs a refund; we never claim it was refunded automatically.
      const paymentStatus = isPaid(order) ? 'Refund Pending' : order.payment_status;
      const cancelledStatusId = await resolveOrderStatusId(ORDER_STATUS.CANCELLED, client);
      await client.query(
        `UPDATE orders SET status = $1, payment_status = $2, packing_stage = NULL, cancelled_at = NOW(), updated_at = NOW()
         WHERE id = $3`,
        [cancelledStatusId, paymentStatus, order.id]
      );
      return {
        event: 'CANCELLED',
        to: ORDER_STATUS.CANCELLED,
        note,
        metadata: { restockedItems: items.length, paymentStatus },
        notifyCustomer: true,
      };
    },
  },
};

export const MANUAL_ACTIONS = Object.keys(ACTIONS);

/** Which manual actions the actor could take on this order right now (for the UI). */
export function availableActions(order, actor, { hasLiveShipment = false, hasAwb = false, hasHandover = false } = {}) {
  if (!actor) return [];
  const isAdmin = actor.type === ACTOR_TYPE.ADMIN;
  const ownsOrBlank =
    isAdmin || !order.assigned_logistics_id || String(order.assigned_logistics_id) === String(actor.id);
  const out = [];
  const s = order.status;
  if (ownsOrBlank) {
    if (s === ORDER_STATUS.PROCESSING && isPaid(order)) out.push('approve');
    if (s === ORDER_STATUS.PACKING && order.packing_stage === PACKING_STAGE.AWAITING) out.push('start_packing');
    if (s === ORDER_STATUS.PACKING && order.packing_stage === PACKING_STAGE.IN_PROGRESS) out.push('mark_packed');
    if (s === ORDER_STATUS.PACKED && !hasLiveShipment) out.push('create_shipment');
    if (s === ORDER_STATUS.PACKED && hasLiveShipment && !hasAwb) out.push('assign_awb');
    if ([ORDER_STATUS.PACKED, ORDER_STATUS.IN_TRANSIT].includes(s) && hasAwb && !hasHandover) {
      out.push('mark_handed_over');
    }
    if ([ORDER_STATUS.PACKED, ORDER_STATUS.IN_TRANSIT].includes(s) && hasAwb) out.push('sync_tracking');
  }
  if (isAdmin) {
    if ([ORDER_STATUS.PROCESSING, ORDER_STATUS.PACKING].includes(s)) out.push('hold');
    if ([ORDER_STATUS.ON_HOLD, ORDER_STATUS.PENDING].includes(s)) out.push('release');
    if (!isPaid(order) && [ORDER_STATUS.PENDING, ORDER_STATUS.ON_HOLD, ORDER_STATUS.PROCESSING].includes(s)) {
      out.push('mark_payment_received');
    }
    if (s === ORDER_STATUS.PACKED && hasLiveShipment) out.push('cancel_shipment');
    if (
      [ORDER_STATUS.PENDING, ORDER_STATUS.ON_HOLD, ORDER_STATUS.PROCESSING, ORDER_STATUS.PACKING, ORDER_STATUS.PACKED].includes(s) &&
      !hasLiveShipment
    ) {
      out.push('cancel');
    }
    if (![ORDER_STATUS.DELIVERED, ORDER_STATUS.CANCELLED].includes(s)) out.push('assign');
  }
  return out;
}

async function sendStatusEmail(order, newStatus, oldStatus) {
  if (!order?.customer_email) return;
  const customerName = await currentCustomerName(db, order);
  emailService
    .sendOrderStatusUpdateEmail({
      email: order.customer_email,
      customerName,
      shippingName: order.customer_name,
      orderId: order.id,
      orderNumber: order.order_number,
      orderDate: order.created_at,
      newStatus,
      oldStatus,
      paymentStatus: order.payment_status,
      paymentMethod: order.payment_method,
      paymentMode: order.payment_method,
      customerPhone: order.customer_phone,
      deliveryDate: order.delivered_at || order.delivery_date,
      items: [],
      totalAmount: parseFloat(order.total_amount || 0),
      subtotal: parseFloat(order.subtotal || 0),
      shippingFee: parseFloat(order.shipping_fee || 0),
      tax: parseFloat(order.tax || 0),
      shippingAddress: order.shipping_address,
      shippingCity: order.shipping_city,
      shippingState: order.shipping_state,
      shippingPostalCode: order.shipping_postal_code,
      shippingCountry: order.shipping_country,
    })
    .catch((err) => console.error(`[Lifecycle] Status email failed for ${order.order_number}:`, err.message));
}

/**
 * Performs one manual lifecycle action atomically.
 * @returns {Promise<{order: object, event: string}>}
 */
export async function performOrderAction({ orderId, action, actor, input = {} }) {
  await ensureLogisticsSchema();
  const def = ACTIONS[action];
  if (!def) throw new LifecycleError(400, `Unknown action "${action}".`, 'UNKNOWN_ACTION');
  if (!actor || !def.roles.includes(actor.type)) {
    throw new LifecycleError(403, 'You are not allowed to perform this action.', 'FORBIDDEN');
  }

  const client = await db.pool.connect();
  let inTx = false;
  try {
    await client.query('BEGIN');
    inTx = true;
    const order = await lockOrder(client, orderId);
    const before = order.status;
    const beforeStatusId = order.status_id;
    if (!def.skipOwnership) await ensureCanActOn(client, order, actor);

    const result = await def.run(client, order, actor, input);
    if (!result.skipHistory) {
      await recordHistory(client, {
        orderId: order.id,
        event: result.event,
        from: before,
        to: result.to,
        actor,
        note: result.note || null,
        metadata: result.metadata || {},
      });
    }
    const { rows } = await client.query(
      `SELECT o.*, osm.status_name AS status_name, o.status AS status_id
       FROM orders o
       LEFT JOIN public.order_status_masters osm ON osm.id = o.status
       WHERE o.id = $1`,
      [order.id]
    );
    await client.query('COMMIT');
    inTx = false;

    const updatedOrder = normalizeOrderStatusFields(rows[0]);
    if (result.notifyCustomer) sendStatusEmail(updatedOrder, updatedOrder.status, before).catch(() => {});
    if (updatedOrder?.status_id && updatedOrder.status_id !== beforeStatusId) {
      dispatchOrderWhatsappMessage(updatedOrder, updatedOrder.status_id).catch(() => {});
    }
    return { order: updatedOrder, event: result.event || action };
  } catch (err) {
    if (inTx) await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Shiprocket-driven transitions. Never moves an order backwards and is a no-op
 * when the order is already at or past the target.
 *   target IN_TRANSIT: Packed -> In Transit
 *   target DELIVERED:  Packed | In Transit -> Delivered (caller must pass verified data)
 */
export async function applyCarrierTransition(client, order, { target, eventTime, label, metadata = {}, confirmedVia }) {
  const at = eventTime instanceof Date && !isNaN(eventTime) ? eventTime : new Date();

  if (target === ORDER_STATUS.IN_TRANSIT) {
    if (order.status !== ORDER_STATUS.PACKED) return false;
    const inTransitStatusId = await resolveOrderStatusId(ORDER_STATUS.IN_TRANSIT, client);
    await client.query(
      `UPDATE orders SET status = $1, in_transit_at = $2, updated_at = NOW() WHERE id = $3`,
      [inTransitStatusId, at, order.id]
    );
    await recordHistory(client, {
      orderId: order.id,
      event: 'IN_TRANSIT',
      from: order.status,
      to: ORDER_STATUS.IN_TRANSIT,
      actor: SHIPROCKET_ACTOR,
      note: label ? `Shiprocket status: ${label}` : null,
      metadata,
    });
    const prev = order.status;
    order.status = ORDER_STATUS.IN_TRANSIT;
    order.status_id = inTransitStatusId;
    order.in_transit_at = at;
    return { from: prev, to: ORDER_STATUS.IN_TRANSIT, statusId: inTransitStatusId };
  }

  if (target === ORDER_STATUS.DELIVERED) {
    if (![ORDER_STATUS.PACKED, ORDER_STATUS.IN_TRANSIT].includes(order.status)) return false;
    if (!confirmedVia) throw new Error('Delivered requires a verified Shiprocket confirmation.');
    const deliveredStatusId = await resolveOrderStatusId(ORDER_STATUS.DELIVERED, client);
    await client.query(
      `UPDATE orders
       SET status = $1, delivered_at = $2, delivery_date = $2,
           in_transit_at = COALESCE(in_transit_at, $2), updated_at = NOW()
       WHERE id = $3`,
      [deliveredStatusId, at, order.id]
    );
    await recordHistory(client, {
      orderId: order.id,
      event: 'DELIVERED',
      from: order.status,
      to: ORDER_STATUS.DELIVERED,
      actor: SHIPROCKET_ACTOR,
      note: `Delivery confirmed by Shiprocket (${confirmedVia})`,
      metadata,
    });
    const prev = order.status;
    order.status = ORDER_STATUS.DELIVERED;
    order.status_id = deliveredStatusId;
    order.delivered_at = at;
    return { from: prev, to: ORDER_STATUS.DELIVERED, statusId: deliveredStatusId };
  }
  return false;
}

export function notifyCarrierTransition(order, change) {
  if (change && [ORDER_STATUS.IN_TRANSIT, ORDER_STATUS.DELIVERED].includes(change.to)) {
    sendStatusEmail(order, change.to, change.from).catch(() => {});
    dispatchOrderWhatsappMessage(order, change.statusId || order.status_id || change.to).catch(() => {});
  }
}

export default {
  ORDER_STATUS,
  PACKING_STAGE,
  ACTOR_TYPE,
  LIFECYCLE_STEPS,
  LifecycleError,
  actorFromUser,
  performOrderAction,
  availableActions,
  recordHistory,
  recordOrderPlaced,
  applyCarrierTransition,
  notifyCarrierTransition,
  lockOrder,
};
