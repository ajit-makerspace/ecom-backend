import db from '../config/db.js';
import shiprocketService from './shiprocketService.js';
import { ensureLogisticsSchema } from './logisticsSchema.js';
import {
  ORDER_STATUS,
  ACTOR_TYPE,
  LIVE_SHIPMENT_EXCLUDED,
  LifecycleError,
  lockOrder,
  recordHistory,
} from './orderLifecycleService.js';
import { normalizeOrderStatusFields } from './orderStatusService.js';

/**
 * Shiprocket shipment workflow for packed orders.
 *
 * Duplicate protection: a shipment row is inserted in status CREATING inside a
 * transaction before Shiprocket is called. The partial unique index
 * uq_shipments_active_order allows only one live shipment per order, so two
 * concurrent "create shipment" clicks cannot both reach Shiprocket.
 *
 * Creating a shipment or assigning an AWB never changes the order status:
 * In Transit is set only from Shiprocket tracking (see trackingService).
 */

const STALE_CREATING_MS = 10 * 60 * 1000;

export const SHIPMENT_STATUS = Object.freeze({
  CREATING: 'CREATING',
  CREATED: 'CREATED',
  AWB_ASSIGNED: 'AWB_ASSIGNED',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED',
});

export const trackingUrlFor = (awb) => (awb ? `https://shiprocket.co/tracking/${encodeURIComponent(awb)}` : null);

function assertLogisticsActor(actor, order, { adminOnly = false } = {}) {
  if (!actor) throw new LifecycleError(403, 'Not authorized.', 'FORBIDDEN');
  if (adminOnly && actor.type !== ACTOR_TYPE.ADMIN) {
    throw new LifecycleError(403, 'Only an admin can do this.', 'FORBIDDEN');
  }
  if (![ACTOR_TYPE.ADMIN, ACTOR_TYPE.LOGISTICS].includes(actor.type)) {
    throw new LifecycleError(403, 'Not authorized.', 'FORBIDDEN');
  }
  if (
    actor.type === ACTOR_TYPE.LOGISTICS &&
    order.assigned_logistics_id &&
    String(order.assigned_logistics_id) !== String(actor.id)
  ) {
    throw new LifecycleError(403, 'This order is assigned to another logistics staff member.', 'ASSIGNED_TO_OTHER');
  }
}

async function liveShipment(queryable, orderId, { forUpdate = false } = {}) {
  const { rows } = await queryable.query(
    `SELECT * FROM shipments WHERE order_id = $1 AND status <> ALL($2::text[])
     ORDER BY id DESC LIMIT 1${forUpdate ? ' FOR UPDATE' : ''}`,
    [orderId, LIVE_SHIPMENT_EXCLUDED]
  );
  return rows[0] || null;
}

function upstreamError(err, fallback) {
  const rawErrors = err?.upstreamData?.errors;
  const fieldErrors =
    rawErrors && typeof rawErrors === 'object'
      ? Object.values(rawErrors).flat().filter(Boolean).join('; ')
      : '';
  const detail = [err?.upstreamData?.message, fieldErrors].filter(Boolean).join(' — ') || err?.message || fallback;
  const status = err?.status === 400 || err?.status === 422 ? 400 : 502;
  return new LifecycleError(status, `Shiprocket: ${detail}`, 'SHIPROCKET_ERROR');
}

async function withHistory(orderId, entry) {
  await db.query(
    `INSERT INTO order_status_history (order_id, event, from_status, to_status, actor_type, actor_id, actor_name, note, metadata)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      orderId,
      entry.event,
      entry.from || null,
      entry.to || null,
      entry.actor.type,
      entry.actor.id || null,
      entry.actor.name || null,
      entry.note || null,
      JSON.stringify(entry.metadata || {}),
    ]
  );
}

/** Step 1: create the Shiprocket order for a Packed order, then try to assign an AWB. */
export async function createShipment({ orderId, actor, courierId = null }) {
  await ensureLogisticsSchema();
  if (!shiprocketService.isConfigured()) {
    throw new LifecycleError(503, 'Shiprocket is not configured (SHIPROCKET_EMAIL / SHIPROCKET_PASSWORD).', 'NOT_CONFIGURED');
  }

  // Phase 1 (transaction): validate and reserve the shipment slot.
  const client = await db.pool.connect();
  let order;
  let shipmentId;
  let items;
  try {
    await client.query('BEGIN');
    order = await lockOrder(client, orderId);
    assertLogisticsActor(actor, order);
    if (order.status !== ORDER_STATUS.PACKED) {
      throw new LifecycleError(409, 'A shipment can only be created after the order is marked Packed.', 'NOT_PACKED');
    }
    if (!(Number(order.package_weight_kg) > 0)) {
      throw new LifecycleError(409, 'Package weight and dimensions are missing; re-pack the order.', 'PACKAGE_MISSING');
    }

    const existing = await liveShipment(client, order.id, { forUpdate: true });
    if (existing) {
      const isStale =
        existing.status === SHIPMENT_STATUS.CREATING &&
        Date.now() - new Date(existing.updated_at).getTime() > STALE_CREATING_MS;
      if (!isStale) {
        const msg =
          existing.status === SHIPMENT_STATUS.CREATING
            ? 'A shipment is already being created for this order.'
            : 'A Shiprocket shipment already exists for this order.';
        throw new LifecycleError(409, msg, 'SHIPMENT_EXISTS');
      }
      await client.query(
        `UPDATE shipments SET status = 'FAILED', error_message = 'Creation timed out (stale)', updated_at = NOW() WHERE id = $1`,
        [existing.id]
      );
    }

    if (actor.type === ACTOR_TYPE.LOGISTICS && !order.assigned_logistics_id) {
      await client.query(
        `INSERT INTO logistics_assignments (order_id, staff_id, assigned_by, assigned_by_name, note)
         VALUES ($1, $2, $2, $3, 'Self-assigned on first action')`,
        [order.id, actor.id, actor.name]
      );
      await client.query('UPDATE orders SET assigned_logistics_id = $1 WHERE id = $2', [actor.id, order.id]);
    }

    const { rows } = await client.query(
      `INSERT INTO shipments (order_id, status, created_by) VALUES ($1, 'CREATING', $2) RETURNING id`,
      [order.id, actor.id || null]
    );
    shipmentId = rows[0].id;
    const itemRes = await client.query(
      `SELECT product_id AS "productId", product_name AS name, product_sku AS sku, price, quantity
       FROM order_items WHERE order_id = $1 ORDER BY id`,
      [order.id]
    );
    items = itemRes.rows;
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err.code === '23505') throw new LifecycleError(409, 'A shipment already exists for this order.', 'SHIPMENT_EXISTS');
    throw err;
  } finally {
    client.release();
  }

  // Resolve configured Shiprocket pickup location from the default active warehouse if available.
  let pickupLocation = null;
  try {
    const whRes = await db.query(
      'SELECT shiprocket_pickup_location FROM public.warehouse_locations WHERE is_default = TRUE AND is_active = TRUE LIMIT 1'
    );
    pickupLocation = whRes.rows[0]?.shiprocket_pickup_location?.trim() || null;
  } catch {
    // Fallback to shiprocketService.pickupLocation env/default
  }

  // Phase 2: call Shiprocket outside the transaction.
  let created;
  try {
    created = await shiprocketService.createShiprocketOrder(
      {
        id: order.id,
        orderNumber: order.order_number,
        createdAt: order.created_at,
        customerName: order.customer_name,
        customerEmail: order.customer_email,
        customerPhone: order.customer_phone,
        shippingAddress: order.shipping_address,
        shippingCity: order.shipping_city,
        shippingState: order.shipping_state,
        shippingPostalCode: order.shipping_postal_code,
        shippingCountry: order.shipping_country,
        billingBusinessName: order.billing_business_name,
        billingAddress: order.billing_address,
        pickupLocation,
        paymentMethod: order.payment_method,
        shippingFee: order.shipping_fee,
        subtotal: order.subtotal,
      },
      items,
      {
        weightKg: order.package_weight_kg,
        lengthCm: order.package_length_cm,
        breadthCm: order.package_breadth_cm,
        heightCm: order.package_height_cm,
      }
    );
  } catch (err) {
    const e = upstreamError(err, 'Failed to create shipment.');
    await db.query(`UPDATE shipments SET status = 'FAILED', error_message = $1, updated_at = NOW() WHERE id = $2`, [
      e.message.slice(0, 1000),
      shipmentId,
    ]);
    await withHistory(order.id, {
      event: 'SHIPMENT_FAILED',
      from: order.status,
      to: order.status,
      actor,
      note: e.message,
    });
    throw e;
  }

  const res = created.response || {};
  const srOrderId = res.order_id != null ? String(res.order_id) : null;
  const srShipmentId = res.shipment_id != null ? String(res.shipment_id) : null;
  if (!srOrderId || !srShipmentId) {
    const msg = `Shiprocket: unexpected response (${res.message || 'no order/shipment id'})`;
    await db.query(
      `UPDATE shipments SET status = 'FAILED', error_message = $1, response_payload = $2, updated_at = NOW() WHERE id = $3`,
      [msg, JSON.stringify(res), shipmentId]
    );
    await withHistory(order.id, { event: 'SHIPMENT_FAILED', from: order.status, to: order.status, actor, note: msg });
    throw new LifecycleError(502, msg, 'SHIPROCKET_ERROR');
  }

  await db.query(
    `UPDATE shipments
     SET shiprocket_order_id = $1, shipment_id = $2, status = 'CREATED', request_payload = $3,
         response_payload = $4, error_message = NULL, updated_at = NOW()
     WHERE id = $5`,
    [srOrderId, srShipmentId, JSON.stringify(created.payload), JSON.stringify(res), shipmentId]
  );
  await db.query(
    `UPDATE orders SET shiprocket_order_id = $1, shiprocket_shipment_id = $2, tracking_status = 'SHIPMENT_CREATED', updated_at = NOW()
     WHERE id = $3`,
    [srOrderId, srShipmentId, order.id]
  );
  await withHistory(order.id, {
    event: 'SHIPMENT_CREATED',
    from: order.status,
    to: order.status,
    actor,
    metadata: { shiprocketOrderId: srOrderId, shipmentId: srShipmentId },
  });

  // Shiprocket sometimes assigns the AWB on creation already.
  if (res.awb_code) {
    await saveAwb(order.id, shipmentId, {
      awbCode: String(res.awb_code),
      courierName: res.courier_name || null,
      courierId: res.courier_company_id || null,
      actor,
    });
    await requestPickupSafe(order.id, actor);
    return { shipmentCreated: true, awbAssigned: true, awbCode: String(res.awb_code) };
  }

  try {
    const awb = await assignAwb({ orderId: order.id, actor, courierId });
    return { shipmentCreated: true, awbAssigned: true, awbCode: awb.awbCode };
  } catch (err) {
    return {
      shipmentCreated: true,
      awbAssigned: false,
      message: `Shipment created, but the AWB is not assigned yet: ${err.message}`,
    };
  }
}

async function saveAwb(orderId, shipmentId, { awbCode, courierName, courierId, actor }, queryable = db) {
  const url = trackingUrlFor(awbCode);
  await queryable.query(
    `UPDATE shipments
     SET awb_code = $1, courier_name = $2, courier_id = $3, tracking_url = $4, status = 'AWB_ASSIGNED',
         awb_assigned_at = NOW(), error_message = NULL, updated_at = NOW()
     WHERE id = $5`,
    [awbCode, courierName, courierId ? String(courierId) : null, url, shipmentId]
  );
  await queryable.query(
    `UPDATE orders
     SET shiprocket_awb_code = $1, shiprocket_courier_name = $2, shiprocket_courier_id = $3, tracking_url = $4,
         tracking_status = 'AWB_ASSIGNED', updated_at = NOW()
     WHERE id = $5`,
    [awbCode, courierName, courierId ? String(courierId) : null, url, orderId]
  );
  await queryable.query(
    `INSERT INTO order_status_history (order_id, event, from_status, to_status, actor_type, actor_id, actor_name, metadata)
     SELECT o.id, 'AWB_ASSIGNED', COALESCE(osm.status_name, o.status::text), COALESCE(osm.status_name, o.status::text), $2, $3, $4, $5
     FROM orders o
     LEFT JOIN public.order_status_masters osm ON osm.id = o.status
     WHERE o.id = $1`,
    [orderId, actor.type, actor.id || null, actor.name || null, JSON.stringify({ awb: awbCode, courier: courierName })]
  );
}

/** Step 2 (or retry): assign courier + AWB for an existing Shiprocket shipment. */
export async function assignAwb({ orderId, actor, courierId = null }) {
  await ensureLogisticsSchema();
  const client = await db.pool.connect();
  let inTx = false;
  try {
    await client.query('BEGIN');
    inTx = true;
    const order = await lockOrder(client, orderId);
    assertLogisticsActor(actor, order);
    if (order.status !== ORDER_STATUS.PACKED) {
      throw new LifecycleError(409, 'AWB can only be assigned while the order is Packed.', 'NOT_PACKED');
    }
    const shipment = await liveShipment(client, order.id, { forUpdate: true });
    if (!shipment?.shipment_id) {
      throw new LifecycleError(409, 'Create the Shiprocket shipment first.', 'NO_SHIPMENT');
    }
    if (shipment.awb_code) {
      throw new LifecycleError(409, `AWB ${shipment.awb_code} is already assigned.`, 'AWB_EXISTS');
    }

    // Row lock is held during the call so two clicks cannot both assign an AWB.
    let awbRes;
    try {
      awbRes = await shiprocketService.assignAWB(shipment.shipment_id, courierId || undefined);
    } catch (err) {
      throw upstreamError(err, 'Failed to assign AWB.');
    }
    const data = awbRes?.response?.data || {};
    if (!data.awb_code) {
      // Never invent an AWB: surface Shiprocket's reason instead.
      const reason = awbRes?.message || data.awb_assign_error || awbRes?.response?.message || 'No AWB returned.';
      await client.query('UPDATE shipments SET error_message = $1, updated_at = NOW() WHERE id = $2', [
        `AWB assignment failed: ${reason}`.slice(0, 1000),
        shipment.id,
      ]);
      await client.query('COMMIT');
      inTx = false;
      throw new LifecycleError(502, `Shiprocket did not assign an AWB: ${reason}`, 'AWB_NOT_ASSIGNED');
    }

    await saveAwb(
      order.id,
      shipment.id,
      {
        awbCode: String(data.awb_code),
        courierName: data.courier_name || null,
        courierId: data.courier_company_id || courierId || null,
        actor,
      },
      client
    );
    await client.query('COMMIT');
    inTx = false;
    await requestPickupSafe(order.id, actor);
    return { awbCode: String(data.awb_code), courierName: data.courier_name || null };
  } catch (err) {
    if (inTx) await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Asks Shiprocket to schedule courier pickup. */
export async function requestPickup({ orderId, actor }) {
  await ensureLogisticsSchema();
  const { rows } = await db.query(
    `SELECT o.*, COALESCE(osm.status_name, o.status::text) AS status_name, o.status AS status_id
     FROM orders o
     LEFT JOIN public.order_status_masters osm ON osm.id = o.status
     WHERE o.id = $1`,
    [orderId]
  );
  const order = normalizeOrderStatusFields(rows[0]);
  if (!order) throw new LifecycleError(404, 'Order not found.', 'ORDER_NOT_FOUND');
  assertLogisticsActor(actor, order);
  const shipment = await liveShipment(db, order.id);
  if (!shipment?.awb_code) throw new LifecycleError(409, 'Assign an AWB before requesting pickup.', 'AWB_REQUIRED');
  try {
    const res = await shiprocketService.requestPickup(shipment.shipment_id);
    await db.query('UPDATE shipments SET pickup_requested_at = NOW(), updated_at = NOW() WHERE id = $1', [shipment.id]);
    await withHistory(order.id, {
      event: 'PICKUP_REQUESTED',
      from: order.status,
      to: order.status,
      actor,
      metadata: { pickupScheduledDate: res?.response?.pickup_scheduled_date || null },
    });
    return res;
  } catch (err) {
    throw upstreamError(err, 'Failed to request pickup.');
  }
}

async function requestPickupSafe(orderId, actor) {
  try {
    await requestPickup({ orderId, actor });
  } catch (err) {
    console.warn(`[Shipment] Pickup request for order ${orderId} not completed: ${err.message}`);
    await withHistory(orderId, {
      event: 'PICKUP_REQUEST_FAILED',
      actor,
      note: err.message,
    }).catch(() => {});
  }
}

/** Admin only: cancel the Shiprocket shipment of a Packed (not yet in transit) order. */
export async function cancelShipment({ orderId, actor, note }) {
  await ensureLogisticsSchema();
  if (actor?.type !== ACTOR_TYPE.ADMIN) throw new LifecycleError(403, 'Only an admin can do this.', 'FORBIDDEN');
  const reason = String(note || '').trim();
  if (reason.length < 3) throw new LifecycleError(400, 'A cancellation reason is required.', 'NOTE_REQUIRED');

  const client = await db.pool.connect();
  let inTx = false;
  try {
    await client.query('BEGIN');
    inTx = true;
    const order = await lockOrder(client, orderId);
    assertLogisticsActor(actor, order, { adminOnly: true });
    if (order.status !== ORDER_STATUS.PACKED) {
      throw new LifecycleError(409, 'Only shipments of Packed orders (not yet in transit) can be cancelled.', 'INVALID_TRANSITION');
    }
    const shipment = await liveShipment(client, order.id, { forUpdate: true });
    if (!shipment) throw new LifecycleError(409, 'There is no active shipment to cancel.', 'NO_SHIPMENT');

    try {
      if (shipment.awb_code) await shiprocketService.cancelShipment([shipment.awb_code]);
      else if (shipment.shiprocket_order_id) await shiprocketService.cancelOrders([shipment.shiprocket_order_id]);
    } catch (err) {
      throw upstreamError(err, 'Failed to cancel the shipment.');
    }

    await client.query(`UPDATE shipments SET status = 'CANCELLED', updated_at = NOW() WHERE id = $1`, [shipment.id]);
    await client.query(
      `UPDATE orders
       SET shiprocket_order_id = NULL, shiprocket_shipment_id = NULL, shiprocket_awb_code = NULL,
           shiprocket_courier_name = NULL, shiprocket_courier_id = NULL, tracking_url = NULL,
           shipping_label_url = NULL, handed_over_at = NULL, tracking_status = 'SHIPMENT_CANCELLED', updated_at = NOW()
       WHERE id = $1`,
      [order.id]
    );
    await recordHistory(client, {
      orderId: order.id,
      event: 'SHIPMENT_CANCELLED',
      from: order.status,
      to: order.status,
      actor,
      note: reason,
      metadata: { awb: shipment.awb_code, shiprocketOrderId: shipment.shiprocket_order_id },
    });
    await client.query('COMMIT');
    inTx = false;
    return { cancelled: true };
  } catch (err) {
    if (inTx) await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Generates (or returns) the courier label PDF URL for the live shipment. */
export async function generateLabel({ orderId, actor }) {
  await ensureLogisticsSchema();
  const { rows } = await db.query(
    `SELECT o.*, COALESCE(osm.status_name, o.status::text) AS status_name, o.status AS status_id
     FROM orders o
     LEFT JOIN public.order_status_masters osm ON osm.id = o.status
     WHERE o.id = $1`,
    [orderId]
  );
  const order = normalizeOrderStatusFields(rows[0]);
  if (!order) throw new LifecycleError(404, 'Order not found.', 'ORDER_NOT_FOUND');
  assertLogisticsActor(actor, order);
  const shipment = await liveShipment(db, order.id);
  if (!shipment?.awb_code) throw new LifecycleError(409, 'Assign an AWB before generating a label.', 'AWB_REQUIRED');
  if (shipment.label_url) return { labelUrl: shipment.label_url };
  let res;
  try {
    res = await shiprocketService.generateLabel(shipment.shipment_id);
  } catch (err) {
    throw upstreamError(err, 'Failed to generate label.');
  }
  if (!res?.label_url) throw new LifecycleError(502, 'Shiprocket did not return a label URL.', 'SHIPROCKET_ERROR');
  await db.query('UPDATE shipments SET label_url = $1, updated_at = NOW() WHERE id = $2', [res.label_url, shipment.id]);
  await db.query('UPDATE orders SET shipping_label_url = $1, updated_at = NOW() WHERE id = $2', [res.label_url, order.id]);
  return { labelUrl: res.label_url };
}

export default {
  SHIPMENT_STATUS,
  trackingUrlFor,
  createShipment,
  assignAwb,
  requestPickup,
  cancelShipment,
  generateLabel,
};
