import express from "express";
import { Auth, authorizeRoles, requireAdminPermission } from "../Middleware/Auth.js";
import {
  adminTestShippingQuote,
  createShippingQuote,
  getAdminShippingConfig,
  getShippingStatus,
  shiprocketWebhook,
  syncPaidOrderShipment,
} from "../Controller/Shipping.js";

const router = express.Router();

// Customer authoritative shipping quote
router.post("/quote", Auth, createShippingQuote);

// Admin shipping test & status/config (reuses existing pricing/billing permissions)
router.post(
  "/test-quote",
  Auth,
  authorizeRoles("admin", "super admin"),
  requireAdminPermission("pricing"),
  adminTestShippingQuote
);
router.get(
  "/config",
  Auth,
  authorizeRoles("admin", "super admin"),
  requireAdminPermission("pricing"),
  getAdminShippingConfig
);
router.get(
  "/status",
  Auth,
  authorizeRoles("admin", "super admin"),
  requireAdminPermission("pricing", "dashboard"),
  getShippingStatus
);
router.post(
  "/orders/:orderId/sync",
  Auth,
  authorizeRoles("admin", "super admin"),
  requireAdminPermission("billing"),
  syncPaidOrderShipment
);

// Shiprocket tracking webhook
router.post("/webhook/shiprocket", shiprocketWebhook);

export default router;
