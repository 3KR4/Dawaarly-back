const jwt = require("jsonwebtoken");

// Shared by authenticate / optionalAuth.
const readToken = (req) => {
  const authHeader = req.headers["authorization"] || req.headers["x-api-key"];
  if (!authHeader || typeof authHeader !== "string") return null;

  // Accept "Bearer <token>" or the raw token.
  const token = authHeader.startsWith("Bearer ")
    ? authHeader.slice(7).trim()
    : authHeader.trim();

  return token || null;
};

const verifyAccessToken = (token) => {
  // Pin the algorithm so a token signed any other way is rejected.
  const decoded = jwt.verify(token, process.env.JWT_SECRET, {
    algorithms: ["HS256"],
  });

  const id = Number(decoded?.id);
  if (!Number.isInteger(id) || id <= 0) {
    throw new Error("Invalid token payload");
  }

  return {
    id,
    user_type: decoded.role, // USER / SUBUSER / ADMIN
    is_super_admin: decoded.is_super_admin === true,
    permissions: Array.isArray(decoded.permissions) ? decoded.permissions : [],
  };
};

exports.readToken = readToken;
exports.verifyAccessToken = verifyAccessToken;

exports.authenticate = (req, res, next) => {
  const token = readToken(req);

  if (!token) return res.status(401).json({ message: "No token provided" });

  try {
    req.user = verifyAccessToken(token);
    next();
  } catch (err) {
    return res.status(401).json({ message: "Invalid or expired token" });
  }
};
