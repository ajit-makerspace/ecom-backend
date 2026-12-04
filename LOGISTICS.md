# Order Tracking & Logistics

## Lifecycle

```
Order Placed → Processing → Packing (awaiting → in progress) → Packed → In Transit → Delivered
```

| Step | Who | Rule |
|---|---|---|
| Processing | automatic | Every new order starts here (Razorpay, bank transfer, ...). |
| Record payment | admin | Needed for unpaid (bank transfer) orders. Requires a reference note. |
| Approve for packing | admin / logistics | Only when `payment_status = Paid`. |
| Start packing → Mark packed | admin / logistics | Packing must be started first. Weight + L×B×H are required and sent to Shiprocket. |
| Create shipment | admin / logistics | Only when Packed. One live shipment per order (DB unique index). Assigns AWB and requests pickup. **Does not change the status.** |
| Mark as handed over | admin / logistics | Needs an AWB. Recorded once per shipment, with staff and time. **Does not change the status.** |
| In Transit | Shiprocket only | Set from the tracking webhook or API sync when Shiprocket reports pickup / movement. |
| Delivered | Shiprocket only | Only after Shiprocket's authenticated tracking API confirms `DELIVERED`. A webhook saying "delivered" triggers that API check. |
| Hold / release / cancel / cancel shipment / assign | admin only | Cancel needs no live shipment, restores stock, and sets paid orders to `Refund Pending`. |

Logistics staff (user_type 6) see unassigned orders and orders assigned to them. Acting on an unassigned order assigns it to them.

Every change is written to `order_status_history`, with actor type, actor name, note and time.

## Configuration

Add these to `.env.production` / `.env.development`:

| Variable | Required | Purpose |
|---|---|---|
| `SHIPROCKET_EMAIL`, `SHIPROCKET_PASSWORD` | yes | Shiprocket API user (Settings → API → Create API user). |
| `SHIPROCKET_PICKUP_LOCATION` | yes | Must match a pickup location name in Shiprocket exactly. |
| `SHIPROCKET_WEBHOOK_TOKEN` | yes | Random secret. Shiprocket sends it back in the `x-api-key` header. |
| `SHIPROCKET_TRACKING_SYNC_MS` | no | Polling interval for shipped orders (default 30 min; `0` disables). |
| `SHIPROCKET_BASE_URL` | no | Defaults to `https://apiv2.shiprocket.in`. |

### Shiprocket webhook

In Shiprocket → Settings → API → Webhooks, add:

- **URL:** `https://api.makerspaceshop.com/api/logistics/tracking-webhook`
- **Token / x-api-key:** the value of `SHIPROCKET_WEBHOOK_TOKEN`

Shiprocket rejects webhook URLs containing "shiprocket", "kartrocket", "sr" or "kr", which is why the path is neutral.

Duplicate deliveries of the same payload are ignored (`shiprocket_webhook_receipts`). Failed processing returns 500, so Shiprocket retries it.

## Database

`src/scripts/migrations_20261204_logistics.sql` is idempotent and is applied automatically at server start. To run it by hand:

```
psql "$DATABASE_URL" -f src/scripts/migrations_20261204_logistics.sql
```

What it does:

- **New columns on `orders`:** packing stage, assignment, lifecycle timestamps, package size, tracking URL.
- **Data changes:** legacy `Shipped` orders become `In Transit`. Duplicate live shipments are marked `SUPERSEDED`.
- **New tables:** `order_status_history`, `logistics_assignments`, `shipment_handovers`, `tracking_events`, `delivery_confirmations`, `shiprocket_webhook_receipts`.

## API (all under `/api/admin`, admin + logistics unless noted)

- `GET /logistics/summary`
- `GET /logistics/orders?q=&status=&bucket=&from=&to=&assigned=&page=`
- `GET /logistics/orders/:id`: order, items, timeline, shipment, handovers, tracking events, audit trail, allowed actions
- `POST /logistics/orders/:id/actions/:action`, where `action` is one of:
  - `approve`, `start_packing`, `mark_packed`
  - `create_shipment`, `assign_awb`, `request_pickup`, `generate_label`
  - `mark_handed_over`, `sync_tracking`
  - admin only: `assign`, `hold`, `release`, `mark_payment_received`, `cancel_shipment`, `cancel`
- Admin only: `GET/POST /logistics/staff`, `PUT /logistics/staff/:id`, `PATCH /logistics/staff/:id/status`, `POST /logistics/staff/:id/reset-password`

## Tests

```
NODE_ENV=development node --test tests/logisticsLifecycle.test.js
```

This runs the full lifecycle against the configured database, with Shiprocket mocked. It cleans up after itself.
