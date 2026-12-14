import mongoose from "mongoose";

const shippingQuoteSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    quoteId: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    cartFingerprint: {
      type: String,
      required: true,
      trim: true,
    },
    addressId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Address",
      default: null,
    },
    destinationPincode: {
      type: String,
      required: true,
      trim: true,
    },
    provider: {
      type: String,
      required: true,
      default: "shiprocket",
      trim: true,
    },
    courierCompanyId: {
      type: Number,
      default: null,
    },
    courierName: {
      type: String,
      trim: true,
      default: "",
    },
    baseRate: {
      type: Number,
      required: true,
      min: 0,
    },
    markup: {
      type: Number,
      default: 0,
      min: 0,
    },
    finalShippingAmount: {
      type: Number,
      required: true,
      min: 0,
    },
    chargeWeightKg: {
      type: Number,
      required: true,
      min: 0,
    },
    estimatedDeliveryDays: {
      type: Number,
      default: null,
    },
    expiresAt: {
      type: Date,
      required: true,
    },
    providerSnapshot: {
      type: Object,
      default: null,
    },
  },
  { timestamps: true }
);

shippingQuoteSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
shippingQuoteSchema.index({ user: 1, createdAt: -1 });
shippingQuoteSchema.index({ addressId: 1 });

export default mongoose.model("ShippingQuote", shippingQuoteSchema);
