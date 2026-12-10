import db from '../../config/db.js';

const generateBlogSlug = (mainHeading, id) => {
  const clean = String(mainHeading || '')
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, '')
    .replace(/[\s_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return clean || (id ? `blog-${id}` : 'blog');
};

// Same shape as the admin controller, so the storefront pages can reuse
// the same field names (mainHeading, subHeading, description, ...).
const formatBlog = (row, { includeSections = true } = {}) => {
  const dto = {
    id: String(row.id),
    slug: generateBlogSlug(row.main_heading, row.id),
    mainHeading: row.main_heading,
    subHeading: row.sub_heading,
    lastUpdate: row.last_update,
    readingTime: row.reading_time,
    description: row.description,
    imageUrl: row.image_url,
    isActive: row.is_active,
  };
  if (includeSections) {
    // `sections` is a jsonb column: pg already returns it parsed.
    dto.sections = Array.isArray(row.sections) ? row.sections : [];
  }
  return dto;
};

const BLOG_COLUMNS = `
  id,
  main_heading,
  sub_heading,
  last_update,
  reading_time,
  description,
  image_url,
  sections,
  is_active,
  created_at,
  updated_at
`;

/**
 * GET /api/user/blogs
 * Published blogs only, newest first.
 */
export const getUserBlogs = async (req, res, next) => {
  try {
    const result = await db.query(`
      SELECT ${BLOG_COLUMNS}
      FROM blogs
      WHERE is_active = TRUE
      ORDER BY created_at DESC, id DESC
    `);

    return res.status(200).json({
      success: true,
      count: result.rows.length,
      data: result.rows.map((row) => formatBlog(row, { includeSections: false })),
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/user/blogs/:id
 * Fetch a single published blog by numeric ID or main_heading slug.
 * Drafts return 404, same as a missing blog.
 */
export const getUserBlogById = async (req, res, next) => {
  try {
    const rawParam = String(req.params.id || '').trim();
    if (!rawParam) {
      return res.status(400).json({
        success: false,
        message: 'Invalid blog identifier.',
      });
    }

    const fallbackIdMatch = rawParam.match(/^blog-(\d+)$/i);
    const numericId = /^\d+$/.test(rawParam)
      ? rawParam
      : fallbackIdMatch
        ? fallbackIdMatch[1]
        : null;

    let blogRow = null;

    if (numericId) {
      const result = await db.query(
        `
          SELECT ${BLOG_COLUMNS}
          FROM blogs
          WHERE id = $1 AND is_active = TRUE
        `,
        [numericId]
      );
      blogRow = result.rows[0] || null;
    } else {
      const targetSlug = generateBlogSlug(rawParam);
      const rawLower = rawParam.toLowerCase();
      const result = await db.query(
        `
          SELECT ${BLOG_COLUMNS}
          FROM blogs
          WHERE is_active = TRUE
          ORDER BY created_at DESC, id DESC
        `
      );
      blogRow =
        result.rows.find((row) => {
          const rowSlug = generateBlogSlug(row.main_heading, row.id);
          return (
            rowSlug === rawLower ||
            (targetSlug && rowSlug === targetSlug) ||
            String(row.main_heading || '').trim().toLowerCase() === rawLower
          );
        }) || null;
    }

    if (!blogRow) {
      return res.status(404).json({
        success: false,
        message: 'Blog not found.',
      });
    }

    return res.status(200).json({
      success: true,
      data: formatBlog(blogRow),
    });
  } catch (error) {
    next(error);
  }
};