import db from '../../config/db.js';
import shiprocketService from '../../services/shiprocketService.js';
import shipmentService from '../../services/shipmentService.js';
import { syncOrderTracking } from '../../services/trackingService.js';
import { LifecycleError, actorFromUser } from '../../services/orderLifecycleService.js';

// Get Current Shipping Configuration
export const getShippingConfig = async (req, res) => {
  return res.json({
    success: true,
    configured: shiprocketService.isConfigured(),
    env: shiprocketService.env,
    baseUrl: shiprocketService.baseUrl,
    pickupLocation: shiprocketService.pickupLocation,
    email: shiprocketService.email ? shiprocketService.email.replace(/(.{3}).*(@.*)/, '$1***$2') : null,
  });
};

// Check Courier Serviceability for Delivery Pincode
export const checkServiceability = async (req, res) => {
  try {
    const { pickupPincode, deliveryPincode, weight, cod } = req.body;

    if (!deliveryPincode) {
      return res.status(400).json({ success: false, message: 'Delivery pincode is required.' });
    }

    let effectivePickupPin = pickupPincode;
    if (!effectivePickupPin) {
      const { rows } = await db.query(
        'SELECT postal_code FROM public.warehouse_locations WHERE is_default = TRUE AND is_active = TRUE LIMIT 1'
      );
      effectivePickupPin = rows[0]?.postal_code;
    }

    if (!effectivePickupPin) {
      return res.status(400).json({
        success: false,
        message: 'No active default warehouse location configured.',
      });
    }

    const data = await shiprocketService.checkServiceability({
      pickupPincode: effectivePickupPin,
      deliveryPincode,
      weight: parseFloat(weight || 0.5),
      cod: cod ? 1 : 0,
    });

    const couriers = data?.data?.available_courier_companies || [];

    return res.json({
      success: true,
      deliveryPincode,
      couriers,
      count: couriers.length,
    });
  } catch (err) {
    console.error('Check Serviceability Error:', err.message);
    const status = err.status === 400 ? 400 : 502;
    return res.status(status).json({ success: false, message: err.message || 'Failed to check serviceability.' });
  }
};

// GET /api/shipping/tat?deliveryPincode=144012&weight=1&cod=0
// Estimated Delivery Turnaround Time (TAT) and Serviceability Endpoint
export const getShippingTat = async (req, res) => {
  try {
    const rawPin = req.query.deliveryPincode || req.query.pincode || req.query.postalCode;
    const { weight, cod } = req.query;

    // 1. Validate deliveryPincode: must be exactly 6 digits
    if (!rawPin || !/^\d{6}$/.test(String(rawPin).trim())) {
      return res.status(400).json({
        success: false,
        message: 'Invalid delivery PIN code. Please enter a valid 6-digit PIN code.',
      });
    }

    const cleanDeliveryPin = String(rawPin).trim();

    // 2. Validate weight: positive finite number (default: 1)
    let parsedWeight = 1;
    if (weight !== undefined && weight !== null && String(weight).trim() !== '') {
      const w = parseFloat(weight);
      if (isNaN(w) || !isFinite(w) || w <= 0) {
        return res.status(400).json({
          success: false,
          message: 'Invalid weight. Parcel weight must be a positive number.',
        });
      }
      parsedWeight = w;
    }

    // 3. Validate cod: 0 or 1 (default: 0)
    let parsedCod = 0;
    if (cod !== undefined && cod !== null && String(cod).trim() !== '') {
      const cStr = String(cod).trim();
      if (cStr === '1' || cStr === 'true') {
        parsedCod = 1;
      } else if (cStr === '0' || cStr === 'false') {
        parsedCod = 0;
      } else {
        return res.status(400).json({
          success: false,
          message: 'Invalid COD parameter. Must be 0 (prepaid) or 1 (cash on delivery).',
        });
      }
    }

    // 4. Query active default warehouse from PostgreSQL
    const { rows: warehouseRows } = await db.query(
      `SELECT
        id,
        name,
        postal_code,
        shiprocket_pickup_location
      FROM public.warehouse_locations
      WHERE is_default = TRUE
        AND is_active = TRUE
      LIMIT 1`
    );

    if (!warehouseRows || warehouseRows.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'No active default warehouse location configured.',
      });
    }

    const warehouse = warehouseRows[0];
    const pickupPincode = String(warehouse.postal_code || '').trim();

    if (!/^\d{6}$/.test(pickupPincode)) {
      return res.status(400).json({
        success: false,
        message: 'Active default warehouse has an invalid 6-digit postal code.',
      });
    }

    // 5. Call Shiprocket serviceability
    let response;
    try {
      response = await shiprocketService.checkServiceability({
        pickupPincode,
        deliveryPincode: cleanDeliveryPin,
        weight: parsedWeight,
        cod: parsedCod,
      });
    } catch (apiErr) {
      console.warn('[Shiprocket TAT Serviceability Notice]:', apiErr.message);
      const isClientError = apiErr.status === 400;
      const statusCode = isClientError ? 400 : 502;
      return res.status(statusCode).json({
        success: false,
        message: isClientError
          ? apiErr.message
          : 'Delivery estimation is temporarily unavailable. Please try again later.',
        errorDetail: apiErr.message,
      });
    }

    const couriers = response?.data?.available_courier_companies || response?.available_courier_companies || [];
    const estimates = shiprocketService.normalizeCourierEstimates(couriers);

    const warehouseData = {
      id: Number(warehouse.id) || warehouse.id,
      name: warehouse.name || 'Primary Warehouse',
      pickupPincode,
    };

    if (estimates.length === 0) {
      return res.json({
        success: true,
        data: {
          warehouse: warehouseData,
          deliveryPincode: cleanDeliveryPin,
          estimates: [],
        },
        message: 'Delivery is not available for this PIN code.',
      });
    }

    return res.json({
      success: true,
      data: {
        warehouse: warehouseData,
        deliveryPincode: cleanDeliveryPin,
        estimates,
      },
    });
  } catch (err) {
    console.error('Shiprocket TAT Controller Error:', err.message);
    return res.status(500).json({
      success: false,
      message: 'Failed to retrieve delivery turnaround time estimates.',
    });
  }
};

// Create Shiprocket Shipment for an Order
// ---------------------------------------------------------------------------
// Shipment actions now go through the logistics lifecycle (shipmentService):
// they require the order to be Packed, prevent duplicate shipments, never
// invent AWB/tracking data, and never mark an order shipped/in transit.
// These legacy endpoints are kept for backwards compatibility.
// ---------------------------------------------------------------------------

function lifecycleError(res, err, fallback) {
  if (err instanceof LifecycleError) {
    return res.status(err.statusCode).json({ success: false, code: err.code, message: err.message });
  }
  console.error(fallback, err);
  return res.status(500).json({ success: false, message: fallback });
}

async function resolveOrderId(idOrNumber) {
  const { rows } = await db.query('SELECT id FROM orders WHERE id::text = $1::text OR order_number = $1::text LIMIT 1', [
    String(idOrNumber),
  ]);
  return rows[0]?.id || null;
}

// Create Shiprocket Shipment for a Packed order
export const createShipment = async (req, res) => {
  try {
    const orderId = await resolveOrderId(req.params.orderId);
    if (!orderId) return res.status(404).json({ success: false, message: 'Order not found.' });
    const result = await shipmentService.createShipment({
      orderId,
      actor: actorFromUser(req.user),
      courierId: req.body?.courierId || null,
    });
    return res.status(result.awbAssigned ? 200 : 202).json({ success: true, ...result });
  } catch (err) {
    return lifecycleError(res, err, 'Failed to create shipment on Shiprocket.');
  }
};

// Assign AWB for an existing shipment
export const generateAWB = async (req, res) => {
  try {
    const orderId = await resolveOrderId(req.params.orderId);
    if (!orderId) return res.status(404).json({ success: false, message: 'Order not found.' });
    const result = await shipmentService.assignAwb({
      orderId,
      actor: actorFromUser(req.user),
      courierId: req.body?.courierId || null,
    });
    return res.json({ success: true, message: `AWB ${result.awbCode} assigned.`, ...result });
  } catch (err) {
    return lifecycleError(res, err, 'Failed to generate AWB.');
  }
};

// Generate Shipping Label
export const generateLabel = async (req, res) => {
  try {
    const orderId = await resolveOrderId(req.params.orderId);
    if (!orderId) return res.status(404).json({ success: false, message: 'Order not found.' });
    const result = await shipmentService.generateLabel({ orderId, actor: actorFromUser(req.user) });
    return res.json({ success: true, message: 'Shipping label generated successfully.', ...result });
  } catch (err) {
    return lifecycleError(res, err, 'Failed to generate label.');
  }
};

// Tracking for admins and for the order's owner. Only real, stored Shiprocket
// data is returned (no placeholder scans).
export const trackShipment = async (req, res) => {
  try {
    const { rows } = await db.query(
      `SELECT o.id, o.user_id, o.customer_email, o.order_number,
              COALESCE(osm.status_name, o.status::text) AS status, o.status AS status_id,
              o.shiprocket_awb_code, o.shiprocket_courier_name,
              o.tracking_url, o.tracking_status, o.tracking_synced_at, o.created_at, o.packed_at, o.in_transit_at, o.delivered_at
       FROM orders o
       LEFT JOIN public.order_status_masters osm ON osm.id = o.status
       WHERE o.id::text = $1::text OR o.order_number = $1::text
       LIMIT 1`,
      [String(req.params.orderId)]
    );
    const order = rows[0];
    if (!order) return res.status(404).json({ success: false, message: 'Order not found.' });

    const isAdmin = Number(req.user?.user_type) === 1 || Number(req.user?.user_type) === 6;
    if (!isAdmin) {
      const email = String(req.user?.email || '').trim().toLowerCase();
      const isOwner =
        (order.user_id && req.user?.id && String(order.user_id) === String(req.user.id)) ||
        (email && String(order.customer_email || '').trim().toLowerCase() === email);
      if (!isOwner) {
        return res.status(403).json({ success: false, message: 'You are not authorized to view tracking for this order.' });
      }
    }

    // Refresh from Shiprocket if we have not synced in the last 15 minutes
    const stale = !order.tracking_synced_at || Date.now() - new Date(order.tracking_synced_at).getTime() > 15 * 60 * 1000;
    if (order.shiprocket_awb_code && stale && ['Packed', 'In Transit'].includes(order.status)) {
      await syncOrderTracking(order.id).catch(() => null);
    }

    const [fresh, events, history, shipment] = await Promise.all([
      db.query(
        `SELECT COALESCE(osm.status_name, o.status::text) AS status, o.status AS status_id,
                o.tracking_status, o.in_transit_at, o.delivered_at
         FROM orders o
         LEFT JOIN public.order_status_masters osm ON osm.id = o.status
         WHERE o.id = $1`,
        [order.id]
      ),
      db.query(
        `SELECT status_label AS status, activity, location, event_time AS date
         FROM tracking_events WHERE order_id = $1 ORDER BY event_time DESC NULLS LAST, id DESC`,
        [order.id]
      ),
      db.query(
        `SELECT event, to_status AS "toStatus", created_at AS "createdAt"
         FROM order_status_history
         WHERE order_id = $1 AND event IN ('ORDER_PLACED','APPROVED_FOR_PACKING','PACKED','IN_TRANSIT','DELIVERED','CANCELLED')
         ORDER BY created_at`,
        [order.id]
      ),
      db.query(
        `SELECT current_location AS "currentLocation", etd FROM shipments
         WHERE order_id = $1 AND status NOT IN ('CANCELLED','FAILED','SUPERSEDED') ORDER BY id DESC LIMIT 1`,
        [order.id]
      ),
    ]);
    const cur = fresh.rows[0];

    return res.json({
      success: true,
      hasShipment: Boolean(order.shiprocket_awb_code),
      order: {
        id: order.id,
        orderNumber: order.order_number,
        status: cur.status,
        statusId: cur.status_id,
        awbCode: order.shiprocket_awb_code,
        courierName: order.shiprocket_courier_name,
        trackingUrl: order.tracking_url,
        placedAt: order.created_at,
        packedAt: order.packed_at,
        inTransitAt: cur.in_transit_at,
        deliveredAt: cur.delivered_at,
      },
      tracking: order.shiprocket_awb_code
        ? {
            current_status: cur.tracking_status,
            courier_name: order.shiprocket_courier_name,
            current_location: shipment.rows[0]?.currentLocation || null,
            etd: shipment.rows[0]?.etd || null,
            scans: events.rows,
          }
        : null,
      timeline: history.rows,
    });
  } catch (err) {
    console.error('Track Shipment Error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load tracking.' });
  }
};

// Cancel Shipment (admin only; order must still be Packed)
export const cancelShipment = async (req, res) => {
  try {
    const orderId = await resolveOrderId(req.params.orderId);
    if (!orderId) return res.status(404).json({ success: false, message: 'Order not found.' });
    await shipmentService.cancelShipment({
      orderId,
      actor: actorFromUser(req.user),
      note: req.body?.note || req.body?.reason,
    });
    return res.json({ success: true, message: 'Shipment cancelled.' });
  } catch (err) {
    return lifecycleError(res, err, 'Failed to cancel shipment.');
  }
};

// Render Printable Shipping Label HTML (sandbox or fallback)
export const renderShippingLabel = async (req, res) => {
  try {
    const { orderId } = req.params;
    const { rows } = await db.query(
      `SELECT o.*, 
        COALESCE(
          json_agg(
            json_build_object('name', oi.product_name, 'quantity', oi.quantity, 'sku', oi.product_sku)
          ) FILTER (WHERE oi.id IS NOT NULL),
          '[]'
        ) AS items
       FROM orders o
       LEFT JOIN order_items oi ON o.id = oi.order_id
       WHERE o.id::text = $1::text OR o.order_number::text = $1::text
       GROUP BY o.id`,
      [orderId]
    );

    if (rows.length === 0) {
      return res.status(404).send('Order not found.');
    }

    const o = rows[0];
    const awb = o.shiprocket_awb_code || 'SR-SANDBOX-DEMO';
    const courier = o.shiprocket_courier_name || 'Delhivery Surface (Standard)';

    const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Shipping Label #${o.order_number}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; margin: 20px; background: #f8fafc; }
    .label-box { max-width: 650px; margin: 0 auto; background: #fff; border: 2px dashed #000; padding: 24px; border-radius: 8px; }
    .header { display: flex; justify-content: space-between; border-bottom: 2px solid #000; padding-bottom: 12px; margin-bottom: 16px; }
    .barcode { font-family: monospace; font-size: 24px; letter-spacing: 4px; text-align: center; margin: 16px 0; font-weight: bold; }
    .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; margin-bottom: 16px; }
    .section-title { font-size: 11px; text-transform: uppercase; font-weight: bold; color: #64748b; margin-bottom: 4px; }
    .address { font-size: 13px; line-height: 1.4; }
    .items-table { width: 100%; border-collapse: collapse; margin-top: 12px; font-size: 12px; }
    .items-table th, .items-table td { border: 1px solid #cbd5e1; padding: 6px 10px; text-align: left; }
    .items-table th { background: #f1f5f9; }
    .print-btn { display: block; margin: 20px auto; padding: 10px 24px; background: #4f46e5; color: #fff; border: none; border-radius: 6px; font-weight: bold; cursor: pointer; }
    @media print { .print-btn { display: none; } body { margin: 0; background: #fff; } .label-box { border: 2px solid #000; } }
  </style>
</head>
<body>
  <div class="label-box">
    <div class="header">
      <div>
        <h2 style="margin:0; font-size:20px; text-transform:uppercase;">Makerspace Masters</h2>
        <div style="font-size:11px; color:#475569;">E-Commerce Robotics & Electronics Logistics</div>
      </div>
      <div style="text-align:right;">
        <span style="display:inline-block; padding:4px 8px; background:#000; color:#fff; font-size:12px; font-weight:bold; border-radius:4px;">
          ${o.payment_method === 'COD' ? 'C.O.D.' : 'PREPAID'}
        </span>
      </div>
    </div>

    <div style="background:#f8fafc; border:1px solid #e2e8f0; padding:12px; border-radius:6px; text-align:center;">
      <div class="section-title">Courier & Air Waybill (AWB)</div>
      <div style="font-size:16px; font-weight:bold; color:#0f172a;">${courier}</div>
      <div class="barcode">||| | ||||| || |||| ||||| | |||</div>
      <div style="font-family:monospace; font-size:14px; font-weight:bold;">AWB: ${awb}</div>
    </div>

    <div class="grid" style="margin-top:16px;">
      <div class="address">
        <div class="section-title">Deliver To:</div>
        <strong>${o.customer_name || 'Customer'}</strong><br>
        ${o.shipping_address || ''}<br>
        ${o.shipping_city || ''}, ${o.shipping_state || ''} - <strong>${o.shipping_postal_code || ''}</strong><br>
        Phone: ${o.customer_phone || 'N/A'}<br>
        Email: ${o.customer_email || 'N/A'}
      </div>
      <div class="address">
        <div class="section-title">Shipped From:</div>
        <strong>Makerspace Masters Fulfillment Hub</strong><br>
        Plot 42, Tech Park Central<br>
        Bengaluru, Karnataka - 560001<br>
        Contact: +91 80 4567 8900<br>
        Order Ref: #${o.order_number}
      </div>
    </div>

    <table class="items-table">
      <thead>
        <tr>
          <th>Item / SKU</th>
          <th style="width:60px; text-align:center;">Qty</th>
        </tr>
      </thead>
      <tbody>
        ${(o.items || []).map((it) => `
          <tr>
            <td>${it.name || 'Component'} <span style="color:#64748b; font-size:11px;">(${it.sku || 'SKU'})</span></td>
            <td style="text-align:center;">${it.quantity || 1}</td>
          </tr>
        `).join('')}
      </tbody>
    </table>

    <div style="margin-top:16px; font-size:10px; color:#64748b; text-align:center;">
      Integrated via Shiprocket Logistics Platform (Sandbox Environment: Validated)
    </div>
  </div>

  <button class="print-btn" onclick="window.print()">Print Shipping Label</button>
</body>
</html>
    `;

    res.setHeader('Content-Type', 'text/html');
    return res.send(html);
  } catch (err) {
    console.error('Render Label Error:', err);
    return res.status(500).send('Failed to render shipping label.');
  }
};
