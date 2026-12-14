import crypto from "crypto";
import Order from "../../Models/Order.js";
import ShippingQuote from "../../Models/ShippingQuote.js";
import WebhookEvent from "../../Models/WebhookEvent.js";
import { getActivePricingSettings, calculateShipping, roundCurrency } from "../../Utils/pricingConfig.js";
import { logger } from "../../Utils/logger.js";
import {
  getShiprocketToken,
  hasShiprocketCredentials,
} from "./ShiprocketAuth.js";
import {
  assignAWB,
  cancelOrders,
  checkServiceability,
  createCustomOrder,
  generateLabel,
  trackShipment,
} from "./ShiprocketClient.js";
import {
  SHIPPING_ERROR_CODES,
  ShippingError,
  applyShippingMarkupAndFreeRule,
  assertValidPincode,
  computeCartFingerprint,
  computeCartShippingMetrics,
  selectCourierFromRates,
} from "./shippingUtils.js";

const buildFallbackResult = ({
  settings,
  totalWeightKg = 0.5,
  destinationPincode = "",
  reason = "fallback",
}) => {
  const fee = roundCurrency(Math.max(0, Number(settings.fallbackShippingFee || 0) || 0));
  return {
    quoteId: null,
    provider: "fallback",
    serviceable: true,
    shippingAmount: fee,
    baseRate: fee,
    markup: 0,
    freeShippingApplied: fee === 0,
    courier: {
      id: null,
      name: "Standard Shipping",
      estimatedDeliveryDays: null,
      zone: null,
      rating: null,
      recommended: false,
    },
    chargeWeightKg: totalWeightKg,
    destinationPincode,
    fetchedAt: new Date(),
    expiresAt: null,
    fallbackReason: reason,
  };
};

export const calculateDynamicShipping = async ({
  userId = null,
  addressId = null,
  destinationPincode,
  cartLines = [],
  discountedSubtotal = 0,
  settings = null,
  requestId = null,
  saveQuote = true,
  cod = 0,
}) => {
  const activeSettings = settings || (await getActivePricingSettings());
  const isDynamicActive =
    activeSettings.shippingEnabled === true &&
    String(activeSettings.shippingProvider || "shiprocket").toLowerCase() === "shiprocket";

  const metrics = computeCartShippingMetrics(cartLines, activeSettings);

  if (!isDynamicActive) {
    const fixedFee = calculateShipping({
      discountedSubtotal,
      settings: activeSettings,
    });
    return {
      quoteId: null,
      provider: "fixed",
      serviceable: true,
      shippingAmount: fixedFee,
      baseRate: fixedFee,
      markup: 0,
      freeShippingApplied: fixedFee === 0,
      courier: {
        id: null,
        name: "Standard Shipping",
        estimatedDeliveryDays: null,
        zone: null,
        rating: null,
        recommended: false,
      },
      chargeWeightKg: metrics.totalWeightKg,
      dimensions: metrics.dimensions,
      destinationPincode: destinationPincode ? String(destinationPincode).trim() : "",
      cartFingerprint: computeCartFingerprint(metrics.lines, destinationPincode || ""),
      fetchedAt: new Date(),
      expiresAt: null,
    };
  }

  const cleanDestPin = assertValidPincode(destinationPincode, "delivery pincode");
  const cleanPickupPin = assertValidPincode(
    activeSettings.pickupPincode || "641664",
    "pickup pincode"
  );
  const cartFingerprint = computeCartFingerprint(metrics.lines, cleanDestPin);

  logger.info("shipping_quote_requested", {
    shippingProvider: "shiprocket",
    requestId,
    destinationPincode: cleanDestPin,
    pickupPincode: cleanPickupPin,
    weightKg: metrics.totalWeightKg,
  });

  try {
    if (!hasShiprocketCredentials()) {
      throw new ShippingError(
        503,
        "Shipping service is currently unavailable.",
        SHIPPING_ERROR_CODES.PROVIDER_NOT_CONFIGURED
      );
    }

    const srRes = await checkServiceability(
      {
        pickup_postcode: cleanPickupPin,
        delivery_postcode: cleanDestPin,
        cod: cod ? 1 : 0,
        weight: metrics.totalWeightKg,
        ...(metrics.dimensions
          ? {
              length: metrics.dimensions.lengthCm,
              breadth: metrics.dimensions.breadthCm,
              height: metrics.dimensions.heightCm,
            }
          : {}),
        declared_value: roundCurrency(discountedSubtotal),
      },
      { requestId }
    );

    const payloadData = srRes?.data || srRes || {};
    const couriers = payloadData?.available_courier_companies || [];
    const recommendedId = payloadData?.recommended_courier_company_id ?? null;

    const selectedCourier = selectCourierFromRates(
      couriers,
      recommendedId,
      process.env.SHIPPING_COURIER_SELECTION || "cheapest"
    );

    if (!selectedCourier) {
      logger.warn("shipping_pincode_unserviceable", {
        shippingProvider: "shiprocket",
        requestId,
        destinationPincode: cleanDestPin,
        weightKg: metrics.totalWeightKg,
      });
      throw new ShippingError(
        422,
        "Delivery is not available for this pincode.",
        SHIPPING_ERROR_CODES.PINCODE_NOT_SERVICEABLE
      );
    }

    const pricing = applyShippingMarkupAndFreeRule({
      baseRate: selectedCourier.rate,
      discountedSubtotal,
      settings: activeSettings,
    });

    const ttlSeconds = Math.max(
      30,
      Math.min(3600, Number(activeSettings.shippingQuoteTtlSeconds || 300))
    );
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlSeconds * 1000);
    const quoteId = crypto.randomUUID();

    if (saveQuote && userId) {
      await ShippingQuote.create({
        user: userId,
        quoteId,
        cartFingerprint,
        addressId: addressId || null,
        destinationPincode: cleanDestPin,
        provider: "shiprocket",
        courierCompanyId: selectedCourier.courierCompanyId,
        courierName: selectedCourier.courierName,
        baseRate: pricing.baseRate,
        markup: pricing.markup,
        finalShippingAmount: pricing.finalShippingAmount,
        chargeWeightKg: selectedCourier.chargeWeight || metrics.totalWeightKg,
        estimatedDeliveryDays: selectedCourier.estimatedDeliveryDays,
        expiresAt,
        providerSnapshot: {
          zone: selectedCourier.zone,
          rating: selectedCourier.rating,
          recommended: selectedCourier.recommended,
          freightCharge: selectedCourier.freightCharge,
        },
      });
    }

    logger.info("shipping_quote_success", {
      shippingProvider: "shiprocket",
      requestId,
      destinationPincode: cleanDestPin,
      weightKg: selectedCourier.chargeWeight || metrics.totalWeightKg,
      courierCompanyId: selectedCourier.courierCompanyId,
      finalShippingAmount: pricing.finalShippingAmount,
    });

    return {
      quoteId,
      provider: "shiprocket",
      serviceable: true,
      shippingAmount: pricing.finalShippingAmount,
      baseRate: pricing.baseRate,
      markup: pricing.markup,
      freeShippingApplied: pricing.freeShippingApplied,
      courier: {
        id: selectedCourier.courierCompanyId,
        name: selectedCourier.courierName,
        estimatedDeliveryDays: selectedCourier.estimatedDeliveryDays,
        zone: selectedCourier.zone,
        rating: selectedCourier.rating,
        recommended: selectedCourier.recommended,
      },
      chargeWeightKg: selectedCourier.chargeWeight || metrics.totalWeightKg,
      dimensions: metrics.dimensions,
      destinationPincode: cleanDestPin,
      cartFingerprint,
      fetchedAt: now,
      expiresAt,
    };
  } catch (err) {
    logger.error("shipping_quote_failed", {
      shippingProvider: "shiprocket",
      requestId,
      destinationPincode: cleanDestPin,
      weightKg: metrics.totalWeightKg,
      errorCode: err?.code || SHIPPING_ERROR_CODES.PROVIDER_UNAVAILABLE,
      message: err?.message,
    });

    const isOutageOrUnconfigured =
      err?.code !== SHIPPING_ERROR_CODES.PINCODE_NOT_SERVICEABLE &&
      err?.code !== SHIPPING_ERROR_CODES.INVALID_PINCODE &&
      err?.code !== SHIPPING_ERROR_CODES.WEIGHT_REQUIRED;

    if (isOutageOrUnconfigured && activeSettings.fallbackShippingEnabled === true) {
      return {
        ...buildFallbackResult({
          settings: activeSettings,
          totalWeightKg: metrics.totalWeightKg,
          destinationPincode: cleanDestPin,
          reason: err?.code || "provider_fallback",
        }),
        dimensions: metrics.dimensions,
        cartFingerprint,
      };
    }

    if (err instanceof ShippingError) throw err;
    throw new ShippingError(
      503,
      "Shipping service is temporarily unavailable. Please try again.",
      SHIPPING_ERROR_CODES.PROVIDER_UNAVAILABLE
    );
  }
};

export const validateShippingQuote = async ({
  quoteId,
  userId,
  cartFingerprint,
  addressId,
}) => {
  if (!quoteId || typeof quoteId !== "string") {
    throw new ShippingError(
      400,
      "Valid shippingQuoteId is required",
      SHIPPING_ERROR_CODES.QUOTE_INVALID
    );
  }

  const quote = await ShippingQuote.findOne({ quoteId: quoteId.trim() }).lean();
  if (!quote) {
    throw new ShippingError(
      400,
      "Shipping quote not found. Please refresh shipping rate.",
      SHIPPING_ERROR_CODES.QUOTE_INVALID
    );
  }

  if (String(quote.user) !== String(userId)) {
    throw new ShippingError(
      403,
      "Shipping quote does not belong to this account",
      SHIPPING_ERROR_CODES.QUOTE_INVALID
    );
  }

  if (!quote.expiresAt || new Date(quote.expiresAt) <= new Date()) {
    throw new ShippingError(
      400,
      "Shipping quote has expired. Please refresh shipping rate.",
      SHIPPING_ERROR_CODES.QUOTE_EXPIRED
    );
  }

  if (addressId && quote.addressId && String(quote.addressId) !== String(addressId)) {
    throw new ShippingError(
      400,
      "Shipping quote does not match the selected delivery address",
      SHIPPING_ERROR_CODES.QUOTE_INVALID
    );
  }

  if (cartFingerprint && quote.cartFingerprint !== cartFingerprint) {
    throw new ShippingError(
      400,
      "Cart items changed since the shipping quote was generated. Please recalculate shipping.",
      SHIPPING_ERROR_CODES.QUOTE_INVALID
    );
  }

  return quote;
};

export const testAdminShippingRate = async ({
  destinationPincode,
  weightKg,
  lengthCm,
  breadthCm,
  heightCm,
  cod = 0,
  declaredValue = 0,
  requestId = null,
}) => {
  const settings = await getActivePricingSettings();
  const cleanDestPin = assertValidPincode(destinationPincode, "destination pincode");
  const cleanPickupPin = assertValidPincode(
    settings.pickupPincode || "641664",
    "pickup pincode"
  );

  const safeWeight = Number(weightKg);
  if (!Number.isFinite(safeWeight) || safeWeight <= 0) {
    throw new ShippingError(
      400,
      "Weight (kg) must be greater than 0",
      SHIPPING_ERROR_CODES.WEIGHT_REQUIRED
    );
  }

  const l = Number(lengthCm);
  const b = Number(breadthCm);
  const h = Number(heightCm);
  const hasDims =
    Number.isFinite(l) && l > 0 && Number.isFinite(b) && b > 0 && Number.isFinite(h) && h > 0;

  if (!hasShiprocketCredentials()) {
    throw new ShippingError(
      503,
      "Shiprocket API credentials are not configured on the backend",
      SHIPPING_ERROR_CODES.PROVIDER_NOT_CONFIGURED
    );
  }

  const srRes = await checkServiceability(
    {
      pickup_postcode: cleanPickupPin,
      delivery_postcode: cleanDestPin,
      cod: cod ? 1 : 0,
      weight: safeWeight,
      ...(hasDims ? { length: l, breadth: b, height: h } : {}),
      declared_value: roundCurrency(declaredValue),
    },
    { requestId }
  );

  const payloadData = srRes?.data || srRes || {};
  const couriers = payloadData?.available_courier_companies || [];
  const recommendedId = payloadData?.recommended_courier_company_id ?? null;

  const selectedCourier = selectCourierFromRates(
    couriers,
    recommendedId,
    process.env.SHIPPING_COURIER_SELECTION || "cheapest"
  );

  if (!selectedCourier) {
    throw new ShippingError(
      422,
      "Delivery is not available for this pincode.",
      SHIPPING_ERROR_CODES.PINCODE_NOT_SERVICEABLE
    );
  }

  const pricing = applyShippingMarkupAndFreeRule({
    baseRate: selectedCourier.rate,
    discountedSubtotal: declaredValue,
    settings,
  });

  const ttlSeconds = Math.max(30, Math.min(3600, Number(settings.shippingQuoteTtlSeconds || 300)));
  const expiresAt = new Date(Date.now() + ttlSeconds * 1000);

  return {
    pickupLocation: settings.pickupLocation || "Palladam",
    pickupPincode: cleanPickupPin,
    destinationPincode: cleanDestPin,
    serviceable: true,
    selectedCourier,
    baseRate: pricing.baseRate,
    markup: pricing.markup,
    finalShippingAmount: pricing.finalShippingAmount,
    freeShippingApplied: pricing.freeShippingApplied,
    chargeWeightKg: selectedCourier.chargeWeight || safeWeight,
    estimatedDeliveryDays: selectedCourier.estimatedDeliveryDays,
    quoteExpiresAt: expiresAt,
    availableCouriersCount: couriers.length,
  };
};

export const getShiprocketProviderStatus = async ({ requestId = null } = {}) => {
  const settings = await getActivePricingSettings();
  const baseInfo = {
    provider: settings.shippingProvider,
    shippingEnabled: Boolean(settings.shippingEnabled),
    pickupLocation: settings.pickupLocation || "Palladam",
    pickupPincode: settings.pickupPincode || "641664",
    credentialsConfigured: hasShiprocketCredentials(),
  };

  if (!hasShiprocketCredentials()) {
    return {
      ...baseInfo,
      status: "not_configured",
      label: "Not Configured",
    };
  }

  try {
    await getShiprocketToken({ requestId });
    return {
      ...baseInfo,
      status: "connected",
      label: "Connected",
    };
  } catch (err) {
    if (err?.code === SHIPPING_ERROR_CODES.AUTH_FAILED) {
      return {
        ...baseInfo,
        status: "auth_failed",
        label: "Authentication Failed",
      };
    }
    return {
      ...baseInfo,
      status: "unavailable",
      label: "Unavailable",
    };
  }
};

export const createShiprocketOrder = async (payload, opts = {}) =>
  createCustomOrder(payload, opts);

export const assignShiprocketAWB = async (shipmentId, courierId = null, opts = {}) =>
  assignAWB({ shipment_id: shipmentId, courier_id: courierId }, opts);

export const generateShiprocketLabel = async (shipmentId, opts = {}) =>
  generateLabel({ shipment_id: shipmentId }, opts);

export const trackShiprocketShipment = async (shipmentId, opts = {}) =>
  trackShipment(shipmentId, opts);

export const cancelShiprocketShipment = async (shiprocketOrderIds, opts = {}) =>
  cancelOrders(shiprocketOrderIds, opts);

/**
 * Post-payment idempotent Shiprocket order creation linked by local order._id.
 * Never triggered during cart, quote, or unpaid checkout.
 */
export const createShipmentForPaidOrder = async (
  orderId,
  { requestId = null, forceRetry = false } = {}
) => {
  const order = await Order.findById(orderId)
    .populate("user", "firstName lastName email phone")
    .populate("address")
    .populate({
      path: "orderItems",
      populate: { path: "product", select: "name shipping" },
    })
    .populate("payment");

  if (!order) {
    throw new ShippingError(404, "Order not found", SHIPPING_ERROR_CODES.QUOTE_INVALID);
  }

  if (order.shiprocketOrderId && !forceRetry) {
    return {
      alreadySynced: true,
      shiprocketOrderId: order.shiprocketOrderId,
      shiprocketShipmentId: order.shiprocketShipmentId,
    };
  }

  const isPaidOrder =
    order.payment?.status === "paid" ||
    ["confirmed", "processing", "shipped", "delivered"].includes(order.status);
  if (!isPaidOrder) {
    throw new ShippingError(
      400,
      "Cannot create Shiprocket order before payment confirmation",
      SHIPPING_ERROR_CODES.PROVIDER_UNAVAILABLE
    );
  }

  const settings = await getActivePricingSettings();
  if (
    settings.shippingProvider !== "shiprocket" ||
    !hasShiprocketCredentials()
  ) {
    return { skipped: true, reason: "shiprocket_not_configured" };
  }

  const addr = order.shippingAddress || order.address || {};
  const userName =
    `${order.user?.firstName || ""} ${order.user?.lastName || ""}`.trim() || "Customer";
  const nameParts = userName.split(/\s+/);
  const firstName = nameParts[0] || "Customer";
  const lastName = nameParts.slice(1).join(" ") || "";

  const linesForMetrics = (order.orderItems || []).map((it) => ({
    productId: it.product?._id || it.product,
    productName: it.productName || it.product?.name || "Item",
    quantity: it.quantity || 1,
    shipping: it.product?.shipping || {},
  }));

  const fallbackWeight = Number(settings.defaultPackageWeightKg || 0.5) || 0.5;
  const fallbackLength = Number(settings.defaultPackageLengthCm || 30) || 30;
  const fallbackBreadth = Number(settings.defaultPackageBreadthCm || 25) || 25;
  const fallbackHeight = Number(settings.defaultPackageHeightCm || 5) || 5;

  let metrics;
  try {
    metrics = computeCartShippingMetrics(linesForMetrics, {
      ...settings,
      defaultPackageWeightKg: fallbackWeight,
      defaultPackageLengthCm: fallbackLength,
      defaultPackageBreadthCm: fallbackBreadth,
      defaultPackageHeightCm: fallbackHeight,
    });
  } catch {
    metrics = {
      totalWeightKg: order.shippingChargeWeightKg || fallbackWeight,
      dimensions: {
        lengthCm: fallbackLength,
        breadthCm: fallbackBreadth,
        heightCm: fallbackHeight,
      },
    };
  }

  const createdDate = new Date(order.createdAt || Date.now());
  const formattedOrderDate = `${createdDate.getFullYear()}-${String(
    createdDate.getMonth() + 1
  ).padStart(2, "0")}-${String(createdDate.getDate()).padStart(2, "0")} ${String(
    createdDate.getHours()
  ).padStart(2, "0")}:${String(createdDate.getMinutes()).padStart(2, "0")}`;

  const orderItemsPayload = (order.orderItems || []).map((it) => ({
    name: String(it.productName || it.product?.name || "Apparel Item").slice(0, 180),
    sku: String(it.sku || it._id),
    units: Number(it.quantity || 1),
    selling_price: Number(it.price || 0),
    discount: Number(it.discount || 0),
    tax: Number(it.taxRateSnapshot || 0),
    hsn: it.hsnCodeSnapshot || "",
  }));

  const payload = {
    order_id: String(order._id),
    order_date: formattedOrderDate,
    pickup_location: settings.pickupLocation || "Palladam",
    billing_customer_name: firstName,
    billing_last_name: lastName,
    billing_address: addr.street || "Address Line",
    billing_city: addr.city || "Tiruppur",
    billing_pincode: String(addr.pincode || order.shippingDestinationPincode || ""),
    billing_state: addr.state || "Tamil Nadu",
    billing_country: addr.country || "India",
    billing_email: order.user?.email || "noreply@labelaadvi.com",
    billing_phone: String(addr.phone || order.user?.phone || "").replace(/\D/g, "").slice(-10),
    shipping_is_billing: true,
    order_items: orderItemsPayload,
    payment_method: "Prepaid",
    shipping_charges: Number(order.shipping_amount || 0),
    total_discount: Number(order.couponDiscount || 0),
    sub_total: roundCurrency(order.subtotal || order.total_amount || 0),
    length: metrics.dimensions?.lengthCm || fallbackLength,
    breadth: metrics.dimensions?.breadthCm || fallbackBreadth,
    height: metrics.dimensions?.heightCm || fallbackHeight,
    weight: order.shippingChargeWeightKg || metrics.totalWeightKg || fallbackWeight,
  };

  try {
    const srOrder = await createCustomOrder(payload, { requestId });
    const srOrderId = Number(srOrder?.order_id || 0) || null;
    const srShipmentId = Number(srOrder?.shipment_id || 0) || null;
    const awb = srOrder?.awb_code ? String(srOrder.awb_code).trim() : null;
    const courier = srOrder?.courier_name
      ? String(srOrder.courier_name).trim()
      : order.shippingCourierName || order.courierName || null;

    await Order.findByIdAndUpdate(order._id, {
      $set: {
        ...(srOrderId ? { shiprocketOrderId: srOrderId } : {}),
        ...(srShipmentId ? { shiprocketShipmentId: srShipmentId } : {}),
        ...(awb ? { trackingId: awb } : {}),
        ...(courier ? { courierName: courier } : {}),
        shiprocketSyncStatus: "synced",
        shiprocketSyncError: null,
        shiprocketSyncedAt: new Date(),
      },
    });

    logger.info("shipment_created", {
      shippingProvider: "shiprocket",
      requestId,
      orderId: String(order._id),
      shiprocketOrderId: srOrderId,
      shiprocketShipmentId: srShipmentId,
    });

    return {
      alreadySynced: false,
      shiprocketOrderId: srOrderId,
      shiprocketShipmentId: srShipmentId,
      trackingId: awb,
      courierName: courier,
    };
  } catch (err) {
    await Order.findByIdAndUpdate(order._id, {
      $set: {
        shiprocketSyncStatus: "failed",
        shiprocketSyncError: String(err?.message || "Shiprocket sync failed").slice(0, 300),
      },
    }).catch(() => {});

    logger.error("shipment_creation_failed", {
      shippingProvider: "shiprocket",
      requestId,
      orderId: String(order._id),
      errorCode: err?.code || SHIPPING_ERROR_CODES.PROVIDER_UNAVAILABLE,
      error: err?.message,
    });
    throw err;
  }
};

export const enqueueShiprocketOrderSync = (orderId) => {
  if (process.env.NODE_ENV === "test") return;
  setImmediate(() => {
    createShipmentForPaidOrder(orderId).catch(() => {});
  });
};

const mapShiprocketStatusToLocal = (rawStatus = "") => {
  const s = String(rawStatus || "").trim().toUpperCase();
  if (!s) return {};
  if (s.includes("DELIVERED") && !s.includes("UNDELIVERED") && !s.includes("RTO")) {
    return { shipmentStatus: "delivered", orderStatus: "delivered" };
  }
  if (s.includes("OUT FOR DELIVERY") || s === "OFD") {
    return { shipmentStatus: "out-for-delivery", orderStatus: "shipped" };
  }
  if (s.includes("IN TRANSIT") || s.includes("SHIPPED") || s.includes("DISPATCHED")) {
    return { shipmentStatus: "shipped", orderStatus: "shipped" };
  }
  if (s.includes("PICKED UP") || s.includes("PICKUP") || s.includes("MANIFEST")) {
    return { shipmentStatus: "packed", orderStatus: "processing" };
  }
  if (s.includes("CANCEL")) {
    return { shipmentStatus: "cancelled" };
  }
  if (s.includes("RTO") || s.includes("RETURN")) {
    return { shipmentStatus: "returned" };
  }
  return {};
};

export const handleShiprocketWebhookEvent = async ({ headers = {}, body = {}, requestId = null }) => {
  const configuredSecret = String(process.env.SHIPROCKET_WEBHOOK_SECRET || "").trim();
  const isProd = process.env.NODE_ENV === "production";

  if (configuredSecret) {
    const providedToken = String(
      headers["x-api-key"] || headers["x-shiprocket-signature"] || headers["authorization"] || ""
    )
      .replace(/^Bearer\s+/i, "")
      .trim();

    const a = Buffer.from(providedToken);
    const b = Buffer.from(configuredSecret);
    if (!providedToken || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      throw new ShippingError(401, "Invalid webhook signature", SHIPPING_ERROR_CODES.AUTH_FAILED);
    }
  } else if (isProd) {
    throw new ShippingError(
      503,
      "Shiprocket webhook secret is not configured",
      SHIPPING_ERROR_CODES.PROVIDER_NOT_CONFIGURED
    );
  }

  const srOrderRef = body.order_id ? String(body.order_id).trim() : null;
  const srShipmentId = body.shipment_id ? Number(body.shipment_id) : null;
  const awb = body.awb ? String(body.awb).trim() : null;
  const rawStatus = body.current_status || body.shipment_status || "";
  const statusId = body.current_status_id ?? rawStatus;

  const eventId = `shiprocket:${srShipmentId || awb || srOrderRef || "unknown"}:${statusId}:${
    body.current_timestamp || body.etd || ""
  }`;

  const existing = await WebhookEvent.findOne({ eventId });
  if (existing && existing.status === "processed") {
    return { received: true, duplicate: true };
  }

  if (!existing) {
    try {
      await WebhookEvent.create({
        eventId,
        eventType: `shiprocket.${String(rawStatus || "update").toLowerCase()}`,
        status: "processing",
      });
    } catch (dupErr) {
      if (dupErr?.code === 11000) {
        return { received: true, duplicate: true };
      }
      throw dupErr;
    }
  }

  const orLookup = [];
  if (srOrderRef && /^[a-f0-9]{24}$/i.test(srOrderRef)) {
    orLookup.push({ _id: srOrderRef });
  }
  if (srShipmentId) orLookup.push({ shiprocketShipmentId: srShipmentId });
  if (awb) orLookup.push({ trackingId: awb });

  if (orLookup.length === 0) {
    await WebhookEvent.findOneAndUpdate({ eventId }, { status: "ignored", processedAt: new Date() });
    return { received: true, ignored: true };
  }

  const order = await Order.findOne({ $or: orLookup });
  if (!order) {
    await WebhookEvent.findOneAndUpdate({ eventId }, { status: "ignored", processedAt: new Date() });
    return { received: true, ignored: true };
  }

  const mapped = mapShiprocketStatusToLocal(rawStatus);
  const now = new Date();
  const updateFields = {
    shipmentUpdatedAt: now,
    ...(body.courier_name ? { courierName: String(body.courier_name).trim() } : {}),
    ...(awb ? { trackingId: awb } : {}),
    ...(body.etd && !Number.isNaN(new Date(body.etd).getTime())
      ? { expectedDelivery: new Date(body.etd) }
      : {}),
  };

  if (mapped.shipmentStatus) {
    updateFields.shipmentStatus = mapped.shipmentStatus;
    if (mapped.shipmentStatus === "delivered") {
      updateFields.deliveredAt = now;
    }
  }
  if (
    mapped.orderStatus &&
    !["cancelled", "refunded", "partially_refunded", "expired", "returned"].includes(order.status)
  ) {
    updateFields.status = mapped.orderStatus;
  }

  await Order.findByIdAndUpdate(order._id, {
    $set: updateFields,
    $push: {
      statusHistory: {
        status: updateFields.status || order.status,
        shipmentStatus: updateFields.shipmentStatus || order.shipmentStatus,
        note: `Shiprocket update: ${rawStatus || "Status updated"}`,
        timestamp: now,
      },
    },
  });

  await WebhookEvent.findOneAndUpdate(
    { eventId },
    { status: "processed", orderId: order._id, processedAt: now }
  );

  logger.info("shiprocket_webhook_processed", {
    shippingProvider: "shiprocket",
    requestId,
    orderId: String(order._id),
    shipmentStatus: updateFields.shipmentStatus || order.shipmentStatus,
  });

  return { received: true, orderId: String(order._id) };
};
