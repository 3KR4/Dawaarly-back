const express = require("express");
const router = express.Router();
const { authenticate } = require("../middlewares/authMiddleware");
const { optionalAuth } = require("../middlewares/optionalAuthMiddleware");
const {
  uploadImages,
  deleteImage,
  updateImage
} = require("../controllers/ImagesController");
const { upload } = require("../middlewares/upload");
const { uploadLimiter } = require("../middlewares/rateLimiters");

router.post(
  "/:entity_type/:table_id/:entity_id",
  optionalAuth,
  uploadLimiter,
  upload.array("files"),
  uploadImages,
);
router.delete(
  "/:entity_type/:entity_id/:imageId",
  authenticate,
  deleteImage,
);
router.patch(
  "/:entity_type/:entity_id/:imageId",
  authenticate,
  updateImage,
);

module.exports = router;
