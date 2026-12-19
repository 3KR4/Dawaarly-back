const prisma = require("../lib/prisma");
const cloudinary = require("../utils/cloudinary");
const getModel = require("../utils/ads/services/getModel");
const { parsePositiveInt } = require("../utils/validators");
const { deleteCachePatterns } = require("../utils/redis");

const OVERLAY_PUBLIC_ID = "dawaarly_logo_shadow_xfhq09";
const OVERLAY_GRAVITIES = [
  "north_west",
  "north_east",
  "south_west",
  "south_east",
  "north",
  "south",
  "east",
  "west",
];

const getRandomOverlayTransformation = () => {
  const gravity =
    OVERLAY_GRAVITIES[Math.floor(Math.random() * OVERLAY_GRAVITIES.length)];

  return {
    overlay: OVERLAY_PUBLIC_ID,
    gravity,
    width: 0.31,
    flags: "relative",
    opacity: 70,
    x: 18,
    y: 18,
  };
};

const getUploadTransformations = (entityType) => {
  if (entityType === "AD") {
    return [
      // Keep ad images within a reasonable max size before storing them.
      {
        width: 1200,
        height: 1200,
        crop: "limit",
      },
      getRandomOverlayTransformation(),
      {
        fetch_format: "auto",
        quality: "auto:eco",
        flags: "progressive",
      },
    ];
  }

  return [{ fetch_format: "auto" }, { quality: "auto:good" }];
};

const normalizeOrderValues = (orders) => {
  if (orders === undefined || orders === null) return [];

  const rawOrders = Array.isArray(orders) ? orders : String(orders).split(",");

  return rawOrders.map((order) => {
    const normalizedOrder = Number(order);
    return Number.isFinite(normalizedOrder) ? normalizedOrder : null;
  });
};

// =========================
// HELPER: Upload Single Image
// =========================
const uploadSingleImage = (
  file,
  entityType,
  entityId,
  tableId,
  order,
  isCover,
) => {
  return new Promise((resolve, reject) => {
    const uploadStream = cloudinary.uploader.upload_stream(
      {
        folder: `${entityType.toLowerCase()}/${entityId}`,
        transformation: getUploadTransformations(entityType),
      },
      async (error, result) => {
        if (error) return reject(error);

        try {
          const image = await prisma.Images.create({
            data: {
              entity_type: entityType,
              entity_id: entityId,

              // only for ADS (optional for others)
              table_id: tableId || 0,

              public_id: result.public_id,
              secure_url: result.secure_url,

              is_cover: isCover,
              order: order,
            },
          });

          resolve(image);
        } catch (dbErr) {
          reject(dbErr);
        }
      },
    );

    uploadStream.end(file.buffer);
  });
};

// =========================
// AUTHORIZATION
// =========================
// Before this, anyone could upload to (and any logged-in user could delete or
// reorder) the images of ANY ad, blog or slider.
const ENTITY_TYPES = new Set(["AD", "BLOG", "SLIDER"]);
const MAX_IMAGES_PER_ENTITY = { AD: 25, BLOG: 100, SLIDER: 5 };
// An anonymous poster uploads right after creating the ad (same browser).
const ANONYMOUS_UPLOAD_WINDOW_MS = 2 * 60 * 60 * 1000;

const isAdminUser = (user) =>
  Boolean(user && (user.is_super_admin || user.user_type === "ADMIN"));

const canManageAnyAd = (user) =>
  Boolean(
    user &&
      (user.is_super_admin ||
        (user.user_type === "ADMIN" &&
          (user.permissions?.includes("UPDATE_AD") ||
            user.permissions?.includes("CREATE_AD")))),
  );

const deny = (status, message) => ({ ok: false, status, message });

const authorizeEntity = async (req, { entityType, entityId, tableId, action }) => {
  const user = req.user;

  if (entityType !== "AD") {
    if (!user) return deny(401, "No token provided");
    return isAdminUser(user) ? { ok: true } : deny(403, "Forbidden");
  }

  const prismaModel = tableId ? getModel(tableId) : null;
  if (!prismaModel) return deny(400, "Invalid table_id");

  const ad = await prismaModel.findUnique({
    where: { id: entityId },
    select: {
      id: true,
      admin_id: true,
      subuser_id: true,
      user_id: true,
      anonymous_id: true,
      created_at: true,
    },
  });

  if (!ad) return deny(404, "Ad not found");

  if (user) {
    const isOwner = [ad.admin_id, ad.subuser_id, ad.user_id]
      .filter(Boolean)
      .includes(user.id);

    return isOwner || canManageAnyAd(user) ? { ok: true } : deny(403, "Not allowed");
  }

  // Guest: only uploading to the anonymous ad they just created, from the
  // same IP that created it.
  if (action !== "upload" || !ad.anonymous_id) {
    return deny(401, "No token provided");
  }

  if (Date.now() - new Date(ad.created_at).getTime() > ANONYMOUS_UPLOAD_WINDOW_MS) {
    return deny(403, "Not allowed");
  }

  const anonymous = await prisma.Anonymous.findUnique({
    where: { id: ad.anonymous_id },
    select: { ip_address: true },
  });

  const requestIp = req.ip || req.socket?.remoteAddress || null;

  if (!anonymous?.ip_address || anonymous.ip_address !== requestIp) {
    return deny(403, "Not allowed");
  }

  return { ok: true };
};

const parseEntityParams = (params) => {
  const entityType = String(params.entity_type || "").toUpperCase();
  const entityId = parsePositiveInt(params.entity_id);
  const tableId =
    params.table_id === undefined ? null : parsePositiveInt(params.table_id);

  return { entityType, entityId, tableId };
};

const imageCaches = (entityType) =>
  deleteCachePatterns(
    entityType === "AD"
      ? ["ads:list:*", "userAds:*", "sections:*"]
      : entityType === "SLIDER"
        ? ["sliders:*"]
        : ["blogs:*"],
  );

// =========================
// UPLOAD IMAGES
// =========================
exports.uploadImages = async (req, res) => {
  try {
    const { entityType, entityId, tableId } = parseEntityParams(req.params);

    const coverIndex =
      req.body.cover_index !== undefined ? Number(req.body.cover_index) : 0;
    const requestedOrders = normalizeOrderValues(req.body.orders);

    if (!ENTITY_TYPES.has(entityType) || !entityId) {
      return res.status(400).json({
        message: "entity_type and entity_id are required",
      });
    }

    if (!req.files || req.files.length === 0) {
      return res.status(400).json({
        message: "No files uploaded",
      });
    }

    const access = await authorizeEntity(req, {
      entityType,
      entityId,
      tableId,
      action: "upload",
    });

    if (!access.ok) {
      return res.status(access.status).json({ message: access.message });
    }

    // AD images are keyed by (table, ad); blog / slider images use table 0.
    const storedTableId = entityType === "AD" ? tableId : null;
    const scope = {
      entity_type: entityType,
      entity_id: entityId,
      ...(storedTableId !== null ? { table_id: storedTableId } : {}),
    };

    const [lastImage, existingCount] = await Promise.all([
      prisma.Images.findFirst({
        where: scope,
        orderBy: [{ order: "desc" }, { id: "desc" }],
        select: { order: true },
      }),
      prisma.Images.count({ where: scope }),
    ]);

    if (existingCount + req.files.length > MAX_IMAGES_PER_ENTITY[entityType]) {
      return res.status(400).json({
        message: `Maximum ${MAX_IMAGES_PER_ENTITY[entityType]} images allowed`,
      });
    }

    const nextOrderStart = lastImage ? lastImage.order + 1 : 0;

    const uploadedImages = await Promise.all(
      req.files.map((file, index) =>
        uploadSingleImage(
          file,
          entityType,
          entityId,
          storedTableId,
          requestedOrders[index] ?? nextOrderStart + index,
          index === coverIndex,
        ),
      ),
    );

    await imageCaches(entityType);

    const response = uploadedImages.map((img) => ({
      id: img.id,
      url: img.secure_url,
      is_cover: img.is_cover,
      order: img.order,
    }));

    return res.status(201).json(response);
  } catch (err) {
    console.error("uploadImages:", err);

    return res.status(500).json({
      message: "Server Error",
    });
  }
};

// Loads an image and checks it belongs to the entity in the URL and that the
// caller may manage that entity.
const loadManagedImage = async (req) => {
  const { entityType, entityId } = parseEntityParams(req.params);
  const imageId = parsePositiveInt(req.params.imageId);

  if (!ENTITY_TYPES.has(entityType) || !entityId || !imageId) {
    return { error: deny(400, "Invalid image or entity id") };
  }

  const image = await prisma.Images.findUnique({
    where: { id: imageId },
  });

  if (!image) {
    return { error: deny(404, "Image not found") };
  }

  if (image.entity_type !== entityType || image.entity_id !== entityId) {
    return { error: deny(400, "Image does not belong to the entity") };
  }

  const access = await authorizeEntity(req, {
    entityType,
    entityId,
    tableId: image.table_id,
    action: "manage",
  });

  if (!access.ok) return { error: access };

  return { image, entityType, entityId, imageId };
};

// =========================
// DELETE IMAGE
// =========================
exports.deleteImage = async (req, res) => {
  try {
    const loaded = await loadManagedImage(req);
    if (loaded.error) {
      return res.status(loaded.error.status).json({ message: loaded.error.message });
    }

    const { image, entityType, entityId, imageId } = loaded;

    await cloudinary.uploader.destroy(image.public_id);

    await prisma.$transaction(async (tx) => {
      await tx.Images.delete({
        where: { id: imageId },
      });

      if (!image.is_cover) return;

      const baseWhere = {
        entity_type: entityType,
        entity_id: entityId,
        ...(image.table_id !== null && image.table_id !== undefined
          ? { table_id: image.table_id }
          : {}),
      };

      const nextCover = await tx.Images.findFirst({
        where: {
          ...baseWhere,
          OR: [
            { order: { gt: image.order } },
            { order: image.order, id: { gt: image.id } },
          ],
        },
        orderBy: [{ order: "asc" }, { id: "asc" }],
      });

      const fallbackCover = nextCover
        ? null
        : await tx.Images.findFirst({
            where: baseWhere,
            orderBy: [{ order: "asc" }, { id: "asc" }],
          });

      const newCover = nextCover || fallbackCover;
      if (!newCover) return;

      await tx.Images.update({
        where: { id: newCover.id },
        data: { is_cover: true },
      });
    });

    await imageCaches(entityType);

    return res.status(200).json({ message: "Image deleted successfully" });
  } catch (err) {
    console.error("deleteImage:", err);

    return res.status(500).json({
      message: "Server Error",
    });
  }
};

// =========================
// UPDATE IMAGE
// =========================
exports.updateImage = async (req, res) => {
  try {
    const loaded = await loadManagedImage(req);
    if (loaded.error) {
      return res.status(loaded.error.status).json({ message: loaded.error.message });
    }

    const { image, entityType, entityId, imageId } = loaded;

    const is_cover = req.body.is_cover;
    const order = req.body.order;
    const nextOrder = order !== undefined ? Number(order) : image.order;

    if (!Number.isInteger(nextOrder) || nextOrder < 0 || nextOrder > 100000) {
      return res.status(400).json({ message: "order must be a non-negative integer" });
    }

    // =========================
    // COVER LOGIC
    // =========================
    if (is_cover === true || is_cover === "true") {
      await prisma.Images.updateMany({
        where: {
          entity_type: entityType,
          entity_id: entityId,
          // without this, the cover of a same-id ad in another table was reset
          ...(image.table_id !== null && image.table_id !== undefined
            ? { table_id: image.table_id }
            : {}),
        },
        data: { is_cover: false },
      });
    }

    await prisma.Images.update({
      where: { id: imageId },
      data: {
        is_cover:
          is_cover !== undefined
            ? is_cover === true || is_cover === "true"
            : image.is_cover,

        order: nextOrder,
      },
    });

    await imageCaches(entityType);

    return res.status(200).json({ message: "Image updated successfully" });
  } catch (err) {
    console.error("updateImage:", err);

    return res.status(500).json({
      message: "Server Error",
    });
  }
};
