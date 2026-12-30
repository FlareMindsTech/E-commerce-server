import express from "express";
import {
  addItem,
  updateQuantity,
  removeItem,
  getCart,
  getCartSummary,
  getUserCart,
} from "../Controller/CartItem.js";
import { Auth, optionalAuth } from "../Middleware/Auth.js";

const router = express.Router();

// Add item to cart
router.post("/add", Auth, addItem);

// Update quantity
router.put("/update", Auth, updateQuantity);

// Remove item
router.delete("/remove/:itemId", Auth, removeItem);

// Get current user's cart
router.get("/", Auth, getCart);

// Price the cart shown on screen: totals and free shipping progress
router.post("/summary", optionalAuth, getCartSummary);

// Get cart by userId (admin or same user)
router.get("/user/:userId", Auth, getUserCart);

export default router;
