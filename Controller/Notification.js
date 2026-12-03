import Notification from "../Models/Notification.js";
import {
  isValidObjectId,
  asNonEmptyString,
  parsePagination,
  handleControllerError,
} from "../Utils/validation.js";

export const createNotification = async (req, res) => {
  try {
    const { user_id, type } = req.body || {};
    const message = asNonEmptyString(req.body?.message);

    if (!isValidObjectId(String(user_id || "")) || !message) {
      return res.status(400).json({ message: "Valid user_id and message are required" });
    }

    const allowedTypes = ["order", "promo", "system", "wishlist"];
    const resolvedType = allowedTypes.includes(type) ? type : "system";

    const notification = await Notification.create({
      user_id,
      message,
      type: resolvedType,
    });

    res.status(201).json({ message: "Notification created", notification });
  } catch (error) {
    return handleControllerError(res, error, "Create Notification Error");
  }
};

export const getUserNotifications = async (req, res) => {
  try {
    const { userId } = req.params;
    if (!isValidObjectId(userId)) {
      return res.status(400).json({ message: "Invalid user ID" });
    }

    const callerRole = (req.user.role || "").toLowerCase();
    const isAdmin = callerRole === "admin" || callerRole === "super admin";
    if (!isAdmin && req.user.id.toString() !== userId) {
      return res.status(403).json({ message: "Access denied" });
    }

    const { limit, skip } = parsePagination(req.query, {
      defaultLimit: 50,
      maxLimit: 200,
    });

    const notifications = await Notification.find({ user_id: userId })
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit);

    res.json(notifications);
  } catch (error) {
    return handleControllerError(res, error, "Get User Notifications Error");
  }
};

export const markAsRead = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: "Invalid notification ID" });
    }

    const existing = await Notification.findById(req.params.id);
    if (!existing) return res.status(404).json({ message: "Notification not found" });

    const callerRole = (req.user.role || "").toLowerCase();
    const isAdmin = callerRole === "admin" || callerRole === "super admin";
    if (!isAdmin && existing.user_id.toString() !== req.user.id.toString()) {
      return res.status(403).json({ message: "Access denied" });
    }

    existing.is_read = true;
    await existing.save();

    res.json({ message: "Notification marked as read", notification: existing });
  } catch (error) {
    return handleControllerError(res, error, "Mark Notification Read Error");
  }
};

export const deleteNotification = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: "Invalid notification ID" });
    }

    const existing = await Notification.findById(req.params.id);
    if (!existing) return res.status(404).json({ message: "Notification not found" });

    const callerRole = (req.user.role || "").toLowerCase();
    const isAdmin = callerRole === "admin" || callerRole === "super admin";
    if (!isAdmin && existing.user_id.toString() !== req.user.id.toString()) {
      return res.status(403).json({ message: "Access denied" });
    }

    await Notification.findByIdAndDelete(req.params.id);
    res.json({ message: "Notification deleted" });
  } catch (error) {
    return handleControllerError(res, error, "Delete Notification Error");
  }
};

// Get all notifications (admin, paginated)
export const getAllNotifications = async (req, res) => {
  try {
    const { page, limit, skip } = parsePagination(req.query, {
      defaultLimit: 20,
      maxLimit: 200,
    });

    const [notifications, total] = await Promise.all([
      Notification.find()
        .populate("user_id", "firstName lastName email")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit),
      Notification.countDocuments(),
    ]);

    res.json({
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
      notifications,
    });
  } catch (error) {
    return handleControllerError(res, error, "Get All Notifications Error");
  }
};
