const prisma = require("../lib/prisma");
const { parsePositiveInt } = require("../utils/validators");

const serverError = (res, label, error) => {
  console.error(`${label}:`, error);
  return res.status(500).json({
    message: "Server error",
  });
};

exports.createSubscriptionRequest = async (req, res) => {
  try {
    const userId = req.user.id;

    const user = await prisma.Users.findUnique({
      where: { id: userId },
      select: { id: true, user_type: true },
    });

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    // Only regular users can ask to become subscribers.
    if (user.user_type !== "USER") {
      return res.status(400).json({
        message: "Only regular users can request a subscription",
      });
    }

    const existingRequest = await prisma.subscriptionRequests.findFirst({
      where: {
        user_id: userId,
        status: "pending",
      },
    });

    if (existingRequest) {
      return res.status(400).json({
        message: "You already have a pending request",
      });
    }

    const request = await prisma.subscriptionRequests.create({
      data: {
        user_id: userId,
      },
    });

    res.json({
      message: "Subscription request submitted",
      data: request,
    });
  } catch (error) {
    serverError(res, "createSubscriptionRequest", error);
  }
};
exports.getSubscriptionRequests = async (req, res) => {
  try {
    const requests = await prisma.subscriptionRequests.findMany({
      include: {
        user: {
          select: {
            id: true,
            full_name: true,
            email: true,
            phone: true,
          },
        },
      },
      orderBy: {
        created_at: "desc",
      },
    });

    res.json(requests);
  } catch (error) {
    serverError(res, "getSubscriptionRequests", error);
  }
};

// Loads a request that is still pending, or answers 400/404.
const loadPendingRequest = async (req, res) => {
  const id = parsePositiveInt(req.params.id);

  const request = id
    ? await prisma.subscriptionRequests.findUnique({ where: { id } })
    : null;

  if (!request) {
    res.status(404).json({ message: "Request not found" });
    return null;
  }

  if (request.status !== "pending") {
    res.status(400).json({ message: "Request already reviewed" });
    return null;
  }

  return request;
};

exports.approveSubscriptionRequest = async (req, res) => {
  try {
    const adminId = req.user.id;
    const request = await loadPendingRequest(req, res);
    if (!request) return;

    const user = await prisma.users.findUnique({
      where: { id: request.user_id },
      select: { id: true, user_type: true, is_super_admin: true },
    });

    // never downgrade an admin through this endpoint
    if (!user || user.user_type === "ADMIN" || user.is_super_admin) {
      return res.status(400).json({ message: "User cannot become a subscriber" });
    }

    await prisma.$transaction([
      prisma.subscriptionRequests.update({
        where: { id: request.id },
        data: {
          status: "approved",
          reviewed_by: adminId,
          reviewed_at: new Date(),
        },
      }),
      prisma.users.update({
        where: { id: request.user_id },
        data: {
          user_type: "SUBUSER",
        },
      }),
    ]);

    res.json({
      message: "Request approved",
    });
  } catch (error) {
    serverError(res, "approveSubscriptionRequest", error);
  }
};
exports.rejectSubscriptionRequest = async (req, res) => {
  try {
    const { rejection_reason } = req.body;
    const adminId = req.user.id;

    if (
      rejection_reason !== undefined &&
      rejection_reason !== null &&
      (typeof rejection_reason !== "string" || rejection_reason.length > 2000)
    ) {
      return res.status(400).json({ message: "Invalid rejection_reason" });
    }

    const request = await loadPendingRequest(req, res);
    if (!request) return;

    await prisma.subscriptionRequests.update({
      where: { id: request.id },
      data: {
        status: "rejected",
        rejection_reason,
        reviewed_by: adminId,
        reviewed_at: new Date(),
      },
    });

    res.json({
      message: "Request rejected",
    });
  } catch (error) {
    serverError(res, "rejectSubscriptionRequest", error);
  }
};

// The SubscriptionRequests table is not part of the current Prisma schema /
// database, so these endpoints cannot work yet. Answer clearly instead of
// crashing with a TypeError on every call.
if (!prisma.subscriptionRequests) {
  const unavailable = (req, res) =>
    res.status(503).json({ message: "Subscription requests are not available" });

  [
    "createSubscriptionRequest",
    "getSubscriptionRequests",
    "approveSubscriptionRequest",
    "rejectSubscriptionRequest",
  ].forEach((name) => {
    exports[name] = unavailable;
  });
}
