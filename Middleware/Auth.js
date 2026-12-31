import jwt from "jsonwebtoken";
import UserSchema from "../Models/User.js";
import adminSchema from "../Models/Admin.js";
import { hasAdminPermission } from "../Utils/adminPermissions.js";

const extractToken = (req) => {
  const headerToken = req.headers.token;
  if (typeof headerToken === "string" && headerToken.trim()) {
    return headerToken.trim();
  }
  const authHeader = req.headers.authorization || req.headers.Authorization;
  if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
    return authHeader.slice(7).trim();
  }
  return null;
};

const loadActiveAccount = async (decoded) => {
  if (!decoded || !decoded.id) return null;
  const roleHint = typeof decoded.role === "string" ? decoded.role.toLowerCase() : "";

  let account = null;
  if (roleHint === "admin" || roleHint === "super admin") {
    account = await adminSchema.findById(decoded.id).select("-password");
    if (!account) {
      account = await UserSchema.findById(decoded.id).select("-password");
    }
  } else {
    account = await UserSchema.findById(decoded.id).select("-password");
    if (!account) {
      account = await adminSchema.findById(decoded.id).select("-password");
    }
  }

  if (!account) return null;
  // Token times are whole seconds, so compare in seconds
  if (
    account.passwordChangedAt &&
    decoded.iat < Math.floor(new Date(account.passwordChangedAt).getTime() / 1000)
  ) {
    return null;
  }
  if (
    account.isActive === false ||
    (account.status && account.status.toLowerCase() === "inactive")
  ) {
    return { inactive: true, account };
  }
  return { inactive: false, account };
};

/** Same checks as Auth, for a live connection. Resolves to null when the login is not valid. */
export const loadAccountFromToken = async (token) => {
  let decoded;
  try {
    decoded = jwt.verify(token, process.env.JWT_SECRET);
  } catch {
    return null;
  }
  const result = await loadActiveAccount(decoded);
  if (!result || result.inactive) return null;
  return { account: result.account, expiresAt: decoded.exp * 1000 };
};

// ✅ Auth middleware (check if token is valid and account is active)
export const Auth = async (req, res, next) => {
  const token = extractToken(req);
  if (!token) {
    return res.status(401).json({ message: "Authorization token required" });
  }
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    const result = await loadActiveAccount(decoded);
    if (!result) {
      return res.status(401).json({ message: "Please sign in again" });
    }
    if (result.inactive) {
      return res.status(403).json({ message: "Account is inactive" });
    }
    req.user = result.account;
    next();
  } catch (err) {
    return res.status(401).json({ message: "Token invalid or expired" });
  }
};

// ✅ Optional Auth middleware (populates req.user if valid token present, otherwise proceeds as guest)
export const optionalAuth = async (req, res, next) => {
  const token = extractToken(req);
  if (!token) return next();
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    const result = await loadActiveAccount(decoded);
    if (result && !result.inactive) {
      req.user = result.account;
    }
  } catch {
    // Invalid/expired token on public route -> proceed as unauthenticated guest
  }
  next();
};

// ✅ Role-based middleware (works for both User & Admin)
export const authorizeRoles = (...allowedRoles) => {
  const normalizedAllowed = allowedRoles.map((r) => r.toLowerCase());
  return async (req, res, next) => {
    try {
      if (!req.user || !req.user.id) {
        return res.status(401).json({ message: "Authorization token required" });
      }

      const role = typeof req.user.role === "string" ? req.user.role.toLowerCase() : "";
      if (!normalizedAllowed.includes(role)) {
        return res.status(403).json({
          message: `Access denied: only [${allowedRoles.join(", ")}] can access`,
        });
      }

      next();
    } catch (error) {
      return res.status(500).json({ message: "Authorization error" });
    }
  };
};

// ✅ Granular Admin Module Permission middleware (passes super admins & non-admin user routes)
export const requireAdminPermission = (...requiredPermissions) => {
  return (req, res, next) => {
    try {
      if (!req.user || !req.user.id) {
        return res.status(401).json({ message: "Authorization token required" });
      }
      const role = typeof req.user.role === "string" ? req.user.role.toLowerCase() : "";
      if (role === "super admin" || (role !== "admin" && role !== "super admin")) {
        return next();
      }
      if (!hasAdminPermission(req.user, ...requiredPermissions)) {
        return res.status(403).json({
          success: false,
          code: "ADMIN_PERMISSION_DENIED",
          message: `Access denied: missing permission for [${requiredPermissions.join(", ")}]`,
          requiredPermissions,
        });
      }
      return next();
    } catch {
      return res.status(500).json({ message: "Permission check error" });
    }
  };
};
