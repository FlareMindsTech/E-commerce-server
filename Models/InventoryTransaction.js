import mongoose from "mongoose";

const inventoryTransactionSchema = new mongoose.Schema(
  {
    productId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Product",
      required: true,
    },
    variantId: {
      type: mongoose.Schema.Types.ObjectId,
    },
    sku: {
      type: String,
      trim: true,
    },
    orderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Order",
    },
    type: {
      type: String,
      enum: [
        "ORDER_RESERVED",
        "ORDER_RELEASED",
        "ORDER_CONFIRMED",
        "RETURN_RECEIVED",
        "MANUAL_ADJUSTMENT",
        "ADMIN_CORRECTION",
      ],
      required: true,
    },
    quantity: {
      type: Number,
      required: true,
    },
    beforeStock: {
      type: Number,
      required: true,
      min: 0,
    },
    afterStock: {
      type: Number,
      required: true,
      min: 0,
    },
    reason: {
      type: String,
      trim: true,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
    },
  },
  { timestamps: true }
);

inventoryTransactionSchema.index({ productId: 1, createdAt: -1 });
inventoryTransactionSchema.index({ orderId: 1 });
inventoryTransactionSchema.index({ type: 1, createdAt: -1 });

export default mongoose.model("InventoryTransaction", inventoryTransactionSchema);
