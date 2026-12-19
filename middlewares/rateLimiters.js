const { rateLimit, ipKeyGenerator } = require("express-rate-limit");

// Comma separated IPs that are never rate limited (e.g. the Next.js server
// that renders pages and calls this API on behalf of many visitors).
const allowlist = new Set(
  String(process.env.RATE_LIMIT_ALLOWLIST || "")
    .split(",")
    .map((ip) => ip.trim())
    .filter(Boolean),
);

const isAllowlisted = (req) => allowlist.has(req.ip);

// Server-side rendering on the frontend host (Hostinger) calls this API for
// every visitor, so those requests share a handful of server IPs. They must
// not hit the per-IP flood limit, or busy pages/crawlers would break the site.
// Extra prefixes can be added with RATE_LIMIT_TRUSTED_PREFIXES.
const trustedPrefixes = [
  "2a02:4780:",
  ...String(process.env.RATE_LIMIT_TRUSTED_PREFIXES || "")
    .split(",")
    .map((prefix) => prefix.trim().toLowerCase())
    .filter(Boolean),
];

const normalizeIp = (ip) => String(ip || "").toLowerCase().replace(/^::ffff:/, "");

const isFrontendServer = (req) => {
  const ip = normalizeIp(req.ip);
  return ip === "::1" || ip === "127.0.0.1" || trustedPrefixes.some((prefix) => ip.startsWith(prefix));
};

const createLimiter = ({ windowMs, limit, message, skip, ...options }) =>
  rateLimit({
    windowMs,
    limit,
    ...options,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: { message },
    skip: (req, res) =>
      req.method === "OPTIONS" || isAllowlisted(req) || Boolean(skip?.(req, res)),
  });

// Broad safety net against floods/scrapers; generous for real users.
const globalLimiter = createLimiter({
  windowMs: 60 * 1000,
  limit: Number(process.env.RATE_LIMIT_PER_MINUTE) || 600,
  message: "Too many requests, please try again later",
  skip: isFrontendServer,
});

// Password reset / forgot password: stops OTP guessing and email bombing.
const passwordResetLimiter = createLimiter({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  message: "Too many requests, please try again later",
});

// Ad creation: anonymous posting is allowed, so cap spam per IP.
const createAdLimiter = createLimiter({
  windowMs: 60 * 60 * 1000,
  limit: (req) => (req.user ? 100 : 15),
  message: "Too many ads created, please try again later",
});

const uploadLimiter = createLimiter({
  windowMs: 60 * 60 * 1000,
  limit: (req) => (req.user ? 600 : 60),
  message: "Too many uploads, please try again later",
});

// Login brute force: only failed attempts count, per IP and per IP+email.
const emailKey = (req) =>
  `${ipKeyGenerator(req.ip || "")}:${String(req.body?.email || "").trim().toLowerCase().slice(0, 191)}`;

const loginIpLimiter = createLimiter({
  windowMs: 15 * 60 * 1000,
  limit: 50,
  skipSuccessfulRequests: true,
  message: "Too many login attempts, please try again later",
});

const loginAccountLimiter = createLimiter({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  skipSuccessfulRequests: true,
  keyGenerator: emailKey,
  message: "Too many login attempts, please try again later",
});

// Register / verify / resend OTP: stops email bombing and account spam.
const accountLimiter = createLimiter({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  message: "Too many requests, please try again later",
});

// Renewal requests e-mail every admin: keep them rare per IP.
const renewalLimiter = createLimiter({
  windowMs: 60 * 60 * 1000,
  limit: 20,
  message: "Too many requests, please try again later",
});

const searchLimiter = createLimiter({
  windowMs: 60 * 1000,
  limit: 120,
  message: "Too many requests, please try again later",
});

module.exports = {
  globalLimiter,
  passwordResetLimiter,
  loginIpLimiter,
  loginAccountLimiter,
  accountLimiter,
  createAdLimiter,
  renewalLimiter,
  uploadLimiter,
  searchLimiter,
};
