import express from "express";
import {
  createNotification,
  getUserNotifications,
  markAsRead,
  deleteNotification,
  getAllNotifications,
} from "../Controller/Notification.js";
import { Auth, authorizeRoles } from "../Middleware/Auth.js";

const router = express.Router();

// Create notification (Admin only)
router.post("/create", Auth, authorizeRoles("admin", "super admin"), createNotification);

// Get notifications for a specific user (Owner or Admin)
router.get("/Id/:userId", Auth, getUserNotifications);

// Mark as read (Owner or Admin)
router.put("/update/:id/read", Auth, markAsRead);

// Delete notification (Owner or Admin)
router.delete("/delete/:id", Auth, deleteNotification);

// Get all notifications (Admin only)
router.get("/all", Auth, authorizeRoles("admin", "super admin"), getAllNotifications);

export default router;
