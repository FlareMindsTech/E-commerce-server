import Payment from "../Models/Payment.js";
import Order from "../Models/Order.js";
import WebhookEvent from "../Models/WebhookEvent.js";
import razorpayInstance from "../Utils/razorpay.js";
import crypto from "crypto";
import { confirmOrderPayment, refundOrderPayment } from "./Order.js";
import { restoreOrderItemsInventory, releaseReservedCouponsForOrder } from "../Utils/reservationExpiry.js";
import { enqueueEmail } from "../Utils/sendEmail.js";
import { logger } from "../Utils/logger.js";
import {
  isValidObjectId,
  asNonEmptyString,
  parsePagination,
  handleControllerError,
} from "../Utils/validation.js";

const ALLOWED_METHODS = ["UPI", "Card", "Wallet", "NetBanking", "Cash"];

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

    if (order.reservationExpiresAt && new Date(order.reservationExpiresAt) <= new Date()) {
      if (order.stockReserved && !order.stockReleasedAt) {
        await restoreOrderItemsInventory(order, {
          type: "ORDER_RELEASED",
          reason: "Order reservation expired before payment creation",
          couponStatus: "expired",
        });
        order.status = "expired";
        order.stockReserved = false;
        order.stockReleasedAt = new Date();
        await order.save();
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

    if (payment.order) {
      const confirmationResult = await confirmOrderPayment(payment.order._id, {
        changedBy: req.user._id,
      });
      if (!confirmationResult.success) {
        return res
          .status(confirmationResult.statusCode || 500)
          .json({ message: confirmationResult.message });
      }
    }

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

    const refund = await razorpayInstance.payments.refund(paymentId, {
      amount: Math.round(requestedAmount * 100),
    });

    const newRefundedTotal = Number(
      ((payment.refundedAmount || 0) + requestedAmount).toFixed(2)
    );
    const isFullRefund = newRefundedTotal >= payment.amount - 0.005;
    payment.refundedAmount = newRefundedTotal;
    payment.refundId = refund?.id || payment.refundId;
    payment.status = isFullRefund ? "refunded" : "partially_refunded";
    payment.refunds.push({
      refundId: refund?.id || null,
      amount: requestedAmount,
      reason: asNonEmptyString(req.body?.reason) || "Admin payment refund",
      createdBy: req.user._id,
    });
    await payment.save();

    res.json({ message: "Refund processed and email sent", refund, payment });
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

      const updated = await Payment.findOneAndUpdate(
        { _id: payment._id, processedWebhookEvents: { $ne: eventKey } },
        {
          $set: {
            status: "paid",
            capturedAt: new Date(),
            razorpayPaymentId: entity.id,
          },
          $addToSet: { processedWebhookEvents: eventKey },
        },
        { new: true }
      );

      if (updated && payment.order && !["confirmed", "processing", "shipped", "delivered"].includes(payment.order.status)) {
        await confirmOrderPayment(payment.order._id);
      }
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
        await restoreOrderItemsInventory(orderDoc, {
          type: "ORDER_RELEASED",
          reason: "Payment failed after reservation expiry",
          couponStatus: "released",
        });
        orderDoc.status = "cancelled";
        orderDoc.stockReserved = false;
        orderDoc.stockReleasedAt = now;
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
    } else if (event === "payment.refunded" || event === "refund.processed") {
      // Determine delta refund amount cleanly (supports partial & full refunds)
      const webhookRefundPaise =
        refundEntity?.amount ?? entity.amount_refunded ?? Math.round(payment.amount * 100);
      const webhookRefundRupees = Number((Number(webhookRefundPaise) / 100).toFixed(2));
      const deltaAmount = refundEntity?.amount
        ? webhookRefundRupees
        : Math.max(0, Number((webhookRefundRupees - (payment.refundedAmount || 0)).toFixed(2)));

      await Payment.findOneAndUpdate(
        { _id: payment._id, processedWebhookEvents: { $ne: eventKey } },
        { $addToSet: { processedWebhookEvents: eventKey } }
      );

      if (payment.order && deltaAmount > 0) {
        await refundOrderPayment(payment.order._id, deltaAmount, {
          skipGateway: true,
          reason: `Webhook ${event}`,
        });
      }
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
