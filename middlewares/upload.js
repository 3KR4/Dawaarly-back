const multer = require("multer");

const MAX_FILE_SIZE = 20 * 1024 * 1024; // 20MB per image (raw phone photos)
const MAX_FILES = 25; // same limit the ad form enforces

// Any raster image the browser reports. SVG is refused: it can carry scripts.
const isAllowedImage = (mimetype = "") =>
  mimetype.startsWith("image/") && !mimetype.includes("svg");

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_FILE_SIZE,
    files: MAX_FILES,
    fields: 100,
    fieldSize: 64 * 1024,
  },
  fileFilter: (req, file, cb) => {
    if (!isAllowedImage(file.mimetype)) {
      const error = new multer.MulterError("LIMIT_UNEXPECTED_FILE", file.fieldname);
      error.message = "Only image files are allowed";
      return cb(error);
    }

    cb(null, true);
  },
});

module.exports = { upload, MAX_FILES };
