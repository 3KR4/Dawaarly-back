const express = require("express");
const router = express.Router();
const { headerSearch } = require("../controllers/searchController");
const { optionalAuth } = require("../middlewares/optionalAuthMiddleware");
const { searchLimiter } = require("../middlewares/rateLimiters");

router.get("/header", searchLimiter, optionalAuth, headerSearch);

module.exports = router;
