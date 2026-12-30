import mongoose from "mongoose";
import dispatchSchema from "./dispatchSchema.js";

const orderItemSchema = new mongoose.Schema(
  {
    order: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Order",
      required: true,
    },

    product: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Product",
      required: true,
    },

    variant: {
      type: mongoose.Schema.Types.ObjectId,
    },

    // Historical snapshots so product edits/deletions never corrupt past orders
    productName: {
      type: String,
      trim: true,
    },

    productImage: {
      type: String,
      trim: true,
    },

    sku: {
      type: String,
      trim: true,
    },

    // Dispatch details as they were when the order was placed
    dispatch: { type: dispatchSchema, default: () => ({ enabled: false }) },

    quantity: {
      type: Number,
      required: true,
      min: 1,
    },

    price: {
      type: Number,
      required: true,
      min: 0,
    },

    color: {
      type: String,
      trim: true,
    },

    size: {
      type: String,
      trim: true,
    },

    appliedCoupon: {
      type: String,
      trim: true,
      default: null,
    },

    discount: {
      type: Number,
      default: 0,
      min: 0,
    },

    // Immutable tax classification snapshot recorded at order creation time
    taxRuleIdSnapshot: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
    },

    taxRuleNameSnapshot: {
      type: String,
      trim: true,
      default: null,
    },

    taxRuleCodeSnapshot: {
      type: String,
      trim: true,
      default: null,
    },

    hsnCodeSnapshot: {
      type: String,
      trim: true,
      default: null,
    },

    taxRateSnapshot: {
      type: Number,
      default: 0,
      min: 0,
      max: 100,
    },

    taxAmount: {
      type: Number,
      default: 0,
      min: 0,
    },
  },
  { timestamps: true }
);

orderItemSchema.index({ order: 1 });
orderItemSchema.index({ product: 1 });

export default mongoose.models.OrderItem ||
  mongoose.model("OrderItem", orderItemSchema);
