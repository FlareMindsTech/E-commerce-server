import express from "express";
import { Auth, authorizeRoles } from "../Middleware/Auth.js";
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
router.get("/admin", Auth, authorizeRoles("super admin", "admin"), getAdminFaqs);
router.post("/", Auth, authorizeRoles("super admin", "admin"), createFaq);
router.put("/:id", Auth, authorizeRoles("super admin", "admin"), updateFaq);
router.patch("/:id/status", Auth, authorizeRoles("super admin", "admin"), toggleFaqStatus);
router.delete("/:id", Auth, authorizeRoles("super admin", "admin"), deleteFaq);

export default router;
