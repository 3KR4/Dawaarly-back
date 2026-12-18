const getModel = require("../utils/ads/services/getModel");
const { parsePositiveInt } = require("../utils/validators");

// Lets the ad's owner, a super admin, or an admin holding UPDATE_AD through,
// and hands the loaded ad to the controller (req.ad) to avoid a 2nd query.
exports.authorizeOwnerOrSuperAdmin = async (req, res, next) => {
  try {
    const tableId = parsePositiveInt(req.params.table_id);
    const adId = parsePositiveInt(req.params.adId);
    const prismaModel = tableId ? getModel(tableId) : null;

    if (!prismaModel) {
      return res.status(400).json({
        message: "Invalid table_id",
      });
    }

    if (!adId) {
      return res.status(400).json({
        message: "Invalid adId",
      });
    }

    const ad = await prismaModel.findUnique({
      where: { id: adId },
    });

    if (!ad) {
      return res.status(404).json({
        message: `Ad ${adId} not found`,
      });
    }

    const user = req.user;
    const isSuperAdmin = user?.is_super_admin === true;
    const canUpdateAnyAd =
      user?.user_type === "ADMIN" && user.permissions?.includes("UPDATE_AD");
    const isOwner =
      ad.subuser_id === user.id ||
      ad.user_id === user.id ||
      ad.admin_id === user.id;

    if (!isOwner && !isSuperAdmin && !canUpdateAnyAd) {
      return res.status(403).json({
        message: "Not allowed",
      });
    }

    req.ad = ad;

    next();
  } catch (err) {
    console.error("authorizeOwnerOrSuperAdmin:", err.message);

    return res.status(500).json({
      message: "Server Error",
    });
  }
};
