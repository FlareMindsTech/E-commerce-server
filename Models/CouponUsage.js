import mongoose from "mongoose";

const couponUsageSchema = new mongoose.Schema(
  {
    couponId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Offer",
      required: true,
    },
    couponCode: {
      type: String,
      trim: true,
      uppercase: true,
    },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    orderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Order",
      required: true,
    },
    status: {
      type: String,
      enum: ["reserved", "consumed", "released", "expired"],
      default: "reserved",
    },
    reason: {
      type: String,
      trim: true,
    },
    reservedAt: {
      type: Date,
      default: Date.now,
    },
    usedAt: {
      type: Date,
      default: null,
    },
    releasedAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true }
);

// Non-unique lookup index supports per_user_limit >= 1 cleanly without blocking multi-use coupons
couponUsageSchema.index({ couponId: 1, userId: 1, status: 1 });
// Enforces at most one concurrent active ("reserved") checkout reservation per user per coupon
// while allowing multiple sequential historical "consumed" records when per_user_limit > 1
couponUsageSchema.index(
  { couponId: 1, userId: 1 },
  {
    name: "uniq_active_coupon_user_reservation",
    unique: true,
    partialFilterExpression: { status: "reserved" },
  }
);
couponUsageSchema.index({ orderId: 1 });
couponUsageSchema.index({ status: 1, reservedAt: 1 });

export default mongoose.model("CouponUsage", couponUsageSchema);
