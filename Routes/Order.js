import express from "express";
import {
  checkoutOrder,
  createOrder,
  getOrderById,
  updateOrder,
  cancelOrder,
  deleteOrder,
  getAllOrders,
  confirmOrderPayment,
  refundOrderPayment,
  updateShipment,
  updateReturnStatus,
  triggerReleaseExpiredReservations,
} from "../Controller/Order.js";
import { Auth, authorizeRoles, requireAdminPermission } from "../Middleware/Auth.js";
import { paymentLimiter } from "../Middleware/rateLimiter.js";
import { isValidObjectId } from "../Utils/validation.js";

const router = express.Router();

// Authoritative customer checkout (single-step server-side pricing, stock & coupon reservation)
router.post("/checkout", Auth, paymentLimiter, checkoutOrder);

// Create Order (routes customer payloads with `items` through authoritative checkoutOrder; rejects OrderItem tampering)
router.post("/create", Auth, paymentLimiter, createOrder);

// Get all (Admin sees all, User sees only their own)
router.get("/all", Auth, requireAdminPermission("billing", "dashboard"), getAllOrders);

// Get by ID (Owner or Admin)
router.get("/byId/:id", Auth, requireAdminPermission("billing", "dashboard"), getOrderById);

// Update Order by ID (Admin Only)
router.put("/update/:id", Auth, authorizeRoles("admin", "super admin"), requireAdminPermission("billing"), updateOrder);

// Cancel Order safely (Owner for unpaid / pre-shipment, Admin with automatic refund for paid orders)
router.post("/cancel/:id", Auth, paymentLimiter, requireAdminPermission("billing"), cancelOrder);

// Delete/Cancel Order by ID (Owner for unpaid pending orders, or Admin)
router.delete("/delete/:id", Auth, requireAdminPermission("billing"), deleteOrder);

// Physical return & QC lifecycle (Admin Only)
router.put(
  "/return-status/:id",
  Auth,
  authorizeRoles("admin", "super admin"),
  requireAdminPermission("billing"),
  updateReturnStatus
);

// Trigger reservation expiry sweep manually (Admin Only)
router.post(
  "/release-expired",
  Auth,
  authorizeRoles("admin", "super admin"),
  requireAdminPermission("billing"),
  triggerReleaseExpiredReservations
);

// Confirm Payment + Async Invoice Email (Admin Only)
router.post(
  "/confirm/:id",
  Auth,
  authorizeRoles("admin", "super admin"),
  requireAdminPermission("billing"),
  async (req, res) => {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid order ID" });
    }
    const result = await confirmOrderPayment(req.params.id, {
      changedBy: req.user._id,
    });
    if (result.success) return res.json(result);
    return res.status(result.statusCode || 500).json(result);
  }
);

// Refund Payment (supports partial & full refund) + Email (Admin Only)
router.post(
  "/refund/:id",
  Auth,
  authorizeRoles("admin", "super admin"),
  requireAdminPermission("billing"),
  paymentLimiter,
  async (req, res) => {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid order ID" });
    }
    const { amount, reason } = req.body || {};
    const result = await refundOrderPayment(req.params.id, amount, {
      changedBy: req.user._id,
      reason,
    });
    if (result.success) return res.json(result);
    return res.status(result.statusCode || 500).json(result);
  }
);

// Update Shipment (Admin Only)
router.put(
  "/shipment/:id",
  Auth,
  authorizeRoles("admin", "super admin"),
  requireAdminPermission("billing"),
  updateShipment
);

export default router;
