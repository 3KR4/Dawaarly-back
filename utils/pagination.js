const MAX_LIMIT = 100;

function pagination(query) {
  const page = Math.min(100000, Math.max(1, Math.floor(Number(query.page)) || 1));
  // Capped so a single request cannot ask for (and sort) an unbounded page.
  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(Number(query.limit)) || 10));
  const skip = (page - 1) * limit;

  return {
    page,
    limit,
    skip,
  };
}

function buildPagination(total, page, limit) {
  return {
    total,
    page,
    limit,
    totalPages: Math.ceil(total / limit),
  };
}

module.exports = {
  pagination,
  buildPagination,
};
