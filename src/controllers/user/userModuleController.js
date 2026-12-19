import db from '../../config/db.js';
import { resolveStorefrontPagination, toStorefrontProductDto } from '../../utils/storefrontDto.js';


// export const getProductsAsPerModule = async (req, res) => {
//   try {
//     const { moduleId } = req.params;
//        if (!Number.isInteger(Number(moduleId))) {
//      return res.status(400).json({ success: false, message: "Invalid module id" });
//    }
//     const limit = Math.min(Number(req.query.limit) || 8, 50);

//     const moduleRes = await db.query(
//       `SELECT id, name, image_url AS "imageUrl"
//          FROM modules
//         WHERE id = $1`,
//       [moduleId]
//     );

//     if (moduleRes.rows.length === 0) {
//       return res
//         .status(404)
//         .json({ success: false, message: "Module not found" });
//     }

//     const productsRes = await db.query(
//       `SELECT p.*
//          FROM products p
//          JOIN categories c ON c.id = p.category_id
//         WHERE c.module_id = $1 
//         ORDER BY p.is_featured DESC, p.id DESC
//         LIMIT $2`,
//       [moduleId, limit]
//     );

//     return res.json({
//       success: true,
//       module: moduleRes.rows[0],
//       products: productsRes.rows,
//     });
//   } catch (err) {
//     console.error("getProductsAsPerModule error:", err);
//     return res
//       .status(500)
//       .json({ success: false, message: "Server error" });
//   }
// };



// export const getProductsAsPerModule = async (req, res) => {
//   try {
//     const { moduleId } = req.params;
//     const { is_kit } = req.query;

//     if (!Number.isInteger(Number(moduleId))) {
//       return res.status(400).json({
//         success: false,
//         message: "Invalid module id",
//       });
//     }

//     const limit = Math.min(Number(req.query.limit) || 8, 50);

//     const moduleRes = await db.query(
//       `SELECT id, name, image_url AS "imageUrl"
//        FROM modules
//        WHERE id = $1`,
//       [moduleId]
//     );

//     if (moduleRes.rows.length === 0) {
//       return res.status(404).json({
//         success: false,
//         message: "Module not found",
//       });
//     }

//     let productsQuery = `
//       SELECT p.*
//       FROM products p
//       JOIN categories c ON c.id = p.category_id
//       WHERE c.module_id = $1
//     `;

//     const params = [moduleId];

//     // Optional filter by kit or single product
//     if (is_kit === "true") {
//       productsQuery += " AND p.is_kit = true";
//     } else if (is_kit === "false") {
//       productsQuery += " AND p.is_kit = false";
//     }

//     productsQuery += `
//       ORDER BY p.is_featured DESC, p.id DESC
//       LIMIT $2
//     `;

//     params.push(limit);

//     const productsRes = await db.query(productsQuery, params);

//     return res.json({
//       success: true,
//       module: moduleRes.rows[0],
//       products: productsRes.rows,
//     });
//   } catch (err) {
//     console.error("getProductsAsPerModule error:", err);
//     return res.status(500).json({
//       success: false,
//       message: "Server error",
//     });
//   }
// };


export const getUserModules = async (req, res) => {
  try {
    const minKits = parseInt(req.query.min_kits, 10) || (req.query.has_kits === 'true' ? 1 : 0);
    const limit = parseInt(req.query.limit, 10) || null;

    let query = `
      SELECT m.id, m.name, m.slug, m.image_url AS "imageUrl"
      FROM modules m
      WHERE m.status = 1
    `;
    const params = [];

    if (minKits > 0) {
      params.push(minKits);
      query += ` AND (
        SELECT COUNT(*) FROM products p 
        WHERE p.module_id = m.id AND p.is_kit = true AND p.status = 1
      ) >= $${params.length}`;
    }

    query += ` ORDER BY m.id ASC`;

    if (limit && limit > 0) {
      params.push(limit);
      query += ` LIMIT $${params.length}`;
    }

    const result = await db.query(query, params);
    return res.json({
      success: true,
      modules: result.rows,
    });
  } catch (err) {
    console.error("getModules error:", err);
    return res
      .status(500)
      .json({ success: false, message: "Server error" });
  }
};

// updated code

// export const getProductsAsPerModule = async (req, res) => {
//   try {
//     const { categoryId } = req.params;
//     const { is_kit } = req.query;

//     if (!Number.isInteger(Number(categoryId))) {
//       return res.status(400).json({
//         success: false,
//         message: "Invalid category id",
//       });
//     }

//     const limit = Math.min(Number(req.query.limit) || 8, 50);

//     const categoryRes = await db.query(
//       `SELECT id, name
//        FROM categories
//        WHERE id = $1`,
//       [categoryId]
//     );

//     if (categoryRes.rows.length === 0) {
//       return res.status(404).json({
//         success: false,
//         message: "Category not found",
//       });
//     }

//     let productsQuery = `
//       SELECT p.*
//       FROM products p
//       WHERE p.category_id = $1
//     `;

//     const params = [categoryId];


//     if (is_kit === "true") {
//       productsQuery += " AND p.is_kit = true";
//     } else if (is_kit === "false") {
//       productsQuery += " AND p.is_kit = false";
//     }

//     productsQuery += `
//       ORDER BY p.is_featured DESC, p.id DESC
//       LIMIT $2
//     `;

//     params.push(limit);

//     const productsRes = await db.query(productsQuery, params);

//     return res.json({
//       success: true,
//       module: categoryRes.rows[0],
//       products: productsRes.rows,
//     });
//   } catch (err) {
//     console.error("getProductsAsPerModule error:", err);
//     return res.status(500).json({
//       success: false,
//       message: "Server error",
//     });
//   }
// };
export const getProductsAsPerModule = async (req, res) => {
  try {
    const { moduleId } = req.params;
    const { is_kit } = req.query;

    if (!Number.isInteger(Number(moduleId)) || Number(moduleId) <= 0) {
      return res.status(400).json({
        success: false,
        message: "Invalid module id",
      });
    }

    const { limit } = resolveStorefrontPagination(req.query, 8);

    let productsQuery = `
      SELECT
        p.id, p.name, p.slug, p.sku,
        c.name AS "categoryName", c.slug AS "categorySlug",
        sc.name AS "subCategoryName",
        m.name AS "moduleName",
        bl.name AS brand, bl.logo_url AS "brandLogoUrl",
        p.price, p.old_price AS "oldPrice", p.stock,
        COALESCE((SELECT ROUND(AVG(pr.rating), 1) FROM product_reviews pr WHERE pr.product_id = p.id AND pr.status = 1), 0.0) AS rating,
        COALESCE((SELECT COUNT(*)::int FROM product_reviews pr WHERE pr.product_id = p.id AND pr.status = 1), 0) AS "reviewsCount",
        p.is_featured AS "isFeatured", p.is_new AS "isNew", p.badge,
        p.is_kit AS "isKit", p.specifications,
        p.kit_discount_percentage AS "kitDiscountPercentage",
        p.image_url AS "image", p.images AS "images",
        COALESCE(p.returnable, 1)::int AS returnable,
        p.description
      FROM products p
      LEFT JOIN categories c ON p.category_id = c.id
      LEFT JOIN subcategories sc ON p.sub_category_id = sc.id
      LEFT JOIN modules m ON p.module_id = m.id
      LEFT JOIN public.brand_logos bl ON p.brand_id = bl.id
      WHERE p.module_id = $1
          AND p.status = 1
    `;

    const params = [Number(moduleId)];

    // Optional filter by kit or single product
    if (is_kit === "true") {
      productsQuery += " AND p.is_kit = true";
    } else if (is_kit === "false") {
      productsQuery += " AND p.is_kit = false";
    }

    productsQuery += `
      ORDER BY p.is_featured DESC, p.id DESC
      LIMIT $2
    `;

    params.push(limit);

    const productsRes = await db.query(productsQuery, params);
    const products = productsRes.rows.map((row) => toStorefrontProductDto(row));

    return res.json({
      success: true,
      moduleId: Number(moduleId),
      products,
    });
  } catch (err) {
    console.error("getProductsAsPerModule error:", err);
    return res.status(500).json({
      success: false,
      message: "Server error",
    });
  }
};


