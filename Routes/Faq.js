import express from "express";
import { Auth, authorizeRoles, requireAdminPermission } from "../Middleware/Auth.js";
import {
  getPublicFaqs,
  getAdminFaqs,
  createFaq,
  updateFaq,
  toggleFaqStatus,
  deleteFaq,
} from "../Controller/Faq.js";

const router = express.Router();

// Public endpoint (returns only active FAQs sorted by sortOrder asc)
router.get("/", getPublicFaqs);

// Admin FAQ management endpoints
router.get("/admin", Auth, authorizeRoles("super admin", "admin"), requireAdminPermission("faqs"), getAdminFaqs);
router.post("/", Auth, authorizeRoles("super admin", "admin"), requireAdminPermission("faqs"), createFaq);
router.put("/:id", Auth, authorizeRoles("super admin", "admin"), requireAdminPermission("faqs"), updateFaq);
router.patch("/:id/status", Auth, authorizeRoles("super admin", "admin"), requireAdminPermission("faqs"), toggleFaqStatus);
router.delete("/:id", Auth, authorizeRoles("super admin", "admin"), requireAdminPermission("faqs"), deleteFaq);

export default router;
