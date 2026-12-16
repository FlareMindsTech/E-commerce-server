import crypto from "crypto";
import { roundCurrency } from "../../Utils/pricingConfig.js";

export const SHIPPING_ERROR_CODES = Object.freeze({
  PROVIDER_NOT_CONFIGURED: "SHIPPING_PROVIDER_NOT_CONFIGURED",
  PROVIDER_UNAVAILABLE: "SHIPPING_PROVIDER_UNAVAILABLE",
  AUTH_FAILED: "SHIPPING_AUTH_FAILED",
  PINCODE_NOT_SERVICEABLE: "PINCODE_NOT_SERVICEABLE",
  NO_ALLOWED_COURIER: "NO_ALLOWED_COURIER",
  QUOTE_EXPIRED: "SHIPPING_QUOTE_EXPIRED",
  QUOTE_INVALID: "SHIPPING_QUOTE_INVALID",
  WEIGHT_REQUIRED: "SHIPPING_WEIGHT_REQUIRED",
  DIMENSIONS_REQUIRED: "SHIPPING_DIMENSIONS_REQUIRED",
  RATE_UNAVAILABLE: "SHIPPING_RATE_UNAVAILABLE",
  INVALID_PINCODE: "INVALID_PINCODE",
});

export class ShippingError extends Error {
  constructor(statusCode, message, code = SHIPPING_ERROR_CODES.PROVIDER_UNAVAILABLE) {
    super(message);
    this.name = "ShippingError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

export const normalizePincode = (rawPin) => {
  const clean = String(rawPin || "").trim();
  if (!/^[1-9][0-9]{5}$/.test(clean)) return null;
  return clean;
};

export const assertValidPincode = (rawPin, fieldLabel = "destination pincode") => {
  const clean = normalizePincode(rawPin);
  if (!clean) {
    throw new ShippingError(
      400,
      `Valid 6-digit Indian ${fieldLabel} is required`,
      SHIPPING_ERROR_CODES.INVALID_PINCODE
    );
  }
  return clean;
};

export const validatePositiveMeasure = (value, fieldName) => {
  if (value === undefined || value === null || value === "") {
    return { provided: false, value: null };
  }
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) {
    return {
      provided: true,
      valid: false,
      error: `${fieldName} must be a positive number greater than 0`,
    };
  }
  return {
    provided: true,
    valid: true,
    value: Math.round((num + Number.EPSILON) * 1000) / 1000,
  };
};

/**
 * Deterministic SHA-256 fingerprint of cart lines + destination pincode + shipping dimensions/weights.
 * Any change to items, variants, quantities, prices, or weights invalidates the quote fingerprint.
 */
export const computeCartFingerprint = (lines = [], destinationPincode = "") => {
  const normalized = (lines || [])
    .map((line) => ({
      productId: String(line.productId || ""),
      variantId: String(line.variantId || ""),
      color: String(line.color || ""),
      size: String(line.size || ""),
      quantity: Number(line.quantity || 0),
      unitPrice: roundCurrency(line.unitPrice || 0),
      weightKg: Number(line.weightKg || 0),
    }))
    .sort((a, b) =>
      `${a.productId}:${a.variantId}:${a.color}:${a.size}`.localeCompare(
        `${b.productId}:${b.variantId}:${b.color}:${b.size}`
      )
    );

  return crypto
    .createHash("sha256")
    .update(JSON.stringify({ destinationPincode: String(destinationPincode || ""), items: normalized }))
    .digest("hex");
};

/**
 * Computes total shipping weight (kg) and deterministic package dimensions (cm) for cart items.
 * Stacking strategy for mixed parcels: length = max(L), breadth = max(B), height = sum(H * qty).
 */
export const computeCartShippingMetrics = (lines = [], settings = {}) => {
  if (!Array.isArray(lines) || lines.length === 0) {
    throw new ShippingError(
      400,
      "At least one item is required to calculate shipping",
      SHIPPING_ERROR_CODES.WEIGHT_REQUIRED
    );
  }

  const fallbackWeight = Number(settings.defaultPackageWeightKg || 0);
  const fallbackLength = Number(settings.defaultPackageLengthCm || 0);
  const fallbackBreadth = Number(settings.defaultPackageBreadthCm || 0);
  const fallbackHeight = Number(settings.defaultPackageHeightCm || 0);

  let totalWeightKg = 0;
  let maxLengthCm = 0;
  let maxBreadthCm = 0;
  let totalHeightCm = 0;
  let allHaveDimensions = true;

  const enrichedLines = lines.map((line) => {
    const qty = Math.max(1, Number(line.quantity || 1));
    const ship = line.shipping || {};
    const itemWeight =
      Number(ship.weightKg) > 0
        ? Number(ship.weightKg)
        : fallbackWeight > 0
          ? fallbackWeight
          : 0;

    if (!Number.isFinite(itemWeight) || itemWeight <= 0) {
      throw new ShippingError(
        400,
        `Shipping weight is not configured for "${line.productName || "selected product"}"`,
        SHIPPING_ERROR_CODES.WEIGHT_REQUIRED
      );
    }

    totalWeightKg += itemWeight * qty;

    const l = Number(ship.lengthCm) > 0 ? Number(ship.lengthCm) : fallbackLength;
    const b = Number(ship.breadthCm) > 0 ? Number(ship.breadthCm) : fallbackBreadth;
    const h = Number(ship.heightCm) > 0 ? Number(ship.heightCm) : fallbackHeight;

    if (Number.isFinite(l) && l > 0 && Number.isFinite(b) && b > 0 && Number.isFinite(h) && h > 0) {
      maxLengthCm = Math.max(maxLengthCm, l);
      maxBreadthCm = Math.max(maxBreadthCm, b);
      totalHeightCm += h * qty;
    } else {
      allHaveDimensions = false;
    }

    return {
      ...line,
      weightKg: Math.round((itemWeight + Number.EPSILON) * 1000) / 1000,
    };
  });

  const roundedWeight = Math.round((totalWeightKg + Number.EPSILON) * 1000) / 1000;
  if (!Number.isFinite(roundedWeight) || roundedWeight <= 0) {
    throw new ShippingError(
      400,
      "Total shipping weight must be greater than zero",
      SHIPPING_ERROR_CODES.WEIGHT_REQUIRED
    );
  }

  return {
    lines: enrichedLines,
    totalWeightKg: roundedWeight,
    dimensions: allHaveDimensions
      ? {
          lengthCm: Math.round((maxLengthCm + Number.EPSILON) * 100) / 100,
          breadthCm: Math.round((maxBreadthCm + Number.EPSILON) * 100) / 100,
          heightCm: Math.round((totalHeightCm + Number.EPSILON) * 100) / 100,
        }
      : null,
  };
};

const parseEstimatedDays = (courier = {}) => {
  const raw =
    courier.estimated_delivery_days ??
    courier.etd_hours ??
    courier.estimated_delivery ??
    null;
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return courier.estimated_delivery_days ? Math.ceil(raw) : Math.max(1, Math.ceil(raw / 24));
  }
  const parsed = Number(raw);
  if (Number.isFinite(parsed) && parsed > 0) return Math.ceil(parsed);
  // Handle date string like "2026-12-18 00:00:00" or "3-5"
  const matchRange = String(raw).match(/(\d+)/);
  if (matchRange) {
    const num = Number(matchRange[1]);
    if (Number.isFinite(num) && num > 0 && num < 60) return num;
  }
  if (courier.etd) {
    const diffMs = new Date(courier.etd).getTime() - Date.now();
    if (Number.isFinite(diffMs) && diffMs > 0) {
      return Math.max(1, Math.ceil(diffMs / (24 * 60 * 60 * 1000)));
    }
  }
  return null;
};

/**
 * Filters Shiprocket serviceable couriers against admin-approved courier IDs BEFORE selecting,
 * then chooses deterministically by mode ("cheapest", "fastest", "admin_selected", "recommended").
 */
export const filterAndSelectCourier = ({
  couriers = [],
  recommendedCourierId = null,
  mode = process.env.SHIPPING_COURIER_SELECTION || "cheapest",
  allowedCourierIds = [],
} = {}) => {
  if (!Array.isArray(couriers) || couriers.length === 0) {
    return {
      selectedCourier: null,
      approvedCouriers: [],
      allEligibleCouriers: [],
      rejectionCode: SHIPPING_ERROR_CODES.PINCODE_NOT_SERVICEABLE,
    };
  }

  const allEligible = couriers
    .filter((c) => {
      if (!c || typeof c !== "object") return false;
      if (Number(c.blocked) === 1 || c.blocked === true) return false;
      if (c.is_surface === false && c.rate === undefined && c.freight_charge === undefined) {
        return false;
      }
      const rate = Number(c.rate ?? c.freight_charge);
      if (!Number.isFinite(rate) || rate <= 0) return false;
      return true;
    })
    .map((c) => {
      const freight = Number(c.freight_charge ?? c.rate);
      const totalRate = Number(c.rate ?? freight);
      const id = Number(c.courier_company_id ?? c.id);
      const estDays = parseEstimatedDays(c);
      const isRecommended =
        (recommendedCourierId !== null &&
          recommendedCourierId !== undefined &&
          Number(recommendedCourierId) === id) ||
        Boolean(c.is_recommended) ||
        Boolean(c.recommended);

      return {
        courierCompanyId: Number.isFinite(id) ? id : null,
        courierName: String(c.courier_name || c.name || "Standard Courier").trim(),
        rate: roundCurrency(totalRate),
        freightCharge: roundCurrency(freight),
        chargeWeight: Number(c.charge_weight || c.min_weight || 0) || null,
        estimatedDeliveryDays: estDays,
        zone: c.zone ? String(c.zone).trim() : null,
        rating: Number.isFinite(Number(c.rating)) ? Number(c.rating) : null,
        recommended: isRecommended,
      };
    });

  if (allEligible.length === 0) {
    return {
      selectedCourier: null,
      approvedCouriers: [],
      allEligibleCouriers: [],
      rejectionCode: SHIPPING_ERROR_CODES.PINCODE_NOT_SERVICEABLE,
    };
  }

  const cleanStrategy = String(mode || "cheapest").trim().toLowerCase();
  const normalizedAllowedIds = Array.isArray(allowedCourierIds)
    ? Array.from(
        new Set(
          allowedCourierIds.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0)
        )
      )
    : [];

  const enforceAllowlist = cleanStrategy === "admin_selected" || normalizedAllowedIds.length > 0;
  let pool = allEligible;

  if (enforceAllowlist) {
    if (normalizedAllowedIds.length === 0) {
      return {
        selectedCourier: null,
        approvedCouriers: [],
        allEligibleCouriers: allEligible,
        rejectionCode: SHIPPING_ERROR_CODES.NO_ALLOWED_COURIER,
      };
    }
    const allowedSet = new Set(normalizedAllowedIds);
    pool = allEligible.filter(
      (c) => c.courierCompanyId !== null && allowedSet.has(Number(c.courierCompanyId))
    );
    if (pool.length === 0) {
      return {
        selectedCourier: null,
        approvedCouriers: [],
        allEligibleCouriers: allEligible,
        rejectionCode: SHIPPING_ERROR_CODES.NO_ALLOWED_COURIER,
      };
    }
  }

  const sorted = [...pool].sort((a, b) => {
    if (cleanStrategy === "recommended") {
      if (a.recommended !== b.recommended) return a.recommended ? -1 : 1;
      const rDiff = (b.rating || 0) - (a.rating || 0);
      if (rDiff !== 0) return rDiff;
      if (a.rate !== b.rate) return a.rate - b.rate;
    } else if (cleanStrategy === "fastest") {
      const aDays = a.estimatedDeliveryDays ?? 999;
      const bDays = b.estimatedDeliveryDays ?? 999;
      if (aDays !== bDays) return aDays - bDays;
      if (a.rate !== b.rate) return a.rate - b.rate;
    } else {
      // "cheapest" or "admin_selected" picks lowest valid rate among approved serviceable couriers
      if (a.rate !== b.rate) return a.rate - b.rate;
      const aDays = a.estimatedDeliveryDays ?? 999;
      const bDays = b.estimatedDeliveryDays ?? 999;
      if (aDays !== bDays) return aDays - bDays;
    }
    return (a.courierCompanyId || 0) - (b.courierCompanyId || 0);
  });

  return {
    selectedCourier: sorted[0],
    approvedCouriers: sorted,
    allEligibleCouriers: allEligible,
    rejectionCode: null,
  };
};

/**
 * Deterministic courier selection helper (wraps filterAndSelectCourier for callers expecting courier | null).
 */
export const selectCourierFromRates = (
  couriers = [],
  recommendedCourierId = null,
  strategy = process.env.SHIPPING_COURIER_SELECTION || "cheapest",
  allowedCourierIds = []
) =>
  filterAndSelectCourier({
    couriers,
    recommendedCourierId,
    mode: strategy,
    allowedCourierIds,
  }).selectedCourier;

/**
 * Applies configured store markup (flat INR or percentage) and optional free shipping threshold
 * based on discountedSubtotal (post-coupon, pre-tax/shipping subtotal).
 */
export const applyShippingMarkupAndFreeRule = ({
  baseRate,
  discountedSubtotal = 0,
  settings = {},
}) => {
  const safeBase = roundCurrency(Math.max(0, Number(baseRate) || 0));
  const markupType = String(settings.shippingMarkupType || "flat").toLowerCase() === "percent"
    ? "percent"
    : "flat";
  const rawMarkup = Math.max(0, Number(settings.shippingMarkupValue || 0) || 0);

  const markup =
    markupType === "percent"
      ? roundCurrency((safeBase * rawMarkup) / 100)
      : roundCurrency(rawMarkup);

  const preFreeTotal = roundCurrency(safeBase + markup);

  const freeThreshold = Math.max(0, Number(settings.freeShippingThreshold || 0) || 0);
  const freeShippingEnabled =
    typeof settings.freeShippingEnabled === "boolean"
      ? settings.freeShippingEnabled
      : freeThreshold > 0;
  const sub = Math.max(0, Number(discountedSubtotal) || 0);
  const freeApplied = freeShippingEnabled && freeThreshold > 0 && sub >= freeThreshold;

  return {
    baseRate: safeBase,
    markup,
    finalShippingAmount: freeApplied ? 0 : preFreeTotal,
    freeShippingApplied: freeApplied,
  };
};
