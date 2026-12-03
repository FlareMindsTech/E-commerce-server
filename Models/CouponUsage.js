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

// Enforces one active/consumed coupon usage per user per coupon at database level
couponUsageSchema.index(
  { couponId: 1, userId: 1 },
  {
    unique: true,
    partialFilterExpression: { status: { $in: ["reserved", "consumed"] } },
  }
);
couponUsageSchema.index({ orderId: 1 });
couponUsageSchema.index({ status: 1, reservedAt: 1 });

export default mongoose.model("CouponUsage", couponUsageSchema);
