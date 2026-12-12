import express from "express";
import { upload } from "../Utils/cloud.js";
import { Auth, authorizeRoles, requireAdminPermission } from "../Middleware/Auth.js";
import {
  getPublicAboutCards,
  getAdminAboutCards,
  getAdminAboutCardById,
  createAboutCard,
  updateAboutCard,
  toggleAboutCardStatus,
  reorderAboutCards,
  deleteAboutCard,
} from "../Controller/About.js";

const router = express.Router();

const aboutUploadFields = upload.fields([
  { name: "image", maxCount: 1 },
  { name: "file", maxCount: 1 },
]);

// Public customer endpoint (returns only Active About cards sorted by displayOrder ascending)
router.get("/", getPublicAboutCards);

// Admin About management endpoints (must register static segments before :id)
router.get("/admin", Auth, authorizeRoles("super admin", "admin"), requireAdminPermission("about"), getAdminAboutCards);
router.get("/admin/:id", Auth, authorizeRoles("super admin", "admin"), requireAdminPermission("about"), getAdminAboutCardById);
router.post("/", Auth, authorizeRoles("super admin", "admin"), requireAdminPermission("about"), aboutUploadFields, createAboutCard);
router.patch("/reorder", Auth, authorizeRoles("super admin", "admin"), requireAdminPermission("about"), reorderAboutCards);
router.put("/reorder", Auth, authorizeRoles("super admin", "admin"), requireAdminPermission("about"), reorderAboutCards);
router.put("/:id", Auth, authorizeRoles("super admin", "admin"), requireAdminPermission("about"), aboutUploadFields, updateAboutCard);
router.patch("/:id", Auth, authorizeRoles("super admin", "admin"), requireAdminPermission("about"), aboutUploadFields, updateAboutCard);
router.patch("/:id/status", Auth, authorizeRoles("super admin", "admin"), requireAdminPermission("about"), toggleAboutCardStatus);
router.delete("/:id", Auth, authorizeRoles("super admin", "admin"), requireAdminPermission("about"), deleteAboutCard);

export default router;
