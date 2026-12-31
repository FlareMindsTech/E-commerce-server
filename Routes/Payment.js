import express from "express";
import {
  createPayment,
  verifyRazorpayPayment,
  checkOrderPayment,
  refundPayment,
  razorpayWebhook,
  getPaymentById,
  getAllPayments,
} from "../Controller/Payment.js";
import { Auth, authorizeRoles, requireAdminPermission } from "../Middleware/Auth.js";
import { paymentLimiter, paymentCheckLimiter } from "../Middleware/rateLimiter.js";

const router = express.Router();

// Create a payment for an order
router.post("/create", Auth, paymentLimiter, createPayment);

// Verify payment (after successful Razorpay payment)
router.post("/verify", Auth, paymentLimiter, verifyRazorpayPayment);

// Ask Razorpay whether the money for an order arrived (after a closed payment window)
router.post("/check/:orderId", Auth, paymentCheckLimiter, checkOrderPayment);

// Refund a payment (admin/super admin only)
router.post(
  "/refund",
  Auth,
  authorizeRoles("super admin", "admin"),
  requireAdminPermission("billing"),
  paymentLimiter,
  refundPayment
);

// Razorpay Webhook (verified via HMAC SHA-256 signature)
router.post("/webhook", razorpayWebhook);

// Get all payments (admin & super admin only) <-- MUST come before /:id
router.get("/all", Auth, authorizeRoles("admin", "super admin"), requireAdminPermission("billing"), getAllPayments);

// Get payment by ID (owner or admin)
router.get("/:id", Auth, requireAdminPermission("billing"), getPaymentById);

export default router;
