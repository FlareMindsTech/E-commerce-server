import express from "express";
import {
  createReview,
  getAllReviews,
  getReviewsByVariant,
  deleteReview,
} from "../Controller/Review.js";
import { Auth, authorizeRoles, requireAdminPermission } from "../Middleware/Auth.js";

const router = express.Router();

// POST -> Add review (Authenticated users with delivered purchase only)
router.post("/create", Auth, createReview);

// GET -> Admin paginated review list
router.get("/all", Auth, authorizeRoles("admin", "super admin"), requireAdminPermission("products", "billing"), getAllReviews);

// GET -> Get reviews for a product
router.get("/product/:id", getReviewsByVariant);

// DELETE -> Delete review by ID (Owner or Admin)
router.delete("/delete/:id", Auth, deleteReview);

export default router;
