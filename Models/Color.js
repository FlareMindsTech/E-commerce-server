import mongoose from "mongoose";

const colorSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: [true, "Color name is required"],
      unique: true,
      trim: true,
    },
    slug: {
      type: String,
      required: [true, "Color slug is required"],
      unique: true,
      lowercase: true,
      trim: true,
    },
    sortOrder: {
      type: Number,
      required: true,
      index: true,
    },
    isActive: {
      type: Boolean,
      default: true,
      index: true,
    },
    hex: {
      type: String,
      default: "#1a1617",
    },
    border: {
      type: String,
      default: "",
    },
    isLight: {
      type: Boolean,
      default: false,
    },
    isMulticolor: {
      type: Boolean,
      default: false,
    },
  },
  { timestamps: true }
);

colorSchema.index({ isActive: 1, sortOrder: 1 });

export default mongoose.model("Color", colorSchema);
