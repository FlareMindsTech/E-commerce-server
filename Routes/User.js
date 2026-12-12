import express from "express";
import {
  registerUser,
  loginUser,
  forgotPassword,
  resetPassword,
  getAllUsers,
  getUserById,
  getUserProfile,
  updateUserProfile,
  deleteUserProfile,
  uploadProfileImage,
  getProfileImage,
  deleteProfileImage,
} from "../Controller/User.js";

import { Auth, authorizeRoles, requireAdminPermission } from "../Middleware/Auth.js";
import { authLimiter } from "../Middleware/rateLimiter.js";
import { upload } from "../Utils/cloud.js";

const router = express.Router();

// ---------- Public Routes (Rate Limited) ----------
router.post("/register", authLimiter, registerUser);
router.post("/login", authLimiter, loginUser);
router.post("/forgot-password", authLimiter, forgotPassword);
router.post("/reset-password/:token", authLimiter, resetPassword);

// ---------- Admin Routes ----------
router.get("/all", Auth, authorizeRoles("admin", "super admin"), requireAdminPermission("users"), getAllUsers);
router.get("/byId/:id", Auth, authorizeRoles("admin", "super admin"), requireAdminPermission("users"), getUserById);

router.get("/me", Auth, getUserProfile);
router.put("/update/:id", Auth, updateUserProfile);
router.delete("/delete/:id", Auth, deleteUserProfile);

const profileUploadFields = upload.fields([
  { name: "profileImage", maxCount: 1 },
  { name: "file", maxCount: 1 },
  { name: "image", maxCount: 1 },
]);

// ---------- Profile Image Routes ----------
router.post("/upload-profile", Auth, profileUploadFields, uploadProfileImage);
router.get("/profile-image/:id", Auth, getProfileImage);
router.delete("/delete-profile-image", Auth, deleteProfileImage);

export default router;
