import mongoose from "mongoose";

const taxRuleSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: [true, "Tax rule name is required"],
      trim: true,
      minlength: [2, "Tax rule name must be at least 2 characters"],
      maxlength: [120, "Tax rule name cannot exceed 120 characters"],
    },
    code: {
      type: String,
      required: [true, "Tax rule code is required"],
      unique: true,
      trim: true,
      uppercase: true,
      minlength: [2, "Tax rule code must be at least 2 characters"],
      maxlength: [64, "Tax rule code cannot exceed 64 characters"],
      match: [
        /^[A-Z0-9_-]+$/,
        "Tax rule code can only contain uppercase letters, numbers, underscores, and hyphens",
      ],
    },
    hsnCode: {
      type: String,
      trim: true,
      uppercase: true,
      maxlength: [32, "HSN code cannot exceed 32 characters"],
      default: "",
    },
    rate: {
      type: Number,
      required: [true, "Tax rate is required"],
      min: [0, "Tax rate cannot be negative"],
      max: [100, "Tax rate cannot exceed 100%"],
      validate: {
        validator: (v) => typeof v === "number" && Number.isFinite(v),
        message: "Tax rate must be a finite number",
      },
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    effectiveFrom: {
      type: Date,
      default: null,
    },
    effectiveTo: {
      type: Date,
      default: null,
      validate: {
        validator: function (val) {
          if (!val || !this.effectiveFrom) return true;
          return new Date(val).getTime() >= new Date(this.effectiveFrom).getTime();
        },
        message: "Effective To date cannot be earlier than Effective From date",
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

taxRuleSchema.index({ isActive: 1 });
taxRuleSchema.index({ effectiveFrom: 1 });
taxRuleSchema.index({ effectiveTo: 1 });

export default mongoose.models.TaxRule || mongoose.model("TaxRule", taxRuleSchema);
