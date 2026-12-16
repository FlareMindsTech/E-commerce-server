import express from "express";
import { Auth, authorizeRoles, requireAdminPermission } from "../Middleware/Auth.js";
import {
  adminTestShippingQuote,
  assignOrderCourier,
  createShippingQuote,
  getAdminShippingConfig,
  getOrderCouriers,
  getShippingCouriers,
  getShippingStatus,
  shiprocketWebhook,
  syncPaidOrderShipment,
} from "../Controller/Shipping.js";
import { getPricingSettings, updatePricingSettings } from "../Controller/Settings.js";

const router = express.Router();

// Customer authoritative shipping quote
router.post("/quote", Auth, createShippingQuote);

// Admin shipping settings aliases & test/status/couriers (reuses existing pricing/billing permissions)
router.get(
  "/settings",
  Auth,
  authorizeRoles("admin", "super admin"),
  requireAdminPermission("pricing"),
  getPricingSettings
);
router.put(
  "/settings",
  Auth,
  authorizeRoles("admin", "super admin"),
  requireAdminPermission("pricing"),
  updatePricingSettings
);
router.get(
  "/couriers",
  Auth,
  authorizeRoles("admin", "super admin"),
  requireAdminPermission("pricing", "billing"),
  getShippingCouriers
);
router.get(
  "/orders/:orderId/couriers",
  Auth,
  authorizeRoles("admin", "super admin"),
  requireAdminPermission("billing"),
  getOrderCouriers
);
router.post(
  "/orders/:orderId/assign-courier",
  Auth,
  authorizeRoles("admin", "super admin"),
  requireAdminPermission("billing"),
  assignOrderCourier
);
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
