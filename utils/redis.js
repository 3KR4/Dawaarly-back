const redis = require("../config/redis");

// The cache is an optimisation only: every helper here swallows Redis errors
// so a cache outage degrades to "no cache" instead of failing the request.

const isReady = () => redis.status === "ready";

const getCache = async (key) => {
  if (!isReady()) return null;

  try {
    const data = await redis.get(key);
    return data ? JSON.parse(data) : null;
  } catch {
    return null;
  }
};

const setCache = async (key, value, ttl = 60) => {
  if (!isReady()) return;

  try {
    await redis.setex(key, ttl, JSON.stringify(value));
  } catch {
    // ignore cache write failures
  }
};

// SCAN + UNLINK instead of KEYS + DEL: KEYS blocks Redis while it walks the
// whole keyspace, which gets slower the more cached pages exist.
const deleteCachePattern = async (pattern) => {
  if (!isReady()) return;

  try {
    let cursor = "0";

    do {
      const [nextCursor, keys] = await redis.scan(
        cursor,
        "MATCH",
        pattern,
        "COUNT",
        500,
      );

      cursor = nextCursor;

      if (keys.length) await redis.unlink(...keys);
    } while (cursor !== "0");
  } catch {
    // ignore invalidation failures (entries expire by TTL anyway)
  }
};

const deleteCachePatterns = (patterns) =>
  Promise.all(patterns.map((pattern) => deleteCachePattern(pattern)));

// Atomic counter with expiry, used for brute-force protection.
// Returns null when Redis is unavailable so callers can fall back.
const incrementCounter = async (key, ttlSeconds) => {
  if (!isReady()) return null;

  try {
    const count = await redis.incr(key);

    // First hit starts the window (works on every Redis version, unlike
    // EXPIRE ... NX which needs Redis 7).
    if (count === 1) await redis.expire(key, ttlSeconds);

    return Number(count);
  } catch {
    return null;
  }
};

const deleteKey = async (key) => {
  if (!isReady()) return;

  try {
    await redis.del(key);
  } catch {
    // ignore
  }
};

module.exports = {
  getCache,
  setCache,
  deleteCachePattern,
  deleteCachePatterns,
  incrementCounter,
  deleteKey,
};
