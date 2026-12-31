import mongoose from "mongoose";
import { announceProduct } from "../Services/realtime.js";
import dispatchSchema from "./dispatchSchema.js";
import sizeChartSchema from "./sizeGuideSchema.js";

const normalizeStringArray = (val) => {
  if (Array.isArray(val)) {
    return val.map((item) => String(item).trim()).filter(Boolean);
  }
  if (typeof val === "string" && val.trim()) {
    return val
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
};

// Variant sub-schema
const variantSchema = new mongoose.Schema({
  colorName: {
    type: String,
    trim: true,
    default: "",
  },
  mainColorId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Color",
    default: null,
  },
  color: {
    type: [String],
    default: [],
    set: normalizeStringArray,
    validate: {
      validator: function (arr) {
        return (Array.isArray(arr) && arr.length > 0) || Boolean(this.colorName && String(this.colorName).trim());
      },
      message: "At least one color is required",
    },
  },
  size: {
    type: [String],
    default: ["S", "M", "L", "XL"],
    set: normalizeStringArray,
    validate: {
      validator: (arr) => Array.isArray(arr) && arr.length > 0,
      message: "At least one size is required",
    },
  },
  sku: {
    type: String,
    required: [true, "SKU is required"],
    uppercase: true,
    trim: true,
    match: [/^[A-Z0-9_-]+$/, "SKU can only contain letters, numbers, underscores, or hyphens"],
  },
  stock: {
    type: Number,
    default: 0,
    min: [0, "Stock cannot be negative"],
    validate: {
      validator: Number.isInteger,
      message: "Stock must be an integer",
    },
  },
  price: {
    type: Number,
    required: [true, "Price is required"],
    min: [0, "Price cannot be negative"],
    max: [1000000, "Price cannot exceed 1,000,000"],
  },
});

// Product schema
const productSchema = new mongoose.Schema(
  {
    category: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Category",
      required: [true, "Product must belong to a category"],
    },
    taxRuleId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "TaxRule",
      default: null,
    },
    name: {
      type: String,
      required: [true, "Product name is required"],
      trim: true,
      minlength: [3, "Product name must be at least 3 characters"],
      maxlength: [200, "Product name cannot exceed 200 characters"],
    },
    description: {
      type: String,
      trim: true,
      maxlength: [2000, "Description cannot exceed 2000 characters"],
      default: null,
    },
    images: [
      {
        url: {
          type: String,
          trim: true,
          required: true,
          validate: {
            validator: (v) =>
              /^https?:\/\/.+\.(jpeg|jpg|png|webp|avif|gif)(\?.*)?$/i.test(v),
            message:
              "Image must be a valid URL ending with .jpeg, .jpg, .png, .webp, .avif, or .gif",
          },
        },
        public_id: {
          type: String,
          required: true,
          trim: true,
        },
      },
    ],
    status: {
      type: String,
      enum: ["Available", "Out of Stock", "Discontinued"],
      default: "Available",
    },
    shipping: {
      weightKg: {
        type: Number,
        default: null,
        validate: {
          validator: (v) => v === null || v === undefined || (Number.isFinite(v) && v > 0),
          message: "Shipping weightKg must be greater than 0",
        },
      },
      lengthCm: {
        type: Number,
        default: null,
        validate: {
          validator: (v) => v === null || v === undefined || (Number.isFinite(v) && v > 0),
          message: "Package lengthCm must be greater than 0",
        },
      },
      breadthCm: {
        type: Number,
        default: null,
        validate: {
          validator: (v) => v === null || v === undefined || (Number.isFinite(v) && v > 0),
          message: "Package breadthCm must be greater than 0",
        },
      },
      heightCm: {
        type: Number,
        default: null,
        validate: {
          validator: (v) => v === null || v === undefined || (Number.isFinite(v) && v > 0),
          message: "Package heightCm must be greater than 0",
        },
      },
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
    variants: [variantSchema],
    // Empty: the category's charts are used
    sizeGuide: [sizeChartSchema],
    dispatch: { type: dispatchSchema, default: () => ({ enabled: false }) },
  },
  { timestamps: true }
);

productSchema.index({ category: 1, status: 1, isActive: 1 });
productSchema.index({ status: 1, isActive: 1, createdAt: -1 });
productSchema.index({ "variants.sku": 1 });
productSchema.index({ "variants.mainColorId": 1 });
productSchema.index({ name: 1 });
productSchema.index({ taxRuleId: 1 });

// Stock, price and visibility changes reach every open page
productSchema.post("save", (product) => announceProduct(product?._id));
productSchema.post("findOneAndUpdate", (product) => announceProduct(product?._id));

export default mongoose.model("Product", productSchema);
