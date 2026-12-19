const prisma = require("../lib/prisma");

// In-memory copy of the small reference tables every ad joins to
// (departments, categories, locations). They change only from the dashboard,
// so instead of letting Prisma run one extra query per relation for every ad
// list (~7 sequential round trips), we attach them from memory.
//
// Freshness: reloaded every TTL in the background, and cleared immediately by
// invalidateLookups() whenever the dashboard creates/updates/deletes one.

const TTL_MS = 10 * 60 * 1000;

// relation name on the ad -> [Prisma delegate, foreign key column]
const RELATIONS = {
  table: ["AllTables", "table_id"],
  category: ["Categories", "categoryId"],
  subCategory: ["SubCategories", "subCategoryId"],
  country: ["Countries", "country_id"],
  governorate: ["Governorates", "governorate_id"],
  city: ["Cities", "city_id"],
  area: ["Areas", "area_id"],
  compound: ["Compounds", "compound_id"],
};

const DELEGATES = [...new Set(Object.values(RELATIONS).map(([delegate]) => delegate))];

let cache = null; // { loadedAt, maps: { [delegate]: Map<id,row> } }
let loading = null;
let generation = 0;

const load = async () => {
  const startedGeneration = generation;
  const rows = await Promise.all(
    DELEGATES.map((delegate) => prisma[delegate].findMany()),
  );

  const maps = {};
  DELEGATES.forEach((delegate, index) => {
    maps[delegate] = new Map(rows[index].map((row) => [row.id, row]));
  });

  // An invalidation that happened while loading wins: do not store stale data.
  if (startedGeneration === generation) {
    cache = { loadedAt: Date.now(), maps };
  }

  return maps;
};

const getLookups = async () => {
  if (cache && Date.now() - cache.loadedAt < TTL_MS) return cache.maps;

  if (cache) {
    // stale: serve it and refresh in the background
    if (!loading) {
      loading = load()
        .catch((error) => console.error("lookups refresh failed:", error.message))
        .finally(() => {
          loading = null;
        });
    }
    return cache.maps;
  }

  if (!loading) {
    loading = load().finally(() => {
      loading = null;
    });
  }

  return loading;
};

const invalidateLookups = () => {
  generation += 1;
  cache = null;
};

const project = (row, spec) => {
  if (!row) return null;
  if (spec === true || !spec?.select) return row;

  return Object.keys(spec.select).reduce((picked, key) => {
    if (spec.select[key]) picked[key] = row[key];
    return picked;
  }, {});
};

// Same result as Prisma `include: { city: true, table: { select: {...} } ... }`
// for the reference relations above.
const attachRelations = async (rows, include) => {
  const list = Array.isArray(rows) ? rows : [rows];
  if (!list.length || !include) return rows;

  const maps = await getLookups();
  const keys = Object.keys(include).filter((key) => include[key] && RELATIONS[key]);

  list.forEach((row) => {
    if (!row) return;

    keys.forEach((key) => {
      const [delegate, foreignKey] = RELATIONS[key];
      const id = row[foreignKey];
      row[key] = id == null ? null : project(maps[delegate].get(id) || null, include[key]);
    });
  });

  return rows;
};

// include keys this module can serve; anything else must go to Prisma.
const canAttach = (include) =>
  Object.keys(include || {}).every((key) => !include[key] || RELATIONS[key]);

module.exports = { getLookups, invalidateLookups, attachRelations, canAttach };
