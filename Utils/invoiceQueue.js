import fs from "fs";
import mongoose from "mongoose";
import Order from "../Models/Order.js";
import { generateInvoicePDF } from "./generateInvoice.js";
import { sendEmail } from "./sendEmail.js";
import { logger } from "./logger.js";

/**
 * Dispatch invoice generation + email asynchronously after order confirmation.
 * Tracks delivery status directly on the Order document without blocking payment API responses.
 */
export const dispatchOrderInvoice = async (orderId, { requestId = null } = {}) => {
  if (!orderId) return { status: "skipped" };

  let invoicePath = null;
  try {
    const order = await Order.findById(orderId)
      .populate("user", "email firstName lastName")
      .populate("address")
      .populate({
        path: "orderItems",
        populate: { path: "product", select: "name price" },
      });

    if (!order) {
      logger.warn("Invoice dispatch skipped: order not found", { orderId, requestId });
      return { status: "skipped" };
    }

    if (order.invoiceStatus === "sent") {
      return { status: "already_sent" };
    }

    if (!order.user?.email) {
      await Order.findByIdAndUpdate(orderId, {
        invoiceStatus: "failed",
        invoiceError: "Customer email missing",
        $inc: { invoiceAttempts: 1 },
      });
      return { status: "failed", reason: "missing_email" };
    }

    await Order.findByIdAndUpdate(orderId, {
      $inc: { invoiceAttempts: 1 },
    });

    const invoiceOrder = typeof order.toObject === "function" ? order.toObject() : { ...order };
    if (!invoiceOrder.address && invoiceOrder.shippingAddress) {
      invoiceOrder.address = invoiceOrder.shippingAddress;
    }

    invoicePath = await generateInvoicePDF(invoiceOrder);

    const userName =
      `${order.user.firstName || ""} ${order.user.lastName || ""}`.trim() || "Customer";
    const effectiveAddress = invoiceOrder.address || {};

    const html = `
      <div style="font-family: Arial; padding: 20px;">
        <h2 style="color: #4CAF50;">Order Confirmed ✅</h2>
        <p>Hello <b>${userName}</b>,</p>
        <p>Your payment has been confirmed and your invoice is attached.</p>
        <p><b>Order ID:</b> ${order._id}</p>
        <p><b>Total:</b> ₹${order.total_amount}</p>
        <br/>
        <p><b>Delivery Address:</b><br/>
          ${effectiveAddress.street || ""}, ${effectiveAddress.city || ""}, ${effectiveAddress.state || ""} - ${effectiveAddress.pincode || ""}<br/>
          ${effectiveAddress.phone || ""}
        </p>
      </div>
    `;

    await sendEmail(
      order.user.email,
      `Your Order #${order._id} is Confirmed`,
      `Hi ${userName}, your payment is confirmed. Invoice attached.`,
      html,
      invoicePath
    );

    await Order.findByIdAndUpdate(orderId, {
      invoiceStatus: "sent",
      invoiceError: "",
      invoiceSentAt: new Date(),
    });
    return { status: "sent" };
  } catch (err) {
    logger.error("Async invoice dispatch failed", {
      orderId: String(orderId),
      requestId,
      error: err?.message,
    });
    await Order.findByIdAndUpdate(orderId, {
      invoiceStatus: "failed",
      invoiceError: String(err?.message || "Invoice dispatch failed").slice(0, 500),
    }).catch(() => {});
    return { status: "failed", error: err?.message };
  } finally {
    if (invoicePath) {
      await fs.promises.unlink(invoicePath).catch((err) => {
        if (err?.code !== "ENOENT") {
          logger.warn("Failed to remove temporary invoice PDF", {
            invoicePath,
            error: err?.message,
          });
        }
      });
    }
  }
};

const MAX_CONCURRENT_INVOICES = Math.max(
  1,
  Number(process.env.INVOICE_QUEUE_CONCURRENCY || 2)
);
const pendingInvoiceJobs = [];
const queuedOrderIds = new Set();
let activeInvoiceJobs = 0;

export const getInvoiceQueueStats = () => ({
  active: activeInvoiceJobs,
  pending: pendingInvoiceJobs.length,
  concurrency: MAX_CONCURRENT_INVOICES,
});

const drainInvoiceQueue = () => {
  while (activeInvoiceJobs < MAX_CONCURRENT_INVOICES && pendingInvoiceJobs.length > 0) {
    const job = pendingInvoiceJobs.shift();
    activeInvoiceJobs += 1;

    setImmediate(() => {
      dispatchOrderInvoice(job.orderId, { requestId: job.requestId })
        .catch((err) => {
          logger.error("Unhandled invoice queue error", {
            orderId: job.key,
            requestId: job.requestId,
            error: err?.message,
          });
        })
        .finally(() => {
          queuedOrderIds.delete(job.key);
          activeInvoiceJobs -= 1;
          drainInvoiceQueue();
        });
    });
  }
};

export const enqueueOrderInvoice = (orderId, { requestId = null } = {}) => {
  if (!orderId || mongoose.connection.readyState !== 1) {
    return;
  }
  const key = String(orderId);
  if (queuedOrderIds.has(key)) {
    return;
  }
  queuedOrderIds.add(key);
  pendingInvoiceJobs.push({ key, orderId, requestId });
  drainInvoiceQueue();
};
