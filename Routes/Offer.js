import express from "express";
import {
  createOffer,
  getAllOffers,
  getOfferById,
  updateOffer,
  deleteOffer,
  validateOffer,
} from "../Controller/Offer.js";
import { Auth, authorizeRoles, optionalAuth } from "../Middleware/Auth.js";
import { paymentLimiter } from "../Middleware/rateLimiter.js";

const router = express.Router();

router.post("/create", Auth, authorizeRoles("admin", "super admin"), createOffer);
router.post("/validate", paymentLimiter, optionalAuth, validateOffer);
router.get("/all", optionalAuth, getAllOffers);
router.get("/Id/:id", Auth, authorizeRoles("admin", "super admin"), getOfferById);
router.put("/update/:id", Auth, authorizeRoles("admin", "super admin"), updateOffer);
router.delete("/delete/:id", Auth, authorizeRoles("admin", "super admin"), deleteOffer);

export default router;
