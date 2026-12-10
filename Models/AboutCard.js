import mongoose from "mongoose";

const aboutCardSchema = new mongoose.Schema(
  {
    productId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Product",
      default: null,
    },
    productCode: {
      type: String,
      trim: true,
      default: "",
      maxlength: [40, "Product code cannot exceed 40 characters"],
    },
    categoryLabel: {
      type: String,
      trim: true,
      default: "",
      maxlength: [80, "Category label cannot exceed 80 characters"],
    },
    title: {
      type: String,
      required: [true, "Product title is required"],
      trim: true,
      maxlength: [160, "Title cannot exceed 160 characters"],
    },
    description: {
      type: String,
      trim: true,
      default: "",
      maxlength: [500, "Description cannot exceed 500 characters"],
    },
    price: {
      type: Number,
      default: null,
      min: [0, "Price cannot be negative"],
    },
    badge: {
      type: String,
      trim: true,
      default: "",
      maxlength: [60, "Badge cannot exceed 60 characters"],
    },
    instagramHandle: {
      type: String,
      trim: true,
      default: "@label_aadvi",
      maxlength: [80, "Instagram handle cannot exceed 80 characters"],
    },
    instagramUrl: {
      type: String,
      trim: true,
      default: "",
      maxlength: [500, "Instagram URL cannot exceed 500 characters"],
    },
    image: {
      type: String,
      required: [true, "Main image is required"],
      trim: true,
      maxlength: [1000, "Image URL cannot exceed 1000 characters"],
    },
    imagePublicId: {
      type: String,
      trim: true,
      default: "",
      maxlength: [500, "Image public ID cannot exceed 500 characters"],
    },
    reelUrl: {
      type: String,
      trim: true,
      default: "",
      maxlength: [500, "Reel URL cannot exceed 500 characters"],
    },
    featureTags: {
      type: [String],
      default: [],
    },
    atelierNotes: {
      type: String,
      trim: true,
      default: "",
      maxlength: [3000, "Atelier notes cannot exceed 3000 characters"],
    },
    inquireUrl: {
      type: String,
      trim: true,
      default: "",
      maxlength: [500, "Inquire URL cannot exceed 500 characters"],
    },
    status: {
      type: String,
      enum: ["Active", "Inactive"],
      default: "Active",
    },
    displayOrder: {
      type: Number,
      default: 1,
      min: [1, "Display order must be at least 1"],
      max: [100000, "Display order cannot exceed 100000"],
      validate: {
        validator: Number.isInteger,
        message: "Display order must be a whole number",
      },
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Admin",
      default: null,
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Admin",
      default: null,
    },
  },
  { timestamps: true }
);

aboutCardSchema.index({ status: 1, displayOrder: 1, _id: 1 });

export default mongoose.model("AboutCard", aboutCardSchema);
