import express from "express";
import {
  getDashboardSummary,
  getDashboardRevenue,
  getDashboardOrders,
  getDashboardProducts,
  getDashboardCategories,
} from "../Controller/AdminDashboard.js";
import { Auth, authorizeRoles } from "../Middleware/Auth.js";

const router = express.Router();

router.use(Auth, authorizeRoles("admin", "super admin"));

router.get("/summary", getDashboardSummary);
router.get("/revenue", getDashboardRevenue);
router.get("/orders", getDashboardOrders);
router.get("/products", getDashboardProducts);
router.get("/categories", getDashboardCategories);

export default router;
