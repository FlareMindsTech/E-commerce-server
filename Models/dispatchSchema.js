import mongoose from "mongoose";

export const DISPATCH_TYPES = ["READY_TO_SHIP", "MADE_TO_ORDER", "PRE_ORDER", "CUSTOM_DISPATCH"];

const deliveryDays = {
  type: Number,
  min: [0, "Delivery days cannot be negative"],
  validate: { validator: Number.isInteger, message: "Delivery days must be a whole number" },
};

// Used by products, and by order items as a copy of what the customer saw when buying
const dispatchSchema = new mongoose.Schema(
  {
    enabled: { type: Boolean, default: false },
    type: { type: String, enum: DISPATCH_TYPES },
    // A calendar day, kept as midnight UTC. Always read it in UTC, or it becomes the day before in some places
    dispatchDate: { type: Date },
    minDeliveryDays: deliveryDays,
    maxDeliveryDays: deliveryDays,
  },
  { _id: false }
);

export default dispatchSchema;
