import mongoose from "mongoose";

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
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Admin",
      default: null,
    },
  },
  { timestamps: true }
);

export default mongoose.model("StoreSettings", storeSettingsSchema);
