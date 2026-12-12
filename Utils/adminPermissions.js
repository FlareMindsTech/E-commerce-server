export const ADMIN_PERMISSION_KEYS = Object.freeze([
  "dashboard",
  "products",
  "users",
  "coupons",
  "pricing",
  "tax_rules",
  "carousel",
  "faqs",
  "about",
  "inquiries",
  "billing",
]);

const PERMISSION_SET = new Set(ADMIN_PERMISSION_KEYS);

export const validateAndNormalizePermissions = (rawPermissions) => {
  if (!Array.isArray(rawPermissions)) {
    return {
      valid: false,
      permissions: [],
      error: "permissions must be an array of valid module keys",
    };
  }

  const normalizedSet = new Set();
  for (const item of rawPermissions) {
    if (typeof item !== "string") {
      return {
        valid: false,
        permissions: [],
        error: "Each permission key must be a string",
      };
    }
    const clean = item.trim().toLowerCase();
    if (!clean) continue;
    if (!PERMISSION_SET.has(clean)) {
      return {
        valid: false,
        permissions: [],
        error: `Invalid permission module "${item}"`,
      };
    }
    normalizedSet.add(clean);
  }

  const ordered = ADMIN_PERMISSION_KEYS.filter((key) => normalizedSet.has(key));
  return { valid: true, permissions: ordered, error: null };
};

export const resolveEffectivePermissions = (account) => {
  if (!account) return [];
  const role = typeof account.role === "string" ? account.role.toLowerCase() : "";
  if (role === "super admin") {
    return [...ADMIN_PERMISSION_KEYS];
  }
  if (role !== "admin") {
    return [];
  }
  // Legacy admin accounts created before custom module permissions keep default full admin access
  if (!account.hasCustomPermissions) {
    return [...ADMIN_PERMISSION_KEYS];
  }
  const stored = Array.isArray(account.permissions) ? account.permissions : [];
  return ADMIN_PERMISSION_KEYS.filter((key) => stored.includes(key));
};

export const hasAdminPermission = (account, ...requiredPermissions) => {
  if (!account) return false;
  const role = typeof account.role === "string" ? account.role.toLowerCase() : "";
  if (role === "super admin") return true;
  if (role !== "admin") return false;
  if (!requiredPermissions || requiredPermissions.length === 0) return true;

  const effective = new Set(resolveEffectivePermissions(account));
  return requiredPermissions.some((perm) => effective.has(String(perm).toLowerCase()));
};
