import db from '../../config/db.js';
import {
  VALID_ICON_KEYS,
  getActiveTermsDocument,
  formatTermsDocument,
  formatTermsSection,
} from '../../services/termsService.js';

const SLUG_RE = /^[a-z0-9-]{2,80}$/;
const VERSION_RE = /^[a-zA-Z0-9._-]{2,32}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function parseDocumentPayload(body = {}) {
  const errors = {};

  const title = String(body.title ?? '').trim().slice(0, 200);
  if (title.length < 3) {
    errors.title = 'Document title must be at least 3 characters.';
  }

  const versionCode = String(body.versionCode ?? body.version_code ?? '').trim();
  if (!VERSION_RE.test(versionCode)) {
    errors.versionCode = 'Version code must be 2-32 alphanumeric, dot, dash, or underscore characters.';
  }

  const subtitle = String(body.subtitle ?? '').trim() || null;

  const lastUpdatedLabel = String(body.lastUpdatedLabel ?? body.last_updated_label ?? '')
    .trim()
    .slice(0, 50);
  if (lastUpdatedLabel.length < 2) {
    errors.lastUpdatedLabel = 'Last updated date label is required.';
  }

  const supportPhone = String(body.supportPhone ?? body.support_phone ?? '').trim().slice(0, 30);
  if (supportPhone.length < 5) {
    errors.supportPhone = 'Support phone is required.';
  }

  const supportEmail = String(body.supportEmail ?? body.support_email ?? '').trim().slice(0, 255);
  if (!EMAIL_RE.test(supportEmail)) {
    errors.supportEmail = 'Enter a valid support/grievance email address.';
  }

  const supportHours = String(body.supportHours ?? body.support_hours ?? '').trim().slice(0, 255);
  if (supportHours.length < 3) {
    errors.supportHours = 'Support hours are required.';
  }

  const rawHighlights = Array.isArray(body.highlights) ? body.highlights : [];
  const highlights = rawHighlights.slice(0, 8).map((hl) => ({
    iconKey: VALID_ICON_KEYS.has(String(hl?.iconKey || '')) ? String(hl.iconKey) : 'ShieldCheck',
    title: String(hl?.title ?? '').trim().slice(0, 80),
    text: String(hl?.text ?? '').trim().slice(0, 300),
  }));

  return {
    errors,
    data: {
      title,
      versionCode,
      subtitle,
      lastUpdatedLabel,
      supportPhone,
      supportEmail,
      supportHours,
      highlights,
    },
  };
}

function parseSectionPayload(body = {}) {
  const errors = {};

  const tocTitle = String(body.tocTitle ?? body.toc_title ?? '').trim().slice(0, 120);
  if (tocTitle.length < 2) {
    errors.tocTitle = 'Table of Contents label must be at least 2 characters.';
  }

  const heading = String(body.heading ?? '').trim().slice(0, 200);
  if (heading.length < 2) {
    errors.heading = 'Section heading must be at least 2 characters.';
  }

  const slug = String(body.slug ?? '').trim().toLowerCase();
  if (!SLUG_RE.test(slug)) {
    errors.slug = 'Slug must use 2-80 lowercase letters, numbers, or hyphens.';
  }

  const rawIcon = String(body.iconKey ?? body.icon_key ?? 'FileText').trim();
  const iconKey = VALID_ICON_KEYS.has(rawIcon) ? rawIcon : 'FileText';

  const sortOrder = Number.isFinite(Number(body.sortOrder ?? body.sort_order))
    ? Math.trunc(Number(body.sortOrder ?? body.sort_order))
    : 0;

  const isActive = body.isActive !== undefined ? Boolean(body.isActive) : true;

  const rawClauses = Array.isArray(body.clauses) ? body.clauses : [];
  const clauses = rawClauses
    .filter((c) => c && (String(c.body || '').trim() || (Array.isArray(c.items) && c.items.length > 0)))
    .map((c) => {
      const clean = {
        num: String(c.num ?? '').trim().slice(0, 24),
        body: String(c.body ?? '').trim().slice(0, 12000),
      };
      const title = String(c.title ?? '').trim().slice(0, 160);
      if (title) clean.title = title;
      if (Array.isArray(c.items) && c.items.length > 0) {
        clean.items = c.items
          .map((it) => ({
            key: String(it?.key ?? '').trim().slice(0, 20) || '•',
            text: String(it?.text ?? '').trim().slice(0, 4000),
          }))
          .filter((it) => it.text);
      }
      return clean;
    });

  if (clauses.length === 0) {
    errors.clauses = 'Section must include at least one non-empty clause.';
  }

  let tableData = null;
  const rawTable = body.tableData ?? body.table_data;
  if (rawTable && typeof rawTable === 'object') {
    const headers = Array.isArray(rawTable.headers)
      ? rawTable.headers.map((h) => String(h ?? '').trim().slice(0, 120)).filter(Boolean)
      : [];
    const rows = Array.isArray(rawTable.rows)
      ? rawTable.rows
          .filter((r) => Array.isArray(r) && r.some((cell) => String(cell ?? '').trim()))
          .map((r) => r.slice(0, headers.length || 10).map((cell) => String(cell ?? '').trim().slice(0, 2000)))
      : [];

    if (headers.length < 2 || rows.length === 0) {
      errors.tableData = 'Structured table requires at least 2 column headers and 1 row.';
    } else {
      tableData = { headers, rows };
    }
  }

  return {
    errors,
    data: {
      tocTitle,
      heading,
      slug,
      iconKey,
      sortOrder,
      isActive,
      clauses,
      tableData,
    },
  };
}

function handleTermsDbError(res, err, fallback) {
  if (err?.code === '42P01') {
    return res.status(503).json({
      success: false,
      code: 'TABLE_NOT_FOUND',
      message: 'Terms database tables have not been created yet.',
    });
  }
  if (err?.code === '23505') {
    return res.status(409).json({
      success: false,
      message: 'A Terms record with this slug or version code already exists.',
    });
  }
  console.error(fallback, err);
  return res.status(500).json({
    success: false,
    message: fallback,
  });
}

/**
 * GET /api/admin/terms
 */
export const getAdminTermsConfig = async (req, res) => {
  try {
    const docRow = await getActiveTermsDocument();
    if (!docRow) {
      return res.json({
        success: true,
        tableExists: true,
        document: null,
        sections: [],
      });
    }

    const { rows: sectionRows } = await db.query(
      `SELECT *
       FROM public.terms_sections
       WHERE document_id = $1
       ORDER BY sort_order ASC, id ASC`,
      [docRow.id]
    );

    return res.json({
      success: true,
      tableExists: true,
      document: formatTermsDocument(docRow),
      sections: sectionRows.map((row) => formatTermsSection(row)),
    });
  } catch (err) {
    if (err?.code === '42P01') {
      return res.json({
        success: true,
        tableExists: false,
        document: null,
        sections: [],
      });
    }
    return handleTermsDbError(res, err, 'Failed to fetch Terms & Conditions configuration.');
  }
};

/**
 * PUT /api/admin/terms/document
 */
export const saveAdminTermsDocument = async (req, res) => {
  try {
    const { errors, data } = parseDocumentPayload(req.body);
    if (Object.keys(errors).length > 0) {
      return res.status(400).json({
        success: false,
        message: Object.values(errors)[0],
        errors,
      });
    }

    const activeDoc = await getActiveTermsDocument();
    const adminId = req.user?.adminId || req.user?.id || null;

    const { rows } = activeDoc
      ? await db.query(
          `UPDATE public.terms_documents
           SET
             version_code = $1,
             title = $2,
             subtitle = $3,
             last_updated_label = $4,
             support_phone = $5,
             support_email = $6,
             support_hours = $7,
             highlights = $8::jsonb,
             updated_by = $9,
             updated_at = NOW()
           WHERE id = $10
           RETURNING *`,
          [
            data.versionCode,
            data.title,
            data.subtitle,
            data.lastUpdatedLabel,
            data.supportPhone,
            data.supportEmail,
            data.supportHours,
            JSON.stringify(data.highlights),
            adminId,
            activeDoc.id,
          ]
        )
      : await db.query(
          `INSERT INTO public.terms_documents (
             version_code, title, subtitle, last_updated_label,
             support_phone, support_email, support_hours, highlights,
             is_active, created_by, updated_by
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, TRUE, $9, $9)
           RETURNING *`,
          [
            data.versionCode,
            data.title,
            data.subtitle,
            data.lastUpdatedLabel,
            data.supportPhone,
            data.supportEmail,
            data.supportHours,
            JSON.stringify(data.highlights),
            adminId,
          ]
        );

    return res.json({
      success: true,
      message: 'Terms document settings saved successfully.',
      document: formatTermsDocument(rows[0]),
    });
  } catch (err) {
    return handleTermsDbError(res, err, 'Failed to save Terms document settings.');
  }
};

/**
 * POST /api/admin/terms/sections
 */
export const createAdminTermsSection = async (req, res) => {
  try {
    const { errors, data } = parseSectionPayload(req.body);
    if (Object.keys(errors).length > 0) {
      return res.status(400).json({
        success: false,
        message: Object.values(errors)[0],
        errors,
      });
    }

    const activeDoc = await getActiveTermsDocument();
    if (!activeDoc) {
      return res.status(404).json({
        success: false,
        message: 'No active Terms document found. Please save document settings first.',
      });
    }
    const adminId = req.user?.adminId || req.user?.id || null;

    const { rows } = await db.query(
      `INSERT INTO public.terms_sections (
        document_id, slug, toc_title, heading, icon_key,
        clauses, table_data, sort_order, is_active, created_by, updated_by
      )
      VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, $10, $10)
      RETURNING *`,
      [
        activeDoc.id,
        data.slug,
        data.tocTitle,
        data.heading,
        data.iconKey,
        JSON.stringify(data.clauses),
        data.tableData ? JSON.stringify(data.tableData) : null,
        data.sortOrder,
        data.isActive,
        adminId,
      ]
    );

    return res.status(201).json({
      success: true,
      message: 'Terms section created successfully.',
      section: formatTermsSection(rows[0]),
    });
  } catch (err) {
    return handleTermsDbError(res, err, 'Failed to create Terms section.');
  }
};

/**
 * PUT /api/admin/terms/sections/:id
 */
export const updateAdminTermsSection = async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid section ID.' });
    }

    const { errors, data } = parseSectionPayload(req.body);
    if (Object.keys(errors).length > 0) {
      return res.status(400).json({
        success: false,
        message: Object.values(errors)[0],
        errors,
      });
    }

    const adminId = req.user?.adminId || req.user?.id || null;
    const { rows } = await db.query(
      `UPDATE public.terms_sections
       SET
         slug = $1,
         toc_title = $2,
         heading = $3,
         icon_key = $4,
         clauses = $5::jsonb,
         table_data = $6::jsonb,
         sort_order = $7,
         is_active = $8,
         updated_by = $9,
         updated_at = NOW()
       WHERE id = $10
       RETURNING *`,
      [
        data.slug,
        data.tocTitle,
        data.heading,
        data.iconKey,
        JSON.stringify(data.clauses),
        data.tableData ? JSON.stringify(data.tableData) : null,
        data.sortOrder,
        data.isActive,
        adminId,
        id,
      ]
    );

    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Terms section not found.' });
    }

    return res.json({
      success: true,
      message: 'Terms section updated successfully.',
      section: formatTermsSection(rows[0]),
    });
  } catch (err) {
    return handleTermsDbError(res, err, 'Failed to update Terms section.');
  }
};

/**
 * PATCH /api/admin/terms/sections/:id/status
 */
export const toggleAdminTermsSectionStatus = async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid section ID.' });
    }

    const adminId = req.user?.adminId || req.user?.id || null;
    const explicit = req.body?.isActive;

    const { rows } = await db.query(
      `UPDATE public.terms_sections
       SET
         is_active = COALESCE($1::boolean, NOT is_active),
         updated_by = $2,
         updated_at = NOW()
       WHERE id = $3
       RETURNING *`,
      [typeof explicit === 'boolean' ? explicit : null, adminId, id]
    );

    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Terms section not found.' });
    }

    return res.json({
      success: true,
      message: `Section "${rows[0].toc_title}" ${rows[0].is_active ? 'activated' : 'deactivated'}.`,
      section: formatTermsSection(rows[0]),
    });
  } catch (err) {
    return handleTermsDbError(res, err, 'Failed to toggle Terms section status.');
  }
};

/**
 * DELETE /api/admin/terms/sections/:id
 */
export const deleteAdminTermsSection = async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid section ID.' });
    }

    const { rows } = await db.query(
      'DELETE FROM public.terms_sections WHERE id = $1 RETURNING id',
      [id]
    );

    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Terms section not found.' });
    }

    return res.json({
      success: true,
      message: 'Terms section deleted successfully.',
    });
  } catch (err) {
    return handleTermsDbError(res, err, 'Failed to delete Terms section.');
  }
};
