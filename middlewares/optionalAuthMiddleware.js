const { readToken, verifyAccessToken } = require("./authMiddleware");

// Attaches req.user when a valid token is sent, otherwise continues as guest.
exports.optionalAuth = (req, res, next) => {
  const token = readToken(req);

  if (!token) {
    req.user = null;
    return next();
  }

  try {
    req.user = verifyAccessToken(token);
  } catch {
    // Expired/invalid tokens are normal here (guest pages): treat as guest.
    req.user = null;
  }

  next();
};
