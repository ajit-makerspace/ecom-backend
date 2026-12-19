-- Order tracking & logistics management (2026-12-04)
-- Idempotent: safe to run repeatedly. Applied automatically at server start by
-- src/services/logisticsSchema.js, or manually with:
--   psql "$DATABASE_URL" -f src/scripts/migrations_20261204_logistics.sql

-- 1. Orders: prerequisite + lifecycle, packing, assignment and package details
ALTER TABLE orders ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS customer_phone VARCHAR(50);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipping_address TEXT DEFAULT '';
ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipping_city VARCHAR(100);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipping_state VARCHAR(100);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipping_postal_code VARCHAR(50);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipping_country VARCHAR(100) DEFAULT 'India';
ALTER TABLE orders ADD COLUMN IF NOT EXISTS subtotal NUMERIC(10, 2) DEFAULT 0.00;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipping_fee NUMERIC(10, 2) DEFAULT 0.00;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS tax NUMERIC(10, 2) DEFAULT 0.00;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_method VARCHAR(50) DEFAULT 'Credit Card';
ALTER TABLE orders ADD COLUMN IF NOT EXISTS notes TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS razorpay_order_id VARCHAR(255);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS razorpay_payment_id VARCHAR(255);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS razorpay_signature TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS requires_gst_invoice BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS customer_gstin VARCHAR(15);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS billing_business_name VARCHAR(255);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS billing_address JSONB;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS place_of_supply_state_code VARCHAR(2);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS invoice_number VARCHAR(50);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS invoice_date TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(64);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE orders ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE orders ADD COLUMN IF NOT EXISTS shiprocket_order_id VARCHAR(100);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS shiprocket_shipment_id VARCHAR(100);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS shiprocket_awb_code VARCHAR(100);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS shiprocket_courier_name VARCHAR(150);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipping_label_url TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS tracking_status VARCHAR(100);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_date TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS packing_stage VARCHAR(30);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS assigned_logistics_id UUID REFERENCES admin_users(id) ON DELETE SET NULL;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS packing_started_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS packed_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS handed_over_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS in_transit_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS package_weight_kg NUMERIC(8,3);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS package_length_cm NUMERIC(8,2);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS package_breadth_cm NUMERIC(8,2);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS package_height_cm NUMERIC(8,2);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS shiprocket_courier_id VARCHAR(100);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS tracking_url TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS tracking_synced_at TIMESTAMPTZ;
DO $$ BEGIN
  ALTER TABLE orders ALTER COLUMN tracking_status TYPE VARCHAR(100);
EXCEPTION WHEN others THEN
  NULL;
END $$;

-- Legacy "Shipped" -> "In Transit" backfill (type-safe whether orders.status is varchar or integer)
DO $$
DECLARE
  v_status_type TEXT;
BEGIN
  SELECT data_type INTO v_status_type
  FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'orders' AND column_name = 'status';

  IF v_status_type = 'integer' THEN
    UPDATE orders o
    SET delivered_at = COALESCE(o.delivered_at, o.delivery_date, o.updated_at)
    FROM public.order_status_masters osm
    WHERE osm.id = o.status
      AND LOWER(osm.status_name) = 'delivered'
      AND o.delivered_at IS NULL;
  ELSE
    UPDATE orders SET status = 'In Transit', in_transit_at = COALESCE(in_transit_at, updated_at)
    WHERE status = 'Shipped';
    UPDATE orders SET delivered_at = COALESCE(delivered_at, delivery_date, updated_at)
    WHERE status = 'Delivered' AND delivered_at IS NULL;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
CREATE INDEX IF NOT EXISTS idx_orders_created_at ON orders(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_assigned_logistics ON orders(assigned_logistics_id);
CREATE INDEX IF NOT EXISTS idx_orders_awb ON orders(shiprocket_awb_code) WHERE shiprocket_awb_code IS NOT NULL;

-- 2. Order status history (audit trail of every lifecycle change) -----------
CREATE TABLE IF NOT EXISTS order_status_history (
  id BIGSERIAL PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  event VARCHAR(50) NOT NULL,             -- ORDER_PLACED, APPROVED, PACKING_STARTED, PACKED, SHIPMENT_CREATED, ...
  from_status VARCHAR(50),
  to_status VARCHAR(50),
  actor_type VARCHAR(20) NOT NULL,        -- admin | logistics | shiprocket | system | customer
  actor_id UUID,
  actor_name VARCHAR(255),
  note TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_order_status_history_order ON order_status_history(order_id, created_at);

-- 3. Logistics assignments ----------------------------------------------------
CREATE TABLE IF NOT EXISTS logistics_assignments (
  id BIGSERIAL PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  staff_id UUID NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  assigned_by UUID REFERENCES admin_users(id) ON DELETE SET NULL,
  assigned_by_name VARCHAR(255),
  note TEXT,
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  unassigned_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_logistics_assignments_order ON logistics_assignments(order_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_logistics_assignments_active
  ON logistics_assignments(order_id) WHERE unassigned_at IS NULL;

-- 4. Shipments (existing table, extended) --------------------------------------
CREATE TABLE IF NOT EXISTS shipments (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  shiprocket_order_id VARCHAR(100),
  shipment_id VARCHAR(100),
  awb_code VARCHAR(100),
  courier_id VARCHAR(100),
  courier_name VARCHAR(150),
  label_url TEXT,
  status VARCHAR(50) NOT NULL DEFAULT 'ORDER_CREATED',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_shipments_order_id ON shipments(order_id);
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS shiprocket_order_id VARCHAR(100);
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS shipment_id VARCHAR(100);
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS awb_code VARCHAR(100);
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS courier_id VARCHAR(100);
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS courier_name VARCHAR(150);
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS label_url TEXT;
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS status VARCHAR(50) NOT NULL DEFAULT 'ORDER_CREATED';
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS current_status VARCHAR(100);
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS current_status_code INTEGER;
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS current_location TEXT;
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS tracking_data JSONB;
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS tracking_url TEXT;
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS etd TIMESTAMPTZ;
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS pickup_requested_at TIMESTAMPTZ;
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS error_message TEXT;
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS created_by UUID;
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS request_payload JSONB;
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS response_payload JSONB;
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS awb_assigned_at TIMESTAMPTZ;

-- Older code could insert several shipments per order: keep only the newest active one.
UPDATE shipments s SET status = 'SUPERSEDED', updated_at = NOW()
WHERE s.status NOT IN ('CANCELLED', 'FAILED', 'SUPERSEDED')
  AND EXISTS (
    SELECT 1 FROM shipments n
    WHERE n.order_id = s.order_id
      AND n.status NOT IN ('CANCELLED', 'FAILED', 'SUPERSEDED')
      AND n.id > s.id
  );

-- At most one live shipment per order (prevents duplicate Shiprocket shipments)
CREATE UNIQUE INDEX IF NOT EXISTS uq_shipments_active_order
  ON shipments(order_id) WHERE status NOT IN ('CANCELLED', 'FAILED', 'SUPERSEDED');
CREATE INDEX IF NOT EXISTS idx_shipments_awb ON shipments(awb_code) WHERE awb_code IS NOT NULL;

-- 5, 6, 7. Handover, tracking events & delivery confirmations -----------------
-- Match shipments.id column type dynamically (older DBs may use UUID while newer ones use INTEGER).
DO $$
DECLARE
  v_shipment_id_type TEXT;
BEGIN
  SELECT format_type(a.atttypid, a.atttypmod)
  INTO v_shipment_id_type
  FROM pg_attribute a
  JOIN pg_class c ON c.oid = a.attrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE pg_table_is_visible(c.oid)
    AND c.relname = 'shipments'
    AND a.attname = 'id'
    AND NOT a.attisdropped
  ORDER BY (n.nspname = current_schema()) DESC
  LIMIT 1;

  IF v_shipment_id_type IS NULL THEN
    v_shipment_id_type := 'INTEGER';
  END IF;

  EXECUTE format(
    'CREATE TABLE IF NOT EXISTS shipment_handovers (
      id BIGSERIAL PRIMARY KEY,
      order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      shipment_id %s REFERENCES shipments(id) ON DELETE SET NULL,
      awb_code VARCHAR(100) NOT NULL,
      courier_name VARCHAR(150),
      status VARCHAR(30) NOT NULL DEFAULT ''HANDED_OVER'',
      handed_over_by UUID REFERENCES admin_users(id) ON DELETE SET NULL,
      handed_over_by_name VARCHAR(255),
      handed_over_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      notes TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )',
    v_shipment_id_type
  );

  EXECUTE format(
    'CREATE TABLE IF NOT EXISTS tracking_events (
      id BIGSERIAL PRIMARY KEY,
      order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      shipment_id %s REFERENCES shipments(id) ON DELETE SET NULL,
      awb_code VARCHAR(100),
      status_label VARCHAR(150),
      status_code INTEGER,
      activity TEXT,
      location TEXT,
      event_time TIMESTAMPTZ,
      source VARCHAR(20) NOT NULL,
      dedupe_key VARCHAR(64) NOT NULL UNIQUE,
      raw JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )',
    v_shipment_id_type
  );

  EXECUTE format(
    'CREATE TABLE IF NOT EXISTS delivery_confirmations (
      id BIGSERIAL PRIMARY KEY,
      order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
      shipment_id %s REFERENCES shipments(id) ON DELETE SET NULL,
      awb_code VARCHAR(100),
      delivered_at TIMESTAMPTZ NOT NULL,
      confirmed_via VARCHAR(30) NOT NULL,
      status_label VARCHAR(150),
      raw JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )',
    v_shipment_id_type
  );
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_shipment_handovers_shipment ON shipment_handovers(shipment_id);
CREATE INDEX IF NOT EXISTS idx_shipment_handovers_order ON shipment_handovers(order_id);
CREATE INDEX IF NOT EXISTS idx_tracking_events_order ON tracking_events(order_id, event_time);

-- 8. Shiprocket webhook receipts (duplicate-delivery protection) ---------------
CREATE TABLE IF NOT EXISTS shiprocket_webhook_receipts (
  id BIGSERIAL PRIMARY KEY,
  payload_hash VARCHAR(64) NOT NULL UNIQUE,
  awb_code VARCHAR(100),
  status_label VARCHAR(150),
  order_id INTEGER REFERENCES orders(id) ON DELETE SET NULL,
  outcome VARCHAR(50),
  error TEXT,
  raw JSONB,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  processed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_shiprocket_webhook_receipts_awb ON shiprocket_webhook_receipts(awb_code);

-- 9. Ensure payments table and columns exist for user/admin order queries ------
CREATE TABLE IF NOT EXISTS payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  provider VARCHAR(30) NOT NULL DEFAULT 'razorpay',
  provider_order_id VARCHAR(100),
  provider_payment_id VARCHAR(100),
  amount BIGINT NOT NULL DEFAULT 0,
  currency CHAR(3) NOT NULL DEFAULT 'INR',
  status VARCHAR(30) NOT NULL DEFAULT 'PENDING',
  payment_method VARCHAR(50),
  failure_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE payments ADD COLUMN IF NOT EXISTS provider_order_id VARCHAR(100);
ALTER TABLE payments ADD COLUMN IF NOT EXISTS provider_payment_id VARCHAR(100);
ALTER TABLE payments ADD COLUMN IF NOT EXISTS status VARCHAR(30) NOT NULL DEFAULT 'PENDING';
ALTER TABLE payments ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
