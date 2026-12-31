import { notifySystemEvent } from "../Services/notifications/notificationService.js";
import { logger } from "./logger.js";

const QUIET_MS = 60 * 60 * 1000;
const lastSent = new Map();

/** Tells the super admins in the dashboard that something broke, at most once an hour per place. */
export const alertAdminsOfError = async (place, { requestId } = {}) => {
  const now = Date.now();
  if (now - (lastSent.get(place) || 0) < QUIET_MS) return;
  lastSent.set(place, now);
  try {
    await notifySystemEvent({
      action: "SYSTEM_CRITICAL_ERROR",
      title: "Something failed on the server",
      message: `${place} failed. The server log has the details${requestId ? ` under ${requestId}` : ""}.`,
      priority: "HIGH",
      superAdminOnly: true,
      eventKey: `SERVER_ERROR:${place}:${Math.floor(now / QUIET_MS)}`,
    });
  } catch (error) {
    logger.warn("Could not send the error alert", { error: error?.message });
  }
};

/** Watches every answer. The route pattern is used, not the address, so ids and tokens stay out of it. */
export const serverErrorWatcher = (req, res, next) => {
  res.on("finish", () => {
    if (res.statusCode < 500) return;
    const route = req.route ? `${req.baseUrl}${req.route.path}` : "an unknown address";
    alertAdminsOfError(`${req.method} ${route}`, { requestId: req.requestId });
  });
  next();
};
