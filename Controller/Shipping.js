import Address from "../Models/Address.js";
import Offer from "../Models/Offer.js";
import Product from "../Models/Product.js";
import {
  calculateCouponDiscount,
  calculateEligibleSubtotal,
  getActivePricingSettings,
  roundCurrency,
} from "../Utils/pricingConfig.js";
import { asNonEmptyString, escapeRegex, handleControllerError, isValidObjectId } from "../Utils/validation.js";
import {
  assignAdminCourierToOrder,
  calculateDynamicShipping,
  createShipmentForPaidOrder,
  getAvailableShiprocketCouriers,
  getOrderServiceableCouriers,
  getShiprocketProviderStatus,
  handleShiprocketWebhookEvent,
  testAdminShippingRate,
} from "../Services/shipping/ShiprocketService.js";
import { SHIPPING_ERROR_CODES, ShippingError, normalizePincode } from "../Services/shipping/shippingUtils.js";

const findVariantOnProduct = (prod, { variantId, color, size }) => {
  const variants = prod?.variants || [];
  if (variants.length === 0) return null;
  if (variantId && isValidObjectId(String(variantId))) {
    const byId = variants.find((v) => String(v._id) === String(variantId));
    if (byId) return byId;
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

/**
 * Authoritative Customer Shipping Quote Endpoint
 * POST /api/shipping/quote
 */
export const createShippingQuote = async (req, res) => {
  try {
    const body = req.body || {};
    const rawAddressId = body.addressId;
    const rawItems = body.items;
    const rawOrderCoupon = asNonEmptyString(body.couponCode);

    const FORBIDDEN_FIELDS = [
      "shippingAmount",
      "shipping_amount",
      "price",
      "subtotal",
      "discountAmount",
      "couponDiscount",
      "totalAmount",
      "total_amount",
    ];
    const topForbidden = FORBIDDEN_FIELDS.find((k) => body[k] !== undefined);
    const itemForbidden = Array.isArray(rawItems)
      ? rawItems.some((it) => it && typeof it === "object" && FORBIDDEN_FIELDS.some((k) => it[k] !== undefined))
      : false;
    if (topForbidden || itemForbidden) {
      return res.status(400).json({
        success: false,
        message: "Shipping quote requests cannot specify client price, discount, or shipping amounts",
        code: "CLIENT_PRICING_FORBIDDEN",
      });
    }

    if (!Array.isArray(rawItems) || rawItems.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Cart items are required for shipping calculation",
        code: "ITEMS_REQUIRED",
      });
    }

    const userId = String(req.user?._id || req.user?.id || "");
    const callerRole = (req.user?.role || "").toLowerCase();
    const isAdmin = callerRole === "admin" || callerRole === "super admin";

    let resolvedAddressId = null;
    let destinationPincode = normalizePincode(body.pincode);

    if (rawAddressId) {
      if (!isValidObjectId(String(rawAddressId))) {
        return res.status(400).json({
          success: false,
          message: "Invalid addressId",
          code: "INVALID_ADDRESS",
        });
      }
      const addressQuery = isAdmin
        ? { _id: rawAddressId }
        : { _id: rawAddressId, user_id: userId };
      const addressDoc = await Address.findOne(addressQuery).lean();
      if (!addressDoc) {
        return res.status(403).json({
          success: false,
          message: "Shipping address not found or does not belong to user",
          code: "ADDRESS_OWNERSHIP_ERROR",
        });
      }
      resolvedAddressId = addressDoc._id;
      destinationPincode = normalizePincode(body.pincode || addressDoc.pincode);
    }

    if (!destinationPincode) {
      return res.status(400).json({
        success: false,
        message: "Valid 6-digit destination pincode is required",
        code: SHIPPING_ERROR_CODES.INVALID_PINCODE,
      });
    }

    const cartLines = [];
    let subtotal = 0;

    for (const entry of rawItems) {
      const productId = entry?.productId || entry?.product;
      const variantId = entry?.variantId || entry?.variant;
      const qty = Number(entry?.quantity);

      if (!isValidObjectId(String(productId || ""))) {
        return res.status(400).json({
          success: false,
          message: "Each cart item requires a valid productId",
          code: "INVALID_PRODUCT_ID",
        });
      }
      if (!Number.isInteger(qty) || qty < 1 || qty > 1000) {
        return res.status(400).json({
          success: false,
          message: "Each item quantity must be an integer between 1 and 1000",
          code: "INVALID_QUANTITY",
        });
      }

      const prod = await Product.findOne({ _id: productId, isActive: { $ne: false } }).lean();
      if (!prod || prod.status !== "Available") {
        return res.status(400).json({
          success: false,
          message: `Product is unavailable`,
          code: "PRODUCT_UNAVAILABLE",
        });
      }

      const variantObj = findVariantOnProduct(prod, {
        variantId,
        color: asNonEmptyString(entry?.color),
        size: asNonEmptyString(entry?.size),
      });
      if (!variantObj) {
        return res.status(400).json({
          success: false,
          message: `Invalid variant selected for "${prod.name}"`,
          code: "INVALID_VARIANT",
        });
      }

      if (Number(variantObj.stock || 0) < qty) {
        return res.status(409).json({
          success: false,
          message: `Insufficient stock for "${prod.name}"`,
          code: "INSUFFICIENT_STOCK",
        });
      }

      const unitPrice = Number(variantObj.price || 0);
      subtotal += unitPrice * qty;
      cartLines.push({
        productId: String(prod._id),
        productCategory: prod.category ? String(prod.category) : null,
        productName: prod.name,
        variantId: String(variantObj._id),
        color: asNonEmptyString(entry?.color) || "",
        size: asNonEmptyString(entry?.size) || "",
        quantity: qty,
        unitPrice,
        shipping: prod.shipping || {},
        requestedCouponCode: asNonEmptyString(entry?.couponCode || entry?.appliedCoupon) || null,
      });
    }

    subtotal = roundCurrency(subtotal);

    // Compute backend coupon discount preview for accurate free-shipping threshold check
    let totalDiscount = 0;
    const now = new Date();
    if (rawOrderCoupon) {
      const offer = await Offer.findOne({
        couponcode: { $regex: `^${escapeRegex(rawOrderCoupon)}$`, $options: "i" },
        isActive: { $ne: false },
        expiry_date: { $gt: now },
      }).lean();
      if (offer) {
        const { eligibleSubtotal } = calculateEligibleSubtotal(cartLines, offer);
        if (!offer.min_order_amount || eligibleSubtotal >= offer.min_order_amount) {
          totalDiscount = calculateCouponDiscount(offer, eligibleSubtotal);
        }
      }
    } else {
      const grouped = new Map();
      cartLines.forEach((l, idx) => {
        if (!l.requestedCouponCode) return;
        const key = l.requestedCouponCode.trim().toLowerCase();
        if (!grouped.has(key)) grouped.set(key, { raw: l.requestedCouponCode.trim(), lines: [] });
        grouped.get(key).lines.push(idx);
      });
      for (const { raw, lines } of grouped.values()) {
        const offer = await Offer.findOne({
          couponcode: { $regex: `^${escapeRegex(raw)}$`, $options: "i" },
          isActive: { $ne: false },
          expiry_date: { $gt: now },
        }).lean();
        if (!offer) continue;
        const { eligibleIndices, eligibleSubtotal } = calculateEligibleSubtotal(
          lines.map((idx) => cartLines[idx]),
          offer
        );
        if (eligibleIndices.length === lines.length && (!offer.min_order_amount || eligibleSubtotal >= offer.min_order_amount)) {
          totalDiscount += calculateCouponDiscount(offer, eligibleSubtotal);
        }
      }
    }

    totalDiscount = roundCurrency(Math.min(totalDiscount, subtotal));
    const discountedSubtotal = roundCurrency(Math.max(0, subtotal - totalDiscount));

    const settings = await getActivePricingSettings();
    const quote = await calculateDynamicShipping({
      userId,
      addressId: resolvedAddressId,
      destinationPincode,
      cartLines,
      discountedSubtotal,
      settings,
      requestId: req.requestId,
      saveQuote: true,
    });

    return res.status(200).json({
      success: true,
      data: {
        quoteId: quote.quoteId,
        provider: quote.provider,
        serviceable: quote.serviceable,
        shippingAmount: quote.shippingAmount,
        baseRate: quote.baseRate,
        markup: quote.markup,
        freeShippingApplied: Boolean(quote.freeShippingApplied),
        courier: {
          id: quote.courier?.id ?? null,
          name: quote.courier?.name || "Standard Shipping",
          rate: quote.baseRate,
          estimatedDeliveryDays: quote.courier?.estimatedDeliveryDays ?? null,
        },
        finalShippingFee: quote.shippingAmount,
        chargeWeightKg: quote.chargeWeightKg,
        destinationPincode: quote.destinationPincode,
        expiresAt: quote.expiresAt,
      },
    });
  } catch (error) {
    if (error instanceof ShippingError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
        code: error.code,
      });
    }
    return handleControllerError(res, error, "Shipping Quote Error");
  }
};

/**
 * Admin: Test Live Shiprocket Rate
 * POST /api/shipping/test-quote
 */
export const adminTestShippingQuote = async (req, res) => {
  try {
    const body = req.body || {};
    const result = await testAdminShippingRate({
      destinationPincode: body.destinationPincode || body.pincode,
      weightKg: body.weightKg ?? body.weight,
      lengthCm: body.lengthCm ?? body.length,
      breadthCm: body.breadthCm ?? body.breadth,
      heightCm: body.heightCm ?? body.height,
      cod: String(body.paymentMethod || "").toUpperCase() === "COD" || Number(body.cod) === 1 ? 1 : 0,
      declaredValue: body.declaredValue || 0,
      requestId: req.requestId,
    });

    return res.status(200).json({
      success: true,
      data: result,
    });
  } catch (error) {
    if (error instanceof ShippingError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
        code: error.code,
      });
    }
    return handleControllerError(res, error, "Admin Test Shipping Rate Error");
  }
};

/**
 * Admin: Safe Non-Secret Shipping Config
 * GET /api/shipping/config
 */
export const getAdminShippingConfig = async (_req, res) => {
  try {
    const settings = await getActivePricingSettings();
    return res.status(200).json({
      success: true,
      data: {
        shippingProvider: settings.shippingProvider,
        shippingEnabled: Boolean(settings.shippingEnabled),
        pickupPincode: settings.pickupPincode || "641664",
        pickupLocation: settings.pickupLocation || "Palladam",
        shippingQuoteTtlSeconds: Number(settings.shippingQuoteTtlSeconds || 300),
        shippingMarkupType: settings.shippingMarkupType || "flat",
        shippingMarkupValue: Number(settings.shippingMarkupValue || 0),
        freeShippingEnabled: Boolean(settings.freeShippingEnabled),
        freeShippingThreshold: Number(settings.freeShippingThreshold || 0),
        fallbackShippingEnabled: Boolean(settings.fallbackShippingEnabled),
        fallbackShippingFee: Number(settings.fallbackShippingFee || 0),
        defaultPackageWeightKg: Number(settings.defaultPackageWeightKg || 0.5),
        defaultPackageLengthCm: Number(settings.defaultPackageLengthCm || 30),
        defaultPackageBreadthCm: Number(settings.defaultPackageBreadthCm || 25),
        defaultPackageHeightCm: Number(settings.defaultPackageHeightCm || 5),
        courierSelectionMode: settings.courierSelectionMode || "cheapest",
        allowedCourierIds: Array.isArray(settings.allowedCourierIds) ? settings.allowedCourierIds : [],
        shippingFee: Number(settings.shippingFee || 0),
      },
    });
  } catch (error) {
    return handleControllerError(res, error, "Get Shipping Config Error");
  }
};

/**
 * Admin: Shiprocket Connectivity Status (no credentials exposed)
 * GET /api/shipping/status
 */
export const getShippingStatus = async (req, res) => {
  try {
    const statusData = await getShiprocketProviderStatus({ requestId: req.requestId });
    return res.status(200).json({
      success: true,
      data: statusData,
    });
  } catch (error) {
    return handleControllerError(res, error, "Get Shipping Status Error");
  }
};

/**
 * Admin: Manually Sync/Retry Shiprocket Order for Paid Order
 * POST /api/shipping/orders/:orderId/sync
 */
export const syncPaidOrderShipment = async (req, res) => {
  try {
    if (!isValidObjectId(String(req.params.orderId || ""))) {
      return res.status(400).json({ success: false, message: "Invalid order ID" });
    }
    const result = await createShipmentForPaidOrder(req.params.orderId, {
      requestId: req.requestId,
      forceRetry: Boolean(req.body?.forceRetry),
    });
    return res.status(200).json({
      success: true,
      data: result,
    });
  } catch (error) {
    if (error instanceof ShippingError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
        code: error.code,
      });
    }
    return handleControllerError(res, error, "Sync Order Shipment Error");
  }
};

/**
 * Public Webhook: Shiprocket Tracking Updates
 * POST /api/shipping/webhook/shiprocket
 */
export const shiprocketWebhook = async (req, res) => {
  try {
    const result = await handleShiprocketWebhookEvent({
      headers: req.headers,
      body: req.body || {},
      requestId: req.requestId,
    });
    return res.status(200).json(result);
  } catch (error) {
    if (error instanceof ShippingError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
        code: error.code,
      });
    }
    return handleControllerError(res, error, "Shiprocket Webhook Error");
  }
};

/**
 * Admin: Fetch available Shiprocket couriers with enabled state from StoreSettings
 * GET /api/shipping/couriers
 */
export const getShippingCouriers = async (req, res) => {
  try {
    const result = await getAvailableShiprocketCouriers({ requestId: req.requestId });
    return res.status(200).json({
      success: true,
      data: result.couriers,
      meta: {
        totalCourierCount: result.totalCourierCount,
        returnedCount: result.returnedCount,
        sourceEndpoint: result.sourceEndpoint,
        queryType: result.queryType,
      },
    });
  } catch (error) {
    if (error instanceof ShippingError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
        code: error.code,
      });
    }
    return handleControllerError(res, error, "Get Shiprocket Couriers Error");
  }
};

/**
 * Admin: Fetch approved & serviceable couriers for an existing order
 * GET /api/shipping/orders/:orderId/couriers
 */
export const getOrderCouriers = async (req, res) => {
  try {
    if (!isValidObjectId(String(req.params.orderId || ""))) {
      return res.status(400).json({ success: false, message: "Invalid order ID" });
    }
    const result = await getOrderServiceableCouriers(req.params.orderId, {
      requestId: req.requestId,
    });
    return res.status(200).json({
      success: true,
      data: result,
    });
  } catch (error) {
    if (error instanceof ShippingError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
        code: error.code,
      });
    }
    return handleControllerError(res, error, "Get Order Couriers Error");
  }
};

/**
 * Admin: Assign / re-assign an approved Shiprocket courier to an order (never changes paid customer shipping fee)
 * POST /api/shipping/orders/:orderId/assign-courier
 */
export const assignOrderCourier = async (req, res) => {
  try {
    if (!isValidObjectId(String(req.params.orderId || ""))) {
      return res.status(400).json({ success: false, message: "Invalid order ID" });
    }
    const result = await assignAdminCourierToOrder(req.params.orderId, {
      courierId: req.body?.courierId,
      requestId: req.requestId,
    });
    return res.status(200).json({
      success: true,
      data: result,
    });
  } catch (error) {
    if (error instanceof ShippingError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
        code: error.code,
      });
    }
    return handleControllerError(res, error, "Assign Order Courier Error");
  }
};
