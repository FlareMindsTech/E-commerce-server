import express from "express";
import {
  createCategory,
  getAllCategories,
  getCategoryById,
  updateCategory,
  deleteCategory,
} from "../Controller/Category.js";
import { Auth, authorizeRoles, optionalAuth, requireAdminPermission } from "../Middleware/Auth.js";
import { upload } from "../Utils/cloud.js";

const router = express.Router();

const categoryUploadFields = upload.fields([
  { name: "image", maxCount: 1 },
  { name: "file", maxCount: 1 },
]);

// Create category (Admin & Super Admin)
router.post("/create", Auth, authorizeRoles("admin", "super admin"), requireAdminPermission("products"), categoryUploadFields, createCategory);

// Get all categories (Public / Optional Auth)
router.get("/all", optionalAuth, getAllCategories);

// Get category by ID (Public / Optional Auth)
router.get("/byId/:id", optionalAuth, getCategoryById);

// Update category (Admin & Super Admin)
router.put("/update/:id", Auth, authorizeRoles("admin", "super admin"), requireAdminPermission("products"), categoryUploadFields, updateCategory);

// Delete category (Super Admin only)
router.delete("/delete/:id", Auth, authorizeRoles("super admin"), deleteCategory);

export default router;
