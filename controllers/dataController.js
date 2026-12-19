const prisma = require("../lib/prisma");
const { getHeroSearchFiltersMeta } = require("../utils/ads/config/heroSearchFilters");
const { getCache, setCache, deleteCachePatterns } = require("../utils/redis");
const { invalidateLookups } = require("../utils/lookups");

// Public reference lists (with ads counts) are read on every page load and
// are expensive (one COUNT per ad table per row). Cache them briefly; any
// dashboard change clears them at once.
const DATA_CACHE_TTL = 120;

const withDataCache = (name, handler) => async (req, res) => {
  const cacheKey = `data:${name}:${new URLSearchParams(
    Object.entries(req.query)
      .filter(([, value]) => typeof value === "string")
      .sort(([a], [b]) => a.localeCompare(b)),
  ).toString()}`;

  const cached = await getCache(cacheKey);
  if (cached) return res.json(cached);

  const originalJson = res.json.bind(res);
  res.json = (body) => {
    if (res.statusCode === 200) setCache(cacheKey, body, DATA_CACHE_TTL);
    return originalJson(body);
  };

  return handler(req, res);
};

const invalidateDataCaches = async () => {
  invalidateLookups();
  await deleteCachePatterns(["data:*", "ads:list:*", "sections:*", "userAds:*"]);
};

// Columns the dashboard may never write directly.
const sanitizeItemData = (body) => {
  const data = body && typeof body === "object" && !Array.isArray(body) ? { ...body } : {};
  ["id", "_count", "created_at", "childsCount", "adsCount"].forEach((key) => delete data[key]);
  return data;
};

const sendDataError = (res, error, label) => {
  if (error?.message === "Item not found" || error?.code === "P2025") {
    return res.status(404).json({ message: "Item not found" });
  }

  if (error?.code === "P2003") {
    return res.status(400).json({ message: "Item is linked to other records" });
  }

  if (error?.code === "P2002") {
    return res.status(400).json({ message: "Item already exists" });
  }

  if (error?.name === "PrismaClientValidationError") {
    return res.status(400).json({ message: "Invalid data" });
  }

  console.error(`${label}:`, error);
  return res.status(500).json({ message: "Server error" });
};

// =========================
// Helpers
// =========================
const parseId = (value) => {
  if (value === undefined || value === null || value === "") return undefined;

  const parsed = Number(value);
  return isNaN(parsed) ? undefined : parsed;
};
const MODELS = {
  categories: prisma.Categories,
  subcategories: prisma.SubCategories,
  countries: prisma.Countries,
  governorates: prisma.Governorates,
  cities: prisma.Cities,
  areas: prisma.Areas,
  compounds: prisma.Compounds,
};

const MODEL_DELEGATES = {
  categories: "Categories",
  subcategories: "SubCategories",
  countries: "Countries",
  governorates: "Governorates",
  cities: "Cities",
  areas: "Areas",
  compounds: "Compounds",
};

const ORDER_BY = [{ order: "asc" }, { id: "asc" }];

const ORDER_SCOPE_FIELDS = {
  categories: ["table_id"],
  subcategories: ["category_id"],
  governorates: ["country_id"],
  cities: ["governorate_id"],
  areas: ["city_id"],
  compounds: ["city_id", "area_id"],
};

const AD_RELATIONS = [
  "vacation_rent_ads",
  "vacation_sale_ads",
  "apartment_rent_ads",
  "apartment_sale_ads",
  "villa_rent_ads",
  "villa_sale_ads",
  "commercial_rent_ads",
  "commercial_sale_ads",
  "buildings_lands_rent_ads",
  "buildings_lands_sale_ads",
];

const TABLE_AD_RELATIONS = {
  1: "vacation_sale_ads",
  2: "vacation_rent_ads",
  3: "apartment_sale_ads",
  4: "apartment_rent_ads",
  5: "villa_sale_ads",
  6: "villa_rent_ads",
  7: "commercial_sale_ads",
  8: "commercial_rent_ads",
  9: "buildings_lands_sale_ads",
  10: "buildings_lands_rent_ads",
};

const ADS_COUNT_SELECT = AD_RELATIONS.reduce((select, relation) => {
  select[relation] = true;
  return select;
}, {});

const getAdsCountSelect = (tableId) => {
  const relation = TABLE_AD_RELATIONS[Number(tableId)];
  return relation ? { [relation]: true } : ADS_COUNT_SELECT;
};

const getOrderScope = (model, item) => {
  const fields = ORDER_SCOPE_FIELDS[model.toLowerCase()] || [];

  return fields.reduce((where, field) => {
    where[field] = item[field] ?? null;
    return where;
  }, {});
};

const getAdsCount = (item, tableId = null) => {
  const relations = tableId
    ? [TABLE_AD_RELATIONS[Number(tableId)]].filter(Boolean)
    : AD_RELATIONS;

  return relations.reduce((total, relation) => {
    return total + (item._count?.[relation] || 0);
  }, 0);
};

// =========================
// CRUD OPERATIONS
// =========================

exports.getTables = withDataCache("getTables", async (req, res) => {
  try {
    const tables = await prisma.AllTables.findMany({
      orderBy: ORDER_BY,
      include: {
        _count: {
          select: {
            categories: true,
            D_Vacation_Sale: true,
            D_Vacation_Rent: true,
            D_Apartment_Sale: true,
            D_Apartment_Rent: true,
            D_Villa_Sale: true,
            D_Villa_Rent: true,
            D_Commercial_Sale: true,
            D_Commercial_Rent: true,
            D_Buildings_And_Lands_Sale: true,
            D_Buildings_And_Lands_Rent: true,
          },
        },
      },
    });

    const tableAdCountFields = {
      1: "D_Vacation_Sale",
      2: "D_Vacation_Rent",
      3: "D_Apartment_Sale",
      4: "D_Apartment_Rent",
      5: "D_Villa_Sale",
      6: "D_Villa_Rent",
      7: "D_Commercial_Sale",
      8: "D_Commercial_Rent",
      9: "D_Buildings_And_Lands_Sale",
      10: "D_Buildings_And_Lands_Rent",
    };

    const result = tables.map((table) => ({
      id: table.id,
      name_ar: table.name_ar,
      name_en: table.name_en,
      order: table.order,
      slug: table.slug,
      created_at: table.created_at,
      childsCount: table._count.categories,
      adsCount: table._count[tableAdCountFields[table.id]] || 0,
    }));

    return res.json(result);
  } catch (error) {
    return sendDataError(res, error, "data");
  }
});

exports.getHeroSearchFilters = withDataCache("getHeroSearchFilters", async (req, res) => {
  try {
    const tableId = parseId(req.query.table_id);

    let selectedDepartment = null;

    if (tableId !== undefined) {
      selectedDepartment = await prisma.AllTables.findUnique({
        where: { id: tableId },
        select: {
          id: true,
          name_ar: true,
          name_en: true,
          slug: true,
          order: true,
        },
      });

      if (!selectedDepartment) {
        return res.status(400).json({ message: "Invalid table_id" });
      }
    }

    const [departments, categories] = await Promise.all([
      prisma.AllTables.findMany({
        orderBy: ORDER_BY,
        select: {
          id: true,
          name_ar: true,
          name_en: true,
          slug: true,
          order: true,
        },
      }),
      prisma.Categories.findMany({
        where: tableId !== undefined ? { table_id: tableId } : {},
        orderBy: ORDER_BY,
        select: {
          id: true,
          table_id: true,
          name_ar: true,
          name_en: true,
          order: true,
        },
      }),
    ]);

    const filters = getHeroSearchFiltersMeta(tableId);

    return res.json({
      ...filters,
      selected_department: selectedDepartment,
      departments,
      prefetched_options: {
        categories,
      },
      listing_route: "/ads",
    });
  } catch (error) {
    return sendDataError(res, error, "data");
  }
});

exports.createItem = async (req, res) => {
  try {
    const { model } = req.params;

    const prismaModel = MODELS[model.toLowerCase()];
    if (!prismaModel) {
      return res.status(400).json({ message: "Invalid model" });
    }

    const data = sanitizeItemData(req.body);

    // 1) create item
    const item = await prismaModel.create({
      data,
    });

    // 2) detect parent
    const parentKey = Object.keys(data).find((k) => k.endsWith("_id"));

    let parent = null;

    if (parentKey && data[parentKey]) {
      // 🔥 FIX: proper mapping (solve missing "s" issue)
      const RELATION_MODEL = {
        governorate_id: "governorates",
        city_id: "cities",
        area_id: "areas",
        country_id: "countries",
        compound_id: "compounds",
        category_id: "categories",
        subcategory_id: "subcategories",
      };

      const parentModel = MODELS[RELATION_MODEL[parentKey]];

      if (parentModel) {
        const parentId = Number(data[parentKey]);

        const parentData = await parentModel.findUnique({
          where: { id: parentId },
          include: {
            _count: true,
          },
        });

        parent = {
          ...parentData,
          childsCount: Object.values(parentData?._count || {}).reduce(
            (a, b) => a + b,
            0,
          ),
        };
      }
    }
    const SKIP_COUNT = ["subcategories", "compounds"];

    const itemResponse = SKIP_COUNT.includes(model.toLowerCase())
      ? item
      : {
          ...item,
          childsCount: 0,
        };
    await invalidateDataCaches();

    res.json({
      item: itemResponse,
      parent,
    });
  } catch (error) {
    sendDataError(res, error, "data");
  }
};
exports.updateItem = async (req, res) => {
  try {
    const { model, id } = req.params;
    const modelKey = model.toLowerCase();

    const prismaModel = MODELS[modelKey];
    if (!prismaModel) {
      return res.status(400).json({ message: "Invalid model" });
    }

    const data = sanitizeItemData(req.body);
    const requestedOrder =
      data.order !== undefined && data.order !== null && data.order !== ""
        ? Number(data.order)
        : undefined;

    if (requestedOrder !== undefined) {
      if (!Number.isInteger(requestedOrder) || requestedOrder < 1) {
        return res.status(400).json({
          message: "order must be a positive integer",
        });
      }

      delete data.order;
    }

    const item = await prisma.$transaction(async (tx) => {
      const txModel = tx[MODEL_DELEGATES[modelKey]];
      const currentItem = await txModel.findUnique({
        where: { id: Number(id) },
      });

      if (!currentItem) {
        throw new Error("Item not found");
      }

      if (requestedOrder === undefined || requestedOrder === currentItem.order) {
        return txModel.update({
          where: { id: Number(id) },
          data:
            requestedOrder === undefined
              ? data
              : { ...data, order: requestedOrder },
        });
      }

      const scopeWhere = getOrderScope(modelKey, currentItem);

      if (requestedOrder < currentItem.order) {
        await txModel.updateMany({
          where: {
            ...scopeWhere,
            id: { not: Number(id) },
            order: {
              gte: requestedOrder,
              lt: currentItem.order,
            },
          },
          data: {
            order: { increment: 1 },
          },
        });
      } else {
        await txModel.updateMany({
          where: {
            ...scopeWhere,
            id: { not: Number(id) },
            order: {
              gt: currentItem.order,
              lte: requestedOrder,
            },
          },
          data: {
            order: { decrement: 1 },
          },
        });
      }

      return txModel.update({
        where: { id: Number(id) },
        data: { ...data, order: requestedOrder },
      });
    });

    // =========================
    // get childsCount like list APIs
    // =========================
    const CHILD_RELATIONS = {
      categories: "subCategories",
      countries: "governorates",
      governorates: "cities",
      cities: "areas",
      areas: "compounds",
    };

    const relationKey = CHILD_RELATIONS[model.toLowerCase()];

    let finalItem = item;

    if (relationKey) {
      const withCount = await prismaModel.findUnique({
        where: { id: Number(id) },
        include: {
          _count: {
            select: {
              [relationKey]: true,
            },
          },
        },
      });

      finalItem = {
        ...item,
        childsCount: withCount?._count?.[relationKey] || 0,
      };
    }

    await invalidateDataCaches();

    res.json({
      item: finalItem,
    });
  } catch (error) {
    sendDataError(res, error, "data");
  }
};
exports.deleteItem = async (req, res) => {
  try {
    const { model, id } = req.params;

    const prismaModel = MODELS[model.toLowerCase()];
    if (!prismaModel) {
      return res.status(400).json({ message: "Invalid model" });
    }

    // 1) get item first
    const item = await prismaModel.findUnique({
      where: { id: Number(id) },
    });

    if (!item) {
      return res.status(404).json({ message: "Item not found" });
    }

    // =========================
    // FIX: proper mapping
    // =========================
    const RELATION_MODEL = {
      governorate_id: "governorates",
      city_id: "cities",
      area_id: "areas",
      country_id: "countries",
      
      compound_id: "compounds",
      category_id: "categories",
      subcategory_id: "subcategories",
    };

    const parentKey = Object.keys(item).find((k) => k.endsWith("_id"));

    let parent = null;

    if (parentKey && item[parentKey]) {
      const parentModel = MODELS[RELATION_MODEL[parentKey]];

      const parentId = Number(item[parentKey]);

      // delete item
      await prismaModel.delete({
        where: { id: Number(id) },
      });

      // 🔥 important safety check
      if (parentModel) {
        const parentData = await parentModel.findUnique({
          where: { id: parentId },
          include: {
            _count: true,
          },
        });

        parent = {
          ...parentData,
          childsCount: Object.values(parentData?._count || {}).reduce(
            (a, b) => a + b,
            0,
          ),
        };
      }
    } else {
      // delete without parent
      await prismaModel.delete({
        where: { id: Number(id) },
      });
    }

    await invalidateDataCaches();

    res.json({
      message: "Deleted successfully",
      parent,
    });
  } catch (error) {
    sendDataError(res, error, "data");
  }
};

// =========================
// Categories
// =========================
exports.getCategories = withDataCache("getCategories", async (req, res) => {
  try {
    const tableId = parseId(req.query.table_id);

    const categories = await prisma.Categories.findMany({
      where: tableId !== undefined ? { table_id: tableId } : {},
      orderBy: ORDER_BY,
      include: {
        _count: {
          select: { subCategories: true, ...getAdsCountSelect(tableId) },
        },
      },
    });

    const result = categories.map((cat) => ({
      ...cat,
      childsCount: cat._count.subCategories,
      adsCount: getAdsCount(cat, tableId),
      _count: undefined,
    }));

    res.json(result);
  } catch (error) {
    sendDataError(res, error, "data");
  }
});

exports.getSubCategories = withDataCache("getSubCategories", async (req, res) => {
  try {
    const categoryId = parseId(req.query.category_id);

    const subCategories = await prisma.SubCategories.findMany({
      where: categoryId !== undefined ? { category_id: categoryId } : {},
      orderBy: ORDER_BY,
      include: {
        _count: {
          select: ADS_COUNT_SELECT,
        },
      },
    });

    res.json(
      subCategories.map((subCategory) => ({
        ...subCategory,
        adsCount: getAdsCount(subCategory),
        _count: undefined,
      })),
    );
  } catch (error) {
    sendDataError(res, error, "data");
  }
});

// =========================
// Countries
// =========================
exports.getCountries = withDataCache("getCountries", async (req, res) => {
  try {
    const tableId = parseId(req.query.table_id);

    const countries = await prisma.Countries.findMany({
      orderBy: ORDER_BY,
      include: {
        _count: {
          select: {
            governorates: true,
            ...getAdsCountSelect(tableId),
          },
        },
      },
    });

    const result = countries.map((country) => ({
      ...country,
      childsCount: country._count.governorates,
      adsCount: getAdsCount(country, tableId),
      _count: undefined,
    }));

    res.json(result);
  } catch (error) {
    sendDataError(res, error, "data");
  }
});

// =========================
// Governorates
// =========================
exports.getGovernorates = withDataCache("getGovernorates", async (req, res) => {
  try {
    const countryId = parseId(req.query.country_id);
    const tableId = parseId(req.query.table_id);

    const governorates = await prisma.Governorates.findMany({
      where: countryId !== undefined ? { country_id: countryId } : {},
      orderBy: ORDER_BY,
      include: {
        _count: {
          select: {
            cities: true,
            ...getAdsCountSelect(tableId),
          },
        },
      },
    });

    const result = governorates.map((gov) => ({
      ...gov,
      childsCount: gov._count.cities,
      adsCount: getAdsCount(gov, tableId),
      _count: undefined,
    }));

    res.json(result);
  } catch (error) {
    sendDataError(res, error, "data");
  }
});

// =========================
// Cities
// =========================
exports.getCities = withDataCache("getCities", async (req, res) => {
  try {
    const governorateId = parseId(req.query.governorate_id);
    const tableId = parseId(req.query.table_id);

    const cities = await prisma.Cities.findMany({
      where:
        governorateId !== undefined ? { governorate_id: governorateId } : {},
      orderBy: ORDER_BY,
      include: {
        _count: {
          select: {
            areas: true,
            compounds: true,
            ...getAdsCountSelect(tableId),
          },
        },
      },
    });

    const result = cities.map((city) => ({
      ...city,
      areasCount: city._count.areas,
      compoundsCount: city._count.compounds,
      adsCount: getAdsCount(city, tableId),
      _count: undefined,
    }));

    res.json(result);
  } catch (error) {
    sendDataError(res, error, "data");
  }
});

// =========================
// Areas
// =========================
exports.getAreas = withDataCache("getAreas", async (req, res) => {
  try {
    const cityId = parseId(req.query.city_id);
    const tableId = parseId(req.query.table_id);

    const areas = await prisma.Areas.findMany({
      where: cityId !== undefined ? { city_id: cityId } : {},
      orderBy: ORDER_BY,
      include: {
        _count: {
          select: {
            compounds: true,
            ...getAdsCountSelect(tableId),
          },
        },
        city: {
          select: {
            id: true,
            name_ar: true,
            name_en: true,
          },
        },
      },
    });

    const result = areas.map((area) => ({
      ...area,
      childsCount: area._count.compounds,
      adsCount: getAdsCount(area, tableId),
      _count: undefined,
    }));

    res.json(result);
  } catch (error) {
    sendDataError(res, error, "data");
  }
});

// =========================
// Compounds
// =========================
exports.getCompounds = withDataCache("getCompounds", async (req, res) => {
  try {
    const areaId = parseId(req.query.area_id);
    const cityId = parseId(req.query.city_id);
    const tableId = parseId(req.query.table_id);

    let whereCondition = {};

    if (areaId !== undefined) {
      whereCondition.area_id = areaId;
    } else if (cityId !== undefined) {
      whereCondition.city_id = cityId;
    }

    const compounds = await prisma.Compounds.findMany({
      where: whereCondition,
      orderBy: ORDER_BY,
      include: {
        _count: {
          select: getAdsCountSelect(tableId),
        },
        city: {
          select: {
            id: true,
            name_ar: true,
            name_en: true,
          },
        },
        area: {
          select: {
            id: true,
            name_ar: true,
            name_en: true,
          },
        },
      },
    });

    const result = compounds.map((compound) => ({
      id: compound.id,
      name_ar: compound.name_ar,
      name_en: compound.name_en,
      order: compound.order,
      adsCount: getAdsCount(compound, tableId),
      city_id: compound.city_id,
      city: compound.city,
      area_id: compound.area_id,
      area: compound.area,
    }));

    res.json(result);
  } catch (error) {
    sendDataError(res, error, "data");
  }
});
