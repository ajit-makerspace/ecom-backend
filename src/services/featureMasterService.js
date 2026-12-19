import db from '../config/db.js';
import {
  sanitizeImageList,
  toStorefrontSummaryDto,
} from '../utils/storefrontDto.js';

export const VALID_FEATURE_SECTIONS = new Set([
  'FEATURED',
  'NEW_RELEASE',
  'TOP_RATED',
  'SPECIAL_OFFER',
]);

export const VALID_FEATURE_SORTS = new Set([
  'DISCOUNT_DESC',
  'PRICE_ASC',
  'PRICE_DESC',
  'NEWEST',
  'RATING_DESC',
]);

const SORT_ORDER_SQL = {
  DISCOUNT_DESC:
    'CASE WHEN COALESCE(p.old_price, 0) > p.price THEN (p.old_price - p.price) ELSE 0 END DESC, p.is_featured DESC, p.id DESC',
  PRICE_ASC: 'p.price ASC, p.id DESC',
  PRICE_DESC: 'p.price DESC, p.id DESC',
  NEWEST: 'p.id DESC',
  RATING_DESC: 'rating DESC, "reviewsCount" DESC, p.id DESC',
};

function parsePositiveIntArray(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const num = Number(item);
    if (Number.isInteger(num) && num > 0 && !seen.has(num)) {
      seen.add(num);
      out.push(num);
    }
  }
  return out;
}

export function validateFeatureRulePayload(sectionKeyRaw, body = {}) {
  const sectionKey = String(sectionKeyRaw || '')
    .trim()
    .toUpperCase();
  if (!VALID_FEATURE_SECTIONS.has(sectionKey)) {
    return {
      error: `Invalid sectionKey. Must be one of: ${Array.from(VALID_FEATURE_SECTIONS).join(', ')}.`,
    };
  }

  const ruleName = String(body.ruleName ?? body.rule_name ?? '')
    .trim()
    .slice(0, 150);
  if (!ruleName) {
    return { error: 'Rule name is required.' };
  }

  const isSpecialOffer = sectionKey === 'SPECIAL_OFFER';

  let displayTitle = null;
  if (isSpecialOffer) {
    const rawDisplayTitle = body.displayTitle ?? body.display_title;
    if (rawDisplayTitle !== undefined && rawDisplayTitle !== null) {
      const normalized = String(rawDisplayTitle).replace(/\s+/g, ' ').trim();
      if (normalized.length > 40) {
        return { error: 'Card heading must be 40 characters or fewer.' };
      }
      displayTitle = normalized || null;
    }
  }

  let categoryId = null;
  let brandIds = [];
  let minPrice = null;
  let maxPrice = null;
  let maxItems = isSpecialOffer ? 1 : 8;
  let sortByRaw = 'DISCOUNT_DESC';

  if (!isSpecialOffer) {
    if (
      body.categoryId !== undefined &&
      body.categoryId !== null &&
      body.categoryId !== '' &&
      body.categoryId !== 'ALL'
    ) {
      const parsedCat = Number(body.categoryId);
      if (!Number.isInteger(parsedCat) || parsedCat <= 0) {
        return { error: 'Invalid categoryId.' };
      }
      categoryId = parsedCat;
    }

    brandIds = parsePositiveIntArray(body.brandIds ?? body.brand_ids ?? []);

    if (body.minPrice !== undefined && body.minPrice !== null && body.minPrice !== '') {
      const parsedMin = Number(body.minPrice);
      if (!Number.isFinite(parsedMin) || parsedMin < 0) {
        return { error: 'Minimum price must be 0 or greater.' };
      }
      minPrice = Number(parsedMin.toFixed(2));
    }

    if (body.maxPrice !== undefined && body.maxPrice !== null && body.maxPrice !== '') {
      const parsedMax = Number(body.maxPrice);
      if (!Number.isFinite(parsedMax) || parsedMax < 0) {
        return { error: 'Maximum price must be 0 or greater.' };
      }
      maxPrice = Number(parsedMax.toFixed(2));
    }

    if (minPrice !== null && maxPrice !== null && minPrice > maxPrice) {
      return { error: 'Minimum price cannot exceed maximum price.' };
    }

    const rawMaxItems = body.maxItems ?? body.max_items ?? 8;
    const parsedMaxItems = parseInt(rawMaxItems, 10);
    maxItems = Number.isFinite(parsedMaxItems)
      ? Math.min(Math.max(parsedMaxItems, 1), 24)
      : 8;

    sortByRaw = String(body.sortBy ?? body.sort_by ?? 'DISCOUNT_DESC')
      .trim()
      .toUpperCase();
    if (!VALID_FEATURE_SORTS.has(sortByRaw)) {
      return { error: 'Invalid sortBy option.' };
    }
  }

  let featuredProductId = null;
  if (isSpecialOffer) {
    const rawFeaturedProductId = body.featuredProductId ?? body.featured_product_id;
    if (
      rawFeaturedProductId !== undefined &&
      rawFeaturedProductId !== null &&
      rawFeaturedProductId !== ''
    ) {
      const parsedProdId = Number(rawFeaturedProductId);
      if (!Number.isInteger(parsedProdId) || parsedProdId <= 0) {
        return { error: 'Invalid featuredProductId.' };
      }
      featuredProductId = parsedProdId;
    }

    if (!featuredProductId) {
      return { error: 'Please select a product for the Special Offer spotlight.' };
    }
  }

  let offerEndsAt = null;
  if (isSpecialOffer) {
    const rawOfferEndsAt = body.offerEndsAt ?? body.offer_ends_at;
    if (rawOfferEndsAt !== undefined && rawOfferEndsAt !== null && String(rawOfferEndsAt).trim() !== '') {
      const parsedDate = new Date(rawOfferEndsAt);
      if (Number.isNaN(parsedDate.getTime())) {
        return { error: 'Invalid offer end date/time.' };
      }
      offerEndsAt = parsedDate.toISOString();
    }
  }

  return {
    error: null,
    data: {
      sectionKey,
      ruleName,
      displayTitle,
      categoryId,
      brandIds,
      featuredProductId,
      offerEndsAt,
      minPrice,
      maxPrice,
      maxItems,
      sortBy: sortByRaw,
      requireInStock: body.requireInStock !== undefined ? Boolean(body.requireInStock) : true,
      requireImage: isSpecialOffer
        ? false
        : body.requireImage !== undefined
          ? Boolean(body.requireImage)
          : true,
      isActive: body.isActive !== undefined ? Boolean(body.isActive) : true,
    },
  };
}

function formatRuleRow(row) {
  return {
    id: row.id,
    sectionKey: row.section_key,
    ruleName: row.rule_name,
    displayTitle: row.display_title ? String(row.display_title).trim() : null,
    categoryId: row.category_id ?? null,
    featuredProductId:
      row.featured_product_id !== null && row.featured_product_id !== undefined
        ? Number(row.featured_product_id)
        : null,
    offerEndsAt: row.offer_ends_at ? new Date(row.offer_ends_at).toISOString() : null,
    brandIds: Array.isArray(row.brand_ids)
      ? row.brand_ids.map(Number).filter(Number.isInteger)
      : [],
    brandNames: Array.isArray(row.brand_names) ? row.brand_names.filter(Boolean) : [],
    minPrice: row.min_price !== null && row.min_price !== undefined ? Number(row.min_price) : null,
    maxPrice: row.max_price !== null && row.max_price !== undefined ? Number(row.max_price) : null,
    maxItems: Number(row.max_items ?? 8),
    sortBy: row.sort_by || 'DISCOUNT_DESC',
    requireInStock: Boolean(row.require_in_stock),
    requireImage: Boolean(row.require_image),
    isActive: Boolean(row.is_active),
    updatedAt: row.updated_at,
  };
}

export async function listFeatureRules({ activeOnly = false } = {}) {
  try {
    const { rows } = await db.query(
      `
      SELECT
        fsm.*,
        COALESCE(
          ARRAY_AGG(fsbm.brand_id ORDER BY fsbm.sort_order ASC, fsbm.brand_id ASC)
          FILTER (WHERE fsbm.brand_id IS NOT NULL),
          '{}'::int[]
        ) AS brand_ids,
        COALESCE(
          ARRAY_AGG(bl.name ORDER BY fsbm.sort_order ASC, fsbm.brand_id ASC)
          FILTER (WHERE bl.name IS NOT NULL),
          '{}'::text[]
        ) AS brand_names
      FROM public.feature_section_masters fsm
      LEFT JOIN public.feature_section_brand_map fsbm ON fsbm.rule_id = fsm.id
      LEFT JOIN public.brand_logos bl ON bl.id = fsbm.brand_id
      ${activeOnly ? 'WHERE fsm.is_active = TRUE' : ''}
      GROUP BY fsm.id
      ORDER BY fsm.id ASC
      `
    );

    return { tableExists: true, rules: rows.map(formatRuleRow) };
  } catch (err) {
    if (err?.code === '42P01') {
      return { tableExists: false, rules: [] };
    }
    throw err;
  }
}

export async function queryProductsForFeatureRule(rule, { includeGalleryImages = false } = {}) {
  const params = [];
  const clauses = ['p.status = 1'];
  const add = (val) => {
    params.push(val);
    return `$${params.length}`;
  };

  if (rule.featuredProductId) {
    clauses.push(`p.id = ${add(rule.featuredProductId)}`);
    if (rule.requireInStock) {
      clauses.push('COALESCE(p.stock, 0) > 0');
    }
  } else {
    if (rule.requireInStock) {
      clauses.push('COALESCE(p.stock, 0) > 0');
    }

    if (rule.requireImage) {
      clauses.push(
        "COALESCE(TRIM(p.image_url), '') <> '' AND LOWER(TRIM(p.image_url)) NOT LIKE '%.pdf'"
      );
    }

    if (rule.categoryId) {
      clauses.push(`p.category_id = ${add(rule.categoryId)}`);
    }

    if (Array.isArray(rule.brandIds) && rule.brandIds.length > 0) {
      clauses.push(`p.brand_id = ANY(${add(rule.brandIds)}::int[])`);
    }

    if (rule.minPrice !== null && rule.minPrice !== undefined) {
      clauses.push(`p.price >= ${add(rule.minPrice)}`);
    }

    if (rule.maxPrice !== null && rule.maxPrice !== undefined) {
      clauses.push(`p.price <= ${add(rule.maxPrice)}`);
    }
  }

  const limit = Math.min(Math.max(parseInt(rule.maxItems, 10) || 8, 1), 24);
  const limitParam = add(limit);
  const orderSql = SORT_ORDER_SQL[rule.sortBy] || SORT_ORDER_SQL.DISCOUNT_DESC;

  const queryText = `
    SELECT
      p.id,
      p.name,
      p.slug,
      p.sku,
      c.name AS "categoryName",
      c.slug AS "categorySlug",
      sc.name AS "subCategoryName",
      m.name AS "moduleName",
      bl.name AS brand,
      bl.logo_url AS "brandLogoUrl",
      p.price,
      p.old_price AS "oldPrice",
      p.stock,
      COALESCE(
        (SELECT ROUND(AVG(pr.rating), 1) FROM product_reviews pr WHERE pr.product_id = p.id AND pr.status = 1),
        0.0
      ) AS rating,
      COALESCE(
        (SELECT COUNT(*)::int FROM product_reviews pr WHERE pr.product_id = p.id AND pr.status = 1),
        0
      ) AS "reviewsCount",
      p.is_featured AS "isFeatured",
      p.is_new AS "isNew",
      p.badge,
      p.is_kit AS "isKit",
      p.image_url AS "image",
      ${includeGalleryImages ? 'p.images AS "images",' : ''}
      COALESCE(p.returnable, 1)::int AS returnable
    FROM products p
    JOIN categories c ON p.category_id = c.id AND c.status = 1
    LEFT JOIN subcategories sc ON p.sub_category_id = sc.id AND sc.status = 1
    LEFT JOIN modules m ON p.module_id = m.id AND m.status = 1
    LEFT JOIN public.brand_logos bl ON p.brand_id = bl.id
    WHERE ${clauses.join(' AND ')}
    ORDER BY ${orderSql}
    LIMIT ${limitParam}
  `;

  const { rows } = await db.query(queryText, params);
  return rows.map((row) => {
    const dto = toStorefrontSummaryDto(row);
    if (includeGalleryImages) {
      dto.images = sanitizeImageList(row.images, row.image);
    }
    return dto;
  });
}

export async function getPublicHomeFeatureSections() {
  const { tableExists, rules } = await listFeatureRules({ activeOnly: true });
  const serverNow = new Date().toISOString();

  if (!tableExists || rules.length === 0) {
    return { tableExists, serverNow, sections: {} };
  }

  const nowMs = Date.now();
  const resolvedEntries = await Promise.all(
    rules.map(async (rule) => {
      if (rule.sectionKey === 'SPECIAL_OFFER') {
        const endsAtMs = rule.offerEndsAt ? Date.parse(rule.offerEndsAt) : null;
        const isExpired = endsAtMs !== null && endsAtMs <= nowMs;

        // When timed Special Offer expires, fall back cleanly to previous default without timer
        if (isExpired) {
          return [
            rule.sectionKey,
            {
              displayTitle: null,
              sortBy: rule.sortBy,
              maxItems: 1,
              offerEndsAt: null,
              expired: true,
              serverNow,
              products: [],
            },
          ];
        }

        const products = await queryProductsForFeatureRule(rule, {
          includeGalleryImages: true,
        });

        return [
          rule.sectionKey,
          {
            displayTitle: rule.displayTitle || null,
            sortBy: rule.sortBy,
            maxItems: 1,
            offerEndsAt: rule.offerEndsAt || null,
            expired: false,
            serverNow,
            products: products.slice(0, 1),
          },
        ];
      }

      const products = await queryProductsForFeatureRule(rule, {
        includeGalleryImages: false,
      });
      return [
        rule.sectionKey,
        {
          ruleName: rule.ruleName,
          sortBy: rule.sortBy,
          maxItems: rule.maxItems,
          products,
        },
      ];
    })
  );

  return {
    tableExists: true,
    serverNow,
    sections: Object.fromEntries(resolvedEntries),
  };
}
