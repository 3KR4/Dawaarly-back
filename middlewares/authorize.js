exports.authorize = (...allowedRoles) => {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ message: "Unauthorized" });
    }

    const { user_type, is_super_admin } = req.user;

    // Super admins pass every role check that allows SUPER_ADMIN, and every
    // ADMIN check (a super admin is always an admin as well).
    if (
      is_super_admin &&
      (allowedRoles.includes("SUPER_ADMIN") || allowedRoles.includes("ADMIN"))
    ) {
      return next();
    }

    if (!allowedRoles.includes(user_type)) {
      return res.status(403).json({ message: "Forbidden" });
    }

    next();
  };
};
