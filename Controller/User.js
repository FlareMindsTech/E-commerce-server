import jwt from "jsonwebtoken";
import crypto from "crypto";
import User from "../Models/User.js";
import Order from "../Models/Order.js";
import { sendEmail, isEmailConfigured } from "../Utils/sendEmail.js";
import { deleteFromBunny } from "../Utils/bunny.js";
import { logger } from "../Utils/logger.js";
import { hasAdminPermission } from "../Utils/adminPermissions.js";
import { notifyCustomerRegistered } from "../Services/notifications/notificationService.js";
import {
  isValidObjectId,
  asNonEmptyString,
  escapeRegex,
  parsePagination,
  extractUploadedFiles,
  handleControllerError,
} from "../Utils/validation.js";

// JWT Token
const generateToken = (id, role) => {
  return jwt.sign({ id, role }, process.env.JWT_SECRET, { expiresIn: "1d" });
};

// ---------------- Register ----------------
export const registerUser = async (req, res) => {
  try {
    const firstName = asNonEmptyString(req.body?.firstName);
    const lastName = asNonEmptyString(req.body?.lastName);
    const phone = asNonEmptyString(req.body?.phone);
    const emailRaw = asNonEmptyString(req.body?.email);
    const password = typeof req.body?.password === "string" ? req.body.password : null;
    const confirmPassword =
      typeof req.body?.confirmPassword === "string" ? req.body.confirmPassword : null;
    const profileImage =
      typeof req.body?.profileImage === "string" ? req.body.profileImage.trim() : "";

    if (!firstName || !lastName || !phone || !emailRaw || !password) {
      return res.status(400).json({ message: "All required fields must be provided" });
    }

    const email = emailRaw.toLowerCase();

    if (password !== confirmPassword) {
      return res.status(400).json({ message: "Passwords do not match" });
    }

    const emailRegex = /^\S+@\S+\.\S+$/;
    if (!emailRegex.test(email)) {
      return res.status(400).json({ message: "Invalid email format" });
    }

    const phoneRegex = /^[0-9]{10}$/;
    if (!phoneRegex.test(phone)) {
      return res.status(400).json({ message: "Phone number must be 10 digits" });
    }

    const passwordRegex = /^(?=.*[A-Za-z])(?=.*\d).{6,}$/;
    if (!passwordRegex.test(password)) {
      return res
        .status(400)
        .json({ message: "Password must contain at least one letter and one number" });
    }

    let user = await User.findOne({ email });
    if (user) return res.status(400).json({ message: "Email already registered" });

    user = await User.findOne({ phone });
    if (user) return res.status(400).json({ message: "Phone number already registered" });

    const newUser = await User.create({ firstName, lastName, phone, email, password, profileImage, isActive: true });

    await notifyCustomerRegistered(newUser);

    res.status(201).json({ message: "Registered successfully. You can login now." });
  } catch (err) {
    return handleControllerError(res, err, "Register User Error");
  }
};

// ---------------- Login ----------------
export const loginUser = async (req, res) => {
  try {
    const emailRaw = asNonEmptyString(req.body?.email);
    const password = typeof req.body?.password === "string" ? req.body.password : "";

    const emailRegex = /^\S+@\S+\.\S+$/;
    if (!emailRaw || !emailRegex.test(emailRaw)) {
      return res.status(400).json({ message: "Invalid email format" });
    }
    const email = emailRaw.toLowerCase();

    if (!password || password.length < 6) {
      return res
        .status(400)
        .json({ message: "Password must be at least 6 characters long" });
    }
    const passwordRegex = /^(?=.*[A-Za-z])(?=.*\d).{6,}$/;
    if (!passwordRegex.test(password)) {
      return res
        .status(400)
        .json({ message: "Password must contain at least one letter and one number" });
    }

    const user = await User.findOne({ email, isActive: { $ne: false } }).select("+password");
    if (!user) return res.status(400).json({ message: "Invalid email or password" });

    if (user.status === "Inactive" || user.isActive === false) {
      return res.status(403).json({ message: "Account is inactive. Please contact support." });
    }

    const isMatch = await user.comparePassword(password);
    if (!isMatch) return res.status(400).json({ message: "Invalid email or password" });

    const token = generateToken(user._id, user.role);
    res.json({
      token,
      id: user._id,
      role: user.role,
      name: `${user.firstName} ${user.lastName}`,
      firstName: user.firstName,
      lastName: user.lastName,
      phone: user.phone,
      profileImage: user.profileImage,
    });
  } catch (err) {
    return handleControllerError(res, err, "Login User Error");
  }
};

export const resolveFrontendResetBaseUrl = () => {
  const candidates = [process.env.FRONTEND_URL, process.env.CLIENT_URL];
  const isProd = process.env.NODE_ENV === "production";

  for (const rawCandidate of candidates) {
    if (typeof rawCandidate !== "string") continue;
    const first = rawCandidate.split(",")[0].trim().replace(/\/+$/, "");
    if (!first) continue;

    try {
      const parsed = new URL(first);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
      if (isProd && (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")) {
        continue;
      }
      return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
    } catch {
      continue;
    }
  }
  return null;
};

// ---------------- Forgot Password (Non-Enumerating) ----------------
export const forgotPassword = async (req, res) => {
  try {
    const emailRaw = asNonEmptyString(req.body?.email);
    if (!emailRaw || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(emailRaw)) {
      return res.status(400).json({ message: "Valid email is required" });
    }
    const email = emailRaw.toLowerCase();

    const baseUrl = resolveFrontendResetBaseUrl();
    if (!baseUrl) {
      logger.error("Forgot password unavailable: missing or invalid FRONTEND_URL/CLIENT_URL");
      return res.status(503).json({
        success: false,
        message: "Password reset service is temporarily unavailable. Please try again later.",
      });
    }

    if (!isEmailConfigured()) {
      logger.error("Forgot password unavailable: SMTP configuration is missing");
      return res.status(503).json({
        success: false,
        message: "Password reset service is temporarily unavailable. Please try again later.",
      });
    }

    const genericMessage =
      "If an account exists for that email, a password reset link has been sent.";

    const user = await User.findOne({ email, isActive: { $ne: false } });
    if (!user || user.status === "Inactive") {
      return res.status(200).json({ success: true, message: genericMessage });
    }

    const resetToken = crypto.randomBytes(32).toString("hex");
    user.resetPasswordToken = crypto.createHash("sha256").update(resetToken).digest("hex");
    user.resetPasswordExpire = Date.now() + 15 * 60 * 1000;
    await user.save();

    const resetUrl = `${baseUrl}/#/reset-password/${resetToken}`;
    const message = `You requested a password reset. Click here to reset your password (valid for 15 minutes): ${resetUrl}`;

    const htmlMessage = `
      <h2>Password Reset Request</h2>
      <p>You requested a password reset. Click the link below to reset your password:</p>
      <p><a href="${resetUrl}" target="_blank" rel="noopener noreferrer">Reset Password</a></p>
      <p>This link will expire in 15 minutes. If you did not request this, please ignore this email.</p>
    `;

    try {
      await sendEmail(user.email, "Password Reset", message, htmlMessage);
    } catch (emailErr) {
      logger.error("Forgot password email send failed", {
        userId: String(user._id),
        error: emailErr?.message,
      });
      user.resetPasswordToken = undefined;
      user.resetPasswordExpire = undefined;
      await user.save().catch(() => {});
      return res.status(503).json({
        success: false,
        message: "Unable to send password reset email right now. Please try again later.",
      });
    }

    return res.status(200).json({ success: true, message: genericMessage });
  } catch (err) {
    return handleControllerError(res, err, "Forgot Password Error");
  }
};

// ---------------- Reset Password ----------------
export const resetPassword = async (req, res) => {
  try {
    const rawToken = asNonEmptyString(req.params?.token);
    if (!rawToken || !/^[a-f0-9]{32,128}$/i.test(rawToken)) {
      return res.status(400).json({ message: "Invalid or expired token" });
    }

    const resetPasswordToken = crypto
      .createHash("sha256")
      .update(rawToken)
      .digest("hex");

    const user = await User.findOne({
      resetPasswordToken,
      resetPasswordExpire: { $gt: Date.now() },
      isActive: { $ne: false },
      status: { $ne: "Inactive" },
    }).select("+password");

    if (!user) {
      return res.status(400).json({ message: "Invalid or expired token" });
    }

    const password = typeof req.body?.password === "string" ? req.body.password : "";
    const confirmPassword =
      typeof req.body?.confirmPassword === "string" ? req.body.confirmPassword : "";

    if (!password || !confirmPassword) {
      return res.status(400).json({ message: "Password and confirm password are required" });
    }

    if (password !== confirmPassword) {
      return res.status(400).json({ message: "Passwords do not match" });
    }

    const passwordRegex = /^(?=.*[A-Za-z])(?=.*\d).{6,}$/;
    if (!passwordRegex.test(password)) {
      return res.status(400).json({
        message:
          "Password must be at least 6 characters and contain at least one letter and one number",
      });
    }

    const isSamePassword = await user.comparePassword(password);
    if (isSamePassword) {
      return res
        .status(400)
        .json({ message: "New password cannot be the same as the old password" });
    }

    user.password = password;
    user.passwordChangedAt = new Date();
    user.resetPasswordToken = undefined;
    user.resetPasswordExpire = undefined;
    await user.save();

    return res.json({ success: true, message: "Password reset successful" });
  } catch (err) {
    return handleControllerError(res, err, "Reset Password Error");
  }
};

// ---------------- Get User By ID ----------------
export const getUserById = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
      return res.status(400).json({ message: "Invalid user ID" });
    }

    const user = await User.findOne({ _id: id, isActive: { $ne: false } }).select("-password");
    if (!user) return res.status(404).json({ message: "User not found" });

    res.json({ success: true, data: user });
  } catch (err) {
    return handleControllerError(res, err, "Get User Error");
  }
};

// ---------------- Get All Users with Pagination, Search & Optional Order Stats ----------------
export const getAllUsers = async (req, res) => {
  try {
    const { search, role, status, includeStats } = req.query;
    const query = { isActive: { $ne: false } };

    if (typeof status === "string" && ["Active", "Inactive"].includes(status)) {
      query.status = status;
    }

    if (typeof role === "string" && ["user", "admin", "super admin"].includes(role.toLowerCase())) {
      query.role = role.toLowerCase();
    }

    if (typeof search === "string" && search.trim()) {
      const regex = { $regex: escapeRegex(search.trim()), $options: "i" };
      query.$or = [
        { firstName: regex },
        { lastName: regex },
        { email: regex },
        { phone: regex },
      ];
    }

    const { page, limit, skip } = parsePagination(req.query, {
      defaultLimit: 100,
      maxLimit: 500,
    });

    const [users, total] = await Promise.all([
      User.find(query).select("-password -resetPasswordToken -resetPasswordExpire").sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      User.countDocuments(query),
    ]);

    let enrichedUsers = users;
    if (String(includeStats).toLowerCase() === "true" && users.length > 0) {
      const userIds = users.map((u) => u._id);
      const statsRows = await Order.aggregate([
        {
          $match: {
            user: { $in: userIds },
            status: {
              $nin: ["pending_payment", "pending", "cancelled", "expired", "refunded"],
            },
          },
        },
        {
          $group: {
            _id: "$user",
            totalOrders: { $sum: 1 },
            totalSpent: {
              $sum: {
                $subtract: [
                  { $ifNull: ["$total_amount", 0] },
                  { $ifNull: ["$refundedAmount", 0] },
                ],
              },
            },
          },
        },
      ]);
      const statsMap = new Map(
        statsRows.map((row) => [
          String(row._id),
          {
            totalOrders: row.totalOrders || 0,
            totalSpent: row.totalSpent || 0,
          },
        ])
      );
      enrichedUsers = users.map((u) => {
        const stats = statsMap.get(String(u._id)) || { totalOrders: 0, totalSpent: 0 };
        return { ...u, ...stats };
      });
    }

    const totalPages = Math.max(1, Math.ceil(total / limit));

    res.json({
      success: true,
      page,
      limit,
      totalUsers: total,
      totalPages,
      pagination: { page, limit, total, totalPages },
      users: enrichedUsers,
    });
  } catch (err) {
    return handleControllerError(res, err, "Get All Users Error");
  }
};

// Get own profile
export const getUserProfile = async (req, res) => {
  try {
    const user = await User.findOne({ _id: req.user.id, isActive: { $ne: false } }).select("-password");
    if (!user) return res.status(404).json({ message: "User not found" });
    res.json({ success: true, data: user });
  } catch (err) {
    return handleControllerError(res, err, "Get Profile Error");
  }
};

// Update user by id (self or admin/super admin)
export const updateUserProfile = async (req, res) => {
  try {
    const userId = req.params.id;
    if (!isValidObjectId(userId)) {
      return res.status(400).json({ message: "Invalid user ID" });
    }

    const callerRole = (req.user.role || "").toLowerCase();
    const isAdmin = hasAdminPermission(req.user, "users");

    if (!isAdmin && req.user.id !== userId) {
      return res.status(403).json({ message: "You are not allowed to update this user" });
    }

    const user = await User.findOne({ _id: userId, isActive: { $ne: false } });
    if (!user) return res.status(404).json({ message: "User not found" });

    // Prevent regular admin from modifying privileged User records if any exist
    if (callerRole === "admin" && user.role !== "user" && req.user.id !== userId) {
      return res.status(403).json({ message: "Insufficient privileges to update this user" });
    }

    const firstName = asNonEmptyString(req.body?.firstName);
    const lastName = asNonEmptyString(req.body?.lastName);
    const phone = asNonEmptyString(req.body?.phone);
    const emailRaw = asNonEmptyString(req.body?.email);
    const profileImage =
      typeof req.body?.profileImage === "string" ? req.body.profileImage.trim() : undefined;

    if (emailRaw) {
      const email = emailRaw.toLowerCase();
      if (!/^\S+@\S+\.\S+$/.test(email)) {
        return res.status(400).json({ message: "Invalid email format" });
      }
      const existingEmail = await User.findOne({ email, _id: { $ne: userId } });
      if (existingEmail) return res.status(400).json({ message: "Email already in use" });
      user.email = email;
    }

    if (phone) {
      if (!/^[0-9]{10}$/.test(phone)) {
        return res.status(400).json({ message: "Phone number must be 10 digits" });
      }
      const existingPhone = await User.findOne({ phone, _id: { $ne: userId } });
      if (existingPhone) return res.status(400).json({ message: "Phone already in use" });
      user.phone = phone;
    }

    if (firstName) user.firstName = firstName;
    if (lastName) user.lastName = lastName;
    if (profileImage !== undefined && profileImage !== "") user.profileImage = profileImage;

    // Only admins/super admins can toggle status
    if (isAdmin && ["Active", "Inactive"].includes(req.body?.status)) {
      user.status = req.body.status;
    }

    await user.save();
    const safeUser = user.toObject();
    delete safeUser.password;
    delete safeUser.resetPasswordToken;
    delete safeUser.resetPasswordExpire;

    res.json({ message: "User updated successfully", user: safeUser });
  } catch (err) {
    return handleControllerError(res, err, "Update User Error");
  }
};

// ---------------- Soft Delete User (Only Super Admin or Same User) ----------------
export const deleteUserProfile = async (req, res) => {
  try {
    const userIdToDelete = req.params.id;
    if (!isValidObjectId(userIdToDelete)) {
      return res.status(400).json({ message: "Invalid user ID" });
    }

    const loggedInUserId = req.user.id;
    const loggedInUserRole = (req.user.role || "").toLowerCase();

    if (loggedInUserRole !== "super admin" && loggedInUserId !== userIdToDelete) {
      return res.status(403).json({
        message: "Access denied: Only Super Admin or the same user can delete this account",
      });
    }

    const user = await User.findOne({ _id: userIdToDelete, isActive: { $ne: false } });
    if (!user) return res.status(404).json({ message: "User not found" });

    const previousStatus = user.status || "Active";

    user.isActive = false;
    user.status = "Inactive";
    user.deletedAt = new Date();
    user.deletedBy = loggedInUserId;
    await user.save();

    res.json({
      success: true,
      message: "User account deactivated",
      deletedUserStatus: previousStatus,
    });
  } catch (err) {
    return handleControllerError(res, err, "Delete User Error");
  }
};

// ---------------- Upload Profile Image ----------------
export const uploadProfileImage = async (req, res) => {
  try {
    const files = extractUploadedFiles(req);
    const file = files[0];
    if (!file) return res.status(400).json({ message: "No file uploaded" });

    const user = await User.findOne({ _id: req.user.id, isActive: { $ne: false } });
    if (!user) return res.status(404).json({ message: "User not found" });

    if (user.profileImagePublicId) {
      await deleteFromBunny(user.profileImagePublicId);
    } else if (user.profileImage) {
      await deleteFromBunny(user.profileImage);
    }

    user.profileImage = file.path;
    user.profileImagePublicId = file.filename;
    await user.save();

    res.json({ message: "Profile image uploaded successfully", profileImage: user.profileImage });
  } catch (err) {
    return handleControllerError(res, err, "Upload Profile Image Error");
  }
};

export const getProfileImage = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: "Invalid user ID" });
    }
    if (!hasAdminPermission(req.user, "users") && req.user.id !== req.params.id) {
      return res.status(403).json({ message: "Access denied" });
    }

    const user = await User.findOne({ _id: req.params.id, isActive: { $ne: false } }).select("profileImage");
    if (!user || !user.profileImage) {
      return res.status(404).json({ message: "Profile image not found" });
    }

    res.json({ profileImage: user.profileImage });
  } catch (err) {
    return handleControllerError(res, err, "Get Profile Image Error");
  }
};

export const deleteProfileImage = async (req, res) => {
  try {
    const user = await User.findOne({ _id: req.user.id, isActive: { $ne: false } });
    if (!user) return res.status(404).json({ message: "User not found" });

    if (!user.profileImagePublicId && !user.profileImage) {
      return res.status(400).json({ message: "No profile image to delete" });
    }

    if (user.profileImagePublicId) {
      await deleteFromBunny(user.profileImagePublicId);
    } else if (user.profileImage) {
      await deleteFromBunny(user.profileImage);
    }

    user.profileImage = "";
    user.profileImagePublicId = "";
    await user.save();

    res.json({ message: "Profile image deleted successfully" });
  } catch (err) {
    return handleControllerError(res, err, "Delete Profile Image Error");
  }
};
