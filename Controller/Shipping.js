import Address from "../Models/Address.js";
import { buildPriceSummary, priceCart } from "../Utils/cartPricing.js";
import { getActivePricingSettings } from "../Utils/pricingConfig.js";
import { handleControllerError, isValidObjectId } from "../Utils/validation.js";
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

/**
 * Authoritative Customer Shipping Quote Endpoint
 * POST /api/shipping/quote
 */
export const createShippingQuote = async (req, res) => {
  try {
    const body = req.body || {};
    const rawAddressId = body.addressId;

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

    const cart = await priceCart(body);
    const settings = await getActivePricingSettings();
    const quote = await calculateDynamicShipping({
      userId,
      addressId: resolvedAddressId,
      destinationPincode,
      cartLines: cart.lines,
      subtotal: cart.subtotal,
      discountedSubtotal: cart.discountedSubtotal,
      settings,
      requestId: req.requestId,
      saveQuote: true,
    });
    const summary = await buildPriceSummary({ cart, settings, shipping: quote });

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
        ...summary,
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
