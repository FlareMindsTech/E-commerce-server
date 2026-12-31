import Order from "../Models/Order.js";
import OrderItem from "../Models/OrderItem.js";
import Payment from "../Models/Payment.js";
import Offer from "../Models/Offer.js";
import Address from "../Models/Address.js";
import Product from "../Models/Product.js";
import User from "../Models/User.js";
import CouponUsage from "../Models/CouponUsage.js";
import razorpayInstance, { isRazorpayConfigured } from "../Utils/razorpay.js";
import { snapshotDispatch } from "../Utils/dispatch.js";
import { enqueueEmail } from "../Utils/sendEmail.js";
import { enqueueOrderInvoice } from "../Utils/invoiceQueue.js";
import { withTransaction } from "../Utils/withTransaction.js";
import {
  allocateCouponDiscountAcrossLines,
  calculateCouponDiscount,
  calculateEligibleSubtotal,
  evaluateFreeShipping,
  getActivePricingSettings,
  getPricingConfig,
  isDynamicShippingActive,
  roundCurrency,
} from "../Utils/pricingConfig.js";
import { calculateCartCharges } from "../Utils/cartPricing.js";
import {
  recordInventoryTransaction,
  releaseOrderStockOnce,
  releaseExpiredOrderReservations,
  releaseReservedCouponsForOrder,
} from "../Utils/reservationExpiry.js";
import { logger } from "../Utils/logger.js";
import { notifyAdmins } from "../Utils/notifyAdmins.js";
import {
  checkAndNotifyStockTransition,
  notifyOrderEvent,
  notifyPaymentEvent,
  notifyShippingEvent,
} from "../Services/notifications/notificationService.js";
import { claimRefundLock, releaseRefundLock } from "../Utils/refundLock.js";
import { SETTLED_PAYMENT_STATUSES, syncOrderPayments } from "../Utils/gatewayPayment.js";
import {
  calculateDynamicShipping,
  cancelShiprocketShipment,
  enqueueShiprocketOrderSync,
  validateShippingQuote,
} from "../Services/shipping/ShiprocketService.js";
import {
  ShippingError,
  computeCartFingerprint,
  computeCartShippingMetrics,
} from "../Services/shipping/shippingUtils.js";
import {
  isValidObjectId,
  asNonEmptyString,
  resolveVariantOption,
  escapeRegex,
  parsePagination,
  handleControllerError,
} from "../Utils/validation.js";

const getDisplayName = (user) => {
  if (!user) return "Customer";
  if (user.name) return user.name;
  const combined = `${user.firstName || ""} ${user.lastName || ""}`.trim();
  return combined || "Customer";
};

const enrichOrderUsers = (orders) =>
  orders.map((order) => {
    const obj = typeof order.toObject === "function" ? order.toObject() : { ...order };
    if (obj.user && typeof obj.user === "object" && !obj.user.name) {
      obj.user.name = getDisplayName(obj.user);
    }
    return obj;
  });

const hasLeftWarehouse = (order) =>
  ["shipped", "delivered", "returned"].includes(order.status) ||
  ["shipped", "out-for-delivery", "delivered", "returned"].includes(order.shipmentStatus);

// Why an order may not be packed, shipped or delivered, or null when it may
const fulfilmentBlock = (order) => {
  if (["cancelled", "expired", "refunded"].includes(order.status)) {
    return {
      success: false,
      message: `This order is ${order.status} and its stock was released. Place a new order instead.`,
      code: "ORDER_CLOSED",
    };
  }
  const isPaid = ["paid", "partially_refunded"].includes(order.payment?.status);
  if (["pending_payment", "pending"].includes(order.status) && !isPaid) {
    return {
      success: false,
      message: "This order has not been paid, so it cannot be confirmed or shipped.",
      code: "PAYMENT_NOT_COMPLETED",
    };
  }
  return null;
};

// Stop the courier booking of an order that was refunded before it was sent
const cancelCourierBooking = (order) => {
  if (!order.shiprocketOrderId || process.env.NODE_ENV === "test") return;
  cancelShiprocketShipment([order.shiprocketOrderId]).catch((error) => {
    logger.error("Shiprocket cancel failed", { orderId: String(order._id), error: error?.message });
    notifyAdmins({
      subject: "ACTION NEEDED: cancel a courier booking",
      text: `Order ${order._id} was cancelled and refunded, but its Shiprocket order ${order.shiprocketOrderId} could not be cancelled. Cancel it in Shiprocket so the parcel is not sent.`,
      meta: { orderId: String(order._id) },
    });
  });
};

const syncProductStatus = async (productId, session = null) => {
  const prod = await Product.findById(productId).session(session || null);
  if (!prod || prod.status === "Discontinued") return;
  const totalStock = (prod.variants || []).reduce((sum, v) => sum + (v.stock || 0), 0);
  const nextStatus = totalStock === 0 ? "Out of Stock" : "Available";
  if (prod.status !== nextStatus) {
    prod.status = nextStatus;
    await prod.save({ session: session || undefined });
  }
};

const findVariantOnProduct = (prod, { variantId, color, size }) => {
  const variants = prod?.variants || [];
  if (variants.length === 0) return null;

  if (variantId) {
    if (!isValidObjectId(String(variantId))) return null;
    const byId =
      typeof variants.id === "function"
        ? variants.id(variantId)
        : variants.find((v) => String(v._id) === String(variantId));
    return byId || null; // Explicit variantId must belong strictly to this product
  }

  if (color || size) {
    return (
      variants.find((v) => {
        const colors = Array.isArray(v.color) ? v.color : [v.color].filter(Boolean);
        const sizes = Array.isArray(v.size) ? v.size : [v.size].filter(Boolean);
        const cOk = !color || colors.some((c) => c.toLowerCase() === String(color).toLowerCase());
        const sOk = !size || sizes.some((s) => s.toLowerCase() === String(size).toLowerCase());
        return cOk && sOk;
      }) || null
    );
  }

  return variants.length === 1 ? variants[0] : null;
};

class CheckoutHttpError extends Error {
  constructor(statusCode, message, code = "CHECKOUT_ERROR") {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

const reserveVariantStock = async ({
  productId,
  variantId,
  color,
  size,
  quantity,
  orderId,
  userId,
  session,
}) => {
  const prod = await Product.findOne({ _id: productId, isActive: { $ne: false } }).session(
    session || null
  );
  if (!prod) {
    throw new CheckoutHttpError(404, "Product not found", "PRODUCT_NOT_FOUND");
  }
  if (prod.status !== "Available") {
    throw new CheckoutHttpError(
      400,
      `Product "${prod.name}" is currently ${prod.status}`,
      "PRODUCT_UNAVAILABLE"
    );
  }

  const variantObj = findVariantOnProduct(prod, { variantId, color, size });
  if (!variantObj) {
    throw new CheckoutHttpError(
      400,
      `Requested variant does not belong to product "${prod.name}"`,
      "INVALID_VARIANT"
    );
  }

  const variantSizes = (Array.isArray(variantObj.size) ? variantObj.size : [variantObj.size]).filter(Boolean);
  const chosenSize = resolveVariantOption(variantSizes, size);
  if (variantSizes.length > 0 && !chosenSize) {
    throw new CheckoutHttpError(
      400,
      size
        ? `Size "${size}" is not available for "${prod.name}"`
        : `Please choose a size for "${prod.name}"`,
      "SIZE_REQUIRED"
    );
  }

  const updated = await Product.findOneAndUpdate(
    {
      _id: prod._id,
      isActive: { $ne: false },
      status: "Available",
      variants: {
        $elemMatch: {
          _id: variantObj._id,
          stock: { $gte: quantity },
        },
      },
    },
    { $inc: { "variants.$.stock": -quantity } },
    { new: true, session: session || undefined }
  );

  if (!updated) {
    throw new CheckoutHttpError(
      409,
      `Insufficient stock for "${prod.name}"`,
      "INSUFFICIENT_STOCK"
    );
  }

  const updatedVariant =
    updated.variants.find((v) => String(v._id) === String(variantObj._id)) || variantObj;
  const afterStock = Number(updatedVariant.stock ?? 0);
  const beforeStock = afterStock + quantity;

  await recordInventoryTransaction({
    productId: prod._id,
    variantId: variantObj._id,
    sku: variantObj.sku,
    orderId,
    type: "ORDER_RESERVED",
    quantity: -quantity,
    beforeStock,
    afterStock,
    reason: "Checkout inventory reservation",
    createdBy: userId,
    session,
  });

  await syncProductStatus(prod._id, session);

  const firstImage = Array.isArray(prod.images) && prod.images[0]
    ? typeof prod.images[0] === "object"
      ? prod.images[0].url
      : prod.images[0]
    : "";

  return {
    productId: prod._id,
    productCategory: prod.category,
    productName: prod.name,
    productImage: firstImage,
    taxRuleId: prod.taxRuleId ? String(prod.taxRuleId) : null,
    shipping: prod.shipping || {},
    dispatch: snapshotDispatch(updated.dispatch),
    variantId: variantObj._id,
    sku: variantObj.sku,
    unitPrice: Number(variantObj.price),
    color: color || (Array.isArray(variantObj.color) ? variantObj.color[0] : variantObj.color) || "",
    size: chosenSize || "",
    quantity,
    beforeStock,
    afterStock,
  };
};

const reserveCouponUsage = async ({
  offerQuery,
  couponLabel,
  userId,
  orderId,
  session,
  reservedCouponEntries,
}) => {
  const now = new Date();
  const offerDoc = await Offer.findOneAndUpdate(
    {
      ...offerQuery,
      isActive: { $ne: false },
      expiry_date: { $gt: now },
      $expr: {
        $lt: [
          { $add: [{ $ifNull: ["$used_count", 0] }, { $ifNull: ["$reserved_count", 0] }] },
          { $ifNull: ["$usage_limit", 0] },
        ],
      },
    },
    { $inc: { reserved_count: 1 } },
    { new: true, session: session || undefined }
  );

  if (!offerDoc) {
    const existing = await Offer.findOne(offerQuery).session(session || null);
    if (!existing) {
      throw new CheckoutHttpError(
        400,
        `Coupon${couponLabel ? ` "${couponLabel}"` : ""} is invalid`,
        "INVALID_COUPON"
      );
    }
    if (existing.isActive === false) {
      throw new CheckoutHttpError(
        400,
        `Coupon "${existing.couponcode}" is currently inactive`,
        "COUPON_INACTIVE"
      );
    }
    if (new Date() >= new Date(existing.expiry_date)) {
      throw new CheckoutHttpError(
        400,
        `Coupon "${existing.couponcode}" has expired`,
        "COUPON_EXPIRED"
      );
    }
    throw new CheckoutHttpError(
      400,
      `Coupon "${existing.couponcode}" usage limit exceeded`,
      "COUPON_LIMIT_EXCEEDED"
    );
  }

  const maxPerUser = Math.max(1, Number(offerDoc.per_user_limit || 1));
  const priorUsageCount = await CouponUsage.countDocuments({
    couponId: offerDoc._id,
    userId,
    status: { $in: ["reserved", "consumed"] },
  }).session(session || null);

  if (priorUsageCount >= maxPerUser) {
    await Offer.findOneAndUpdate(
      { _id: offerDoc._id, reserved_count: { $gt: 0 } },
      { $inc: { reserved_count: -1 } },
      { session: session || undefined }
    );
    throw new CheckoutHttpError(
      400,
      `Coupon "${offerDoc.couponcode}" per-customer limit (${maxPerUser}) reached`,
      "COUPON_USER_LIMIT"
    );
  }

  let usageDoc;
  try {
    const [created] = await CouponUsage.create(
      [
        {
          couponId: offerDoc._id,
          couponCode: offerDoc.couponcode,
          userId,
          orderId,
          status: "reserved",
        },
      ],
      session ? { session, ordered: true } : {}
    );
    usageDoc = created;

    // Concurrent same-user race guard when running without multi-document transactions
    if (!session) {
      const activeUsages = await CouponUsage.find({
        couponId: offerDoc._id,
        userId,
        status: { $in: ["reserved", "consumed"] },
      })
        .sort({ createdAt: 1, _id: 1 })
        .select("_id")
        .lean();
      if (activeUsages.length > maxPerUser) {
        const allowedIds = new Set(
          activeUsages.slice(0, maxPerUser).map((doc) => String(doc._id))
        );
        if (!allowedIds.has(String(usageDoc._id))) {
          await CouponUsage.findByIdAndDelete(usageDoc._id).catch(() => {});
          await Offer.findOneAndUpdate(
            { _id: offerDoc._id, reserved_count: { $gt: 0 } },
            { $inc: { reserved_count: -1 } }
          ).catch(() => {});
          throw new CheckoutHttpError(
            400,
            `Coupon "${offerDoc.couponcode}" per-customer limit (${maxPerUser}) reached`,
            "COUPON_USER_LIMIT"
          );
        }
      }
    }
  } catch (err) {
    if (err instanceof CheckoutHttpError) {
      throw err;
    }
    await Offer.findOneAndUpdate(
      { _id: offerDoc._id, reserved_count: { $gt: 0 } },
      { $inc: { reserved_count: -1 } },
      { session: session || undefined }
    ).catch(() => {});

    if (err?.code === 11000) {
      throw new CheckoutHttpError(
        400,
        `Coupon "${offerDoc.couponcode}" has already been used or reserved by this account`,
        "COUPON_ALREADY_USED"
      );
    }
    throw err;
  }

  reservedCouponEntries.push({ offerId: offerDoc._id, usageId: usageDoc._id });
  return offerDoc;
};

/**
 * Authoritative Checkout Endpoint (`POST /api/orders/checkout` and `POST /api/orders/create`)
 * Customer sends ONLY: { items: [{ productId, variantId, quantity, color?, size?, couponCode? }], addressId, couponCode?, notes? }
 */
export const checkoutOrder = async (req, res) => {
  let addressDoc = null; // also read when a failure is reported below
  try {
    const body = req.body || {};
    const rawItems = body.items;
    const rawAddressId = body.addressId || body.address;
    const orderCouponCode = asNonEmptyString(body.couponCode);
    const shippingQuoteIdInput = asNonEmptyString(body.shippingQuoteId);
    const offerIdInput = body.offer;
    const notes = asNonEmptyString(body.notes);

    const callerRole = (req.user.role || "").toLowerCase();
    const isAdmin = callerRole === "admin" || callerRole === "super admin";
    const ownerId =
      isAdmin && isValidObjectId(String(body.user || ""))
        ? String(body.user)
        : req.user.id.toString();

    // Reject client-supplied tax/shipping/discount/total overrides (backend is sole pricing authority)
    const FORBIDDEN_PRICING_FIELDS = [
      "taxRate",
      "tax_rate",
      "taxAmount",
      "tax_amount",
      "taxRuleId",
      "shippingAmount",
      "shipping_amount",
      "shippingBaseRate",
      "shippingMarkup",
      "shippingCourierId",
      "discount",
      "discountAmount",
      "couponDiscount",
      "totalAmount",
      "total_amount",
    ];
    if (!isAdmin) {
      const topForbidden = FORBIDDEN_PRICING_FIELDS.find((k) => body[k] !== undefined);
      const itemForbidden = Array.isArray(rawItems)
        ? rawItems.some(
            (entry) =>
              entry &&
              typeof entry === "object" &&
              FORBIDDEN_PRICING_FIELDS.some((k) => entry[k] !== undefined)
          )
        : false;
      if (topForbidden || itemForbidden) {
        return res.status(400).json({
          success: false,
          message:
            "Client checkout payload cannot specify taxRate, taxAmount, taxRuleId, shippingAmount, discountAmount, or totalAmount",
          code: "CLIENT_PRICING_FORBIDDEN",
        });
      }
    }

    if (!Array.isArray(rawItems) || rawItems.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Checkout items array is required",
        code: "ITEMS_REQUIRED",
      });
    }
    if (rawItems.length > 100) {
      return res.status(400).json({
        success: false,
        message: "Too many line items in a single order",
        code: "TOO_MANY_ITEMS",
      });
    }

    if (!isValidObjectId(String(rawAddressId || ""))) {
      return res.status(400).json({
        success: false,
        message: "Valid shipping addressId is required",
        code: "INVALID_ADDRESS",
      });
    }

    // Every unpaid checkout holds stock, so one customer may only keep a few open at a time
    const maxOpen = Number(process.env.MAX_OPEN_CHECKOUTS || 5);
    const openCheckouts = await Order.countDocuments({
      user: ownerId,
      status: "pending_payment",
      stockReserved: true,
      reservationExpiresAt: { $gt: new Date() },
    });
    if (openCheckouts >= maxOpen) {
      return res.status(429).json({
        success: false,
        message: "You have several unpaid orders open. Please finish one, or wait 15 minutes and try again.",
        code: "TOO_MANY_OPEN_ORDERS",
      });
    }

    // Validate line item shapes up-front
    const normalizedItems = [];
    for (const entry of rawItems) {
      const productId = entry?.productId || entry?.product;
      const variantId = entry?.variantId || entry?.variant;
      const qty = Number(entry?.quantity);
      if (!isValidObjectId(String(productId || ""))) {
        return res.status(400).json({
          success: false,
          message: "Each checkout item requires a valid productId",
          code: "INVALID_PRODUCT_ID",
        });
      }
      if (variantId !== undefined && variantId !== null && variantId !== "" && !isValidObjectId(String(variantId))) {
        return res.status(400).json({
          success: false,
          message: "Invalid variantId in checkout items",
          code: "INVALID_VARIANT_ID",
        });
      }
      if (!Number.isInteger(qty) || qty < 1 || qty > 1000) {
        return res.status(400).json({
          success: false,
          message: "Each item quantity must be an integer between 1 and 1000",
          code: "INVALID_QUANTITY",
        });
      }
      normalizedItems.push({
        productId: String(productId),
        variantId: variantId ? String(variantId) : null,
        color: asNonEmptyString(entry?.color) || null,
        size: asNonEmptyString(entry?.size) || null,
        quantity: qty,
        couponCode: asNonEmptyString(entry?.couponCode || entry?.appliedCoupon) || null,
      });
    }

    // Verify address ownership
    addressDoc = await Address.findOne({ _id: rawAddressId, user_id: ownerId });
    if (!addressDoc) {
      return res.status(403).json({
        success: false,
        message: "Shipping address not found or does not belong to user",
        code: "ADDRESS_OWNERSHIP_ERROR",
      });
    }

    const createdOrder = await withTransaction(
      async (session, { transactional }) => {
        const reservedStockEntries = [];
        const reservedCouponEntries = [];
        let createdOrderId = null;

        const rollbackNonTransactional = async () => {
          if (transactional) return;
          for (const entry of reservedStockEntries) {
            await Product.findOneAndUpdate(
              { _id: entry.productId, "variants._id": entry.variantId },
              { $inc: { "variants.$.stock": entry.quantity } }
            ).catch(() => {});
            await syncProductStatus(entry.productId).catch(() => {});
          }
          for (const entry of reservedCouponEntries) {
            await CouponUsage.findByIdAndUpdate(entry.usageId, {
              $set: { status: "released", releasedAt: new Date(), reason: "Checkout rollback" },
            }).catch(() => {});
            await Offer.findOneAndUpdate(
              { _id: entry.offerId, reserved_count: { $gt: 0 } },
              { $inc: { reserved_count: -1 } }
            ).catch(() => {});
          }
          if (createdOrderId) {
            await OrderItem.deleteMany({ order: createdOrderId }).catch(() => {});
            await Order.findByIdAndDelete(createdOrderId).catch(() => {});
          }
        };

        try {
          const pricing = getPricingConfig();
          const activePricingSettings = await getActivePricingSettings();
          const now = new Date();
          const reservationMinutes = Number(
            pricing.reservationMinutes || pricing.orderReservationMinutes || 15
          );
          const reservationExpiresAt = new Date(
            now.getTime() + reservationMinutes * 60 * 1000
          );

          // Pre-create Order skeleton ID to link OrderItems and InventoryTransactions cleanly
          const [orderShell] = await Order.create(
            [
              {
                user: ownerId,
                address: addressDoc._id,
                shippingAddress: {
                  street: addressDoc.street,
                  city: addressDoc.city,
                  state: addressDoc.state,
                  pincode: addressDoc.pincode,
                  country: addressDoc.country,
                  phone: addressDoc.phone,
                },
                orderItems: [],
                status: "pending_payment",
                shipmentStatus: "pending",
                subtotal: 0,
                couponDiscount: 0,
                tax_amount: 0,
                shipping_amount: 0,
                total_amount: 0,
                stockReserved: true,
                reservationExpiresAt,
                notes: notes || undefined,
                statusHistory: [
                  {
                    status: "pending_payment",
                    shipmentStatus: "pending",
                    note: "Order placed; inventory reserved awaiting payment",
                    changedBy: req.user._id,
                    timestamp: now,
                  },
                ],
                statusDates: { pending_payment: now },
              },
            ],
            session ? { session, ordered: true } : {}
          );
          createdOrderId = orderShell._id;

          // Reserve stock and calculate authoritative subtotal
          let subtotal = 0;
          let reservedLines = [];
          for (const line of normalizedItems) {
            const reserved = await reserveVariantStock({
              ...line,
              orderId: createdOrderId,
              userId: ownerId,
              session,
            });
            reservedStockEntries.push(reserved);
            reserved.requestedCouponCode = line.couponCode;
            subtotal += reserved.unitPrice * reserved.quantity;
            reservedLines.push(reserved);
          }
          subtotal = roundCurrency(subtotal);

          // Resolve coupons (either order-level couponCode/offer OR per-item couponCode)
          let totalDiscount = 0;
          let resolvedOfferId = undefined;
          let resolvedCouponCode = undefined;

          if (orderCouponCode || (offerIdInput && isValidObjectId(String(offerIdInput)))) {
            const offerQuery = orderCouponCode
              ? { couponcode: { $regex: `^${escapeRegex(orderCouponCode)}$`, $options: "i" } }
              : { _id: offerIdInput };

            const offerDoc = await reserveCouponUsage({
              offerQuery,
              couponLabel: orderCouponCode || String(offerIdInput),
              userId: ownerId,
              orderId: createdOrderId,
              session,
              reservedCouponEntries,
            });

            // Compute eligible lines and eligible subtotal based on coupon scope (product / category / store-wide)
            const { eligibleIndices, eligibleSubtotal } = calculateEligibleSubtotal(
              reservedLines,
              offerDoc
            );

            if ((offerDoc.product || offerDoc.category) && eligibleSubtotal <= 0) {
              throw new CheckoutHttpError(
                400,
                `Coupon "${offerDoc.couponcode}" does not apply to items in your cart`,
                "COUPON_NOT_APPLICABLE"
              );
            }

            if (offerDoc.min_order_amount && eligibleSubtotal < offerDoc.min_order_amount) {
              throw new CheckoutHttpError(
                400,
                `Minimum order amount of Rs. ${offerDoc.min_order_amount} required for this coupon`,
                "COUPON_MIN_AMOUNT"
              );
            }

            totalDiscount = calculateCouponDiscount(offerDoc, eligibleSubtotal);
            reservedLines = allocateCouponDiscountAcrossLines(
              reservedLines,
              eligibleIndices,
              totalDiscount
            );

            resolvedOfferId = offerDoc._id;
            resolvedCouponCode = offerDoc.couponcode;
          } else {
            // Group lines sharing the same coupon code so min_order_amount and flat discounts
            // evaluate once across that coupon's combined eligible lines and allocate proportionally.
            const groupedByCoupon = new Map();
            reservedLines.forEach((line, idx) => {
              if (!line.requestedCouponCode) return;
              const cacheKey = line.requestedCouponCode.trim().toLowerCase();
              if (!cacheKey) return;
              if (!groupedByCoupon.has(cacheKey)) {
                groupedByCoupon.set(cacheKey, {
                  rawCode: line.requestedCouponCode.trim(),
                  lineIndices: [],
                });
              }
              groupedByCoupon.get(cacheKey).lineIndices.push(idx);
            });

            for (const { rawCode, lineIndices } of groupedByCoupon.values()) {
              const offerDoc = await reserveCouponUsage({
                offerQuery: {
                  couponcode: {
                    $regex: `^${escapeRegex(rawCode)}$`,
                    $options: "i",
                  },
                },
                couponLabel: rawCode,
                userId: ownerId,
                orderId: createdOrderId,
                session,
                reservedCouponEntries,
              });

              if (!resolvedOfferId) {
                resolvedOfferId = offerDoc._id;
                resolvedCouponCode = offerDoc.couponcode;
              }

              // Validate every line carrying this coupon actually matches the coupon's scope
              for (const lineIdx of lineIndices) {
                const line = reservedLines[lineIdx];
                const matchProd =
                  !offerDoc.product || String(line.productId) === String(offerDoc.product);
                const matchCat =
                  !offerDoc.category ||
                  Boolean(offerDoc.product) ||
                  String(line.productCategory || "") === String(offerDoc.category);

                if (!matchProd || !matchCat) {
                  throw new CheckoutHttpError(
                    400,
                    `Coupon "${rawCode}" does not apply to item "${line.productName}"`,
                    "COUPON_NOT_APPLICABLE"
                  );
                }
              }

              const eligibleSubtotal = roundCurrency(
                lineIndices.reduce((sum, idx) => {
                  const l = reservedLines[idx];
                  return sum + Number(l.unitPrice || 0) * Number(l.quantity || 0);
                }, 0)
              );

              if (offerDoc.min_order_amount && eligibleSubtotal < offerDoc.min_order_amount) {
                throw new CheckoutHttpError(
                  400,
                  `Minimum amount Rs. ${offerDoc.min_order_amount} required for coupon "${offerDoc.couponcode}"`,
                  "COUPON_MIN_AMOUNT"
                );
              }

              const groupDiscount = calculateCouponDiscount(offerDoc, eligibleSubtotal);
              reservedLines = allocateCouponDiscountAcrossLines(
                reservedLines,
                lineIndices,
                groupDiscount
              );
              totalDiscount += groupDiscount;
            }
          }

          totalDiscount = roundCurrency(Math.min(totalDiscount, subtotal));
          const discountedSubtotal = roundCurrency(Math.max(0, subtotal - totalDiscount));

          // Validate optional shipping quote if provided, then always recalculate authoritative shipping server-side
          if (shippingQuoteIdInput && isDynamicShippingActive(activePricingSettings)) {
            const metricsForQuoteCheck = computeCartShippingMetrics(
              reservedLines,
              activePricingSettings
            );
            const expectedFingerprint = computeCartFingerprint(
              metricsForQuoteCheck.lines,
              addressDoc.pincode
            );
            await validateShippingQuote({
              quoteId: shippingQuoteIdInput,
              userId: ownerId,
              cartFingerprint: expectedFingerprint,
              addressId: addressDoc._id,
            });
          }

          const dynamicShipping = await calculateDynamicShipping({
            userId: ownerId,
            addressId: addressDoc._id,
            destinationPincode: addressDoc.pincode,
            cartLines: reservedLines,
            subtotal,
            discountedSubtotal,
            settings: activePricingSettings,
            requestId: req.requestId,
            saveQuote: false,
          });

          const charges = await calculateCartCharges({
            lines: reservedLines,
            subtotal,
            discountedSubtotal,
            shippingAmount: dynamicShipping.shippingAmount,
            settings: activePricingSettings,
            now,
          });

          // Create OrderItem snapshots linked directly to createdOrderId
          const orderItemDocs = reservedLines.map((l, idx) => {
            const lineTax = charges.lineDetails[idx] || {};
            return {
              order: createdOrderId,
              product: l.productId,
              variant: l.variantId,
              productName: l.productName,
              productImage: l.productImage,
              sku: l.sku,
              quantity: l.quantity,
              price: l.unitPrice,
              color: l.color,
              size: l.size,
              dispatch: l.dispatch,
              appliedCoupon: l.requestedCouponCode || resolvedCouponCode || null,
              discount: lineTax.lineDiscount ?? l.itemDiscount ?? 0,
              taxRuleIdSnapshot: lineTax.taxRuleIdSnapshot || null,
              taxRuleNameSnapshot: lineTax.taxRuleNameSnapshot || null,
              taxRuleCodeSnapshot: lineTax.taxRuleCodeSnapshot || null,
              hsnCodeSnapshot: lineTax.hsnCodeSnapshot ?? null,
              taxRateSnapshot: Number(lineTax.taxRateSnapshot || 0),
              taxAmount: Number(lineTax.taxAmount || 0),
            };
          });

          const createdItems = await OrderItem.create(
            orderItemDocs,
            session ? { session, ordered: true } : {}
          );
          const createdItemIds = createdItems.map((it) => it._id);

          orderShell.orderItems = createdItemIds;
          orderShell.subtotal = subtotal;
          orderShell.couponDiscount = totalDiscount;
          orderShell.tax_amount = charges.tax_amount;
          orderShell.shipping_amount = charges.shipping_amount;
          orderShell.total_amount = charges.total_amount;
          orderShell.offer = resolvedOfferId;
          orderShell.couponCode = resolvedCouponCode;

          // Authoritative shipping snapshot preserved on Order
          const freeShipping = evaluateFreeShipping({
            subtotal,
            discountedSubtotal,
            settings: activePricingSettings,
          });
          orderShell.shipping = {
            amount: charges.shipping_amount,
            source: dynamicShipping.source,
            freeShippingApplied: freeShipping.unlocked,
            threshold: freeShipping.enabled ? freeShipping.threshold : null,
            calculationBasis: freeShipping.enabled ? freeShipping.calculationBasis : null,
            eligibleSubtotal: freeShipping.eligibleSubtotal,
            fallbackReason: dynamicShipping.fallbackReason || null,
          };
          orderShell.shippingProvider = dynamicShipping.provider || "fixed";
          orderShell.shippingQuoteId = shippingQuoteIdInput || dynamicShipping.quoteId || null;
          orderShell.shippingCourierId = dynamicShipping.courier?.id ?? null;
          orderShell.shippingCourierName = dynamicShipping.courier?.name || null;
          orderShell.courierName = dynamicShipping.courier?.name || orderShell.courierName || null;
          orderShell.shippingBaseRate = Number(dynamicShipping.baseRate || 0);
          orderShell.shippingMarkup = Number(dynamicShipping.markup || 0);
          orderShell.quotedCourierId = dynamicShipping.courier?.id ?? null;
          orderShell.quotedCourierName = dynamicShipping.courier?.name || null;
          orderShell.quotedCourierRate = Number(dynamicShipping.baseRate || 0);
          orderShell.customerShippingFee = Number(charges.shipping_amount || 0);
          orderShell.shippingChargeWeightKg = dynamicShipping.chargeWeightKg ?? null;
          orderShell.shippingEstimatedDeliveryDays =
            dynamicShipping.courier?.estimatedDeliveryDays ?? null;
          orderShell.shippingDestinationPincode =
            dynamicShipping.destinationPincode || addressDoc.pincode || null;
          orderShell.shippingRateFetchedAt = dynamicShipping.fetchedAt || now;
          if (dynamicShipping.courier?.estimatedDeliveryDays) {
            orderShell.expectedDelivery = new Date(
              now.getTime() +
                Number(dynamicShipping.courier.estimatedDeliveryDays) * 24 * 60 * 60 * 1000
            );
          }
          orderShell.shiprocketSyncStatus =
            dynamicShipping.provider === "shiprocket" ? "pending" : "not_applicable";
          await orderShell.save({ session: session || undefined });

          return {
            orderId: orderShell._id,
            taxSummary: charges.taxSummary,
            shippingMeta: {
              source: orderShell.shipping?.source || null,
              amount: Number(charges.shipping_amount || 0),
              freeShippingApplied: Boolean(orderShell.shipping?.freeShippingApplied),
              pincode: addressDoc.pincode || null,
              courierName: orderShell.shippingCourierName || null,
            },
            stockTransitions: reservedLines.map((l) => ({
              productId: l.productId,
              productName: l.productName,
              sku: l.sku,
              beforeStock: l.beforeStock,
              afterStock: l.afterStock,
            })),
          };
        } catch (err) {
          await rollbackNonTransactional();
          throw err;
        }
      },
      { requestId: req.requestId }
    );

    const fullOrder = await Order.findById(createdOrder.orderId)
      .populate("user", "firstName lastName email")
      .populate("address")
      .populate({
        path: "orderItems",
        populate: { path: "product", select: "name images variants" },
      });

    const [enriched] = enrichOrderUsers([fullOrder]);

    const customerName = enriched?.customerName || "";
    await notifyOrderEvent({
      action: "created",
      order: fullOrder,
      amount: fullOrder?.total_amount,
      customerName,
    });

    if (createdOrder.shippingMeta?.source === "FALLBACK") {
      await notifyShippingEvent({
        action: "fallback_used",
        orderId: fullOrder._id,
        amount: createdOrder.shippingMeta.amount,
        pincode: createdOrder.shippingMeta.pincode,
      });
    } else if (createdOrder.shippingMeta?.freeShippingApplied) {
      await notifyShippingEvent({
        action: "free_applied",
        orderId: fullOrder._id,
        pincode: createdOrder.shippingMeta.pincode,
      });
    }

    for (const st of createdOrder.stockTransitions || []) {
      await checkAndNotifyStockTransition({
        product: { _id: st.productId, name: st.productName },
        sku: st.sku,
        beforeStock: st.beforeStock,
        afterStock: st.afterStock,
      });
    }

    res.status(201).json({
      success: true,
      message: "Order created and inventory reserved",
      order: enriched,
      taxSummary: createdOrder.taxSummary || [],
    });
  } catch (error) {
    if (error instanceof ShippingError) {
      await notifyShippingEvent({
        action: "failed",
        pincode: addressDoc?.pincode || "",
        reason: error.message,
        eventIdSuffix: req.requestId || String(Date.now()),
      });
    }
    if (error instanceof CheckoutHttpError || error instanceof ShippingError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
        code: error.code,
      });
    }
    return handleControllerError(res, error, "Checkout Order Error");
  }
};

// POST /api/orders/create -> strictly delegates to authoritative checkoutOrder for customers
export const createOrder = async (req, res) => {
  const callerRole = (req.user?.role || "").toLowerCase();
  const isAdmin = callerRole === "admin" || callerRole === "super admin";

  if (Array.isArray(req.body?.items)) {
    return checkoutOrder(req, res);
  }

  if (!isAdmin || Array.isArray(req.body?.orderItems)) {
    return res.status(400).json({
      success: false,
      message:
        "Direct OrderItem attachment is disabled. Submit { items: [{ productId, variantId, quantity }], addressId, couponCode } to checkout.",
      code: "CHECKOUT_PAYLOAD_REQUIRED",
    });
  }

  return checkoutOrder(req, res);
};

// Get Order by ID (Owner or Admin)
export const getOrderById = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid order ID" });
    }

    const order = await Order.findById(req.params.id)
      .populate("user", "firstName lastName email role")
      .populate("address")
      .populate({
        path: "orderItems",
        populate: { path: "product", select: "name images variants" },
      })
      .populate("offer")
      .populate("payment");

    if (!order) return res.status(404).json({ success: false, message: "Order not found" });

    if (!req.user || !req.user.id) {
      return res.status(401).json({ success: false, message: "Authorization required" });
    }

    const callerRole = (req.user.role || "").toLowerCase();
    if (!["admin", "super admin"].includes(callerRole)) {
      if (!order.user || !order.user._id) {
        return res.status(400).json({ success: false, message: "Order has no user assigned" });
      }
      if (order.user._id.toString() !== req.user.id.toString()) {
        return res.status(403).json({ success: false, message: "Access denied" });
      }
    }

    const [orderObj] = enrichOrderUsers([order]);
    if (!orderObj.address && orderObj.shippingAddress) {
      orderObj.address = orderObj.shippingAddress;
    }

    res.json({ success: true, order: orderObj });
  } catch (error) {
    return handleControllerError(res, error, "Get Order By ID Error");
  }
};

// Update Order (Admin only, enforces state machine & paid-order cancellation invariant)
export const updateOrder = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid order ID" });
    }

    const order = await Order.findById(req.params.id).populate("payment");
    if (!order) return res.status(404).json({ success: false, message: "Order not found" });

    const { status, shipmentStatus, courierName, trackingId, expectedDelivery, notes } =
      req.body || {};

    const allowedStatuses = [
      "pending_payment",
      "pending",
      "confirmed",
      "processing",
      "shipped",
      "delivered",
      "cancelled",
      "partially_refunded",
      "refunded",
      "expired",
      "returned",
    ];
    const allowedShipmentStatuses = [
      "pending",
      "packed",
      "shipped",
      "out-for-delivery",
      "delivered",
    ];

    if (status !== undefined && !allowedStatuses.includes(status)) {
      return res.status(400).json({ success: false, message: "Invalid order status" });
    }
    if (shipmentStatus !== undefined && !allowedShipmentStatuses.includes(shipmentStatus)) {
      return res.status(400).json({ success: false, message: "Invalid shipment status" });
    }

    // Enforce invariant: never allow payment=paid/partially_refunded with order=cancelled without refund
    if (
      ["cancelled", "expired", "pending_payment", "pending"].includes(status) &&
      status !== order.status &&
      order.payment &&
      ["paid", "authorized", "partially_refunded"].includes(order.payment.status)
    ) {
      return res.status(400).json({
        success: false,
        message: `Paid orders cannot be set to ${status} directly. Use the cancel or refund action, which sends the money back.`,
        code: "PAID_ORDER_REQUIRES_REFUND",
      });
    }

    if (status && status !== order.status) {
      // Refund states follow the money: they are set by the refund itself, never typed in
      if (["refunded", "partially_refunded"].includes(status)) {
        return res.status(400).json({
          success: false,
          message: "Use the refund action. Changing the status does not send money back.",
          code: "REFUND_ACTION_REQUIRED",
        });
      }
      const isFulfilment = ["confirmed", "processing", "shipped", "delivered"].includes(status);
      const blocked = isFulfilment ? fulfilmentBlock(order) : null;
      if (blocked) return res.status(400).json(blocked);
    }
    if (shipmentStatus && shipmentStatus !== "pending" && shipmentStatus !== order.shipmentStatus) {
      const blocked = fulfilmentBlock(order);
      if (blocked) return res.status(400).json(blocked);
    }

    const prevOrderStatus = order.status;
    const prevShipmentStatus = order.shipmentStatus;
    const now = new Date();
    let historyChanged = false;

    if (status && status !== order.status) {
      order.status = status;
      order.statusDates.set(status, now);
      historyChanged = true;

      if (["cancelled", "expired"].includes(status) && order.stockReserved) {
        await releaseOrderStockOnce(order, {
          type: "ORDER_RELEASED",
          reason: `Order marked ${status} by admin`,
          createdBy: req.user._id,
          couponStatus: status === "expired" ? "expired" : "released",
        });
        if (status === "cancelled") order.cancelledAt = now;
      }
    }

    if (shipmentStatus && shipmentStatus !== order.shipmentStatus) {
      order.shipmentStatus = shipmentStatus;
      order.shipmentUpdatedAt = now;
      order.statusDates.set(shipmentStatus, now);
      if (shipmentStatus === "delivered") {
        order.deliveredAt = now;
      }
      historyChanged = true;
    }

    if (typeof courierName === "string") order.courierName = courierName.trim();
    if (typeof trackingId === "string") order.trackingId = trackingId.trim();
    if (expectedDelivery !== undefined) order.expectedDelivery = expectedDelivery || undefined;
    if (typeof notes === "string") order.notes = notes.trim();

    if (historyChanged) {
      order.statusHistory.push({
        status: order.status,
        shipmentStatus: order.shipmentStatus,
        note: "Updated by admin",
        changedBy: req.user._id,
        timestamp: now,
      });
    }

    await order.save();

    const updatedOrder = await Order.findById(order._id)
      .populate("user", "firstName lastName email")
      .populate("address")
      .populate({ path: "orderItems", populate: { path: "product" } })
      .populate("offer")
      .populate("payment");

    const [enriched] = enrichOrderUsers([updatedOrder]);

    if (order.status !== prevOrderStatus && ["confirmed", "processing", "shipped", "delivered", "cancelled"].includes(order.status)) {
      await notifyOrderEvent({
        action: order.status,
        order,
        amount: order.total_amount,
        customerName: enriched?.customerName || "",
      });
    }
    if (
      order.shipmentStatus !== prevShipmentStatus &&
      ["shipped", "out-for-delivery", "delivered"].includes(order.shipmentStatus) &&
      order.status !== order.shipmentStatus
    ) {
      await notifyOrderEvent({
        action: order.shipmentStatus,
        order,
        amount: order.total_amount,
        customerName: enriched?.customerName || "",
      });
    }

    res.json({
      success: true,
      message: "Order updated successfully",
      order: enriched,
    });
  } catch (error) {
    return handleControllerError(res, error, "Update Order Error");
  }
};

// Cancel Order (Enforces paid-order refund requirement + audit history + inventory rule)
export const cancelOrder = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid order ID" });
    }

    const reason = asNonEmptyString(req.body?.reason) || "Order cancelled";
    let order = await Order.findById(req.params.id).populate("payment");
    if (!order) return res.status(404).json({ success: false, message: "Order not found" });

    const callerRole = (req.user.role || "").toLowerCase();
    const isAdmin = callerRole === "admin" || callerRole === "super admin";

    if (!isAdmin && order.user.toString() !== req.user.id.toString()) {
      return res.status(403).json({ success: false, message: "You can only cancel your own order" });
    }

    if (["cancelled", "expired", "refunded"].includes(order.status)) {
      return res.json({
        success: true,
        alreadyCancelled: true,
        message: `Order is already ${order.status}`,
        order,
      });
    }

    // After a part refund the order status no longer says "shipped", so the shipment is checked too
    if (!isAdmin && hasLeftWarehouse(order)) {
      return res.status(400).json({
        success: false,
        message: "Shipped or delivered orders cannot be cancelled directly. Request a return.",
      });
    }

    // The money may have left the customer without the site hearing about it, so ask Razorpay first.
    // If Razorpay cannot answer, the order is still cancelled and the recheck worker refunds it later.
    const wasUnpaid = Boolean(order.payment) && !SETTLED_PAYMENT_STATUSES.includes(order.payment.status);
    if (wasUnpaid) {
      const gateway = await syncOrderPayments(order._id);
      if (gateway.state === "paid") {
        await Order.updateOne({ _id: order._id }, { $set: { payment: gateway.payment._id } });
        order = await Order.findById(order._id).populate("payment");
      }
    }

    const isPaid =
      order.payment &&
      ["paid", "partially_refunded", "authorized"].includes(order.payment.status);

    // If payment was completed/partially refunded, cancellation requires refund processing
    if (isPaid) {
      const remaining = Number(
        (order.total_amount - (order.payment?.refundedAmount ?? order.refundedAmount ?? 0)).toFixed(2)
      );
      if (remaining > 0 && order.payment?.status !== "authorized") {
        const refundResult = await refundOrderPayment(order._id, remaining, {
          changedBy: req.user._id,
          reason,
        });
        if (refundResult.success && wasUnpaid) {
          await releaseReservedCouponsForOrder(order._id, { couponStatus: "released", reason });
        }
        return res.status(refundResult.success ? 200 : refundResult.statusCode || 500).json({
          ...refundResult,
          message: refundResult.success
            ? "Paid order cancelled and refund initiated"
            : refundResult.message,
        });
      }
    }

    const now = new Date();
    const claimedOrder = await Order.findOneAndUpdate(
      { _id: order._id, status: { $in: ["pending_payment", "pending", "confirmed", "processing"] } },
      {
        $set: {
          status: "cancelled",
          cancelledAt: now,
          cancelReason: reason,
          "statusDates.cancelled": now,
        },
        $push: {
          statusHistory: {
            status: "cancelled",
            shipmentStatus: order.shipmentStatus,
            note: reason,
            changedBy: req.user._id,
            timestamp: now,
          },
        },
      },
      { new: true }
    );

    if (!claimedOrder) {
      const latest = await Order.findById(order._id);
      if (latest && ["cancelled", "expired", "refunded"].includes(latest.status)) {
        return res.json({
          success: true,
          alreadyCancelled: true,
          message: `Order is already ${latest.status}`,
          order: latest,
        });
      }
      return res.status(409).json({
        success: false,
        message: `Order cannot be cancelled in status "${latest?.status || "unknown"}"`,
      });
    }

    if (order.stockReserved && !order.stockReleasedAt) {
      await releaseOrderStockOnce(claimedOrder, {
        type: "ORDER_RELEASED",
        reason,
        createdBy: req.user._id,
        couponStatus: "released",
      });
    } else {
      await releaseReservedCouponsForOrder(order._id, {
        couponStatus: "released",
        reason,
      });
    }

    if (order.payment) {
      await Payment.findOneAndUpdate(
        { _id: order.payment._id, status: { $in: ["created", "authorized", "failed"] } },
        { $set: { status: "cancelled" } }
      );
    }

    await notifyOrderEvent({
      action: "cancelled",
      order: claimedOrder,
      amount: claimedOrder.total_amount,
    });

    res.json({ success: true, message: "Order cancelled and stock released", order: claimedOrder });
  } catch (error) {
    return handleControllerError(res, error, "Cancel Order Error");
  }
};

// Legacy Delete/Cancel endpoint preserved (blocks paid direct deletion)
export const deleteOrder = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: "Invalid order ID" });
    }

    const order = await Order.findById(req.params.id).populate("payment");
    if (!order) return res.status(404).json({ message: "Order not found" });

    const callerRole = (req.user.role || "").toLowerCase();
    const isAdmin = callerRole === "admin" || callerRole === "super admin";

    if (!isAdmin && order.user.toString() !== req.user.id.toString()) {
      return res.status(403).json({ message: "You can only delete your own order" });
    }

    const looksUnpaid =
      ["pending_payment", "pending", "expired", "cancelled"].includes(order.status) &&
      !SETTLED_PAYMENT_STATUSES.includes(order.payment?.status);
    const gatewayState = looksUnpaid && order.payment ? (await syncOrderPayments(order._id)).state : "unpaid";
    if (gatewayState === "unknown") {
      return res.status(503).json({ message: "Could not check the payment with Razorpay. Please try again." });
    }
    const isUnpaid = looksUnpaid && gatewayState === "unpaid";

    if (!isUnpaid) {
      return res.status(400).json({
        message: "Confirmed or paid orders cannot be deleted directly. Use cancel/refund instead.",
      });
    }

    if (order.stockReserved && !order.stockReleasedAt) {
      await releaseOrderStockOnce(order, {
        type: "ORDER_RELEASED",
        reason: "Unpaid order deleted",
        createdBy: req.user._id,
        couponStatus: "released",
      });
    } else {
      await releaseReservedCouponsForOrder(order._id, {
        couponStatus: "released",
        reason: "Unpaid order deleted",
      });
    }

    await OrderItem.deleteMany({ order: order._id });
    if (order.payment) {
      await Payment.findByIdAndUpdate(order.payment._id || order.payment, {
        status: "cancelled",
      });
    }

    await Order.findByIdAndDelete(order._id);

    res.json({ success: true, message: "Order and related items deleted successfully" });
  } catch (error) {
    return handleControllerError(res, error, "Delete Order Error");
  }
};

// Get All Orders (with pagination object, user search & paymentStatus filter)
export const getAllOrders = async (req, res) => {
  try {
    const { search, status, paymentStatus, startDate, endDate } = req.query;

    if (!req.user || !req.user.id) {
      return res.status(401).json({ message: "Authorization required" });
    }

    const callerRole = (req.user.role || "").toLowerCase();
    const isAdmin = callerRole === "admin" || callerRole === "super admin";

    const query = {};

    if (!isAdmin) {
      query.user = req.user.id;
    }

    if (typeof search === "string" && search.trim()) {
      const trimmed = search.trim();
      const escaped = escapeRegex(trimmed);
      const regex = { $regex: escaped, $options: "i" };
      const orClauses = [];

      if (isValidObjectId(trimmed)) {
        orClauses.push({ _id: trimmed });
        if (isAdmin) orClauses.push({ user: trimmed });
      }

      if (isAdmin) {
        const matchingUsers = await User.find({
          $or: [{ firstName: regex }, { lastName: regex }, { email: regex }],
        }).select("_id");
        if (matchingUsers.length > 0) {
          orClauses.push({ user: { $in: matchingUsers.map((u) => u._id) } });
        }
      }

      if (orClauses.length > 0) {
        query.$or = orClauses;
      } else {
        return res.json({
          success: true,
          page: 1,
          limit: 100,
          total: 0,
          totalPages: 1,
          pagination: { page: 1, limit: 100, total: 0, totalPages: 1 },
          orders: [],
        });
      }
    }

    if (typeof status === "string" && status.trim()) {
      query.status = status.trim();
    }

    if (typeof paymentStatus === "string" && paymentStatus.trim()) {
      const matchingPayments = await Payment.find({
        status: paymentStatus.trim(),
      }).select("_id");
      query.payment = { $in: matchingPayments.map((p) => p._id) };
    }

    if (startDate || endDate) {
      query.createdAt = {};
      if (startDate) query.createdAt.$gte = new Date(startDate);
      if (endDate) query.createdAt.$lte = new Date(endDate);
    }

    const { page, limit, skip } = parsePagination(req.query, {
      defaultLimit: 100,
      maxLimit: 500,
    });

    const [rawOrders, total] = await Promise.all([
      Order.find(query)
        .populate("user", "firstName lastName email phone")
        .populate("address")
        .populate({ path: "orderItems", populate: { path: "product" } })
        .populate("offer")
        .populate("payment")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit),
      Order.countDocuments(query),
    ]);

    const orders = enrichOrderUsers(rawOrders).map((orderObj) => {
      if (!orderObj.address && orderObj.shippingAddress) {
        orderObj.address = orderObj.shippingAddress;
      }
      return orderObj;
    });

    const totalPages = Math.max(1, Math.ceil(total / limit));

    res.json({
      success: true,
      page,
      limit,
      total,
      totalPages,
      pagination: { page, limit, total, totalPages },
      orders,
    });
  } catch (error) {
    return handleControllerError(res, error, "Get All Orders Error");
  }
};

// Confirm order payment, consume coupon usage & enqueue async invoice email (Idempotent & Atomic)
export const confirmOrderPayment = async (orderId, { changedBy = null } = {}) => {
  try {
    const initialOrder = await Order.findById(orderId)
      .populate("user", "firstName lastName email")
      .populate("address")
      .populate({
        path: "orderItems",
        populate: { path: "product", select: "name price" },
      });

    if (!initialOrder) {
      return { success: false, statusCode: 404, message: "Order not found" };
    }

    if (!initialOrder.user) {
      return { success: false, statusCode: 400, message: "Order has no assigned user" };
    }

    const effectiveAddress = initialOrder.address || initialOrder.shippingAddress;
    if (!effectiveAddress) {
      return { success: false, statusCode: 400, message: "Order has no assigned address" };
    }

    if (["confirmed", "processing", "shipped", "delivered"].includes(initialOrder.status)) {
      return {
        success: true,
        alreadyConfirmed: true,
        message: "Order already confirmed",
        order: initialOrder,
      };
    }

    if (
      ["cancelled", "refunded", "partially_refunded", "expired", "returned"].includes(
        initialOrder.status
      )
    ) {
      return {
        success: false,
        statusCode: 400,
        message: `Cannot confirm a ${initialOrder.status} order`,
      };
    }

    const now = new Date();
    const txOutcome = await withTransaction(async (session) => {
      const claimedOrder = await Order.findOneAndUpdate(
        { _id: orderId, status: { $in: ["pending_payment", "pending"] } },
        {
          $set: {
            status: "confirmed",
            paidAt: initialOrder.paidAt || now,
            reservationExpiresAt: null,
            "statusDates.confirmed": now,
          },
          $push: {
            statusHistory: {
              status: "confirmed",
              shipmentStatus: initialOrder.shipmentStatus || "pending",
              note: "Payment confirmed",
              changedBy,
              timestamp: now,
            },
          },
        },
        { new: true, session: session || undefined }
      );

      if (!claimedOrder) {
        return { claimed: false };
      }

      // Permanently consume reserved coupons and move Offer reserved_count -> used_count
      const reservedUsages = await CouponUsage.find({
        orderId: claimedOrder._id,
        status: "reserved",
      }).session(session || null);

      for (const usage of reservedUsages) {
        const updatedUsage = await CouponUsage.findOneAndUpdate(
          { _id: usage._id, status: "reserved" },
          { $set: { status: "consumed", usedAt: now } },
          { new: true, session: session || undefined }
        );
        if (updatedUsage && usage.couponId) {
          const decremented = await Offer.findOneAndUpdate(
            { _id: usage.couponId, reserved_count: { $gt: 0 } },
            { $inc: { used_count: 1, reserved_count: -1 } },
            { session: session || undefined }
          );
          if (!decremented) {
            await Offer.findByIdAndUpdate(
              usage.couponId,
              { $inc: { used_count: 1 } },
              { session: session || undefined }
            );
          }
        }
      }

      return { claimed: true };
    });

    if (!txOutcome.claimed) {
      const latestOrder = await Order.findById(orderId)
        .populate("user", "firstName lastName email")
        .populate("address")
        .populate({
          path: "orderItems",
          populate: { path: "product", select: "name price" },
        });
      if (latestOrder && ["confirmed", "processing", "shipped", "delivered"].includes(latestOrder.status)) {
        return {
          success: true,
          alreadyConfirmed: true,
          message: "Order already confirmed",
          order: latestOrder,
        };
      }
      return {
        success: false,
        statusCode: 400,
        message: `Cannot confirm a ${latestOrder?.status || "non-pending"} order`,
      };
    }

    const populatedConfirmed = await Order.findById(orderId)
      .populate("user", "firstName lastName email")
      .populate("address")
      .populate({
        path: "orderItems",
        populate: { path: "product", select: "name price" },
      });

    // Dispatch invoice generation + SMTP delivery asynchronously, and sync Shiprocket fulfillment for paid orders
    enqueueOrderInvoice(orderId);
    enqueueShiprocketOrderSync(orderId);

    const confirmedDoc = populatedConfirmed || initialOrder;
    const confCustomerName = confirmedDoc?.user
      ? `${confirmedDoc.user.firstName || ""} ${confirmedDoc.user.lastName || ""}`.trim()
      : "";
    await notifyOrderEvent({
      action: "confirmed",
      order: confirmedDoc,
      amount: confirmedDoc?.total_amount,
      customerName: confCustomerName,
    });

    return {
      success: true,
      invoiceQueued: true,
      message: "Order confirmed successfully.",
      order: populatedConfirmed || initialOrder,
    };
  } catch (error) {
    logger.error("Confirm Order Error", {
      orderId: String(orderId || ""),
      error: error?.message,
    });
    return { success: false, statusCode: 500, message: "Internal server error" };
  }
};

// Manually Update Shipment Details (Admin only)
export const updateShipment = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: "Invalid order ID" });
    }

    const { status, trackingId, courierName, expectedDelivery } = req.body || {};
    const allowedShipmentStatuses = [
      "pending",
      "packed",
      "shipped",
      "out-for-delivery",
      "delivered",
    ];
    if (status && !allowedShipmentStatuses.includes(status)) {
      return res.status(400).json({ message: "Invalid shipment status" });
    }

    const order = await Order.findById(req.params.id)
      .populate("user", "firstName lastName email")
      .populate("address")
      .populate("payment");

    if (!order) return res.status(404).json({ message: "Order not found" });

    const callerRole = (req.user?.role || "").toLowerCase();
    if (!["admin", "super admin"].includes(callerRole)) {
      return res
        .status(403)
        .json({ message: "Only admin or super-admin can update shipment" });
    }

    const blocked = status && status !== "pending" ? fulfilmentBlock(order) : null;
    if (blocked) return res.status(400).json(blocked);

    const now = new Date();
    if (status) {
      order.shipmentStatus = status;
      order.shipmentUpdatedAt = now;
      order.statusDates.set(status, now);
      if (status === "delivered") {
        order.deliveredAt = now;
        if (["pending", "confirmed", "processing", "shipped"].includes(order.status)) {
          order.status = "delivered";
          order.statusDates.set("delivered", now);
        }
      } else if (
        status === "shipped" &&
        ["pending", "confirmed", "processing"].includes(order.status)
      ) {
        order.status = "shipped";
        order.statusDates.set("shipped", now);
      } else if (status === "packed" && order.status === "confirmed") {
        order.status = "processing";
        order.statusDates.set("processing", now);
      }
      order.statusHistory.push({
        status: order.status,
        shipmentStatus: order.shipmentStatus,
        note: `Shipment updated to ${status}`,
        changedBy: req.user._id,
        timestamp: now,
      });
    }

    if (typeof courierName === "string") order.courierName = courierName.trim();
    if (typeof trackingId === "string") order.trackingId = trackingId.trim();
    if (expectedDelivery) order.expectedDelivery = expectedDelivery;

    await order.save();

    if (status && ["shipped", "out-for-delivery", "delivered"].includes(status)) {
      await notifyOrderEvent({
        action: status,
        order,
        amount: order.total_amount,
        customerName: getDisplayName(order.user),
      });
    } else if (status === "packed" && order.status === "processing") {
      await notifyOrderEvent({
        action: "processing",
        order,
        amount: order.total_amount,
        customerName: getDisplayName(order.user),
      });
    }

    const userName = getDisplayName(order.user);
    if (order.user?.email && status) {
      const subject = `Shipment Update — Order #${order._id}`;
      const text = `Dear ${userName}, your shipment status has been updated to ${status}.`;
      const html = `
        <div style="font-family: Arial, Helvetica, sans-serif; padding: 20px; color: #333;">
          <h2 style="color:#0D6EFD; margin-bottom: 10px;">Shipment Update</h2>
          <p style="font-size: 15px;">Hello <b>${userName}</b>,<br>Your shipment status has been updated.</p>
          <div style="background: #F4F6FA; padding: 12px 15px; border-radius: 6px; margin-top: 10px; font-size: 14px;">
            <p style="margin:5px 0;"><strong>Order ID:</strong> ${order._id}</p>
            <p style="margin:5px 0;"><strong>Current Status:</strong> ${status}</p>
            ${order.courierName ? `<p style="margin:5px 0;"><strong>Courier:</strong> ${order.courierName}</p>` : ""}
            ${order.expectedDelivery ? `<p style="margin:5px 0;"><strong>Expected Delivery:</strong> ${new Date(order.expectedDelivery).toLocaleDateString()}</p>` : ""}
          </div>
        </div>
      `;
      enqueueEmail({
        to: order.user.email,
        subject,
        text,
        html,
        context: "Shipment update email",
        meta: { orderId: String(order._id) },
      });
    }

    res.json({
      success: true,
      message: "Shipment details updated successfully",
      order,
    });
  } catch (error) {
    return handleControllerError(res, error, "Shipment Update Error");
  }
};

// Physical Return & Inspection Lifecycle (Admin Only)
export const updateReturnStatus = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid order ID" });
    }

    const allowedReturnStatuses = [
      "requested",
      "approved",
      "pickup_scheduled",
      "received",
      "qc_passed",
      "qc_failed",
      "restocked",
    ];
    const nextReturnStatus = asNonEmptyString(req.body?.returnStatus);
    const note = asNonEmptyString(req.body?.note) || `Return updated to ${nextReturnStatus}`;

    if (!nextReturnStatus || !allowedReturnStatuses.includes(nextReturnStatus)) {
      return res.status(400).json({ success: false, message: "Invalid returnStatus value" });
    }

    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ success: false, message: "Order not found" });

    if (!hasLeftWarehouse(order)) {
      return res.status(400).json({
        success: false,
        message: "Only an order that was shipped can be returned. Cancel or refund this one instead.",
        code: "NOT_SHIPPED",
      });
    }

    const now = new Date();
    order.returnStatus = nextReturnStatus;
    order.returnHistory.push({
      returnStatus: nextReturnStatus,
      note,
      changedBy: req.user._id,
      timestamp: now,
    });

    if (["received", "qc_passed", "restocked"].includes(nextReturnStatus) && order.status === "delivered") {
      order.status = "returned";
      order.statusDates.set("returned", now);
      order.statusHistory.push({
        status: "returned",
        shipmentStatus: order.shipmentStatus,
        note,
        changedBy: req.user._id,
        timestamp: now,
      });
    }

    // Only restore physical inventory on explicit restocked transition when not already released
    if (nextReturnStatus === "restocked" && !order.stockReleasedAt) {
      await releaseOrderStockOnce(order, {
        requireReserved: false,
        type: "RETURN_RECEIVED",
        reason: note,
        createdBy: req.user._id,
        releaseCoupon: false,
      });
    }

    await order.save();

    res.json({
      success: true,
      message: `Return status updated to ${nextReturnStatus}`,
      order,
    });
  } catch (error) {
    return handleControllerError(res, error, "Update Return Status Error");
  }
};

// Manual admin trigger to release expired reservations immediately
export const triggerReleaseExpiredReservations = async (req, res) => {
  try {
    const result = await releaseExpiredOrderReservations();
    res.json({
      success: true,
      message: `Released ${result.expiredCount} expired reservation(s)`,
      ...result,
    });
  } catch (error) {
    return handleControllerError(res, error, "Release Expired Reservations Error");
  }
};

/** Admin "confirm": only for an order whose money really arrived. Razorpay is asked when we have no record of it. */
export const confirmPaidOrder = async (orderId, { changedBy = null } = {}) => {
  const order = await Order.findById(orderId).populate("payment");
  if (!order) return { success: false, statusCode: 404, message: "Order not found" };
  if (["pending_payment", "pending"].includes(order.status)) {
    const gateway = await syncOrderPayments(order._id);
    if (gateway.state !== "paid") return { ...fulfilmentBlock({ status: order.status }), statusCode: 400 };
    await Order.updateOne({ _id: order._id }, { $set: { payment: gateway.payment._id } });
  }
  return confirmOrderPayment(orderId, { changedBy });
};

/** Razorpay could not deliver a refund: take it off our books and tell the admins to send it again. */
export const undoFailedRefund = async (paymentId, refundEntity) => {
  const refundId = refundEntity?.id;
  if (!refundId) return { success: true };
  const payment = await claimRefundLock(paymentId);
  if (!payment) return { success: false, message: "A refund for this payment is still being saved" };
  try {
    const record = payment.refunds.find((r) => r.refundId === refundId);
    if (record?.failedAt) return { success: true };

    const amount = record ? record.amount : Number(refundEntity.amount || 0) / 100;
    if (record) {
      const now = new Date();
      const refundedAmount = Number(Math.max(0, (payment.refundedAmount || 0) - amount).toFixed(2));
      await Payment.updateOne(
        { _id: payment._id, "refunds.refundId": refundId },
        {
          $set: {
            refundedAmount,
            status: refundedAmount > 0 ? "partially_refunded" : "paid",
            "refunds.$.failedAt": now,
          },
        }
      );

      const order = await Order.findOne({ payment: payment._id });
      if (order) {
        const wasFull = order.status === "refunded";
        order.refundedAmount = refundedAmount;
        if (["refunded", "partially_refunded"].includes(order.status)) {
          if (hasLeftWarehouse(order)) {
            order.status = order.shipmentStatus === "delivered" ? "delivered" : "shipped";
          } else if (wasFull) {
            // Its stock was already given back, so it stays closed
            order.status = "cancelled";
          } else {
            order.status = refundedAmount > 0 ? "partially_refunded" : "confirmed";
          }
        }
        order.statusHistory.push({
          status: order.status,
          shipmentStatus: order.shipmentStatus,
          note: `Refund of Rs. ${amount} failed at Razorpay and must be sent again`,
          timestamp: now,
        });
        await order.save();
      }
    }

    await notifyPaymentEvent({
      action: "refund_failed",
      orderId: payment.order,
      paymentId: payment._id,
      amount,
      reason: "Razorpay could not complete the refund",
      eventIdSuffix: refundId,
    });
    notifyAdmins({
      subject: "ACTION NEEDED: a refund failed",
      text: `Razorpay could not complete the refund of Rs. ${amount} for order ${payment.order}. The customer has not received it. Send it again from Billing or Razorpay. Refund: ${refundId}.`,
      meta: { orderId: String(payment.order || "") },
    });
    return { success: true };
  } finally {
    await releaseRefundLock(payment._id).catch(() => {});
  }
};

// Refund order payment (Supports partial & full refunds; keeps payment & order states aligned; enforces physical return restock policy)
export const refundOrderPayment = async (
  orderId,
  amount,
  { changedBy = null, skipGateway = false, reason = null, refundId = null, paymentId = null } = {}
) => {
  let lockedPaymentId = null;
  try {
    const linkedOrder = await Order.findById(orderId).select("payment");
    const targetPaymentId = linkedOrder?.payment?._id || linkedOrder?.payment || null;
    if (paymentId && targetPaymentId && String(paymentId) !== String(targetPaymentId)) {
      // The refund was for another attempt on this order; the order's own payment is untouched
      return { success: true, alreadyRefunded: true, message: "Refund belongs to another payment attempt" };
    }
    if (targetPaymentId) {
      const claimed = await claimRefundLock(targetPaymentId);
      if (!claimed) {
        return {
          success: false,
          statusCode: 409,
          message: "A refund for this order is already in progress",
        };
      }
      lockedPaymentId = targetPaymentId;
    }

    // Read after taking the lock so the refunded total below is current
    const order = await Order.findById(orderId)
      .populate("user", "firstName lastName email")
      .populate("payment");
    if (!order) {
      return { success: false, statusCode: 404, message: "Order not found" };
    }

    if (order.status === "refunded") {
      return {
        success: true,
        alreadyRefunded: true,
        message: "Order already refunded",
        order,
      };
    }

    // Razorpay reports refunds we started ourselves as well: count each refund once
    if (refundId && order.payment?.refunds?.some((r) => r.refundId === refundId)) {
      return {
        success: true,
        alreadyRefunded: true,
        message: "Refund already recorded",
        order,
      };
    }

    const alreadyRefunded = Number(
      order.payment?.refundedAmount ?? order.refundedAmount ?? 0
    );
    const remainingRefundable = Number(
      Math.max(0, order.total_amount - alreadyRefunded).toFixed(2)
    );

    if (remainingRefundable <= 0) {
      return {
        success: false,
        statusCode: 400,
        message: "Order has already been fully refunded",
      };
    }

    const refundAmount =
      amount !== undefined && amount !== null ? Number(amount) : remainingRefundable;

    if (
      !Number.isFinite(refundAmount) ||
      refundAmount <= 0 ||
      refundAmount > remainingRefundable + 0.005
    ) {
      return {
        success: false,
        statusCode: 400,
        message: `Refund amount must be positive and cannot exceed remaining Rs. ${remainingRefundable}`,
      };
    }

    const boundedRefundAmount = Math.min(refundAmount, remainingRefundable);
    let gatewayRefundId = refundId;

    if (
      !skipGateway &&
      order.payment?.razorpayOrderId &&
      !["paid", "partially_refunded"].includes(order.payment.status)
    ) {
      return {
        success: false,
        statusCode: 400,
        message: "This order has no completed payment to refund",
      };
    }

    if (
      !skipGateway &&
      order.payment?.razorpayPaymentId &&
      ["paid", "partially_refunded"].includes(order.payment.status)
    ) {
      if (!isRazorpayConfigured()) {
        return { success: false, statusCode: 500, message: "Payment gateway not configured" };
      }
      const refund = await razorpayInstance.payments.refund(order.payment.razorpayPaymentId, {
        amount: Math.round(boundedRefundAmount * 100),
      });
      gatewayRefundId = refund?.id || null;
      await notifyPaymentEvent({
        action: "refund_initiated",
        orderId: order._id,
        paymentId: order.payment?._id || order.payment,
        amount: boundedRefundAmount,
        eventIdSuffix: gatewayRefundId || String(Date.now()),
      });
    }

    const newRefundedTotal = Number((alreadyRefunded + boundedRefundAmount).toFixed(2));
    const isFullRefund = newRefundedTotal >= order.total_amount - 0.005;
    const targetPaymentStatus = isFullRefund ? "refunded" : "partially_refunded";
    const targetOrderStatus = isFullRefund ? "refunded" : "partially_refunded";
    const now = new Date();
    const noteText =
      asNonEmptyString(reason) ||
      `${isFullRefund ? "Full" : "Partial"} refund Rs. ${boundedRefundAmount} (Total refunded: Rs. ${newRefundedTotal})`;

    if (order.payment) {
      await Payment.findByIdAndUpdate(order.payment._id || order.payment, {
        $set: {
          status: targetPaymentStatus,
          refundedAmount: newRefundedTotal,
          ...(gatewayRefundId ? { refundId: gatewayRefundId } : {}),
        },
        $push: {
          refunds: {
            refundId: gatewayRefundId,
            amount: boundedRefundAmount,
            reason: noteText,
            createdBy: changedBy,
            createdAt: now,
          },
        },
      });
    }

    // Physical inventory restock rule:
    // - Pre-shipment full refund (never shipped/delivered) releases reserved stock immediately
    // - Post-shipment refund keeps stock un-restocked unless RETURN_INVENTORY_RESTOCK_ON_REFUND=true (physical return workflow handles QC + restock)
    const pricing = getPricingConfig();
    const wasShippedOrDelivered = hasLeftWarehouse(order);

    if (
      isFullRefund &&
      order.stockReserved &&
      !order.stockReleasedAt &&
      (!wasShippedOrDelivered || pricing.returnInventoryRestockOnRefund)
    ) {
      await releaseOrderStockOnce(order, {
        type: wasShippedOrDelivered ? "RETURN_RECEIVED" : "ORDER_RELEASED",
        reason: noteText,
        createdBy: changedBy,
        releaseCoupon: false,
      });
    }

    order.refundedAmount = newRefundedTotal;
    order.status = targetOrderStatus;
    order.statusDates.set(targetOrderStatus, now);
    order.statusHistory.push({
      status: targetOrderStatus,
      shipmentStatus: order.shipmentStatus,
      note: noteText,
      changedBy,
      timestamp: now,
    });
    await order.save();

    if (isFullRefund && !wasShippedOrDelivered) cancelCourierBooking(order);

    await notifyPaymentEvent({
      action: "refund_completed",
      orderId: order._id,
      paymentId: order.payment?._id || order.payment,
      amount: boundedRefundAmount,
      eventIdSuffix: gatewayRefundId || String(newRefundedTotal),
    });

    if (order.user?.email) {
      const userName = getDisplayName(order.user);
      enqueueEmail({
        to: order.user.email,
        subject: `Order #${order._id} ${isFullRefund ? "Refunded" : "Partially Refunded"}`,
        text: `Hi ${userName}, a refund of ₹${boundedRefundAmount} for Order ID ${order._id} has been processed.`,
        context: "Refund email",
        meta: { orderId: String(order._id) },
      });
    }

    return {
      success: true,
      partial: !isFullRefund,
      refundedAmount: newRefundedTotal,
      message: isFullRefund
        ? "Order fully refunded and email sent"
        : `Partial refund of Rs. ${boundedRefundAmount} processed`,
      order,
    };
  } catch (error) {
    const gatewayMessage = error?.error?.description;
    await notifyPaymentEvent({
      action: "refund_failed",
      orderId,
      amount,
      reason: gatewayMessage || error?.message || "Refund failed",
      eventIdSuffix: String(Date.now()),
    });
    logger.error("Refund Order Error", {
      orderId: String(orderId || ""),
      error: gatewayMessage || error?.message,
    });
    return {
      success: false,
      statusCode: gatewayMessage ? 502 : 500,
      message: gatewayMessage ? `Razorpay refused the refund: ${gatewayMessage}` : "Internal server error",
    };
  } finally {
    if (lockedPaymentId) await releaseRefundLock(lockedPaymentId).catch(() => {});
  }
};
