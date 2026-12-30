import Admin from "../Models/Admin.js";
import Notification, {
  NOTIFICATION_CATEGORIES,
  NOTIFICATION_PRIORITIES,
} from "../Models/Notification.js";
import StoreSettings from "../Models/StoreSettings.js";
import {
  isValidObjectId,
  asNonEmptyString,
  parsePagination,
  handleControllerError,
} from "../Utils/validation.js";
import { hasAdminPermission } from "../Utils/adminPermissions.js";
import {
  DEFAULT_LOW_STOCK_THRESHOLD,
  DEFAULT_NOTIFICATION_CATEGORIES,
  NOTIFICATION_PREFERENCE_KEYS,
  emitToAdminStream,
  subscribeAdminStream,
} from "../Services/notifications/notificationService.js";

const buildAdminNotificationScope = (req) => {
  const adminId = req.user?._id || req.user?.id;
  const orgId =
    req.user?.organizationId !== undefined &&
    req.user?.organizationId !== null &&
    String(req.user.organizationId).trim() !== ""
      ? String(req.user.organizationId).trim()
      : null;

  const query = {
    recipientType: "ADMIN",
    recipientId: adminId,
  };

  if (orgId) {
    query.organizationId = orgId;
  } else {
    query.$or = [
      { organizationId: null },
      { organizationId: { $exists: false } },
      { organizationId: "" },
    ];
  }

  return { adminId, orgId, query };
};

const FILTER_TO_CATEGORY = Object.freeze({
  orders: "ORDERS",
  payments: "PAYMENTS",
  products: "PRODUCTS",
  shipping: "SHIPPING",
  customers: "CUSTOMERS",
  coupons: "COUPONS",
  system: "SYSTEM",
});

/**
 * Admin Notification Center: Paginated feed scoped to authenticated admin + organization
 * GET /api/admin/notifications
 */
export const getAdminNotifications = async (req, res) => {
  try {
    const { query: baseScope } = buildAdminNotificationScope(req);
    const { page, limit, skip } = parsePagination(req.query, {
      defaultLimit: 15,
      maxLimit: 50,
    });

    const filterKey = String(req.query?.filter || req.query?.category || "all")
      .trim()
      .toLowerCase();
    const priorityKey = String(req.query?.priority || "").trim().toUpperCase();

    const query = { ...baseScope };
    if (filterKey === "unread") {
      query.isRead = false;
    } else if (FILTER_TO_CATEGORY[filterKey]) {
      query.category = FILTER_TO_CATEGORY[filterKey];
    } else if (NOTIFICATION_CATEGORIES.includes(filterKey.toUpperCase())) {
      query.category = filterKey.toUpperCase();
    }

    if (priorityKey && NOTIFICATION_PRIORITIES.includes(priorityKey)) {
      query.priority = priorityKey;
    }

    const [notifications, total, unreadCount] = await Promise.all([
      Notification.find(query)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Notification.countDocuments(query),
      Notification.countDocuments({ ...baseScope, isRead: false }),
    ]);

    return res.status(200).json({
      success: true,
      notifications,
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
      hasMore: skip + notifications.length < total,
      unreadCount,
    });
  } catch (error) {
    return handleControllerError(res, error, "Get Admin Notifications Error");
  }
};

/**
 * Admin Notification Center: Lightweight unread count
 * GET /api/admin/notifications/unread-count
 */
export const getAdminUnreadCount = async (req, res) => {
  try {
    const { query: baseScope } = buildAdminNotificationScope(req);
    const unreadCount = await Notification.countDocuments({
      ...baseScope,
      isRead: false,
    });
    return res.status(200).json({
      success: true,
      unreadCount,
    });
  } catch (error) {
    return handleControllerError(res, error, "Get Admin Unread Count Error");
  }
};

/**
 * Admin Notification Center: Mark a single notification as read (scoped to owner + org)
 * PATCH /api/admin/notifications/:id/read
 */
export const markAdminNotificationRead = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid notification ID" });
    }

    const { adminId, query: baseScope } = buildAdminNotificationScope(req);
    const now = new Date();

    const updated = await Notification.findOneAndUpdate(
      { _id: req.params.id, ...baseScope },
      { $set: { isRead: true, is_read: true, readAt: now } },
      { new: true }
    ).lean();

    if (!updated) {
      return res.status(404).json({ success: false, message: "Notification not found" });
    }

    const unreadCount = await Notification.countDocuments({
      ...baseScope,
      isRead: false,
    });

    emitToAdminStream(adminId, "admin:notifications:sync", {
      action: "read",
      notificationId: String(updated._id),
      unreadCount,
    });

    return res.status(200).json({
      success: true,
      notification: updated,
      unreadCount,
    });
  } catch (error) {
    return handleControllerError(res, error, "Mark Admin Notification Read Error");
  }
};

/**
 * Admin Notification Center: Mark all unread notifications for current admin as read
 * PATCH /api/admin/notifications/read-all
 */
export const markAllAdminNotificationsRead = async (req, res) => {
  try {
    const { adminId, query: baseScope } = buildAdminNotificationScope(req);
    const filterKey = String(req.body?.filter || req.body?.category || "all")
      .trim()
      .toLowerCase();

    const updateFilter = { ...baseScope, isRead: { $ne: true } };
    if (FILTER_TO_CATEGORY[filterKey]) {
      updateFilter.category = FILTER_TO_CATEGORY[filterKey];
    }

    const now = new Date();
    const result = await Notification.updateMany(updateFilter, {
      $set: { isRead: true, is_read: true, readAt: now },
    });

    const unreadCount = await Notification.countDocuments({
      ...baseScope,
      isRead: false,
    });

    emitToAdminStream(adminId, "admin:notifications:sync", {
      action: "read-all",
      unreadCount,
    });

    return res.status(200).json({
      success: true,
      modifiedCount: Number(result?.modifiedCount || 0),
      unreadCount,
    });
  } catch (error) {
    return handleControllerError(res, error, "Mark All Admin Notifications Read Error");
  }
};

/**
 * Admin Notification Center: Delete a single notification (scoped to owner + org)
 * DELETE /api/admin/notifications/:id
 */
export const deleteAdminNotification = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid notification ID" });
    }

    const { adminId, query: baseScope } = buildAdminNotificationScope(req);
    const deleted = await Notification.findOneAndDelete({
      _id: req.params.id,
      ...baseScope,
    }).lean();

    if (!deleted) {
      return res.status(404).json({ success: false, message: "Notification not found" });
    }

    const unreadCount = await Notification.countDocuments({
      ...baseScope,
      isRead: false,
    });

    emitToAdminStream(adminId, "admin:notifications:sync", {
      action: "delete",
      notificationId: String(deleted._id),
      unreadCount,
    });

    return res.status(200).json({
      success: true,
      message: "Notification deleted",
      unreadCount,
    });
  } catch (error) {
    return handleControllerError(res, error, "Delete Admin Notification Error");
  }
};

/**
 * Admin Notification Settings: Read current admin preferences & store lowStockThreshold
 * GET /api/admin/notifications/preferences
 */
export const getAdminNotificationPreferences = async (req, res) => {
  try {
    const admin = await Admin.findById(req.user._id || req.user.id)
      .select("notificationSettings")
      .lean();
    const settings = await StoreSettings.findOne({ key: "pricing" })
      .select("lowStockThreshold")
      .lean();

    const storedCats = admin?.notificationSettings?.categories || {};
    const categories = {};
    for (const key of NOTIFICATION_PREFERENCE_KEYS) {
      categories[key] = key === "systemAlerts" ? true : storedCats[key] !== false;
    }

    return res.status(200).json({
      success: true,
      data: {
        soundEnabled: Boolean(admin?.notificationSettings?.soundEnabled),
        categories,
        lockedCategories: ["systemAlerts"],
        lowStockThreshold: Number(settings?.lowStockThreshold || DEFAULT_LOW_STOCK_THRESHOLD),
        canEditThreshold: hasAdminPermission(req.user, "products", "pricing"),
      },
    });
  } catch (error) {
    return handleControllerError(res, error, "Get Notification Preferences Error");
  }
};

/**
 * Admin Notification Settings: Update preferences (never allows disabling critical systemAlerts)
 * PUT /api/admin/notifications/preferences
 */
export const updateAdminNotificationPreferences = async (req, res) => {
  try {
    const body = req.body || {};
    const adminId = req.user._id || req.user.id;

    const currentAdmin = await Admin.findById(adminId).select("notificationSettings").lean();
    const prevCats = currentAdmin?.notificationSettings?.categories || DEFAULT_NOTIFICATION_CATEGORIES;

    const nextSound =
      typeof body.soundEnabled === "boolean"
        ? body.soundEnabled
        : Boolean(currentAdmin?.notificationSettings?.soundEnabled);

    const nextCats = {};
    for (const key of NOTIFICATION_PREFERENCE_KEYS) {
      if (key === "systemAlerts") {
        // Critical system/security alerts cannot be disabled
        nextCats[key] = true;
      } else if (body.categories && typeof body.categories[key] === "boolean") {
        nextCats[key] = body.categories[key];
      } else {
        nextCats[key] = prevCats[key] !== false;
      }
    }

    const updatedAdmin = await Admin.findByIdAndUpdate(
      adminId,
      {
        $set: {
          notificationSettings: {
            soundEnabled: nextSound,
            categories: nextCats,
          },
        },
      },
      { new: true, runValidators: true }
    )
      .select("notificationSettings")
      .lean();

    let resolvedThreshold = DEFAULT_LOW_STOCK_THRESHOLD;
    if (body.lowStockThreshold !== undefined) {
      if (!hasAdminPermission(req.user, "products", "pricing")) {
        return res.status(403).json({
          success: false,
          message: "Missing permission to update store low-stock threshold",
        });
      }
      const num = Number(body.lowStockThreshold);
      if (!Number.isInteger(num) || num < 1 || num > 100) {
        return res.status(400).json({
          success: false,
          message: "lowStockThreshold must be an integer between 1 and 100",
        });
      }
      const updatedSettings = await StoreSettings.findOneAndUpdate(
        { key: "pricing" },
        { $set: { key: "pricing", lowStockThreshold: num, updatedBy: adminId } },
        { upsert: true, new: true }
      ).lean();
      resolvedThreshold = Number(updatedSettings?.lowStockThreshold || num);
    } else {
      const existingSettings = await StoreSettings.findOne({ key: "pricing" })
        .select("lowStockThreshold")
        .lean();
      resolvedThreshold = Number(existingSettings?.lowStockThreshold || DEFAULT_LOW_STOCK_THRESHOLD);
    }

    return res.status(200).json({
      success: true,
      message: "Notification preferences saved",
      data: {
        soundEnabled: Boolean(updatedAdmin?.notificationSettings?.soundEnabled),
        categories: updatedAdmin?.notificationSettings?.categories || nextCats,
        lockedCategories: ["systemAlerts"],
        lowStockThreshold: resolvedThreshold,
        canEditThreshold: hasAdminPermission(req.user, "products", "pricing"),
      },
    });
  } catch (error) {
    return handleControllerError(res, error, "Update Notification Preferences Error");
  }
};

/**
 * Admin Notification Center: Real-time SSE stream (`admin:notification`)
 * GET /api/admin/notifications/stream
 */
export const streamAdminNotifications = async (req, res) => {
  try {
    const { adminId, orgId, query: baseScope } = buildAdminNotificationScope(req);
    const unreadCount = await Notification.countDocuments({
      ...baseScope,
      isRead: false,
    });

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    if (typeof res.flushHeaders === "function") res.flushHeaders();

    res.write(
      `event: connected\ndata: ${JSON.stringify({ unreadCount, recipientId: String(adminId) })}\n\n`
    );

    const unsubscribe = subscribeAdminStream(adminId, orgId, res);
    req.on("close", () => {
      unsubscribe();
    });
  } catch (error) {
    return handleControllerError(res, error, "Notification Stream Error");
  }
};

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

    const isAdmin = hasAdminPermission(req.user, "billing", "dashboard");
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

    const isAdmin = hasAdminPermission(req.user, "billing", "dashboard");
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

    const isAdmin = hasAdminPermission(req.user, "billing", "dashboard");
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
