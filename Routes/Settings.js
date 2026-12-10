import express from "express";
import { Auth, authorizeRoles, optionalAuth } from "../Middleware/Auth.js";
import { getPricingSettings, updatePricingSettings } from "../Controller/Settings.js";

const router = express.Router();

// Public read-only endpoint returning safe shipping & tax status; returns admin defaultTaxRule config when authenticated as Admin
router.get("/pricing", optionalAuth, getPricingSettings);

// Admin-only settings update
router.put("/pricing", Auth, authorizeRoles("admin", "super admin"), updatePricingSettings);

export default router;
