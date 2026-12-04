import Product from "../Models/Product.js";
import Order from "../Models/Order.js";
import OrderItem from "../Models/OrderItem.js";
import Payment from "../Models/Payment.js";
import Offer from "../Models/Offer.js";
import CouponUsage from "../Models/CouponUsage.js";
import InventoryTransaction from "../Models/InventoryTransaction.js";
import { logger } from "./logger.js";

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
  } = {}
) => {
  if (!order) return { restoredItems: 0, releasedCoupons: 0 };

  const itemIds = order.orderItems || [];
  const orderItems = await OrderItem.find({ _id: { $in: itemIds } }).session(
    session || null
  );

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
 * Scan and atomically release expired unpaid order reservations.
 */
export const releaseExpiredOrderReservations = async ({ limit = 50 } = {}) => {
  const now = new Date();
  const candidates = await Order.find({
    status: { $in: ["pending_payment", "pending"] },
    stockReserved: true,
    reservationExpiresAt: { $lte: now },
  })
    .sort({ reservationExpiresAt: 1 })
    .limit(limit);

  let expiredCount = 0;

  for (const candidate of candidates) {
    // Safety check: if a paid/authorized payment exists for this order, do not expire it
    const paidPayment = await Payment.findOne({
      order: candidate._id,
      status: { $in: ["paid", "partially_refunded", "refunded"] },
    });
    if (paidPayment) {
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
    });

    expiredCount += 1;
  }

  if (expiredCount > 0) {
    logger.info("Released expired order reservations", { expiredCount });
  }

  return { expiredCount };
};

let expiryTimer = null;

export const startReservationExpiryWorker = ({
  intervalMs = Number(process.env.ORDER_EXPIRY_CHECK_MS || 60 * 1000),
} = {}) => {
  if (expiryTimer || process.env.NODE_ENV === "test") return expiryTimer;

  expiryTimer = setInterval(() => {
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
