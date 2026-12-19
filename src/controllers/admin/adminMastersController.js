import db from '../../config/db.js';
import { normalizeIndianPhone, isValidIndianPhone } from '../../utils/validators.js';
import { invalidateOrderStatusCache } from '../../services/orderStatusService.js';

const VALID_CATEGORIES = new Set(['UTILITY', 'AUTHENTICATION', 'MARKETING']);
const VALID_HEADER_TYPES = new Set(['NONE', 'TEXT', 'IMAGE', 'DOCUMENT']);
const EVENT_KEY_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const TEMPLATE_NAME_RE = /^[a-z0-9_]{2,128}$/;
const LANGUAGE_CODE_RE = /^[a-z]{2}(_[A-Z]{2})?$/;
const VARIABLE_KEY_RE = /^[a-zA-Z0-9_.]{1,64}$/;

function isSafeActionUrl(url) {
  if (!url) return true;
  if (url.startsWith('/')) return !url.startsWith('//');
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function parseVariableList(rawVariables) {
  let list = rawVariables;
  if (typeof list === 'string') {
    list = list
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return Array.isArray(list)
    ? list.map((v) => String(v).trim()).filter(Boolean)
    : [];
}

function statusNameToEventKey(statusName = '') {
  const cleaned = String(statusName)
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!cleaned) return '';
  return (/^[A-Z]/.test(cleaned) ? cleaned : `STATUS_${cleaned}`).slice(0, 64);
}

function formatOrderStatus(row) {
  return {
    id: row.id,
    statusName: row.status_name,
    derivedEventKey: statusNameToEventKey(row.status_name),
    description: row.description ?? '',
    sortOrder: Number(row.sort_order ?? 0),
    isActive: Boolean(row.is_active),
    templateCount: row.template_count !== undefined ? Number(row.template_count) : 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function formatMaster(row) {
  const orderStatusId = row.order_status_id ?? row.resolved_order_status_id ?? null;
  const statusName = row.mapped_status_name || null;
  return {
    id: row.id,
    orderStatusId,
    mappedOrderStatus: statusName,
    eventKey: row.event_key || (statusName ? statusNameToEventKey(statusName) : ''),
    title: row.title,
    templateName: row.template_name,
    languageCode: row.language_code,
    category: row.category,
    headerType: row.header_type,
    headerText: row.header_text || '',
    messageBody: row.message_body,
    variables: Array.isArray(row.variables) ? row.variables : [],
    buttonLabel: row.button_label || '',
    buttonUrlTemplate: row.button_url_template || '',
    notifyCustomer: Boolean(row.notify_customer),
    notifyAdmin: Boolean(row.notify_admin),
    adminPhone: row.admin_phone || '',
    isActive: Boolean(row.is_active),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parseOrderStatusPayload(body = {}) {
  const errors = {};

  const statusName = String(body.statusName ?? body.status_name ?? '')
    .trim()
    .replace(/\s+/g, ' ');
  if (statusName.length < 2 || statusName.length > 50) {
    errors.statusName = 'Status name must be between 2 and 50 characters.';
  }

  const rawDescription = body.description;
  const description =
    rawDescription === null || rawDescription === undefined
      ? null
      : String(rawDescription).trim() || null;

  const rawSortOrder = body.sortOrder ?? body.sort_order;
  const sortOrder =
    rawSortOrder !== undefined && rawSortOrder !== '' && Number.isFinite(Number(rawSortOrder))
      ? Math.trunc(Number(rawSortOrder))
      : 0;

  const isActive = body.isActive !== undefined ? Boolean(body.isActive) : true;

  return {
    errors,
    data: {
      statusName,
      description,
      sortOrder,
      isActive,
    },
  };
}

function parseWhatsappMasterPayload(body = {}) {
  const errors = {};

  const rawOrderStatusId = body.orderStatusId ?? body.order_status_id;
  let orderStatusId = null;
  if (rawOrderStatusId !== undefined && rawOrderStatusId !== null && rawOrderStatusId !== '') {
    const parsedId = Number(rawOrderStatusId);
    if (!Number.isSafeInteger(parsedId) || parsedId <= 0) {
      errors.orderStatusId = 'Select a valid Order Status.';
    } else {
      orderStatusId = parsedId;
    }
  }

  const rawEventKey = String(body.eventKey ?? body.event_key ?? '').trim();
  const eventKey = rawEventKey
    ? rawEventKey.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '')
    : '';
  if (!orderStatusId && (!eventKey || !EVENT_KEY_RE.test(eventKey))) {
    errors.orderStatusId =
      'Please select an Order Status (or provide a valid uppercase Event Key).';
  }

  const title = String(body.title ?? '').trim();
  if (title.length < 2 || title.length > 150) {
    errors.title = 'Title must be between 2 and 150 characters.';
  }

  const templateName = String(body.templateName ?? body.template_name ?? '')
    .trim()
    .toLowerCase();
  if (!TEMPLATE_NAME_RE.test(templateName)) {
    errors.templateName =
      'Template name must be 2-128 lowercase letters, digits, or underscores (e.g. order_confirmed_v1).';
  }

  const languageCode = String(body.languageCode ?? body.language_code ?? 'en').trim() || 'en';
  if (!LANGUAGE_CODE_RE.test(languageCode)) {
    errors.languageCode = 'Language code must be like "en" or "en_US".';
  }

  const category = String(body.category ?? 'UTILITY').trim().toUpperCase();
  if (!VALID_CATEGORIES.has(category)) {
    errors.category = 'Category must be UTILITY, AUTHENTICATION, or MARKETING.';
  }

  const headerType = String(body.headerType ?? body.header_type ?? 'NONE').trim().toUpperCase();
  if (!VALID_HEADER_TYPES.has(headerType)) {
    errors.headerType = 'Header type must be NONE, TEXT, IMAGE, or DOCUMENT.';
  }

  const headerText = String(body.headerText ?? body.header_text ?? '').trim().slice(0, 255) || null;
  if (headerType === 'TEXT' && !headerText) {
    errors.headerText = 'Header text is required when Header Type is TEXT.';
  }

  const messageBody = String(body.messageBody ?? body.message_body ?? '').trim();
  if (!messageBody || messageBody.length > 4096) {
    errors.messageBody = 'Message body is required and must be 4096 characters or fewer.';
  }

  const variables = parseVariableList(body.variables);
  if (variables.some((v) => !VARIABLE_KEY_RE.test(v))) {
    errors.variables = 'Variable keys can only contain letters, digits, dots, or underscores.';
  }

  const buttonLabel = String(body.buttonLabel ?? body.button_label ?? '').trim().slice(0, 64) || null;
  const buttonUrlTemplate =
    String(body.buttonUrlTemplate ?? body.button_url_template ?? '').trim().slice(0, 500) || null;
  if (buttonUrlTemplate && !isSafeActionUrl(buttonUrlTemplate)) {
    errors.buttonUrlTemplate = 'Button URL must start with https://, http://, or /.';
  }

  const notifyCustomer = body.notifyCustomer !== undefined ? Boolean(body.notifyCustomer) : true;
  const notifyAdmin = body.notifyAdmin !== undefined ? Boolean(body.notifyAdmin) : false;

  const rawAdminPhone = String(body.adminPhone ?? body.admin_phone ?? '').trim();
  let adminPhone = null;
  if (rawAdminPhone) {
    const normalized = normalizeIndianPhone(rawAdminPhone);
    if (!isValidIndianPhone(normalized)) {
      errors.adminPhone = 'Enter a valid 10-digit Indian mobile number for admin alerts.';
    } else {
      adminPhone = normalized;
    }
  } else if (notifyAdmin) {
    errors.adminPhone = 'Admin phone number is required when Notify Admin is enabled.';
  }

  const isActive = body.isActive !== undefined ? Boolean(body.isActive) : true;

  return {
    errors,
    data: {
      orderStatusId,
      eventKey,
      title,
      templateName,
      languageCode,
      category,
      headerType,
      headerText: headerType === 'NONE' ? null : headerText,
      messageBody,
      variables,
      buttonLabel,
      buttonUrlTemplate,
      notifyCustomer,
      notifyAdmin,
      adminPhone,
      isActive,
    },
  };
}

function handleMasterDbError(res, err, fallback, tableLabel = 'whatsapp_message_masters') {
  if (err?.code === '42P01') {
    return res.status(503).json({
      success: false,
      code: 'TABLE_NOT_FOUND',
      message: `Table ${tableLabel} is not created yet. Run the table creation SQL query first.`,
    });
  }
  if (err?.code === '23505') {
    const msg =
      tableLabel === 'order_status_masters'
        ? 'An order status with this name already exists.'
        : 'A WhatsApp template already exists for this order status / event key.';
    return res.status(409).json({
      success: false,
      message: msg,
    });
  }
  if (err?.code === '23503') {
    const msg =
      tableLabel === 'order_status_masters'
        ? 'Cannot delete this order status because it is referenced by existing orders or WhatsApp templates.'
        : 'Selected Order Status does not exist in order_status_masters.';
    return res.status(409).json({
      success: false,
      message: msg,
    });
  }
  console.error(fallback, err);
  return res.status(500).json({
    success: false,
    message: fallback,
  });
}

async function getWhatsappMasterSchemaInfo() {
  const { rows } = await db.query(
    `SELECT column_name, is_nullable
     FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = 'whatsapp_message_masters'`
  );
  const byName = new Map(rows.map((r) => [r.column_name, r.is_nullable === 'YES']));
  return {
    tableExists: rows.length > 0,
    hasOrderStatusId: byName.has('order_status_id'),
    hasEventKey: byName.has('event_key'),
    isEventKeyNullable: byName.get('event_key') ?? true,
  };
}

async function resolveStatusForTemplate(orderStatusId, fallbackEventKey) {
  if (orderStatusId) {
    const { rows } = await db.query(
      'SELECT id, status_name FROM public.order_status_masters WHERE id = $1 LIMIT 1',
      [orderStatusId]
    );
    return rows[0] || null;
  }
  if (fallbackEventKey) {
    try {
      const { rows } = await db.query(
        `SELECT id, status_name
         FROM public.order_status_masters
         WHERE UPPER(REGEXP_REPLACE(TRIM(status_name), '[^A-Za-z0-9]+', '_', 'g')) = $1
         LIMIT 1`,
        [fallbackEventKey]
      );
      return rows[0] || null;
    } catch (err) {
      if (err?.code === '42P01') return null;
      throw err;
    }
  }
  return null;
}

// ===========================================================================
// ORDER STATUS MASTERS (public.order_status_masters)
// ===========================================================================

/**
 * GET /api/admin/order-statuses
 */
export const getOrderStatuses = async (req, res) => {
  try {
    const schema = await getWhatsappMasterSchemaInfo();
    let rows;

    if (schema.tableExists) {
      const joinCondition = schema.hasOrderStatusId
        ? 'wm.order_status_id = osm.id'
        : `UPPER(TRIM(BOTH '_' FROM REGEXP_REPLACE(TRIM(osm.status_name), '[^A-Za-z0-9]+', '_', 'g'))) = wm.event_key`;

      const result = await db.query(
        `SELECT
           osm.*,
           COUNT(wm.id)::int AS template_count
         FROM public.order_status_masters osm
         LEFT JOIN public.whatsapp_message_masters wm ON ${joinCondition}
         GROUP BY osm.id
         ORDER BY osm.sort_order ASC, osm.id ASC`
      );
      rows = result.rows;
    } else {
      const result = await db.query(
        `SELECT osm.*, 0::int AS template_count
         FROM public.order_status_masters osm
         ORDER BY osm.sort_order ASC, osm.id ASC`
      );
      rows = result.rows;
    }

    return res.json({
      success: true,
      tableExists: true,
      statuses: rows.map(formatOrderStatus),
    });
  } catch (err) {
    if (err?.code === '42P01') {
      return res.json({
        success: true,
        tableExists: false,
        statuses: [],
        message: 'Table order_status_masters has not been created yet.',
      });
    }
    return handleMasterDbError(
      res,
      err,
      'Failed to fetch order statuses.',
      'order_status_masters'
    );
  }
};

/**
 * POST /api/admin/order-statuses
 */
export const createOrderStatus = async (req, res) => {
  try {
    const { errors, data } = parseOrderStatusPayload(req.body);
    if (Object.keys(errors).length > 0) {
      return res.status(400).json({
        success: false,
        message: Object.values(errors)[0],
        errors,
      });
    }

    const adminId = req.user?.adminId || req.user?.id || null;
    const { rows } = await db.query(
      `INSERT INTO public.order_status_masters (
        status_name, description, sort_order, is_active, created_by, updated_by
      )
      VALUES ($1, $2, $3, $4, $5, $5)
      RETURNING *`,
      [data.statusName, data.description, data.sortOrder, data.isActive, adminId]
    );

    invalidateOrderStatusCache();
    return res.status(201).json({
      success: true,
      message: 'Order status created successfully.',
      status: formatOrderStatus(rows[0]),
    });
  } catch (err) {
    return handleMasterDbError(
      res,
      err,
      'Failed to create order status.',
      'order_status_masters'
    );
  }
};

/**
 * PUT /api/admin/order-statuses/:id
 */
export const updateOrderStatus = async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid status ID.' });
    }

    const { errors, data } = parseOrderStatusPayload(req.body);
    if (Object.keys(errors).length > 0) {
      return res.status(400).json({
        success: false,
        message: Object.values(errors)[0],
        errors,
      });
    }

    const adminId = req.user?.adminId || req.user?.id || null;
    const { rows } = await db.query(
      `UPDATE public.order_status_masters
       SET
         status_name = $1,
         description = $2,
         sort_order = $3,
         is_active = $4,
         updated_by = $5,
         updated_at = NOW()
       WHERE id = $6
       RETURNING *`,
      [data.statusName, data.description, data.sortOrder, data.isActive, adminId, id]
    );

    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Order status not found.' });
    }

    invalidateOrderStatusCache();
    return res.json({
      success: true,
      message: 'Order status updated successfully.',
      status: formatOrderStatus(rows[0]),
    });
  } catch (err) {
    return handleMasterDbError(
      res,
      err,
      'Failed to update order status.',
      'order_status_masters'
    );
  }
};

/**
 * PATCH /api/admin/order-statuses/:id/status
 */
export const toggleOrderStatusActive = async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid status ID.' });
    }

    const adminId = req.user?.adminId || req.user?.id || null;
    const explicit = req.body?.isActive;

    const { rows } = await db.query(
      `UPDATE public.order_status_masters
       SET
         is_active = COALESCE($1::boolean, NOT is_active),
         updated_by = $2,
         updated_at = NOW()
       WHERE id = $3
       RETURNING *`,
      [typeof explicit === 'boolean' ? explicit : null, adminId, id]
    );

    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Order status not found.' });
    }

    invalidateOrderStatusCache();
    return res.json({
      success: true,
      message: `Order status "${rows[0].status_name}" ${rows[0].is_active ? 'activated' : 'deactivated'}.`,
      status: formatOrderStatus(rows[0]),
    });
  } catch (err) {
    return handleMasterDbError(
      res,
      err,
      'Failed to update order status state.',
      'order_status_masters'
    );
  }
};

/**
 * DELETE /api/admin/order-statuses/:id
 */
export const deleteOrderStatus = async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid status ID.' });
    }

    const { rows } = await db.query(
      'DELETE FROM public.order_status_masters WHERE id = $1 RETURNING id',
      [id]
    );

    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Order status not found.' });
    }

    invalidateOrderStatusCache();
    return res.json({
      success: true,
      message: 'Order status deleted successfully.',
    });
  } catch (err) {
    return handleMasterDbError(
      res,
      err,
      'Failed to delete order status.',
      'order_status_masters'
    );
  }
};

// ===========================================================================
// WHATSAPP MESSAGE MASTERS (public.whatsapp_message_masters)
// ===========================================================================

/**
 * GET /api/admin/whatsapp-masters
 */
export const getWhatsappMasters = async (req, res) => {
  try {
    const schema = await getWhatsappMasterSchemaInfo();
    if (!schema.tableExists) {
      return res.json({
        success: true,
        tableExists: false,
        hasOrderStatusIdColumn: false,
        templates: [],
        message: 'Table whatsapp_message_masters has not been created yet.',
      });
    }

    const search = String(req.query.search || '').trim();
    const category = String(req.query.category || 'ALL').trim().toUpperCase();
    const status = String(req.query.status || 'ALL').trim().toUpperCase();

    const conditions = [];
    const params = [];

    if (search) {
      params.push(`%${search.toLowerCase()}%`);
      const idx = params.length;
      const searchParts = [
        `LOWER(wm.title) LIKE $${idx}`,
        `LOWER(wm.template_name) LIKE $${idx}`,
        `LOWER(wm.message_body) LIKE $${idx}`,
        `LOWER(COALESCE(osm.status_name, '')) LIKE $${idx}`,
      ];
      if (schema.hasEventKey) {
        searchParts.push(`LOWER(COALESCE(wm.event_key, '')) LIKE $${idx}`);
      }
      conditions.push(`(${searchParts.join(' OR ')})`);
    }

    if (category !== 'ALL' && VALID_CATEGORIES.has(category)) {
      params.push(category);
      conditions.push(`wm.category = $${params.length}`);
    }

    if (status === 'ACTIVE') {
      conditions.push('wm.is_active = TRUE');
    } else if (status === 'INACTIVE') {
      conditions.push('wm.is_active = FALSE');
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const joinClause = schema.hasOrderStatusId
      ? `LEFT JOIN public.order_status_masters osm ON osm.id = wm.order_status_id`
      : `LEFT JOIN public.order_status_masters osm
           ON UPPER(TRIM(BOTH '_' FROM REGEXP_REPLACE(TRIM(osm.status_name), '[^A-Za-z0-9]+', '_', 'g'))) = wm.event_key`;

    const orderBy = schema.hasOrderStatusId
      ? 'wm.is_active DESC, osm.sort_order ASC NULLS LAST, wm.id ASC'
      : 'wm.is_active DESC, wm.event_key ASC, wm.id ASC';

    let rows;
    try {
      const joined = await db.query(
        `SELECT
           wm.*,
           osm.id AS resolved_order_status_id,
           osm.status_name AS mapped_status_name
         FROM public.whatsapp_message_masters wm
         ${joinClause}
         ${whereClause}
         ORDER BY ${orderBy}`,
        params
      );
      rows = joined.rows;
    } catch (joinErr) {
      if (joinErr?.code !== '42P01') throw joinErr;
      const simple = await db.query(
        `SELECT wm.*
         FROM public.whatsapp_message_masters wm
         ${conditions.length > 0 ? `WHERE ${conditions.filter((c) => !c.includes('osm.')).join(' AND ') || 'TRUE'}` : ''}
         ORDER BY wm.is_active DESC, wm.id ASC`,
        params
      );
      rows = simple.rows;
    }

    return res.json({
      success: true,
      tableExists: true,
      hasOrderStatusIdColumn: schema.hasOrderStatusId,
      templates: rows.map(formatMaster),
    });
  } catch (err) {
    if (err?.code === '42P01') {
      return res.json({
        success: true,
        tableExists: false,
        hasOrderStatusIdColumn: false,
        templates: [],
        message: 'Table whatsapp_message_masters has not been created yet.',
      });
    }
    return handleMasterDbError(res, err, 'Failed to fetch WhatsApp message masters.');
  }
};

/**
 * POST /api/admin/whatsapp-masters
 */
export const createWhatsappMaster = async (req, res) => {
  try {
    const schema = await getWhatsappMasterSchemaInfo();
    if (!schema.tableExists) {
      return res.status(503).json({
        success: false,
        code: 'TABLE_NOT_FOUND',
        message: 'Table whatsapp_message_masters has not been created yet.',
      });
    }

    const { errors, data } = parseWhatsappMasterPayload(req.body);
    if (Object.keys(errors).length > 0) {
      return res.status(400).json({
        success: false,
        message: Object.values(errors)[0],
        errors,
      });
    }

    const matchedStatus = await resolveStatusForTemplate(data.orderStatusId, data.eventKey);
    if (data.orderStatusId && !matchedStatus) {
      return res.status(400).json({
        success: false,
        message: 'Selected Order Status does not exist in order_status_masters.',
      });
    }

    const resolvedStatusId = matchedStatus?.id ?? data.orderStatusId ?? null;
    const resolvedEventKey =
      (matchedStatus ? statusNameToEventKey(matchedStatus.status_name) : '') || data.eventKey;

    if (schema.hasEventKey && !schema.isEventKeyNullable && !resolvedEventKey) {
      return res.status(400).json({
        success: false,
        message: 'Could not derive a valid event key from the selected Order Status.',
      });
    }

    const adminId = req.user?.adminId || req.user?.id || null;
    const cols = [];
    const vals = [];
    const params = [];

    const pushCol = (col, val, cast = '') => {
      params.push(val);
      cols.push(col);
      vals.push(`$${params.length}${cast}`);
    };

    if (schema.hasOrderStatusId) pushCol('order_status_id', resolvedStatusId);
    if (schema.hasEventKey) pushCol('event_key', resolvedEventKey || null);
    pushCol('title', data.title);
    pushCol('template_name', data.templateName);
    pushCol('language_code', data.languageCode);
    pushCol('category', data.category);
    pushCol('header_type', data.headerType);
    pushCol('header_text', data.headerText);
    pushCol('message_body', data.messageBody);
    pushCol('variables', JSON.stringify(data.variables), '::jsonb');
    pushCol('button_label', data.buttonLabel);
    pushCol('button_url_template', data.buttonUrlTemplate);
    pushCol('notify_customer', data.notifyCustomer);
    pushCol('notify_admin', data.notifyAdmin);
    pushCol('admin_phone', data.adminPhone);
    pushCol('is_active', data.isActive);
    pushCol('created_by', adminId);
    pushCol('updated_by', adminId);

    const { rows } = await db.query(
      `INSERT INTO public.whatsapp_message_masters (${cols.join(', ')})
       VALUES (${vals.join(', ')})
       RETURNING *`,
      params
    );

    const enriched = {
      ...rows[0],
      resolved_order_status_id: resolvedStatusId,
      mapped_status_name: matchedStatus?.status_name || null,
    };

    return res.status(201).json({
      success: true,
      message: 'WhatsApp message template created successfully.',
      template: formatMaster(enriched),
    });
  } catch (err) {
    return handleMasterDbError(res, err, 'Failed to create WhatsApp message template.');
  }
};

/**
 * PUT /api/admin/whatsapp-masters/:id
 */
export const updateWhatsappMaster = async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid template ID.' });
    }

    const schema = await getWhatsappMasterSchemaInfo();
    if (!schema.tableExists) {
      return res.status(503).json({
        success: false,
        code: 'TABLE_NOT_FOUND',
        message: 'Table whatsapp_message_masters has not been created yet.',
      });
    }

    const { errors, data } = parseWhatsappMasterPayload(req.body);
    if (Object.keys(errors).length > 0) {
      return res.status(400).json({
        success: false,
        message: Object.values(errors)[0],
        errors,
      });
    }

    const matchedStatus = await resolveStatusForTemplate(data.orderStatusId, data.eventKey);
    if (data.orderStatusId && !matchedStatus) {
      return res.status(400).json({
        success: false,
        message: 'Selected Order Status does not exist in order_status_masters.',
      });
    }

    const resolvedStatusId = matchedStatus?.id ?? data.orderStatusId ?? null;
    const resolvedEventKey =
      (matchedStatus ? statusNameToEventKey(matchedStatus.status_name) : '') || data.eventKey;

    const adminId = req.user?.adminId || req.user?.id || null;
    const sets = [];
    const params = [];

    const pushSet = (col, val, cast = '') => {
      params.push(val);
      sets.push(`${col} = $${params.length}${cast}`);
    };

    if (schema.hasOrderStatusId) pushSet('order_status_id', resolvedStatusId);
    if (schema.hasEventKey) pushSet('event_key', resolvedEventKey || null);
    pushSet('title', data.title);
    pushSet('template_name', data.templateName);
    pushSet('language_code', data.languageCode);
    pushSet('category', data.category);
    pushSet('header_type', data.headerType);
    pushSet('header_text', data.headerText);
    pushSet('message_body', data.messageBody);
    pushSet('variables', JSON.stringify(data.variables), '::jsonb');
    pushSet('button_label', data.buttonLabel);
    pushSet('button_url_template', data.buttonUrlTemplate);
    pushSet('notify_customer', data.notifyCustomer);
    pushSet('notify_admin', data.notifyAdmin);
    pushSet('admin_phone', data.adminPhone);
    pushSet('is_active', data.isActive);
    pushSet('updated_by', adminId);
    sets.push('updated_at = NOW()');

    params.push(id);
    const { rows } = await db.query(
      `UPDATE public.whatsapp_message_masters
       SET ${sets.join(', ')}
       WHERE id = $${params.length}
       RETURNING *`,
      params
    );

    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'WhatsApp template not found.' });
    }

    const enriched = {
      ...rows[0],
      resolved_order_status_id: resolvedStatusId,
      mapped_status_name: matchedStatus?.status_name || null,
    };

    return res.json({
      success: true,
      message: 'WhatsApp message template updated successfully.',
      template: formatMaster(enriched),
    });
  } catch (err) {
    return handleMasterDbError(res, err, 'Failed to update WhatsApp message template.');
  }
};

/**
 * PATCH /api/admin/whatsapp-masters/:id/status
 */
export const toggleWhatsappMasterStatus = async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid template ID.' });
    }

    const adminId = req.user?.adminId || req.user?.id || null;
    const explicit = req.body?.isActive;

    const { rows } = await db.query(
      `UPDATE public.whatsapp_message_masters
       SET
         is_active = COALESCE($1::boolean, NOT is_active),
         updated_by = $2,
         updated_at = NOW()
       WHERE id = $3
       RETURNING *`,
      [typeof explicit === 'boolean' ? explicit : null, adminId, id]
    );

    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'WhatsApp template not found.' });
    }

    return res.json({
      success: true,
      message: `Template ${rows[0].is_active ? 'activated' : 'deactivated'}.`,
      template: formatMaster(rows[0]),
    });
  } catch (err) {
    return handleMasterDbError(res, err, 'Failed to toggle WhatsApp template status.');
  }
};

/**
 * DELETE /api/admin/whatsapp-masters/:id
 */
export const deleteWhatsappMaster = async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid template ID.' });
    }

    const { rows } = await db.query(
      'DELETE FROM public.whatsapp_message_masters WHERE id = $1 RETURNING id',
      [id]
    );

    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'WhatsApp template not found.' });
    }

    return res.json({
      success: true,
      message: 'WhatsApp message template deleted successfully.',
    });
  } catch (err) {
    return handleMasterDbError(res, err, 'Failed to delete WhatsApp message template.');
  }
};
