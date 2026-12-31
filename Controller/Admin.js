import Admin from "../Models/Admin.js";
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import crypto from "crypto";
import {
  isValidObjectId,
  asNonEmptyString,
  escapeRegex,
  parsePagination,
  handleControllerError,
} from "../Utils/validation.js";
import {
  ADMIN_PERMISSION_KEYS,
  resolveEffectivePermissions,
  validateAndNormalizePermissions,
} from "../Utils/adminPermissions.js";

const passwordRegex = /^(?=.*[A-Z])(?=.*[a-z])(?=.*\d).{8,}$/;
const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const generateToken = (id, role) => {
  return jwt.sign({ id, role }, process.env.JWT_SECRET, { expiresIn: "2d" });
};

function timingSafeCompareStrings(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// ---------------- Admin Login ----------------
export const loginAdmin = async (req, res) => {
  try {
    const emailRaw = asNonEmptyString(req.body?.email);
    const password = typeof req.body?.password === "string" ? req.body.password : "";

    if (!emailRaw || !password) {
      return res.status(400).json({ message: "Email and password are required" });
    }

    const email = emailRaw.toLowerCase();
    if (!emailRegex.test(email)) {
      return res.status(400).json({ message: "Invalid email format" });
    }

    if (!passwordRegex.test(password)) {
      return res.status(400).json({
        message:
          "Password must be at least 8 characters long, contain uppercase, lowercase, and a number",
      });
    }

    const admin = await Admin.findOne({ email, isActive: { $ne: false } }).select("+password");
    if (!admin) return res.status(400).json({ message: "Invalid email or password" });

    const isMatch = await bcrypt.compare(password, admin.password);
    if (!isMatch) return res.status(400).json({ message: "Invalid email or password" });

    if (admin.status === "Inactive" || admin.isActive === false) {
      return res
        .status(403)
        .json({ message: "Your account is inactive. Please contact Super Admin." });
    }

    const token = generateToken(admin._id, admin.role);

    const effectivePermissions = resolveEffectivePermissions(admin);
    res.json({
      token,
      id: admin._id,
      role: admin.role,
      name: admin.name,
      email: admin.email,
      status: admin.status,
      hasCustomPermissions: Boolean(admin.hasCustomPermissions),
      permissions: effectivePermissions,
    });
  } catch (err) {
    return handleControllerError(res, err, "Admin Login Error");
  }
};

// ---------------- Get Authenticated Admin Profile (/api/admins/me) ----------------
export const getAdminMe = async (req, res) => {
  try {
    const admin = await Admin.findOne({
      _id: req.user.id,
      isActive: { $ne: false },
    }).select("-password");

    if (!admin) {
      return res.status(404).json({ success: false, message: "Admin not found" });
    }

    res.json({
      success: true,
      admin: {
        id: admin._id,
        _id: admin._id,
        name: admin.name,
        email: admin.email,
        role: admin.role,
        status: admin.status,
        hasCustomPermissions: Boolean(admin.hasCustomPermissions),
        permissions: resolveEffectivePermissions(admin),
        createdAt: admin.createdAt,
      },
    });
  } catch (err) {
    return handleControllerError(res, err, "Get Admin Profile Error");
  }
};

// ---------------- Create Super Admin (Strictly One-Time Bootstrap) ----------------
export const createSuperAdmin = async (req, res) => {
  try {
    // Require configured bootstrap secret if present in environment
    const configuredSecret = process.env.SUPER_ADMIN_BOOTSTRAP_SECRET;
    if (configuredSecret) {
      const providedSecret =
        asNonEmptyString(req.headers["x-bootstrap-secret"]) ||
        asNonEmptyString(req.body?.bootstrapSecret) ||
        "";
      if (!timingSafeCompareStrings(providedSecret, configuredSecret)) {
        return res
          .status(403)
          .json({ message: "Invalid or missing bootstrap authorization secret." });
      }
    }

    // Enforce strictly one-time bootstrap: block if ANY active super admin already exists
    const existingSuperAdmin = await Admin.findOne({
      role: "super admin",
      isActive: { $ne: false },
    });
    if (existingSuperAdmin) {
      return res
        .status(403)
        .json({ message: "Super Admin already exists. Public registration is disabled." });
    }

    const name = asNonEmptyString(req.body?.name);
    const emailRaw = asNonEmptyString(req.body?.email);
    const password = typeof req.body?.password === "string" ? req.body.password : "";

    if (!name || !emailRaw || !password) {
      return res.status(400).json({ message: "Name, email, and password are required" });
    }

    const email = emailRaw.toLowerCase();
    if (!emailRegex.test(email)) {
      return res.status(400).json({ message: "Invalid email format" });
    }

    if (!passwordRegex.test(password)) {
      return res.status(400).json({
        message:
          "Password must be at least 8 characters long, contain uppercase, lowercase, and a number",
      });
    }

    const existingEmail = await Admin.findOne({ email });
    if (existingEmail) {
      return res.status(400).json({ message: "Email already registered" });
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    let superAdmin;
    try {
      superAdmin = await Admin.create({
        name,
        email,
        password: hashedPassword,
        role: "super admin",
        isActive: true,
      });
    } catch (createErr) {
      if (createErr?.code === 11000 && createErr?.keyPattern?.role) {
        return res
          .status(403)
          .json({ message: "Super Admin already exists. Public registration is disabled." });
      }
      throw createErr;
    }

    res.status(201).json({
      message: "Super Admin created successfully",
      admin: {
        id: superAdmin._id,
        name: superAdmin.name,
        email: superAdmin.email,
        role: superAdmin.role,
      },
    });
  } catch (error) {
    return handleControllerError(res, error, "Create Super Admin Error");
  }
};

// ---------------- Create Admin (Super Admin only) ----------------
export const createAdmin = async (req, res) => {
  try {
    const name = asNonEmptyString(req.body?.name);
    const emailRaw = asNonEmptyString(req.body?.email);
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    const roleRaw = typeof req.body?.role === "string" ? req.body.role.trim().toLowerCase() : "admin";

    if (!name || !emailRaw || !password) {
      return res.status(400).json({ message: "Name, email, and password are required" });
    }

    const email = emailRaw.toLowerCase();
    if (!emailRegex.test(email)) {
      return res.status(400).json({ message: "Invalid email format" });
    }

    if (!passwordRegex.test(password)) {
      return res.status(400).json({
        message:
          "Password must be at least 8 characters long, contain uppercase, lowercase, and a number",
      });
    }

    if (!["admin", "super admin"].includes(roleRaw)) {
      return res.status(400).json({ message: "Invalid admin role" });
    }

    const existingAdmin = await Admin.findOne({ email });
    if (existingAdmin) {
      return res.status(400).json({ message: "Email already registered" });
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    let hasCustomPermissions = false;
    let permissions = [...ADMIN_PERMISSION_KEYS];
    if (roleRaw === "admin" && req.body?.permissions !== undefined) {
      const check = validateAndNormalizePermissions(req.body.permissions);
      if (!check.valid) {
        return res.status(400).json({ message: check.error });
      }
      if (check.permissions.length === 0) {
        return res.status(400).json({
          message: "Select at least one dashboard module permission for this admin",
        });
      }
      hasCustomPermissions = true;
      permissions = check.permissions;
    }

    const newAdmin = await Admin.create({
      name,
      email,
      password: hashedPassword,
      role: roleRaw,
      hasCustomPermissions,
      permissions,
      isActive: true,
    });

    res.status(201).json({
      message: "Admin created successfully",
      admin: {
        id: newAdmin._id,
        name: newAdmin.name,
        email: newAdmin.email,
        role: newAdmin.role,
        hasCustomPermissions: Boolean(newAdmin.hasCustomPermissions),
        permissions: resolveEffectivePermissions(newAdmin),
      },
    });
  } catch (error) {
    return handleControllerError(res, error, "Create Admin Error");
  }
};

// ---------------- Get All Admins (with Pagination + Search, Exclude Super Admin) ----------------
export const getAdmins = async (req, res) => {
  try {
    const { search = "", status } = req.query;

    const query = { role: "admin", isActive: { $ne: false } };
    if (typeof search === "string" && search.trim()) {
      const regex = { $regex: escapeRegex(search.trim()), $options: "i" };
      query.$or = [{ name: regex }, { email: regex }];
    }
    if (typeof status === "string" && ["Active", "Inactive"].includes(status)) {
      query.status = status;
    }

    const { page, limit, skip } = parsePagination(req.query, {
      defaultLimit: 100,
      maxLimit: 500,
    });

    const [admins, total] = await Promise.all([
      Admin.find(query).select("-password").sort({ createdAt: -1 }).skip(skip).limit(limit),
      Admin.countDocuments(query),
    ]);

    const normalizedAdmins = admins.map((doc) => {
      const plain = typeof doc.toObject === "function" ? doc.toObject() : { ...doc };
      return {
        ...plain,
        hasCustomPermissions: Boolean(plain.hasCustomPermissions),
        permissions: resolveEffectivePermissions(plain),
      };
    });

    const totalPages = Math.max(1, Math.ceil(total / limit));

    res.status(200).json({
      page,
      limit,
      total,
      totalPages,
      pagination: { page, limit, total, totalPages },
      admins: normalizedAdmins,
    });
  } catch (error) {
    return handleControllerError(res, error, "Get Admins Error");
  }
};

// ---------------- Get Admin by ID ----------------
export const getAdminById = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: "Invalid admin ID" });
    }

    const callerRole = (req.user.role || "").toLowerCase();
    const callerId = String(req.user._id || req.user.id || "");
    if (callerRole !== "super admin" && callerId !== String(req.params.id)) {
      return res.status(403).json({ message: "Access denied" });
    }

    const admin = await Admin.findOne({ _id: req.params.id, isActive: { $ne: false } }).select("-password");
    if (!admin) return res.status(404).json({ message: "Admin not found" });
    const plain = typeof admin.toObject === "function" ? admin.toObject() : { ...admin };
    res.status(200).json({
      ...plain,
      hasCustomPermissions: Boolean(plain.hasCustomPermissions),
      permissions: resolveEffectivePermissions(plain),
    });
  } catch (error) {
    return handleControllerError(res, error, "Get Admin Error");
  }
};

// ---------------- Update Admin (Super Admin only) ----------------
export const updateAdmin = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: "Invalid admin ID" });
    }

    const admin = await Admin.findOne({ _id: req.params.id, isActive: { $ne: false } });
    if (!admin) return res.status(404).json({ message: "Admin not found" });

    const name = asNonEmptyString(req.body?.name);
    const emailRaw = asNonEmptyString(req.body?.email);
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    const roleRaw = typeof req.body?.role === "string" ? req.body.role.trim().toLowerCase() : null;
    const status = req.body?.status;

    if (name) admin.name = name;

    if (emailRaw) {
      const cleanEmail = emailRaw.toLowerCase();
      if (!emailRegex.test(cleanEmail)) {
        return res.status(400).json({ message: "Invalid email format" });
      }
      const duplicate = await Admin.findOne({ email: cleanEmail, _id: { $ne: admin._id } });
      if (duplicate) {
        return res.status(400).json({ message: "Email already in use" });
      }
      admin.email = cleanEmail;
    }

    if (password) {
      if (!passwordRegex.test(password)) {
        return res.status(400).json({
          message:
            "Password must be at least 8 characters long, contain uppercase, lowercase, and a number",
        });
      }
      admin.password = await bcrypt.hash(password, 10);
      admin.passwordChangedAt = new Date();
    }

    if (roleRaw && ["admin", "super admin"].includes(roleRaw)) {
      if (admin.role === "super admin" && roleRaw !== "super admin") {
        const superAdminCount = await Admin.countDocuments({
          role: "super admin",
          status: "Active",
          isActive: { $ne: false },
        });
        if (superAdminCount <= 1) {
          return res
            .status(400)
            .json({ message: "Cannot demote the last active Super Admin" });
        }
      }
      admin.role = roleRaw;
    }

    if (typeof status === "string" && ["Active", "Inactive"].includes(status)) {
      if (admin.role === "super admin" && status === "Inactive") {
        const activeSuperAdmins = await Admin.countDocuments({
          role: "super admin",
          status: "Active",
          isActive: { $ne: false },
        });
        if (activeSuperAdmins <= 1) {
          return res
            .status(400)
            .json({ message: "Cannot deactivate the last active Super Admin" });
        }
      }
      admin.status = status;
    }

    if (admin.role === "super admin") {
      admin.hasCustomPermissions = false;
      admin.permissions = [...ADMIN_PERMISSION_KEYS];
      if (typeof admin.markModified === "function") admin.markModified("permissions");
    } else if (req.body?.permissions !== undefined) {
      const check = validateAndNormalizePermissions(req.body.permissions);
      if (!check.valid) {
        return res.status(400).json({ message: check.error });
      }
      if (check.permissions.length === 0) {
        return res.status(400).json({
          message: "Select at least one dashboard module permission for this admin",
        });
      }
      admin.hasCustomPermissions = true;
      admin.permissions = check.permissions;
      if (typeof admin.markModified === "function") admin.markModified("permissions");
    }

    await admin.save();
    res.status(200).json({
      message: "Admin updated successfully",
      admin: {
        id: admin._id,
        name: admin.name,
        email: admin.email,
        role: admin.role,
        status: admin.status,
        hasCustomPermissions: Boolean(admin.hasCustomPermissions),
        permissions: resolveEffectivePermissions(admin),
      },
    });
  } catch (error) {
    return handleControllerError(res, error, "Update Admin Error");
  }
};

// ---------------- Soft Delete Admin (Super Admin only) ----------------
export const deleteAdmin = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: "Invalid admin ID" });
    }

    if (String(req.user._id || req.user.id || "") === String(req.params.id)) {
      return res.status(400).json({ message: "You cannot delete yourself" });
    }

    const admin = await Admin.findOne({ _id: req.params.id, isActive: { $ne: false } });
    if (!admin) {
      return res.status(404).json({ message: "Admin not found" });
    }

    if (admin.role === "super admin") {
      return res.status(403).json({ message: "Cannot delete a Super Admin account" });
    }

    admin.isActive = false;
    admin.status = "Inactive";
    admin.deletedAt = new Date();
    admin.deletedBy = req.user.id;
    await admin.save();

    res.status(200).json({ message: "Admin deactivated successfully" });
  } catch (error) {
    return handleControllerError(res, error, "Delete Admin Error");
  }
};
