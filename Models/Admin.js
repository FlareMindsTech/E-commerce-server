import mongoose from "mongoose";

const adminSchema = new mongoose.Schema(
  {
    name: { 
        type: String, 
        required: true 
    },
    email: { 
        type: String,
        required: true, 
        unique: true, 
        lowercase: true,
        trim: true, // 👈 ensures clean email input
        match: [/\S+@\S+\.\S+/, "Please enter a valid email address"],
     },
    password: { 
        type: String,
        required: true,
        select: false,
     },
    role: { 
        type: String, 
        enum: ["super admin", "admin"], 
        default: "admin" },

    status:{
    type: String,
    enum: ["Active", "Inactive"],
    default: "Active",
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
  
  { timestamps: true, versionKey: false }
);

adminSchema.index({ role: 1, status: 1 });
// Enforce at most one Super Admin at the database level to prevent concurrent bootstrap races
adminSchema.index(
  { role: 1 },
  { unique: true, partialFilterExpression: { role: "super admin", isActive: { $ne: false } } }
);

export default mongoose.model("Admin", adminSchema);
