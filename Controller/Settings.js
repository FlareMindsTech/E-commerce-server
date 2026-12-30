import StoreSettings, {
  DEFAULT_FREE_SHIPPING_PROGRESS_MESSAGE,
  DEFAULT_FREE_SHIPPING_SUCCESS_MESSAGE,
  FREE_SHIPPING_BASES,
} from "../Models/StoreSettings.js";
import TaxRule from "../Models/TaxRule.js";
import { getActivePricingSettings, isTaxRuleUsable } from "../Utils/pricingConfig.js";
import { isValidObjectId, handleControllerError } from "../Utils/validation.js";
import { notifySystemEvent } from "../Services/notifications/notificationService.js";

const parseStrictBoolean = (value) => {
  if (typeof value === "boolean") return { valid: true, value };
  return { valid: false, value: null };
};

const parseBoundedNumber = (value, { min = 0, max = Infinity } = {}) => {
  if (typeof value === "boolean" || value === null || value === undefined || value === "") {
    return { valid: false, value: null };
  }
  const num = Number(value);
  if (!Number.isFinite(num) || num < min || num > max) {
    return { valid: false, value: null };
  }
  return { valid: true, value: Math.round((num + Number.EPSILON) * 100) / 100 };
};

const badRequest = (res, message) => res.status(400).json({ success: false, message });

const formatRuleSummary = (rule) => {
  if (!rule) return null;
  return {
    _id: rule._id,
    name: rule.name,
    code: rule.code,
    hsnCode: rule.hsnCode || "",
    rate: Number(rule.rate || 0),
    isActive: Boolean(rule.isActive),
    effectiveFrom: rule.effectiveFrom || null,
    effectiveTo: rule.effectiveTo || null,
  };
};

/**
 * Public / Admin Pricing Settings
 * GET /api/settings/pricing
 */
export const getPricingSettings = async (req, res) => {
  try {
    const settings = await getActivePricingSettings();
    const callerRole = (req.user?.role || "").toLowerCase();
    const isAdmin = callerRole === "admin" || callerRole === "super admin";

    const basePayload = {
      taxEnabled: Boolean(settings.taxEnabled),
      shippingFee: Number(settings.shippingFee || 0),
      freeShippingThreshold: Number(settings.freeShippingThreshold || 0),
      shippingProvider: settings.shippingProvider || "shiprocket",
      shippingEnabled: Boolean(settings.shippingEnabled),
      freeShippingEnabled: Boolean(settings.freeShippingEnabled),
      freeShippingCalculationBasis: settings.freeShippingCalculationBasis,
      freeShippingProgressMessage: settings.freeShippingProgressMessage,
      freeShippingSuccessMessage: settings.freeShippingSuccessMessage,
      fallbackShippingEnabled: Boolean(settings.fallbackShippingEnabled),
      taxMode: "per_product",
    };

    if (isAdmin) {
      return res.status(200).json({
        success: true,
        data: {
          ...basePayload,
          defaultTaxRuleId: settings.defaultTaxRuleId || null,
          defaultTaxRule: formatRuleSummary(settings.defaultTaxRule),
          legacyTaxRate: Number(settings.legacyTaxRate || 0),
          pickupPincode: settings.pickupPincode || "641664",
          pickupLocation: settings.pickupLocation || "Palladam",
          shippingQuoteTtlSeconds: Number(settings.shippingQuoteTtlSeconds || 300),
          shippingMarkupType: settings.shippingMarkupType || "flat",
          shippingMarkupValue: Number(settings.shippingMarkupValue || 0),
          fallbackShippingFee: Number(settings.fallbackShippingFee || 0),
          defaultPackageWeightKg: Number(settings.defaultPackageWeightKg || 0.5),
          defaultPackageLengthCm: Number(settings.defaultPackageLengthCm || 30),
          defaultPackageBreadthCm: Number(settings.defaultPackageBreadthCm || 25),
          defaultPackageHeightCm: Number(settings.defaultPackageHeightCm || 5),
          courierSelectionMode: settings.courierSelectionMode || "cheapest",
          allowedCourierIds: Array.isArray(settings.allowedCourierIds) ? settings.allowedCourierIds : [],
        },
      });
    }

    return res.status(200).json({
      success: true,
      data: basePayload,
    });
  } catch (error) {
    return handleControllerError(res, error, "Get Pricing Settings Error");
  }
};

/**
 * Admin: Update Pricing Settings (Shipping & Tax)
 * PUT /api/settings/pricing
 */
export const updatePricingSettings = async (req, res) => {
  try {
    const body = req.body || {};

    if (body.taxEnabled === undefined) {
      return res.status(400).json({
        success: false,
        message: "taxEnabled must be a boolean",
      });
    }
    const parsedTaxEnabled = parseStrictBoolean(body.taxEnabled);
    if (!parsedTaxEnabled.valid) {
      return res.status(400).json({
        success: false,
        message: "taxEnabled must be a boolean (true or false)",
      });
    }

    let resolvedDefaultTaxRuleId = null;
    let resolvedDefaultTaxRule = null;

    if (body.defaultTaxRuleId !== undefined && body.defaultTaxRuleId !== null && body.defaultTaxRuleId !== "") {
      const rawId = String(body.defaultTaxRuleId).trim();
      if (!isValidObjectId(rawId)) {
        return res.status(400).json({
          success: false,
          message: "Invalid defaultTaxRuleId",
        });
      }
      const rule = await TaxRule.findById(rawId).lean();
      if (!rule) {
        return res.status(404).json({
          success: false,
          message: "Selected Default Tax Rule was not found",
        });
      }
      if (!rule.isActive) {
        return res.status(400).json({
          success: false,
          message: "Selected Default Tax Rule is inactive. Please select an active Tax Rule.",
        });
      }
      if (parsedTaxEnabled.value && !isTaxRuleUsable(rule)) {
        return res.status(400).json({
          success: false,
          message: "Selected Default Tax Rule is outside its effective date window.",
        });
      }
      resolvedDefaultTaxRuleId = rule._id;
      resolvedDefaultTaxRule = rule;
    }

    // Legacy taxRate optional for backward compatibility; cleared when defaultTaxRuleId is configured
    let legacyTaxRateToSave = 0;
    if (!resolvedDefaultTaxRuleId && body.taxRate !== undefined) {
      const parsedLegacyRate = parseBoundedNumber(body.taxRate, { min: 0, max: 100 });
      if (!parsedLegacyRate.valid) {
        return res.status(400).json({
          success: false,
          message: "taxRate must be a valid number between 0 and 100",
        });
      }
      legacyTaxRateToSave = parsedLegacyRate.value;
    }

    const parsedShippingFee = parseBoundedNumber(body.shippingFee, { min: 0 });
    if (!parsedShippingFee.valid) {
      return res.status(400).json({
        success: false,
        message: "shippingFee must be a non-negative number",
      });
    }

    const parsedFreeThreshold = parseBoundedNumber(body.freeShippingThreshold, { min: 0 });
    if (!parsedFreeThreshold.valid) {
      return res.status(400).json({
        success: false,
        message: "freeShippingThreshold must be a non-negative number",
      });
    }

    const existingSettings = await getActivePricingSettings();

    const shippingProvider =
      body.shippingProvider !== undefined
        ? String(body.shippingProvider || "").trim().toLowerCase()
        : existingSettings.shippingProvider;
    if (!["shiprocket", "fixed"].includes(shippingProvider)) {
      return res.status(400).json({
        success: false,
        message: "shippingProvider must be either shiprocket or fixed",
      });
    }

    let shippingEnabled = existingSettings.shippingEnabled;
    if (body.shippingEnabled !== undefined) {
      const parsedSE = parseStrictBoolean(body.shippingEnabled);
      if (!parsedSE.valid) {
        return res.status(400).json({ success: false, message: "shippingEnabled must be a boolean" });
      }
      shippingEnabled = parsedSE.value;
    }

    const pickupPincode =
      body.pickupPincode !== undefined
        ? String(body.pickupPincode || "").trim()
        : existingSettings.pickupPincode || "641664";
    if (!/^[1-9][0-9]{5}$/.test(pickupPincode)) {
      return res.status(400).json({
        success: false,
        message: "pickupPincode must be a valid 6-digit Indian pincode",
      });
    }

    const pickupLocation =
      body.pickupLocation !== undefined
        ? String(body.pickupLocation || "").trim() || "Palladam"
        : existingSettings.pickupLocation || "Palladam";

    const shippingMarkupType =
      body.shippingMarkupType !== undefined
        ? String(body.shippingMarkupType || "").trim().toLowerCase()
        : existingSettings.shippingMarkupType || "flat";
    if (!["flat", "percent"].includes(shippingMarkupType)) {
      return res.status(400).json({
        success: false,
        message: "shippingMarkupType must be flat or percent",
      });
    }

    const shippingMarkupValue =
      body.shippingMarkupValue !== undefined
        ? parseBoundedNumber(body.shippingMarkupValue, {
            min: 0,
            max: shippingMarkupType === "percent" ? 500 : 100000,
          })
        : { valid: true, value: Number(existingSettings.shippingMarkupValue || 0) };
    if (!shippingMarkupValue.valid) {
      return res.status(400).json({
        success: false,
        message: "shippingMarkupValue must be a non-negative number",
      });
    }

    let freeShippingEnabled = existingSettings.freeShippingEnabled;
    if (body.freeShippingEnabled !== undefined) {
      const parsedFSE = parseStrictBoolean(body.freeShippingEnabled);
      if (!parsedFSE.valid) {
        return res.status(400).json({ success: false, message: "freeShippingEnabled must be a boolean" });
      }
      freeShippingEnabled = parsedFSE.value;
    }
    if (freeShippingEnabled && parsedFreeThreshold.value <= 0) {
      return badRequest(res, "Free Shipping Threshold is ON, so its minimum order amount must be greater than 0");
    }

    const freeShippingCalculationBasis =
      body.freeShippingCalculationBasis ?? existingSettings.freeShippingCalculationBasis;
    if (!FREE_SHIPPING_BASES.includes(freeShippingCalculationBasis)) {
      return badRequest(res, "freeShippingCalculationBasis must be BEFORE_DISCOUNT or AFTER_DISCOUNT");
    }

    const messages = {};
    for (const [field, fallbackText] of [
      ["freeShippingProgressMessage", DEFAULT_FREE_SHIPPING_PROGRESS_MESSAGE],
      ["freeShippingSuccessMessage", DEFAULT_FREE_SHIPPING_SUCCESS_MESSAGE],
    ]) {
      const raw = body[field] ?? existingSettings[field] ?? "";
      if (typeof raw !== "string" || raw.trim().length > 160) {
        return badRequest(res, `${field} must be text of at most 160 characters`);
      }
      messages[field] = raw.trim() || fallbackText;
    }
    if (!messages.freeShippingProgressMessage.includes("{remaining}")) {
      return badRequest(res, "The progress message must contain {remaining}");
    }

    let fallbackShippingEnabled = existingSettings.fallbackShippingEnabled;
    if (body.fallbackShippingEnabled !== undefined) {
      const parsedFallback = parseStrictBoolean(body.fallbackShippingEnabled);
      if (!parsedFallback.valid) {
        return res.status(400).json({ success: false, message: "fallbackShippingEnabled must be a boolean" });
      }
      fallbackShippingEnabled = parsedFallback.value;
    }

    const fallbackShippingFee =
      body.fallbackShippingFee !== undefined
        ? parseBoundedNumber(body.fallbackShippingFee, { min: 0 })
        : { valid: true, value: Number(existingSettings.fallbackShippingFee || 0) };
    if (!fallbackShippingFee.valid) {
      return res.status(400).json({
        success: false,
        message: "fallbackShippingFee must be a non-negative number",
      });
    }
    if (fallbackShippingEnabled && fallbackShippingFee.value <= 0) {
      return badRequest(res, "Fallback Shipping is ON, so its amount must be greater than 0");
    }

    const shippingQuoteTtlSeconds =
      body.shippingQuoteTtlSeconds !== undefined
        ? parseBoundedNumber(body.shippingQuoteTtlSeconds, { min: 30, max: 3600 })
        : { valid: true, value: Number(existingSettings.shippingQuoteTtlSeconds || 300) };
    if (!shippingQuoteTtlSeconds.valid) {
      return res.status(400).json({
        success: false,
        message: "shippingQuoteTtlSeconds must be between 30 and 3600 seconds",
      });
    }

    const defaultPackageWeightKg =
      body.defaultPackageWeightKg !== undefined
        ? parseBoundedNumber(body.defaultPackageWeightKg, { min: 0.01, max: 1000 })
        : { valid: true, value: Number(existingSettings.defaultPackageWeightKg || 0.5) };
    if (!defaultPackageWeightKg.valid) {
      return res.status(400).json({
        success: false,
        message: "defaultPackageWeightKg must be greater than 0",
      });
    }

    const defaultPackageLengthCm =
      body.defaultPackageLengthCm !== undefined
        ? parseBoundedNumber(body.defaultPackageLengthCm, { min: 0.5, max: 500 })
        : { valid: true, value: Number(existingSettings.defaultPackageLengthCm || 30) };
    const defaultPackageBreadthCm =
      body.defaultPackageBreadthCm !== undefined
        ? parseBoundedNumber(body.defaultPackageBreadthCm, { min: 0.5, max: 500 })
        : { valid: true, value: Number(existingSettings.defaultPackageBreadthCm || 25) };
    const defaultPackageHeightCm =
      body.defaultPackageHeightCm !== undefined
        ? parseBoundedNumber(body.defaultPackageHeightCm, { min: 0.5, max: 500 })
        : { valid: true, value: Number(existingSettings.defaultPackageHeightCm || 5) };
    if (
      !defaultPackageLengthCm.valid ||
      !defaultPackageBreadthCm.valid ||
      !defaultPackageHeightCm.valid
    ) {
      return res.status(400).json({
        success: false,
        message: "Default package dimensions (length, breadth, height) must be greater than 0",
      });
    }

    const rawSelectionMode =
      body.courierSelectionMode !== undefined
        ? body.courierSelectionMode
        : body.courierSelection?.mode;
    const courierSelectionMode =
      rawSelectionMode !== undefined
        ? String(rawSelectionMode || "").trim().toLowerCase()
        : existingSettings.courierSelectionMode || "cheapest";
    if (!["cheapest", "fastest", "admin_selected"].includes(courierSelectionMode)) {
      return res.status(400).json({
        success: false,
        message: "courierSelectionMode must be cheapest, fastest, or admin_selected",
      });
    }

    const rawAllowedIds =
      body.allowedCourierIds !== undefined
        ? body.allowedCourierIds
        : body.courierSelection?.allowedCourierIds;
    let allowedCourierIds = Array.isArray(existingSettings.allowedCourierIds)
      ? existingSettings.allowedCourierIds
      : [];
    if (rawAllowedIds !== undefined) {
      if (!Array.isArray(rawAllowedIds)) {
        return res.status(400).json({
          success: false,
          message: "allowedCourierIds must be an array of numeric Shiprocket courier IDs",
        });
      }
      const parsedIds = [];
      for (const item of rawAllowedIds) {
        const num = Number(item);
        if (!Number.isInteger(num) || num <= 0) {
          return res.status(400).json({
            success: false,
            message: "Each allowedCourierIds entry must be a positive integer Shiprocket courier ID",
          });
        }
        parsedIds.push(num);
      }
      allowedCourierIds = Array.from(new Set(parsedIds));
    }

    const updated = await StoreSettings.findOneAndUpdate(
      { key: "pricing" },
      {
        $set: {
          key: "pricing",
          taxEnabled: parsedTaxEnabled.value,
          defaultTaxRuleId: resolvedDefaultTaxRuleId,
          taxRate: legacyTaxRateToSave,
          shippingFee: parsedShippingFee.value,
          freeShippingThreshold: parsedFreeThreshold.value,
          shippingProvider,
          shippingEnabled,
          pickupPincode,
          pickupLocation,
          shippingQuoteTtlSeconds: Math.round(shippingQuoteTtlSeconds.value),
          shippingMarkupType,
          shippingMarkupValue: shippingMarkupValue.value,
          freeShippingEnabled,
          freeShippingCalculationBasis,
          ...messages,
          fallbackShippingEnabled,
          fallbackShippingFee: fallbackShippingFee.value,
          defaultPackageWeightKg: defaultPackageWeightKg.value,
          defaultPackageLengthCm: defaultPackageLengthCm.value,
          defaultPackageBreadthCm: defaultPackageBreadthCm.value,
          defaultPackageHeightCm: defaultPackageHeightCm.value,
          courierSelectionMode,
          allowedCourierIds,
          updatedBy: req.user?._id || req.user?.id || null,
        },
      },
      { upsert: true, new: true, runValidators: true }
    );

    const providerLabel =
      updated.shippingProvider === "shiprocket" && updated.shippingEnabled
        ? `Shiprocket (${updated.pickupPincode || "641664"})`
        : "Fixed Rate";
    await notifySystemEvent({
      action: "SHIPPING_SETTINGS_UPDATED",
      title: "Shipping & Tax Settings Updated",
      message: `Store settings updated: Shipping ${providerLabel}, Tax ${updated.taxEnabled ? "Enabled" : "Disabled"}.`,
      priority: "NORMAL",
      entityType: "SYSTEM",
      entityId: String(updated._id),
      metadata: {
        shippingProvider: updated.shippingProvider,
        shippingEnabled: updated.shippingEnabled,
        taxEnabled: updated.taxEnabled,
        courierSelectionMode: updated.courierSelectionMode,
      },
      requiredPermission: ["pricing", "tax_rules"],
    });

    return res.status(200).json({
      success: true,
      message: "Shipping & Tax settings updated successfully",
      data: {
        taxEnabled: Boolean(updated.taxEnabled),
        defaultTaxRuleId: updated.defaultTaxRuleId ? String(updated.defaultTaxRuleId) : null,
        defaultTaxRule: formatRuleSummary(resolvedDefaultTaxRule),
        legacyTaxRate: Number(updated.taxRate || 0),
        shippingFee: Number(updated.shippingFee || 0),
        freeShippingThreshold: Number(updated.freeShippingThreshold || 0),
        shippingProvider: updated.shippingProvider,
        shippingEnabled: Boolean(updated.shippingEnabled),
        pickupPincode: updated.pickupPincode,
        pickupLocation: updated.pickupLocation,
        shippingQuoteTtlSeconds: Number(updated.shippingQuoteTtlSeconds || 300),
        shippingMarkupType: updated.shippingMarkupType,
        shippingMarkupValue: Number(updated.shippingMarkupValue || 0),
        freeShippingEnabled: Boolean(updated.freeShippingEnabled),
        freeShippingCalculationBasis: updated.freeShippingCalculationBasis,
        freeShippingProgressMessage: updated.freeShippingProgressMessage,
        freeShippingSuccessMessage: updated.freeShippingSuccessMessage,
        fallbackShippingEnabled: Boolean(updated.fallbackShippingEnabled),
        fallbackShippingFee: Number(updated.fallbackShippingFee || 0),
        defaultPackageWeightKg: Number(updated.defaultPackageWeightKg || 0.5),
        defaultPackageLengthCm: Number(updated.defaultPackageLengthCm || 30),
        defaultPackageBreadthCm: Number(updated.defaultPackageBreadthCm || 25),
        defaultPackageHeightCm: Number(updated.defaultPackageHeightCm || 5),
        courierSelectionMode: updated.courierSelectionMode || "cheapest",
        allowedCourierIds: Array.isArray(updated.allowedCourierIds) ? updated.allowedCourierIds : [],
        taxMode: "per_product",
      },
    });
  } catch (error) {
    return handleControllerError(res, error, "Update Pricing Settings Error");
  }
};
