import mongoose from "mongoose";
import sizeChartSchema from "./sizeGuideSchema.js";

const categorySchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true, 
      trim: true,
      minlength: 3, 
      maxlength: 50,
    },
    description: {
      type: String,
      trim: true,
      maxlength:200,
      default: null,
    },
    image: {
      type: String,
      default: "",
    },
    imagePublicId: {
      type: String,
      default: "",
    },
    // Default size charts for products that have none of their own
    sizeGuide: [sizeChartSchema],
    status: {
      type: String,
      enum: {
        values: ["active", "inactive"],
      },
      default: "active",
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    deletedAt: {
      type: Date,
      default: null,
    },
    deletedBy: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
    },
  },
  { timestamps: true }
);

categorySchema.index({ status: 1, isActive: 1, createdAt: -1 });
categorySchema.index({ name: 1 });

export default mongoose.model("Category", categorySchema);
