import Admin from "../Models/Admin.js";
import { enqueueEmail } from "./sendEmail.js";
import { logger } from "./logger.js";

/**
 * Email every active admin about something that needs a person to look at it.
 * Never throws: an alert must not break the payment or refund that raised it.
 */
export const notifyAdmins = async ({ subject, text, meta = {} }) => {
  try {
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
