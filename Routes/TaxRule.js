import express from "express";
import { Auth, authorizeRoles } from "../Middleware/Auth.js";
import {
  getAllTaxRules,
  createTaxRule,
  updateTaxRule,
  updateTaxRuleStatus,
  deleteTaxRule,
} from "../Controller/TaxRule.js";

const router = express.Router();

router.get("/", Auth, authorizeRoles("admin", "super admin"), getAllTaxRules);
router.post("/", Auth, authorizeRoles("admin", "super admin"), createTaxRule);
router.put("/:id", Auth, authorizeRoles("admin", "super admin"), updateTaxRule);
router.patch("/:id/status", Auth, authorizeRoles("admin", "super admin"), updateTaxRuleStatus);
router.delete("/:id", Auth, authorizeRoles("admin", "super admin"), deleteTaxRule);

export default router;
