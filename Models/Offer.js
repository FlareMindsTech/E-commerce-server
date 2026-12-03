import mongoose from "mongoose";

const offerSchema = new mongoose.Schema(
  {
    couponcode: {
      type: String,
      unique: true,
      required: true,
      trim: true,
    },
    discount_type: {
      type: String,
      enum: ["flat", "percent"],
      required: true,
    },
    discount_value: {
      type: Number,
      required: true,
      min: 0,
    },
    min_order_amount: {
      type: Number,
      default: 0,
      min: 0,
    },
    expiry_date: {
      type: Date,
      required: true,
    },
    usage_limit: {
      type: Number,
      default: 1,
      min: 0,
    },
    used_count: {
      type: Number,
      default: 0,
      min: 0,
    },
    per_user_limit: {
      type: Number,
      default: 1,
      min: 1,
    },
    category: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Category",
    },
    product: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Product",
    },
  },
  { timestamps: true }
);

offerSchema.index({ expiry_date: 1 });

export default mongoose.model("Offer", offerSchema);
