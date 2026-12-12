import express from "express";
import {
  createProduct,
  getAllProducts,
  getProductById,
  updateProduct,
  deleteProduct,
  decreaseStock,
  increaseStock,
  uploadProductImage,
  deleteProductImage,
} from "../Controller/Product.js";
import { Auth, authorizeRoles, optionalAuth, requireAdminPermission } from "../Middleware/Auth.js";
import { upload } from "../Utils/cloud.js";

const router = express.Router();

const productUploadFields = upload.fields([
  { name: "images", maxCount: 10 },
  { name: "image", maxCount: 10 },
  { name: "file", maxCount: 10 },
]);

// Product routes
router.post("/create", Auth, authorizeRoles("admin", "super admin"), requireAdminPermission("products"), productUploadFields, createProduct);
router.get("/all", optionalAuth, getAllProducts);
router.get("/byId/:id", optionalAuth, getProductById);
router.put("/update/:id", Auth, authorizeRoles("admin", "super admin"), requireAdminPermission("products"), productUploadFields, updateProduct);
router.delete("/delete/:id", Auth, authorizeRoles("admin", "super admin"), requireAdminPermission("products"), deleteProduct);

// Stock management
router.post("/stock/decrease", Auth, authorizeRoles("admin", "super admin"), requireAdminPermission("products"), decreaseStock);
router.post("/stock/increase", Auth, authorizeRoles("admin", "super admin"), requireAdminPermission("products"), increaseStock);

// Image management
router.post("/upload", Auth, authorizeRoles("admin", "super admin"), requireAdminPermission("products"), productUploadFields, uploadProductImage);
router.post("/delete-image", Auth, authorizeRoles("admin", "super admin"), requireAdminPermission("products"), deleteProductImage);

export default router;
