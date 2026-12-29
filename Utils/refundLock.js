import Payment from "../Models/Payment.js";

// A lock older than this belongs to a process that died mid-refund.
const STALE_LOCK_MS = 5 * 60 * 1000;

/** Allow one refund at a time per payment. Returns the fresh payment, or null when another refund holds it. */
export const claimRefundLock = (paymentId) =>
  Payment.findOneAndUpdate(
    {
      _id: paymentId,
      $or: [
        { refundLockedAt: null },
        { refundLockedAt: { $lte: new Date(Date.now() - STALE_LOCK_MS) } },
      ],
    },
    { $set: { refundLockedAt: new Date() } },
    { new: true }
  );

export const releaseRefundLock = (paymentId) =>
  Payment.findByIdAndUpdate(paymentId, { $set: { refundLockedAt: null } });
