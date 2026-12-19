import db from '../config/db.js';

export const VALID_ICON_KEYS = new Set([
  'FileText',
  'BookOpen',
  'ShieldCheck',
  'CreditCard',
  'PackageCheck',
  'XCircle',
  'Truck',
  'AlertTriangle',
  'RefreshCw',
  'RotateCcw',
  'Lock',
  'UserCheck',
  'Copyright',
  'CloudLightning',
  'Headphones',
  'Scale',
  'Info',
]);

export function formatTermsDocument(row, { publicOnly = false } = {}) {
  if (!row) return null;
  const dto = {
    id: row.id,
    versionCode: row.version_code,
    title: row.title,
    subtitle: row.subtitle || '',
    lastUpdatedLabel: row.last_updated_label,
    supportPhone: row.support_phone || '',
    supportEmail: row.support_email || '',
    supportHours: row.support_hours || '',
    highlights: Array.isArray(row.highlights) ? row.highlights : [],
    isActive: Boolean(row.is_active),
    publishedAt: row.published_at,
  };
  if (!publicOnly) {
    dto.createdAt = row.created_at;
    dto.updatedAt = row.updated_at;
  }
  return dto;
}

export function formatTermsSection(row, { publicOnly = false } = {}) {
  if (!row) return null;
  const dto = {
    id: row.id,
    documentId: row.document_id,
    slug: row.slug,
    tocTitle: row.toc_title,
    heading: row.heading,
    iconKey: row.icon_key || 'FileText',
    clauses: Array.isArray(row.clauses) ? row.clauses : [],
    tableData: row.table_data || null,
    sortOrder: Number(row.sort_order ?? 0),
    isActive: Boolean(row.is_active),
  };
  if (!publicOnly) {
    dto.createdAt = row.created_at;
    dto.updatedAt = row.updated_at;
  }
  return dto;
}

/**
 * Fetches the active published Terms & Conditions document from the database.
 */
export async function getActiveTermsDocument() {
  const { rows } = await db.query(
    `SELECT * FROM public.terms_documents WHERE is_active = TRUE ORDER BY id DESC LIMIT 1`
  );
  return rows[0] || null;
}
