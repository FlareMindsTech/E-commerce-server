import express from "express";
import {
  deleteAdminNotification,
  getAdminNotificationPreferences,
  getAdminNotifications,
  getAdminUnreadCount,
  markAllAdminNotificationsRead,
  markAdminNotificationRead,
  streamAdminNotifications,
  updateAdminNotificationPreferences,
} from "../Controller/Notification.js";
import { Auth, authorizeRoles } from "../Middleware/Auth.js";

const router = express.Router();

// Every route requires authenticated Admin or Super Admin; controllers enforce recipientId + organizationId isolation.
router.use(Auth, authorizeRoles("admin", "super admin"));

router.get("/", getAdminNotifications);
router.get("/unread-count", getAdminUnreadCount);
router.get("/stream", streamAdminNotifications);
router.get("/preferences", getAdminNotificationPreferences);
router.put("/preferences", updateAdminNotificationPreferences);
router.patch("/read-all", markAllAdminNotificationsRead);
router.patch("/:id/read", markAdminNotificationRead);
router.delete("/:id", deleteAdminNotification);

export default router;
