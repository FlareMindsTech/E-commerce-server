import Payment from "../../Models/Payment.js";
import { settleReceivedPayment, UNRESOLVED_ORDER_STATUSES } from "../../Controller/Payment.js";
import { syncPaymentFromGateway } from "../../Utils/gatewayPayment.js";
import { logger } from "../../Utils/logger.js";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

const dueBefore = (time) => ({ $or: [{ gatewayCheckedAt: null }, { gatewayCheckedAt: { $lte: time } }] });

let running = null;

/**
 * Safety net for payments the site never heard about: the customer closed the page, a message from
 * Razorpay was lost, or the server stopped half way. New attempts are checked every 2 minutes for an
 * hour, older ones every 6 hours for PAYMENT_RECHECK_DAYS days.
 */
export const recheckUnsettledPayments = ({ limit = 25 } = {}) => {
  if (running) return running;

  running = (async () => {
    const now = Date.now();
    const days = Number(process.env.PAYMENT_RECHECK_DAYS || 7);
    const unpaid = { $in: ["created", "authorized", "failed", "cancelled"] };
    const payments = await Payment.find({
      razorpayOrderId: { $exists: true, $ne: null },
      updatedAt: { $lte: new Date(now - MINUTE) },
      $or: [
        {
          status: unpaid,
          createdAt: { $gte: new Date(now - HOUR) },
          ...dueBefore(new Date(now - 2 * MINUTE)),
        },
        {
          status: { $in: [...unpaid.$in, "paid", "partially_refunded"] },
          createdAt: { $gte: new Date(now - days * 24 * HOUR) },
          ...dueBefore(new Date(now - 6 * HOUR)),
        },
      ],
    })
      .sort({ gatewayCheckedAt: 1, createdAt: -1 })
      .limit(limit)
      .populate("order", "status");

    let recovered = 0;
    for (const payment of payments) {
      try {
        await Payment.updateOne(
          { _id: payment._id },
          { $set: { gatewayCheckedAt: new Date() } },
          { timestamps: false }
        );
        const alreadyPaid = ["paid", "partially_refunded"].includes(payment.status);
        if (alreadyPaid && payment.order && !UNRESOLVED_ORDER_STATUSES.includes(payment.order.status)) continue;

        const gateway = await syncPaymentFromGateway(payment, { force: alreadyPaid });
        if (gateway.state !== "paid") continue;
        const settled = await settleReceivedPayment(gateway.payment);
        recovered += 1;
        logger.warn("Recovered a payment the site had missed", {
          paymentId: String(payment._id),
          orderId: String(payment.order?._id || ""),
          outcome: settled.outcome,
        });
      } catch (error) {
        logger.error("Payment recheck failed", { paymentId: String(payment._id), error: error?.message });
      }
    }
    return { checked: payments.length, recovered };
  })().finally(() => {
    running = null;
  });

  return running;
};

let timer = null;

export const startPaymentRecheckWorker = ({
  intervalMs = Number(process.env.PAYMENT_RECHECK_MS || MINUTE),
} = {}) => {
  if (timer || process.env.NODE_ENV === "test") return timer;
  timer = setInterval(() => {
    recheckUnsettledPayments().catch((error) => {
      logger.error("Payment recheck worker error", { error: error?.message });
    });
  }, intervalMs);
  timer.unref?.();
  logger.info("Payment recheck worker started", { intervalMs });
  return timer;
};

export const stopPaymentRecheckWorker = () => {
  if (timer) clearInterval(timer);
  timer = null;
};
