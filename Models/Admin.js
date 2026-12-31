import mongoose from "mongoose";
import { dropLiveConnections } from "../Services/realtime.js";
import { ADMIN_PERMISSION_KEYS } from "../Utils/adminPermissions.js";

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
    // Logins made before this moment stop working
    passwordChangedAt: { type: Date, default: null },
    role: { 
        type: String, 
        enum: ["super admin", "admin"], 
        default: "admin" },
    hasCustomPermissions: {
      type: Boolean,
      default: false,
    },
    permissions: {
      type: [String],
      enum: ADMIN_PERMISSION_KEYS,
      default: () => [...ADMIN_PERMISSION_KEYS],
    },
    organizationId: {
      type: String,
      trim: true,
      default: null,
    },
    notificationSettings: {
      soundEnabled: {
        type: Boolean,
        default: false,
      },
      categories: {
        newOrders: { type: Boolean, default: true },
        paymentFailures: { type: Boolean, default: true },
        refunds: { type: Boolean, default: true },
        lowStock: { type: Boolean, default: true },
        outOfStock: { type: Boolean, default: true },
        shippingErrors: { type: Boolean, default: true },
        customerRegistration: { type: Boolean, default: true },
        systemAlerts: { type: Boolean, default: true },
      },
    },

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

adminSchema.post("save", (admin) => dropLiveConnections(admin._id));

export default mongoose.model("Admin", adminSchema);
