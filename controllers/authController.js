const prisma = require("../lib/prisma");

const bcrypt = require("bcrypt");
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const { sendVerificationEmail } = require("../utils/sendEmail");
const { rateLimit } = require("express-rate-limit");
const { incrementCounter, deleteKey } = require("../utils/redis");
const {
  parsePositiveInt,
  parseOptionalId,
  isEmail,
  isSafeLink,
  clampInt,
} = require("../utils/validators");
const tableRegistry = require("../utils/ads/config/tableRegistry");
const getModel = require("../utils/ads/services/getModel");

const {
  checkSuperAdminPriority,
} = require("../middlewares/checkSuperAdminPriority");

const normalizePermissions = (permissions) => {
  if (!permissions) return [];
  if (Array.isArray(permissions)) {
    return [...new Set(permissions.filter(Boolean))];
  }

  if (typeof permissions === "string") {
    const trimmed = permissions.trim();
    if (!trimmed) return [];

    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return normalizePermissions(parsed);
    } catch (_) {
      return normalizePermissions(
        trimmed
          .split(",")
          .map((permission) => permission.trim())
          .filter(Boolean),
      );
    }

    return [trimmed];
  }

  return [];
};

const getUserPermissions = (user) => {
  return normalizePermissions(user?.permissions);
};

const serializePermissions = (permissions) => normalizePermissions(permissions);

const normalizeInterests = (interests) => {
  if (!interests) return [];
  if (Array.isArray(interests))
    return interests.filter((item) => item !== null && item !== undefined);

  if (typeof interests === "string") {
    const trimmed = interests.trim();
    if (!trimmed) return [];

    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return normalizeInterests(parsed);
    } catch (_) {
      return trimmed
        .split(",")
        .map((item) => Number(item.trim()) || item.trim())
        .filter(Boolean);
    }
  }

  return [];
};

const serializeInterests = (interests) =>
  JSON.stringify(normalizeInterests(interests));

const normalizeLanguage = (language) => {
  if (language === undefined || language === null || language === "") {
    return undefined;
  }

  return ["ar", "en"].includes(language) ? language : null;
};

const normalizeTheme = (theme) => {
  if (theme === undefined || theme === null || theme === "") {
    return undefined;
  }

  return ["light", "dark"].includes(theme) ? theme : null;
};

// ================= RATE LIMIT =================
const authLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 5,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: {
    message: "Too many requests, please try again later",
  },
});

const otpLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 3,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: {
    message: "Too many OTP attempts, try again later",
  },
});

// ================= INPUT HELPERS =================
const GENDERS = ["MALE", "FEMALE"];
const USER_TYPES = ["USER", "ADMIN", "SUBUSER"];
const PASSWORD_MIN = 8;
const PASSWORD_MAX = 128; // bcrypt only uses the first 72 bytes anyway

const cleanEmail = (email) =>
  typeof email === "string" ? email.trim() : "";

const isValidPassword = (password) =>
  typeof password === "string" &&
  password.length >= PASSWORD_MIN &&
  password.length <= PASSWORD_MAX;

const cleanText = (value, max = 255) => {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string") return NaN;
  const trimmed = value.trim();
  return trimmed.length <= max ? trimmed : NaN;
};

const isInvalid = (value) => typeof value === "number" && Number.isNaN(value);

// Cryptographically secure 6 digit code (Math.random is predictable).
const generateOtp = () => crypto.randomInt(100000, 1000000).toString();

const safeEqual = (a, b) => {
  const left = Buffer.from(String(a ?? ""));
  const right = Buffer.from(String(b ?? ""));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
};

// Compared against when the email does not exist so the response time does
// not reveal which emails are registered.
const DUMMY_PASSWORD_HASH = bcrypt.hashSync("dawaarly-timing-guard", 10);

// ================= OTP BRUTE-FORCE GUARD =================
// The per-IP limiter alone can be bypassed by rotating IPs, so wrong codes are
// also counted per account. After MAX_OTP_FAILURES the code is burned and the
// user must request a new one.
const MAX_OTP_FAILURES = 5;
const OTP_FAILURE_WINDOW = 15 * 60; // seconds
const memoryOtpFailures = new Map();

const otpFailureKey = (scope, email) =>
  `otp:fail:${scope}:${String(email).toLowerCase()}`;

const registerOtpFailure = async (scope, email) => {
  const key = otpFailureKey(scope, email);
  const count = await incrementCounter(key, OTP_FAILURE_WINDOW);
  if (count !== null) return count;

  // Redis unavailable: per-process fallback.
  const now = Date.now();
  const entry = memoryOtpFailures.get(key);
  const fresh = entry && entry.expires > now ? entry : { count: 0, expires: now + OTP_FAILURE_WINDOW * 1000 };
  fresh.count += 1;
  memoryOtpFailures.set(key, fresh);
  return fresh.count;
};

const clearOtpFailures = async (scope, email) => {
  const key = otpFailureKey(scope, email);
  memoryOtpFailures.delete(key);
  await deleteKey(key);
};

const handleWrongOtp = async (scope, user) => {
  const failures = await registerOtpFailure(scope, user.email);
  if (failures < MAX_OTP_FAILURES) return;

  await prisma.Users.update({
    where: { id: user.id },
    data:
      scope === "verify"
        ? { verification_code: null, verification_expiry: null }
        : { reset_password_code: null, reset_password_expiry: null },
  });
  await clearOtpFailures(scope, user.email);
};

const revokeRefreshTokens = (userId, exceptToken = null) =>
  prisma.RefreshToken.deleteMany({
    where: {
      user_id: userId,
      ...(exceptToken ? { token: { not: exceptToken } } : {}),
    },
  });

// ================= TOKENS =================
function createAccessToken(user) {
  return jwt.sign(
    {
      id: user.id,
      role: user.user_type,
      permissions: getUserPermissions(user),
      is_super_admin: user.is_super_admin || false,
    },
    process.env.JWT_SECRET,
    {
      expiresIn: "15m",
    },
  );
}

function createRefreshToken(user) {
  return jwt.sign(
    {
      id: user.id,
    },
    process.env.JWT_REFRESH_SECRET,
    {
      expiresIn: "7d",
    },
  );
}

// ================= SERIALIZE USER =================
// Loads the country / governorate / city of many users in 3 queries total
// (instead of 3 queries per user).
async function loadUserLocations(users = []) {
  const idsOf = (field) => [
    ...new Set(users.map((user) => user?.[field]).filter(Boolean)),
  ];

  const countryIds = idsOf("country_id");
  const governorateIds = idsOf("governorate_id");
  const cityIds = idsOf("city_id");

  const [countries, governorates, cities] = await Promise.all([
    countryIds.length
      ? prisma.Countries.findMany({ where: { id: { in: countryIds } } })
      : [],
    governorateIds.length
      ? prisma.Governorates.findMany({ where: { id: { in: governorateIds } } })
      : [],
    cityIds.length
      ? prisma.Cities.findMany({ where: { id: { in: cityIds } } })
      : [],
  ]);

  const toMap = (rows) => new Map(rows.map((row) => [row.id, row]));

  return {
    countries: toMap(countries),
    governorates: toMap(governorates),
    cities: toMap(cities),
  };
}

async function serializeUser(user, requester = null, locations = null) {
  const loc = locations || (await loadUserLocations([user]));
  const country = user.country_id ? loc.countries.get(user.country_id) : null;
  const governorate = user.governorate_id
    ? loc.governorates.get(user.governorate_id)
    : null;
  const city = user.city_id ? loc.cities.get(user.city_id) : null;

  const isAdmin = requester?.user_type === "ADMIN" || requester?.is_super_admin;

  const isOwner = requester?.id === user.id;

  const canSeeSensitive = isAdmin || isOwner;

  return {
    id: user.id,
    full_name: user.full_name,
    phone: user.phone,
    created_at: user.created_at,
    email_verified: user.email_verified,
    phone_verified: user.phone_verified,

    country: country || null,
    governorate: governorate || null,
    city: city || null,

    // public
    tiktok_link: user.tiktok_link,
    facebook_link: user.facebook_link,

    // private: only the account owner and admins (was public before)
    ...(canSeeSensitive && {
      email: user.email,
      gender: user.gender,
      birth_date: user.birth_date,
      language: user.language,
      theme: user.theme,
      interests: normalizeInterests(user.interests),
    }),

    // sensitive
    ...(canSeeSensitive && {
      subscription_ads_limit: user.subscription_ads_limit || 0,
      user_type: user.user_type,
      permissions: getUserPermissions(user),
      is_super_admin: user.is_super_admin || false,
    }),
  };
}

// ================= ADS COUNTS =================
const getAvailableAdTables = () =>
  Object.keys(tableRegistry)
    .map(Number)
    .map((table_id) => ({ table_id, prismaModel: getModel(table_id) }))
    .filter((entry) => entry.prismaModel);

const getUserAdsOwnerField = (user) => {
  if (user?.user_type === "SUBUSER") return "subuser_id";
  if (user?.user_type === "USER") return "user_id";
  if (user?.user_type === "ADMIN" || user?.is_super_admin) return "admin_id";

  return null;
};

const createEmptyAdsCounts = () => ({
  total_ads_count: 0,
  pending_ads_count: 0,
  active_ads_count: 0,
  rejected_ads_count: 0,
  disable_ads_count: 0,
});

async function getUserAdsCounts(user) {
  const ownerField = getUserAdsOwnerField(user);
  const counts = createEmptyAdsCounts();

  if (!ownerField || !user?.id) return counts;

  const tables = getAvailableAdTables();

  // One GROUP BY per table (10 queries) instead of 5 COUNTs per table (50).
  const tableCounts = await Promise.all(
    tables.map(async ({ prismaModel }) => {
      try {
        const groups = await prismaModel.groupBy({
          by: ["status"],
          where: { [ownerField]: user.id },
          _count: { _all: true },
        });
        const byStatus = Object.fromEntries(
          groups.map((group) => [group.status, group._count._all]),
        );
        const total = groups.reduce((sum, group) => sum + group._count._all, 0);

        return [
          total,
          byStatus.PENDING || 0,
          byStatus.ACTIVE || 0,
          byStatus.REJECTED || 0,
          byStatus.DISABLED || 0,
        ];
      } catch (error) {
        return [0, 0, 0, 0, 0];
      }
    }),
  );

  tableCounts.forEach(([total, pending, active, rejected, disabled]) => {
    counts.total_ads_count += total;
    counts.pending_ads_count += pending;
    counts.active_ads_count += active;
    counts.rejected_ads_count += rejected;
    counts.disable_ads_count += disabled;
  });

  return counts;
}

async function getUserAdsCountsMap(users = []) {
  const countsMap = {};

  if (!users.length) return countsMap;

  const groupedUsers = users.reduce((groups, user) => {
    const ownerField = getUserAdsOwnerField(user);
    if (!ownerField) return groups;

    if (!groups[ownerField]) groups[ownerField] = [];
    groups[ownerField].push(user.id);

    return groups;
  }, {});

  users.forEach((user) => {
    countsMap[user.id] = createEmptyAdsCounts();
  });

  const tables = getAvailableAdTables();

  await Promise.all(
    tables.flatMap(({ prismaModel }) =>
      Object.entries(groupedUsers).map(async ([ownerField, userIds]) => {
        let ads = [];

        try {
          ads = await prismaModel.findMany({
            where: {
              [ownerField]: {
                in: userIds,
              },
            },
            select: {
              [ownerField]: true,
              status: true,
            },
          });
        } catch (error) {
          return;
        }

        ads.forEach((ad) => {
          const ownerId = ad[ownerField];
          if (!ownerId || !countsMap[ownerId]) return;

          countsMap[ownerId].total_ads_count += 1;

          if (ad.status === "PENDING") {
            countsMap[ownerId].pending_ads_count += 1;
            return;
          }

          if (ad.status === "REJECTED") {
            countsMap[ownerId].rejected_ads_count += 1;
            return;
          }

          if (ad.status === "DISABLED") {
            countsMap[ownerId].disable_ads_count += 1;
            return;
          }

          if (ad.status === "ACTIVE") {
            countsMap[ownerId].active_ads_count += 1;
          }
        });
      }),
    ),
  );

  return countsMap;
}
/// ================= REGISTER =================
exports.register = [
  authLimiter,

  async (req, res) => {
    try {
      const {
        full_name,
        email,
        password,
        phone,
        birth_date,
        gender,
        country_id,
        governorate_id,
        city_id,
        language,
        theme,
        interests,
      } = req.body;

      if (!full_name || !email || !password || !phone) {
        return res.status(400).json({
          message: "Missing required fields",
        });
      }

      const normalizedEmail = cleanEmail(email);
      const normalizedName = cleanText(full_name, 120);
      const normalizedPhone = cleanText(phone, 30);

      if (
        !isEmail(normalizedEmail) ||
        !normalizedName ||
        isInvalid(normalizedName) ||
        !normalizedPhone ||
        isInvalid(normalizedPhone)
      ) {
        return res.status(400).json({
          message: "Invalid input data",
        });
      }

      if (!isValidPassword(password)) {
        return res.status(400).json({
          message: `Password must be between ${PASSWORD_MIN} and ${PASSWORD_MAX} characters`,
        });
      }

      const normalizedLanguage = normalizeLanguage(language);
      const normalizedTheme = normalizeTheme(theme);

      if (normalizedLanguage === null || normalizedTheme === null) {
        return res.status(400).json({
          message: "Invalid language or theme",
        });
      }

      const countryId = parseOptionalId(country_id);
      const governorateId = parseOptionalId(governorate_id);
      const cityId = parseOptionalId(city_id);
      const birthDate = birth_date ? new Date(birth_date) : null;
      const hasGender = gender !== undefined && gender !== null && gender !== "";

      if (
        [countryId, governorateId, cityId].some(Number.isNaN) ||
        (hasGender && !GENDERS.includes(gender)) ||
        (birthDate && Number.isNaN(birthDate.getTime()))
      ) {
        return res.status(400).json({
          message: "Invalid input data",
        });
      }

      const [existingEmail, existingPhone] = await Promise.all([
        prisma.Users.findUnique({
          where: { email: normalizedEmail },
          select: { id: true },
        }),
        prisma.Users.findUnique({
          where: { phone: normalizedPhone },
          select: { id: true },
        }),
      ]);

      if (existingEmail) {
        return res.status(400).json({
          message: "Email already exists",
        });
      }

      if (existingPhone) {
        return res.status(400).json({
          message: "Phone already exists",
        });
      }

      const hashedPassword = await bcrypt.hash(password, 10);

      const verificationCode = generateOtp();

      await prisma.Users.create({
        data: {
          full_name: normalizedName,
          email: normalizedEmail,
          phone: normalizedPhone,
          password: hashedPassword,
          birth_date: birthDate,
          gender: hasGender ? gender : null,
          country_id: countryId ?? null,
          governorate_id: governorateId ?? null,
          city_id: cityId ?? null,
          language: normalizedLanguage || "ar",
          theme: normalizedTheme || "light",
          interests: serializeInterests(interests),
          verification_code: verificationCode,
          verification_expiry: new Date(Date.now() + 10 * 60 * 1000),
        },
      });

      try {
        await sendVerificationEmail(normalizedEmail, verificationCode);
      } catch (emailError) {
        console.error("Verification email failed:", emailError.message);

        return res.status(502).json({
          message: "User created, but verification email could not be sent",
        });
      }

      res.status(201).json({
        message: "User created. Please verify your email.",
      });
    } catch (error) {
      if (error.code === "P2002") {
        return res.status(400).json({
          message: "Email or phone already exists",
        });
      }

      console.error("register:", error);

      res.status(500).json({
        message: "Server error",
      });
    }
  },
];

// ================= LOGIN =================
exports.login = [
  authLimiter,

  async (req, res) => {
    try {
      const { email, password } = req.body;
      const normalizedEmail = cleanEmail(email);

      if (!normalizedEmail || typeof password !== "string" || !password) {
        return res.status(401).json({
          message: "Invalid credentials",
        });
      }

      const user = await prisma.Users.findUnique({
        where: { email: normalizedEmail },
      });

      // Same status, message and (roughly) timing whether the email exists or
      // the password is wrong, so attackers cannot enumerate accounts.
      const isMatch = await bcrypt.compare(
        password.slice(0, PASSWORD_MAX),
        user?.password || DUMMY_PASSWORD_HASH,
      );

      if (!user || !isMatch) {
        return res.status(401).json({
          message: "Invalid credentials",
        });
      }

      // ================= EMAIL VERIFY =================
      if (!user.email_verified) {
        const verificationCode = generateOtp();

        await prisma.Users.update({
          where: { id: user.id },

          data: {
            verification_code: verificationCode,
            verification_expiry: new Date(Date.now() + 10 * 60 * 1000),
          },
        });
        await clearOtpFailures("verify", user.email);

        try {
          await sendVerificationEmail(user.email, verificationCode);
        } catch (emailError) {
          console.error("Verification email failed:", emailError.message);

          return res.status(502).json({
            message:
              "Email not verified, but verification email could not be sent",
          });
        }

        return res.status(403).json({
          message: "Email not verified. Verification code sent again.",
        });
      }

      // ================= TOKENS =================
      const accessToken = createAccessToken(user);
      const refreshToken = createRefreshToken(user);

      // ================= SAVE REFRESH TOKEN =================
      await prisma.RefreshToken.create({
        data: {
          token: refreshToken,
          user_id: user.id,
          expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        },
      });

      // ================= COOKIE =================
      res.cookie("refreshToken", refreshToken, {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: process.env.NODE_ENV === "production" ? "none" : "lax",
        maxAge: 7 * 24 * 60 * 60 * 1000,
      });

      // Housekeeping: drop this user's expired refresh tokens (fire & forget).
      prisma.RefreshToken.deleteMany({
        where: { user_id: user.id, expires_at: { lt: new Date() } },
      }).catch(() => {});

      // ================= RESPONSE =================
      res.json({
        accessToken,
        user: await serializeUser(user, user),
      });
    } catch (error) {
      console.error("login:", error);

      res.status(500).json({
        message: "Server error",
      });
    }
  },
];

// ================= REFRESH TOKEN =================
exports.refreshToken = async (req, res) => {
  try {
    const token = req.cookies?.refreshToken;

    if (!token || typeof token !== "string") {
      return res.status(401).json({
        message: "No refresh token",
      });
    }

    // ================= VERIFY TOKEN =================
    let decoded;
    try {
      decoded = jwt.verify(token, process.env.JWT_REFRESH_SECRET, {
        algorithms: ["HS256"],
      });
    } catch {
      return res.status(403).json({
        message: "Invalid or expired refresh token",
      });
    }

    // ================= FIND TOKEN =================
    const validToken = await prisma.RefreshToken.findUnique({
      where: {
        token,
      },
    });

    if (!validToken || validToken.user_id !== decoded.id) {
      return res.status(403).json({
        message: "Invalid refresh token",
      });
    }

    // ================= CHECK EXPIRATION =================
    if (validToken.expires_at < new Date()) {
      await prisma.RefreshToken.delete({
        where: {
          id: validToken.id,
        },
      });

      return res.status(403).json({
        message: "Refresh token expired",
      });
    }

    // ================= FIND USER =================
    const user = await prisma.Users.findUnique({
      where: {
        id: decoded.id,
      },
    });

    if (!user) {
      return res.status(404).json({
        message: "User not found",
      });
    }

    // ================= CREATE ACCESS TOKEN =================
    const newAccessToken = createAccessToken(user);

    return res.json({
      accessToken: newAccessToken,
    });
  } catch (error) {
    console.error("refreshToken:", error.message);

    return res.status(403).json({
      message: "Invalid or expired refresh token",
    });
  }
};

// ================= LOGOUT =================
exports.logout = async (req, res) => {
  try {
    const token = req.cookies?.refreshToken;

    if (token && typeof token === "string") {
      await prisma.RefreshToken.deleteMany({
        where: {
          token,
        },
      });
    }

    res.clearCookie("refreshToken", {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: process.env.NODE_ENV === "production" ? "none" : "lax",
    });

    return res.json({
      message: "Logged out successfully",
    });
  } catch (error) {
    console.error("logout:", error);

    return res.status(500).json({
      message: "Server error",
    });
  }
};

exports.verifyEmail = [
  otpLimiter,
  async (req, res) => {
    try {
      const email = cleanEmail(req.body.email);
      const code = String(req.body.code ?? "").trim();

      if (!email) return res.status(404).json({ message: "User not found" });

      const user = await prisma.Users.findUnique({ where: { email } });

      if (!user) return res.status(404).json({ message: "User not found" });

      if (
        !/^\d{6}$/.test(code) ||
        !user.verification_code ||
        !user.verification_expiry ||
        !safeEqual(user.verification_code, code) ||
        new Date() > user.verification_expiry
      ) {
        if (user.verification_code) await handleWrongOtp("verify", user);
        return res.status(400).json({ message: "Invalid or expired code" });
      }

      const updatedUser = await prisma.Users.update({
        where: { id: user.id },
        data: {
          email_verified: true,
          verification_code: null,
          verification_expiry: null,
        },
      });
      await clearOtpFailures("verify", user.email);

      const accessToken = createAccessToken(updatedUser);
      const refreshToken = createRefreshToken(updatedUser);

      await prisma.RefreshToken.create({
        data: {
          token: refreshToken,
          user_id: updatedUser.id,
          expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        },
      });

      res.cookie("refreshToken", refreshToken, {
        httpOnly: true,
        secure: true,
        sameSite: "none",
        maxAge: 7 * 24 * 60 * 60 * 1000,
      });

      res.json({
        message: "Email verified successfully",
        accessToken,
        user: await serializeUser(updatedUser, updatedUser),
      });
    } catch (error) {
      console.error("verifyEmail:", error);
      res.status(500).json({ message: "Server error" });
    }
  },
];
exports.resendOTP = [
  otpLimiter,
  async (req, res) => {
    try {
      const email = cleanEmail(req.body.email);

      if (!email) return res.status(404).json({ message: "User not found" });

      const user = await prisma.Users.findUnique({ where: { email } });

      if (!user) return res.status(404).json({ message: "User not found" });
      if (user.email_verified)
        return res.status(400).json({ message: "Email already verified" });

      const now = new Date();
      if (user.last_otp_sent_at && now - user.last_otp_sent_at < 60 * 1000) {
        // لو محاولش قبل 60 ثانية
        return res
          .status(429)
          .json({ message: "Wait before requesting OTP again" });
      }

      const verificationCode = generateOtp();
      const expiry = new Date(Date.now() + 10 * 60 * 1000); // 10 دقايق

      await prisma.Users.update({
        where: { id: user.id },
        data: {
          verification_code: verificationCode,
          verification_expiry: expiry,
          last_otp_sent_at: now,
        },
      });
      await clearOtpFailures("verify", user.email);

      try {
        await sendVerificationEmail(user.email, verificationCode);
      } catch (emailError) {
        console.error("OTP email failed:", emailError.message);

        return res.status(502).json({
          message: "OTP updated, but email could not be sent",
        });
      }

      res.json({ message: "OTP resent successfully" });
    } catch (error) {
      console.error("resendOTP:", error);
      res.status(500).json({ message: "Server error" });
    }
  },
];
exports.forgotPassword = async (req, res) => {
  try {
    const email = cleanEmail(req.body.email);

    if (!email) return res.status(404).json({ message: "User not found" });

    const user = await prisma.Users.findUnique({ where: { email } });

    if (!user) return res.status(404).json({ message: "User not found" });

    // ================== تحقق من الوقت لو عمل resend ==================
    const now = new Date(); // توقيت الجهاز الحالي
    if (user.reset_password_expiry) {
      const lastRequest = new Date(
        user.reset_password_expiry.getTime() - 10 * 60 * 1000,
      ); // آخر مرة تم فيها إنشاء الكود
      if (now - lastRequest < 60 * 1000) {
        return res.status(429).json({
          message: "Please wait at least 1 minute before requesting again",
        });
      }
    }

    // ================== إنشاء OTP ==================
    const resetCode = generateOtp();
    const expiry = new Date(Date.now() + 10 * 60 * 1000); // صلاحية 10 دقائق

    await prisma.Users.update({
      where: { id: user.id },
      data: { reset_password_code: resetCode, reset_password_expiry: expiry },
    });
    await clearOtpFailures("reset", user.email);

    try {
      await sendVerificationEmail(user.email, resetCode); // إرسال OTP
    } catch (emailError) {
      console.error("Password reset email failed:", emailError.message);

      return res.status(502).json({
        message: "OTP updated, but email could not be sent",
      });
    }

    res.json({ message: "OTP sent to your email" });
  } catch (err) {
    console.error("forgotPassword:", err);
    res.status(500).json({ message: "Server error" });
  }
};
exports.resetPassword = async (req, res) => {
  try {
    const email = cleanEmail(req.body.email);
    const { new_password } = req.body;
    const otp = String(req.body.otp ?? "").trim();

    if (!email) return res.status(404).json({ message: "User not found" });

    const user = await prisma.Users.findUnique({ where: { email } });

    if (!user) return res.status(404).json({ message: "User not found" });

    const now = new Date(); // توقيت الجهاز الحالي

    // ================== تحقق من صحة OTP ==================
    if (
      !/^\d{6}$/.test(otp) ||
      !user.reset_password_code ||
      !safeEqual(user.reset_password_code, otp) ||
      !user.reset_password_expiry ||
      now > user.reset_password_expiry
    ) {
      if (user.reset_password_code) await handleWrongOtp("reset", user);
      return res.status(400).json({ message: "Invalid or expired OTP" });
    }

    if (!isValidPassword(new_password)) {
      return res.status(400).json({
        message: `Password must be between ${PASSWORD_MIN} and ${PASSWORD_MAX} characters`,
      });
    }

    // ================== تشفير كلمة السر الجديدة ==================
    const hashedNewPassword = await bcrypt.hash(new_password, 10);

    await prisma.Users.update({
      where: { id: user.id },
      data: {
        password: hashedNewPassword,
        reset_password_code: null,
        reset_password_expiry: null,
      },
    });
    await clearOtpFailures("reset", user.email);

    // A password reset logs out every existing session.
    await revokeRefreshTokens(user.id);

    res.json({ message: "Password reset successfully" });
  } catch (error) {
    console.error("resetPassword:", error);
    res.status(500).json({ message: "Server error" });
  }
};
exports.updateProfile = async (req, res) => {
  try {
    const userId = req.user.id;

    const {
      full_name,
      phone,
      birth_date,
      gender,
      country_id,
      governorate_id,
      city_id,
      language,
      theme,
      interests,
    } = req.body;

    const cleanData = (obj) => {
      return Object.fromEntries(
        Object.entries(obj).filter(([_, v]) => v !== undefined),
      );
    };

    const normalizedLanguage = normalizeLanguage(language);
    const normalizedTheme = normalizeTheme(theme);

    if (normalizedLanguage === null || normalizedTheme === null) {
      return res.status(400).json({
        message: "Invalid language or theme",
      });
    }

    const name = cleanText(full_name, 120);
    const phoneValue = cleanText(phone, 30);
    const countryId = parseOptionalId(country_id);
    const governorateId = parseOptionalId(governorate_id);
    const cityId = parseOptionalId(city_id);
    const birthDate = birth_date ? new Date(birth_date) : undefined;

    if (
      isInvalid(name) ||
      name === "" ||
      name === null ||
      isInvalid(phoneValue) ||
      phoneValue === "" ||
      phoneValue === null ||
      [countryId, governorateId, cityId].some(Number.isNaN) ||
      (gender !== undefined && gender !== null && !GENDERS.includes(gender)) ||
      (birthDate && Number.isNaN(birthDate.getTime()))
    ) {
      return res.status(400).json({
        message: "Invalid input data",
      });
    }

    const data = cleanData({
      full_name: name,
      phone: phoneValue,
      gender,
      birth_date: birthDate,
      country_id: countryId,
      governorate_id: governorateId,
      city_id: cityId,
      language: normalizedLanguage,
      theme: normalizedTheme,
      interests:
        interests !== undefined ? serializeInterests(interests) : undefined,
    });

    const user = await prisma.Users.update({
      where: { id: userId },
      data,
    });

    res.json({
      message: "Profile updated",
      user: await serializeUser(user, req.user),
    });
  } catch (error) {
    if (error.code === "P2002") {
      return res.status(400).json({ message: "Phone already exists" });
    }

    console.error("updateProfile:", error);
    res.status(500).json({ message: "Server error" });
  }
};
exports.updateUserBasicInfo = async (req, res) => {
  try {
    const requester = req.user;
    const userId = parsePositiveInt(req.params.id);

    if (!requester?.is_super_admin) {
      return res.status(403).json({
        message: "Only super admin can update user basic info",
      });
    }

    if (!userId) {
      return res.status(400).json({ message: "Invalid user id" });
    }

    const {
      full_name,
      phone,
      governorate_id,
      city_id,
      country_id,
      birth_date,
      gender,
    } = req.body;

    const name = cleanText(full_name, 120);
    const phoneValue = cleanText(phone, 30);
    const countryId = parseOptionalId(country_id);
    const governorateId = parseOptionalId(governorate_id);
    const cityId = parseOptionalId(city_id);
    const birthDate = birth_date ? new Date(birth_date) : undefined;

    if (
      isInvalid(name) ||
      isInvalid(phoneValue) ||
      [countryId, governorateId, cityId].some(Number.isNaN) ||
      (gender !== undefined && gender !== null && !GENDERS.includes(gender)) ||
      (birthDate && Number.isNaN(birthDate.getTime()))
    ) {
      return res.status(400).json({ message: "Invalid input data" });
    }

    const targetUser = await prisma.Users.findUnique({
      where: { id: userId },
      select: { id: true },
    });

    if (!targetUser) {
      return res.status(404).json({ message: "User not found" });
    }

    if (phoneValue) {
      const existingPhone = await prisma.Users.findFirst({
        where: {
          phone: phoneValue,
          id: { not: userId },
        },
        select: { id: true },
      });

      if (existingPhone) {
        return res.status(400).json({
          message: "Phone number is already used by another user",
        });
      }
    }

    const cleanData = (obj) =>
      Object.fromEntries(
        Object.entries(obj).filter(([_, v]) => v !== undefined),
      );

    const data = cleanData({
      full_name: name || undefined,
      phone: phoneValue || undefined,
      governorate_id: governorateId,
      city_id: cityId,
      country_id: countryId,
      gender,
      birth_date: birthDate,
    });

    const updated = await prisma.Users.update({
      where: { id: userId },
      data,
    });

    res.json({
      message: "User basic info updated successfully",
      user: await serializeUser(updated, requester),
    });
  } catch (error) {
    console.error("updateUserBasicInfo:", error);

    if (error.code === "P2002") {
      return res.status(400).json({
        message: "Phone or email already exists",
      });
    }

    res.status(500).json({ message: "Server error" });
  }
};
exports.updateSubuserProfile = async (req, res) => {
  try {
    const userId = req.user.id;

    const user = await prisma.Users.findUnique({
      where: { id: userId },
      select: { id: true, user_type: true },
    });

    if (!user || user.user_type !== "SUBUSER")
      return res.status(403).json({ message: "Only subusers can update this" });

    const { facebook_link, tiktok_link } = req.body;

    // Links are rendered on public pages: refuse javascript:/data: URLs.
    if (!isSafeLink(facebook_link) || !isSafeLink(tiktok_link)) {
      return res.status(400).json({ message: "Invalid link" });
    }

    const updated = await prisma.Users.update({
      where: { id: userId },
      data: {
        facebook_link: facebook_link === undefined ? undefined : facebook_link || null,
        tiktok_link: tiktok_link === undefined ? undefined : tiktok_link || null,
      },
    });

    res.json({
      message: "Updated",
      user: await serializeUser(updated, req.user),
    });
  } catch (e) {
    console.error("updateSubuserProfile:", e);
    res.status(500).json({ message: "Server error" });
  }
};
exports.setSuperAdmin = async (req, res) => {
  try {
    const requester = req.user;
    const targetId = parsePositiveInt(req.params.id);
    const { makeSuper } = req.body; // true => promote, false => demote

    if (!requester.is_super_admin) {
      return res
        .status(403)
        .json({ message: "Only super admins can assign super admins" });
    }

    if (!targetId) {
      return res.status(400).json({ message: "Invalid user id" });
    }

    if (targetId === requester.id) {
      return res
        .status(400)
        .json({ message: "You cannot change your own super admin status" });
    }

    // الأقدم له أولوية
    await checkSuperAdminPriority(requester.id, targetId);

    await prisma.Users.update({
      where: { id: targetId },
      data: {
        is_super_admin: makeSuper === true || makeSuper === "true",
        user_type: "ADMIN",
      },
    });

    res.json({
      message:
        makeSuper === true || makeSuper === "true"
          ? "User promoted to super admin"
          : "User demoted from super admin",
    });
  } catch (e) {
    res
      .status(403)
      .json({ message: e.message || "Cannot change super admin status" });
  }
};
exports.updateSubscriptionLimit = async (req, res) => {
  try {
    const requester = req.user;
    if (!requester.is_super_admin) {
      return res.status(403).json({
        message: "Forbidden: Not allowed to change subscription limit",
      });
    }

    const userId = parsePositiveInt(req.params.id);
    const { subscription_ads_limit } = req.body;
    const limit =
      subscription_ads_limit === undefined ||
      subscription_ads_limit === null ||
      subscription_ads_limit === ""
        ? 0
        : Number(subscription_ads_limit);

    if (!userId) return res.status(400).json({ message: "Invalid user id" });

    if (!Number.isInteger(limit) || limit < 0 || limit > 100000) {
      return res
        .status(400)
        .json({ message: "subscription_ads_limit must be a non-negative integer" });
    }

    const user = await prisma.Users.findUnique({
      where: { id: userId },
      select: { id: true, user_type: true },
    });
    if (!user) return res.status(404).json({ message: "User not found" });

    if (user.user_type !== "SUBUSER") {
      return res
        .status(400)
        .json({ message: "Only subusers can have subscription limit" });
    }

    await prisma.Users.update({
      where: { id: userId },
      data: { subscription_ads_limit: limit },
    });

    res.json({
      message: "Subscription ads limit updated successfully",
    });
  } catch (e) {
    console.error("updateSubscriptionLimit:", e);
    res.status(500).json({ message: "Server error" });
  }
};
exports.changeUserRole = async (req, res) => {
  try {
    const requester = req.user;
    const userId = parsePositiveInt(req.params.id);
    const { user_type } = req.body;

    if (!userId) {
      return res.status(400).json({ message: "Invalid user id" });
    }

    if (requester.id === userId) {
      return res.status(400).json({
        message: "You cannot change your own role",
      });
    }
    // جلب المستخدم الهدف
    const user = await prisma.Users.findUnique({
      where: { id: userId },
      select: { id: true, is_super_admin: true },
    });
    if (!user) return res.status(404).json({ message: "User not found" });

    // منع تغيير رول سوبر ادمن
    if (user.is_super_admin) {
      return res.status(400).json({
        message: "Cannot change role of a super admin",
      });
    }

    // ---------------- قواعد التغيير ----------------
    if (user_type === "ADMIN") {
      // لو حد عايز يحول لادمن → لازم يكون سوبر ادمن
      if (!requester.is_super_admin) {
        return res.status(403).json({
          message: "Only super admin can promote someone to admin",
        });
      }

      // تحديث رول و permissions افتراضية
      const updateData = {
        user_type: "ADMIN",
        permissions: serializePermissions(["CHANGE_ADS_STATUS"]),
      };

      await prisma.Users.update({
        where: { id: userId },
        data: updateData,
      });

      return res.json({
        message: "User promoted to ADMIN",
      });
    }

    if (user_type === "SUBUSER") {
      // لازم يكون سوبر أدمن
      if (!requester.is_super_admin) {
        return res.status(403).json({
          message: "You don't have permission to make someone a subscriber",
        });
      }

      const updateData = {
        user_type: "SUBUSER",
        // a former admin must not keep admin permissions
        permissions: serializePermissions([]),
      };

      await prisma.Users.update({
        where: { id: userId },
        data: updateData,
      });

      return res.json({
        message: "User converted to SUBUSER",
      });
    }

    if (user_type === "USER") {
      // لازم يكون عنده صلاحية لتغيير الرول
      if (!requester.is_super_admin) {
        return res.status(403).json({
          message: "You don't have permission to demote someone to USER",
        });
      }

      const updateData = {
        user_type: "USER",
        permissions: serializePermissions([]),
        subscription_ads_limit: 0,
      };

      await prisma.Users.update({
        where: { id: userId },
        data: updateData,
      });

      return res.json({
        message: "User demoted to USER",
      });
    }

    // منع تغيير SUBUSER أو أي رول آخر
    return res.status(400).json({
      message: "Role change not allowed",
    });
  } catch (e) {
    console.error("changeUserRole:", e);
    res.status(500).json({ message: "Server error" });
  }
};
const KNOWN_PERMISSIONS = new Set([
  "CREATE_AD",
  "UPDATE_AD",
  "DELETE_AD",
  "CHANGE_ADS_STATUS",
  "ASSIGN_RESPONSIBILITY",
]);

exports.updatePermissions = async (req, res) => {
  try {
    const requester = req.user;

    if (!requester.is_super_admin)
      return res.status(403).json({ message: "Super admin only" });

    const userId = parsePositiveInt(req.params.id);
    const { permissions } = req.body;

    if (!userId) return res.status(400).json({ message: "Invalid user id" });

    const user = await prisma.Users.findUnique({
      where: { id: userId },
      select: { id: true, is_super_admin: true, user_type: true },
    });

    if (!user) return res.status(404).json({ message: "User not found" });
    // ✅ هنا نضيف check للسوبر ادمن
    if (user.is_super_admin) {
      return res.status(403).json({
        message: "Cannot change permissions of a super admin",
      });
    }

    if (user.user_type !== "ADMIN")
      return res.status(400).json({
        message: "Permissions only for admins",
      });

    const normalizedPermissions = normalizePermissions(permissions).filter(
      (permission) =>
        typeof permission === "string" && permission.length <= 64,
    );

    const unknown = normalizedPermissions.filter(
      (permission) => !KNOWN_PERMISSIONS.has(permission),
    );
    if (unknown.length) {
      // Logged only: the dashboard may add new permission names over time.
      console.warn("updatePermissions: unknown permissions", unknown);
    }

    const updated = await prisma.Users.update({
      where: { id: userId },
      data: { permissions: serializePermissions(normalizedPermissions) },
    });

    res.json({
      message: "Permissions updated",
      user: await serializeUser(updated, req.user),
    });
  } catch (e) {
    console.error("updatePermissions:", e);
    res.status(500).json({ message: "Server error" });
  }
};
exports.deleteUser = async (req, res) => {
  try {
    const id = parsePositiveInt(req.params.userId);

    if (!id) {
      return res.status(400).json({ message: "Invalid user id" });
    }

    const userToDelete = await prisma.Users.findUnique({
      where: { id },
      select: { id: true, is_super_admin: true, user_type: true },
    });

    if (!userToDelete)
      return res.status(404).json({ message: "User not found" });

    const requester = req.user;

    // منع حذف السوبر ادمن
    if (userToDelete.is_super_admin) {
      return res.status(403).json({
        message: "Super admin cannot be deleted",
      });
    }

    // ---------------- صلاحيات الحذف ----------------

    if (!requester.is_super_admin) {
      // Admin عادي
      if (requester.user_type === "ADMIN") {
        if (userToDelete.user_type === "ADMIN") {
          return res
            .status(403)
            .json({ message: "Admin cannot delete another admin" });
        }
      } else {
        // مستخدم عادي
        if (requester.id !== userToDelete.id) {
          return res
            .status(403)
            .json({ message: "You can only delete your own account" });
        }
      }
    }

    // حذف refresh tokens
    await prisma.RefreshToken.deleteMany({
      where: { user_id: userToDelete.id },
    });

    // حذف المستخدم
    await prisma.Users.delete({
      where: { id: userToDelete.id },
    });

    res.json({ message: "User deleted successfully" });
  } catch (error) {
    console.error("deleteUser:", error);

    if (error.code === "P2003") {
      return res.status(400).json({
        message: "User has related records and cannot be deleted",
      });
    }

    res.status(500).json({ message: "Server error" });
  }
};
exports.changePassword = async (req, res) => {
  try {
    const userId = req.user.id;
    const { old_password, new_password } = req.body;

    if (typeof old_password !== "string" || !old_password) {
      return res.status(401).json({ message: "Old password is incorrect" });
    }

    if (!isValidPassword(new_password)) {
      return res.status(400).json({
        message: `Password must be between ${PASSWORD_MIN} and ${PASSWORD_MAX} characters`,
      });
    }

    const user = await prisma.Users.findUnique({
      where: { id: userId },
      select: { id: true, password: true },
    });

    if (!user) return res.status(404).json({ message: "User not found" });

    const isMatch = await bcrypt.compare(
      old_password.slice(0, PASSWORD_MAX),
      user.password,
    );
    if (!isMatch)
      return res.status(401).json({ message: "Old password is incorrect" });

    const hashedNewPassword = await bcrypt.hash(new_password, 10);

    await prisma.Users.update({
      where: { id: userId },
      data: { password: hashedNewPassword },
    });

    // Sign out every other session; keep the one making this request.
    await revokeRefreshTokens(userId, req.cookies?.refreshToken || null);

    res.json({ message: "Password changed successfully" });
  } catch (error) {
    console.error("changePassword:", error);
    res.status(500).json({ message: "Server error" });
  }
};
exports.getAllUsers = async (req, res) => {
  try {
    const requester = req.user;

    if (requester.user_type !== "ADMIN" && !requester.is_super_admin) {
      return res.status(403).json({ message: "Forbidden: Admins only" });
    }

    let { user_type, permissions, search } = req.query;

    // The ad form loads every admin at once (limit=10000), so the cap is high.
    const page = clampInt(req.query.page, { min: 1, max: 100000, fallback: 1 });
    const limit = clampInt(req.query.limit, { min: 1, max: 10000, fallback: 10 });

    const skip = (page - 1) * limit;

    const where = {};

    // فلتر نوع المستخدم (قيمة واحدة)
    if (user_type) {
      if (!USER_TYPES.includes(user_type)) {
        return res.status(400).json({ message: "Invalid user_type" });
      }

      where.user_type = user_type;
    }

    // فلتر الاسم
    if (search) {
      const text = String(search).trim().slice(0, 100);

      where.OR = [
        {
          full_name: {
            contains: text,
          },
        },
        {
          email: {
            contains: text,
          },
        },
        {
          phone: {
            contains: text,
          },
        },
      ];
    }

    // فلتر الصلاحيات (أكثر من قيمة)
    const permsArray = normalizePermissions(
      Array.isArray(permissions) ? permissions.join(",") : permissions,
    );
    let total;
    let users;

    if (permsArray.length) {
      const allMatchingUsers = await prisma.Users.findMany({
        where,
        orderBy: { created_at: "desc" },
      });

      const permissionFilteredUsers = allMatchingUsers.filter((user) => {
        const userPermissions = normalizePermissions(user.permissions);
        return permsArray.every((permission) =>
          userPermissions.includes(permission),
        );
      });

      total = permissionFilteredUsers.length;
      users = permissionFilteredUsers.slice(skip, skip + limit);
    } else {
      [total, users] = await Promise.all([
        prisma.Users.count({ where }),
        prisma.Users.findMany({
          where,
          skip,
          take: limit,
          orderBy: { created_at: "desc" },
        }),
      ]);
    }

    const [countsMap, locations] = await Promise.all([
      getUserAdsCountsMap(users),
      loadUserLocations(users),
    ]);

    const serializedUsers = await Promise.all(
      users.map(async (u) => {
        const base = await serializeUser(u, requester, locations);
        Object.assign(base, countsMap[u.id] || createEmptyAdsCounts());
        return base;
      }),
    );

    res.json({
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },

      users: serializedUsers,
    });
  } catch (error) {
    console.error("getAllUsers:", error);
    res.status(500).json({ message: "Server error" });
  }
};
exports.getUser = async (req, res) => {
  try {
    const requester = req.user; // ممكن يكون null
    const userId = parsePositiveInt(req.params.id);

    if (!userId) {
      return res.status(400).json({ message: "Invalid user id" });
    }

    const user = await prisma.Users.findUnique({
      where: { id: userId },
    });

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const [serialized, adsCounts] = await Promise.all([
      serializeUser(user, requester),
      getUserAdsCounts(user),
    ]);

    Object.assign(serialized, adsCounts);

    res.json(serialized);
  } catch (error) {
    console.error("getUser:", error);
    res.status(500).json({ message: "Server error" });
  }
};
exports.getMe = async (req, res) => {
  try {
    if (!req.user?.id) {
      return res.status(401).json({
        message: "Unauthorized - no user in request",
      });
    }

    const user = await prisma.Users.findUnique({
      where: { id: req.user.id },
    });

    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }

    const [serializedUser, favoritesCount] = await Promise.all([
      serializeUser(user, user),
      prisma.adFavorite.count({
        where: { user_id: user.id },
      }),
    ]);

    serializedUser.favorites_count = favoritesCount;

    return res.json(serializedUser);
  } catch (error) {
    console.error("GET ME ERROR:", error);

    return res.status(500).json({
      message: "Server error",
    });
  }
};
