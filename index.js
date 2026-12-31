import "dotenv/config";
import fs from "fs";
import express from "express";
import mongoose from "mongoose";
import cors from "cors";
import compression from "compression";
import helmet from "helmet";
import { fileURLToPath } from "url";
import path from "path";

import userRoutes from "./Routes/User.js";
import adminRoutes from "./Routes/Admin.js";
import adminDashboardRoutes from "./Routes/AdminDashboard.js";
import addressRoutes from "./Routes/Address.js";
import cartRoutes from "./Routes/CartItem.js";
import categoryRoutes from "./Routes/Category.js";
import productRoutes from "./Routes/Product.js";
import wishListRoutes from "./Routes/WishList.js";
import reviewRoutes from "./Routes/Review.js";
import reportRoutes from "./Routes/Report.js";
import orderItemRoutes from "./Routes/OrderItem.js";
import offerRoutes from "./Routes/Offer.js";
import orderRoutes from "./Routes/Order.js";
import paymentRoutes from "./Routes/Payment.js";
import notificationRoutes from "./Routes/Notification.js";
import adminNotificationRoutes from "./Routes/AdminNotification.js";
import carouselRoutes from "./Routes/Carousel.js";
import colorRoutes from "./Routes/Color.js";
import faqRoutes from "./Routes/Faq.js";
import settingsRoutes from "./Routes/Settings.js";
import taxRuleRoutes from "./Routes/TaxRule.js";
import aboutRoutes from "./Routes/About.js";
import sitemapRoutes from "./Routes/Sitemap.js";
import shippingRoutes from "./Routes/Shipping.js";
import { ensureDefaultTaxRuleFromLegacySettings } from "./Utils/pricingConfig.js";
import { apiLimiter } from "./Middleware/rateLimiter.js";
import { loadAccountFromToken } from "./Middleware/Auth.js";
import { alertAdminsOfError, serverErrorWatcher } from "./Utils/errorAlert.js";
import { startRealtime, stopRealtime } from "./Services/realtime.js";
import { logger, requestLoggerMiddleware } from "./Utils/logger.js";
import {
  startReservationExpiryWorker,
  stopReservationExpiryWorker,
} from "./Utils/reservationExpiry.js";
import { startPaymentRecheckWorker, stopPaymentRecheckWorker } from "./Services/payments/paymentRecheck.js";
import {
  verifyEmailTransporter,
  resetEmailTransporter,
} from "./Utils/sendEmail.js";
import { ensureSeededColors } from "./Utils/seedColors.js";
import {
  ensureMigratedCarousels,
  ensureUniqueSortOrderPerCategory,
} from "./Utils/migrateCarousel.js";

const app = express();
app.set("trust proxy", 1);

// Security headers
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" },
  })
);

// Smaller answers load faster; the live notification stream must not be held back by it
app.use(
  compression({
    filter: (req, res) => !req.path.endsWith("/stream") && compression.filter(req, res),
  })
);

// Structured request logging + correlation ID
app.use(requestLoggerMiddleware);
app.use(serverErrorWatcher);

// Strict origin allowlist CORS configuration
const buildAllowedOrigins = () => {
  const configured = [
    process.env.FRONTEND_URL,
    process.env.CLIENT_URL,
    process.env.ADMIN_URL,
    process.env.API_URL,
    process.env.BACKEND_URL,
    ...(process.env.ALLOWED_ORIGINS || "").split(","),
  ]
    .map((v) => String(v || "").trim().replace(/\/+$/, ""))
    .filter(Boolean);

  if (configured.length === 0) {
    configured.push(
      "https://labelaadvi.com",
      "https://www.labelaadvi.com",
      "https://admindashboardaadvi.onrender.com",
      "https://api.labelaadvi.com"
    );
  } else {
    configured.push("https://api.labelaadvi.com");
  }

  if (process.env.NODE_ENV !== "production") {
    configured.push(
      "http://localhost:3000",
      "http://localhost:3001",
      "http://localhost:5173",
      "http://127.0.0.1:3000",
      "http://127.0.0.1:3001"
    );
  }
  return new Set(configured);
};

export const isOriginAllowed = (origin, allowedOrigins = buildAllowedOrigins()) => {
  if (!origin) return true; // Non-browser tools, health checks, Razorpay webhooks
  const clean = String(origin).trim().replace(/\/+$/, "");
  if (allowedOrigins.has(clean)) return true;
  if (
    process.env.NODE_ENV !== "production" &&
    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(clean)
  ) {
    return true;
  }
  return false;
};

app.use(
  cors({
    origin: (origin, callback) => {
      if (isOriginAllowed(origin)) {
        return callback(null, true);
      }
      const err = new Error("CORS policy: Origin not allowed");
      err.status = 403;
      err.code = "CORS_ORIGIN_DENIED";
      return callback(err);
    },
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "token",
      "Cache-Control",
      "Pragma",
      "X-Request-Id",
      "x-razorpay-signature",
      "x-razorpay-event-id",
      "x-bootstrap-secret",
    ],
  })
);

// Capture raw body buffer for Razorpay webhook HMAC verification
app.use(
  express.json({
    limit: "2mb",
    verify: (req, _res, buf) => {
      if (buf && buf.length) {
        req.rawBody = buf;
      }
    },
  })
);
app.use(express.urlencoded({ extended: true, limit: "2mb" }));

// Global API rate limit (exclude webhooks and notification streams/polling so alerts are never throttled)
app.use("/api", (req, res, next) => {
  if (
    req.path === "/payments/webhook" ||
    req.path === "/shipping/webhook/shiprocket" ||
    req.path === "/admin/notifications/stream"
  ) {
    return next();
  }
  return apiLimiter(req, res, next);
});

app.get("/", (_req, res) => {
  res.json({ status: "ok", service: "ecommerce-server" });
});

app.use(sitemapRoutes);

// Liveness & readiness health probes
app.get("/health", (_req, res) => {
  res.status(200).json({
    status: "ok",
    uptimeSeconds: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
  });
});

app.get("/ready", (_req, res) => {
  const readyState = mongoose.connection.readyState;
  const states = { 0: "disconnected", 1: "connected", 2: "connecting", 3: "disconnecting" };
  if (readyState === 1) {
    return res.status(200).json({
      status: "ready",
      dbState: states[readyState] || "connected",
    });
  }
  return res.status(503).json({
    status: "not_ready",
    dbState: states[readyState] || "unknown",
  });
});

app.use("/api/users", userRoutes);
app.use("/api/admins", adminRoutes);
app.use("/api/admin/dashboard", adminDashboardRoutes);
app.use("/api/addresses", addressRoutes);
app.use("/api/cart", cartRoutes);
app.use("/api/categories", categoryRoutes);
app.use("/api/products", productRoutes);
app.use("/api/wishlist", wishListRoutes);
app.use("/api/reviews", reviewRoutes);
app.use("/api/reports", reportRoutes);
app.use("/api/order-items", orderItemRoutes);
app.use("/api/offers", offerRoutes);
app.use("/api/orders", orderRoutes);
app.use("/api/payments", paymentRoutes);
app.use("/api/notifications", notificationRoutes);
app.use("/api/admin/notifications", adminNotificationRoutes);
app.use("/api/carousel", carouselRoutes);
app.use("/api/colors", colorRoutes);
app.use("/api/faqs", faqRoutes);
app.use("/api/settings", settingsRoutes);
app.use("/api/tax-rules", taxRuleRoutes);
app.use("/api/about", aboutRoutes);
app.use("/api/shipping", shippingRoutes);
app.use("/api/admin/shipping", shippingRoutes);

// 404 handler for unknown routes
app.use((_req, res) => {
  res.status(404).json({ success: false, message: "Route not found", code: "NOT_FOUND" });
});

// Standardized global error handler (prevents leaking stack traces or internal errors)
app.use((err, req, res, _next) => {
  if (err?.name === "MulterError") {
    return res
      .status(400)
      .json({ success: false, message: err.message, code: "UPLOAD_ERROR" });
  }
  if (err?.type === "entity.parse.failed") {
    return res
      .status(400)
      .json({ success: false, message: "Invalid JSON payload", code: "INVALID_JSON" });
  }
  if (
    err?.message &&
    (err.message.includes("Only .jpg") ||
      err.message.includes("Only image files") ||
      err.message.includes("Unsupported or corrupted image") ||
      err.message.includes("extension does not match"))
  ) {
    return res
      .status(400)
      .json({ success: false, message: err.message, code: "INVALID_FILE_TYPE" });
  }
  const status = err?.status || 500;
  if (status >= 500) {
    logger.error("Unhandled Server Error", {
      requestId: req?.requestId,
      message: err?.message || String(err),
    });
  }
  return res.status(status).json({
    success: false,
    message: status >= 500 ? "Internal server error" : err.message || "Request error",
    code: err?.code || (status >= 500 ? "INTERNAL_ERROR" : "REQUEST_ERROR"),
  });
});

const resolveComparablePath = (target) => {
  if (!target) return "";
  const resolved = path.resolve(target);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
};

export const isEntryPoint = ({
  metaUrl = import.meta.url,
  argv1 = process.argv[1],
  pmExecPath = process.env.pm_exec_path,
} = {}) => {
  try {
    const currentFile = resolveComparablePath(fileURLToPath(metaUrl));
    const entryFile = resolveComparablePath(argv1);
    const pm2File = resolveComparablePath(pmExecPath);
    return (
      currentFile === entryFile ||
      (Boolean(pm2File) && currentFile === pm2File)
    );
  } catch {
    return false;
  }
};

const isMainModule = isEntryPoint();

if ( process.env.NODE_ENV !== "test") {
  mongoose.set("strictQuery", false);
  mongoose
    .connect(process.env.MONGO_URI)
    .then(async () => {
      logger.info("Connected to MongoDB");
      try {
        await ensureSeededColors();
        logger.info("Main color palette verified");
      } catch (seedErr) {
        logger.error("Failed to seed main colors", { error: seedErr?.message });
      }
      try {
        const migrated = await ensureMigratedCarousels();
        const deduped = await ensureUniqueSortOrderPerCategory();
        if (migrated > 0 || deduped > 0) {
          logger.info("Normalized carousel records", { migrated, deduped });
        }
      } catch (migErr) {
        logger.error("Failed to migrate legacy carousels", { error: migErr?.message });
      }
      try {
        const { default: CouponUsage } = await import("./Models/CouponUsage.js");
        await CouponUsage.collection.dropIndex("couponId_1_userId_1").catch(() => {});
      } catch {
        // Ignore if legacy index does not exist
      }
      try {
        // Replaced by an index that includes size and colour; the old one blocks a second size of the same item
        const { default: CartItem } = await import("./Models/CartItem.js");
        await CartItem.collection.dropIndex("user_1_product_1_variant_1").catch(() => {});
      } catch {
        // Ignore if legacy index does not exist
      }
      try {
        await ensureDefaultTaxRuleFromLegacySettings();
      } catch (taxMigErr) {
        logger.error("Failed to migrate legacy tax settings", { error: taxMigErr?.message });
      }
      startReservationExpiryWorker();
      startPaymentRecheckWorker();
      verifyEmailTransporter().catch(() => {});
    })
    .catch((err) => {
      logger.error("Could not connect to MongoDB", { error: err?.message });
      process.exit(1);
    });

  const PORT = process.env.PORT || 7000;
  const server = app.listen(PORT, () => logger.info(`Server running on port ${PORT}`));
  startRealtime(server, { isOriginAllowed, loadAccount: loadAccountFromToken });

  mongoose.connection.on("error", (err) => {
    logger.error("MongoDB connection error", { error: err?.message });
  });
  mongoose.connection.on("disconnected", () => {
    logger.warn("MongoDB disconnected");
  });

  let isShuttingDown = false;
  const shutdown = async (signal, exitCode = 0) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    logger.info("Graceful shutdown initiated", { signal, exitCode });

    const forceTimer = setTimeout(() => {
      logger.error("Forced shutdown after timeout", { signal });
      process.exit(exitCode || 1);
    }, 10_000);
    if (typeof forceTimer.unref === "function") forceTimer.unref();

    stopReservationExpiryWorker();
    stopPaymentRecheckWorker();
    stopRealtime();
    resetEmailTransporter();

    await new Promise((resolve) => {
      server.close(() => resolve());
    });
    await mongoose.connection.close().catch(() => {});
    process.exit(exitCode);
  };

  process.on("SIGINT", () => shutdown("SIGINT", 0));
  process.on("SIGTERM", () => shutdown("SIGTERM", 0));
  process.on("unhandledRejection", (reason) => {
    logger.error("Unhandled Promise Rejection", {
      error: reason instanceof Error ? reason.message : String(reason),
    });
    alertAdminsOfError("A background task");
  });
  process.on("uncaughtException", (err) => {
    logger.error("Uncaught Exception", {
      error: err?.message || String(err),
      stack: err?.stack,
    });
    shutdown("uncaughtException", 1);
  });
}

export default app;
