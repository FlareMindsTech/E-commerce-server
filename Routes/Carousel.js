import express from "express";
import { upload } from "../Utils/cloud.js";
import { Auth, authorizeRoles, requireAdminPermission } from "../Middleware/Auth.js";
import {
  getHomeCarousel,
  getCategoryCarousel,
  getCarouselImages,
  getAdminCarousels,
  getAdminCarouselById,
  createCarousel,
  updateCarousel,
  uploadCarouselImages,
  reorderCarouselImages,
  reorderCarousels,
  deleteCarouselImage,
  deleteCarousel,
} from "../Controller/Carousel.js";

const router = express.Router();

const carouselUploadFields = upload.fields([
  { name: "images", maxCount: 10 },
  { name: "image", maxCount: 10 },
  { name: "file", maxCount: 10 },
]);

// Public customer endpoints (only active carousel data)
router.get("/home", getHomeCarousel);
router.get("/category/:categoryId", getCategoryCarousel);
router.get("/all", getCarouselImages);

// Admin carousel management endpoints
router.get("/admin/all", Auth, authorizeRoles("super admin", "admin"), requireAdminPermission("carousel"), getAdminCarousels);
router.get("/admin/:id", Auth, authorizeRoles("super admin", "admin"), requireAdminPermission("carousel"), getAdminCarouselById);
router.post("/", Auth, authorizeRoles("super admin", "admin"), requireAdminPermission("carousel"), carouselUploadFields, createCarousel);
router.put("/reorder", Auth, authorizeRoles("super admin", "admin"), requireAdminPermission("carousel"), reorderCarousels);
router.put("/:id", Auth, authorizeRoles("super admin", "admin"), requireAdminPermission("carousel"), updateCarousel);
router.post(
  "/:id/images",
  Auth,
  authorizeRoles("super admin", "admin"),
  requireAdminPermission("carousel"),
  carouselUploadFields,
  uploadCarouselImages
);
router.put(
  "/:id/images/reorder",
  Auth,
  authorizeRoles("super admin", "admin"),
  requireAdminPermission("carousel"),
  reorderCarouselImages
);
router.delete(
  "/:id/images/:imageId",
  Auth,
  authorizeRoles("super admin", "admin"),
  requireAdminPermission("carousel"),
  deleteCarouselImage
);
router.delete("/:id", Auth, authorizeRoles("super admin", "admin"), requireAdminPermission("carousel"), deleteCarousel);

export default router;
