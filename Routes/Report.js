import express from "express";
import {
  createReport,
  getReports,
  getReportById,
  deleteReport,
} from "../Controller/Report.js";
import { Auth, authorizeRoles, optionalAuth, requireAdminPermission } from "../Middleware/Auth.js";
import { contactLimiter } from "../Middleware/rateLimiter.js";

const router = express.Router();

// POST → Create a new report (anyone; linked to the account when signed in)
router.post("/create", contactLimiter, optionalAuth, createReport);

// GET → Get all reports (Admin only)
router.get("/all", Auth, authorizeRoles("super admin", "admin"), requireAdminPermission("inquiries"), getReports);

// GET → Get single report by ID (Admin only)
router.get("/byId/:id", Auth, authorizeRoles("super admin", "admin"), requireAdminPermission("inquiries"), getReportById);

// DELETE → Delete a report by ID (Admin only)
router.delete("/delete/:id", Auth, authorizeRoles("super admin", "admin"), requireAdminPermission("inquiries"), deleteReport);

export default router;
