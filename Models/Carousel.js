import mongoose from "mongoose";

const IMAGE_URL_REGEX = /^https?:\/\/.+\.(jpeg|jpg|png|webp|avif|gif)(\?.*)?$/i;

const carouselImageSchema = new mongoose.Schema(
  {
    url: {
      type: String,
      required: [true, "Image URL is required"],
      trim: true,
      validate: {
        validator: (v) => IMAGE_URL_REGEX.test(v),
        message:
          "Image must be a valid URL ending with .jpeg, .jpg, .png, .webp, .avif, or .gif",
      },
    },
    publicId: {
      type: String,
      required: [true, "Image storage identifier is required"],
      trim: true,
    },
    alt: {
      type: String,
      trim: true,
      maxlength: [200, "Image alt text must be at most 200 characters"],
      default: "",
    },
    sortOrder: {
      type: Number,
      required: true,
      min: [1, "Image sortOrder must be at least 1"],
      default: 1,
    },
  },
  { _id: true }
);

const carouselSchema = new mongoose.Schema(
  {
    title: {
      type: String,
      required: [true, "Carousel title is required"],
      trim: true,
      minlength: [1, "Carousel title is required"],
      maxlength: [120, "Carousel title must be at most 120 characters"],
    },
    categoryId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Category",
      default: null,
    },
    images: {
      type: [carouselImageSchema],
      default: [],
    },
    status: {
      type: String,
      enum: {
        values: ["active", "inactive"],
        message: "Status must be either 'active' or 'inactive'",
      },
      default: "active",
    },
    sortOrder: {
      type: Number,
      required: true,
      min: [1, "Carousel sortOrder must be at least 1"],
      default: 1,
    },
  },
  { timestamps: true }
);

carouselSchema.index({ categoryId: 1, status: 1, sortOrder: 1 });
carouselSchema.index({ categoryId: 1, sortOrder: 1 }, { unique: true });

export default mongoose.model("Carousel", carouselSchema);
