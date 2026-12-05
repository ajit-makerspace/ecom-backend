
import db from '../../config/db.js';

// Get Public Store Products for Customer Browsing
// export const getStoreProducts = async (req, res) => {
//   try {
//     const {
//       category,
//       search,
//       brandId,
//       sort = 'featured',
//       is_kit,
//       limit = 100,
//       offset = 0,
//     } = req.query;

//     let queryText = `
//       SELECT 
//         p.id,
//         p.name,
//         p.slug,
//         p.sku,
//         p.category_id AS "categoryId",
//         c.name AS "categoryName",
//         c.slug AS "categorySlug",
//         p.sub_category_id AS "subCategoryId",
//         p.module_id AS "moduleId",
// m.name AS "moduleName",
//         sc.name AS "subCategoryName",
//         p.brand_id AS "brandId",
//         bl.name AS brand,
//         bl.logo_url AS "brandLogoUrl",
//         p.price,
//         p.old_price AS "oldPrice",
//         p.stock,
//         COALESCE((SELECT ROUND(AVG(pr.rating), 1) FROM product_reviews pr WHERE pr.product_id = p.id AND pr.status = 1), 0.0) AS rating,
//         COALESCE((SELECT COUNT(*)::int FROM product_reviews pr WHERE pr.product_id = p.id AND pr.status = 1), 0) AS "reviewsCount",
//         p.is_featured AS "isFeatured",
//         p.is_new AS "isNew",
//         p.badge,
//         p.is_kit AS "isKit",
//         p.specifications,
//         p.kit_discount_percentage AS "kitDiscountPercentage",
//         (SELECT COUNT(*)::int FROM kit_items ki WHERE ki.kit_id = p.id) AS "componentsCount",
//         p.image_url AS "image",
//         p.images AS "images",
//         p.description,
//         p.created_at AS "createdAt",
//         COUNT(*) OVER()::int AS "totalCount"
//       FROM products p
//       JOIN categories c ON p.category_id = c.id AND c.status = 1
//       LEFT JOIN subcategories sc ON p.sub_category_id = sc.id AND sc.status = 1
//       LEFT JOIN modules m
//   ON p.module_id = m.id
//   AND m.status = 1
//       LEFT JOIN public.brand_logos bl ON p.brand_id = bl.id
//       WHERE p.status = 1
//     `;

//     const params = [];

//     // Filter by Category Slug or ID
//     if (category && category !== 'all') {
//       params.push(category);
//       queryText += ` AND (c.slug = $${params.length} OR c.id::text = $${params.length})`;
//     }

//     // Filter by Kit / Single Product
//     if (is_kit === 'true') {
//       queryText += ' AND p.is_kit = true';
//     } else if (is_kit === 'false') {
//       queryText += ' AND p.is_kit = false';
//     }

//     // Filter by Search Term
//     if (search && search.trim()) {
//       params.push(`%${search.trim().toLowerCase()}%`);
//       queryText += ` AND (
//         LOWER(p.name) LIKE $${params.length} OR 
//         LOWER(p.description) LIKE $${params.length} OR 
//         LOWER(COALESCE(bl.name, '')) LIKE $${params.length} OR
//         LOWER(c.name) LIKE $${params.length}
//       )`;
//     }

//     // Filter by Brand ID
//     if (brandId !== undefined && brandId !== '') {
//       const parsedBrandId = parseInt(brandId, 10);

//       if (Number.isNaN(parsedBrandId) || parsedBrandId <= 0) {
//         return res.status(400).json({
//           success: false,
//           message: 'Invalid brandId.',
//         });
//       }

//       params.push(parsedBrandId);
//       queryText += ` AND p.brand_id = $${params.length}`;
//     }

//     // Sorting
//     if (sort === 'price-low') {
//       queryText += ' ORDER BY p.price ASC';
//     } else if (sort === 'price-high') {
//       queryText += ' ORDER BY p.price DESC';
//     } else if (sort === 'rating') {
//       queryText += ' ORDER BY p.rating DESC, p.reviews_count DESC';
//     } else if (sort === 'newest') {
//       queryText += ' ORDER BY p.id DESC';
//     } else {
//       // Default: featured first, then newest
//       queryText += ' ORDER BY p.is_featured DESC, p.sort_order ASC, p.id DESC';
//     }

//     params.push(parseInt(limit, 10) || 100);
//     queryText += ` LIMIT $${params.length}`;

//     params.push(parseInt(offset, 10) || 0);
//     queryText += ` OFFSET $${params.length}`;

//     const { rows } = await db.query(queryText, params);

//     const products = rows.map((p) => ({
//       ...p,
//       price: parseFloat(p.price || 0),
//       oldPrice: p.oldPrice ? parseFloat(p.oldPrice) : null,
//       rating: parseFloat(p.rating || 0),
//       reviewsCount: parseInt(p.reviewsCount || 0, 10),
//       image: p.image || '/placeholder.jpg',
//       images: Array.isArray(p.images)
//         ? p.images
//         : typeof p.images === 'string'
//           ? JSON.parse(p.images)
//           : p.image
//             ? [p.image]
//             : [],
//       specifications:
//         typeof p.specifications === 'object' && p.specifications !== null
//           ? p.specifications
//           : {},
//     }));

//     const totalCount =
//       rows.length > 0 && rows[0].totalCount
//         ? parseInt(rows[0].totalCount, 10)
//         : 0;

//     return res.json({
//       success: true,
//       totalCount,
//       count: products.length,
//       products,
//     });
//   } catch (err) {
//     console.error('Store Products Controller Error:', err);
//     return res.status(500).json({
//       success: false,
//       message: 'Failed to fetch catalog products.',
//     });
//   }
// };

const parseList = (v) =>
  v == null || v === ''
    ? []
    : String(Array.isArray(v) ? v.join(',') : v)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

const parseIntList = (v) => parseList(v).map(Number).filter(Number.isInteger);

const FROM_SQL = `
  FROM products p
  JOIN categories c ON p.category_id = c.id AND c.status = 1
  LEFT JOIN subcategories sc ON p.sub_category_id = sc.id AND sc.status = 1
  LEFT JOIN modules m ON p.module_id = m.id AND m.status = 1
  LEFT JOIN public.brand_logos bl ON p.brand_id = bl.id
  WHERE p.status = 1
`;

const SORTS = {
  'price-low': 'p.price ASC, p.id DESC',
  'price-asc': 'p.price ASC, p.id DESC',
  'price-high': 'p.price DESC, p.id DESC',
  'price-desc': 'p.price DESC, p.id DESC',
  'name-asc': 'p.name ASC, p.id DESC',
  rating: 'rating DESC, "reviewsCount" DESC, p.id DESC',
  'rating-desc': 'rating DESC, "reviewsCount" DESC, p.id DESC',
  newest: 'p.id DESC',
  featured: 'p.is_featured DESC, p.sort_order ASC, p.id DESC',
};

// Builds the optional filter clauses. `exclude` skips one group (used for facet counts).
function buildFilters(q, exclude = null) {
  const clauses = [];
  const params = [];
  const add = (v) => (params.push(v), `$${params.length}`);

  const categories = parseList(q.category).filter((c) => c !== 'all');
  if (exclude !== 'category' && categories.length) {
    const p = add(categories);
    clauses.push(`(c.slug = ANY(${p}::text[]) OR c.id::text = ANY(${p}::text[]))`);
  }

  if (exclude !== 'module' && q.modules) {
    clauses.push(`p.module_id = ANY(${add(parseIntList(q.modules))}::int[])`);
  }

  // `brands` (list) and legacy `brandId` (single) are merged
  const brandIds = [...parseIntList(q.brands), ...parseIntList(q.brandId)];
  if (exclude !== 'brand' && (q.brands || q.brandId)) {
    clauses.push(`p.brand_id = ANY(${add(brandIds)}::int[])`);
  }

  if (exclude !== 'price') {
    if (q.minPrice !== undefined && q.minPrice !== '' && !Number.isNaN(Number(q.minPrice))) {
      clauses.push(`p.price >= ${add(Number(q.minPrice))}`);
    }
    if (q.maxPrice !== undefined && q.maxPrice !== '' && !Number.isNaN(Number(q.maxPrice))) {
      clauses.push(`p.price <= ${add(Number(q.maxPrice))}`);
    }
  }

  if (q.is_kit === 'true') clauses.push('p.is_kit = true');
  else if (q.is_kit === 'false') clauses.push('p.is_kit = false');

  if (q.search && q.search.trim()) {
    const p = add(`%${q.search.trim().toLowerCase()}%`);
    clauses.push(`(
      LOWER(p.name) LIKE ${p} OR
      LOWER(p.description) LIKE ${p} OR
      LOWER(COALESCE(bl.name, '')) LIKE ${p} OR
      LOWER(c.name) LIKE ${p}
    )`);
  }

  return { sql: clauses.map((c) => ` AND ${c}`).join(''), params };
}

export const getStoreProducts = async (req, res) => {
  try {
    const q = req.query;
    const { sort = 'featured', limit = 100, offset = 0 } = q;

    // Keep the old 400 for a malformed legacy brandId
    if (q.brandId !== undefined && q.brandId !== '') {
      const parsed = parseInt(q.brandId, 10);
      if (Number.isNaN(parsed) || parsed <= 0) {
        return res.status(400).json({ success: false, message: 'Invalid brandId.' });
      }
    }

    const { sql: filterSql, params } = buildFilters(q);
    const orderBy = SORTS[sort] || SORTS.featured;

    const add = (v) => (params.push(v), `$${params.length}`);
    const limitP = add(parseInt(limit, 10) || 100);
    const offsetP = add(parseInt(offset, 10) || 0);

    const queryText = `
      SELECT
        p.id, p.name, p.slug, p.sku,
        p.category_id AS "categoryId", c.name AS "categoryName", c.slug AS "categorySlug",
        p.sub_category_id AS "subCategoryId", sc.name AS "subCategoryName",
        p.module_id AS "moduleId", m.name AS "moduleName",
        p.brand_id AS "brandId", bl.name AS brand, bl.logo_url AS "brandLogoUrl",
        p.price, p.old_price AS "oldPrice", p.stock,
        COALESCE((SELECT ROUND(AVG(pr.rating), 1) FROM product_reviews pr WHERE pr.product_id = p.id AND pr.status = 1), 0.0) AS rating,
        COALESCE((SELECT COUNT(*)::int FROM product_reviews pr WHERE pr.product_id = p.id AND pr.status = 1), 0) AS "reviewsCount",
        p.is_featured AS "isFeatured", p.is_new AS "isNew", p.badge,
        p.is_kit AS "isKit", p.specifications,
        p.kit_discount_percentage AS "kitDiscountPercentage",
        (SELECT COUNT(*)::int FROM kit_items ki WHERE ki.kit_id = p.id) AS "componentsCount",
        p.image_url AS "image", p.images AS "images",
        COALESCE(p.returnable, 1)::int AS returnable,
        p.description, p.created_at AS "createdAt",
        COUNT(*) OVER()::int AS "totalCount"
      ${FROM_SQL}
      ${filterSql}
      ORDER BY ${orderBy}
      LIMIT ${limitP} OFFSET ${offsetP}
    `;

    const { rows } = await db.query(queryText, params);

    const products = rows.map((p) => ({
      ...p,
      price: parseFloat(p.price || 0),
      oldPrice: p.oldPrice ? parseFloat(p.oldPrice) : null,
      rating: parseFloat(p.rating || 0),
      reviewsCount: parseInt(p.reviewsCount || 0, 10),
      returnable: p.returnable !== undefined ? Number(p.returnable) : 1,
      image: p.image || '/placeholder.jpg',
      images: Array.isArray(p.images)
        ? p.images
        : typeof p.images === 'string'
          ? JSON.parse(p.images)
          : p.image ? [p.image] : [],
      specifications:
        typeof p.specifications === 'object' && p.specifications !== null ? p.specifications : {},
    }));

    const totalCount = rows.length > 0 && rows[0].totalCount ? parseInt(rows[0].totalCount, 10) : 0;

    const response = { success: true, totalCount, count: products.length, products };

    // Optional facets: option counts ignore their own group, price ignores price
    if (q.includeFacets === '1' || q.includeFacets === 'true') {
      const facet = (group, select, groupBy, notNull) => {
        const f = buildFilters(q, group);
        return db.query(
          `SELECT ${select}, COUNT(*)::int AS count
           ${FROM_SQL} ${f.sql} ${notNull ? `AND ${notNull} IS NOT NULL` : ''}
           GROUP BY ${groupBy} ORDER BY name`,
          f.params
        );
      };
      const pf = buildFilters(q, 'price');

      const [cats, mods, brands, price] = await Promise.all([
        facet('category', 'c.id, c.name, c.slug', 'c.id, c.name, c.slug'),
        facet('module', 'm.id, m.name', 'm.id, m.name', 'm.id'),
        facet('brand', 'bl.id, bl.name', 'bl.id, bl.name', 'bl.id'),
        db.query(
          `SELECT FLOOR(MIN(p.price))::int AS min, CEIL(MAX(p.price))::int AS max
           ${FROM_SQL} ${pf.sql}`,
          pf.params
        ),
      ]);

      response.facets = {
        categories: cats.rows,
        modules: mods.rows,
        brands: brands.rows,
        price: { min: price.rows[0]?.min ?? 0, max: price.rows[0]?.max ?? 0 },
      };
    }

    return res.json(response);
  } catch (err) {
    console.error('Store Products Controller Error:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch catalog products.' });
  }
};

// Get Single Product Details with Specifications, Kit Breakdown & Related Products
export const getStoreProductById = async (req, res) => {
  try {
    const { id } = req.params;

    const { rows } = await db.query(
      `SELECT 
        p.id,
        p.name,
        p.slug,
        p.sku,
        p.category_id AS "categoryId",
        c.name AS "categoryName",
        c.slug AS "categorySlug",
        p.sub_category_id AS "subCategoryId",
        sc.name AS "subCategoryName",
        p.brand_id AS "brandId",
        bl.name AS brand,
        bl.logo_url AS "brandLogoUrl",
        p.price,
        p.old_price AS "oldPrice",
        p.stock,
        COALESCE((SELECT ROUND(AVG(pr.rating), 1) FROM product_reviews pr WHERE pr.product_id = p.id AND pr.status = 1), 0.0) AS rating,
        COALESCE((SELECT COUNT(*)::int FROM product_reviews pr WHERE pr.product_id = p.id AND pr.status = 1), 0) AS "reviewsCount",
        p.is_featured AS "isFeatured",
        p.is_new AS "isNew",
        p.badge,
        p.is_kit AS "isKit",
        p.specifications,
        p.kit_discount_percentage AS "kitDiscountPercentage",
        p.image_url AS "image",
        p.images AS "images",
        COALESCE(p.returnable, 1)::int AS returnable,
        p.description,
        p.weight,
        p.created_at AS "createdAt"
      FROM products p
      JOIN categories c ON p.category_id = c.id
      LEFT JOIN subcategories sc ON p.sub_category_id = sc.id
      LEFT JOIN public.brand_logos bl ON p.brand_id = bl.id
      WHERE (p.id::text = $1 OR p.slug = $1) AND p.status = 1
      LIMIT 1`,
      [id]
    );

    if (rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Product not found.',
      });
    }

    const prod = rows[0];

    const product = {
      ...prod,
      price: parseFloat(prod.price || 0),
      oldPrice: prod.oldPrice ? parseFloat(prod.oldPrice) : null,
      rating: parseFloat(prod.rating || 0),
      reviewsCount: parseInt(prod.reviewsCount || 0, 10),
      returnable: prod.returnable !== undefined ? Number(prod.returnable) : 1,
      image: prod.image || '/placeholder.jpg',
      images: Array.isArray(prod.images)
        ? prod.images
        : typeof prod.images === 'string'
          ? JSON.parse(prod.images)
          : prod.image
            ? [prod.image]
            : [],
      specifications:
        typeof prod.specifications === 'object' && prod.specifications !== null
          ? prod.specifications
          : {},
      components: [],
      totalComponentPrice: 0,
      savings: 0,
      savingsPercentage: 0,
      kitsIncludingThisProduct: [],
    };

    // If Product is a Kit: Load all constituent items with quantities & specifications
    if (prod.isKit) {
      const compRes = await db.query(
        `SELECT 
          ki.quantity,
          ki.sort_order AS "sortOrder",
          p.id,
          p.name,
          p.slug,
          p.sku,
          p.brand_id AS "brandId",
          bl.name AS brand,
          bl.logo_url AS "brandLogoUrl",
          p.price,
          p.old_price AS "oldPrice",
          p.image_url AS "image",
          p.description,
          p.specifications,
          p.stock
        FROM kit_items ki
        JOIN products p ON ki.product_id = p.id
        LEFT JOIN public.brand_logos bl ON p.brand_id = bl.id
        WHERE ki.kit_id = $1 AND p.status = 1
        ORDER BY ki.sort_order ASC, ki.id ASC`,
        [prod.id]
      );

      const components = compRes.rows.map((c) => ({
        ...c,
        price: parseFloat(c.price || 0),
        oldPrice: c.oldPrice ? parseFloat(c.oldPrice) : null,
        specifications:
          typeof c.specifications === 'object' && c.specifications !== null
            ? c.specifications
            : {},
      }));

      const totalComponentPrice = components.reduce(
        (sum, c) => sum + c.price * c.quantity,
        0
      );

      const savings = Math.max(0, totalComponentPrice - product.price);

      const savingsPercentage =
        totalComponentPrice > 0
          ? Math.round((savings / totalComponentPrice) * 100)
          : 0;

      product.components = components;
      product.totalComponentPrice = parseFloat(totalComponentPrice.toFixed(2));
      product.savings = parseFloat(savings.toFixed(2));
      product.savingsPercentage = savingsPercentage;
    } else {
      // If Single Product: Query which kits include this item for cross-selling
      const kitRes = await db.query(
        `SELECT 
          p.id,
          p.name,
          p.slug,
          p.sku,
          p.brand_id AS "brandId",
          bl.name AS brand,
          bl.logo_url AS "brandLogoUrl",
          p.price,
          p.old_price AS "oldPrice",
          p.image_url AS "image",
          COALESCE((SELECT ROUND(AVG(pr.rating), 1) FROM product_reviews pr WHERE pr.product_id = p.id AND pr.status = 1), 0.0) AS rating,
          COALESCE((SELECT COUNT(*)::int FROM product_reviews pr WHERE pr.product_id = p.id AND pr.status = 1), 0) AS "reviewsCount",
          ki.quantity AS "includedQuantity"
        FROM kit_items ki
        JOIN products p ON ki.kit_id = p.id
        LEFT JOIN public.brand_logos bl ON p.brand_id = bl.id
        WHERE ki.product_id = $1 AND p.status = 1 AND p.is_kit = true
        ORDER BY p.is_featured DESC, p.id DESC`,
        [prod.id]
      );

      product.kitsIncludingThisProduct = kitRes.rows.map((k) => ({
        ...k,
        price: parseFloat(k.price || 0),
        oldPrice: k.oldPrice ? parseFloat(k.oldPrice) : null,
        rating: parseFloat(k.rating || 0),
        reviewsCount: parseInt(k.reviewsCount || 0, 10),
      }));
    }

    // Fetch related products in the same category
    const relRes = await db.query(
      `SELECT 
        p.id,
        p.name,
        p.slug,
        p.sku,
        p.brand_id AS "brandId",
        bl.name AS brand,
        bl.logo_url AS "brandLogoUrl",
        p.price,
        p.old_price AS "oldPrice",
        COALESCE((SELECT ROUND(AVG(pr.rating), 1) FROM product_reviews pr WHERE pr.product_id = p.id AND pr.status = 1), 0.0) AS rating,
        COALESCE((SELECT COUNT(*)::int FROM product_reviews pr WHERE pr.product_id = p.id AND pr.status = 1), 0) AS "reviewsCount",
        p.image_url AS "image",
        p.is_kit AS "isKit",
        c.name AS "categoryName",
        c.slug AS "categorySlug"
       FROM products p
       JOIN categories c ON p.category_id = c.id
       LEFT JOIN public.brand_logos bl ON p.brand_id = bl.id
       WHERE p.category_id = $1 AND p.id != $2 AND p.status = 1
       LIMIT 4`,
      [product.categoryId, product.id]
    );

    const relatedProducts = relRes.rows.map((r) => ({
      ...r,
      price: parseFloat(r.price || 0),
      oldPrice: r.oldPrice ? parseFloat(r.oldPrice) : null,
      rating: parseFloat(r.rating || 0),
      reviewsCount: parseInt(r.reviewsCount || 0, 10),
      image: r.image || '/placeholder.jpg',
    }));

    return res.json({
      success: true,
      product,
      relatedProducts,
    });
  } catch (err) {
    console.error('Store Product Detail Error:', err);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch product details.',
    });
  }
};

// Get All Maker Kits with Component Breakdown & Savings
export const getStoreKits = async (req, res) => {
  try {
    const { rows } = await db.query(`
      SELECT 
        p.id,
        p.name,
        p.slug,
        p.sku,
        p.module_id AS "moduleId",
m.name AS "moduleName",
        p.category_id AS "categoryId",
        c.name AS "categoryName",
        c.slug AS "categorySlug",
        p.brand_id AS "brandId",
        bl.name AS brand,
        bl.logo_url AS "brandLogoUrl",
        p.price,
        p.old_price AS "oldPrice",
        p.stock,
        COALESCE((SELECT ROUND(AVG(pr.rating), 1) FROM product_reviews pr WHERE pr.product_id = p.id AND pr.status = 1), 0.0) AS rating,
        COALESCE((SELECT COUNT(*)::int FROM product_reviews pr WHERE pr.product_id = p.id AND pr.status = 1), 0) AS "reviewsCount",
        p.is_featured AS "isFeatured",
        p.is_kit AS "isKit",
        p.image_url AS "image",
        p.description,
        p.specifications,
        p.created_at AS "createdAt",
        (
          SELECT json_agg(
            json_build_object(
              'id', cp.id,
              'name', cp.name,
              'sku', cp.sku,
              'brandId', cp.brand_id,
              'brand', cbl.name,
              'brandLogoUrl', cbl.logo_url,
              'price', cp.price::numeric,
              'quantity', ki.quantity,
              'image', cp.image_url,
              'specifications', cp.specifications
            ) ORDER BY ki.sort_order ASC
          )
          FROM kit_items ki
          JOIN products cp ON ki.product_id = cp.id
          LEFT JOIN public.brand_logos cbl ON cp.brand_id = cbl.id
          WHERE ki.kit_id = p.id
        ) AS components
      FROM products p
      JOIN categories c ON p.category_id = c.id
      LEFT JOIN modules m ON p.module_id = m.id AND m.status = 1
      LEFT JOIN public.brand_logos bl ON p.brand_id = bl.id
      WHERE p.is_kit = true AND p.status = 1
      ORDER BY p.is_featured DESC, p.sort_order ASC, p.id DESC
    `);

    const kits = rows.map((k) => {
      const components = (k.components || []).map((comp) => ({
        ...comp,
        price: parseFloat(comp.price || 0),
      }));

      const totalComponentPrice = components.reduce(
        (sum, c) => sum + c.price * (c.quantity || 1),
        0
      );

      const kitPrice = parseFloat(k.price || 0);
      const savings = Math.max(0, totalComponentPrice - kitPrice);

      const savingsPercentage =
        totalComponentPrice > 0
          ? Math.round((savings / totalComponentPrice) * 100)
          : 0;

      return {
        ...k,
        price: kitPrice,
        oldPrice: k.oldPrice ? parseFloat(k.oldPrice) : null,
        rating: parseFloat(k.rating || 0),
        reviewsCount: parseInt(k.reviewsCount || 0, 10),
        image: k.image || '/placeholder.jpg',
        specifications:
          typeof k.specifications === 'object' && k.specifications !== null
            ? k.specifications
            : {},
        components,
        componentsCount: components.length,
        totalComponentPrice: parseFloat(totalComponentPrice.toFixed(2)),
        savings: parseFloat(savings.toFixed(2)),
        savingsPercentage,
      };
    });

    return res.json({
      success: true,
      count: kits.length,
      kits,
    });
  } catch (err) {
    console.error('Store Kits Error:', err);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch kits.',
    });
  }
};

// Get Store Categories Hierarchy
export const getStoreCategories = async (req, res) => {
  try {
    const { rows } = await db.query(`
      SELECT 
        c.id,
        c.name,
        c.slug,
        c.code,
        c.description,
        c.image_url AS image,
        (SELECT COUNT(*)::int FROM products p WHERE p.category_id = c.id AND p.status = 1) AS "productCount"
      FROM categories c
      WHERE c.status = 1
       AND EXISTS (
      SELECT 1
      FROM products p
      WHERE p.category_id = c.id
        AND p.status = 1
    )
      ORDER BY c.name ASC
    `);

    return res.json({
      success: true,
      count: rows.length,
      categories: rows,
    });
  } catch (err) {
    console.error('Store Categories Error:', err);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch store categories.',
    });
  }
};

// Live Store Search Autocomplete (products & categories directly from database)
export const searchStoreProducts = async (req, res) => {
  try {
    const rawQuery = (req.query.q || req.query.search || '').trim();
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 6, 1), 20);

    if (!rawQuery) {
      return res.json({
        success: true,
        query: '',
        totalMatches: 0,
        categories: [],
        products: [],
      });
    }

    const searchTerm = `%${rawQuery.toLowerCase()}%`;
    const prefixTerm = `${rawQuery.toLowerCase()}%`;

    // 1. Search products with total count using window function
    const productQuery = `
      SELECT 
        p.id,
        p.name,
        p.slug,
        p.sku,
        p.price,
        p.old_price AS "oldPrice",
        p.image_url AS "image",
        c.name AS "categoryName",
        c.slug AS "categorySlug",
        COALESCE((SELECT ROUND(AVG(pr.rating), 1) FROM product_reviews pr WHERE pr.product_id = p.id AND pr.status = 1), 0.0) AS rating,
        COUNT(*) OVER()::int AS "totalMatches"
      FROM products p
      JOIN categories c ON p.category_id = c.id AND c.status = 1
      LEFT JOIN subcategories sc ON p.sub_category_id = sc.id AND sc.status = 1
      LEFT JOIN public.brand_logos bl ON p.brand_id = bl.id
      WHERE p.status = 1
        AND (
          LOWER(p.name) LIKE $1 OR
          LOWER(COALESCE(p.description, '')) LIKE $1 OR
          LOWER(COALESCE(p.sku, '')) LIKE $1 OR
          LOWER(c.name) LIKE $1 OR
          LOWER(COALESCE(sc.name, '')) LIKE $1 OR
          LOWER(COALESCE(bl.name, '')) LIKE $1
        )
      ORDER BY
        CASE WHEN LOWER(p.name) LIKE $2 THEN 0 ELSE 1 END,
        p.is_featured DESC,
        p.id DESC
      LIMIT $3
    `;

    // 2. Search matching categories
    const categoryQuery = `
      SELECT 
        c.id, 
        c.name, 
        c.slug, 
        COUNT(p.id)::int AS "productCount"
      FROM categories c
      JOIN products p ON p.category_id = c.id AND p.status = 1
      WHERE c.status = 1
        AND (
          LOWER(c.name) LIKE $1 OR
          LOWER(p.name) LIKE $1
        )
      GROUP BY c.id, c.name, c.slug
      ORDER BY 
        CASE WHEN LOWER(c.name) LIKE $1 THEN 0 ELSE 1 END,
        "productCount" DESC
      LIMIT 4
    `;

    const [productResult, categoryResult] = await Promise.all([
      db.query(productQuery, [searchTerm, prefixTerm, limit]),
      db.query(categoryQuery, [searchTerm]),
    ]);

    const totalMatches =
      productResult.rows.length > 0 && productResult.rows[0].totalMatches
        ? parseInt(productResult.rows[0].totalMatches, 10)
        : 0;

    const products = productResult.rows.map((p) => ({
      id: p.id,
      name: p.name,
      slug: p.slug,
      sku: p.sku,
      price: parseFloat(p.price || 0),
      oldPrice: p.oldPrice ? parseFloat(p.oldPrice) : null,
      rating: parseFloat(p.rating || 0),
      image: p.image || '/placeholder.jpg',
      categoryName: p.categoryName,
      categorySlug: p.categorySlug,
    }));

    return res.json({
      success: true,
      query: rawQuery,
      totalMatches,
      categories: categoryResult.rows,
      products,
    });
  } catch (err) {
    console.error('Store Search Controller Error:', err);
    return res.status(500).json({
      success: false,
      message: 'Failed to perform store search.',
    });
  }
};

// Get Public Store Contact Info from Default Active Warehouse Location
export const getStoreContactInfo = async (req, res) => {
  try {
    const { rows } = await db.query(
      `SELECT 
        id,
        name,
        contact_name AS "contactName",
        phone,
        address_line1 AS "addressLine1",
        address_line2 AS "addressLine2",
        city,
        state,
        postal_code AS "postalCode",
        country,
        is_default AS "isDefault"
      FROM public.warehouse_locations
      WHERE is_active = TRUE
      ORDER BY is_default DESC, id ASC
      LIMIT 1`
    );

    if (rows.length === 0) {
      return res.json({
        success: true,
        contact: {
          addressLine1: 'B66, B Block, Sector 65, Noida',
          addressLine2: '',
          city: 'Gautam Budh Nagar',
          state: 'Uttar Pradesh',
          postalCode: '201309',
          country: 'India',
          phone: '1800 120 5900',
          formattedAddress: 'B66, B Block, Sector 65, Noida, Uttar Pradesh, 201309',
        },
      });
    }

    const wh = rows[0];

    const parts = [];
    if (wh.addressLine1) parts.push(wh.addressLine1.trim());
    if (wh.addressLine2) parts.push(wh.addressLine2.trim());

    const a1 = (wh.addressLine1 || '').toLowerCase();
    const c = (wh.city || '').trim();
    const cLower = c.toLowerCase();

    // Avoid duplicate district/city if address line 1 already includes Noida or the city name
    if (c && !a1.includes(cLower) && !(a1.includes('noida') && cLower.includes('gautam budh nagar'))) {
      parts.push(c);
    }

    if (wh.state) parts.push(wh.state.trim());
    if (wh.postalCode) parts.push(wh.postalCode.trim());

    const formattedAddress = parts.join(', ');

    let displayPhone = wh.phone ? String(wh.phone).trim() : '';
    if (!displayPhone || displayPhone.includes('YOUR_WAREHOUSE_PHONE') || displayPhone.length < 5) {
      displayPhone = '1800 120 5900';
    }

    return res.json({
      success: true,
      contact: {
        ...wh,
        phone: displayPhone,
        formattedAddress,
      },
    });
  } catch (err) {
    console.error('Failed to get store contact info from warehouse locations:', err);
    return res.status(500).json({
      success: false,
      message: 'Failed to retrieve store contact information.',
      contact: {
        formattedAddress: 'B66, B Block, Sector 65, Noida, Uttar Pradesh, 201309',
        phone: '1800 120 5900',
      },
    });
  }
};

