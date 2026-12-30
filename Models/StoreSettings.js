import mongoose from "mongoose";

export const FREE_SHIPPING_BASES = ["BEFORE_DISCOUNT", "AFTER_DISCOUNT"];
export const DEFAULT_FREE_SHIPPING_PROGRESS_MESSAGE = "Add {remaining} more to unlock FREE SHIPPING!";
export const DEFAULT_FREE_SHIPPING_SUCCESS_MESSAGE = "Woohoo! You've unlocked FREE SHIPPING! 🎉";

const storeSettingsSchema = new mongoose.Schema(
  {
    key: {
      type: String,
      default: "pricing",
      unique: true,
      immutable: true,
      trim: true,
    },
    taxEnabled: {
      type: Boolean,
      default: false,
    },
    defaultTaxRuleId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "TaxRule",
      default: null,
    },
    // @deprecated Legacy global taxRate retained only for backward compatibility when defaultTaxRuleId is unset
    taxRate: {
      type: Number,
      default: 0,
      min: [0, "Tax rate cannot be negative"],
      max: [100, "Tax rate cannot exceed 100%"],
    },
    shippingFee: {
      type: Number,
      default: 0,
      min: [0, "Shipping fee cannot be negative"],
    },
    freeShippingThreshold: {
      type: Number,
      default: 0,
      min: [0, "Free shipping threshold cannot be negative"],
    },
    shippingProvider: {
      type: String,
      enum: ["shiprocket", "fixed"],
      default: "shiprocket",
      trim: true,
    },
    shippingEnabled: {
      type: Boolean,
      default: true,
    },
    pickupPincode: {
      type: String,
      default: "641664",
      trim: true,
      match: [/^[1-9][0-9]{5}$/, "Pickup pincode must be a valid 6-digit Indian pincode"],
    },
    pickupLocation: {
      type: String,
      default: "Palladam",
      trim: true,
    },
    shippingQuoteTtlSeconds: {
      type: Number,
      default: 300,
      min: [30, "Quote TTL must be at least 30 seconds"],
      max: [3600, "Quote TTL cannot exceed 3600 seconds"],
    },
    shippingMarkupType: {
      type: String,
      enum: ["flat", "percent"],
      default: "flat",
    },
    shippingMarkupValue: {
      type: Number,
      default: 0,
      min: [0, "Shipping markup cannot be negative"],
    },
    freeShippingEnabled: {
      type: Boolean,
      default: false,
    },
    freeShippingCalculationBasis: {
      type: String,
      enum: FREE_SHIPPING_BASES,
      default: "AFTER_DISCOUNT",
    },
    freeShippingProgressMessage: {
      type: String,
      trim: true,
      maxlength: 160,
      default: DEFAULT_FREE_SHIPPING_PROGRESS_MESSAGE,
    },
    freeShippingSuccessMessage: {
      type: String,
      trim: true,
      maxlength: 160,
      default: DEFAULT_FREE_SHIPPING_SUCCESS_MESSAGE,
    },
    fallbackShippingEnabled: {
      type: Boolean,
      default: false,
    },
    fallbackShippingFee: {
      type: Number,
      default: 0,
      min: [0, "Fallback shipping fee cannot be negative"],
    },
    defaultPackageWeightKg: {
      type: Number,
      default: 0.5,
      min: [0, "Default weight cannot be negative"],
    },
    defaultPackageLengthCm: {
      type: Number,
      default: 30,
      min: [0, "Default length cannot be negative"],
    },
    defaultPackageBreadthCm: {
      type: Number,
      default: 25,
      min: [0, "Default breadth cannot be negative"],
    },
    defaultPackageHeightCm: {
      type: Number,
      default: 5,
      min: [0, "Default height cannot be negative"],
    },
    courierSelectionMode: {
      type: String,
      enum: ["cheapest", "fastest", "admin_selected"],
      default: "cheapest",
      trim: true,
    },
    allowedCourierIds: {
      type: [Number],
      default: [],
    },
    lowStockThreshold: {
      type: Number,
      default: 5,
      min: [1, "Low stock threshold must be at least 1"],
      max: [100, "Low stock threshold cannot exceed 100"],
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Admin",
      default: null,
    },
  },
  { timestamps: true }
);

export default mongoose.model("StoreSettings", storeSettingsSchema);
