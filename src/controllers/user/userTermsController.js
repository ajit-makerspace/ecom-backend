import db from '../../config/db.js';
import {
  getActiveTermsDocument,
  formatTermsDocument,
  formatTermsSection,
} from '../../services/termsService.js';

/**
 * GET /api/user/terms
 * Public storefront endpoint returning only the active Terms document and active sections.
 */
export const getPublicTerms = async (req, res) => {
  try {
    const docRow = await getActiveTermsDocument();
    if (!docRow) {
      return res.json({
        success: true,
        document: null,
        sections: [],
      });
    }

    const { rows: sectionRows } = await db.query(
      `SELECT id, document_id, slug, toc_title, heading, icon_key, clauses, table_data, sort_order, is_active
       FROM public.terms_sections
       WHERE document_id = $1 AND is_active = TRUE
       ORDER BY sort_order ASC, id ASC`,
      [docRow.id]
    );

    return res.json({
      success: true,
      document: formatTermsDocument(docRow, { publicOnly: true }),
      sections: sectionRows.map((row) => formatTermsSection(row, { publicOnly: true })),
    });
  } catch (err) {
    if (err?.code === '42P01') {
      return res.json({
        success: true,
        document: null,
        sections: [],
      });
    }
    console.error('Failed to fetch public Terms & Conditions:', err);
    return res.status(500).json({
      success: false,
      message: 'Failed to load Terms & Conditions.',
    });
  }
};
