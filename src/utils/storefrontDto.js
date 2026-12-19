/**
 * Storefront DTO & Pagination Guards
 * Prevents over-fetching and strips internal schema fields, raw inventory counts,
 * and foreign key IDs from public catalog responses.
 */

export const STOREFRONT_DEFAULT_LIMIT = 36;
export const STOREFRONT_MAX_LIMIT = 48;
export const STOREFRONT_MAX_ORDER_QTY = 30;

export function resolveStorefrontPagination(query = {}, defaultLimit = STOREFRONT_DEFAULT_LIMIT) {
  const safeDefault = Math.min(
    Math.max(parseInt(defaultLimit, 10) || STOREFRONT_DEFAULT_LIMIT, 1),
    STOREFRONT_MAX_LIMIT
  );
  const parsedLimit = parseInt(query.limit, 10);
  const limit =
    Number.isFinite(parsedLimit) && parsedLimit > 0
      ? Math.min(parsedLimit, STOREFRONT_MAX_LIMIT)
      : safeDefault;

  const parsedOffset = parseInt(query.offset, 10);
  const offset = Number.isFinite(parsedOffset) && parsedOffset >= 0 ? parsedOffset : 0;

  return { limit, offset };
}

export function buildStockFlags(rawStock) {
  const numericStock = Number(rawStock ?? 0);
  const inStock = Number.isFinite(numericStock) ? numericStock > 0 : false;
  return {
    inStock,
    stockStatus: inStock ? 'in_stock' : 'out_of_stock',
    maxOrderQty: STOREFRONT_MAX_ORDER_QTY,
  };
}

export function sanitizeImageList(rawImages, fallbackImage) {
  let list = [];
  if (Array.isArray(rawImages)) {
    list = rawImages.filter((item) => typeof item === 'string' && item.trim() !== '');
  } else if (typeof rawImages === 'string' && rawImages.trim() !== '') {
    try {
      const parsed = JSON.parse(rawImages);
      if (Array.isArray(parsed)) {
        list = parsed.filter((item) => typeof item === 'string' && item.trim() !== '');
      }
    } catch {
      list = [];
    }
  }
  if (list.length === 0 && fallbackImage) {
    list = [fallbackImage];
  }
  return list;
}

export function toStorefrontSummaryDto(row) {
  if (!row) return null;
  const stockFlags = buildStockFlags(row.stock);
  const image = row.image || row.image_url || '/placeholder.jpg';

  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    sku: row.sku,
    categoryName: row.categoryName ?? row.category_name ?? null,
    categorySlug: row.categorySlug ?? row.category_slug ?? null,
    subCategoryName: row.subCategoryName ?? row.sub_category_name ?? null,
    moduleName: row.moduleName ?? row.module_name ?? null,
    brand: row.brand ?? null,
    brandLogoUrl: row.brandLogoUrl ?? row.brand_logo_url ?? null,
    price: parseFloat(row.price || 0),
    oldPrice: row.oldPrice ?? row.old_price ? parseFloat(row.oldPrice ?? row.old_price) : null,
    ...stockFlags,
    rating: parseFloat(row.rating || 0),
    reviewsCount: parseInt(row.reviewsCount ?? row.reviews_count ?? 0, 10),
    isFeatured: Boolean(row.isFeatured ?? row.is_featured),
    isNew: Boolean(row.isNew ?? row.is_new),
    badge: row.badge ?? null,
    isKit: Boolean(row.isKit ?? row.is_kit),
    returnable: row.returnable !== undefined && row.returnable !== null ? Number(row.returnable) : 1,
    image,
    images: image ? [image] : [],
  };
}

export function toStorefrontProductDto(row, { includeDetails = true } = {}) {
  if (!row) return null;
  const stockFlags = buildStockFlags(row.stock);
  const image = row.image || row.image_url || '/placeholder.jpg';
  const images = sanitizeImageList(row.images, row.image || row.image_url);

  const dto = {
    id: row.id,
    name: row.name,
    slug: row.slug,
    sku: row.sku,
    categoryName: row.categoryName ?? row.category_name ?? null,
    categorySlug: row.categorySlug ?? row.category_slug ?? null,
    subCategoryName: row.subCategoryName ?? row.sub_category_name ?? null,
    moduleName: row.moduleName ?? row.module_name ?? null,
    brand: row.brand ?? null,
    brandLogoUrl: row.brandLogoUrl ?? row.brand_logo_url ?? null,
    price: parseFloat(row.price || 0),
    oldPrice: row.oldPrice ?? row.old_price ? parseFloat(row.oldPrice ?? row.old_price) : null,
    ...stockFlags,
    rating: parseFloat(row.rating || 0),
    reviewsCount: parseInt(row.reviewsCount ?? row.reviews_count ?? 0, 10),
    isFeatured: Boolean(row.isFeatured ?? row.is_featured),
    isNew: Boolean(row.isNew ?? row.is_new),
    badge: row.badge ?? null,
    isKit: Boolean(row.isKit ?? row.is_kit),
    kitDiscountPercentage:
      row.kitDiscountPercentage !== undefined && row.kitDiscountPercentage !== null
        ? parseFloat(row.kitDiscountPercentage)
        : row.kit_discount_percentage !== undefined && row.kit_discount_percentage !== null
          ? parseFloat(row.kit_discount_percentage)
          : 0,
    componentsCount:
      row.componentsCount !== undefined ? parseInt(row.componentsCount || 0, 10) : undefined,
    image,
    images,
    returnable: row.returnable !== undefined && row.returnable !== null ? Number(row.returnable) : 1,
  };

  if (dto.componentsCount === undefined) {
    delete dto.componentsCount;
  }

  if (includeDetails) {
    dto.description = row.description ?? '';
    dto.specifications =
      typeof row.specifications === 'object' && row.specifications !== null ? row.specifications : {};
    if (row.weight !== undefined && row.weight !== null) {
      dto.weight = row.weight;
    }
  }

  return dto;
}
