import mongoose from "mongoose";
import crypto from "crypto";

const refundRecordSchema = new mongoose.Schema(
  {
    refundId: { type: String, trim: true },
    amount: { type: Number, required: true, min: 0 },
    reason: { type: String, trim: true },
    createdBy: { type: mongoose.Schema.Types.ObjectId },
    createdAt: { type: Date, default: Date.now },
    // Set when Razorpay reports that this refund did not go through
    failedAt: { type: Date, default: null },
  },
  { _id: false }
);

const paymentSchema = new mongoose.Schema(
  {
    order: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Order",
      required: true,
    },
    amount: {
      type: Number,
      required: true,
      min: 0, // stored in rupees (INR)
    },
    currency: {
      type: String,
      default: "INR",
      uppercase: true,
    },
    method: {
      type: String,
      enum: ["UPI", "Card", "Wallet", "NetBanking", "Cash"],
      default: "UPI",
    },
    status: {
      type: String,
      enum: [
        "created",
        "authorized",
        "paid",
        "failed",
        "partially_refunded",
        "refunded",
        "cancelled",
      ],
      default: "created",
    },
    razorpayOrderId: String,
    razorpayPaymentId: String,
    razorpaySignature: String,
    capturedAt: { type: Date, default: null },
    refundedAmount: {
      type: Number,
      default: 0,
      min: 0,
    },
    refundId: String,
    // Last time Razorpay was asked about this payment by the recheck worker
    gatewayCheckedAt: { type: Date, default: null },
    // Set while a refund is running so two refunds can never overlap
    refundLockedAt: { type: Date, default: null },
    refunds: {
      type: [refundRecordSchema],
      default: [],
    },
    processedWebhookEvents: {
      type: [String],
      default: [],
    },
    notes: mongoose.Schema.Types.Mixed,
  },
  { timestamps: true, versionKey: false }
);

paymentSchema.methods.verifyRazorpaySignature = function (
  razorpayOrderId,
  razorpayPaymentId,
  razorpaySignature,
  keySecret
) {
  if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature || !keySecret) {
    return false;
  }
  const hmac = crypto.createHmac("sha256", keySecret);
  hmac.update(`${razorpayOrderId}|${razorpayPaymentId}`);
  const generatedSignature = hmac.digest("hex");
  const expectedBuf = Buffer.from(generatedSignature, "utf8");
  const actualBuf = Buffer.from(String(razorpaySignature), "utf8");
  if (expectedBuf.length !== actualBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, actualBuf);
};

paymentSchema.index({ order: 1 });
paymentSchema.index({ razorpayOrderId: 1 });
paymentSchema.index({ razorpayPaymentId: 1 });
paymentSchema.index({ status: 1, createdAt: -1 });
paymentSchema.index({ gatewayCheckedAt: 1, createdAt: -1 });

export default mongoose.model("Payment", paymentSchema);
