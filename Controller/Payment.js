import Payment from "../Models/Payment.js";
import Order from "../Models/Order.js";
import WebhookEvent from "../Models/WebhookEvent.js";
import razorpayInstance from "../Utils/razorpay.js";
import crypto from "crypto";
import { confirmOrderPayment, refundOrderPayment, undoFailedRefund } from "./Order.js";
import {
  releaseOrderStockOnce,
  releaseReservedCouponsForOrder,
  restoreOrderItemsInventory,
} from "../Utils/reservationExpiry.js";
import { enqueueEmail } from "../Utils/sendEmail.js";
import { logger } from "../Utils/logger.js";
import { notifyAdmins } from "../Utils/notifyAdmins.js";
import { notifyPaymentEvent } from "../Services/notifications/notificationService.js";
import { claimRefundLock, releaseRefundLock } from "../Utils/refundLock.js";
import { syncOrderPayments } from "../Utils/gatewayPayment.js";
import {
  isValidObjectId,
  asNonEmptyString,
  parsePagination,
  handleControllerError,
} from "../Utils/validation.js";

const ALLOWED_METHODS = ["UPI", "Card", "Wallet", "NetBanking", "Cash"];

// Refund a payment that no live order is using (order deleted, or the order was already paid by another attempt)
const refundUnusedPayment = async (paymentId, { amount = null, changedBy = null, reason }) => {
  const payment = await claimRefundLock(paymentId);
  if (!payment) {
    return { success: false, statusCode: 409, message: "A refund for this payment is already in progress" };
  }
  try {
    if (!["paid", "partially_refunded"].includes(payment.status)) {
      return { success: payment.status === "refunded", statusCode: 400, message: `Payment is ${payment.status}`, payment };
    }
    const remaining = Number(
      Math.max(0, payment.amount - (payment.refundedAmount || 0)).toFixed(2)
    );
    const refundAmount = amount === null ? remaining : Math.min(amount, remaining);
    const refund = await razorpayInstance.payments.refund(payment.razorpayPaymentId, {
      amount: Math.round(refundAmount * 100),
    });
    const total = Number(((payment.refundedAmount || 0) + refundAmount).toFixed(2));
    const updated = await Payment.findByIdAndUpdate(
      payment._id,
      {
        $set: {
          refundedAmount: total,
          status: total >= payment.amount - 0.005 ? "refunded" : "partially_refunded",
          ...(refund?.id ? { refundId: refund.id } : {}),
        },
        $push: {
          refunds: {
            refundId: refund?.id || null,
            amount: refundAmount,
            reason,
            createdBy: changedBy,
            createdAt: new Date(),
          },
        },
      },
      { new: true }
    );
    return { success: true, refund, payment: updated };
  } catch (error) {
    const message = error?.error?.description || error?.message || "Refund failed";
    await notifyPaymentEvent({
      action: "refund_failed",
      paymentId: payment._id,
      amount: payment.amount,
      reason: message,
      eventIdSuffix: String(Date.now()),
    });
    logger.error("Refund of unused payment failed", { paymentId: String(paymentId), error: message });
    return { success: false, statusCode: 502, message };
  } finally {
    await releaseRefundLock(payment._id).catch(() => {});
  }
};

/**
 * Money has been captured: confirm the order it belongs to, or give the money back when the
 * order can no longer be fulfilled. Safe to call again for the same payment.
 * outcome: "confirmed" | "refunded" | "refund_pending" | "refund_failed" | "error"
 */
const settleCapturedPayment = async (payment, { changedBy = null } = {}) => {
  const orderId = payment.order?._id || payment.order || null;
  const order = orderId ? await Order.findById(orderId).populate("payment") : null;
  const linked = order?.payment || null;
  const isLinked = Boolean(linked) && String(linked._id || linked) === String(payment._id);

  let refundResult;
  let why;
  if (!order) {
    why = "the order no longer exists";
    refundResult = await refundUnusedPayment(payment._id, { changedBy, reason: `Refunded: ${why}` });
  } else if (linked && !isLinked && ["paid", "partially_refunded", "refunded"].includes(linked.status)) {
    why = "the order was already paid by another attempt";
    refundResult = await refundUnusedPayment(payment._id, { changedBy, reason: `Refunded: ${why}` });
  } else {
    if (!isLinked) {
      // An earlier attempt was the one that succeeded: later refunds must act on this payment
      await Order.updateOne({ _id: order._id }, { $set: { payment: payment._id } });
    }
    const confirmation = await confirmOrderPayment(order._id, { changedBy });
    if (confirmation.success) return { outcome: "confirmed" };

    const latest = await Order.findById(order._id);
    if (!["expired", "cancelled"].includes(latest?.status)) {
      return { outcome: "error", statusCode: confirmation.statusCode, message: confirmation.message };
    }
    why = `the order was already ${latest.status}`;
    refundResult = await refundOrderPayment(order._id, null, {
      changedBy,
      reason: `Refunded: payment arrived when ${why}`,
    });
  }

  if (!refundResult.success && refundResult.statusCode === 409) {
    return { outcome: "refund_pending" };
  }

  const ref = orderId ? `order ${orderId}` : "a deleted order";
  const alert = refundResult.success
    ? {
        subject: "Late payment refunded",
        text: `Rs. ${payment.amount} was paid for ${ref}, but ${why}. The refund has been started. Razorpay payment: ${payment.razorpayPaymentId}.`,
      }
    : {
        subject: "ACTION NEEDED: payment taken without an order",
        text: `Rs. ${payment.amount} was paid for ${ref}, but ${why}, and the automatic refund failed (${refundResult.message}). Refund it in Razorpay. Payment: ${payment.razorpayPaymentId}.`,
      };
  logger[refundResult.success ? "warn" : "error"]("captured_payment_not_fulfillable", {
    orderId: String(orderId || ""),
    paymentId: String(payment._id),
    refunded: refundResult.success,
  });
  notifyAdmins({ ...alert, meta: { orderId: String(orderId || "") } });
  return { outcome: refundResult.success ? "refunded" : "refund_failed" };
};

// The customer has paid, but the order does not show it yet
export const UNRESOLVED_ORDER_STATUSES = ["pending_payment", "pending", "expired", "cancelled"];

/** Settle a payment found by asking Razorpay, and tell the admin about it like any other payment. */
export const settleReceivedPayment = async (payment, { changedBy = null } = {}) => {
  const settled = await settleCapturedPayment(payment, { changedBy });
  if (settled.outcome === "confirmed") {
    await notifyPaymentEvent({
      action: "success",
      orderId: payment.order?._id || payment.order,
      paymentId: payment._id,
      amount: payment.amount,
      eventIdSuffix: payment.razorpayPaymentId || String(payment._id),
    });
  }
  return settled;
};

/**
 * The payment window was closed or the page lost its connection: ask Razorpay whether the money
 * arrived, and confirm (or refund) the order straight away if it did.
 */
export const checkOrderPayment = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.orderId)) {
      return res.status(400).json({ success: false, message: "Invalid order ID" });
    }
    const order = await Order.findById(req.params.orderId);
    if (!order) return res.status(404).json({ success: false, message: "Order not found" });
    if (String(order.user?._id || order.user || "") !== String(req.user.id)) {
      return res.status(403).json({ success: false, message: "Access denied for this order" });
    }

    let paymentState = "paid";
    let orderStatus = order.status;
    if (UNRESOLVED_ORDER_STATUSES.includes(order.status)) {
      const gateway = await syncOrderPayments(order._id);
      paymentState = gateway.state;
      if (gateway.state === "paid") {
        await settleReceivedPayment(gateway.payment, { changedBy: req.user._id });
      }
      orderStatus = (await Order.findById(order._id))?.status || order.status;
    }
    if (orderStatus === "refunded") paymentState = "refunded";

    res.json({ success: true, orderId: order._id, paymentState, orderStatus });
  } catch (error) {
    return handleControllerError(res, error, "Check Payment Error");
  }
};

const sendUnfulfilledPayment = (res, settled) => {
  if (settled.outcome === "error") {
    return res.status(settled.statusCode || 500).json({ message: settled.message });
  }
  return res.status(409).json({
    success: false,
    code: settled.outcome === "refund_failed" ? "PAYMENT_REFUND_REQUIRED" : "PAYMENT_REFUNDED",
    message:
      settled.outcome === "refund_failed"
        ? "We received your payment, but this order had already closed. Our team has been told and will refund you."
        : "We received your payment, but this order had already closed. A full refund has been started.",
  });
};

// Create Razorpay Payment (linked to Order, owner or admin only)
export const createPayment = async (req, res) => {
  try {
    const { orderId, method = "UPI" } = req.body || {};

    if (!isValidObjectId(String(orderId || ""))) {
      return res.status(400).json({ message: "Valid orderId is required" });
    } 

    if (!ALLOWED_METHODS.includes(method)) {
      return res.status(400).json({ message: "Invalid payment method" });
    }

    const order = await Order.findById(orderId).populate("payment");
    if (!order) return res.status(404).json({ message: "Order not found" });

    const callerRole = (req.user.role || "").toLowerCase();
    const isAdmin = callerRole === "admin" || callerRole === "super admin";
    const orderOwnerId = String(order.user?._id || order.user || "");
    if (!isAdmin && orderOwnerId !== String(req.user.id || req.user._id || "")) {
      return res.status(403).json({ message: "Access denied for this order" });
    }

    if (
      [
        "cancelled",
        "expired",
        "refunded",
        "partially_refunded",
        "confirmed",
        "processing",
        "shipped",
        "delivered",
        "returned",
      ].includes(order.status)
    ) {
      return res.status(400).json({ message: `Cannot initiate payment for ${order.status} order` });
    }

    // An earlier attempt may have taken the money: never open a second payment on top of it
    if (order.payment) {
      const gateway = await syncOrderPayments(order._id);
      if (gateway.state === "paid") {
        const settled = await settleReceivedPayment(gateway.payment, { changedBy: req.user._id });
        if (settled.outcome !== "confirmed") return sendUnfulfilledPayment(res, settled);
        return res.status(409).json({
          success: false,
          code: "ALREADY_PAID",
          message: "Your earlier payment was received and this order is confirmed.",
        });
      }
      if (gateway.state === "authorized") {
        return res.status(409).json({
          success: false,
          code: "PAYMENT_IN_PROGRESS",
          message: "Your earlier payment is still being processed. Please wait a few minutes before paying again.",
        });
      }
    }

    if (order.reservationExpiresAt && new Date(order.reservationExpiresAt) <= new Date()) {
      const now = new Date();
      // Claimed in one step, so the expiry worker cannot put the same stock back as well
      const expired = await Order.findOneAndUpdate(
        { _id: order._id, status: { $in: ["pending_payment", "pending"] }, stockReserved: true },
        {
          $set: { status: "expired", stockReserved: false, stockReleasedAt: now, reservationExpiresAt: null },
          $push: {
            statusHistory: {
              status: "expired",
              shipmentStatus: order.shipmentStatus,
              note: "Order reservation expired before payment",
              timestamp: now,
            },
          },
        },
        { new: true }
      );
      if (expired) {
        await restoreOrderItemsInventory(expired, {
          type: "ORDER_RELEASED",
          reason: "Order reservation expired before payment creation",
          couponStatus: "expired",
        });
      }
      return res.status(400).json({
        message: "Order payment reservation has expired. Please checkout again.",
        code: "RESERVATION_EXPIRED",
      });
    }

    if (["paid", "partially_refunded", "refunded"].includes(order.payment?.status)) {
      return res.status(400).json({ message: "Payment already completed for this order." });
    }

    if (!Number.isFinite(order.total_amount) || order.total_amount <= 0) {
      return res.status(400).json({ message: "Order amount must be greater than zero" });
    }

    const amountInPaise = Math.round(order.total_amount * 100);

    // Create Razorpay order using authoritative server order.total_amount
    let razorpayOrder;
    try {
      razorpayOrder = await razorpayInstance.orders.create({
        amount: amountInPaise,
        currency: "INR",
        receipt: `order_rcpt_${order._id}`,
        payment_capture: 1,
      });
    } catch (rzpErr) {
      const rzpStatus = Number(rzpErr?.statusCode || 0);
      const rzpDesc = rzpErr?.error?.description || rzpErr?.message || "Razorpay order creation failed";
      logger.error("razorpay_order_create_failed", {
        orderId: String(order._id),
        amountInPaise,
        statusCode: rzpStatus || undefined,
        rzpCode: rzpErr?.error?.code || undefined,
        description: String(rzpDesc).slice(0, 200),
      });
      await notifyPaymentEvent({
        action: "failed",
        orderId: order._id,
        amount: order.total_amount,
        reason: rzpDesc,
        eventIdSuffix: `create-${Date.now()}`,
      });
      return res.status(rzpStatus === 400 ? 400 : 502).json({
        success: false,
        message: rzpStatus === 400 ? rzpDesc : "Payment gateway temporarily unavailable. Please try again.",
        code: "PAYMENT_GATEWAY_ERROR",
      });
    }

    // Mark previous uncompleted payment attempts as cancelled rather than deleting audit trail
    if (order.payment && ["created", "failed"].includes(order.payment.status)) {
      await Payment.findByIdAndUpdate(order.payment._id, { status: "cancelled" });
    }

    const payment = await Payment.create({
      order: order._id,
      amount: order.total_amount,
      currency: "INR",
      method,
      status: "created",
      razorpayOrderId: razorpayOrder.id,
    });

    order.payment = payment._id;
    await order.save();

    res.status(201).json({
      message: "Payment created. Complete payment to confirm order.",
      payment,
      razorpayOrder,
      razorpayKeyId: process.env.RAZORPAY_KEY_ID || undefined,
    });
  } catch (error) {
    return handleControllerError(res, error, "Create Payment Error");
  }
};

// Verify Razorpay Payment (Idempotent + Ownership Checked + Gateway Amount/Currency Verification + Constant-Time Signature Check)
export const verifyRazorpayPayment = async (req, res) => {
  try {
    const razorpay_order_id = asNonEmptyString(req.body?.razorpay_order_id);
    const razorpay_payment_id = asNonEmptyString(req.body?.razorpay_payment_id);
    const razorpay_signature = asNonEmptyString(req.body?.razorpay_signature);

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ message: "Missing Razorpay verification parameters" });
    }

    const existingPayment = await Payment.findOne({
      razorpayOrderId: razorpay_order_id,
    }).populate("order");

    if (!existingPayment) {
      return res.status(404).json({ message: "Payment not found" });
    }

    const callerRole = (req.user.role || "").toLowerCase();
    const isAdmin = callerRole === "admin" || callerRole === "super admin";
    if (
      !isAdmin &&
      existingPayment.order?.user?.toString() !== req.user.id.toString()
    ) {
      return res.status(403).json({ message: "Access denied for this payment" });
    }

    const isValidSignature = existingPayment.verifyRazorpaySignature(
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      process.env.RAZORPAY_KEY_SECRET
    );

    if (!isValidSignature) {
      return res.status(400).json({ message: "Invalid payment signature" });
    }

    // Idempotent check: if already paid, return success without re-confirming or re-emailing
    if (["paid", "partially_refunded", "refunded"].includes(existingPayment.status)) {
      const orderStatus = existingPayment.order?.status;
      if (existingPayment.status === "refunded") {
        return sendUnfulfilledPayment(res, { outcome: "refunded" });
      }
      // Paid earlier but never settled (for example the server stopped in between): finish the job now
      if (["pending_payment", "pending", "expired", "cancelled"].includes(orderStatus)) {
        const settled = await settleCapturedPayment(existingPayment, { changedBy: req.user._id });
        if (settled.outcome !== "confirmed") return sendUnfulfilledPayment(res, settled);
      }
      return res.json({
        message: "Payment already verified and order confirmed",
        payment: existingPayment,
        duplicate: true,
      });
    }

    // Verify authoritative amount, currency & capture state with Razorpay API when available
    let gatewayPayment = null;
    if (typeof razorpayInstance?.payments?.fetch === "function") {
      try {
        gatewayPayment = await razorpayInstance.payments.fetch(razorpay_payment_id);
      } catch (fetchErr) {
        logger.error("Razorpay payment fetch verification failed", {
          razorpayOrderId: razorpay_order_id,
          razorpayPaymentId: razorpay_payment_id,
          error: fetchErr?.message,
        });
        return res.status(502).json({
          message: "Unable to verify payment status with gateway",
          code: "GATEWAY_VERIFY_FAILED",
        });
      }

      if (gatewayPayment) {
        if (gatewayPayment.order_id && gatewayPayment.order_id !== razorpay_order_id) {
          return res.status(400).json({ message: "Razorpay order ID mismatch" });
        }
        const expectedPaise = Math.round(Number(existingPayment.amount) * 100);
        if (
          gatewayPayment.amount !== undefined &&
          Number(gatewayPayment.amount) !== expectedPaise
        ) {
          return res.status(400).json({ message: "Payment amount mismatch" });
        }
        if (
          gatewayPayment.currency &&
          String(gatewayPayment.currency).toUpperCase() !==
            String(existingPayment.currency || "INR").toUpperCase()
        ) {
          return res.status(400).json({ message: "Payment currency mismatch" });
        }
        if (
          gatewayPayment.status &&
          !["captured", "authorized"].includes(String(gatewayPayment.status).toLowerCase())
        ) {
          return res.status(400).json({
            message: `Payment status "${gatewayPayment.status}" is not captured or authorized`,
          });
        }
      }
    }

    const isAuthorizedOnly =
      gatewayPayment && String(gatewayPayment.status).toLowerCase() === "authorized";

    if (isAuthorizedOnly) {
      const authorizedPayment = await Payment.findOneAndUpdate(
        { _id: existingPayment._id, status: { $in: ["created", "failed"] } },
        {
          status: "authorized",
          razorpayPaymentId: razorpay_payment_id,
          razorpaySignature: razorpay_signature,
        },
        { new: true }
      ).populate("order");

      await notifyPaymentEvent({
        action: "pending",
        orderId: existingPayment.order?._id || existingPayment.order,
        paymentId: existingPayment._id,
        amount: existingPayment.amount,
        eventIdSuffix: razorpay_payment_id,
      });

      return res.json({
        message: "Payment authorized and awaiting capture",
        payment: authorizedPayment || existingPayment,
        authorizedOnly: true,
      });
    }

    // Atomic state transition prevents double confirmation under concurrent verify/webhook
    const payment = await Payment.findOneAndUpdate(
      { _id: existingPayment._id, status: { $nin: ["paid", "partially_refunded", "refunded"] } },
      {
        status: "paid",
        capturedAt: new Date(),
        razorpayPaymentId: razorpay_payment_id,
        razorpaySignature: razorpay_signature,
      },
      { new: true }
    ).populate("order");

    if (!payment) {
      const current = await Payment.findById(existingPayment._id).populate("order");
      return res.json({
        message: "Payment already verified and order confirmed",
        payment: current,
        duplicate: true,
      });
    }

    const settled = await settleCapturedPayment(payment, { changedBy: req.user._id });
    if (settled.outcome !== "confirmed") return sendUnfulfilledPayment(res, settled);

    await notifyPaymentEvent({
      action: "success",
      orderId: payment.order?._id || payment.order,
      paymentId: payment._id,
      amount: payment.amount,
      eventIdSuffix: razorpay_payment_id,
    });

    res.json({ message: "Payment verified and order confirmed", payment });
  } catch (error) {
    return handleControllerError(res, error, "Verify Payment Error");
  }
};

// Refund Payment (Admin only, supports cumulative partial & full refunds)
export const refundPayment = async (req, res) => {
  try {
    const paymentId = asNonEmptyString(req.body?.paymentId);
    if (!paymentId) {
      return res.status(400).json({ message: "Razorpay paymentId is required" });
    }

    const payment = await Payment.findOne({ razorpayPaymentId: paymentId }).populate("order");
    if (!payment) return res.status(404).json({ message: "Payment not found" });

    if (!["paid", "partially_refunded"].includes(payment.status)) {
      return res.status(400).json({
        message: `Cannot refund payment with status "${payment.status}"`,
      });
    }

    const remainingRefundable = Number(
      Math.max(0, payment.amount - (payment.refundedAmount || 0)).toFixed(2)
    );
    const requestedAmount =
      req.body?.amount !== undefined && req.body?.amount !== null
        ? Number(req.body.amount)
        : remainingRefundable;

    if (
      !Number.isFinite(requestedAmount) ||
      requestedAmount <= 0 ||
      requestedAmount > remainingRefundable + 0.005
    ) {
      return res.status(400).json({
        message: `Refund amount must be between 0 and ${remainingRefundable}`,
      });
    }

    if (payment.order) {
      const orderRefundResult = await refundOrderPayment(
        payment.order._id || payment.order,
        requestedAmount,
        {
          changedBy: req.user._id,
          reason: asNonEmptyString(req.body?.reason) || "Admin payment refund",
        }
      );
      if (!orderRefundResult.success) {
        return res
          .status(orderRefundResult.statusCode || 500)
          .json({ message: orderRefundResult.message });
      }
      const refreshedPayment = await Payment.findById(payment._id);
      return res.json({
        message: orderRefundResult.message,
        partial: orderRefundResult.partial,
        payment: refreshedPayment,
        order: orderRefundResult.order,
      });
    }

    const result = await refundUnusedPayment(payment._id, {
      amount: requestedAmount,
      changedBy: req.user._id,
      reason: asNonEmptyString(req.body?.reason) || "Admin payment refund",
    });
    if (!result.success) {
      return res.status(result.statusCode || 500).json({ message: result.message });
    }
    res.json({ message: "Refund processed", refund: result.refund, payment: result.payment });
  } catch (error) {
    return handleControllerError(res, error, "Refund Payment Error");
  }
};

// Razorpay Webhook (raw body HMAC verification + WebhookEvent unique deduplication + full event lifecycle)
export const razorpayWebhook = async (req, res) => {
  let webhookRecord = null;
  try {
    const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (!secret || secret === "your_webhook_secret") {
      return res.status(500).json({ message: "Webhook secret is not configured" });
    }

    const rawBuffer = Buffer.isBuffer(req.body) ? req.body : req.rawBody;
    if (!rawBuffer || !rawBuffer.length) {
      return res.status(400).json({ message: "Missing raw webhook payload" });
    }

    const signature = req.headers["x-razorpay-signature"];
    if (typeof signature !== "string" || !signature) {
      return res.status(400).json({ message: "Missing webhook signature" });
    }

    const digest = crypto.createHmac("sha256", secret).update(rawBuffer).digest("hex");
    const expectedBuf = Buffer.from(digest, "utf8");
    const actualBuf = Buffer.from(signature, "utf8");

    if (
      expectedBuf.length !== actualBuf.length ||
      !crypto.timingSafeEqual(expectedBuf, actualBuf)
    ) {
      return res.status(400).json({ message: "Invalid webhook signature" });
    }

    const webhookData = JSON.parse(rawBuffer.toString("utf8"));
    const { event, payload } = webhookData;
    const entity = payload?.payment?.entity;
    const refundEntity = payload?.refund?.entity;

    if (!event || !entity || (!entity.id && !entity.order_id)) {
      return res.status(400).json({ message: "Invalid webhook payload entity" });
    }

    const eventKey =
      asNonEmptyString(req.headers["x-razorpay-event-id"]) ||
      `${event}:${refundEntity?.id || entity.id}`;

    // Atomic idempotent event claiming via WebhookEvent unique index:
    // prevents duplicate concurrent execution when an event is already "processing", "processed", or "ignored".
    const staleProcessingBefore = new Date(
      Date.now() - Number(process.env.WEBHOOK_PROCESSING_STALE_MS || 5 * 60 * 1000)
    );
    try {
      webhookRecord = await WebhookEvent.create({
        eventId: eventKey,
        eventType: event,
        paymentId: entity.id || null,
        status: "processing",
      });
    } catch (createErr) {
      if (createErr?.code !== 11000) {
        throw createErr;
      }

      const reclaimed = await WebhookEvent.findOneAndUpdate(
        {
          eventId: eventKey,
          $or: [
            { status: "failed" },
            { status: "processing", updatedAt: { $lte: staleProcessingBefore } },
          ],
        },
        {
          $set: {
            status: "processing",
            eventType: event,
            paymentId: entity.id || null,
            error: null,
          },
        },
        { new: true }
      );

      if (!reclaimed) {
        return res.json({ received: true, duplicate: true });
      }
      webhookRecord = reclaimed;
    }

    const lookupOr = [];
    if (entity.id) lookupOr.push({ razorpayPaymentId: entity.id });
    if (entity.order_id) lookupOr.push({ razorpayOrderId: entity.order_id });

    const payment = await Payment.findOne({ $or: lookupOr }).populate({
      path: "order",
      populate: { path: "user", select: "firstName lastName email" },
    });

    if (!payment) {
      if (webhookRecord) {
        await WebhookEvent.findByIdAndUpdate(webhookRecord._id, {
          status: "failed",
          error: "Payment record not found",
        }).catch(() => {});
      }
      return res.status(404).json({ message: "Payment not found" });
    }

    if (payment.processedWebhookEvents?.includes(eventKey)) {
      if (webhookRecord) {
        await WebhookEvent.findByIdAndUpdate(webhookRecord._id, {
          status: "processed",
          orderId: payment.order?._id || null,
          processedAt: new Date(),
        }).catch(() => {});
      }
      return res.json({ received: true, duplicate: true });
    }

    if (event === "payment.authorized") {
      await Payment.findOneAndUpdate(
        {
          _id: payment._id,
          status: { $in: ["created", "failed"] },
          processedWebhookEvents: { $ne: eventKey },
        },
        {
          $set: { status: "authorized", razorpayPaymentId: entity.id },
          $addToSet: { processedWebhookEvents: eventKey },
        }
      );
      await notifyPaymentEvent({
        action: "pending",
        orderId: payment.order?._id || payment.order,
        paymentId: payment._id,
        amount: payment.amount,
        eventIdSuffix: eventKey,
      });
    } else if (event === "payment.captured") {
      const expectedPaise = Math.round(Number(payment.amount) * 100);
      if (entity.amount !== undefined && Number(entity.amount) !== expectedPaise) {
        throw new Error("Webhook captured amount mismatch");
      }
      if (
        entity.currency &&
        String(entity.currency).toUpperCase() !== String(payment.currency || "INR").toUpperCase()
      ) {
        throw new Error("Webhook captured currency mismatch");
      }

      // A late "captured" event must not turn a refunded payment back into a paid one
      const updated = await Payment.findOneAndUpdate(
        { _id: payment._id, status: { $nin: ["partially_refunded", "refunded"] } },
        {
          $set: {
            status: "paid",
            capturedAt: payment.capturedAt || new Date(),
            razorpayPaymentId: entity.id,
          },
        },
        { new: true }
      );

      if (updated) {
        const settled = await settleCapturedPayment(updated);
        if (!["confirmed", "refunded"].includes(settled.outcome)) {
          // Answer with an error so Razorpay sends the event again
          throw new Error(`Captured payment not settled: ${settled.message || settled.outcome}`);
        }
        if (settled.outcome === "confirmed") {
          await notifyPaymentEvent({
            action: "success",
            orderId: payment.order?._id || payment.order,
            paymentId: payment._id,
            amount: payment.amount,
            eventIdSuffix: entity.id || eventKey,
          });
        }
      }
      await Payment.findByIdAndUpdate(payment._id, {
        $addToSet: { processedWebhookEvents: eventKey },
      });
    } else if (event === "payment.failed") {
      await Payment.findOneAndUpdate(
        {
          _id: payment._id,
          status: { $in: ["created", "authorized"] },
          processedWebhookEvents: { $ne: eventKey },
        },
        {
          $set: { status: "failed", razorpayPaymentId: entity.id },
          $addToSet: { processedWebhookEvents: eventKey },
        }
      );

      await notifyPaymentEvent({
        action: "failed",
        orderId: payment.order?._id || payment.order,
        paymentId: payment._id,
        amount: payment.amount,
        reason: entity?.error_description || entity?.error_reason || "Payment failed at gateway",
        eventIdSuffix: entity.id || eventKey,
      });

      const now = new Date();
      const orderDoc = payment.order?._id ? await Order.findById(payment.order._id) : null;
      const hasValidReservationWindow = Boolean(
        orderDoc &&
          ["pending_payment", "pending"].includes(orderDoc.status) &&
          orderDoc.reservationExpiresAt &&
          new Date(orderDoc.reservationExpiresAt) > now
      );

      if (hasValidReservationWindow) {
        // Keep stock & coupon reserved until reservationExpiresAt so the customer can retry payment
        orderDoc.statusHistory.push({
          status: orderDoc.status,
          shipmentStatus: orderDoc.shipmentStatus,
          note: "Payment attempt failed; reservation retained for retry",
          timestamp: now,
        });
        await orderDoc.save();
      } else if (
        orderDoc &&
        ["pending_payment", "pending"].includes(orderDoc.status) &&
        orderDoc.stockReserved &&
        !orderDoc.stockReleasedAt
      ) {
        await releaseOrderStockOnce(orderDoc, {
          type: "ORDER_RELEASED",
          reason: "Payment failed after reservation expiry",
          couponStatus: "released",
        });
        orderDoc.status = "cancelled";
        orderDoc.cancelledAt = now;
        orderDoc.cancelReason = "Payment failed";
        orderDoc.statusHistory.push({
          status: "cancelled",
          shipmentStatus: orderDoc.shipmentStatus,
          note: "Payment failed; stock & coupon released",
          timestamp: now,
        });
        await orderDoc.save();
      } else if (payment.order?._id && !orderDoc?.status?.match(/^(confirmed|processing|shipped|delivered)$/)) {
        await releaseReservedCouponsForOrder(payment.order._id, {
          couponStatus: "released",
          reason: "Payment failed",
        });
      }

      if (payment.order?.user?.email) {
        const userName =
          `${payment.order.user.firstName || ""} ${payment.order.user.lastName || ""}`.trim() ||
          "Customer";
        enqueueEmail({
          to: payment.order.user.email,
          subject: `Payment Failed for Order #${payment.order._id}`,
          text: `Hi ${userName}, your payment of ₹${payment.amount} failed. Please try again.`,
          context: "Failed payment email",
          meta: { orderId: String(payment.order._id) },
        });
      }
    } else if (event === "refund.failed") {
      // The money never reached the customer, so our records must not say it did
      const undone = await undoFailedRefund(payment._id, refundEntity);
      if (!undone.success) throw new Error(`Failed refund not recorded: ${undone.message}`);
      await Payment.findByIdAndUpdate(payment._id, {
        $addToSet: { processedWebhookEvents: eventKey },
      });
    } else if (event === "payment.refunded" || event === "refund.processed") {
      // Determine delta refund amount cleanly (supports partial & full refunds)
      const webhookRefundPaise =
        refundEntity?.amount ?? entity.amount_refunded ?? Math.round(payment.amount * 100);
      const webhookRefundRupees = Number((Number(webhookRefundPaise) / 100).toFixed(2));
      const deltaAmount = refundEntity?.amount
        ? webhookRefundRupees
        : Math.max(0, Number((webhookRefundRupees - (payment.refundedAmount || 0)).toFixed(2)));

      if (payment.order && deltaAmount > 0) {
        const refundResult = await refundOrderPayment(payment.order._id, deltaAmount, {
          skipGateway: true,
          refundId: refundEntity?.id || null,
          paymentId: payment._id,
          reason: `Webhook ${event}`,
        });
        // 409: our own refund call is still saving. 5xx: temporary. Both are worth a retry from Razorpay.
        if (!refundResult.success && (refundResult.statusCode === 409 || refundResult.statusCode >= 500)) {
          throw new Error(`Refund event not recorded: ${refundResult.message}`);
        }
      }

      await Payment.findOneAndUpdate(
        { _id: payment._id, processedWebhookEvents: { $ne: eventKey } },
        { $addToSet: { processedWebhookEvents: eventKey } }
      );
    } else {
      // Safe handling of unknown webhook events
      await Payment.findOneAndUpdate(
        { _id: payment._id, processedWebhookEvents: { $ne: eventKey } },
        { $addToSet: { processedWebhookEvents: eventKey } }
      );
      if (webhookRecord) {
        await WebhookEvent.findByIdAndUpdate(webhookRecord._id, {
          status: "ignored",
          orderId: payment.order?._id || null,
          processedAt: new Date(),
        }).catch(() => {});
      }
      return res.json({ received: true, ignored: true });
    }

    if (webhookRecord) {
      await WebhookEvent.findByIdAndUpdate(webhookRecord._id, {
        status: "processed",
        orderId: payment.order?._id || null,
        processedAt: new Date(),
      }).catch(() => {});
    }

    res.json({ received: true });
  } catch (error) {
    if (webhookRecord) {
      await WebhookEvent.findByIdAndUpdate(webhookRecord._id, {
        status: "failed",
        error: String(error?.message || "Webhook error").slice(0, 500),
      }).catch(() => {});
    }
    return handleControllerError(res, error, "Webhook Error");
  }
};

// Get Payment by ID (Owner or Admin)
export const getPaymentById = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: "Invalid payment ID" });
    }

    const payment = await Payment.findById(req.params.id).populate("order");
    if (!payment) return res.status(404).json({ message: "Payment not found" });

    const callerRole = (req.user.role || "").toLowerCase();
    const isAdmin = callerRole === "admin" || callerRole === "super admin";
    if (!isAdmin && payment.order?.user?.toString() !== req.user.id.toString()) {
      return res.status(403).json({ message: "Access denied" });
    }

    res.json(payment);
  } catch (error) {
    return handleControllerError(res, error, "Get Payment Error");
  }
};

// Get All Payments (Admin / Super Admin only, bounded pagination)
export const getAllPayments = async (req, res) => {
  try {
    const { status } = req.query;
    const allowedStatuses = [
      "created",
      "authorized",
      "paid",
      "failed",
      "partially_refunded",
      "refunded",
      "cancelled",
    ];
    const query =
      typeof status === "string" && allowedStatuses.includes(status) ? { status } : {};

    const { page, limit, skip } = parsePagination(req.query, {
      defaultLimit: 20,
      maxLimit: 200,
    });

    const [payments, total] = await Promise.all([
      Payment.find(query)
        .populate("order")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit),
      Payment.countDocuments(query),
    ]);

    const totalPages = Math.max(1, Math.ceil(total / limit));

    res.json({
      success: true,
      page,
      limit,
      total,
      totalPages,
      pagination: { page, limit, total, totalPages },
      payments,
    });
  } catch (error) {
    return handleControllerError(res, error, "Get All Payments Error");
  }
};
