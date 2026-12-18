const { PrismaClient } = require("@prisma/client");

// One PrismaClient (= one connection pool) for the whole process.
// Every controller used to create its own client, which opened a separate
// pool per file and could exhaust the database's connection limit.

// Ad listings query the 10 ad tables in parallel. Prisma's default pool is
// (CPU cores * 2 + 1), only 5 on a 2-core server, so give it a fixed size
// unless DATABASE_URL already sets one (DB_CONNECTION_LIMIT overrides).
const withPoolSize = (rawUrl) => {
  try {
    const url = new URL(rawUrl);
    if (!url.searchParams.has("connection_limit")) {
      url.searchParams.set(
        "connection_limit",
        String(Number(process.env.DB_CONNECTION_LIMIT) || 10),
      );
    }
    return url.toString();
  } catch {
    return rawUrl;
  }
};

const globalForPrisma = globalThis;

const prisma =
  globalForPrisma.__dawaarlyPrisma ||
  new PrismaClient({
    log: ["warn", "error"],
    ...(process.env.DATABASE_URL && {
      datasources: { db: { url: withPoolSize(process.env.DATABASE_URL) } },
    }),
  });

globalForPrisma.__dawaarlyPrisma = prisma;

module.exports = prisma;
