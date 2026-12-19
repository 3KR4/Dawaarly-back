
const prisma = require("../lib/prisma");
const crypto = require("crypto");
const { Prisma } = require("@prisma/client");
const cloudinary = require("../utils/cloudinary");
const buildAdsWhere = require("../utils/buildAdsWhere");
const { pagination } = require("../utils/pagination");
const {
  getCache,
  setCache,
  deleteCachePatterns,
} = require("../utils/redis");
const { validateAdDates } = require("../utils/validation");
const tableRegistry = require("../utils/ads/config/tableRegistry");
const { toEgp } = require("../utils/currency");
const { attachRelations } = require("../utils/lookups");
const {
  parsePositiveInt,
  isEmail,
} = require("../utils/validators");
const {
  sendPendingAdReviewEmail,
  sendAdStatusDecisionEmail,
} = require("../utils/sendEmail");
const {
  computeLifecycleMeta,
  ensureLifecycleForActivation,
  getLifecycleRecord,
  loadLifecycleMap,
  requestRenewal,
  renewAdLifecycle,
  runAdLifecycleMaintenance,
} = require("../utils/adLifecycle");

const PENDING_AD_REVIEW_EMAIL =
  process.env.PENDING_AD_REVIEW_EMAIL || "mouhamedmahmoud820@gmail.com";

// Owner relations (subuser / anonymous / admin / user) are NOT included here:
// enrichAds() loads them in one batched query and overwrites these keys anyway,
// so joining them was pure overhead.
const adIncludeRelations = {
  table: {
    select: {
      id: true,
      name_ar: true,
      name_en: true,
    },
  },
  category: true,
  subCategory: true,

  country: true,
  governorate: true,
  city: true,
  area: true,
  compound: true,
};
const adIncludeListRelations = {
  city: true,
  governorate: true,
  area: true,
  compound: true,

  table: {
    select: {
      id: true,
      name_ar: true,
      name_en: true,
    },
  },
  category: true,
  subCategory: true,
};

// Scalar columns of every ad model (from the Prisma schema), used to build
// light-weight selects that only exist on the right tables.
const MODEL_SCALAR_FIELDS = new Map(
  Prisma.dmmf.datamodel.models.map((model) => [
    model.name,
    new Set(
      model.fields
        .filter((field) => field.kind !== "object")
        .map((field) => field.name),
    ),
  ]),
);

// Everything list sorting / filtering / meta needs, nothing more.
const SORT_FIELDS = [
  "id",
  "table_id",
  "title",
  "price",
  "currency",
  "featured_priority",
  "views_count",
  "favorites_count",
  "created_at",
  "area_m2",
];

const getSortSelect = (tableId) => {
  const fields = MODEL_SCALAR_FIELDS.get(tableRegistry[tableId]?.model);

  return SORT_FIELDS.reduce((select, field) => {
    if (!fields || fields.has(field)) select[field] = true;
    return select;
  }, {});
};

// findMany + reference relations from the in-memory lookup cache (see
// utils/lookups.js): same rows as `include`, without ~7 extra queries.
const findAdsWithRelations = async (prismaModel, args, include) =>
  attachRelations(await prismaModel.findMany(args), include);

// =========================
// ROLES / PRIVACY
// =========================
const isAdminUser = (user) =>
  Boolean(user && (user.is_super_admin || user.user_type === "ADMIN"));

// Permission based powers only apply to admins (a demoted user could still
// carry an old permission list).
const hasAdminPermission = (user, permission) =>
  Boolean(
    user &&
      (user.is_super_admin ||
        (user.user_type === "ADMIN" && user.permissions?.includes(permission))),
  );

const isAdOwner = (ad, userId) =>
  Boolean(
    userId &&
      [ad.admin_id, ad.subuser_id, ad.user_id].filter(Boolean).includes(userId),
  );

// Fields only admins may set on an ad.
const PRIVILEGED_AD_FIELDS = ["featured_priority", "is_verified", "reject_reason"];

const stripPrivilegedAdFields = (data) => {
  PRIVILEGED_AD_FIELDS.forEach((field) => delete data[field]);
  return data;
};

// Internal columns that must not reach the public.
const PRIVATE_AD_FIELDS = [
  "owner_no1",
  "owner_no2",
  "delivery_no1",
  "delivery_no2",
  "payment_no1",
  "payment_no2",
  "reject_reason",
];

const toPublicUser = (user, hidePhone) => {
  if (!user) return null;

  const { email, ...rest } = user;
  if (hidePhone) delete rest.phone;
  return rest;
};

const toPublicAnonymous = (anonymous) =>
  anonymous ? { id: anonymous.id, full_name: anonymous.full_name } : null;

// Prisma errors caused by bad input are the client's fault (400), not ours.
const CLIENT_PRISMA_CODES = new Set([
  "P2000", // value too long
  "P2003", // foreign key (unknown category/city/...)
  "P2006",
  "P2007",
  "P2009",
  "P2011",
  "P2012",
  "P2019",
  "P2020",
]);

const sendAdError = (res, err, label, extra = {}) => {
  if (err instanceof Prisma.PrismaClientValidationError) {
    return res.status(400).json({ ...extra, message: "Invalid data" });
  }

  if (err?.code === "P2025") {
    return res.status(404).json({ ...extra, message: "Ad not found" });
  }

  if (err?.code && CLIENT_PRISMA_CODES.has(err.code)) {
    return res.status(400).json({ ...extra, message: "Invalid data" });
  }

  if (err?.statusCode && err.statusCode < 500) {
    return res.status(err.statusCode).json({ ...extra, message: err.message });
  }

  console.error(`${label}:`, err);
  return res.status(500).json({ ...extra, message: "Server error" });
};

const invalidateAdCaches = () =>
  deleteCachePatterns([
    "ads:list:*",
    "userAds:*",
    "sections:*",
    "search:*",
    // location / category lists show ads counts
    "data:*",
  ]);

// Expires / warns ads in the background (it runs at most every 15 minutes,
// see utils/adLifecycle, plus an hourly cron). Requests never wait for it.
const kickLifecycleMaintenance = () => {
  runAdLifecycleMaintenance()
    .then((result) => (result?.expiredCount > 0 ? invalidateAdCaches() : null))
    .catch((error) =>
      console.error("Ad lifecycle maintenance failed:", error.message),
    );
};

const listDetailFields = [
  "furnished",
  "bedrooms",
  "bathrooms",
  "level",
  "area_m2",
  "floors",
  "building_condition",
];

function pickListDetails(ad) {
  return listDetailFields.reduce((details, field) => {
    if (Object.prototype.hasOwnProperty.call(ad, field)) {
      details[field] = ad[field];
    }

    return details;
  }, {});
}

function formatListAd(ad) {
  const firstImage =
    ad.images?.find((i) => i.is_cover) || ad.images?.[0] || null;

  return {
    id: ad.id,
    title: ad.title,
    price: ad.price,
    deposit_amount: ad.deposit_amount,
    currency: ad.currency,
    rent_frequency: ad.rent_frequency,
    payment_method: ad.payment_method,
    status: ad.status,
    is_verified: ad.is_verified,
    created_at: ad.created_at,
    table: ad.table,
    city: ad.city,
    governorate: ad.governorate,
    area: ad.area,
    compound: ad.compound,
    category: ad.category,
    subCategory: ad.subCategory,
    featured_priority: ad.featured_priority,
    views_count: ad.views_count,
    reach_count: ad.reach_count,
    favorites_count: ad.favorites_count,
    admin: ad.admin || null,
    subuser: ad.subuser || null,
    user: ad.user || null,
    anonymous: ad.anonymous || null,
    admin_id: ad.admin_id || null,
    subuser_id: ad.subuser_id || null,
    anonymous_id: ad.anonymous_id || null,
    user_id: ad.user_id || null,
    image: firstImage,
    details: pickListDetails(ad),
  };
}
function formatDetailAd(ad, isPrivileged = true) {
  const amenities = {};
  const details = {};
  const relationIdFields = [
    "admin_id",
    "user_id",
    "subuser_id",
    "anonymous_id",
    "country_id",
    "governorate_id",
    "city_id",
    "area_id",
    "compound_id",
    "categoryId",
    "subCategoryId",
  ];

  const cleaned = { ...ad };

  Object.keys(cleaned).forEach((k) => {
    if (k.startsWith("am_")) {
      amenities[k.replace("am_", "")] = cleaned[k];
      delete cleaned[k];
    }

    if (["bedrooms", "bathrooms", "level"].includes(k)) {
      details[k] = cleaned[k];
      delete cleaned[k];
    }
  });

  relationIdFields.forEach((field) => {
    delete cleaned[field];
  });

  if (!isPrivileged) {
    PRIVATE_AD_FIELDS.forEach((field) => {
      delete cleaned[field];
    });
  }

  return {
    ...cleaned,
    amenities,
    details,
  };
}

// Adds images, owner info and the viewer's favorite flag to ads.
// All lookups run in parallel (one round trip) instead of per table in series.
// `viewer` (req.user) decides how much owner contact data is exposed.
async function enrichAds(ads, userId = null, mode = "list", viewer = null) {
  if (!ads) return null;

  if (!Array.isArray(ads)) {
    ads = [ads];
  }

  if (!ads.length) return [];

  const groupedByTable = {};

  for (const ad of ads) {
    if (!groupedByTable[ad.table_id]) {
      groupedByTable[ad.table_id] = [];
    }

    groupedByTable[ad.table_id].push(ad.id);
  }

  const tableFilters = Object.entries(groupedByTable).map(([table_id, ids]) => ({
    table_id: Number(table_id),
    entity_id: { in: ids },
  }));

  const ownerUserIds = [
    ...new Set(
      ads
        .flatMap((ad) => [ad.admin_id, ad.subuser_id, ad.user_id])
        .filter(Boolean),
    ),
  ];
  const anonymousIds = [
    ...new Set(ads.map((ad) => ad.anonymous_id).filter(Boolean)),
  ];

  const [images, favorites, users, anonymousOwners, lifecycleMap] = await Promise.all([
    prisma.images.findMany({
      where: { OR: tableFilters },
      orderBy: {
        order: "asc",
      },
    }),
    userId
      ? prisma.adFavorite.findMany({
          where: { user_id: userId, OR: tableFilters },
          select: { table_id: true, entity_id: true },
        })
      : [],
    ownerUserIds.length
      ? prisma.Users.findMany({
          where: { id: { in: ownerUserIds } },
          select: {
            id: true,
            full_name: true,
            email: true,
            phone: true,
            user_type: true,
            created_at: true,
            active_ads_count: true,
          },
        })
      : [],
    anonymousIds.length
      ? prisma.Anonymous.findMany({
          where: { id: { in: anonymousIds } },
          select: {
            id: true,
            full_name: true,
            email: true,
            phone: true,
            ip_address: true,
          },
        })
      : [],
    loadLifecycleMap(ads),
  ]);

  const usersById = Object.fromEntries(users.map((user) => [user.id, user]));
  const anonymousById = Object.fromEntries(
    anonymousOwners.map((anonymous) => [anonymous.id, anonymous]),
  );

  // =========================
  // IMAGE MAP
  // =========================
  const imageMap = images.reduce((acc, img) => {
    const key = `${img.table_id}_${img.entity_id}`;

    if (!acc[key]) {
      acc[key] = [];
    }

    acc[key].push(img);

    return acc;
  }, {});

  // =========================
  // FAVORITES SET
  // =========================
  const favoriteSet = new Set(
    favorites.map((f) => `${f.table_id}_${f.entity_id}`),
  );

  const viewerIsAdmin = isAdminUser(viewer);

  // =========================
  // BUILD RESPONSE
  // =========================
  return ads.map((ad) => {
    const key = `${ad.table_id}_${ad.id}`;

    const adImages = imageMap[key] || [];

    const isFav = favoriteSet.has(key);

    // Admins and the ad's owner see full contact data; everybody else gets
    // only what the public pages display (no emails / IPs / hidden phones).
    const isPrivileged = viewerIsAdmin || isAdOwner(ad, viewer?.id);
    const hidePhone = !isPrivileged && Boolean(ad.display_dawaarly_contact);
    const pickUser = (id) => {
      const user = usersById[id] || null;
      return isPrivileged ? user : toPublicUser(user, hidePhone);
    };
    const anonymous = anonymousById[ad.anonymous_id] || null;

    const owners = {
      admin: isPrivileged
        ? usersById[ad.admin_id] || null
        : toPublicUser(usersById[ad.admin_id] || null, false),
      subuser: pickUser(ad.subuser_id),
      user: pickUser(ad.user_id),
      anonymous: isPrivileged ? anonymous : toPublicAnonymous(anonymous),
    };

    const formatted =
      mode === "detail"
        ? formatDetailAd(
            {
              ...ad,
              ...owners,
              images: adImages,
            },
            isPrivileged,
          )
        : formatListAd({
            ...ad,
            ...owners,
            image: adImages.find((image) => image.is_cover) || adImages[0] || null,
          });

    const { table_id, table, ...responseAd } = formatted;

    return {
      ...responseAd,

      department: table || {
        id: ad.table_id,
        name_ar: null,
        name_en: null,
      },

      ...(mode === "detail" && {
        images: adImages,
      }),

      ...(mode === "list" && {
        image: adImages.find((image) => image.is_cover) || adImages[0] || null,
        images_count: adImages.length,
      }),

      lifecycle: computeLifecycleMeta(lifecycleMap[key]),

      isFavorite: isFav,
    };
  });
}
const isDetailedListRequest = (query = {}) => {
  const detailMode = String(query.details_mode || query.detail_mode || "")
    .trim()
    .toLowerCase();
  const includeDetails = String(query.include_details || query.full_details || "")
    .trim()
    .toLowerCase();

  return (
    detailMode === "single" ||
    detailMode === "detail" ||
    includeDetails === "true" ||
    includeDetails === "1"
  );
};

const getListEnrichMode = (query = {}) =>
  isDetailedListRequest(query) ? "detail" : "list";

const getListIncludeRelations = (query = {}) =>
  isDetailedListRequest(query) ? adIncludeRelations : adIncludeListRelations;
const validateCreateAd = require("../utils/ads/validators/validateCreateAd");
const getModel = require("../utils/ads/services/getModel");
const validateUpdateAd = require("../utils/ads/validators/validateUpdateAd");

const getAdsOrderBy = (query, options = {}) => {
  const sort = query.sort || query.sort_by;
  const order = query.order === "asc" ? "asc" : "desc";
  const { prioritizeFeatured = !sort } = options;

  const orderBy = prioritizeFeatured ? [{ featured_priority: "desc" }] : [];

  if (sort === "top_views" || sort === "views" || sort === "views_desc") {
    orderBy.push({ views_count: "desc" }, { created_at: "desc" });
  } else if (sort === "favorites" || sort === "favorites_desc") {
    orderBy.push({ favorites_count: "desc" }, { created_at: "desc" });
  } else if (sort === "price_asc" || (sort === "price" && order === "asc")) {
    orderBy.push({ price: "asc" }, { created_at: "desc" });
  } else if (sort === "price_desc" || sort === "price") {
    orderBy.push({ price: "desc" }, { created_at: "desc" });
  } else if (sort === "title_asc" || sort === "title") {
    orderBy.push({ title: "asc" }, { created_at: "desc" });
  } else if (sort === "title_desc") {
    orderBy.push({ title: "desc" }, { created_at: "desc" });
  } else if (sort === "date_asc" || (sort === "date" && order === "asc")) {
    orderBy.push({ created_at: "asc" });
  } else {
    orderBy.push({ created_at: "desc" });
  }

  return orderBy;
};

const compareAds = (query, options = {}) => {
  const sort = query.sort || query.sort_by;
  const order = query.order === "asc" ? "asc" : "desc";
  const { prioritizeFeatured = !sort } = options;

  return (a, b) => {
    if (prioritizeFeatured) {
      const priorityDiff =
        Number(b.featured_priority || 0) - Number(a.featured_priority || 0);
      if (priorityDiff !== 0) return priorityDiff;
    }

    if (sort === "top_views" || sort === "views" || sort === "views_desc") {
      const viewsDiff = Number(b.views_count || 0) - Number(a.views_count || 0);
      if (viewsDiff !== 0) return viewsDiff;
    }

    if (sort === "favorites" || sort === "favorites_desc") {
      const favoritesDiff =
        Number(b.favorites_count || 0) - Number(a.favorites_count || 0);
      if (favoritesDiff !== 0) return favoritesDiff;
    }

    if (sort === "price_asc" || sort === "price_desc" || sort === "price") {
      const leftPrice = toEgp(a.price, a.currency);
      const rightPrice = toEgp(b.price, b.currency);
      const priceDiff =
        sort === "price_asc" || (sort === "price" && order === "asc")
          ? leftPrice - rightPrice
          : rightPrice - leftPrice;
      if (priceDiff !== 0) return priceDiff;
    }

    if (sort === "title_asc" || sort === "title") {
      const titleDiff = String(a.title || "").localeCompare(String(b.title || ""));
      if (titleDiff !== 0) return titleDiff;
    }

    if (sort === "title_desc") {
      const titleDiff = String(b.title || "").localeCompare(String(a.title || ""));
      if (titleDiff !== 0) return titleDiff;
    }

    const aDate = new Date(a.created_at).getTime();
    const bDate = new Date(b.created_at).getTime();

    if (sort === "date_asc" || (sort === "date" && order === "asc")) {
      return aDate - bDate;
    }

    return bDate - aDate;
  };
};

const isPriceSort = (query) => {
  const sort = query.sort || query.sort_by;
  return sort === "price_asc" || sort === "price_desc" || sort === "price";
};

const isFilled = (value) => value !== undefined && value !== null && value !== "";

const isWithinNormalizedPriceRange = (ad, query) => {
  const min = isFilled(query.min_price) ? Number(query.min_price) : null;
  const max = isFilled(query.max_price) ? Number(query.max_price) : null;
  const normalizedPrice = toEgp(ad.price, ad.currency);

  if (min !== null && normalizedPrice < min) return false;
  if (max !== null && normalizedPrice > max) return false;
  return true;
};

const getMaxNormalizedPrice = (ads) =>
  Math.ceil(
    ads.reduce((max, ad) => Math.max(max, toEgp(ad.price, ad.currency)), 0),
  );

const getMaxAreaM2 = (ads) =>
  Math.ceil(
    ads.reduce((max, ad) => Math.max(max, Number(ad.area_m2) || 0), 0),
  );

const buildAdsMeta = ({ priceAds, areaAds }) => ({
  max_price: getMaxNormalizedPrice(priceAds),
  max_area_m2: getMaxAreaM2(areaAds),
  price_currency: "EGP",
});

const getSectionOrderBy = (type, query) => {
  if (type === "views" || type === "top_views") {
    return [{ views_count: "desc" }, { created_at: "desc" }];
  }

  if (type === "featured" || type === "futured") {
    return [{ featured_priority: "desc" }, { created_at: "desc" }];
  }

  return getAdsOrderBy(query);
};

const compareSectionAds = (type, query) => {
  if (type === "views" || type === "top_views") {
    return (a, b) => {
      const viewsDiff = Number(b.views_count || 0) - Number(a.views_count || 0);
      if (viewsDiff !== 0) return viewsDiff;

      return new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
    };
  }

  return compareAds(query);
};

// 2 round trips instead of 3: record the (unique) reach first, then bump
// views and, when the reach is new, reach_count in a single UPDATE.
const trackAdView = async ({ prismaModel, entityId, tableId, userId, ip }) => {
  let isNewReach = false;

  try {
    await prisma.AdReach.create({
      data: {
        entity_id: entityId,
        table_id: tableId,
        user_id: userId || null,
        ip_address: userId ? null : ip,
      },
    });
    isNewReach = true;
  } catch (err) {
    if (err.code !== "P2002") {
      throw err;
    }
  }

  const updatedAd = await prismaModel.update({
    where: { id: entityId },
    data: {
      views_count: { increment: 1 },
      ...(isNewReach && { reach_count: { increment: 1 } }),
    },
    select: {
      views_count: true,
      reach_count: true,
    },
  });

  return {
    views_count: updatedAd.views_count,
    reach_count: updatedAd.reach_count,
  };
};

const getAvailableAdTables = () =>
  Object.keys(tableRegistry)
    .map(Number)
    .map((table_id) => ({ table_id, prismaModel: getModel(table_id) }))
    .filter((entry) => entry.prismaModel);

const getActiveAdsCount = async (subuserId) => {
  const counts = await Promise.all(
    getAvailableAdTables().map(({ prismaModel }) =>
      prismaModel.count({
        where: {
          status: "ACTIVE",
          subuser_id: subuserId,
        },
      }),
    ),
  );

  return counts.reduce((total, count) => total + count, 0);
};

const sectionFieldByType = {
  gov: "governorate_id",
  governorate: "governorate_id",
  city: "city_id",
  area: "area_id",
  compound: "compound_id",
  compounds: "compound_id",
  category: "categoryId",
  subCategory: "subCategoryId",
  sub_category: "subCategoryId",
  subcategory: "subCategoryId",
};

const globalSectionTypes = new Set([
  "views",
  "top_views",
  "featured",
  "futured",
  "favorites",
  "favourites",
  "favoriets",
  "table",
]);

const specificTableSectionTypes = new Set([
  "category",
  "subCategory",
  "sub_category",
  "subcategory",
]);

const normalizeBoolean = (value) =>
  value === true || value === "true" || value === 1 || value === "1";

const normalizePermissions = (permissions) => {
  if (!permissions) return [];
  if (Array.isArray(permissions)) return permissions.filter(Boolean);

  if (typeof permissions === "string") {
    const trimmed = permissions.trim();
    if (!trimmed) return [];

    try {
      const parsed = JSON.parse(trimmed);
      return Array.isArray(parsed) ? parsed.filter(Boolean) : [];
    } catch {
      return trimmed
        .split(",")
        .map((permission) => permission.trim())
        .filter(Boolean);
    }
  }

  return [];
};

const normalizeTagsForStorage = (tags) => {
  if (tags === undefined) return undefined;
  if (tags === null) return null;

  if (Array.isArray(tags)) {
    const values = tags.map((tag) => String(tag).trim()).filter(Boolean);
    return values.length ? JSON.stringify(values) : null;
  }

  if (typeof tags === "string") {
    const trimmedTags = tags.trim();
    if (!trimmedTags) return null;

    try {
      JSON.parse(trimmedTags);
      return trimmedTags;
    } catch {
      const values = trimmedTags
        .split(",")
        .map((tag) => tag.trim())
        .filter(Boolean);

      return values.length ? JSON.stringify(values) : null;
    }
  }

  return JSON.stringify(tags);
};

// req.ip honours the "trust proxy" setting. The raw first X-Forwarded-For
// entry used before can be forged by any client.
const getRequestIp = (req) => req.ip || req.socket?.remoteAddress || null;

const normalizeAnonymousContact = (anonymous) => {
  const source = anonymous && typeof anonymous === "object" ? anonymous : {};

  return {
    full_name: String(source.full_name || source.name || "").trim().slice(0, 120),
    email: source.email ? String(source.email).trim().slice(0, 254) : null,
    phone: source.phone ? String(source.phone).trim().slice(0, 30) : null,
  };
};

const normalizeComparableText = (value) =>
  String(value || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");

const normalizeComparablePhone = (value) =>
  String(value || "").replace(/[^\d+]/g, "");

const getEditDistance = (left, right) => {
  if (left === right) return 0;
  if (!left) return right.length;
  if (!right) return left.length;

  const previous = Array.from({ length: right.length + 1 }, (_, i) => i);

  for (let i = 1; i <= left.length; i += 1) {
    let diagonal = previous[0];
    previous[0] = i;

    for (let j = 1; j <= right.length; j += 1) {
      const temp = previous[j];
      previous[j] = Math.min(
        previous[j] + 1,
        previous[j - 1] + 1,
        diagonal + (left[i - 1] === right[j - 1] ? 0 : 1),
      );
      diagonal = temp;
    }
  }

  return previous[right.length];
};

const getSimilarity = (left, right) => {
  if (!left || !right) return 0;
  const maxLength = Math.max(left.length, right.length);
  if (!maxLength) return 1;

  return 1 - getEditDistance(left, right) / maxLength;
};

const areSimilarTexts = (left, right, threshold = 0.86) =>
  left === right || getSimilarity(left, right) >= threshold;

const areSimilarPhones = (left, right) => {
  if (!left || !right) return false;
  if (left === right) return true;

  const leftTail = left.slice(-8);
  const rightTail = right.slice(-8);

  return leftTail.length >= 8 && leftTail === rightTail;
};

const isSameAnonymousContact = (candidate, contact) => {
  const candidateName = normalizeComparableText(candidate.full_name);
  const contactName = normalizeComparableText(contact.full_name);
  const candidateEmail = normalizeComparableText(candidate.email);
  const contactEmail = normalizeComparableText(contact.email);
  const candidatePhone = normalizeComparablePhone(candidate.phone);
  const contactPhone = normalizeComparablePhone(contact.phone);

  if (contactEmail && areSimilarTexts(candidateEmail, contactEmail, 0.92)) {
    return true;
  }

  if (contactPhone && areSimilarPhones(candidatePhone, contactPhone)) {
    return true;
  }

  if (!candidateName || !contactName) return false;

  return areSimilarTexts(candidateName, contactName);
};

const createAnonymousOwner = async (anonymous, req) => {
  const contact = normalizeAnonymousContact(anonymous);
  const ipAddress = getRequestIp(req);

  if (!contact.full_name) {
    const error = new Error("Anonymous full_name is required");
    error.statusCode = 400;
    throw error;
  }

  if (!contact.email && !contact.phone) {
    const error = new Error("Anonymous email or phone is required");
    error.statusCode = 400;
    throw error;
  }

  if (contact.email && !isEmail(contact.email)) {
    const error = new Error("Anonymous email is invalid");
    error.statusCode = 400;
    throw error;
  }

  if (contact.phone && !/^\+?[\d\u0660-\u0669\u06F0-\u06F9\s()-]{6,30}$/.test(contact.phone)) {
    const error = new Error("Anonymous phone is invalid");
    error.statusCode = 400;
    throw error;
  }

  if (ipAddress) {
    const candidates = await prisma.Anonymous.findMany({
      where: { ip_address: ipAddress },
      orderBy: { updated_at: "desc" },
      take: 25,
    });
    const existingAnonymous = candidates.find((candidate) =>
      isSameAnonymousContact(candidate, contact),
    );

    if (existingAnonymous) {
      return prisma.Anonymous.update({
        where: { id: existingAnonymous.id },
        data: {
          full_name: contact.full_name || existingAnonymous.full_name,
          email: contact.email || existingAnonymous.email,
          phone: contact.phone || existingAnonymous.phone,
        },
      });
    }
  }

  return prisma.Anonymous.create({
    data: {
      ...contact,
      ip_address: ipAddress,
    },
  });
};

const getAdOwnerContact = async (ad) => {
  if (ad.subuser_id) {
    return prisma.Users.findUnique({
      where: { id: ad.subuser_id },
      select: { email: true, full_name: true },
    });
  }

  if (ad.user_id) {
    return prisma.Users.findUnique({
      where: { id: ad.user_id },
      select: { email: true, full_name: true },
    });
  }

  if (ad.anonymous_id) {
    return prisma.Anonymous.findUnique({
      where: { id: ad.anonymous_id },
      select: { email: true, full_name: true },
    });
  }

  return null;
};

const parseAdDate = (value) => {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

const invalidDateError = () => {
  const error = new Error("Invalid available_from / available_to date");
  error.statusCode = 400;
  return error;
};

exports.createAd = async (req, res) => {
  try {
    kickLifecycleMaintenance();

    const data = { ...req.body };
    const anonymousPayload = data.anonymous;
    delete data.anonymous;

    // =========================
    // TABLE ID
    // =========================
    const table_id = Number(req.params.table_id);

    // inject table_id
    data.table_id = table_id;

    // =========================
    // VALIDATION
    // =========================
    const validation = validateCreateAd(data);

    if (validation.error) {
      return res.status(400).json(validation);
    }

    const prismaModel = getModel(table_id);

    if (!prismaModel) {
      return res.status(400).json({
        message: "Invalid table_id",
      });
    }

    const authUser = req.user;
    const user = authUser
      ? await prisma.Users.findUnique({
          where: { id: authUser.id },
        })
      : null;

    if (authUser && !user) {
      return res.status(401).json({
        message: "Authenticated user not found",
      });
    }

    if (user) {
      user.permissions = normalizePermissions(user.permissions);
    }

    // Only admins may feature / verify / set a reject reason.
    if (!isAdminUser(user)) {
      stripPrivilegedAdFields(data);
    }

    // =========================
    // OWNER LOGIC
    // =========================
    let subuser_id = null;
    let user_id = null;
    let anonymous_id = null;
    let admin_id = null;
    let status = "PENDING";
    let is_verified = false;
    let status_changed_at = null;

    if (!user) {
      const anonymous = await createAnonymousOwner(anonymousPayload, req);
      anonymous_id = anonymous.id;
      data.display_dawaarly_contact = true;
      data.display_phone = false;
      data.display_whatsapp = false;
    } else if (user.is_super_admin) {
      admin_id = user.id;
      status = "ACTIVE";
      is_verified = true;
      status_changed_at = new Date();
    } else if (user.user_type === "ADMIN") {
      if (!user.permissions?.includes("CREATE_AD")) {
        return res.status(403).json({
          message: "Access denied: You need CREATE_AD permission",
        });
      }

      admin_id = user.id;
      status = "ACTIVE";
      is_verified = true;
      status_changed_at = new Date();
    } else if (user.user_type === "SUBUSER") {
      const activeAdsCount = await getActiveAdsCount(user.id);
      const activeAdsLimit = Number(user.subscription_ads_limit || 0);

      if (activeAdsCount >= activeAdsLimit) {
        return res.status(403).json({
          message: "Active ads limit reached",
        });
      }

      subuser_id = user.id;
    } else if (user.user_type === "USER") {
      user_id = user.id;
      data.display_dawaarly_contact = true;
      data.display_phone = false;
      data.display_whatsapp = false;
    } else {
      return res.status(403).json({
        message: "This user type cannot create ads",
      });
    }

    // =========================
    // BUILD CREATE DATA
    // =========================
    const createData = {
      ...data,

      table_id,
      subuser_id,
      user_id,
      anonymous_id,
      admin_id,
      status,
      is_verified,

      status_changed_at,
    };

    // admins may still set is_verified explicitly
    if (isAdminUser(user) && data.is_verified !== undefined) {
      createData.is_verified = normalizeBoolean(data.is_verified);
    }

    createData.tags = normalizeTagsForStorage(createData.tags);

    // =========================
    // DATE CASTING
    // =========================
    if (data.available_from) {
      createData.available_from = parseAdDate(data.available_from);
      if (!createData.available_from) throw invalidDateError();
    }

    if (data.available_to) {
      createData.available_to = parseAdDate(data.available_to);
      if (!createData.available_to) throw invalidDateError();
    }

    // =========================
    // CREATE AD
    // =========================
    const ad = await prismaModel.create({
      data: createData,
    });

    if (ad.status === "PENDING") {
      sendPendingAdReviewEmail({
        to: PENDING_AD_REVIEW_EMAIL,
        adTitle: ad.title,
        adId: ad.id,
        tableId: table_id,
      }).catch((error) => {
        console.error("Failed to send pending ad review email:", error.message);
      });
    } else {
      // an ACTIVE ad shows up in lists right away
      invalidateAdCaches();
    }

    // =========================
    // RESPONSE
    // =========================
    return res.status(201).json({
      success: true,
      message: "Ad created successfully",
      data: {
        id: ad.id,
        table_id,
        status: ad.status,
      },
    });
  } catch (err) {
    return sendAdError(res, err, "createAd", { success: false });
  }
};
exports.updateAd = async (req, res) => {
  try {
    kickLifecycleMaintenance();

    const adId = parsePositiveInt(req.params.adId);
    const table_id = parsePositiveInt(req.params.table_id);

    const prismaModel = table_id ? getModel(table_id) : null;

    if (!prismaModel) {
      return res.status(400).json({
        message: "Invalid table_id",
      });
    }

    // =========================
    // GET AD (already loaded by authorizeOwnerOrSuperAdmin)
    // =========================
    const ad =
      req.ad ||
      (adId
        ? await prismaModel.findUnique({
            where: { id: adId },
          })
        : null);

    if (!ad) {
      return res.status(404).json({
        message: `Ad ${req.params.adId} not found`,
      });
    }

    // =========================
    // AUTH
    // =========================
    const user = req.user;

    const isAdmin = hasAdminPermission(user, "UPDATE_AD");

    const isOwner = isAdOwner(ad, user.id);

    if (!isAdmin && !isOwner) {
      return res.status(403).json({
        message: "Access denied",
      });
    }

    // =========================
    // VALIDATION
    // =========================
    const validation = validateUpdateAd(req.body, table_id);

    if (validation.error) {
      return res.status(400).json(validation);
    }

    // =========================
    // BUILD UPDATE DATA
    // =========================
    const dataToUpdate = {
      ...req.body,
    };

    // "anonymous" is accepted by the validator but is not an ad column
    delete dataToUpdate.anonymous;

    if (Object.prototype.hasOwnProperty.call(dataToUpdate, "tags")) {
      dataToUpdate.tags = normalizeTagsForStorage(dataToUpdate.tags);
    }

    // date casting
    if (req.body.available_from) {
      dataToUpdate.available_from = parseAdDate(req.body.available_from);
      if (!dataToUpdate.available_from) throw invalidDateError();
    }

    if (req.body.available_to) {
      dataToUpdate.available_to = parseAdDate(req.body.available_to);
      if (!dataToUpdate.available_to) throw invalidDateError();
    }

    if (isAdmin && req.body.is_verified !== undefined) {
      dataToUpdate.is_verified = normalizeBoolean(req.body.is_verified);
    }

    // pending after edit
    if (!isAdmin) {
      dataToUpdate.status = "PENDING";
      dataToUpdate.was_previously_approved = true;

      // owners cannot feature / verify their own ads
      stripPrivilegedAdFields(dataToUpdate);

      // regular users always go through Dawaarly's contact (same as create)
      if (user.user_type === "USER" || ad.anonymous_id) {
        if ("display_dawaarly_contact" in dataToUpdate)
          dataToUpdate.display_dawaarly_contact = true;
        if ("display_phone" in dataToUpdate) dataToUpdate.display_phone = false;
        if ("display_whatsapp" in dataToUpdate)
          dataToUpdate.display_whatsapp = false;
      }
    }

    // prevent changing protected fields
    delete dataToUpdate.id;
    delete dataToUpdate.table_id;
    delete dataToUpdate.subuser_id;
    delete dataToUpdate.user_id;
    delete dataToUpdate.admin_id;
    delete dataToUpdate.anonymous_id;

    // =========================
    // UPDATE
    // =========================
    const updatedAd = await prismaModel.update({
      where: { id: ad.id },
      data: dataToUpdate,
    });

    // =========================
    // CACHE
    // =========================
    await invalidateAdCaches();

    // =========================
    // RESPONSE
    // =========================
    return res.json({
      success: true,
      message: "Ad updated successfully",
      data: updatedAd,
    });
  } catch (err) {
    return sendAdError(res, err, "updateAd", { success: false });
  }
};
exports.deleteAd = async (req, res) => {
  try {
    kickLifecycleMaintenance();

    const adId = parsePositiveInt(req.params.adId);
    const table_id = parsePositiveInt(req.params.table_id);

    const prismaModel = table_id ? getModel(table_id) : null;

    if (!prismaModel) {
      return res.status(400).json({
        message: "Invalid table_id",
      });
    }

    // =========================
    // FIND AD
    // =========================
    const ad = adId
      ? await prismaModel.findUnique({
          where: { id: adId },
        })
      : null;

    if (!ad) {
      return res.status(404).json({
        message: "Ad not found",
      });
    }

    // =========================
    // AUTH
    // =========================
    const user = req.user;

    const isOwner = isAdOwner(ad, user.id);

    const canDelete = hasAdminPermission(user, "DELETE_AD");

    if (!isOwner && !canDelete) {
      return res.status(403).json({
        message: "Access denied",
      });
    }

    // =========================
    // IMAGES
    // =========================
    const images = await prisma.Images.findMany({
      where: {
        entity_type: "AD",
        table_id,
        entity_id: adId,
      },
    });

    await Promise.allSettled(
      images.map((img) => cloudinary.uploader.destroy(img.public_id)),
    );

    // =========================
    // DELETE
    // =========================
    await prismaModel.delete({
      where: { id: adId },
    });

    // the files are gone from Cloudinary: drop their rows too
    await prisma.Images.deleteMany({
      where: {
        entity_type: "AD",
        table_id,
        entity_id: adId,
      },
    });

    // =========================
    // CACHE
    // =========================
    await invalidateAdCaches();

    // =========================
    // RESPONSE
    // =========================
    return res.json({
      success: true,
      message: "Ad deleted successfully",
    });
  } catch (err) {
    return sendAdError(res, err, "deleteAd", { success: false });
  }
};
exports.changeAdStatus = async (req, res) => {
  try {
    kickLifecycleMaintenance();

    const table_id = parsePositiveInt(req.params.table_id);
    const adId = parsePositiveInt(req.params.adId);

    const { status, reason } = req.body;

    const prismaModel = table_id ? getModel(table_id) : null;

    if (!prismaModel) {
      return res.status(400).json({
        message: "Invalid table_id",
      });
    }

    // =========================
    // GET AD
    // =========================
    const ad = adId
      ? await prismaModel.findUnique({
          where: { id: adId },
        })
      : null;

    if (!ad) {
      return res.status(404).json({ message: "Ad not found" });
    }

    // =========================
    // AUTH
    // =========================
    const isAdmin = hasAdminPermission(req.user, "CHANGE_ADS_STATUS");

    const isOwner = isAdOwner(ad, req.user.id);

    // =========================
    // VALID STATUS
    // =========================
    const allowedStatuses = ["ACTIVE", "REJECTED", "DISABLED"];

    if (!allowedStatuses.includes(status)) {
      return res.status(400).json({ message: "Invalid status" });
    }

    // =========================
    // AUTH RULES
    // =========================
    if (!isAdmin) {
      if (!isOwner) {
        return res.status(403).json({ message: "Access denied" });
      }

      if (status !== "DISABLED") {
        return res.status(403).json({
          message: "You can only disable your own ad",
        });
      }
    }

    // =========================
    // REJECT LOGIC
    // =========================
    let reject_reason;

    if (status === "REJECTED") {
      if (!isAdmin) {
        return res.status(403).json({
          message: "Only admin can reject ads",
        });
      }

      if (!reason || typeof reason !== "string" || !reason.trim()) {
        return res.status(400).json({
          message: "Reason required for rejection",
        });
      }

      reject_reason = reason.trim().slice(0, 2000);
    }

    // =========================
    // UPDATE
    // =========================
    const statusChangedAt = new Date();
    const shouldResetLifecycleOnActivation =
      status === "ACTIVE" && Boolean(ad.was_previously_approved);

    const updatedAd = await prismaModel.update({
      where: { id: adId },
      data: {
        status,
        status_changed_at: statusChangedAt,
        ...(status === "ACTIVE" && { was_previously_approved: false }),
        ...(status === "ACTIVE" &&
          isAdmin &&
          !ad.admin_id && {
            admin_id: req.user.id,
          }),

        ...(reject_reason && {
          reject_reason,
        }),
      },
    });

    if (status === "ACTIVE") {
      // client ads stay active for 30 days from (re)activation
      await ensureLifecycleForActivation(table_id, updatedAd, statusChangedAt);
    }

    if (status === "ACTIVE" && ad.anonymous_id && isAdmin) {
      await prisma.Anonymous.update({
        where: { id: ad.anonymous_id },
        data: { approved_by_admin_id: req.user.id },
      });
    }

    if (isAdmin && ["ACTIVE", "REJECTED"].includes(status)) {
      const ownerContact = await getAdOwnerContact(ad);

      if (ownerContact?.email) {
        sendAdStatusDecisionEmail({
          to: ownerContact.email,
          adTitle: ad.title,
          status,
          reason: reject_reason,
          changedAt: statusChangedAt,
        }).catch((error) => {
          console.error("Failed to send ad status decision email:", error.message);
        });
      }
    }

    await invalidateAdCaches();

    return res.json({
      success: true,
      message: `Ad status updated to ${status}`,
      data: {
        ...updatedAd,
        lifecycle_reset_to_30_days: shouldResetLifecycleOnActivation,
      },
    });
  } catch (err) {
    console.error("changeAdStatus:", err);

    return res.status(500).json({
      message: "Server Error",
    });
  }
};
const escapeHtml = (value) =>
  String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const safeTokenEqual = (a, b) => {
  const left = Buffer.from(String(a || ""));
  const right = Buffer.from(String(b || ""));
  return left.length > 0 && left.length === right.length && crypto.timingSafeEqual(left, right);
};

// Lifecycle helpers throw plain errors with user facing messages; anything
// with a code (Prisma, network) is internal.
const lifecycleErrorMessage = (err) =>
  err && !err.code && err.message ? err.message : "Server error";

const renewalPage = (title, body) => `<!DOCTYPE html>
<html>
  <head><meta charset="UTF-8"><title>${escapeHtml(title)}</title></head>
  <body style="font-family: Arial, sans-serif; padding: 32px; text-align: center;">
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(body)}</p>
  </body>
</html>`;

exports.requestAdRenewal = async (req, res) => {
  const isPage = req.method === "GET";
  const fail = (status, message) =>
    isPage
      ? res.status(status).send(renewalPage("Could not send renewal request", message))
      : res.status(status).json({ success: false, message });

  try {
    kickLifecycleMaintenance();

    const table_id = parsePositiveInt(req.params.table_id);
    const adId = parsePositiveInt(req.params.adId);
    const prismaModel = table_id ? getModel(table_id) : null;

    if (!prismaModel) return fail(400, "Invalid table_id");

    const ad = adId
      ? await prismaModel.findUnique({
          where: { id: adId },
        })
      : null;

    if (!ad) return fail(404, "Ad not found");

    let requesterType = null;
    let requesterId = null;

    if (req.user) {
      if (!isAdOwner(ad, req.user.id)) return fail(403, "Access denied");

      requesterType = ad.subuser_id === req.user.id ? "SUBUSER" : "USER";
      requesterId = req.user.id;
    } else {
      const token = String(req.query.token || req.body?.token || "").trim();

      if (!token) return fail(401, "Renewal token is required");

      const lifecycle = await getLifecycleRecord(table_id, adId);

      if (!lifecycle || !safeTokenEqual(lifecycle.renewal_request_token, token)) {
        return fail(403, "Invalid renewal token");
      }

      requesterType = "ANONYMOUS";
      requesterId = ad.anonymous_id || null;
    }

    await requestRenewal({
      tableId: table_id,
      ad,
      requesterType,
      requesterId,
    });

    await invalidateAdCaches();

    if (isPage) {
      return res.send(
        renewalPage(
          "Renewal request sent",
          "Your request has been sent to the Dawaarly admin team.",
        ),
      );
    }

    return res.json({
      success: true,
      message: "Renewal request sent successfully",
    });
  } catch (err) {
    if (err?.code) console.error("requestAdRenewal:", err);
    return fail(err?.code ? 500 : 400, lifecycleErrorMessage(err));
  }
};

exports.renewAdActiveTime = async (req, res) => {
  try {
    kickLifecycleMaintenance();

    const table_id = parsePositiveInt(req.params.table_id);
    const adId = parsePositiveInt(req.params.adId);
    const prismaModel = table_id ? getModel(table_id) : null;

    if (!prismaModel) {
      return res.status(400).json({
        success: false,
        message: "Invalid table_id",
      });
    }

    const isAdmin =
      hasAdminPermission(req.user, "CHANGE_ADS_STATUS") ||
      hasAdminPermission(req.user, "CREATE_AD");

    if (!isAdmin) {
      return res.status(403).json({
        success: false,
        message: "Access denied",
      });
    }

    const ad = adId
      ? await prismaModel.findUnique({
          where: { id: adId },
        })
      : null;

    if (!ad) {
      return res.status(404).json({
        success: false,
        message: "Ad not found",
      });
    }

    const lifecycle = await renewAdLifecycle(table_id, ad);

    if (ad.status === "EXPIRED") {
      await prismaModel.update({
        where: { id: adId },
        data: {
          status: "ACTIVE",
          status_changed_at: new Date(),
        },
      });
    }

    await invalidateAdCaches();

    return res.json({
      success: true,
      message: "Ad active time renewed successfully",
      data: {
        expires_at: lifecycle.expires_at,
      },
    });
  } catch (err) {
    if (err?.code) console.error("renewAdActiveTime:", err);
    return res.status(err?.code ? 500 : 400).json({
      success: false,
      message: lifecycleErrorMessage(err),
    });
  }
};

exports.assignAdmin = async (req, res) => {
  try {
    kickLifecycleMaintenance();

    const table_id = parsePositiveInt(req.params.table_id);
    const adId = parsePositiveInt(req.params.adId);

    const user = req.user;

    // =========================
    // AUTH
    // =========================
    if (!hasAdminPermission(user, "ASSIGN_RESPONSIBILITY")) {
      return res.status(403).json({
        message: "Access denied: You need ASSIGN_RESPONSIBILITY permission",
      });
    }

    const prismaModel = table_id ? getModel(table_id) : null;

    if (!prismaModel) {
      return res.status(400).json({
        message: "Invalid table_id",
      });
    }

    const { admin_id } = req.body;

    if (admin_id === undefined) {
      return res.status(400).json({ message: "admin_id is required" });
    }

    // =========================
    // VALIDATE ADMIN
    // =========================
    const adminId = admin_id === null ? null : parsePositiveInt(admin_id);

    if (admin_id !== null) {
      if (!adminId) {
        return res.status(400).json({
          message: "admin_id must be number or null",
        });
      }

      const adminUser = await prisma.Users.findUnique({
        where: { id: adminId },
        select: { id: true, user_type: true },
      });

      if (!adminUser || adminUser.user_type !== "ADMIN") {
        return res.status(400).json({ message: "Invalid admin ID" });
      }
    }

    // =========================
    // GET AD
    // =========================
    const ad = adId
      ? await prismaModel.findUnique({
          where: { id: adId },
          select: { id: true },
        })
      : null;

    if (!ad) {
      return res.status(404).json({ message: "Ad not found" });
    }

    // =========================
    // UPDATE
    // =========================
    await prismaModel.update({
      where: { id: adId },
      data: {
        admin_id: adminId,
      },
    });

    await invalidateAdCaches();

    return res.json({
      success: true,
      message:
        adminId === null
          ? "Admin removed successfully"
          : "Admin assigned successfully",
    });
  } catch (err) {
    console.error("assignAdmin:", err);

    return res.status(500).json({
      message: "Server Error",
    });
  }
};

const cacheHash = (value) =>
  crypto.createHash("md5").update(JSON.stringify(value)).digest("hex");

// Loads full rows (with relations) for an already sorted page of light rows,
// keeping the page order.
const loadFullRows = async (pageRows, include) => {
  const idsByTable = pageRows.reduce((groups, row) => {
    (groups[row.table_id] ||= []).push(row.id);
    return groups;
  }, {});

  const fullRows = await Promise.all(
    Object.entries(idsByTable).map(([tableId, ids]) => {
      const prismaModel = getModel(tableId);
      return prismaModel
        ? findAdsWithRelations(prismaModel, { where: { id: { in: ids } } }, include)
        : [];
    }),
  );

  const byKey = new Map(
    fullRows.flat().map((row) => [`${row.table_id}_${row.id}`, row]),
  );

  return pageRows
    .map((row) => byKey.get(`${row.table_id}_${row.id}`))
    .filter(Boolean);
};

exports.getAllAds = async (req, res) => {
  try {
    kickLifecycleMaintenance();

    const userId = req.user?.id || null;

    const { page, limit, skip } = pagination(req.query);
    const isAdmin = isAdminUser(req.user);
    const isDashboardRequest = req.query.scope === "dashboard";
    const canViewAllStatuses = isAdmin && isDashboardRequest;
    const table_id = req.query.table_id ? Number(req.query.table_id) : null;

    if (req.query.table_id && !table_id) {
      return res.status(400).json({
        success: false,
        message: "Invalid table_id",
      });
    }

    const where = buildAdsWhere(req.query, canViewAllStatuses, {
      includeDynamic: Boolean(table_id),
      skipPriceRange: true,
    });
    const areaMetaWhere = buildAdsWhere(req.query, canViewAllStatuses, {
      includeDynamic: Boolean(table_id),
      skipPriceRange: true,
      skipAreaRange: true,
    });
    const prioritizeFeatured = !isDashboardRequest;
    const orderBy = getAdsOrderBy(req.query, { prioritizeFeatured });
    const enrichMode = getListEnrichMode(req.query);
    const listIncludeRelations = getListIncludeRelations(req.query);

    const hash = cacheHash({ query: req.query, where, orderBy });

    const cacheKey = `ads:list:v6:${userId || "guest"}:${page}:${limit}:${hash}`;

    const cached = await getCache(cacheKey);
    if (cached) return res.json(cached);

    let tables;

    if (table_id) {
      const prismaModel = getModel(table_id);

      if (!prismaModel) {
        return res.status(400).json({
          success: false,
          message: "Invalid table_id",
        });
      }

      tables = [{ table_id, prismaModel }];
    } else {
      tables = getAvailableAdTables();
    }

    // Phase 1: only the columns needed to filter / sort / build meta, for
    // every matching ad (the old code pulled full rows + 9 joins, twice).
    const needsAreaMeta =
      JSON.stringify(where) !== JSON.stringify(areaMetaWhere);

    const tableResults = await Promise.all(
      tables.map(async ({ table_id: tableId, prismaModel }) => {
        const select = getSortSelect(tableId);
        const [records, areaMetaRecords] = await Promise.all([
          prismaModel.findMany({ where, orderBy, select }),
          needsAreaMeta
            ? prismaModel.findMany({ where: areaMetaWhere, orderBy, select })
            : null,
        ]);

        return { records, areaMetaRecords: areaMetaRecords || records };
      }),
    );

    const allRecords = tableResults.flatMap((result) => result.records);
    const allAreaMetaRecords = tableResults.flatMap(
      (result) => result.areaMetaRecords,
    );
    const matchingAds = allRecords.filter((ad) =>
      isWithinNormalizedPriceRange(ad, req.query),
    );
    const areaMetaAds = allAreaMetaRecords.filter((ad) =>
      isWithinNormalizedPriceRange(ad, req.query),
    );
    const total = matchingAds.length;
    const pageRows = matchingAds
      .sort(compareAds(req.query, { prioritizeFeatured }))
      .slice(skip, skip + limit);

    // Phase 2: full rows + relations for this page only.
    const ads = await loadFullRows(pageRows, listIncludeRelations);
    const data = await enrichAds(ads, userId, enrichMode, req.user);

    const response = {
      success: true,
      data,
      meta: buildAdsMeta({
        priceAds: allRecords,
        areaAds: areaMetaAds,
      }),
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };

    await setCache(cacheKey, response, 60);

    return res.json(response);
  } catch (err) {
    return sendAdError(res, err, "getAllAds", { success: false });
  }
};
exports.getAd = async (req, res) => {
  try {
    kickLifecycleMaintenance();

    const table_id = parsePositiveInt(req.params.table_id);
    const adId = parsePositiveInt(req.params.adId);
    const prismaModel = table_id ? getModel(table_id) : null;

    if (!prismaModel) {
      return res.status(400).json({
        success: false,
        message: "Invalid table_id",
      });
    }

    const ad = adId
      ? await prismaModel.findUnique({
          where: { id: adId },
        })
      : null;

    if (ad) await attachRelations(ad, adIncludeRelations);

    if (!ad) {
      return res.status(404).json({
        success: false,
        message: "Ad not found",
      });
    }

    const userId = req.user?.id || null;
    const isAdmin = isAdminUser(req.user);
    const isDashboardRequest = req.query.scope === "dashboard";
    const isOwner = isAdOwner(ad, userId);
    const canViewInactiveAd = isOwner || (isAdmin && isDashboardRequest);

    if (ad.status !== "ACTIVE" && !canViewInactiveAd) {
      return res.status(404).json({
        success: false,
        message: "Ad not found",
      });
    }

    // View tracking and enrichment are independent: run them together.
    const [stats, enriched] = await Promise.all([
      trackAdView({
        prismaModel,
        entityId: adId,
        tableId: table_id,
        userId,
        ip: getRequestIp(req),
      }),
      enrichAds(ad, userId, "detail", req.user),
    ]);

    const result = enriched[0];
    result.views_count = stats.views_count;
    result.reach_count = stats.reach_count;

    return res.json(result);
  } catch (err) {
    return sendAdError(res, err, "getAd", { success: false });
  }
};
exports.getUserAds = async (req, res) => {
  try {
    kickLifecycleMaintenance();

    const userId = parsePositiveInt(req.params.userId);
    const { page, limit, skip } = pagination(req.query);
    const viewerId = req.user?.id || null;
    const isAdmin = isAdminUser(req.user);
    const canViewAllStatuses = Boolean(userId && viewerId === userId) || isAdmin;
    const table_id = req.query.table_id ? Number(req.query.table_id) : null;

    if (!userId) {
      return res.status(400).json({
        success: false,
        message: "Invalid userId",
      });
    }

    if (req.query.table_id && !table_id) {
      return res.status(400).json({
        success: false,
        message: "Invalid table_id",
      });
    }

    const profileWhere = {
      OR: [{ subuser_id: userId }, { user_id: userId }, { admin_id: userId }],
    };

    const filtersWhere = buildAdsWhere(req.query, canViewAllStatuses, {
      includeDynamic: Boolean(table_id),
    });

    const where = {
      AND: [
        profileWhere,
        ...(filtersWhere.AND ? filtersWhere.AND : [filtersWhere]).filter(
          (filter) => Object.keys(filter).length,
        ),
      ],
    };

    const orderBy = getAdsOrderBy(req.query);

    const hash = cacheHash({
      query: req.query,
      where,
      orderBy,
      canViewAllStatuses,
    });

    const cacheKey = `userAds:${userId}:${viewerId || "guest"}:v3:${page}:${limit}:${hash}`;

    const cached = await getCache(cacheKey);

    if (cached) {
      return res.json(cached);
    }

    if (table_id) {
      const prismaModel = getModel(table_id);

      if (!prismaModel) {
        return res.status(400).json({
          success: false,
          message: "Invalid table_id",
        });
      }

      const [ads, total] = await Promise.all([
        findAdsWithRelations(
          prismaModel,
          {
            where,
            skip,
            take: limit,
            orderBy,
          },
          adIncludeListRelations,
        ),
        prismaModel.count({ where }),
      ]);

      const data = await enrichAds(ads, viewerId, "list", req.user);

      const response = {
        success: true,
        data,
        pagination: {
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit),
        },
      };

      await setCache(cacheKey, response, 60);

      return res.json(response);
    }

    const tables = getAvailableAdTables();
    const takePerTable = skip + limit;

    const tableResults = await Promise.all(
      tables.map(async ({ prismaModel }) => {
        const [records, count] = await Promise.all([
          findAdsWithRelations(
            prismaModel,
            {
              where,
              take: takePerTable,
              orderBy,
            },
            adIncludeListRelations,
          ),
          prismaModel.count({ where }),
        ]);

        return { records, count };
      }),
    );

    const total = tableResults.reduce((sum, result) => sum + result.count, 0);
    const ads = tableResults
      .flatMap((result) => result.records)
      .sort(compareAds(req.query))
      .slice(skip, skip + limit);

    const data = await enrichAds(ads, viewerId, "list", req.user);

    const response = {
      success: true,
      data,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };

    await setCache(cacheKey, response, 60);

    return res.json(response);
  } catch (err) {
    return sendAdError(res, err, "getUserAds", { success: false });
  }
};

const FAVORITE_SECTION_TYPES = ["favorites", "favourites", "favoriets"];

// Loads the ACTIVE (or any, when activeOnly=false) ads behind favorite rows,
// all tables in parallel.
const loadFavoriteAds = async (favorites, activeOnly) => {
  const grouped = favorites.reduce((acc, fav) => {
    (acc[fav.table_id] ||= []).push(fav.entity_id);
    return acc;
  }, {});

  const results = await Promise.all(
    Object.entries(grouped).map(([favTableId, ids]) => {
      const prismaModel = getModel(favTableId);
      if (!prismaModel) return [];

      return findAdsWithRelations(
        prismaModel,
        {
          where: {
            ...(activeOnly && { status: "ACTIVE" }),
            id: {
              in: ids,
            },
          },
        },
        adIncludeListRelations,
      );
    }),
  );

  return results.flat();
};

exports.getSectionsAds = async (req, res) => {
  try {
    kickLifecycleMaintenance();

    const { type, value } = req.query;
    const typeKey = String(type || "").trim();
    const normalizedType = typeKey.toLowerCase();
    const { page, limit, skip } = pagination(req.query);
    const userId = req.user?.id || null;
    const valueNumber = Number(value);
    const requestedTableId = req.query.table_id ? Number(req.query.table_id) : null;
    const table_id =
      normalizedType === "table" && !requestedTableId
        ? valueNumber
        : requestedTableId;
    const sectionField = sectionFieldByType[typeKey] || sectionFieldByType[normalizedType];
    const sectionValue = Number(value);
    const isGlobalSection = globalSectionTypes.has(normalizedType);
    const needsSpecificTable =
      specificTableSectionTypes.has(typeKey) ||
      specificTableSectionTypes.has(normalizedType);

    if (!typeKey || (!isGlobalSection && (!sectionField || !sectionValue))) {
      return res.status(400).json({
        success: false,
        message:
          "Invalid section params. Allowed types: governorate, gov, city, area, compound, category, subCategory, table, views, featured, favorites",
      });
    }

    if ((req.query.table_id || normalizedType === "table") && !table_id) {
      return res.status(400).json({
        success: false,
        message: "Invalid table_id",
      });
    }

    if (needsSpecificTable && !table_id) {
      return res.status(400).json({
        success: false,
        message: "table_id is required for category and subCategory sections",
      });
    }

    if (FAVORITE_SECTION_TYPES.includes(normalizedType) && !userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required for favorites section",
      });
    }

    const cacheKey = `sections:v3:${userId || "guest"}:${cacheHash(req.query)}:${page}:${limit}`;

    const cached = await getCache(cacheKey);
    if (cached) return res.json(cached);

    const where = {
      status: "ACTIVE",
    };

    if (sectionField) {
      where[sectionField] = sectionValue;
    }

    if (normalizedType === "featured" || normalizedType === "futured") {
      where.featured_priority = { gt: 0 };
    }

    const orderBy = getSectionOrderBy(normalizedType, req.query);

    if (FAVORITE_SECTION_TYPES.includes(normalizedType)) {
      const favorites = await prisma.AdFavorite.findMany({
        where: {
          user_id: userId,
          ...(table_id && { table_id }),
        },
        orderBy: {
          created_at: "desc",
        },
      });

      let ads = await loadFavoriteAds(favorites, true);

      const favoriteOrder = new Map(
        favorites.map((fav, index) => [`${fav.table_id}_${fav.entity_id}`, index]),
      );

      ads = ads
        .sort((a, b) => {
          const aIndex = favoriteOrder.get(`${a.table_id}_${a.id}`) ?? 0;
          const bIndex = favoriteOrder.get(`${b.table_id}_${b.id}`) ?? 0;
          return aIndex - bIndex;
        });

      const total = ads.length;
      const data = await enrichAds(
        ads.slice(skip, skip + limit),
        userId,
        "list",
        req.user,
      );

      const response = {
        success: true,
        data,
        pagination: {
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit),
        },
      };

      await setCache(cacheKey, response, 60);

      return res.json(response);
    }

    if (table_id) {
      const prismaModel = getModel(table_id);

      if (!prismaModel) {
        return res.status(400).json({
          success: false,
          message: "Invalid table_id",
        });
      }

      const [ads, total] = await Promise.all([
        findAdsWithRelations(
          prismaModel,
          {
            where,
            skip,
            take: limit,
            orderBy,
          },
          adIncludeListRelations,
        ),
        prismaModel.count({ where }),
      ]);

      const data = await enrichAds(ads, userId, "list", req.user);

      const response = {
        success: true,
        data,
        pagination: {
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit),
        },
      };

      await setCache(cacheKey, response, 60);

      return res.json(response);
    }

    const tables = getAvailableAdTables();
    const takePerTable = skip + limit;

    const tableResults = await Promise.all(
      tables.map(async ({ prismaModel }) => {
        const [records, count] = await Promise.all([
          findAdsWithRelations(
            prismaModel,
            {
              where,
              take: takePerTable,
              orderBy,
            },
            adIncludeListRelations,
          ),
          prismaModel.count({ where }),
        ]);

        return { records, count };
      }),
    );

    const total = tableResults.reduce((sum, result) => sum + result.count, 0);
    const ads = tableResults
      .flatMap((result) => result.records)
      .sort(compareSectionAds(normalizedType, req.query))
      .slice(skip, skip + limit);

    const data = await enrichAds(ads, userId, "list", req.user);

    const response = {
      success: true,
      data,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };

    await setCache(cacheKey, response, 60);

    res.json(response);
  } catch (err) {
    if (err instanceof Prisma.PrismaClientValidationError) {
      return res.status(400).json({ message: "Invalid data" });
    }

    console.error("getSectionsAds:", err);
    res.status(500).json({ message: "Server error" });
  }
};
exports.toggleFavorite = async (req, res) => {
  try {
    const userId = req.user.id;

    const entity_id = parsePositiveInt(req.params.entity_id);
    const table_id = parsePositiveInt(req.params.table_id);

    // =========================
    // TABLE
    // =========================
    const prismaModel = table_id ? getModel(table_id) : null;

    if (!prismaModel) {
      return res.status(400).json({
        message: "Invalid table_id",
      });
    }

    // =========================
    // CHECK AD EXISTS
    // =========================
    const ad = entity_id
      ? await prismaModel.findUnique({
          where: { id: entity_id },
          select: { id: true, status: true },
        })
      : null;

    if (!ad) {
      return res.status(404).json({
        message: "Ad not found",
      });
    }

    // =========================
    // CHECK EXISTING FAVORITE
    // =========================
    const existing = await prisma.AdFavorite.findUnique({
      where: {
        entity_id_table_id_user_id: {
          entity_id,
          table_id,
          user_id: userId,
        },
      },
    });

    // Only live ads can be newly favorited (removing always works).
    if (!existing && ad.status !== "ACTIVE") {
      return res.status(404).json({
        message: "Ad not found",
      });
    }

    // =========================
    // TOGGLE
    // =========================
    let updatedAd;

    if (existing) {
      const [, adAfterFavorite] = await prisma.$transaction([
        prisma.AdFavorite.delete({
          where: {
            entity_id_table_id_user_id: {
              entity_id,
              table_id,
              user_id: userId,
            },
          },
        }),

        prismaModel.update({
          where: { id: entity_id },

          data: {
            favorites_count: {
              decrement: 1,
            },
          },
          select: { favorites_count: true },
        }),
      ]);

      updatedAd = adAfterFavorite;
    } else {
      const [, adAfterFavorite] = await prisma.$transaction([
        prisma.AdFavorite.create({
          data: {
            entity_id,
            table_id,
            user_id: userId,
          },
        }),

        prismaModel.update({
          where: { id: entity_id },

          data: {
            favorites_count: {
              increment: 1,
            },
          },
          select: { favorites_count: true },
        }),
      ]);

      updatedAd = adAfterFavorite;
    }

    // =========================
    // CACHE (only this user's cached pages carry the isFavorite flag)
    // =========================
    await deleteCachePatterns([
      `ads:list:v6:${userId}:*`,
      `sections:v3:${userId}:*`,
      `userAds:*:${userId}:*`,
      `favorites:${userId}:*`,
    ]);

    // =========================
    // RESPONSE
    // =========================
    return res.json({
      success: true,
      isFavorite: !existing,
      favorites_count: Math.max(0, updatedAd.favorites_count),
      message: existing ? "Removed from favorites" : "Added to favorites",
    });
  } catch (err) {
    // double click: the unique constraint already holds the favorite
    if (err.code === "P2002") {
      return res.status(409).json({
        success: false,
        message: "Already in favorites",
      });
    }

    return sendAdError(res, err, "toggleFavorite", { success: false });
  }
};
exports.getFavorites = async (req, res) => {
  try {
    const userId = req.user.id;

    const favorites = await prisma.AdFavorite.findMany({
      where: {
        user_id: userId,
      },

      orderBy: {
        created_at: "desc",
      },
    });

    // =========================
    // FETCH ADS (all tables in parallel)
    // =========================
    const ads = await loadFavoriteAds(favorites, false);

    // =========================
    // ENRICH
    // =========================
    const data = await enrichAds(ads, userId, "list", req.user);

    return res.json({
      success: true,
      total: data.length,
      data,
    });
  } catch (err) {
    return sendAdError(res, err, "getFavorites", { success: false });
  }
};
