import mongoose from "mongoose";

export const NOTIFICATION_TYPES = Object.freeze([
  // Orders
  "ORDER_CREATED",
  "ORDER_CONFIRMED",
  "ORDER_PROCESSING",
  "ORDER_SHIPPED",
  "ORDER_OUT_FOR_DELIVERY",
  "ORDER_DELIVERED",
  "ORDER_CANCELLED",
  // Payments
  "PAYMENT_SUCCESS",
  "PAYMENT_FAILED",
  "PAYMENT_PENDING",
  "REFUND_INITIATED",
  "REFUND_COMPLETED",
  "REFUND_FAILED",
  // Products
  "LOW_STOCK",
  "OUT_OF_STOCK",
  "PRODUCT_CREATED",
  "PRODUCT_UPDATED",
  // Customers
  "CUSTOMER_REGISTERED",
  // Coupons
  "COUPON_CREATED",
  "COUPON_EXPIRED",
  "COUPON_DISABLED",
  // Shipping
  "SHIPPING_CALCULATED",
  "SHIPPING_FAILED",
  "SHIPPING_FALLBACK_USED",
  "FREE_SHIPPING_APPLIED",
  // System
  "SYSTEM_CONFIG_CHANGED",
  "SHIPPING_SETTINGS_UPDATED",
  "PAYMENT_SETTINGS_UPDATED",
  "SYSTEM_CRITICAL_ERROR",
  // Legacy customer notification types
  "order",
  "promo",
  "system",
  "wishlist",
]);

export const NOTIFICATION_CATEGORIES = Object.freeze([
  "ORDERS",
  "PAYMENTS",
  "PRODUCTS",
  "SHIPPING",
  "CUSTOMERS",
  "COUPONS",
  "SYSTEM",
]);

export const NOTIFICATION_PRIORITIES = Object.freeze([
  "LOW",
  "NORMAL",
  "HIGH",
  "CRITICAL",
]);

export const NOTIFICATION_ENTITY_TYPES = Object.freeze([
  "ORDER",
  "PRODUCT",
  "USER",
  "PAYMENT",
  "SHIPPING",
  "COUPON",
  "SYSTEM",
]);

const notificationSchema = new mongoose.Schema(
  {
    // Legacy customer recipient reference (optional for admin notifications)
    user_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    recipientType: {
      type: String,
      enum: ["ADMIN", "USER"],
      default: function () {
        return this.recipientId ? "ADMIN" : "USER";
      },
    },
    recipientId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
    },
    organizationId: {
      type: String,
      default: null,
    },
    type: {
      type: String,
      enum: NOTIFICATION_TYPES,
      default: "system",
    },
    category: {
      type: String,
      enum: NOTIFICATION_CATEGORIES,
      default: "SYSTEM",
    },
    title: {
      type: String,
      trim: true,
      default: "Notification",
      maxlength: 160,
    },
    message: {
      type: String,
      required: true,
      trim: true,
      maxlength: 1000,
    },
    priority: {
      type: String,
      enum: NOTIFICATION_PRIORITIES,
      default: "NORMAL",
    },
    entityType: {
      type: String,
      enum: NOTIFICATION_ENTITY_TYPES,
      default: "SYSTEM",
    },
    entityId: {
      type: String,
      trim: true,
      default: null,
    },
    metadata: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
    eventKey: {
      type: String,
      trim: true,
      default: null,
    },
    isRead: {
      type: Boolean,
      default: false,
    },
    readAt: {
      type: Date,
      default: null,
    },
    // Legacy customer read flag kept in sync
    is_read: {
      type: Boolean,
      default: false,
    },
    created_at: {
      type: Date,
      default: Date.now,
    },
  },
  { timestamps: true }
);

notificationSchema.pre("save", function (next) {
  if (this.isModified("isRead") && !this.isModified("is_read")) {
    this.is_read = this.isRead;
  } else if (this.isModified("is_read") && !this.isModified("isRead")) {
    this.isRead = this.is_read;
  }
  if (this.isRead && !this.readAt) {
    this.readAt = new Date();
  }
  if (!this.recipientId && this.user_id && !this.recipientType) {
    this.recipientType = "USER";
  }
  next();
});

notificationSchema.index({ user_id: 1, createdAt: -1 });
notificationSchema.index({
  recipientType: 1,
  recipientId: 1,
  organizationId: 1,
  isRead: 1,
  createdAt: -1,
});
notificationSchema.index({
  recipientType: 1,
  recipientId: 1,
  organizationId: 1,
  category: 1,
  createdAt: -1,
});
notificationSchema.index(
  { recipientId: 1, eventKey: 1 },
  {
    unique: true,
    partialFilterExpression: {
      recipientId: { $type: "objectId" },
      eventKey: { $type: "string" },
    },
  }
);

export default mongoose.model("Notification", notificationSchema);