const prisma = require("../lib/prisma");
const getModel = require("../utils/ads/services/getModel");
const tableRegistry = require("../utils/ads/config/tableRegistry");
const { parsePositiveInt, clampInt } = require("../utils/validators");

// Bookings point to an ad through (entity_id, table_id). Older clients only
// send ad_id: those are vacation rentals (table 2).
const DEFAULT_BOOKING_TABLE = 2;
const BOOKING_STATUSES = ["PENDING", "BOOKED", "CLIENT_ARRIVED", "CLIENT_LEFT", "CANCELLED"];

// Never send password hashes / OTP codes of the person who booked.
const bookingUserSelect = {
  id: true,
  full_name: true,
  email: true,
  phone: true,
};

const isAdminUser = (user) =>
  Boolean(user && (user.is_super_admin || user.user_type === "ADMIN"));

const calculateTotalPrice = (ad, from_date, to_date) => {
  if (!ad) return null;

  const diffDays = Math.ceil(
    (new Date(to_date) - new Date(from_date)) / (1000 * 60 * 60 * 24),
  );

  if (!ad.price) return null;

  const price = Number(ad.price);

  switch (ad.rent_frequency) {
    case "DAY":
      return price * diffDays;
    case "WEEK":
      return price * Math.ceil(diffDays / 7);
    case "MONTH":
      return price * Math.ceil(diffDays / 30);
    case "YEAR":
      return price * Math.ceil(diffDays / 365);
    default:
      return null;
  }
};

const resolveTable = (value) => {
  const tableId = value === undefined ? DEFAULT_BOOKING_TABLE : parsePositiveInt(value);
  return tableId && tableRegistry[tableId]?.type === "rent" ? tableId : null;
};

// Attaches each booking's ad (with location) in one query per table.
const attachAds = async (bookings) => {
  const idsByTable = bookings.reduce((groups, booking) => {
    (groups[booking.table_id] ||= new Set()).add(booking.entity_id);
    return groups;
  }, {});

  const ads = await Promise.all(
    Object.entries(idsByTable).map(async ([tableId, ids]) => {
      const model = getModel(tableId);
      if (!model) return [];

      const rows = await model.findMany({
        where: { id: { in: [...ids] } },
        include: { country: true, governorate: true, city: true },
      });

      return rows.map((row) => [`${tableId}_${row.id}`, row]);
    }),
  );

  const byKey = new Map(ads.flat());

  return bookings.map((booking) => {
    const ad = byKey.get(`${booking.table_id}_${booking.entity_id}`) || null;
    return {
      ...booking,
      ad,
      total_price: calculateTotalPrice(ad, booking.from_date, booking.to_date),
    };
  });
};

const readPaging = (query) => {
  const page = clampInt(query.page, { min: 1, max: 100000, fallback: 1 });
  const limit = clampInt(query.limit, { min: 1, max: 100, fallback: 10 });
  return { page, limit, skip: (page - 1) * limit };
};

const readStatus = (status) =>
  status === undefined || status === "" ? undefined : BOOKING_STATUSES.includes(status) ? status : null;

const createBooking = async (req, res) => {
  try {
    const { from_date, to_date } = req.body;
    const user_id = req.user.id;
    const entityId = parsePositiveInt(req.body.entity_id ?? req.body.ad_id);
    const tableId = resolveTable(req.body.table_id);

    if (!entityId || !tableId || !from_date || !to_date)
      return res.status(400).json({ message: "Missing required fields" });

    const from = new Date(from_date);
    const to = new Date(to_date);

    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from >= to)
      return res.status(400).json({ message: "Invalid date range" });

    if (from < new Date(Date.now() - 24 * 60 * 60 * 1000))
      return res.status(400).json({ message: "Invalid date range" });

    const ad = await getModel(tableId).findUnique({
      where: { id: entityId },
    });

    if (!ad) return res.status(404).json({ message: "Ad not found" });

    // ❌ منع صاحب الإعلان من الحجز
    if ([ad.admin_id, ad.subuser_id, ad.user_id].includes(user_id)) {
      return res.status(403).json({ message: "You cannot book your own ad" });
    }

    if (ad.status !== "ACTIVE") {
      return res.status(400).json({ message: "Ad not available for booking" });
    }

    if (ad.available_from && from < ad.available_from)
      return res.status(400).json({ message: "Before available from" });

    if (ad.available_to && to > ad.available_to)
      return res.status(400).json({ message: "After available to" });

    const diffDays = (to - from) / (1000 * 60 * 60 * 24);

    if (ad.min_rent_period) {
      if (ad.min_rent_period_unit === "DAY" && diffDays < ad.min_rent_period)
        return res.status(400).json({ message: "Less than minimum days" });

      if (ad.min_rent_period_unit === "WEEK" && diffDays < ad.min_rent_period * 7)
        return res.status(400).json({ message: "Less than minimum weeks" });

      if (
        ad.min_rent_period_unit === "MONTH" &&
        diffDays < ad.min_rent_period * 30
      )
        return res.status(400).json({ message: "Less than minimum months" });
    }

    await prisma.$transaction(async (tx) => {
      // منع حجز مكرر لنفس المستخدم
      const existingUserBooking = await tx.booking.findFirst({
        where: {
          entity_id: entityId,
          table_id: tableId,
          user_id,
          status: { in: ["PENDING", "BOOKED"] },
        },
        select: { id: true },
      });

      if (existingUserBooking) {
        const error = new Error("You already have a booking for this ad");
        error.statusCode = 400;
        throw error;
      }

      // منع التعارض مع حجوزات تانية
      const conflicting = await tx.booking.findFirst({
        where: {
          entity_id: entityId,
          table_id: tableId,
          status: { in: ["PENDING", "BOOKED"] },
          AND: [{ from_date: { lt: to } }, { to_date: { gt: from } }],
        },
        select: { id: true },
      });

      if (conflicting) {
        const error = new Error("Dates conflict with another booking");
        error.statusCode = 400;
        throw error;
      }

      await tx.booking.create({
        data: {
          entity_id: entityId,
          table_id: tableId,
          user_id,
          from_date: from,
          to_date: to,
          status: "PENDING",
        },
      });
    });

    res.status(201).json({ message: "Booking created and pending approval" });
  } catch (err) {
    if (err.statusCode === 400) {
      return res.status(400).json({ message: err.message });
    }

    console.error("createBooking:", err);
    return res.status(500).json({ message: "Server error" });
  }
};

const updateBookingStatus = async (req, res) => {
  try {
    const bookingId = parsePositiveInt(req.params.bookingId);
    const { status } = req.body; // BOOKED, CLIENT_ARRIVED, CLIENT_LEFT, CANCELLED

    const booking = bookingId
      ? await prisma.booking.findUnique({ where: { id: bookingId } })
      : null;

    if (!booking) return res.status(404).json({ message: "Booking not found" });

    const ad = await getModel(booking.table_id)?.findUnique({
      where: { id: booking.entity_id },
      select: { admin_id: true },
    });

    // ✅ التحقق من الصلاحية: سوبر أدمن أو admin_id تبع الإعلان
    const isSuperAdmin = req.user.is_super_admin;
    const isAssignedAdmin = Boolean(ad && ad.admin_id === req.user.id);

    if (!isSuperAdmin && !isAssignedAdmin) {
      return res
        .status(403)
        .json({ message: "Not authorized to manage this booking" });
    }

    const validStatuses = [
      "BOOKED",
      "CLIENT_ARRIVED",
      "CLIENT_LEFT",
      "CANCELLED",
    ];

    if (!validStatuses.includes(status)) {
      return res.status(400).json({ message: "Invalid status" });
    }

    await prisma.$transaction(async (tx) => {
      await tx.booking.update({
        where: { id: booking.id },
        data: { status },
      });

      // إذا تمت الموافقة (BOOKED)، نلغي باقي الحجوزات المتعارضة
      if (status === "BOOKED") {
        await tx.booking.updateMany({
          where: {
            entity_id: booking.entity_id,
            table_id: booking.table_id,
            id: { not: booking.id },
            status: "PENDING",
            AND: [
              { from_date: { lt: booking.to_date } },
              { to_date: { gt: booking.from_date } },
            ],
          },
          data: { status: "CANCELLED" },
        });
      }
    });

    res.json({ message: `Booking ${status.toLowerCase()} successfully` });
  } catch (err) {
    console.error("updateBookingStatus:", err);
    res.status(500).json({ message: "Server error" });
  }
};

const updateBooking = async (req, res) => {
  try {
    const bookingId = parsePositiveInt(req.params.bookingId);
    const { from_date, to_date } = req.body;

    const booking = bookingId
      ? await prisma.booking.findUnique({ where: { id: bookingId } })
      : null;

    if (!booking) return res.status(404).json({ message: "Booking not found" });

    if (booking.user_id !== req.user.id)
      return res.status(403).json({ message: "Not authorized" });

    if (booking.status !== "PENDING")
      return res
        .status(400)
        .json({ message: "Cannot update approved booking" });

    const from = new Date(from_date);
    const to = new Date(to_date);

    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from >= to)
      return res.status(400).json({ message: "Invalid date range" });

    const conflicting = await prisma.booking.findFirst({
      where: {
        entity_id: booking.entity_id,
        table_id: booking.table_id,
        id: { not: booking.id },
        status: { in: ["PENDING", "BOOKED"] },
        AND: [{ from_date: { lt: to } }, { to_date: { gt: from } }],
      },
      select: { id: true },
    });

    if (conflicting)
      return res.status(400).json({ message: "Dates conflict with another booking" });

    await prisma.booking.update({
      where: { id: booking.id },
      data: { from_date: from, to_date: to },
    });

    res.json({ message: "Booking updated successfully" });
  } catch (err) {
    console.error("updateBooking:", err);
    res.status(500).json({ message: "Server error" });
  }
};

const getUserBookings = async (req, res) => {
  try {
    const { page, limit, skip } = readPaging(req.query);
    const status = readStatus(req.query.status);
    if (status === null) return res.status(400).json({ message: "Invalid status" });

    const where = { user_id: req.user.id, ...(status && { status }) };

    const [bookings, total] = await Promise.all([
      prisma.booking.findMany({
        where,
        orderBy: { created_at: "desc" },
        skip,
        take: limit,
      }),
      prisma.booking.count({ where }),
    ]);

    res.json({
      bookings: await attachAds(bookings),
      pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
    });
  } catch (err) {
    console.error("getUserBookings:", err);
    res.status(500).json({ message: "Server error" });
  }
};

const getAllBookings = async (req, res) => {
  try {
    if (!isAdminUser(req.user))
      return res.status(403).json({ message: "Not authorized" });

    const { page, limit, skip } = readPaging(req.query);
    const status = readStatus(req.query.status);
    if (status === null) return res.status(400).json({ message: "Invalid status" });

    const where = status ? { status } : {};

    const [bookings, total] = await Promise.all([
      prisma.booking.findMany({
        where,
        orderBy: { created_at: "desc" },
        skip,
        take: limit,
        include: { user: { select: bookingUserSelect } },
      }),
      prisma.booking.count({ where }),
    ]);

    res.json({
      bookings: await attachAds(bookings),
      pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
    });
  } catch (err) {
    console.error("getAllBookings:", err);
    res.status(500).json({ message: "Server error" });
  }
};

const getBookingsByAd = async (req, res) => {
  try {
    const adId = parsePositiveInt(req.params.adId);
    const tableId = resolveTable(req.query.table_id);
    const { page, limit, skip } = readPaging(req.query);
    const status = readStatus(req.query.status);

    if (!adId || !tableId) return res.status(404).json({ message: "Ad not found" });
    if (status === null) return res.status(400).json({ message: "Invalid status" });

    // التحقق من وجود الإعلان
    const ad = await getModel(tableId).findUnique({
      where: { id: adId },
    });

    if (!ad) return res.status(404).json({ message: "Ad not found" });

    // صلاحية: صاحب الإعلان أو أدمن
    const isOwner = [ad.admin_id, ad.subuser_id, ad.user_id].includes(req.user.id);
    const isAdmin = isAdminUser(req.user);

    if (!isOwner && !isAdmin) {
      return res
        .status(403)
        .json({ message: "Not authorized to view these bookings" });
    }

    const where = { entity_id: adId, table_id: tableId, ...(status && { status }) };

    const [bookings, total] = await Promise.all([
      prisma.booking.findMany({
        where,
        orderBy: { created_at: "desc" },
        skip,
        take: limit,
        include: { user: { select: bookingUserSelect } },
      }),
      prisma.booking.count({ where }),
    ]);

    const bookingsWithPrice = bookings.map((b) => ({
      ...b,
      total_price: calculateTotalPrice(ad, b.from_date, b.to_date),
    }));

    res.json({
      bookings: bookingsWithPrice,
      pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
    });
  } catch (err) {
    console.error("getBookingsByAd:", err);
    res.status(500).json({ message: "Server error" });
  }
};

module.exports = {
  createBooking,
  updateBookingStatus,
  updateBooking,
  getUserBookings,
  getAllBookings,
  getBookingsByAd,
};
