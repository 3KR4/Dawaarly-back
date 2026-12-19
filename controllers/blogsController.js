const prisma = require("../lib/prisma");
const cloudinary = require("../utils/cloudinary");
const { pagination } = require("../utils/pagination");
const slugify = require("slugify");
const { getCache, setCache, deleteCachePatterns } = require("../utils/redis");
const { parsePositiveInt } = require("../utils/validators");

const isAdminUser = (user) =>
  Boolean(user && (user.is_super_admin || user.user_type === "ADMIN"));

const invalidateBlogCaches = () => deleteCachePatterns(["blogs:*", "search:*"]);

const normalizeTags = (tags) => {
  if (tags === undefined) return undefined;
  if (tags === null || tags === "") return "";

  if (Array.isArray(tags)) {
    return tags.map((tag) => String(tag).trim()).filter(Boolean).join(",");
  }

  if (typeof tags === "string") {
    try {
      const parsed = JSON.parse(tags);
      if (Array.isArray(parsed)) {
        return parsed.map((tag) => String(tag).trim()).filter(Boolean).join(",");
      }
    } catch {}

    return tags
      .split(",")
      .map((tag) => tag.trim())
      .filter(Boolean)
      .join(",");
  }

  return "";
};

const normalizeContent = (content) => {
  if (content === undefined) return undefined;
  if (content === null || content === "") return JSON.stringify([]);
  if (Array.isArray(content)) return JSON.stringify(content);

  if (typeof content === "string") {
    try {
      const parsed = JSON.parse(content);
      return JSON.stringify(Array.isArray(parsed) ? parsed : []);
    } catch {
      return JSON.stringify([]);
    }
  }

  return JSON.stringify([]);
};

const parseContent = (content) => {
  if (!content) return [];
  if (Array.isArray(content)) return content;

  try {
    const parsed = JSON.parse(content);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

// Text fields: undefined = not sent; otherwise must be a string within limits.
const TEXT_LIMITS = {
  title_en: 191,
  title_ar: 191,
  description_en: 1200,
  description_ar: 1200,
  meta_title_en: 191,
  meta_title_ar: 191,
  meta_desc_en: 191,
  meta_desc_ar: 191,
};

const findInvalidTextField = (body) =>
  Object.entries(TEXT_LIMITS).find(([field, max]) => {
    const value = body[field];
    if (value === undefined || value === null) return false;
    return typeof value !== "string" || value.length > max;
  })?.[0];

const parsePublished = (value) => {
  if (value === undefined) return undefined;
  if (value === true || value === "true" || value === 1 || value === "1") return true;
  if (value === false || value === "false" || value === 0 || value === "0") return false;
  return null;
};

// =============================
// Helper: Resolve Images inside blocks
// =============================
const resolveContentImages = (content, imageMap) => {
  const blocks = parseContent(content);

  return blocks.map((block) => {
    if (block.type === "image") {
      return {
        ...block,
        image: imageMap[block.image_id] || null,
      };
    }
    return block;
  });
};

// 2 queries instead of 3: record the unique reach first, then one UPDATE.
const trackBlogView = async ({ blogId, userId, ip }) => {
  let isNewReach = false;

  try {
    await prisma.BlogReach.create({
      data: {
        blog_id: blogId,
        user_id: userId || null,
        ip_address: userId ? null : ip,
      },
    });
    isNewReach = true;
  } catch (err) {
    // duplicate → خلاص الشخص ده counted قبل كده
  }

  await prisma.Blogs.update({
    where: { id: blogId },
    data: {
      views_count: { increment: 1 },
      ...(isNewReach && { reach_count: { increment: 1 } }),
    },
  });
};

// =============================
// CREATE BLOG
// =============================
exports.createBlog = async (req, res) => {
  try {
    const {
      title_en,
      title_ar,
      description_en,
      description_ar,
      content_en,
      content_ar,
      meta_title_en,
      meta_title_ar,
      meta_desc_en,
      meta_desc_ar,
      tags,
    } = req.body;

    if (!title_en || !description_en) {
      return res.status(400).json({
        message: "English content is required",
      });
    }

    const invalidField = findInvalidTextField(req.body);
    if (invalidField) {
      return res.status(400).json({ message: `Invalid ${invalidField}` });
    }

    let slug = slugify(title_en, { lower: true, strict: true }) || `blog-${Date.now()}`;

    const exists = await prisma.Blogs.findFirst({
      where: { slug },
      select: { id: true },
    });

    if (exists) {
      slug = `${slug}-${Date.now()}`;
    }

    const blog = await prisma.Blogs.create({
      data: {
        slug,
        title_en,
        title_ar,

        description_en,
        description_ar,

        meta_title_en,
        meta_title_ar,

        meta_desc_en,
        meta_desc_ar,

        tags: normalizeTags(tags),
        content_en: normalizeContent(content_en),
        content_ar: normalizeContent(content_ar),

        author_id: req.user?.id || null,
        is_published: false,
      },
    });

    await invalidateBlogCaches();

    res.status(201).json(blog);
  } catch (error) {
    console.error("createBlog:", error);
    res.status(500).json({ message: "Server error" });
  }
};

// =============================
// UPDATE BLOG
// =============================
exports.updateBlog = async (req, res) => {
  try {
    const blogId = parsePositiveInt(req.params.id);

    const {
      title_en,
      title_ar,
      description_en,
      description_ar,
      content_en,
      content_ar,
      meta_title_en,
      meta_title_ar,
      meta_desc_en,
      meta_desc_ar,
      tags,
    } = req.body;

    if (!blogId) {
      return res.status(404).json({ message: "Blog not found" });
    }

    const invalidField = findInvalidTextField(req.body);
    if (invalidField) {
      return res.status(400).json({ message: `Invalid ${invalidField}` });
    }

    const is_published = parsePublished(req.body.is_published);
    if (is_published === null) {
      return res.status(400).json({ message: "is_published must be true or false" });
    }

    const existing = await prisma.Blogs.findUnique({
      where: { id: blogId },
      select: { id: true },
    });

    if (!existing) {
      return res.status(404).json({ message: "Blog not found" });
    }

    const reading_time = content_en
      ? Math.ceil(JSON.stringify(content_en).split(" ").length / 200)
      : undefined;

    const updated = await prisma.Blogs.update({
      where: { id: blogId },
      data: {
        ...(title_en && { title_en }),
        ...(title_ar && { title_ar }),

        ...(description_en && { description_en }),
        ...(description_ar && { description_ar }),

        ...(content_en !== undefined && { content_en: normalizeContent(content_en) }),
        ...(content_ar !== undefined && { content_ar: normalizeContent(content_ar) }),

        ...(meta_title_en && { meta_title_en }),
        ...(meta_title_ar && { meta_title_ar }),

        ...(meta_desc_en && { meta_desc_en }),
        ...(meta_desc_ar && { meta_desc_ar }),

        ...(tags !== undefined && { tags: normalizeTags(tags) }),

        ...(reading_time && { reading_time }),

        ...(is_published !== undefined && {
          is_published,
          published_at: is_published ? new Date() : null,
        }),
      },
    });

    await invalidateBlogCaches();

    res.json(updated);
  } catch (error) {
    console.error("updateBlog:", error);
    res.status(500).json({ message: "Server error" });
  }
};

// =============================
// DELETE BLOG
// =============================
exports.deleteBlog = async (req, res) => {
  try {
    const blogId = parsePositiveInt(req.params.id);

    const existing = blogId
      ? await prisma.Blogs.findUnique({
          where: { id: blogId },
          select: { id: true },
        })
      : null;

    if (!existing) {
      return res.status(404).json({ message: "Blog not found" });
    }

    const images = await prisma.Images.findMany({
      where: {
        entity_type: "BLOG",
        entity_id: blogId,
      },
    });

    await Promise.allSettled(
      images.map((img) => cloudinary.uploader.destroy(img.public_id)),
    );

    await prisma.Images.deleteMany({
      where: {
        entity_type: "BLOG",
        entity_id: blogId,
      },
    });

    await prisma.Blogs.delete({
      where: { id: blogId },
    });

    await invalidateBlogCaches();

    res.json({ message: "Blog deleted" });
  } catch (error) {
    console.error("deleteBlog:", error);
    res.status(500).json({ message: "Server error" });
  }
};

// =============================
// GET ALL BLOGS
// =============================
exports.getBlogs = async (req, res) => {
  try {
    const { page, limit, skip } = pagination(req.query);
    const { status } = req.query;
    const search =
      req.query.search !== undefined
        ? String(req.query.search).trim().slice(0, 100)
        : "";

    const isAdmin = isAdminUser(req.user);
    const canViewAllStatuses = isAdmin && req.query.scope === "dashboard";

    // Public listing only depends on page / limit / search: cache it.
    const cacheKey = canViewAllStatuses
      ? null
      : `blogs:list:${page}:${limit}:${encodeURIComponent(search)}`;

    if (cacheKey) {
      const cached = await getCache(cacheKey);
      if (cached) return res.json(cached);
    }

    let where = {};

    // ✅ user يشوف published بس
    if (!canViewAllStatuses) {
      where.is_published = true;
    }

    // ✅ admin يفلتر بالـ status (اختياري)
    if (canViewAllStatuses && status) {
      if (status === "published") where.is_published = true;
      if (status === "unpublished") where.is_published = false;
    }

    // ✅ search (اختياري). MySQL collations are already case-insensitive;
    // Prisma's `mode: "insensitive"` is Postgres-only and made this crash.
    if (search) {
      where.OR = [
        { title_en: { contains: search } },
        { title_ar: { contains: search } },
        { description_en: { contains: search } },
        { description_ar: { contains: search } },
      ];
    }

    const [blogs, total] = await Promise.all([
      prisma.Blogs.findMany({
        where,
        skip,
        take: limit,
        orderBy: {
          created_at: "desc",
        },
        select: {
          id: true,
          slug: true,

          title_en: true,
          title_ar: true,

          description_en: true,
          description_ar: true,

          created_at: true,
          is_published: true,

          author: {
            select: {
              id: true,
              full_name: true,
            },
          },

          views_count: true,
          reach_count: true,

          reading_time: true,
        },
      }),
      prisma.Blogs.count({ where }),
    ]);

    const blogIds = blogs.map((b) => b.id);

    const images = blogIds.length
      ? await prisma.Images.findMany({
          where: {
            entity_type: "BLOG",
            entity_id: { in: blogIds },
            is_cover: true,
          },
        })
      : [];

    const coverMap = {};

    images.forEach((img) => {
      if (img.is_cover) {
        coverMap[img.entity_id] = img;
      }
    });

    const data = blogs.map((blog) => ({
      ...blog,
      image: coverMap[blog.id] || null,
    }));

    const response = {
      data,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };

    if (cacheKey) await setCache(cacheKey, response, 120);

    res.json(response);
  } catch (error) {
    console.error("getBlogs:", error);
    res.status(500).json({ message: "Server error" });
  }
};
// =============================
// GET ONE BLOG
// =============================
exports.getOneBlog = async (req, res) => {
  try {
    const slug = String(req.params.slug || "").slice(0, 255);

    const isAdmin = isAdminUser(req.user);
    const canViewUnpublished = isAdmin && req.query.scope === "dashboard";

    const blog = await prisma.Blogs.findUnique({
      where: { slug },
      include: {
        author: {
          select: {
            id: true,
            full_name: true,
          },
        },
      },
    });

    if (!blog) {
      return res.status(404).json({ message: "Blog not found" });
    }

    if (!blog.is_published && !canViewUnpublished) {
      return res.status(404).json({ message: "Blog not found" });
    }

    // ✅ track views + reach, in parallel with loading the images
    const [, images] = await Promise.all([
      trackBlogView({
        blogId: blog.id,
        userId: req.user?.id,
        ip: req.ip,
      }),
      prisma.Images.findMany({
        where: {
          entity_type: "BLOG",
          entity_id: blog.id,
        },
        orderBy: { order: "asc" },
      }),
    ]);

    const imageMap = {};
    let cover = null;

    images.forEach((img) => {
      imageMap[img.id] = img;
      if (img.is_cover) cover = img;
    });

    const content_en = resolveContentImages(blog.content_en, imageMap);
    const content_ar = resolveContentImages(blog.content_ar, imageMap);

    res.json({
      ...blog,
      cover,
      content_en,
      content_ar,
    });
  } catch (error) {
    console.error("getOneBlog:", error);
    res.status(500).json({ message: "Server error" });
  }
};
