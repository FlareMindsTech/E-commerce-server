import Product from "../Models/Product.js";
import Order from "../Models/Order.js";
import OrderItem from "../Models/OrderItem.js";
import Payment from "../Models/Payment.js";
import Offer from "../Models/Offer.js";
import CouponUsage from "../Models/CouponUsage.js";
import InventoryTransaction from "../Models/InventoryTransaction.js";
import { enqueueOrderInvoice } from "./invoiceQueue.js";
import { enqueueShiprocketOrderSync } from "../Services/shipping/ShiprocketService.js";
import { logger } from "./logger.js";
import { SETTLED_PAYMENT_STATUSES, syncPaymentFromGateway } from "./gatewayPayment.js";
import { notifyOrderEvent } from "../Services/notifications/notificationService.js";

/**
 * Append an immutable inventory audit record. Best-effort in standalone/unit-test environments.
 */
export const recordInventoryTransaction = async ({
  productId,
  variantId = null,
  sku,
  orderId = null,
  type,
  quantity,
  beforeStock = 0,
  afterStock = 0,
  reason = "",
  createdBy = null,
  session = null,
}) => {
  try {
    const doc = {
      productId,
      variantId,
      sku: String(sku || "UNKNOWN").toUpperCase(),
      orderId,
      type,
      quantity,
      beforeStock,
      afterStock,
      reason,
      createdBy,
    };
    const opts = session ? { session } : {};
    await InventoryTransaction.create([doc], opts);
  } catch (err) {
    logger.warn("InventoryTransaction ledger write failed", {
      productId: String(productId || ""),
      sku,
      type,
      error: err?.message,
    });
  }
};

/**
 * Release reserved coupons associated with an unpaid/cancelled/expired order.
 */
export const releaseReservedCouponsForOrder = async (
  orderId,
  { couponStatus = "released", reason = "Order released", session = null } = {}
) => {
  if (!orderId) return 0;
  const reservedUsages = await CouponUsage.find({
    orderId,
    status: "reserved",
  }).session(session || null);

  let releasedCount = 0;
  for (const usage of reservedUsages) {
    const updatedUsage = await CouponUsage.findOneAndUpdate(
      { _id: usage._id, status: "reserved" },
      { $set: { status: couponStatus, releasedAt: new Date(), reason } },
      { new: true, session: session || undefined }
    );
    if (updatedUsage && usage.couponId) {
      await Offer.findOneAndUpdate(
        { _id: usage.couponId, reserved_count: { $gt: 0 } },
        { $inc: { reserved_count: -1 } },
        { session: session || undefined }
      );
      releasedCount += 1;
    }
  }
  return releasedCount;
};

/**
 * Restore stock for an order's line items and mark coupon usage released/expired.
 * Callers MUST ensure idempotent claiming (e.g. atomic stockReserved flip) so stock is never restored twice.
 */
export const restoreOrderItemsInventory = async (
  order,
  {
    type = "ORDER_RELEASED",
    reason = "Order inventory released",
    createdBy = null,
    session = null,
    releaseCoupon = true,
    couponStatus = "released",
    preloadedOrderItems = null,
  } = {}
) => {
  if (!order) return { restoredItems: 0, releasedCoupons: 0 };

  const itemIds = order.orderItems || [];
  let orderItems;
  if (Array.isArray(preloadedOrderItems)) {
    const idSet = new Set(itemIds.map((id) => String(id)));
    orderItems = preloadedOrderItems.filter(
      (it) => idSet.has(String(it._id)) || String(it.order || "") === String(order._id)
    );
  } else {
    orderItems = await OrderItem.find({ _id: { $in: itemIds } }).session(
      session || null
    );
  }

  let restoredItems = 0;

  for (const item of orderItems) {
    const qty = Number(item.quantity) || 0;
    const prodId = item.product?._id || item.product;
    if (qty <= 0 || !prodId) continue;

    const matchQuery = item.variant
      ? { _id: prodId, "variants._id": item.variant }
      : item.sku
        ? { _id: prodId, "variants.sku": String(item.sku).toUpperCase() }
        : null;

    if (!matchQuery) continue;

    const updatedProduct = await Product.findOneAndUpdate(
      matchQuery,
      { $inc: { "variants.$.stock": qty } },
      { new: true, session: session || undefined }
    );

    if (updatedProduct) {
      const variant = updatedProduct.variants.find(
        (v) =>
          (item.variant && String(v._id) === String(item.variant)) ||
          (item.sku && v.sku === String(item.sku).toUpperCase())
      );

      const afterStock = Number(variant?.stock ?? 0);
      const beforeStock = Math.max(0, afterStock - qty);

      if (updatedProduct.status !== "Discontinued") {
        const totalStock = updatedProduct.variants.reduce(
          (sum, v) => sum + (Number(v.stock) || 0),
          0
        );
        const nextStatus = totalStock === 0 ? "Out of Stock" : "Available";
        if (updatedProduct.status !== nextStatus) {
          updatedProduct.status = nextStatus;
          await updatedProduct.save({ session: session || undefined });
        }
      }

      await recordInventoryTransaction({
        productId: updatedProduct._id,
        variantId: variant?._id || item.variant || null,
        sku: variant?.sku || item.sku || "UNKNOWN",
        orderId: order._id,
        type,
        quantity: qty,
        beforeStock,
        afterStock,
        reason,
        createdBy,
        session,
      });

      restoredItems += 1;
    }
  }

  let releasedCoupons = 0;
  if (releaseCoupon) {
    releasedCoupons = await releaseReservedCouponsForOrder(order._id, {
      couponStatus,
      reason,
      session,
    });
  }

  return { restoredItems, releasedCoupons };
};

/**
 * Give an order's stock back exactly once. The claim and the check are one database step, so two
 * requests at the same moment cannot both restore it. Returns false when it was already released.
 */
export const releaseOrderStockOnce = async (order, { requireReserved = true, ...options } = {}) => {
  const now = new Date();
  const claimed = await Order.findOneAndUpdate(
    { _id: order._id, stockReleasedAt: null, ...(requireReserved ? { stockReserved: true } : {}) },
    { $set: { stockReserved: false, stockReleasedAt: now } },
    { new: true }
  );
  if (!claimed) return false;
  order.stockReserved = false;
  order.stockReleasedAt = now;
  await restoreOrderItemsInventory(claimed, options);
  return true;
};

const consumeReservedCouponsForOrder = async (orderId, now = new Date()) => {
  if (!orderId) return 0;
  const reservedUsages = await CouponUsage.find({
    orderId,
    status: "reserved",
  });

  let consumedCount = 0;
  for (const usage of reservedUsages) {
    const updatedUsage = await CouponUsage.findOneAndUpdate(
      { _id: usage._id, status: "reserved" },
      { $set: { status: "consumed", usedAt: now } },
      { new: true }
    );
    if (updatedUsage && usage.couponId) {
      const decremented = await Offer.findOneAndUpdate(
        { _id: usage.couponId, reserved_count: { $gt: 0 } },
        { $inc: { used_count: 1, reserved_count: -1 } }
      );
      if (!decremented) {
        await Offer.findByIdAndUpdate(usage.couponId, { $inc: { used_count: 1 } });
      }
      consumedCount += 1;
    }
  }
  return consumedCount;
};

const reconcileOrderWithPaidPayment = async (
  candidate,
  paidPayment,
  now,
  preloadedOrderItems
) => {
  const paymentStatus = String(paidPayment.status || "").toLowerCase();

  if (paymentStatus === "refunded") {
    const claimedRefunded = await Order.findOneAndUpdate(
      {
        _id: candidate._id,
        status: { $in: ["pending_payment", "pending"] },
        stockReserved: true,
      },
      {
        $set: {
          status: "refunded",
          payment: paidPayment._id,
          stockReserved: false,
          stockReleasedAt: now,
          reservationExpiresAt: null,
          refundedAmount: Number(
            paidPayment.refundedAmount ?? candidate.total_amount ?? 0
          ),
          "statusDates.refunded": now,
        },
        $push: {
          statusHistory: {
            status: "refunded",
            shipmentStatus: candidate.shipmentStatus || "pending",
            note: "Reconciled refunded payment during reservation expiry check",
            timestamp: now,
          },
        },
      },
      { new: true }
    );

    if (claimedRefunded) {
      await restoreOrderItemsInventory(claimedRefunded, {
        type: "ORDER_RELEASED",
        reason: "Reconciled refunded payment",
        couponStatus: "released",
        preloadedOrderItems,
      });
      return "reconciled_refunded";
    }
    return "skipped";
  }

  const targetStatus =
    paymentStatus === "partially_refunded" ? "partially_refunded" : "confirmed";
  const updateSet = {
    status: targetStatus,
    payment: paidPayment._id,
    paidAt: candidate.paidAt || paidPayment.capturedAt || now,
    reservationExpiresAt: null,
    [`statusDates.${targetStatus}`]: now,
  };
  if (paymentStatus === "partially_refunded") {
    updateSet.refundedAmount = Number(paidPayment.refundedAmount || 0);
  }

  const reconciled = await Order.findOneAndUpdate(
    {
      _id: candidate._id,
      status: { $in: ["pending_payment", "pending"] },
    },
    {
      $set: updateSet,
      $push: {
        statusHistory: {
          status: targetStatus,
          shipmentStatus: candidate.shipmentStatus || "pending",
          note: "Payment reconciled from existing payment record",
          timestamp: now,
        },
      },
    },
    { new: true }
  );

  if (!reconciled) {
    return "skipped";
  }

  await consumeReservedCouponsForOrder(reconciled._id, now);
  if (targetStatus === "confirmed") {
    enqueueOrderInvoice(reconciled._id);
    enqueueShiprocketOrderSync(reconciled._id);
    await notifyOrderEvent({ action: "confirmed", order: reconciled, amount: reconciled.total_amount });
  }
  return "reconciled_paid";
};

// How long an order stays reserved past its time while its payment cannot be decided yet
const UNDECIDED_PAYMENT_GRACE_MS = 30 * 60 * 1000;

let activeExpiryPromise = null;

/**
 * Scan and atomically release expired unpaid order reservations.
 */
export const releaseExpiredOrderReservations = async ({ limit = 50 } = {}) => {
  if (activeExpiryPromise) {
    return activeExpiryPromise;
  }

  activeExpiryPromise = (async () => {
    const now = new Date();
    const candidates = await Order.find({
      status: { $in: ["pending_payment", "pending"] },
      stockReserved: true,
      reservationExpiresAt: { $lte: now },
    })
      .sort({ reservationExpiresAt: 1 })
      .limit(limit);

    if (!candidates || candidates.length === 0) {
      return { expiredCount: 0, reconciledCount: 0 };
    }

    const candidateIds = candidates.map((c) => c._id);
    const allItemIds = candidates.flatMap((c) => c.orderItems || []);

    const [allPayments, preloadedOrderItems] = await Promise.all([
      Payment.find({ order: { $in: candidateIds } }),
      allItemIds.length > 0
        ? OrderItem.find({ _id: { $in: allItemIds } })
        : Promise.resolve([]),
    ]);

    const paymentPriority = { paid: 3, partially_refunded: 2, refunded: 1 };
    const paidPaymentByOrderId = new Map();
    const openPaymentsByOrderId = new Map();
    for (const p of allPayments || []) {
      if (!SETTLED_PAYMENT_STATUSES.includes(p.status)) {
        const orderKey = String(p.order);
        openPaymentsByOrderId.set(orderKey, [...(openPaymentsByOrderId.get(orderKey) || []), p]);
        continue;
      }
      const key = String(p.order);
      const prev = paidPaymentByOrderId.get(key);
      if (
        !prev ||
        (paymentPriority[p.status] || 0) > (paymentPriority[prev.status] || 0)
      ) {
        paidPaymentByOrderId.set(key, p);
      }
    }

    let expiredCount = 0;
    let reconciledCount = 0;

    for (const candidate of candidates) {
      // Reconcile if a paid/refunded payment already exists so this order is not re-scanned on every tick
      let paidPayment = paidPaymentByOrderId.get(String(candidate._id));
      let undecided = false;
      if (!paidPayment) {
        // Our record says unpaid, but only Razorpay knows whether the money was taken
        for (const open of openPaymentsByOrderId.get(String(candidate._id)) || []) {
          const gateway = await syncPaymentFromGateway(open);
          if (["paid", "refunded"].includes(gateway.state)) paidPayment = gateway.payment;
          if (["authorized", "unknown"].includes(gateway.state)) undecided = true;
          if (gateway.state === "paid") break;
        }
        const overdueMs = now - new Date(candidate.reservationExpiresAt);
        if (!paidPayment && undecided && overdueMs < UNDECIDED_PAYMENT_GRACE_MS) continue;
      }
      if (paidPayment) {
        const outcome = await reconcileOrderWithPaidPayment(
          candidate,
          paidPayment,
          now,
          preloadedOrderItems
        );
        if (outcome !== "skipped") {
          reconciledCount += 1;
        }
        continue;
      }

      const claimed = await Order.findOneAndUpdate(
        {
          _id: candidate._id,
          status: { $in: ["pending_payment", "pending"] },
          stockReserved: true,
        },
        {
          $set: {
            status: "expired",
            stockReserved: false,
            stockReleasedAt: now,
            reservationExpiresAt: null,
            cancelReason: "Payment reservation expired",
          },
          $push: {
            statusHistory: {
              status: "expired",
              shipmentStatus: candidate.shipmentStatus || "pending",
              note: "Order reservation expired; stock and coupons released",
              timestamp: now,
            },
          },
        },
        { new: true }
      );

      if (!claimed) continue;

      await restoreOrderItemsInventory(claimed, {
        type: "ORDER_RELEASED",
        reason: "Order reservation expired",
        couponStatus: "expired",
        preloadedOrderItems,
      });

      expiredCount += 1;
    }

    if (expiredCount > 0 || reconciledCount > 0) {
      logger.info("Processed expired order reservations", {
        expiredCount,
        reconciledCount,
      });
    }

    return { expiredCount, reconciledCount };
  })().finally(() => {
    activeExpiryPromise = null;
  });

  return activeExpiryPromise;
};

let expiryTimer = null;

export const isReservationExpiryRunning = () => Boolean(activeExpiryPromise);

export const startReservationExpiryWorker = ({
  intervalMs = Number(process.env.ORDER_EXPIRY_CHECK_MS || 60 * 1000),
  allowInTest = false,
} = {}) => {
  if (expiryTimer || (process.env.NODE_ENV === "test" && !allowInTest)) return expiryTimer;

  expiryTimer = setInterval(() => {
    if (activeExpiryPromise) {
      return;
    }
    releaseExpiredOrderReservations().catch((err) => {
      logger.error("Reservation expiry worker error", { error: err?.message });
    });
  }, intervalMs);

  if (typeof expiryTimer.unref === "function") {
    expiryTimer.unref();
  }

  logger.info("Order reservation expiry worker started", { intervalMs });
  return expiryTimer;
};

export const stopReservationExpiryWorker = () => {
  if (expiryTimer) {
    clearInterval(expiryTimer);
    expiryTimer = null;
  }
};
