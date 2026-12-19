require("dotenv").config();
const express = require("express");
const cors = require("cors");
const cookieParser = require("cookie-parser");
// Optional: if a deploy skipped `npm install`, run without gzip instead of
// crashing on boot.
let compression = null;
try {
  compression = require("compression");
} catch {
  console.warn("compression is not installed: responses are not gzipped");
}
// require("./jobs/bookingCleanup");
const { startAdLifecycleMaintenance } = require("./jobs/adLifecycleMaintenance");
const securityMiddleware = require("./middlewares/security");
const { globalLimiter } = require("./middlewares/rateLimiters");
const { notFound, errorHandler } = require("./middlewares/errorHandler");

const selectedDataRoutes = require("./routes/selectedData");
const authRoutes = require("./routes/auth");
const adsRoutes = require("./routes/ads");
const imagesRoutes = require("./routes/allImages");
const bookingRoutes = require("./routes/bookings");
const favoriteRoutes = require("./routes/favorites");
const subscriptionRoutes = require("./routes/subscriptions");
const slidersRoutes = require("./routes/sliders");
const blogsRoutes = require("./routes/blogs");
const searchRoutes = require("./routes/search");

// Fail fast on a misconfigured deploy instead of signing tokens with
// "undefined" as the secret.
["DATABASE_URL", "JWT_SECRET", "JWT_REFRESH_SECRET"].forEach((key) => {
  if (!process.env[key]) {
    console.error(`❌ Missing required env var: ${key}`);
    process.exit(1);
  }
});

const app = express();

console.log("🚀 SERVER STARTING...");

const allowedOrigins = [
  "http://localhost:3000",
  "https://dawaarly.com",
  "https://www.dawaarly.com",
  ...String(process.env.CORS_ORIGINS || "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean),
];

// Number of reverse proxies in front of the API (nginx / the Next.js
// rewrite). Used for the real client IP in rate limiting and view tracking.
app.set("trust proxy", Number(process.env.TRUST_PROXY ?? 1));
app.disable("x-powered-by");

securityMiddleware(app);

app.use(
  cors({
    origin: allowedOrigins,
    credentials: true,
    maxAge: 600,
  }),
);
if (compression) app.use(compression({ threshold: 1024 }));
app.use(globalLimiter);
app.use(express.json({ limit: "2mb" }));
app.use(cookieParser());
// Express 5 leaves req.body undefined when no body was parsed; controllers
// destructure it, so give them an empty object instead of a crash.
app.use((req, res, next) => {
  if (req.body === undefined) req.body = {};
  next();
});

// Routes
app.use("/data", selectedDataRoutes);
app.use("/auth", authRoutes);
app.use("/ads", adsRoutes);
app.use("/images", imagesRoutes);
app.use("/bookings", bookingRoutes);
app.use("/favorites", favoriteRoutes);
app.use("/sub-requests", subscriptionRoutes);
app.use("/sliders", slidersRoutes);
app.use("/blogs", blogsRoutes);
app.use("/search", searchRoutes);

app.get("/", (req, res) => {
  res.send("API Running 🚀");
});

app.use(notFound);
app.use(errorHandler);

const PORT = process.env.PORT || 5000;

const server = app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  startAdLifecycleMaintenance();
});

// Slow-client protection (slowloris) without cutting off real uploads.
server.headersTimeout = 30 * 1000;
server.requestTimeout = 120 * 1000;
server.keepAliveTimeout = 65 * 1000;

process.on("unhandledRejection", (reason) => {
  console.error("Unhandled rejection:", reason);
});
