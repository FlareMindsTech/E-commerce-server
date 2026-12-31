import jwt from "jsonwebtoken";

/**
 * In-memory fixed-window rate limiter middleware with automatic cleanup.
 * Designed for zero-dependency reliability in Express 5.
 */
export function createRateLimiter({
  windowMs = Number(process.env.RATE_LIMIT_WINDOW_MS || 15 * 60 * 1000),
  max = 100,
  message = "Too many requests, please try again later.",
  keyGenerator = (req) => req.ip || req.headers["x-forwarded-for"] || "unknown",
  skip = () => false,
} = {}) {
  const hits = new Map();

  const cleanupInterval = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits.entries()) {
      if (entry.resetAt <= now) {
        hits.delete(key);
      }
    }
  }, Math.min(windowMs, 60 * 1000));

  if (typeof cleanupInterval.unref === "function") {
    cleanupInterval.unref();
  }

  return (req, res, next) => {
    if (skip(req)) return next();

    const now = Date.now();
    const key = String(keyGenerator(req) || "unknown");
    let entry = hits.get(key);

    if (!entry || entry.resetAt <= now) {
      entry = { count: 1, resetAt: now + windowMs };
      hits.set(key, entry);
    } else {
      entry.count += 1;
    }

    const remaining = Math.max(0, max - entry.count);
    res.setHeader("X-RateLimit-Limit", String(max));
    res.setHeader("X-RateLimit-Remaining", String(remaining));
    res.setHeader("X-RateLimit-Reset", String(Math.ceil(entry.resetAt / 1000)));

    if (entry.count > max) {
      const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      res.setHeader("Retry-After", String(retryAfterSec));
      return res.status(429).json({
        success: false,
        message,
        code: "RATE_LIMIT_EXCEEDED",
      });
    }

    next();
  };
}

export const authLimiter = createRateLimiter({
  // Per address and account, so one customer's wrong passwords do not lock out a whole network
  keyGenerator: (req) => `${req.ip}|${String(req.body?.email || "").trim().toLowerCase()}`,
  windowMs: Number(process.env.RATE_LIMIT_WINDOW_MS || 15 * 60 * 1000),
  max: Number(process.env.RATE_LIMIT_AUTH_MAX || 20),
  message: "Too many authentication attempts. Please try again later.",
});

// Many phones share one mobile network address, so signed-in customers are counted one by one
const accountOrIp = (req) => {
  if (req.user?.id) return `user:${req.user.id}`;
  const token = req.headers.token || String(req.headers.authorization || "").replace(/^Bearer /, "");
  if (token) {
    try {
      return `user:${jwt.verify(token, process.env.JWT_SECRET).id}`;
    } catch {
      // Not a real login: counted by address like any visitor
    }
  }
  return req.ip;
};

export const paymentCheckLimiter = createRateLimiter({
  max: Number(process.env.RATE_LIMIT_PAYMENT_CHECK_MAX || 90),
  message: "Too many payment checks. Please wait a few minutes.",
  keyGenerator: accountOrIp,
});

// The contact form sends an email to the store and is open to visitors
export const contactLimiter = createRateLimiter({
  max: Number(process.env.RATE_LIMIT_CONTACT_MAX || 5),
  message: "You have sent several messages. Please wait 15 minutes, or call or WhatsApp us.",
  keyGenerator: accountOrIp,
});

export const paymentLimiter = createRateLimiter({
  keyGenerator: accountOrIp,
  windowMs: Number(process.env.RATE_LIMIT_WINDOW_MS || 15 * 60 * 1000),
  max: Number(process.env.RATE_LIMIT_PAYMENT_MAX || 40),
  message: "Too many payment or coupon requests. Please try again later.",
});

export const apiLimiter = createRateLimiter({
  keyGenerator: accountOrIp,
  windowMs: Number(process.env.RATE_LIMIT_WINDOW_MS || 15 * 60 * 1000),
  max: Number(process.env.RATE_LIMIT_API_MAX || 1000),
  message: "Too many requests from this IP. Please slow down.",
});
