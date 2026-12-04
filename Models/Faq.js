import mongoose from "mongoose";

const faqSchema = new mongoose.Schema(
  {
    question: {
      type: String,
      required: [true, "Question is required"],
      trim: true,
      maxlength: [300, "Question cannot exceed 300 characters"],
    },
    answer: {
      type: String,
      required: [true, "Answer is required"],
      trim: true,
      maxlength: [3000, "Answer cannot exceed 3000 characters"],
    },
    category: {
      type: String,
      trim: true,
      default: "General",
      maxlength: [80, "Category cannot exceed 80 characters"],
    },
    sortOrder: {
      type: Number,
      default: 1,
      min: [1, "Sort order must be at least 1"],
      max: [100000, "Sort order cannot exceed 100000"],
      validate: {
        validator: Number.isInteger,
        message: "Sort order must be a whole number",
      },
    },
    isActive: {
      type: Boolean,
      default: true,
    },
  },
  { timestamps: true }
);

faqSchema.index({ isActive: 1, sortOrder: 1 });

export default mongoose.model("Faq", faqSchema);
