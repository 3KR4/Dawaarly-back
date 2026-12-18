const Redis = require("ioredis");

const redis = new Redis({
  host: process.env.REDIS_HOST,
  port: parseInt(process.env.REDIS_PORT, 10),
  password: process.env.REDIS_PASSWORD,
  retryStrategy: (times) => Math.min(times * 50, 2000),
  maxRetriesPerRequest: 2,
  connectTimeout: 5000,
  // A slow/unreachable cache must never hold an API request hostage.
  commandTimeout: 1500,
  // Fail fast while disconnected instead of queueing commands.
  enableOfflineQueue: false,
});

let lastErrorLog = 0;

redis.on("connect", () => {
  console.log("🟢 Redis connected");
});

redis.on("error", (err) => {
  // Avoid flooding the logs while Redis is down (it retries constantly).
  const now = Date.now();
  if (now - lastErrorLog > 30000) {
    lastErrorLog = now;
    console.log("🔴 Redis error:", err.message);
  }
});

module.exports = redis;
