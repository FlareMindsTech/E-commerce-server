import express from "express";
import {
  createOrderItem,
  getAllOrderItems,
  getOrderItemById,
  updateOrderItem,
  deleteOrderItem,
} from "../Controller/OrderItem.js";
import { Auth, authorizeRoles, requireAdminPermission } from "../Middleware/Auth.js";

const router = express.Router();

// Restrict arbitrary OrderItem creation to Admins only; customers checkout via POST /api/orders/checkout
router.post("/create", Auth, authorizeRoles("admin", "super admin"), requireAdminPermission("billing"), createOrderItem);
router.get("/all", Auth, authorizeRoles("admin", "super admin"), requireAdminPermission("billing"), getAllOrderItems);
router.get("/byId/:id", Auth, requireAdminPermission("billing"), getOrderItemById);
router.put("/update/:id", Auth, authorizeRoles("admin", "super admin"), requireAdminPermission("billing"), updateOrderItem);
router.delete("/delete/:id", Auth, authorizeRoles("admin", "super admin"), requireAdminPermission("billing"), deleteOrderItem);

export default router;
