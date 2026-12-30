import Admin from "../Models/Admin.js";
import { enqueueEmail } from "./sendEmail.js";
import { logger } from "./logger.js";
import { notifySystemEvent } from "../Services/notifications/notificationService.js";

/**
 * Email every active admin about something that needs a person to look at it,
 * and surface a critical alert in the Admin Notification Center.
 * Never throws: an alert must not break the payment or refund that raised it.
 */
export const notifyAdmins = async ({ subject, text, meta = {} }) => {
  try {
    const orderId = meta?.orderId ? String(meta.orderId) : null;
    await notifySystemEvent({
      action: "SYSTEM_CRITICAL_ERROR",
      title: subject || "Critical Store Alert",
      message: text || subject || "Immediate admin attention required.",
      priority: "CRITICAL",
      entityType: orderId ? "ORDER" : "SYSTEM",
      entityId: orderId,
      metadata: meta,
      forceCritical: true,
      eventKey: orderId ? `system:critical:${subject}:${orderId}` : null,
    });

    const admins = await Admin.find({
      role: { $in: ["super admin", "admin"] },
      status: "Active",
    });
    const to = admins.map((a) => a.email).filter(Boolean);
    if (to.length === 0) return;
    enqueueEmail({ to, subject, text, context: "Admin alert email", meta });
  } catch (error) {
    logger.error("Admin alert failed", { subject, error: error?.message, ...meta });
  }
};
