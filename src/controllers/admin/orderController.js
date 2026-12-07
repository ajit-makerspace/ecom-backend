import db from '../../config/db.js';
import { CUSTOMER_DISPLAY_NAME_SQL } from '../../utils/customerName.js';
import { getFiscalYearCode } from '../../utils/orderNumberGenerator.js';
import { performOrderAction, actorFromUser, LifecycleError } from '../../services/orderLifecycleService.js';

// Raw SQL Get Admin Orders (with items, customer details, and shipping)
export const getOrders = async (req, res) => {
  try {
    const { rows } = await db.query(`
      SELECT 
        o.id,
        o.order_number AS "orderNumber",
        ${CUSTOMER_DISPLAY_NAME_SQL} AS "customerName",
        o.customer_name AS "shipToName",
        o.customer_email AS "customerEmail",
        o.customer_phone AS "customerPhone",
        o.shipping_address AS "shippingAddress",
        o.shipping_city AS "shippingCity",
        o.shipping_state AS "shippingState",
        o.shipping_postal_code AS "shippingPostalCode",
        o.subtotal,
        o.shipping_fee AS "shippingFee",
        o.tax,
        o.total_amount AS "totalAmount",
        COALESCE(osm.status_name, o.status::text) AS status,
        o.status AS "statusId",
        o.payment_status AS "paymentStatus",
        o.payment_method AS "paymentMethod",
        o.razorpay_order_id AS "razorpayOrderId",
        o.razorpay_payment_id AS "razorpayPaymentId",
        o.invoice_number AS "invoiceNumber",
        o.invoice_date AS "invoiceDate",
        o.delivery_date AS "deliveryDate",
        o.shiprocket_order_id AS "shiprocketOrderId",
        o.shiprocket_shipment_id AS "shiprocketShipmentId",
        o.shiprocket_awb_code AS "shiprocketAwbCode",
        o.shiprocket_courier_name AS "shiprocketCourierName",
        o.shipping_label_url AS "shippingLabelUrl",
        o.tracking_status AS "trackingStatus",
        o.tracking_url AS "trackingUrl",
        o.packing_stage AS "packingStage",
        o.assigned_logistics_id AS "assignedStaffId",
        p.id AS "paymentId",
        p.provider_payment_id AS "paymentProviderPaymentId",
        p.status AS "paymentRecordStatus",
        o.created_at AS "createdAt",
        o.updated_at AS "updatedAt",
        COALESCE(
          json_agg(
            json_build_object(
              'id', oi.id,
              'productId', oi.product_id,
              'name', oi.product_name,
              'sku', oi.product_sku,
              'image', oi.product_image,
              'price', oi.price,
              'quantity', oi.quantity,
              'totalPrice', oi.total_price
            )
          ) FILTER (WHERE oi.id IS NOT NULL),
          '[]'
        ) AS items
      FROM orders o
      LEFT JOIN public.order_status_masters osm ON osm.id = o.status
      LEFT JOIN users u ON u.id = o.user_id
      LEFT JOIN order_items oi ON o.id = oi.order_id
      LEFT JOIN LATERAL (
        SELECT id, provider_payment_id, status FROM payments WHERE order_id = o.id ORDER BY created_at DESC LIMIT 1
      ) p ON true
      GROUP BY o.id, osm.status_name, u.id, p.id, p.provider_payment_id, p.status
      ORDER BY o.id DESC
    `);

    const orders = rows.map((o) => {
      const totalAmount = parseFloat(o.totalAmount || 0);
      return {
        ...o,
        id: String(o.id), // String ID for safe frontend search
        orderNumber: o.orderNumber || (o.id ? `MSM${getFiscalYearCode(o.createdAt)}${1000 + parseInt(o.id, 10)}` : ''),
        totalAmount,
        total: totalAmount,
        subtotal: parseFloat(o.subtotal || totalAmount),
        shippingFee: parseFloat(o.shippingFee || 0),
        tax: parseFloat(o.tax || 0),
        deliveryDate: o.deliveryDate,
        date: new Date(o.createdAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
        customerAvatar: null,
        items: Array.isArray(o.items) ? o.items.map((it) => ({
          ...it,
          price: parseFloat(it.price || 0),
          quantity: parseInt(it.quantity || 1, 10),
          image: it.image || '/placeholder.jpg',
        })) : [],
      };
    });

    return res.json({
      success: true,
      count: orders.length,
      orders,
    });
  } catch (err) {
    console.error('Get Admin Orders Error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch orders.' });
  }
};

// Admin status changes go through the lifecycle service. Only the admin-side
// transitions are reachable here; packing steps use the logistics endpoints, and
// In Transit / Delivered come only from Shiprocket.
const STATUS_TO_ACTION = {
  cancelled: 'cancel',
  'on hold': 'hold',
  processing: 'release',
};

export const updateOrderStatus = async (req, res) => {
  const target = String(req.body?.status || '').trim().toLowerCase();
  const action = STATUS_TO_ACTION[target];
  if (!action) {
    return res.status(409).json({
      success: false,
      code: 'USE_LOGISTICS_WORKFLOW',
      message:
        target === 'in transit' || target === 'delivered' || target === 'shipped'
          ? 'In Transit and Delivered are set automatically from Shiprocket tracking.'
          : 'Use the order tracking workflow (approve, pack, ship) to change this status.',
    });
  }
  try {
    const { order } = await performOrderAction({
      orderId: req.params.id,
      action,
      actor: actorFromUser(req.user),
      input: { note: req.body?.note || req.body?.reason },
    });
    return res.json({
      success: true,
      message: 'Order status updated successfully.',
      order: {
        id: String(order.id),
        orderNumber: order.order_number,
        status: order.status,
        statusId: order.status_id,
        paymentStatus: order.payment_status,
        deliveryDate: order.delivery_date,
        updatedAt: order.updated_at,
      },
    });
  } catch (err) {
    if (err instanceof LifecycleError) {
      return res.status(err.statusCode).json({ success: false, code: err.code, message: err.message });
    }
    console.error('Update Order Status Error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update order status.' });
  }
};
