import crypto from "crypto";

const SENSITIVE_KEYS = new Set([
  "password",
  "confirmpassword",
  "token",
  "resettoken",
  "resetpasswordtoken",
  "jwt",
  "authorization",
  "secret",
  "key_secret",
  "razorpay_signature",
  "smtp_pass",
  "smtp_password",
  "email_password",
  "pass",
  "auth",
  "accesskey",
]);

const redactObject = (obj) => {
  if (!obj || typeof obj !== "object") return obj;
  if (Array.isArray(obj)) return obj.map(redactObject);
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (SENSITIVE_KEYS.has(k.toLowerCase())) {
      out[k] = "[REDACTED]";
    } else if (v && typeof v === "object") {
      out[k] = redactObject(v);
    } else {
      out[k] = v;
    }
  }
  return out;
};

export const logEvent = (level, message, meta = {}) => {
  if (process.env.NODE_ENV === "test" && level !== "error") return;
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    message,
    ...redactObject(meta),
  };
  const line = JSON.stringify(entry);
  if (level === "error") {
    console.error(line);
  } else if (level === "warn") {
    console.warn(line);
  } else {
    console.log(line);
  }
};

export const logger = {
  info: (message, meta) => logEvent("info", message, meta),
  warn: (message, meta) => logEvent("warn", message, meta),
  error: (message, meta) => logEvent("error", message, meta),
};

export const requestLoggerMiddleware = (req, res, next) => {
  const requestId =
    (typeof req.headers["x-request-id"] === "string" && req.headers["x-request-id"].trim()) ||
    crypto.randomUUID();
  req.requestId = requestId;
  res.setHeader("X-Request-Id", requestId);

  const start = Date.now();
  res.on("finish", () => {
    const durationMs = Date.now() - start;
    const role = (req.user?.role || "").toLowerCase();
    const isAdmin = role === "admin" || role === "super admin";
    logger.info("http_request", {
      requestId,
      method: req.method,
      path: req.originalUrl || req.url,
      statusCode: res.statusCode,
      durationMs,
      userId: !isAdmin && req.user?.id ? String(req.user.id) : undefined,
      adminId: isAdmin && req.user?.id ? String(req.user.id) : undefined,
    });
  });

  next();
};
