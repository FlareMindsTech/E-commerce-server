import mongoose from "mongoose";
import Admin from "../../Models/Admin.js";
import Notification from "../../Models/Notification.js";
import StoreSettings from "../../Models/StoreSettings.js";
import { hasAdminPermission } from "../../Utils/adminPermissions.js";
import { logger } from "../../Utils/logger.js";
import { emitToAdmin } from "../realtime.js";

export const DEFAULT_LOW_STOCK_THRESHOLD = 5;

export const NOTIFICATION_PREFERENCE_KEYS = Object.freeze([
  "newOrders",
  "paymentFailures",
  "refunds",
  "lowStock",
  "outOfStock",
  "shippingErrors",
  "customerRegistration",
  "systemAlerts",
]);

export const DEFAULT_NOTIFICATION_CATEGORIES = Object.freeze({
  newOrders: true,
  paymentFailures: true,
  refunds: true,
  lowStock: true,
  outOfStock: true,
  shippingErrors: true,
  customerRegistration: true,
  systemAlerts: true,
});

// In-memory SSE subscribers keyed by String(recipientId)
const adminStreams = new Map();

export const formatShortOrderCode = (orderId) => {
  const str = String(orderId || "").trim();
  if (!str) return "ORDER";
  return str.length > 8 ? `AAD-${str.slice(-6).toUpperCase()}` : str.toUpperCase();
};

export const formatInr = (amount) => {
  const num = Number(amount);
  if (!Number.isFinite(num)) return "₹0";
  return `₹${num.toLocaleString("en-IN", {
    minimumFractionDigits: Number.isInteger(num) ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
};

const resolveLowStockThreshold = async () => {
  if (mongoose.connection.readyState !== 1) {
    const envVal = Number(process.env.LOW_STOCK_THRESHOLD || DEFAULT_LOW_STOCK_THRESHOLD);
    return Number.isFinite(envVal) && envVal >= 1 ? Math.floor(envVal) : DEFAULT_LOW_STOCK_THRESHOLD;
  }
  try {
    let q = StoreSettings.findOne({ key: "pricing" });
    if (typeof q?.select === "function") q = q.select("lowStockThreshold");
    if (typeof q?.lean === "function") q = q.lean();
    const doc = await q;
    const num = Number(doc?.lowStockThreshold);
    if (Number.isFinite(num) && num >= 1) return Math.floor(num);
  } catch {
    // Fallback to env/default threshold
  }
  const envVal = Number(process.env.LOW_STOCK_THRESHOLD || DEFAULT_LOW_STOCK_THRESHOLD);
  return Number.isFinite(envVal) && envVal >= 1 ? Math.floor(envVal) : DEFAULT_LOW_STOCK_THRESHOLD;
};

export const subscribeAdminStream = (recipientId, organizationId, res) => {
  const key = String(recipientId || "");
  if (!key || !res) return () => {};

  if (!adminStreams.has(key)) {
    adminStreams.set(key, new Set());
  }
  const entry = { res, organizationId: organizationId ?? null };
  adminStreams.get(key).add(entry);

  const heartbeat = setInterval(() => {
    try {
      res.write(": keepalive\n\n");
    } catch {
      // Ignore broken pipe; close handler cleans up
    }
  }, 25000);
  if (typeof heartbeat.unref === "function") heartbeat.unref();

  return () => {
    clearInterval(heartbeat);
    const set = adminStreams.get(key);
    if (set) {
      set.delete(entry);
      if (set.size === 0) adminStreams.delete(key);
    }
  };
};

export const emitToAdminStream = (recipientId, eventName, payload) => {
  const key = String(recipientId || "");
  if (key) emitToAdmin(key, eventName, payload);
  const subscribers = adminStreams.get(key);
  if (!subscribers || subscribers.size === 0) return;

  const serialized = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const sub of subscribers) {
    try {
      sub.res.write(serialized);
    } catch {
      subscribers.delete(sub);
    }
  }
};

const isPreferenceEnabledForAdmin = (admin, preferenceKey, priority, forceCritical) => {
  if (forceCritical || priority === "CRITICAL") {
    return true;
  }
  if (!preferenceKey) return true;
  const prefs = admin?.notificationSettings?.categories;
  if (!prefs || prefs[preferenceKey] === undefined) return true;
  return Boolean(prefs[preferenceKey]);
};

const resolveAdminFilter = (organizationId) => {
  const base = {
    isActive: { $ne: false },
    status: "Active",
  };
  if (organizationId !== undefined && organizationId !== null && String(organizationId).trim() !== "") {
    base.organizationId = String(organizationId).trim();
  } else {
    base.$or = [{ organizationId: null }, { organizationId: { $exists: false } }, { organizationId: "" }];
  }
  return base;
};

/**
 * Core notification dispatcher for admin recipients.
 * Enforces organization isolation, RBAC module permissions, user preferences (except critical alerts),
 * and atomic duplicate prevention via partial unique (recipientId, eventKey) index.
 */
export const notifyAdmins = async ({
  type,
  category = "SYSTEM",
  title,
  message,
  priority = "NORMAL",
  entityType = "SYSTEM",
  entityId = null,
  metadata = {},
  eventKey = null,
  requiredPermission = null,
  superAdminOnly = false,
  organizationId = null,
  preferenceKey = null,
  forceCritical = false,
} = {}) => {
  try {
    if (!type || !title || !message) return [];

    if (mongoose.connection.readyState !== 1) return [];

    const orgScope =
      organizationId !== undefined && organizationId !== null && String(organizationId).trim() !== ""
        ? String(organizationId).trim()
        : null;

    let adminQuery = Admin.find(resolveAdminFilter(orgScope));
    if (typeof adminQuery?.select === "function") {
      adminQuery = adminQuery.select("_id role hasCustomPermissions permissions organizationId notificationSettings");
    }
    if (typeof adminQuery?.lean === "function") {
      adminQuery = adminQuery.lean();
    }
    const admins = await adminQuery;

    if (!Array.isArray(admins) || admins.length === 0) return [];

    const reqPerms = Array.isArray(requiredPermission)
      ? requiredPermission.filter(Boolean)
      : requiredPermission
        ? [requiredPermission]
        : [];

    const eligibleAdmins = admins.filter((admin) => {
      const role = String(admin.role || "").toLowerCase();
      if (superAdminOnly && role !== "super admin") return false;
      if (reqPerms.length > 0 && !hasAdminPermission(admin, ...reqPerms)) return false;
      if (!isPreferenceEnabledForAdmin(admin, preferenceKey, priority, forceCritical)) return false;
      return true;
    });

    if (eligibleAdmins.length === 0) return [];

    const createdDocs = [];
    const cleanEntityId = entityId !== undefined && entityId !== null ? String(entityId) : null;
    const cleanEventKey = eventKey ? String(eventKey).trim() : null;

    for (const admin of eligibleAdmins) {
      try {
        const doc = await Notification.create({
          recipientType: "ADMIN",
          recipientId: admin._id,
          organizationId: admin.organizationId ?? orgScope,
          type,
          category,
          title: String(title).trim().slice(0, 160),
          message: String(message).trim().slice(0, 1000),
          priority,
          entityType,
          entityId: cleanEntityId,
          metadata: metadata && typeof metadata === "object" ? metadata : {},
          eventKey: cleanEventKey,
          isRead: false,
          is_read: false,
          readAt: null,
        });
        createdDocs.push(doc);

        emitToAdminStream(admin._id, "admin:notification", {
          notification: {
            _id: String(doc._id),
            type: doc.type,
            category: doc.category,
            title: doc.title,
            message: doc.message,
            priority: doc.priority,
            entityType: doc.entityType,
            entityId: doc.entityId,
            metadata: doc.metadata,
            isRead: false,
            readAt: null,
            createdAt: doc.createdAt,
          },
        });
      } catch (err) {
        if (err?.code === 11000) {
          // Expected atomic duplicate prevention hit for (recipientId, eventKey)
          continue;
        }
        logger.error("Failed creating admin notification", {
          adminId: String(admin._id),
          type,
          error: err?.message,
        });
      }
    }

    return createdDocs;
  } catch (err) {
    logger.error("notifyAdmins unexpected error", { type, error: err?.message });
    return [];
  }
};

export const notifyOrderEvent = async ({
  action,
  order,
  amount = null,
  customerName = "",
  organizationId = null,
} = {}) => {
  if (!order) return [];
  const orderId = String(order._id || order);
  const shortCode = formatShortOrderCode(orderId);
  const orderTotal = amount ?? order.total_amount;
  const amountText = Number.isFinite(Number(orderTotal)) ? ` (${formatInr(orderTotal)})` : "";
  const whoText = customerName ? ` by ${customerName}` : "";

  const templates = {
    created: {
      type: "ORDER_CREATED",
      title: "New Order",
      message: `Order #${shortCode} has been placed${whoText}${amountText}.`,
      priority: "HIGH",
      preferenceKey: "newOrders",
    },
    confirmed: {
      type: "ORDER_CONFIRMED",
      title: "Order Confirmed",
      message: `Order #${shortCode} confirmed${amountText}.`,
      priority: "NORMAL",
      preferenceKey: "newOrders",
    },
    processing: {
      type: "ORDER_PROCESSING",
      title: "Order Processing",
      message: `Order #${shortCode} is now being packed and processed.`,
      priority: "LOW",
      preferenceKey: "newOrders",
    },
    shipped: {
      type: "ORDER_SHIPPED",
      title: "Order Shipped",
      message: `Order #${shortCode} has been dispatched${order.courierName ? ` via ${order.courierName}` : ""}.`,
      priority: "NORMAL",
      preferenceKey: "newOrders",
    },
    "out-for-delivery": {
      type: "ORDER_OUT_FOR_DELIVERY",
      title: "Out for Delivery",
      message: `Order #${shortCode} is out for delivery.`,
      priority: "NORMAL",
      preferenceKey: "newOrders",
    },
    delivered: {
      type: "ORDER_DELIVERED",
      title: "Order Delivered",
      message: `Order #${shortCode} was delivered to the customer.`,
      priority: "LOW",
      preferenceKey: "newOrders",
    },
    cancelled: {
      type: "ORDER_CANCELLED",
      title: "Order Cancelled",
      message: `Order #${shortCode} has been cancelled${amountText}.`,
      priority: "HIGH",
      preferenceKey: "newOrders",
    },
  };

  const tpl = templates[action];
  if (!tpl) return [];

  return notifyAdmins({
    type: tpl.type,
    category: "ORDERS",
    title: tpl.title,
    message: tpl.message,
    priority: tpl.priority,
    entityType: "ORDER",
    entityId: orderId,
    metadata: {
      orderId,
      shortCode,
      amount: Number.isFinite(Number(orderTotal)) ? Number(orderTotal) : null,
      customerName: customerName || null,
      action,
    },
    eventKey: `order:${tpl.type}:${orderId}`,
    requiredPermission: "billing",
    organizationId,
    preferenceKey: tpl.preferenceKey,
  });
};

export const notifyPaymentEvent = async ({
  action,
  orderId = null,
  paymentId = null,
  amount = null,
  reason = "",
  eventIdSuffix = "",
  organizationId = null,
} = {}) => {
  const cleanOrderId = orderId ? String(orderId) : null;
  const cleanPaymentId = paymentId ? String(paymentId) : null;
  const targetRef = cleanOrderId ? `#${formatShortOrderCode(cleanOrderId)}` : cleanPaymentId ? `Payment ${cleanPaymentId.slice(-6).toUpperCase()}` : "Order";
  const amountText = Number.isFinite(Number(amount)) ? ` (${formatInr(amount)})` : "";
  const reasonText = reason ? ` — ${String(reason).slice(0, 120)}` : "";

  const templates = {
    success: {
      type: "PAYMENT_SUCCESS",
      title: "Payment Successful",
      message: `Payment received for order ${targetRef}${amountText}.`,
      priority: "NORMAL",
      preferenceKey: null,
    },
    failed: {
      type: "PAYMENT_FAILED",
      title: "Payment Failed",
      message: `Payment failed for order ${targetRef}${amountText}${reasonText}.`,
      priority: "HIGH",
      preferenceKey: "paymentFailures",
    },
    pending: {
      type: "PAYMENT_PENDING",
      title: "Payment Pending",
      message: `Payment authorized and awaiting capture for order ${targetRef}${amountText}.`,
      priority: "NORMAL",
      preferenceKey: "paymentFailures",
    },
    refund_initiated: {
      type: "REFUND_INITIATED",
      title: "Refund Initiated",
      message: `Refund for order ${targetRef}${amountText} has been initiated.`,
      priority: "HIGH",
      preferenceKey: "refunds",
    },
    refund_completed: {
      type: "REFUND_COMPLETED",
      title: "Refund Completed",
      message: `Refund completed for order ${targetRef}${amountText}.`,
      priority: "NORMAL",
      preferenceKey: "refunds",
    },
    refund_failed: {
      type: "REFUND_FAILED",
      title: "Refund Failed",
      message: `Refund failed for order ${targetRef}${amountText}${reasonText}.`,
      priority: "CRITICAL",
      preferenceKey: "refunds",
      forceCritical: true,
    },
  };

  const tpl = templates[action];
  if (!tpl) return [];

  const dedupeIdentity = cleanOrderId || cleanPaymentId || "unknown";
  const eventKey = `payment:${tpl.type}:${dedupeIdentity}${eventIdSuffix ? `:${eventIdSuffix}` : ""}`;

  return notifyAdmins({
    type: tpl.type,
    category: "PAYMENTS",
    title: tpl.title,
    message: tpl.message,
    priority: tpl.priority,
    entityType: cleanOrderId ? "ORDER" : "PAYMENT",
    entityId: cleanOrderId || cleanPaymentId,
    metadata: {
      orderId: cleanOrderId,
      paymentId: cleanPaymentId,
      amount: Number.isFinite(Number(amount)) ? Number(amount) : null,
      reason: reason || null,
    },
    eventKey,
    requiredPermission: "billing",
    organizationId,
    preferenceKey: tpl.preferenceKey,
    forceCritical: Boolean(tpl.forceCritical),
  });
};

export const notifyShippingEvent = async ({
  action,
  orderId = null,
  amount = null,
  pincode = "",
  courierName = "",
  reason = "",
  eventIdSuffix = "",
  organizationId = null,
} = {}) => {
  const cleanOrderId = orderId ? String(orderId) : null;
  const targetRef = cleanOrderId ? `order #${formatShortOrderCode(cleanOrderId)}` : pincode ? `pincode ${pincode}` : "checkout";
  const amountText = Number.isFinite(Number(amount)) ? formatInr(amount) : "";
  const reasonText = reason ? ` (${String(reason).slice(0, 120)})` : "";

  const templates = {
    calculated: {
      type: "SHIPPING_CALCULATED",
      title: "Shipping Calculated",
      message: `Shipping calculated for ${targetRef}${courierName ? ` via ${courierName}` : ""}${amountText ? ` (${amountText})` : ""}.`,
      priority: "LOW",
      preferenceKey: null,
    },
    failed: {
      type: "SHIPPING_FAILED",
      title: "Shipping Calculation Failed",
      message: `Shipping could not be calculated for ${targetRef}${reasonText}.`,
      priority: "HIGH",
      preferenceKey: "shippingErrors",
    },
    fallback_used: {
      type: "SHIPPING_FALLBACK_USED",
      title: "Fallback Shipping Used",
      message: `Fallback shipping of ${amountText || "₹0"} was applied to ${targetRef}.`,
      priority: "HIGH",
      preferenceKey: "shippingErrors",
    },
    free_applied: {
      type: "FREE_SHIPPING_APPLIED",
      title: "Free Shipping Applied",
      message: `Free shipping applied to ${targetRef}.`,
      priority: "LOW",
      preferenceKey: null,
    },
  };

  const tpl = templates[action];
  if (!tpl) return [];

  const dedupeIdentity = cleanOrderId || pincode || "checkout";
  const eventKey = `shipping:${tpl.type}:${dedupeIdentity}${eventIdSuffix ? `:${eventIdSuffix}` : ""}`;

  return notifyAdmins({
    type: tpl.type,
    category: "SHIPPING",
    title: tpl.title,
    message: tpl.message,
    priority: tpl.priority,
    entityType: cleanOrderId ? "ORDER" : "SHIPPING",
    entityId: cleanOrderId || pincode || null,
    metadata: {
      orderId: cleanOrderId,
      pincode: pincode || null,
      courierName: courierName || null,
      amount: Number.isFinite(Number(amount)) ? Number(amount) : null,
      reason: reason || null,
    },
    eventKey,
    requiredPermission: "billing",
    organizationId,
    preferenceKey: tpl.preferenceKey,
  });
};

export const checkAndNotifyStockTransition = async ({
  product,
  sku = "",
  beforeStock,
  afterStock,
  threshold = null,
  organizationId = null,
} = {}) => {
  if (!product) return [];
  const productId = String(product._id || product.id || "");
  const productName = product.name || "Product";
  const before = Number(beforeStock);
  const after = Number(afterStock);
  if (!productId || !Number.isFinite(before) || !Number.isFinite(after)) return [];

  // Only fire on downward transitions or newly created stock states
  if (after >= before) return [];

  const effectiveThreshold =
    Number.isFinite(Number(threshold)) && Number(threshold) >= 1
      ? Math.floor(Number(threshold))
      : await resolveLowStockThreshold();

  const skuSuffix = sku ? ` (${sku})` : "";
  const cleanSku = String(sku || "default").toUpperCase();

  if (after === 0 && before > 0) {
    return notifyAdmins({
      type: "OUT_OF_STOCK",
      category: "PRODUCTS",
      title: "Out of Stock",
      message: `${productName}${skuSuffix} is now out of stock.`,
      priority: "HIGH",
      entityType: "PRODUCT",
      entityId: productId,
      metadata: {
        productId,
        productName,
        sku: cleanSku,
        beforeStock: before,
        afterStock: 0,
      },
      eventKey: `stock:OUT_OF_STOCK:${productId}:${cleanSku}:${before}->0`,
      requiredPermission: "products",
      organizationId,
      preferenceKey: "outOfStock",
    });
  }

  if (after > 0 && after <= effectiveThreshold && before > effectiveThreshold) {
    return notifyAdmins({
      type: "LOW_STOCK",
      category: "PRODUCTS",
      title: "Low Stock",
      message: `${productName}${skuSuffix} has only ${after} item${after === 1 ? "" : "s"} remaining.`,
      priority: "HIGH",
      entityType: "PRODUCT",
      entityId: productId,
      metadata: {
        productId,
        productName,
        sku: cleanSku,
        beforeStock: before,
        afterStock: after,
        threshold: effectiveThreshold,
      },
      eventKey: `stock:LOW_STOCK:${productId}:${cleanSku}:${before}->${after}`,
      requiredPermission: "products",
      organizationId,
      preferenceKey: "lowStock",
    });
  }

  return [];
};

export const notifyProductLifecycle = async ({ action, product, organizationId = null } = {}) => {
  if (!product) return [];
  const productId = String(product._id || product.id || "");
  const name = product.name || "Product";
  const isCreate = action === "created";
  const type = isCreate ? "PRODUCT_CREATED" : "PRODUCT_UPDATED";

  return notifyAdmins({
    type,
    category: "PRODUCTS",
    title: isCreate ? "Product Created" : "Product Updated",
    message: isCreate
      ? `New product "${name}" was added to the catalog.`
      : `Product "${name}" details were updated.`,
    priority: "LOW",
    entityType: "PRODUCT",
    entityId: productId || null,
    metadata: { productId, productName: name, action },
    eventKey: isCreate && productId ? `product:created:${productId}` : null,
    requiredPermission: "products",
    organizationId,
  });
};

export const notifyCustomerRegistered = async (user, { organizationId = null } = {}) => {
  if (!user) return [];
  const userId = String(user._id || user.id || "");
  const name =
    `${user.firstName || ""} ${user.lastName || ""}`.trim() || user.email || "New Customer";

  return notifyAdmins({
    type: "CUSTOMER_REGISTERED",
    category: "CUSTOMERS",
    title: "New Customer Registered",
    message: `${name} created a customer account${user.email ? ` (${user.email})` : ""}.`,
    priority: "NORMAL",
    entityType: "USER",
    entityId: userId || null,
    metadata: { userId, customerName: name, email: user.email || null },
    eventKey: userId ? `customer:registered:${userId}` : null,
    requiredPermission: "users",
    organizationId,
    preferenceKey: "customerRegistration",
  });
};

export const notifyCouponEvent = async ({ action, offer, organizationId = null } = {}) => {
  if (!offer) return [];
  const offerId = String(offer._id || "");
  const code = String(offer.couponcode || "COUPON").toUpperCase();

  const map = {
    created: {
      type: "COUPON_CREATED",
      title: "Coupon Created",
      message: `Coupon ${code} (${offer.discount_type === "percent" ? `${offer.discount_value}%` : formatInr(offer.discount_value)}) was created.`,
      priority: "LOW",
      eventKey: offerId ? `coupon:created:${offerId}` : null,
    },
    expired: {
      type: "COUPON_EXPIRED",
      title: "Coupon Expired",
      message: `Coupon ${code} has expired and can no longer be redeemed.`,
      priority: "NORMAL",
      eventKey: offerId ? `coupon:expired:${offerId}:${new Date(offer.expiry_date || Date.now()).toISOString().slice(0, 10)}` : null,
    },
    disabled: {
      type: "COUPON_DISABLED",
      title: "Coupon Disabled",
      message: `Coupon ${code} was disabled.`,
      priority: "NORMAL",
      eventKey: null,
    },
  };

  const tpl = map[action];
  if (!tpl) return [];

  return notifyAdmins({
    type: tpl.type,
    category: "COUPONS",
    title: tpl.title,
    message: tpl.message,
    priority: tpl.priority,
    entityType: "COUPON",
    entityId: offerId || null,
    metadata: { offerId, couponcode: code, action },
    eventKey: tpl.eventKey,
    requiredPermission: "coupons",
    organizationId,
  });
};

export const notifySystemEvent = async ({
  action = "SYSTEM_CONFIG_CHANGED",
  title,
  message,
  priority = "NORMAL",
  entityType = "SYSTEM",
  entityId = null,
  metadata = {},
  requiredPermission = null,
  superAdminOnly = false,
  organizationId = null,
  forceCritical = false,
  eventKey = null,
} = {}) => {
  return notifyAdmins({
    type: action,
    category: "SYSTEM",
    title: title || "System Alert",
    message: message || "Store configuration changed.",
    priority,
    entityType,
    entityId,
    metadata,
    eventKey,
    requiredPermission,
    superAdminOnly,
    organizationId,
    preferenceKey: "systemAlerts",
    forceCritical: forceCritical || priority === "CRITICAL",
  });
};
