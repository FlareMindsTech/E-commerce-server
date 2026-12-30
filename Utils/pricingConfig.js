import StoreSettings, {
  DEFAULT_FREE_SHIPPING_PROGRESS_MESSAGE,
  DEFAULT_FREE_SHIPPING_SUCCESS_MESSAGE,
  FREE_SHIPPING_BASES,
} from "../Models/StoreSettings.js";
import TaxRule from "../Models/TaxRule.js";
import { logger } from "./logger.js";

export const roundCurrency = (value) => {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.round((num + Number.EPSILON) * 100) / 100;
};

/**
 * Checks whether a TaxRule is currently active and within its effective date window.
 */
export const isTaxRuleUsable = (rule, now = new Date()) => {
  if (!rule || rule.isActive !== true) return false;
  const rate = Number(rule.rate);
  if (!Number.isFinite(rate) || rate < 0 || rate > 100) return false;

  const refTime = now instanceof Date ? now.getTime() : new Date(now).getTime();
  if (rule.effectiveFrom) {
    const fromTime = new Date(rule.effectiveFrom).getTime();
    if (Number.isNaN(fromTime) || refTime < fromTime) return false;
  }
  if (rule.effectiveTo) {
    const toTime = new Date(rule.effectiveTo).getTime();
    if (Number.isNaN(toTime) || refTime > toTime) return false;
  }
  return true;
};

/**
 * Business pricing & reservation configuration.
 * All rates default to the existing application behavior (tax disabled, free shipping, 15m reservation)
 * and can be overridden via database StoreSettings (preferred) or environment variables.
 */
export const getPricingConfig = () => {
  const taxEnabled = String(process.env.TAX_ENABLED || "false").toLowerCase() === "true";
  const defaultTaxRate = Math.max(0, Math.min(100, Number(process.env.DEFAULT_TAX_RATE || 0))) || 0;
  const freeShippingThreshold =
    Math.max(0, Number(process.env.FREE_SHIPPING_THRESHOLD || 0)) || 0;
  const defaultShippingFee =
    Math.max(0, Number(process.env.DEFAULT_SHIPPING_FEE || 0)) || 0;
  const reservationMinutes = Math.max(
    1,
    Number(process.env.ORDER_RESERVATION_MINUTES || 15) || 15
  );
  const restockOnPhysicalReturnRefund =
    String(process.env.RETURN_INVENTORY_RESTOCK_ON_REFUND || "false").toLowerCase() === "true";

  const shippingProvider =
    String(process.env.SHIPPING_PROVIDER || "shiprocket").trim().toLowerCase() === "fixed"
      ? "fixed"
      : "shiprocket";
  const shippingEnabled =
    process.env.SHIPPING_ENABLED !== undefined
      ? String(process.env.SHIPPING_ENABLED).toLowerCase() === "true"
      : true;
  const pickupPincode = String(process.env.SHIPROCKET_PICKUP_PINCODE || "641664").trim() || "641664";
  const pickupLocation = String(process.env.SHIPROCKET_PICKUP_LOCATION || "Palladam").trim() || "Palladam";
  const shippingQuoteTtlSeconds = Math.max(
    30,
    Math.min(3600, Number(process.env.SHIPROCKET_QUOTE_TTL_SECONDS || 300) || 300)
  );
  const shippingMarkupType =
    String(process.env.SHIPPING_MARKUP_TYPE || "flat").trim().toLowerCase() === "percent"
      ? "percent"
      : "flat";
  const shippingMarkupValue = Math.max(0, Number(process.env.SHIPPING_MARKUP_VALUE || 0) || 0);
  const shippingFreeThresholdEnv = Math.max(
    0,
    Number(process.env.SHIPPING_FREE_THRESHOLD ?? process.env.FREE_SHIPPING_THRESHOLD ?? 0) || 0
  );
  const freeShippingEnabled =
    process.env.SHIPPING_FREE_ENABLED !== undefined
      ? String(process.env.SHIPPING_FREE_ENABLED).toLowerCase() === "true"
      : shippingFreeThresholdEnv > 0;
  const fallbackShippingEnabled =
    String(process.env.SHIPPING_FALLBACK_ENABLED || "false").toLowerCase() === "true";
  const fallbackShippingFee = Math.max(0, Number(process.env.SHIPPING_FALLBACK_FEE || 0) || 0);
  const defaultPackageWeightKg = Math.max(0, Number(process.env.DEFAULT_PACKAGE_WEIGHT_KG ?? 0.5) || 0.5);
  const defaultPackageLengthCm = Math.max(0, Number(process.env.DEFAULT_PACKAGE_LENGTH_CM ?? 30) || 30);
  const defaultPackageBreadthCm = Math.max(0, Number(process.env.DEFAULT_PACKAGE_BREADTH_CM ?? 25) || 25);
  const defaultPackageHeightCm = Math.max(0, Number(process.env.DEFAULT_PACKAGE_HEIGHT_CM ?? 5) || 5);
  const rawSelectionMode = String(process.env.SHIPPING_COURIER_SELECTION || "cheapest").trim().toLowerCase();
  const courierSelectionMode = ["cheapest", "fastest", "admin_selected"].includes(rawSelectionMode)
    ? rawSelectionMode
    : "cheapest";
  const allowedCourierIds = [];

  return {
    taxEnabled,
    defaultTaxRuleId: null,
    defaultTaxRule: null,
    legacyTaxRate: defaultTaxRate,
    defaultTaxRate,
    taxRate: defaultTaxRate,
    freeShippingThreshold: shippingFreeThresholdEnv || freeShippingThreshold,
    defaultShippingFee,
    shippingFee: defaultShippingFee,
    shippingProvider,
    shippingEnabled,
    pickupPincode,
    pickupLocation,
    shippingQuoteTtlSeconds,
    shippingMarkupType,
    shippingMarkupValue,
    freeShippingEnabled,
    fallbackShippingEnabled,
    fallbackShippingFee,
    defaultPackageWeightKg,
    defaultPackageLengthCm,
    defaultPackageBreadthCm,
    defaultPackageHeightCm,
    courierSelectionMode,
    allowedCourierIds,
    reservationMinutes,
    orderReservationMinutes: reservationMinutes,
    restockOnPhysicalReturnRefund,
    returnInventoryRestockOnRefund: restockOnPhysicalReturnRefund,
  };
};

/**
 * Safe one-time migration helper:
 * If an existing StoreSettings document has a legacy taxRate > 0 and no defaultTaxRuleId yet,
 * creates a TaxRule for it and links StoreSettings.defaultTaxRuleId without altering customer pricing.
 */
export const ensureDefaultTaxRuleFromLegacySettings = async () => {
  try {
    const doc = await StoreSettings.findOne({ key: "pricing" });
    if (!doc || doc.defaultTaxRuleId) return false;

    const legacyRate = Number(doc.taxRate);
    if (!Number.isFinite(legacyRate) || legacyRate <= 0 || legacyRate > 100) {
      return false;
    }

    const roundedRate = roundCurrency(legacyRate);
    let rule = await TaxRule.findOne({ code: "LEGACY_DEFAULT_TAX" });
    if (!rule) {
      rule = await TaxRule.create({
        name: "Migrated Store Tax",
        code: "LEGACY_DEFAULT_TAX",
        hsnCode: "",
        rate: roundedRate,
        isActive: true,
      });
    }

    doc.defaultTaxRuleId = rule._id;
    await doc.save();
    logger.info("migrated_legacy_tax_rate_to_rule", {
      taxRuleId: String(rule._id),
      rate: roundedRate,
    });
    return true;
  } catch (err) {
    logger.warn("legacy_tax_rate_migration_skipped", { error: err?.message });
    return false;
  }
};

/**
 * Load active StoreSettings from MongoDB (with optional populated defaultTaxRule),
 * safely falling back to env defaults on missing/error.
 */
export const getActivePricingSettings = async () => {
  const envDefaults = getPricingConfig();
  const fallback = {
    taxEnabled: envDefaults.taxEnabled,
    defaultTaxRuleId: null,
    defaultTaxRule: null,
    legacyTaxRate: envDefaults.defaultTaxRate,
    taxRate: envDefaults.defaultTaxRate,
    shippingFee: envDefaults.defaultShippingFee,
    freeShippingThreshold: envDefaults.freeShippingThreshold,
    shippingProvider: envDefaults.shippingProvider,
    shippingEnabled: envDefaults.shippingEnabled,
    pickupPincode: envDefaults.pickupPincode,
    pickupLocation: envDefaults.pickupLocation,
    shippingQuoteTtlSeconds: envDefaults.shippingQuoteTtlSeconds,
    shippingMarkupType: envDefaults.shippingMarkupType,
    shippingMarkupValue: envDefaults.shippingMarkupValue,
    freeShippingEnabled: envDefaults.freeShippingEnabled,
    freeShippingCalculationBasis: "AFTER_DISCOUNT",
    freeShippingProgressMessage: DEFAULT_FREE_SHIPPING_PROGRESS_MESSAGE,
    freeShippingSuccessMessage: DEFAULT_FREE_SHIPPING_SUCCESS_MESSAGE,
    fallbackShippingEnabled: envDefaults.fallbackShippingEnabled,
    fallbackShippingFee: envDefaults.fallbackShippingFee,
    defaultPackageWeightKg: envDefaults.defaultPackageWeightKg,
    defaultPackageLengthCm: envDefaults.defaultPackageLengthCm,
    defaultPackageBreadthCm: envDefaults.defaultPackageBreadthCm,
    defaultPackageHeightCm: envDefaults.defaultPackageHeightCm,
    courierSelectionMode: envDefaults.courierSelectionMode,
    allowedCourierIds: envDefaults.allowedCourierIds,
  };

  try {
    const doc = await StoreSettings.findOne({ key: "pricing" }).lean();
    if (!doc) return fallback;

    let defaultTaxRule = null;
    let defaultTaxRuleId = null;

    if (doc.defaultTaxRuleId) {
      if (typeof doc.defaultTaxRuleId === "object" && doc.defaultTaxRuleId.rate !== undefined) {
        defaultTaxRule = doc.defaultTaxRuleId;
        defaultTaxRuleId = String(doc.defaultTaxRuleId._id);
      } else {
        defaultTaxRuleId = String(doc.defaultTaxRuleId);
        try {
          defaultTaxRule = await TaxRule.findById(defaultTaxRuleId).lean();
        } catch {
          defaultTaxRule = null;
        }
      }
    }

    const legacyRaw = Number(doc.taxRate);
    const legacyTaxRate =
      Number.isFinite(legacyRaw) && legacyRaw >= 0 && legacyRaw <= 100
        ? roundCurrency(legacyRaw)
        : fallback.legacyTaxRate;
    const shippingFee = Number(doc.shippingFee);
    const freeShippingThreshold = Number(doc.freeShippingThreshold);
    const ttl = Number(doc.shippingQuoteTtlSeconds);
    const markupVal = Number(doc.shippingMarkupValue);
    const fallbackFee = Number(doc.fallbackShippingFee);
    const defWeight = Number(doc.defaultPackageWeightKg);
    const defLen = Number(doc.defaultPackageLengthCm);
    const defBreadth = Number(doc.defaultPackageBreadthCm);
    const defHeight = Number(doc.defaultPackageHeightCm);

    return {
      taxEnabled: typeof doc.taxEnabled === "boolean" ? doc.taxEnabled : fallback.taxEnabled,
      defaultTaxRuleId,
      defaultTaxRule,
      legacyTaxRate,
      taxRate: legacyTaxRate,
      shippingFee:
        Number.isFinite(shippingFee) && shippingFee >= 0
          ? roundCurrency(shippingFee)
          : fallback.shippingFee,
      freeShippingThreshold:
        Number.isFinite(freeShippingThreshold) && freeShippingThreshold >= 0
          ? roundCurrency(freeShippingThreshold)
          : fallback.freeShippingThreshold,
      shippingProvider:
        doc.shippingProvider === "fixed" || doc.shippingProvider === "shiprocket"
          ? doc.shippingProvider
          : fallback.shippingProvider,
      shippingEnabled:
        typeof doc.shippingEnabled === "boolean"
          ? doc.shippingEnabled
          : fallback.shippingEnabled,
      pickupPincode:
        typeof doc.pickupPincode === "string" && /^[1-9][0-9]{5}$/.test(doc.pickupPincode.trim())
          ? doc.pickupPincode.trim()
          : fallback.pickupPincode,
      pickupLocation:
        typeof doc.pickupLocation === "string" && doc.pickupLocation.trim()
          ? doc.pickupLocation.trim()
          : fallback.pickupLocation,
      shippingQuoteTtlSeconds:
        Number.isFinite(ttl) && ttl >= 30 && ttl <= 3600
          ? Math.round(ttl)
          : fallback.shippingQuoteTtlSeconds,
      shippingMarkupType:
        doc.shippingMarkupType === "percent" || doc.shippingMarkupType === "flat"
          ? doc.shippingMarkupType
          : fallback.shippingMarkupType,
      shippingMarkupValue:
        Number.isFinite(markupVal) && markupVal >= 0
          ? roundCurrency(markupVal)
          : fallback.shippingMarkupValue,
      freeShippingEnabled:
        typeof doc.freeShippingEnabled === "boolean"
          ? doc.freeShippingEnabled
          : fallback.freeShippingEnabled,
      freeShippingCalculationBasis: FREE_SHIPPING_BASES.includes(doc.freeShippingCalculationBasis)
        ? doc.freeShippingCalculationBasis
        : fallback.freeShippingCalculationBasis,
      freeShippingProgressMessage:
        String(doc.freeShippingProgressMessage || "").trim() || fallback.freeShippingProgressMessage,
      freeShippingSuccessMessage:
        String(doc.freeShippingSuccessMessage || "").trim() || fallback.freeShippingSuccessMessage,
      fallbackShippingEnabled:
        typeof doc.fallbackShippingEnabled === "boolean"
          ? doc.fallbackShippingEnabled
          : fallback.fallbackShippingEnabled,
      fallbackShippingFee:
        Number.isFinite(fallbackFee) && fallbackFee >= 0
          ? roundCurrency(fallbackFee)
          : fallback.fallbackShippingFee,
      defaultPackageWeightKg:
        Number.isFinite(defWeight) && defWeight >= 0 ? defWeight : fallback.defaultPackageWeightKg,
      defaultPackageLengthCm:
        Number.isFinite(defLen) && defLen >= 0 ? defLen : fallback.defaultPackageLengthCm,
      defaultPackageBreadthCm:
        Number.isFinite(defBreadth) && defBreadth >= 0
          ? defBreadth
          : fallback.defaultPackageBreadthCm,
      defaultPackageHeightCm:
        Number.isFinite(defHeight) && defHeight >= 0 ? defHeight : fallback.defaultPackageHeightCm,
      courierSelectionMode: ["cheapest", "fastest", "admin_selected"].includes(
        String(doc.courierSelectionMode || "").trim().toLowerCase()
      )
        ? String(doc.courierSelectionMode).trim().toLowerCase()
        : fallback.courierSelectionMode,
      allowedCourierIds: Array.isArray(doc.allowedCourierIds)
        ? Array.from(
            new Set(
              doc.allowedCourierIds
                .map((id) => Number(id))
                .filter((id) => Number.isInteger(id) && id > 0)
            )
          )
        : fallback.allowedCourierIds,
    };
  } catch {
    return fallback;
  }
};

/**
 * Authoritative coupon scope eligibility & eligible subtotal calculator.
 * Determines which lines match the offer's scope (all / product / category) and returns
 * the matching indices plus the exact 2-decimal eligible subtotal.
 */
export const calculateEligibleSubtotal = (lines = [], offer = null) => {
  if (!Array.isArray(lines) || lines.length === 0 || !offer) {
    return { eligibleIndices: [], eligibleSubtotal: 0 };
  }

  const offerProdId = offer.product?._id
    ? String(offer.product._id)
    : offer.product
      ? String(offer.product)
      : null;
  const offerCatId = offer.category?._id
    ? String(offer.category._id)
    : offer.category
      ? String(offer.category)
      : null;

  const eligibleIndices = [];
  let eligibleSubtotal = 0;

  lines.forEach((line, idx) => {
    const lineProdId = line.productId?._id
      ? String(line.productId._id)
      : line.productId
        ? String(line.productId)
        : null;
    const lineCatId = line.productCategory?._id
      ? String(line.productCategory._id)
      : line.productCategory
        ? String(line.productCategory)
        : null;

    const matchProd = !offerProdId || lineProdId === offerProdId;
    const matchCat = !offerCatId || Boolean(offerProdId) || lineCatId === offerCatId;

    if (matchProd && matchCat) {
      eligibleIndices.push(idx);
      eligibleSubtotal += Number(line.unitPrice || 0) * Number(line.quantity || 0);
    }
  });

  return {
    eligibleIndices,
    eligibleSubtotal: roundCurrency(eligibleSubtotal),
  };
};

/**
 * Authoritative single coupon discount calculator shared across coupon validation and order checkout.
 */
export const calculateCouponDiscount = (offer, eligibleAmount) => {
  const base = Math.max(0, Number(eligibleAmount) || 0);
  if (!offer || base <= 0) return 0;

  const val = Math.max(0, Number(offer.discount_value) || 0);
  const raw =
    offer.discount_type === "flat"
      ? Math.min(val, base)
      : Math.min((base * val) / 100, base);

  return roundCurrency(raw);
};

/**
 * Proportionally allocates an order-level coupon discount across eligible line items in integer paise
 * so the sum of line discounts matches totalOrderDiscount down to the exact 0.01 currency unit.
 */
export const allocateCouponDiscountAcrossLines = (lines = [], eligibleIndices = [], totalOrderDiscount = 0) => {
  const result = lines.map((l) => ({
    ...l,
    itemDiscount: roundCurrency(l.itemDiscount || 0),
  }));

  const discountPaiseTarget = Math.round(Math.max(0, Number(totalOrderDiscount) || 0) * 100);
  if (!Array.isArray(eligibleIndices) || eligibleIndices.length === 0 || discountPaiseTarget <= 0) {
    return result;
  }

  const lineSubtotalsPaise = eligibleIndices.map((idx) => {
    const line = result[idx];
    return Math.max(0, Math.round(Number(line.unitPrice || 0) * Number(line.quantity || 0) * 100));
  });

  const eligibleTotalPaise = lineSubtotalsPaise.reduce((sum, p) => sum + p, 0);
  if (eligibleTotalPaise <= 0) return result;

  let remainingDiscountPaise = Math.min(discountPaiseTarget, eligibleTotalPaise);
  let remainingBasePaise = eligibleTotalPaise;

  eligibleIndices.forEach((lineIdx, pos) => {
    const linePaise = lineSubtotalsPaise[pos];
    let allocPaise = 0;

    if (pos === eligibleIndices.length - 1 || linePaise >= remainingBasePaise) {
      allocPaise = Math.min(linePaise, remainingDiscountPaise);
    } else if (remainingBasePaise > 0) {
      allocPaise = Math.min(
        linePaise,
        remainingDiscountPaise,
        Math.round((remainingDiscountPaise * linePaise) / remainingBasePaise)
      );
    }

    result[lineIdx].itemDiscount = roundCurrency(allocPaise / 100);
    remainingDiscountPaise -= allocPaise;
    remainingBasePaise -= linePaise;
  });

  return result;
};

/**
 * Resolves the effective tax rule for a product according to the authoritative priority order:
 * 1. Product.taxRuleId (if active & effective)
 * 2. StoreSettings.defaultTaxRuleId (if active & effective)
 * 3. Legacy StoreSettings.taxRate (only when defaultTaxRuleId is not configured)
 * 4. 0% fallback (with warning logged for visibility)
 */
export const resolveApplicableTaxRule = ({
  productTaxRule = null,
  productTaxRuleId = null,
  settings = {},
  now = new Date(),
  productId = null,
  productName = null,
}) => {
  if (!settings?.taxEnabled) {
    return {
      taxRuleIdSnapshot: null,
      taxRuleNameSnapshot: null,
      taxRuleCodeSnapshot: null,
      hsnCodeSnapshot: null,
      taxRateSnapshot: 0,
      source: "disabled",
    };
  }

  // Priority 1: Product-specific tax rule
  if (productTaxRuleId || productTaxRule) {
    if (isTaxRuleUsable(productTaxRule, now)) {
      return {
        taxRuleIdSnapshot: productTaxRule._id || productTaxRuleId,
        taxRuleNameSnapshot: productTaxRule.name || null,
        taxRuleCodeSnapshot: productTaxRule.code || null,
        hsnCodeSnapshot: productTaxRule.hsnCode || "",
        taxRateSnapshot: roundCurrency(productTaxRule.rate),
        source: "product_rule",
      };
    }
    logger.warn("product_tax_rule_unavailable_fallback", {
      productId: productId ? String(productId) : null,
      productName,
      taxRuleId: String(productTaxRuleId),
    });
  }

  // Priority 2: Store-wide Default Tax Rule
  const defaultRule = settings.defaultTaxRule || null;
  if (settings.defaultTaxRuleId || defaultRule) {
    if (isTaxRuleUsable(defaultRule, now)) {
      return {
        taxRuleIdSnapshot: defaultRule._id || settings.defaultTaxRuleId,
        taxRuleNameSnapshot: defaultRule.name || null,
        taxRuleCodeSnapshot: defaultRule.code || null,
        hsnCodeSnapshot: defaultRule.hsnCode || "",
        taxRateSnapshot: roundCurrency(defaultRule.rate),
        source: "default_rule",
      };
    }
    logger.warn("default_tax_rule_unavailable_fallback", {
      defaultTaxRuleId: settings.defaultTaxRuleId ? String(settings.defaultTaxRuleId) : null,
      productId: productId ? String(productId) : null,
    });
  } else {
    // Priority 3: Legacy StoreSettings.taxRate fallback (only when defaultTaxRuleId is unset)
    const legacyRate = Number(settings.legacyTaxRate ?? settings.taxRate ?? settings.defaultTaxRate ?? 0);
    if (Number.isFinite(legacyRate) && legacyRate > 0 && legacyRate <= 100) {
      return {
        taxRuleIdSnapshot: null,
        taxRuleNameSnapshot: "Legacy Store Tax",
        taxRuleCodeSnapshot: "LEGACY_RATE",
        hsnCodeSnapshot: "",
        taxRateSnapshot: roundCurrency(legacyRate),
        source: "legacy_tax_rate",
      };
    }
  }

  // Priority 4: 0% fallback with warning logged when product has no usable classification
  logger.warn("product_missing_tax_classification", {
    productId: productId ? String(productId) : null,
    productName,
  });

  return {
    taxRuleIdSnapshot: null,
    taxRuleNameSnapshot: null,
    taxRuleCodeSnapshot: null,
    hsnCodeSnapshot: null,
    taxRateSnapshot: 0,
    source: "none",
  };
};

/**
 * Calculates 2-decimal rounded tax for a single taxable line amount.
 */
export const calculateLineTax = (taxableAmount, rate) => {
  const base = Math.max(0, Number(taxableAmount) || 0);
  const safeRate = Math.max(0, Math.min(100, Number(rate) || 0));
  return roundCurrency((base * safeRate) / 100);
};

/**
 * Calculates tax per order item line and builds total tax + aggregated taxSummary.
 */
export const calculateOrderTax = (lines = [], settings = {}, taxRulesByMap = new Map(), now = new Date()) => {
  const getRule = (id) => {
    if (!id) return null;
    if (taxRulesByMap instanceof Map) return taxRulesByMap.get(String(id)) || null;
    return taxRulesByMap[String(id)] || null;
  };

  let totalTaxPaise = 0;
  const summaryMap = new Map();

  const lineDetails = lines.map((line) => {
    const lineSubtotal = roundCurrency(Number(line.unitPrice || 0) * Number(line.quantity || 0));
    const lineDiscount = roundCurrency(Math.min(Math.max(0, Number(line.itemDiscount || 0)), lineSubtotal));
    const taxableAmount = roundCurrency(lineSubtotal - lineDiscount);

    const ruleDoc = line.taxRule || getRule(line.productTaxRuleId);
    const resolved = resolveApplicableTaxRule({
      productTaxRule: ruleDoc,
      productTaxRuleId: line.productTaxRuleId,
      settings,
      now,
      productId: line.productId,
      productName: line.productName,
    });

    const taxAmount = settings?.taxEnabled
      ? calculateLineTax(taxableAmount, resolved.taxRateSnapshot)
      : 0;
    totalTaxPaise += Math.round(taxAmount * 100);

    if (settings?.taxEnabled && resolved.taxRateSnapshot > 0) {
      const summaryKey = `${resolved.taxRateSnapshot}|${resolved.taxRuleCodeSnapshot || ""}|${resolved.hsnCodeSnapshot || ""}`;
      const prev = summaryMap.get(summaryKey) || {
        rate: resolved.taxRateSnapshot,
        name: resolved.taxRuleNameSnapshot,
        code: resolved.taxRuleCodeSnapshot,
        hsnCode: resolved.hsnCodeSnapshot || "",
        taxableAmount: 0,
        taxAmount: 0,
      };
      prev.taxableAmount = roundCurrency(prev.taxableAmount + taxableAmount);
      prev.taxAmount = roundCurrency(prev.taxAmount + taxAmount);
      summaryMap.set(summaryKey, prev);
    }

    return {
      lineSubtotal,
      lineDiscount,
      taxableAmount,
      taxRuleIdSnapshot: resolved.taxRuleIdSnapshot,
      taxRuleNameSnapshot: resolved.taxRuleNameSnapshot,
      taxRuleCodeSnapshot: resolved.taxRuleCodeSnapshot,
      hsnCodeSnapshot: resolved.hsnCodeSnapshot,
      taxRateSnapshot: resolved.taxRateSnapshot,
      taxAmount,
    };
  });

  return {
    tax_amount: roundCurrency(totalTaxPaise / 100),
    lineDetails,
    taxSummary: Array.from(summaryMap.values()),
  };
};

/** Dynamic Shipping is on: rates come from the shipping provider instead of the fixed fee. */
export const isDynamicShippingActive = (settings = {}) =>
  settings.shippingEnabled === true &&
  String(settings.shippingProvider || "shiprocket").toLowerCase() === "shiprocket";

/** Fallback Shipping only counts as on when it has an amount: a missing amount must not ship for free. */
export const isFallbackShippingActive = (settings = {}) =>
  settings.fallbackShippingEnabled === true && Number(settings.fallbackShippingFee) > 0;

/**
 * The only place that decides whether an order ships free because of its value.
 * `subtotal` is before coupons, `discountedSubtotal` after them.
 */
export const evaluateFreeShipping = ({ subtotal, discountedSubtotal = 0, settings = {} }) => {
  const threshold = roundCurrency(settings.freeShippingThreshold);
  const switchedOn =
    typeof settings.freeShippingEnabled === "boolean" ? settings.freeShippingEnabled : threshold > 0;
  // A threshold of 0 would make every order free, so it counts as "not configured"
  const enabled = switchedOn && threshold > 0;
  const calculationBasis =
    settings.freeShippingCalculationBasis === "BEFORE_DISCOUNT" ? "BEFORE_DISCOUNT" : "AFTER_DISCOUNT";
  const eligibleSubtotal = roundCurrency(
    calculationBasis === "BEFORE_DISCOUNT" ? subtotal ?? discountedSubtotal : discountedSubtotal
  );
  const unlocked = enabled && eligibleSubtotal >= threshold;

  return {
    enabled,
    threshold: enabled ? threshold : 0,
    calculationBasis,
    eligibleSubtotal,
    remaining: enabled && !unlocked ? roundCurrency(threshold - eligibleSubtotal) : 0,
    // Rounded down, so 100 always means unlocked
    progress: unlocked ? 100 : enabled ? Math.floor((eligibleSubtotal / threshold) * 10000) / 100 : 0,
    unlocked,
  };
};

/**
 * Store-level shipping fee calculator supporting both:
 *  - Object API: calculateShipping({ discountedSubtotal, dynamicShippingAmount, settings })
 *  - Legacy scalar API: calculateShipping(discountedSubtotal, settings)
 */
export const calculateShipping = (inputOrSubtotal, settingsArg = {}) => {
  const isObjectCall =
    inputOrSubtotal && typeof inputOrSubtotal === "object" && !Array.isArray(inputOrSubtotal);

  const settings = isObjectCall ? inputOrSubtotal.settings || {} : settingsArg || {};
  const base = Math.max(
    0,
    Number(isObjectCall ? inputOrSubtotal.discountedSubtotal : inputOrSubtotal) || 0
  );
  const dynamicShippingAmount = isObjectCall ? inputOrSubtotal.dynamicShippingAmount : undefined;

  const isDynamicActive = isDynamicShippingActive(settings);
  const subtotal = isObjectCall ? inputOrSubtotal.subtotal : undefined;

  if (evaluateFreeShipping({ subtotal, discountedSubtotal: base, settings }).unlocked) {
    return 0;
  }

  if (isDynamicActive && dynamicShippingAmount !== undefined && dynamicShippingAmount !== null) {
    const dyn = Number(dynamicShippingAmount);
    if (Number.isFinite(dyn) && dyn >= 0) {
      return roundCurrency(dyn);
    }
  }

  if (isDynamicActive) {
    if (settings.fallbackShippingEnabled === true) {
      return roundCurrency(Math.max(0, Number(settings.fallbackShippingFee || 0) || 0));
    }
    // Dynamic shipping requires an authoritative dynamic rate unless fallback is explicitly enabled
    return 0;
  }

  const shippingFee = Math.max(0, Number(settings.shippingFee ?? settings.defaultShippingFee ?? 0) || 0);
  if (shippingFee <= 0) return 0;
  return roundCurrency(shippingFee);
};

/**
 * Authoritative single tax + shipping + final total calculator.
 * Accepts either itemized `{ lines, discountedSubtotal, taxRulesById, now }` (preferred)
 * or scalar `discountedSubtotal` (backward compatibility).
 */
export const calculateOrderCharges = (input, settingsOverride = null) => {
  const cfg = settingsOverride || getPricingConfig();

  if (input && typeof input === "object" && Array.isArray(input.lines)) {
    const now = input.now || new Date();
    const base =
      input.discountedSubtotal !== undefined
        ? roundCurrency(input.discountedSubtotal)
        : roundCurrency(
            input.lines.reduce(
              (sum, l) =>
                sum + Math.max(0, Number(l.unitPrice || 0) * Number(l.quantity || 0) - Number(l.itemDiscount || 0)),
              0
            )
          );

    const taxResult = calculateOrderTax(input.lines, cfg, input.taxRulesById || new Map(), now);
    const shippingAmount = calculateShipping({
      subtotal: input.subtotal,
      discountedSubtotal: base,
      dynamicShippingAmount: input.dynamicShippingAmount,
      settings: cfg,
    });
    const totalAmount = roundCurrency(base + taxResult.tax_amount + shippingAmount);

    return {
      tax_amount: taxResult.tax_amount,
      shipping_amount: shippingAmount,
      total_amount: totalAmount,
      lineDetails: taxResult.lineDetails,
      taxSummary: taxResult.taxSummary,
    };
  }

  // Scalar fallback path for callers passing only discountedSubtotal
  const base = roundCurrency(input);
  const syntheticRule = resolveApplicableTaxRule({ settings: cfg });
  const taxAmount = cfg.taxEnabled ? calculateLineTax(base, syntheticRule.taxRateSnapshot) : 0;
  const shippingAmount = calculateShipping(base, cfg);

  return {
    tax_amount: taxAmount,
    shipping_amount: shippingAmount,
    total_amount: roundCurrency(base + taxAmount + shippingAmount),
    lineDetails: [],
    taxSummary:
      cfg.taxEnabled && syntheticRule.taxRateSnapshot > 0
        ? [
            {
              rate: syntheticRule.taxRateSnapshot,
              name: syntheticRule.taxRuleNameSnapshot,
              code: syntheticRule.taxRuleCodeSnapshot,
              hsnCode: syntheticRule.hsnCodeSnapshot || "",
              taxableAmount: base,
              taxAmount,
            },
          ]
        : [],
  };
};
