import db from '../../config/db.js';
import {
  listFeatureRules,
  queryProductsForFeatureRule,
  validateFeatureRulePayload,
  VALID_FEATURE_SECTIONS,
} from '../../services/featureMasterService.js';

function handleDbError(res, err, fallbackMessage) {
  console.error('[FeatureMasterController]', err);
  if (err?.code === '42P01') {
    return res.status(503).json({
      success: false,
      code: 'TABLE_NOT_FOUND',
      message: 'Required feature master tables do not exist yet.',
    });
  }
  if (err?.code === '23503') {
    return res.status(400).json({
      success: false,
      message: 'One or more selected product, brand, or category IDs do not exist.',
    });
  }
  return res.status(500).json({
    success: false,
    message: fallbackMessage,
  });
}

/**
 * GET /api/admin/feature-masters
 */
export const getFeatureMasters = async (_req, res) => {
  try {
    const { tableExists, rules } = await listFeatureRules();
    return res.json({
      success: true,
      tableExists,
      rules,
    });
  } catch (err) {
    return handleDbError(res, err, 'Failed to load feature master rules.');
  }
};

/**
 * POST /api/admin/feature-masters/preview
 */
export const previewFeatureMaster = async (req, res) => {
  try {
    const sectionKey = req.body?.sectionKey || 'FEATURED';
    const { error, data } = validateFeatureRulePayload(sectionKey, {
      ...req.body,
      ruleName: req.body?.ruleName || `${sectionKey} Preview`,
    });

    if (error) {
      return res.status(400).json({ success: false, message: error });
    }

    const products = await queryProductsForFeatureRule(data, {
      includeGalleryImages: data.sectionKey === 'SPECIAL_OFFER',
    });

    return res.json({
      success: true,
      count: products.length,
      products,
    });
  } catch (err) {
    return handleDbError(res, err, 'Failed to preview feature rule.');
  }
};

/**
 * PUT /api/admin/feature-masters/:sectionKey
 */
export const upsertFeatureMaster = async (req, res) => {
  const { error, data } = validateFeatureRulePayload(
    req.params.sectionKey,
    req.body
  );
  if (error) {
    return res.status(400).json({ success: false, message: error });
  }

  const adminId = req.user?.adminId || req.user?.id || null;
  const client = await db.pool.connect();

  try {
    await client.query('BEGIN');

    const upsertRes = await client.query(
      `
      INSERT INTO public.feature_section_masters (
        section_key,
        rule_name,
        display_title,
        category_id,
        featured_product_id,
        offer_ends_at,
        min_price,
        max_price,
        max_items,
        sort_by,
        require_in_stock,
        require_image,
        is_active,
        created_by,
        updated_by
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $14)
      ON CONFLICT (section_key) DO UPDATE SET
        rule_name = EXCLUDED.rule_name,
        display_title = EXCLUDED.display_title,
        category_id = EXCLUDED.category_id,
        featured_product_id = EXCLUDED.featured_product_id,
        offer_ends_at = EXCLUDED.offer_ends_at,
        min_price = EXCLUDED.min_price,
        max_price = EXCLUDED.max_price,
        max_items = EXCLUDED.max_items,
        sort_by = EXCLUDED.sort_by,
        require_in_stock = EXCLUDED.require_in_stock,
        require_image = EXCLUDED.require_image,
        is_active = EXCLUDED.is_active,
        updated_by = EXCLUDED.updated_by,
        updated_at = NOW()
      RETURNING id
      `,
      [
        data.sectionKey,
        data.ruleName,
        data.displayTitle,
        data.categoryId,
        data.featuredProductId,
        data.offerEndsAt,
        data.minPrice,
        data.maxPrice,
        data.maxItems,
        data.sortBy,
        data.requireInStock,
        data.requireImage,
        data.isActive,
        adminId,
      ]
    );

    const ruleId = upsertRes.rows[0].id;

    await client.query(
      'DELETE FROM public.feature_section_brand_map WHERE rule_id = $1',
      [ruleId]
    );

    if (data.brandIds.length > 0) {
      await client.query(
        `
        INSERT INTO public.feature_section_brand_map (rule_id, brand_id, sort_order)
        SELECT $1, brand_id, ord - 1
        FROM UNNEST($2::int[]) WITH ORDINALITY AS t(brand_id, ord)
        `,
        [ruleId, data.brandIds]
      );
    }

    await client.query('COMMIT');

    const { rules } = await listFeatureRules();
    const savedRule = rules.find((r) => r.sectionKey === data.sectionKey) || null;

    return res.json({
      success: true,
      message: `${data.sectionKey} rule saved successfully.`,
      rule: savedRule,
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    return handleDbError(res, err, 'Failed to save feature master rule.');
  } finally {
    client.release();
  }
};

/**
 * DELETE /api/admin/feature-masters/:sectionKey
 */
export const deleteFeatureMaster = async (req, res) => {
  try {
    const sectionKey = String(req.params.sectionKey || '')
      .trim()
      .toUpperCase();
    if (!VALID_FEATURE_SECTIONS.has(sectionKey)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid sectionKey.',
      });
    }

    const { rows } = await db.query(
      'DELETE FROM public.feature_section_masters WHERE section_key = $1 RETURNING id',
      [sectionKey]
    );

    if (rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Feature rule not found for this section.',
      });
    }

    return res.json({
      success: true,
      message: `${sectionKey} rule deleted. Storefront will fall back to default catalog sorting.`,
    });
  } catch (err) {
    return handleDbError(res, err, 'Failed to delete feature master rule.');
  }
};
