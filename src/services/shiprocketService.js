/**
 * Shiprocket Logistics & Courier Integration Service
 * Real-time Courier Serviceability and TAT (Turnaround Time) Integration.
 */

class ShiprocketService {
  constructor() {
    this.cachedToken = null;
    this.tokenExpiresAt = null;
    this._overrides = {}; // test hooks: assigning e.g. service.email overrides the env value
  }

  // Read configuration lazily so the service works regardless of module import
  // order relative to dotenv loading.
  get env() {
    return this._overrides['env'] !== undefined ? this._overrides['env'] : (process.env.SHIPROCKET_ENV || 'production').toLowerCase();
  }

  set env(value) {
    this._overrides['env'] = value;
  }

  set baseUrl(value) {
    this._overrides.baseUrl = value;
  }

  get baseUrl() {
    if (this._overrides.baseUrl !== undefined) return this._overrides.baseUrl;
    const rawBase = (process.env.SHIPROCKET_BASE_URL || 'https://apiv2.shiprocket.in').replace(/\/$/, '');
    return rawBase.replace(/\/v1\/external\/?$/, '');
  }

  get email() {
    return this._overrides['email'] !== undefined ? this._overrides['email'] : process.env.SHIPROCKET_EMAIL;
  }

  set email(value) {
    this._overrides['email'] = value;
  }

  get password() {
    return this._overrides['password'] !== undefined ? this._overrides['password'] : process.env.SHIPROCKET_PASSWORD;
  }

  set password(value) {
    this._overrides['password'] = value;
  }

  get pickupLocation() {
    return this._overrides['pickupLocation'] !== undefined ? this._overrides['pickupLocation'] : process.env.SHIPROCKET_PICKUP_LOCATION || 'Primary';
  }

  set pickupLocation(value) {
    this._overrides['pickupLocation'] = value;
  }

  /**
   * Helper: check if credentials are configured
   */
  isConfigured() {
    return Boolean(this.email && this.password);
  }

  /**
   * Clear cached authentication token
   */
  clearAuthToken() {
    this.cachedToken = null;
    this.tokenExpiresAt = null;
  }

  /**
   * Obtain or refresh Shiprocket Bearer Authentication Token
   */
  async getAuthToken() {
    if (!this.isConfigured()) {
      throw new Error('Shiprocket credentials (SHIPROCKET_EMAIL, SHIPROCKET_PASSWORD) are not configured.');
    }

    // Return cached token if valid (buffer 1 hour before expiry)
    if (this.cachedToken && this.tokenExpiresAt && Date.now() < this.tokenExpiresAt - 3600000) {
      return this.cachedToken;
    }

    const loginUrl = `${this.baseUrl}/v1/external/auth/login`;

    try {
      const response = await fetch(loginUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'MakerspaceShop-Ecom/1.0',
        },
        body: JSON.stringify({
          email: this.email,
          password: this.password,
        }),
        signal: AbortSignal.timeout(10000),
      });

      if (response.status === 498) {
        throw new Error('Shiprocket sandbox gateway returned HTTP 498: Access Denied. Sandbox upstream ALB is currently restricting external calls.');
      }

      const text = await response.text();
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        data = { message: text };
      }

      if (!response.ok || !data?.token) {
        const errorMsg = data?.message || `HTTP ${response.status}: Failed to authenticate with Shiprocket`;
        throw new Error(errorMsg);
      }

      this.cachedToken = data.token;
      // Tokens are generally valid for 10 days (240 hours)
      this.tokenExpiresAt = Date.now() + 240 * 3600000;
      return this.cachedToken;
    } catch (err) {
      this.clearAuthToken();
      if (err.name === 'TimeoutError' || err.name === 'AbortError') {
        throw new Error('Shiprocket authentication request timed out.');
      }
      throw err;
    }
  }

  /**
   * Internal authenticated fetch helper
   */
  async request(endpoint, options = {}) {
    const token = await this.getAuthToken();
    const cleanEndpoint = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
    const url = `${this.baseUrl}${cleanEndpoint}`;

    const headers = {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${token}`,
      'User-Agent': 'MakerspaceShop-Ecom/1.0',
      ...(options.headers || {}),
    };

    try {
      const response = await fetch(url, {
        ...options,
        headers,
        signal: options.signal || AbortSignal.timeout(10000),
      });

      // If token expired upstream, clear cache
      if (response.status === 401) {
        this.clearAuthToken();
      }

      const text = await response.text();
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        data = { message: text };
      }

      if (!response.ok) {
        const err = new Error(data?.message || `Shiprocket error on ${endpoint} (HTTP ${response.status})`);
        err.status = response.status;
        err.upstreamData = data;
        throw err;
      }

      return data;
    } catch (err) {
      if (err.name === 'TimeoutError' || err.name === 'AbortError') {
        throw new Error(`Shiprocket request to ${endpoint} timed out.`);
      }
      throw err;
    }
  }

  /**
   * Normalize Shiprocket courier companies list into standard TAT estimate objects
   */
  normalizeCourierEstimates(couriers = []) {
    if (!Array.isArray(couriers)) return [];

    return couriers.map((courier) => {
      // 1. Courier name
      const courierName = courier.courier_name ? String(courier.courier_name).trim() : null;

      // 2. Estimated Days (extract integer)
      let estimatedDays = null;
      if (courier.estimated_delivery_days != null) {
        if (typeof courier.estimated_delivery_days === 'number') {
          estimatedDays = Math.round(courier.estimated_delivery_days);
        } else {
          const match = String(courier.estimated_delivery_days).match(/\d+/);
          if (match) {
            estimatedDays = parseInt(match[0], 10);
          }
        }
      }

      // 3. Estimated Date (YYYY-MM-DD)
      let estimatedDate = null;
      if (courier.etd) {
        try {
          const etdStr = String(courier.etd).trim();
          if (/^\d{4}-\d{2}-\d{2}$/.test(etdStr)) {
            estimatedDate = etdStr;
          } else {
            const parsedDate = new Date(etdStr);
            if (!isNaN(parsedDate.getTime())) {
              estimatedDate = parsedDate.toISOString().split('T')[0];
            }
          }
        } catch {
          estimatedDate = null;
        }
      }

      // 4. Estimated Hours
      let estimatedHours = null;
      if (courier.etd_hours != null) {
        const hoursNum = Number(courier.etd_hours);
        if (!isNaN(hoursNum) && isFinite(hoursNum)) {
          estimatedHours = hoursNum;
        }
      } else if (estimatedDays !== null) {
        estimatedHours = estimatedDays * 24;
      }

      // 5. Shipping Charge (prefer freight_charge, fallback to rate)
      let shippingCharge = null;
      if (courier.freight_charge != null && !isNaN(parseFloat(courier.freight_charge))) {
        shippingCharge = parseFloat(courier.freight_charge);
      } else if (courier.rate != null && !isNaN(parseFloat(courier.rate))) {
        shippingCharge = parseFloat(courier.rate);
      }

      // 6. Courier Company ID
      let courierCompanyId = null;
      if (courier.courier_company_id != null && !isNaN(Number(courier.courier_company_id))) {
        courierCompanyId = Number(courier.courier_company_id);
      }

      return {
        courierName,
        estimatedDays,
        estimatedDate,
        estimatedHours,
        shippingCharge,
        courierCompanyId,
      };
    });
  }

  /**
   * Check Courier Serviceability for Delivery Pincode
   */
  async checkServiceability({ pickupPincode, deliveryPincode, weight = 1, cod = 0 }) {
    if (!pickupPincode) {
      throw new Error('Pickup pincode is required to check serviceability.');
    }
    if (!deliveryPincode) {
      throw new Error('Delivery pincode is required to check serviceability.');
    }

    const params = new URLSearchParams({
      pickup_postcode: String(pickupPincode).trim(),
      delivery_postcode: String(deliveryPincode).trim(),
      weight: String(weight),
      cod: String(cod ? 1 : 0),
    });

    const endpoint = `/v1/external/courier/serviceability/?${params.toString()}`;
    return this.request(endpoint, { method: 'GET' });
  }

  /**
   * Build the Shiprocket "create adhoc order" payload from an order.
   * `order` uses camelCase fields; `pkg` carries the real packed dimensions.
   * Populates both billing_* and shipping_* fields (using `order.billingAddress`
   * when supplied, otherwise mirroring shipping details) so Shiprocket never
   * rejects or leaves addresses incomplete.
   * Throws (status 400) instead of inventing missing customer/address data.
   */
  buildOrderPayload(order, items = [], pkg = {}) {
    const missing = [];
    const pincode = String(order.shippingPostalCode || '').replace(/\D/g, '');
    const phone = String(order.customerPhone || '').replace(/\D/g, '').slice(-10);
    if (!order.customerName) missing.push('customer name');
    if (!order.shippingAddress) missing.push('shipping address');
    if (!order.shippingCity) missing.push('city');
    if (!order.shippingState) missing.push('state');
    if (pincode.length !== 6) missing.push('6-digit PIN code');
    if (phone.length !== 10) missing.push('10-digit phone number');
    if (!order.customerEmail) missing.push('email');
    if (!items.length) missing.push('items');
    for (const key of ['weightKg', 'lengthCm', 'breadthCm', 'heightCm']) {
      if (!(Number(pkg[key]) > 0)) missing.push(`package ${key}`);
    }
    if (missing.length) {
      const err = new Error(`Cannot create shipment, missing: ${missing.join(', ')}.`);
      err.status = 400;
      throw err;
    }

    const splitName = (fullName) => {
      const parts = String(fullName || '').trim().split(/\s+/).filter(Boolean);
      return {
        first: parts[0] || 'Customer',
        last: parts.slice(1).join(' '),
      };
    };

    const parseBilling = (raw) => {
      if (!raw) return null;
      if (typeof raw === 'object') return raw;
      if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (!trimmed) return null;
        try {
          const parsed = JSON.parse(trimmed);
          return parsed && typeof parsed === 'object' ? parsed : { address_line_1: trimmed };
        } catch {
          return { address_line_1: trimmed };
        }
      }
      return null;
    };

    const orderDate = new Date(order.createdAt || Date.now());
    const pad = (n) => String(n).padStart(2, '0');
    const formattedDate = `${orderDate.getFullYear()}-${pad(orderDate.getMonth() + 1)}-${pad(orderDate.getDate())} ${pad(orderDate.getHours())}:${pad(orderDate.getMinutes())}`;
    const shipName = splitName(order.customerName);
    const shipAddress = String(order.shippingAddress).trim();
    const shipAddress2 = String(order.shippingAddress2 || '').trim();
    const shipCity = String(order.shippingCity).trim();
    const shipState = String(order.shippingState).trim();
    const shipCountry = String(order.shippingCountry || 'India').trim() || 'India';
    const shipEmail = String(order.customerEmail).trim();

    const rawBilling = parseBilling(order.billingAddress);
    const bAddress = String(rawBilling?.address_line_1 || rawBilling?.addressLine1 || rawBilling?.address || '').trim();
    const bAddress2 = String(rawBilling?.address_line_2 || rawBilling?.addressLine2 || '').trim();
    const bCity = String(rawBilling?.city || '').trim();
    const bState = String(rawBilling?.state || '').trim();
    const bPincode = String(rawBilling?.postal_code || rawBilling?.postalCode || rawBilling?.zip || rawBilling?.pincode || '').replace(/\D/g, '');
    const bCountry = String(rawBilling?.country || shipCountry).trim() || shipCountry;
    const bPhoneRaw = String(rawBilling?.phone || rawBilling?.recipient_phone || '').replace(/\D/g, '').slice(-10);
    const hasBillingAddress = Boolean(bAddress && bCity && bState && bPincode.length === 6);

    const billName = hasBillingAddress
      ? splitName(rawBilling?.recipient_name || rawBilling?.recipientName || order.billingBusinessName || order.customerName)
      : shipName;
    const billAddress = hasBillingAddress ? bAddress : shipAddress;
    const billAddress2 = hasBillingAddress ? bAddress2 : shipAddress2;
    const billCity = hasBillingAddress ? bCity : shipCity;
    const billPincode = hasBillingAddress ? bPincode : pincode;
    const billState = hasBillingAddress ? bState : shipState;
    const billCountry = hasBillingAddress ? bCountry : shipCountry;
    const billPhone = hasBillingAddress && bPhoneRaw.length === 10 ? bPhoneRaw : phone;

    const norm = (v) => String(v || '').trim().toLowerCase();
    const shippingIsBilling =
      !hasBillingAddress ||
      (norm(billAddress) === norm(shipAddress) &&
        norm(billAddress2) === norm(shipAddress2) &&
        norm(billCity) === norm(shipCity) &&
        norm(billState) === norm(shipState) &&
        billPincode === pincode &&
        norm(billCountry) === norm(shipCountry) &&
        billPhone === phone);

    const method = String(order.paymentMethod || '').toLowerCase();
    const isCod = method === 'cod' || method === 'cash on delivery';
    const pickupLocation =
      this._overrides['pickupLocation'] !== undefined
        ? this._overrides['pickupLocation']
        : (order.pickupLocation || this.pickupLocation);

    return {
      order_id: String(order.orderNumber || order.id),
      order_date: formattedDate,
      pickup_location: pickupLocation,
      comment: `Order #${order.orderNumber || order.id}`,
      billing_customer_name: billName.first,
      billing_last_name: billName.last,
      billing_address: billAddress,
      billing_address_2: billAddress2,
      billing_city: billCity,
      billing_pincode: billPincode,
      billing_state: billState,
      billing_country: billCountry,
      billing_email: shipEmail,
      billing_phone: billPhone,
      shipping_is_billing: shippingIsBilling,
      shipping_customer_name: shipName.first,
      shipping_last_name: shipName.last,
      shipping_address: shipAddress,
      shipping_address_2: shipAddress2,
      shipping_city: shipCity,
      shipping_pincode: pincode,
      shipping_state: shipState,
      shipping_country: shipCountry,
      shipping_email: shipEmail,
      shipping_phone: phone,
      order_items: items.map((it) => ({
        name: it.name || `Product ${it.productId}`,
        sku: it.sku || `SKU-${it.productId || it.id}`,
        units: parseInt(it.quantity || 1, 10),
        selling_price: parseFloat(it.price || 0),
        discount: 0,
        tax: 0,
        hsn: it.hsn || '',
      })),
      payment_method: isCod ? 'COD' : 'Prepaid',
      shipping_charges: parseFloat(order.shippingFee || 0),
      giftwrap_charges: 0,
      transaction_charges: 0,
      total_discount: 0,
      sub_total: parseFloat(order.subtotal || 0),
      length: Number(pkg.lengthCm),
      breadth: Number(pkg.breadthCm),
      height: Number(pkg.heightCm),
      weight: Number(pkg.weightKg),
    };
  }

  /**
   * Create an Order / Shipment on Shiprocket
   */
  async createShiprocketOrder(order, items = [], pkg = {}) {
    const payload = this.buildOrderPayload(order, items, pkg);
    const response = await this.request('/v1/external/orders/create/adhoc', {
      method: 'POST',
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(20000),
    });
    return { payload, response };
  }

  /**
   * Assign Courier & Generate AWB
   */
  async assignAWB(shipmentId, courierId = null) {
    if (!shipmentId) throw new Error('Shipment ID is required to generate AWB.');

    const payload = { shipment_id: shipmentId };
    if (courierId) {
      payload.courier_id = courierId;
    }

    return this.request('/v1/external/courier/assign/awb', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  /**
   * Schedule Courier Pickup
   */
  async requestPickup(shipmentId) {
    if (!shipmentId) throw new Error('Shipment ID is required to request pickup.');

    return this.request('/v1/external/courier/generate/pickup', {
      method: 'POST',
      body: JSON.stringify({
        shipment_id: Array.isArray(shipmentId) ? shipmentId : [shipmentId],
      }),
    });
  }

  /**
   * Generate Shipping Label
   */
  async generateLabel(shipmentId) {
    if (!shipmentId) throw new Error('Shipment ID is required to generate shipping label.');

    return this.request('/v1/external/courier/generate/label', {
      method: 'POST',
      body: JSON.stringify({
        shipment_id: Array.isArray(shipmentId) ? shipmentId : [shipmentId],
      }),
    });
  }

  /**
   * Generate Order Invoice
   */
  async generateInvoice(orderId) {
    if (!orderId) throw new Error('Shiprocket Order ID is required to generate invoice.');

    return this.request('/v1/external/orders/print/invoice', {
      method: 'POST',
      body: JSON.stringify({
        ids: Array.isArray(orderId) ? orderId : [orderId],
      }),
    });
  }

  /**
   * Track Shipment by AWB
   */
  async trackAWB(awbCode) {
    if (!awbCode) throw new Error('AWB code is required for tracking.');

    return this.request(`/v1/external/courier/track/awb/${encodeURIComponent(awbCode)}`, {
      method: 'GET',
    });
  }

  /**
   * Track Shipment by Shipment ID
   */
  async trackShipment(shipmentId) {
    if (!shipmentId) throw new Error('Shipment ID is required for tracking.');

    return this.request(`/v1/external/courier/track/shipment/${encodeURIComponent(shipmentId)}`, {
      method: 'GET',
    });
  }

  /**
   * Cancel Shiprocket orders (used when no AWB has been assigned yet)
   */
  async cancelOrders(shiprocketOrderIds) {
    const ids = (Array.isArray(shiprocketOrderIds) ? shiprocketOrderIds : [shiprocketOrderIds]).map(String);
    return this.request('/v1/external/orders/cancel', {
      method: 'POST',
      body: JSON.stringify({ ids }),
    });
  }

  /**
   * Cancel Shipment by AWB
   */
  async cancelShipment(awbs) {
    const awbArray = Array.isArray(awbs) ? awbs : [awbs];
    return this.request('/v1/external/orders/cancel/shipment/awbs', {
      method: 'POST',
      body: JSON.stringify({ awbs: awbArray }),
    });
  }
}

export default new ShiprocketService();
