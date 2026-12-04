import express from "express";
import { Auth, authorizeRoles } from "../Middleware/Auth.js";
import { getPricingSettings, updatePricingSettings } from "../Controller/Settings.js";

const router = express.Router();

// Public read-only endpoint returning active tax & shipping settings (no admin internals exposed)
router.get("/pricing", getPricingSettings);

// Admin-only settings update
router.put("/pricing", Auth, authorizeRoles("admin", "super admin"), updatePricingSettings);

export default router;
