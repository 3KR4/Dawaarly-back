// Small, dependency-free input validators shared by controllers.

const parsePositiveInt = (value) => {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "boolean") return null;

  const text = String(value).trim();
  if (!/^\d{1,10}$/.test(text)) return null;

  const number = Number(text);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
};

// undefined => not sent, null => explicitly cleared, number => valid id,
// NaN => invalid (caller should answer 400).
const parseOptionalId = (value) => {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;

  const parsed = parsePositiveInt(value);
  return parsed === null ? NaN : parsed;
};

const isNonEmptyString = (value, max = 255) =>
  typeof value === "string" && value.trim().length > 0 && value.length <= max;

const isOptionalString = (value, max = 255) =>
  value === undefined ||
  value === null ||
  (typeof value === "string" && value.length <= max);

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const isEmail = (value) =>
  typeof value === "string" && value.length <= 254 && EMAIL_RE.test(value.trim());

// Rejects script-capable URL schemes (javascript:, data:, vbscript:) that
// would turn a stored link into stored XSS. Plain "facebook.com/x" is allowed.
const isSafeLink = (value) => {
  if (value === undefined || value === null || value === "") return true;
  if (typeof value !== "string" || value.length > 2048) return false;

  const normalized = value.replace(/[\s\u0000-\u001f]/g, "").toLowerCase();
  return !/^(javascript|data|vbscript|file):/.test(normalized);
};

const isHttpUrl = (value) => {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
};

const toBoolean = (value) =>
  value === true || value === "true" || value === 1 || value === "1";

const clampInt = (value, { min, max, fallback }) => {
  const number = Number.parseInt(value, 10);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(Math.max(number, min), max);
};

module.exports = {
  parsePositiveInt,
  parseOptionalId,
  isNonEmptyString,
  isOptionalString,
  isEmail,
  isSafeLink,
  isHttpUrl,
  toBoolean,
  clampInt,
};
