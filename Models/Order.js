import mongoose from "mongoose";
import { announceOrder } from "../Services/realtime.js";

const statusHistoryEntrySchema = new mongoose.Schema(
  {
    status: { type: String },
    shipmentStatus: { type: String },
    note: { type: String, trim: true },
    changedBy: { type: mongoose.Schema.Types.ObjectId },
    timestamp: { type: Date, default: Date.now },
  },
  { _id: false }
);

const returnHistoryEntrySchema = new mongoose.Schema(
  {
    returnStatus: { type: String },
    note: { type: String, trim: true },
    changedBy: { type: mongoose.Schema.Types.ObjectId },
    timestamp: { type: Date, default: Date.now },
  },
  { _id: false }
);

const shippingAddressSnapshotSchema = new mongoose.Schema(
  {
    street: { type: String, trim: true },
    city: { type: String, trim: true },
    state: { type: String, trim: true },
    pincode: { type: String, trim: true },
    country: { type: String, trim: true },
    phone: { type: String, trim: true },
  },
  { _id: false }
);

// Why the customer was charged this shipping amount, saved with the order.
// Orders placed before this existed have no snapshot.
const shippingSnapshotSchema = new mongoose.Schema(
  {
    amount: { type: Number, required: true, min: 0 },
    source: { type: String, enum: ["DYNAMIC", "FREE", "FALLBACK", "FIXED"], required: true },
    freeShippingApplied: { type: Boolean, default: false },
    // Free shipping rule at the time of the order; null when the rule was off
    threshold: { type: Number, default: null },
    calculationBasis: { type: String, default: null },
    eligibleSubtotal: { type: Number, default: null },
    fallbackReason: { type: String, trim: true, default: null },
  },
  { _id: false }
);

const orderSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    address: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Address",
      required: true,
    },
    shippingAddress: shippingAddressSnapshotSchema,
    orderItems: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "OrderItem",
        required: true,
      },
    ],
    status: {
      type: String,
      enum: [
        "pending_payment",
        "pending",
        "confirmed",
        "processing",
        "shipped",
        "delivered",
        "cancelled",
        "partially_refunded",
        "refunded",
        "expired",
        "returned",
      ],
      default: "pending_payment",
    },

    // Shipment Fields
    shipmentStatus: {
      type: String,
      enum: ["pending", "packed", "shipped", "out-for-delivery", "delivered", "cancelled", "returned"],
      default: "pending",
    },
    courierName: { type: String, trim: true },
    trackingId: { type: String, trim: true },
    expectedDelivery: { type: Date },
    shipmentUpdatedAt: { type: Date },
    deliveredAt: { type: Date },

    // Authoritative Shipping Snapshot (immutable once order created)
    shipping: { type: shippingSnapshotSchema, default: undefined },
    shippingProvider: { type: String, trim: true, default: "fixed" },
    shippingQuoteId: { type: String, trim: true, default: null },
    shippingCourierId: { type: Number, default: null },
    shippingCourierName: { type: String, trim: true, default: null },
    shippingBaseRate: { type: Number, default: 0, min: 0 },
    shippingMarkup: { type: Number, default: 0, min: 0 },
    shippingChargeWeightKg: { type: Number, default: null, min: 0 },
    shippingEstimatedDeliveryDays: { type: Number, default: null, min: 0 },
    shippingDestinationPincode: { type: String, trim: true, default: null },
    shippingRateFetchedAt: { type: Date, default: null },

    // Quoted vs Actual Courier Fulfillment Tracking (customerShippingFee remains immutable after payment)
    quotedCourierId: { type: Number, default: null },
    quotedCourierName: { type: String, trim: true, default: null },
    quotedCourierRate: { type: Number, default: 0, min: 0 },
    customerShippingFee: { type: Number, default: 0, min: 0 },
    actualCourierId: { type: Number, default: null },
    actualCourierName: { type: String, trim: true, default: null },
    actualCourierCost: { type: Number, default: null, min: 0 },
    courierReassignedWarning: { type: String, trim: true, default: null },

    // Shiprocket Fulfillment / Post-Payment Tracking
    shiprocketOrderId: { type: Number, default: null },
    shiprocketShipmentId: { type: Number, default: null },
    shiprocketSyncStatus: {
      type: String,
      enum: ["not_applicable", "pending", "synced", "failed"],
      default: "not_applicable",
    },
    shiprocketSyncError: { type: String, trim: true, default: null },
    shiprocketSyncedAt: { type: Date, default: null },

    // Return / Physical Inventory Lifecycle
    returnStatus: {
      type: String,
      enum: [
        "none",
        "requested",
        "approved",
        "pickup_scheduled",
        "received",
        "qc_passed",
        "qc_failed",
        "restocked",
      ],
      default: "none",
    },
    returnHistory: {
      type: [returnHistoryEntrySchema],
      default: [],
    },

    // Audit / Status History
    statusHistory: {
      type: [statusHistoryEntrySchema],
      default: [],
    },
    statusDates: {
      type: Map,
      of: Date,
      default: {},
    },

    offer: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Offer",
    },
    couponCode: { type: String, trim: true },
    payment: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Payment",
    },
    subtotal: { type: Number, min: 0 },
    couponDiscount: { type: Number, default: 0, min: 0 },
    tax_amount: { type: Number, default: 0, min: 0 },
    shipping_amount: { type: Number, default: 0, min: 0 },
    total_amount: { type: Number, required: true, min: 0 },
    refundedAmount: { type: Number, default: 0, min: 0 },

    // Inventory Reservation Lifecycle
    stockReserved: { type: Boolean, default: false },
    reservationExpiresAt: { type: Date, default: null },
    stockReleasedAt: { type: Date, default: null },
    paidAt: { type: Date, default: null },
    cancelledAt: { type: Date, default: null },
    cancelReason: { type: String, trim: true },

    // Async Invoice Delivery Status
    invoiceStatus: {
      type: String,
      enum: ["pending", "sent", "failed"],
      default: "pending",
    },
    invoiceError: { type: String, default: null },
    invoiceAttempts: { type: Number, default: 0 },
    invoiceSentAt: { type: Date, default: null },

    notes: { type: String, trim: true },
  },
  { timestamps: true }
);

orderSchema.index({ user: 1, createdAt: -1 });
orderSchema.index({ status: 1, createdAt: -1 });
orderSchema.index({ status: 1, stockReserved: 1, reservationExpiresAt: 1 });
orderSchema.index({ createdAt: -1 });
orderSchema.index({ payment: 1 });
orderSchema.index({ orderItems: 1 });

// Every saved change reaches the open pages of the customer and the admins
orderSchema.post("save", announceOrder);
orderSchema.post("findOneAndUpdate", announceOrder);

export default mongoose.model("Order", orderSchema);
