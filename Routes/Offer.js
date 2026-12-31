import express from "express";
import {
  createOffer,
  getAllOffers,
  getOfferById,
  updateOffer,
  deleteOffer,
  validateOffer,
} from "../Controller/Offer.js";
import { Auth, authorizeRoles, optionalAuth, requireAdminPermission } from "../Middleware/Auth.js";
import { paymentLimiter } from "../Middleware/rateLimiter.js";

const router = express.Router();

router.post("/create", Auth, authorizeRoles("admin", "super admin"), requireAdminPermission("coupons"), createOffer);
router.post("/validate", paymentLimiter, optionalAuth, validateOffer);
// Coupon codes are for admins only; customers type the code they were given
router.get("/all", Auth, authorizeRoles("admin", "super admin"), getAllOffers);
router.get("/Id/:id", Auth, authorizeRoles("admin", "super admin"), requireAdminPermission("coupons"), getOfferById);
router.put("/update/:id", Auth, authorizeRoles("admin", "super admin"), requireAdminPermission("coupons"), updateOffer);
router.delete("/delete/:id", Auth, authorizeRoles("admin", "super admin"), requireAdminPermission("coupons"), deleteOffer);

export default router;
