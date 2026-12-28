import crypto from 'node:crypto';
import path from 'node:path';
import db from '../../config/db.js';
import * as storageService from '../../services/storageService.js';
import {
  normalizeIndianPhone,
  isValidIndianPhone,
  isValidEmail,
} from '../../utils/validators.js';
import { recordUserConsent } from '../../services/consentService.js';

const ALLOWED_SOURCES = new Set([
  'BULK_ENQUIRY_FORM',
  'PRODUCT_BULK_ORDER',
  'SUPPORT_GRIEVANCE',
]);
const VALID_STATUSES = ['PENDING', 'CONTACTED', 'QUOTED', 'COMPLETED', 'REJECTED'];
const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;
const PINCODE_RE = /^\d{6}$/;

function parsePositiveInt(val) {
  const num = Number(val);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

function sanitizeItems(rawItems) {
  let list = rawItems;
  if (typeof list === 'string') {
    try {
      list = JSON.parse(list);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];

  return list
    .slice(0, 100)
    .filter((item) => item && item.name && String(item.name).trim() !== '')
    .map((item) => ({
      ...(parsePositiveInt(item.productId) ? { productId: parsePositiveInt(item.productId) } : {}),
      name: String(item.name).trim().slice(0, 255),
      sku: String(item.sku ?? '').trim().slice(0, 120),
      quantity: Math.max(1, Math.min(1000000, Math.trunc(Number(item.quantity) || 1))),
      targetPrice: String(item.targetPrice ?? '').trim().slice(0, 50),
    }));
}

/**
 * Public / Storefront: Create a bulk & wholesale enquiry or single-product bulk order quote.
 * Supports both JSON payload and multipart/form-data with attached BOM file.
 */
export const createBulkEnquiry = async (req, res) => {
  try {
    const {
      source: rawSource,
      productId: rawProductId,
      subject: rawSubject,
      orderReference: rawOrderReference,
      fullName,
      companyName,
      email,
      phone,
      category,
      estimatedQuantity,
      targetDate,
      budget,
      gstin,
      city,
      pincode,
      requirements,
    } = req.body || {};

    const source = rawSource
      ? String(rawSource).trim().toUpperCase()
      : 'BULK_ENQUIRY_FORM';

    if (!ALLOWED_SOURCES.has(source)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid enquiry source.',
      });
    }

    const cleanFullName = String(fullName ?? '').trim().slice(0, 255);
    const cleanEmail = String(email ?? '').trim().toLowerCase().slice(0, 255);
    const cleanPhoneRaw = String(phone ?? '').trim().slice(0, 50);

    if (cleanFullName.length < 2 || !cleanEmail || !cleanPhoneRaw) {
      return res.status(400).json({
        success: false,
        message: 'Contact name, email, and phone number are required to submit an enquiry.',
      });
    }

    if (!isValidEmail(cleanEmail)) {
      return res.status(400).json({
        success: false,
        message: 'Enter a valid email address.',
      });
    }

    if (!isValidIndianPhone(cleanPhoneRaw)) {
      return res.status(400).json({
        success: false,
        message: 'Enter a valid 10-digit mobile number starting with 6–9.',
      });
    }
    const cleanPhoneNormalized = normalizeIndianPhone(cleanPhoneRaw);

    const cleanGstin = gstin ? String(gstin).trim().toUpperCase() : null;
    if (cleanGstin && !GSTIN_RE.test(cleanGstin)) {
      return res.status(400).json({
        success: false,
        message: 'The provided GSTIN is invalid. It must be a standard 15-character format.',
      });
    }

    const cleanPincode = pincode ? String(pincode).trim() : null;
    if (cleanPincode && !PINCODE_RE.test(cleanPincode)) {
      return res.status(400).json({
        success: false,
        message: 'Please provide a valid 6-digit PIN code.',
      });
    }

    let validItems = sanitizeItems(req.body?.items);
    let verifiedProductId = null;
    const cleanSubject = rawSubject ? String(rawSubject).trim().slice(0, 200) : null;
    const cleanOrderRef = rawOrderReference ? String(rawOrderReference).trim().slice(0, 80) : '';
    let cleanRequirements = requirements ? String(requirements).trim().slice(0, 5000) : '';
    let resolvedCategory = category ? String(category).trim().slice(0, 100) : 'General Bulk Inquiry';
    let resolvedEstimatedQty = estimatedQuantity
      ? String(estimatedQuantity).trim().slice(0, 50)
      : '50+ units';

    if (source === 'SUPPORT_GRIEVANCE') {
      if (!cleanSubject || cleanSubject.length < 3) {
        return res.status(400).json({
          success: false,
          message: 'Please enter a brief subject for your support query.',
        });
      }
      if (!cleanRequirements || cleanRequirements.length < 5) {
        return res.status(400).json({
          success: false,
          message: 'Please describe your query or grievance in at least 5 characters.',
        });
      }
      resolvedCategory = category
        ? String(category).trim().slice(0, 100)
        : 'Support & Grievance Desk';
      resolvedEstimatedQty = null;
      validItems = [];
      if (cleanOrderRef) {
        cleanRequirements = `[Order / Ref: ${cleanOrderRef}]\n${cleanRequirements}`.slice(0, 5000);
      }
    }

    // When submitted from a specific product page, verify product existence and normalize fields server-side
    if (source === 'PRODUCT_BULK_ORDER' || (rawProductId !== undefined && rawProductId !== null && String(rawProductId).trim() !== '')) {
      const parsedProductId = parsePositiveInt(rawProductId);
      if (!parsedProductId) {
        return res.status(400).json({
          success: false,
          message: 'A valid product ID is required for a product bulk order request.',
        });
      }

      const { rows: productRows } = await db.query(
        `SELECT p.id, p.name, p.sku, p.price, c.name AS category_name
         FROM public.products p
         LEFT JOIN public.categories c ON c.id = p.category_id
         WHERE p.id = $1
         LIMIT 1`,
        [parsedProductId]
      );

      if (productRows.length === 0) {
        return res.status(404).json({
          success: false,
          message: 'Requested product was not found.',
        });
      }

      const productRow = productRows[0];
      verifiedProductId = productRow.id;

      const requestedQtyRaw = validItems[0]?.quantity ?? parsePositiveInt(String(estimatedQuantity ?? '').replace(/\D+/g, ''));
      const requestedQty = Math.max(10, Math.min(1000000, Math.trunc(Number(requestedQtyRaw) || 0)));

      if (!requestedQtyRaw || Number(requestedQtyRaw) < 10) {
        return res.status(400).json({
          success: false,
          message: 'Minimum bulk order quantity is 10 units.',
        });
      }

      resolvedCategory = (productRow.category_name || resolvedCategory || 'Product Bulk Order').slice(0, 100);
      resolvedEstimatedQty = `${requestedQty} units`.slice(0, 50);
      validItems = [
        {
          productId: productRow.id,
          name: String(productRow.name || '').trim().slice(0, 255),
          sku: String(productRow.sku || '').trim().slice(0, 120),
          quantity: requestedQty,
          targetPrice: validItems[0]?.targetPrice || '',
        },
      ];
    }

    // Never trust client-supplied fileUrl; only derive fileUrl/mediaId from a verified Multer upload
    let fileUrl = null;
    let fileName = null;
    let mediaId = null;

    if (req.file) {
      try {
        const originalExt = path.extname(req.file.originalname).toLowerCase() || '.bin';
        const randomHex = crypto.randomBytes(6).toString('hex');
        const safeFilename = `bom-${Date.now()}-${randomHex}${originalExt}`;
        const folder = 'bulk-enquiries';

        const saveResult = await storageService.saveFile({
          buffer: req.file.buffer,
          filename: safeFilename,
          folder,
          mimeType: req.file.mimetype,
          asyncFtp: true,
        });

        const { rows: mediaRows } = await db.query(
          `INSERT INTO media_files (filename, original_name, mime_type, file_size, folder, storage_type, storage_path, data)
           VALUES ($1, $2, $3, $4, $5, $6, $7, NULL)
           RETURNING id`,
          [
            safeFilename,
            req.file.originalname,
            req.file.mimetype,
            req.file.size,
            folder,
            saveResult.storageType,
            saveResult.storagePath,
          ]
        );

        if (mediaRows && mediaRows.length > 0) {
          mediaId = mediaRows[0].id;
          fileUrl = `/api/media/${mediaId}`;
          fileName = String(req.file.originalname || '').slice(0, 255);
        }
      } catch (fileErr) {
        console.error('[Bulk Enquiry] File save error:', fileErr);
      }
    }

    if (source !== 'SUPPORT_GRIEVANCE' && validItems.length === 0 && !fileUrl) {
      return res.status(400).json({
        success: false,
        message: 'Please provide at least one product line item or attach a BOM spreadsheet.',
      });
    }

    const userId = req.user?.id || null;
    const year = new Date().getFullYear();
    const randomCode = crypto.randomInt(100000, 1000000);
    const referenceNo = `ENQ-${year}-${randomCode}`;

    const insertQuery = `
      INSERT INTO public.bulk_enquiries (
        reference_no,
        user_id,
        source,
        product_id,
        subject,
        full_name,
        company_name,
        email,
        phone,
        category,
        estimated_quantity,
        target_date,
        budget,
        gstin,
        city,
        pincode,
        requirements,
        items,
        file_url,
        file_name,
        media_id,
        status
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18::jsonb, $19, $20, $21, 'PENDING')
      RETURNING id, reference_no, source, product_id, subject, status, created_at;
    `;

    const values = [
      referenceNo,
      userId,
      source,
      verifiedProductId,
      cleanSubject,
      cleanFullName,
      companyName ? String(companyName).trim().slice(0, 255) : null,
      cleanEmail,
      cleanPhoneNormalized,
      resolvedCategory,
      resolvedEstimatedQty,
      targetDate ? String(targetDate).trim().slice(0, 50) : null,
      budget ? String(budget).trim().slice(0, 100) : null,
      cleanGstin,
      city ? String(city).trim().slice(0, 100) : null,
      cleanPincode,
      cleanRequirements,
      JSON.stringify(validItems),
      fileUrl,
      fileName,
      mediaId,
    ];

    const result = await db.query(insertQuery, values);
    const saved = result.rows[0];

    // Log DPDP Act, 2023 consent audit record
    try {
      const reqIp = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip || null;
      const reqUa = req.headers['user-agent'] || null;
      await recordUserConsent({
        userId,
        email: cleanEmail,
        purpose: source === 'SUPPORT_GRIEVANCE' ? 'SUPPORT_GRIEVANCE' : 'BULK_ENQUIRY',
        ipAddress: reqIp,
        userAgent: reqUa,
      });
    } catch (consentErr) {
      console.warn('[DPDP Consent] Failed to record enquiry consent:', consentErr.message);
    }

    console.log(
      `[Bulk Enquiry] Received #${referenceNo} (${source}) from ${cleanFullName} (${cleanEmail}) with ${validItems.length} item(s) & file: ${fileName || 'none'}`
    );

    return res.status(201).json({
      success: true,
      message:
        source === 'SUPPORT_GRIEVANCE'
          ? 'Your support query has been submitted successfully.'
          : 'Your bulk enquiry has been received successfully! Our enterprise team will connect with you shortly.',
      referenceNo: saved.reference_no,
      enquiryId: saved.id,
      source: saved.source,
      productId: saved.product_id,
      subject: saved.subject,
      fileUrl,
      fileName,
      createdAt: saved.created_at,
    });
  } catch (err) {
    console.error('Error submitting bulk enquiry:', err);
    return res.status(500).json({
      success: false,
      message: 'Failed to submit bulk enquiry. Please try again or reach out to sales directly.',
    });
  }
};

/**
 * Admin: List all bulk enquiries with filtering, search, pagination, and status statistics
 */
export const getBulkEnquiriesAdmin = async (req, res) => {
  try {
    const { status, source, search, page = 1, limit = 50 } = req.query;
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 50));
    const offset = (pageNum - 1) * limitNum;

    const whereClauses = [];
    const values = [];

    if (status && String(status).toLowerCase() !== 'all') {
      values.push(String(status).toUpperCase().trim());
      whereClauses.push(`UPPER(be.status) = $${values.length}`);
    }

    if (source && String(source).toUpperCase() !== 'ALL') {
      const normalizedSource = String(source).toUpperCase().trim();
      if (ALLOWED_SOURCES.has(normalizedSource)) {
        values.push(normalizedSource);
        whereClauses.push(`be.source = $${values.length}`);
      }
    }

    if (search && String(search).trim()) {
      const searchTerm = `%${String(search).trim().toLowerCase()}%`;
      values.push(searchTerm);
      const idx = values.length;
      whereClauses.push(
        `(LOWER(be.reference_no) LIKE $${idx} OR LOWER(be.full_name) LIKE $${idx} OR LOWER(be.email) LIKE $${idx} OR be.phone LIKE $${idx} OR LOWER(COALESCE(be.company_name, '')) LIKE $${idx} OR LOWER(COALESCE(p.name, '')) LIKE $${idx} OR LOWER(COALESCE(be.subject, '')) LIKE $${idx})`
      );
    }

    const whereSQL = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
    const limitIdx = values.length + 1;
    const offsetIdx = values.length + 2;

    const dataQuery = `
      SELECT
        be.id,
        be.reference_no,
        be.user_id,
        be.source,
        be.product_id,
        p.name AS product_name,
        p.slug AS product_slug,
        be.subject,
        be.full_name,
        be.company_name,
        be.email,
        be.phone,
        be.category,
        be.estimated_quantity,
        be.target_date,
        be.budget,
        be.gstin,
        be.city,
        be.pincode,
        be.requirements,
        be.items,
        be.file_url,
        be.file_name,
        be.media_id,
        be.status,
        be.created_at
      FROM public.bulk_enquiries be
      LEFT JOIN public.products p ON p.id = be.product_id
      ${whereSQL}
      ORDER BY be.created_at DESC
      LIMIT $${limitIdx} OFFSET $${offsetIdx}
    `;

    const countQuery = `
      SELECT COUNT(*)::int AS total
      FROM public.bulk_enquiries be
      LEFT JOIN public.products p ON p.id = be.product_id
      ${whereSQL}
    `;

    const statsQuery = `
      SELECT
        COUNT(*)::int AS total,
        COUNT(CASE WHEN UPPER(status) = 'PENDING' THEN 1 END)::int AS pending,
        COUNT(CASE WHEN UPPER(status) = 'CONTACTED' THEN 1 END)::int AS contacted,
        COUNT(CASE WHEN UPPER(status) = 'QUOTED' THEN 1 END)::int AS quoted,
        COUNT(CASE WHEN UPPER(status) = 'COMPLETED' THEN 1 END)::int AS completed,
        COUNT(CASE WHEN UPPER(status) = 'REJECTED' THEN 1 END)::int AS rejected,
        COUNT(CASE WHEN source = 'PRODUCT_BULK_ORDER' THEN 1 END)::int AS product_bulk_orders,
        COUNT(CASE WHEN source = 'BULK_ENQUIRY_FORM' THEN 1 END)::int AS bulk_forms,
        COUNT(CASE WHEN source = 'SUPPORT_GRIEVANCE' THEN 1 END)::int AS support_queries
      FROM public.bulk_enquiries
    `;

    const [dataResult, countResult, statsResult] = await Promise.all([
      db.query(dataQuery, [...values, limitNum, offset]),
      db.query(countQuery, values),
      db.query(statsQuery),
    ]);

    const total = countResult.rows[0]?.total || 0;
    const rawStats = statsResult.rows[0] || {};
    const stats = {
      total: rawStats.total || 0,
      pending: rawStats.pending || 0,
      contacted: rawStats.contacted || 0,
      quoted: rawStats.quoted || 0,
      completed: rawStats.completed || 0,
      rejected: rawStats.rejected || 0,
      productBulkOrders: rawStats.product_bulk_orders || 0,
      bulkForms: rawStats.bulk_forms || 0,
      supportQueries: rawStats.support_queries || 0,
    };

    return res.json({
      success: true,
      enquiries: dataResult.rows,
      pagination: {
        total,
        page: pageNum,
        limit: limitNum,
        totalPages: Math.ceil(total / limitNum) || 1,
      },
      stats,
    });
  } catch (err) {
    console.error('Error fetching bulk enquiries:', err);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch bulk enquiries.',
    });
  }
};

/**
 * Admin: Update status of a bulk enquiry (e.g. PENDING, CONTACTED, QUOTED, COMPLETED, REJECTED)
 */
export const updateBulkEnquiryStatusAdmin = async (req, res) => {
  try {
    const enquiryId = parsePositiveInt(req.params.id);
    if (!enquiryId) {
      return res.status(400).json({
        success: false,
        message: 'Invalid enquiry ID.',
      });
    }

    const { status, notes } = req.body || {};
    if (!status) {
      return res.status(400).json({
        success: false,
        message: 'Status is required.',
      });
    }

    const cleanStatus = String(status).toUpperCase().trim();
    if (!VALID_STATUSES.includes(cleanStatus)) {
      return res.status(400).json({
        success: false,
        message: `Invalid status. Must be one of: ${VALID_STATUSES.join(', ')}`,
      });
    }

    const existing = await db.query('SELECT id, requirements FROM public.bulk_enquiries WHERE id = $1', [enquiryId]);
    if (existing.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Bulk enquiry not found.',
      });
    }

    let updatedRequirements = existing.rows[0].requirements || '';
    if (notes && String(notes).trim().length > 0) {
      const cleanNote = String(notes).trim().slice(0, 2000);
      updatedRequirements = updatedRequirements
        ? `${updatedRequirements}\n[Admin Note]: ${cleanNote}`
        : `[Admin Note]: ${cleanNote}`;
    }

    const { rows } = await db.query(
      `UPDATE public.bulk_enquiries
       SET status = $1,
           requirements = $2,
           updated_at = NOW()
       WHERE id = $3
       RETURNING *`,
      [cleanStatus, updatedRequirements, enquiryId]
    );

    return res.json({
      success: true,
      message: `Enquiry status updated to ${cleanStatus}`,
      enquiry: rows[0],
    });
  } catch (err) {
    console.error('Error updating bulk enquiry status:', err);
    return res.status(500).json({
      success: false,
      message: 'Failed to update enquiry status.',
    });
  }
};

/**
 * Admin: Delete a bulk enquiry
 */
export const deleteBulkEnquiryAdmin = async (req, res) => {
  try {
    const enquiryId = parsePositiveInt(req.params.id);
    if (!enquiryId) {
      return res.status(400).json({
        success: false,
        message: 'Invalid enquiry ID.',
      });
    }

    const { rows } = await db.query(
      `DELETE FROM public.bulk_enquiries WHERE id = $1 RETURNING id, reference_no`,
      [enquiryId]
    );

    if (rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Bulk enquiry not found.',
      });
    }

    return res.json({
      success: true,
      message: `Bulk enquiry #${rows[0].reference_no} deleted successfully.`,
    });
  } catch (err) {
    console.error('Error deleting bulk enquiry:', err);
    return res.status(500).json({
      success: false,
      message: 'Failed to delete bulk enquiry.',
    });
  }
};
