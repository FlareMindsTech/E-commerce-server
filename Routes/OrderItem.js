import express from "express";
import {
  createOrderItem,
  getAllOrderItems,
  getOrderItemById,
  updateOrderItem,
  deleteOrderItem,
} from "../Controller/OrderItem.js";
import { Auth, authorizeRoles } from "../Middleware/Auth.js";

const router = express.Router();

// Restrict arbitrary OrderItem creation to Admins only; customers checkout via POST /api/orders/checkout
router.post("/create", Auth, authorizeRoles("admin", "super admin"), createOrderItem);
router.get("/all", Auth, authorizeRoles("admin", "super admin"), getAllOrderItems);
router.get("/byId/:id", Auth, getOrderItemById);
router.put("/update/:id", Auth, authorizeRoles("admin", "super admin"), updateOrderItem);
router.delete("/delete/:id", Auth, authorizeRoles("admin", "super admin"), deleteOrderItem);

export default router;
