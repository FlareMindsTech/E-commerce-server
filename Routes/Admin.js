import express from "express";
import {
  createSuperAdmin,
  createAdmin,
  getAdmins,
  getAdminMe,
  getAdminById,
  updateAdmin,
  deleteAdmin,
  loginAdmin,
} from "../Controller/Admin.js";
import { Auth, authorizeRoles } from "../Middleware/Auth.js";
import { authLimiter } from "../Middleware/rateLimiter.js";

const router = express.Router();

/* ==============================
   ONE-TIME SUPER ADMIN ROUTE
============================== */
router.post("/create-superadmin", authLimiter, createSuperAdmin);

/* ==============================
   LOGIN
============================== */
router.post("/login", authLimiter, loginAdmin);

/* ==============================
   ADMIN MANAGEMENT (PROTECTED)
============================== */
router.get("/me", Auth, authorizeRoles("super admin", "admin"), getAdminMe);
router.post("/create", Auth, authorizeRoles("super admin"), createAdmin);
router.get("/all", Auth, authorizeRoles("super admin"), getAdmins);
router.get("/byId/:id", Auth, authorizeRoles("super admin", "admin"), getAdminById);
router.put("/update/:id", Auth, authorizeRoles("super admin"), updateAdmin);
router.delete("/delete/:id", Auth, authorizeRoles("super admin"), deleteAdmin);

export default router;
