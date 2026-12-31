import Payment from "../Models/Payment.js";
import razorpayInstance from "./razorpay.js";
import { logger } from "./logger.js";

export const SETTLED_PAYMENT_STATUSES = ["paid", "partially_refunded", "refunded"];

const rupees = (paise) => Number((Number(paise || 0) / 100).toFixed(2));

/**
 * Ask Razorpay what really happened to one payment attempt and save it when money was taken.
 * state: "paid" | "refunded" | "authorized" | "unpaid" | "unknown" (Razorpay could not be reached)
 * Only records the money; confirming or refunding the order is up to the caller.
 */
export const syncPaymentFromGateway = async (payment, { force = false } = {}) => {
  if (!force && SETTLED_PAYMENT_STATUSES.includes(payment.status)) {
    return { state: payment.status === "refunded" ? "refunded" : "paid", payment };
  }
  if (!payment.razorpayOrderId) return { state: "unpaid", payment };

  let attempts;
  try {
    const result = await razorpayInstance.orders.fetchPayments(payment.razorpayOrderId);
    attempts = Array.isArray(result?.items) ? result.items : [];
  } catch (error) {
    logger.warn("Razorpay payment check failed", {
      paymentId: String(payment._id),
      error: error?.error?.description || error?.message,
    });
    return { state: "unknown", payment };
  }

  const taken = attempts.find((a) => ["captured", "refunded"].includes(a.status));
  if (!taken) {
    return { state: attempts.some((a) => a.status === "authorized") ? "authorized" : "unpaid", payment };
  }

  if (
    Number(taken.amount) !== Math.round(Number(payment.amount) * 100) ||
    String(taken.currency || "INR").toUpperCase() !== String(payment.currency || "INR").toUpperCase()
  ) {
    logger.error("Razorpay payment does not match our record", {
      paymentId: String(payment._id),
      razorpayPaymentId: taken.id,
    });
    return { state: "unknown", payment };
  }

  // Money already given back in Razorpay counts, so it is never refunded a second time
  const refundedAmount = Math.max(rupees(taken.amount_refunded), Number(payment.refundedAmount || 0));
  const status =
    taken.status === "refunded" || refundedAmount >= payment.amount - 0.005
      ? "refunded"
      : refundedAmount > 0
        ? "partially_refunded"
        : "paid";

  const updated = await Payment.findOneAndUpdate(
    { _id: payment._id, status: payment.status },
    {
      $set: {
        status,
        refundedAmount: status === "refunded" ? payment.amount : refundedAmount,
        razorpayPaymentId: taken.id,
        capturedAt: payment.capturedAt || new Date(Number(taken.created_at || Date.now() / 1000) * 1000),
      },
    },
    { new: true }
  );
  // Null: another request saved this payment first, so use what it saved
  const current = updated || (await Payment.findById(payment._id));
  const saved = SETTLED_PAYMENT_STATUSES.includes(current?.status);
  return {
    state: !saved ? "unknown" : current.status === "refunded" ? "refunded" : "paid",
    payment: current || payment,
  };
};

/** Check every payment attempt of an order. The attempt that took money wins over the others. */
export const syncOrderPayments = async (orderId) => {
  const payments = await Payment.find({ order: orderId }).sort({ createdAt: -1 });
  const rank = { paid: 4, authorized: 3, unknown: 2, refunded: 1, unpaid: 0 };
  let best = { state: "unpaid", payment: null };
  for (const payment of payments || []) {
    const result = await syncPaymentFromGateway(payment);
    if (!best.payment || rank[result.state] > rank[best.state]) best = result;
    if (best.state === "paid") break;
  }
  return best;
};
