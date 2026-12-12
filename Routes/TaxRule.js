import express from "express";
import { Auth, authorizeRoles, requireAdminPermission } from "../Middleware/Auth.js";
import {
  getAllTaxRules,
  createTaxRule,
  updateTaxRule,
  updateTaxRuleStatus,
  deleteTaxRule,
} from "../Controller/TaxRule.js";

const router = express.Router();

router.get("/", Auth, authorizeRoles("admin", "super admin"), requireAdminPermission("tax_rules", "products", "pricing"), getAllTaxRules);
router.post("/", Auth, authorizeRoles("admin", "super admin"), requireAdminPermission("tax_rules"), createTaxRule);
router.put("/:id", Auth, authorizeRoles("admin", "super admin"), requireAdminPermission("tax_rules"), updateTaxRule);
router.patch("/:id/status", Auth, authorizeRoles("admin", "super admin"), requireAdminPermission("tax_rules"), updateTaxRuleStatus);
router.delete("/:id", Auth, authorizeRoles("admin", "super admin"), requireAdminPermission("tax_rules"), deleteTaxRule);

export default router;
