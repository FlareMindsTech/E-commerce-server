import StoreSettings from "../Models/StoreSettings.js";
import TaxRule from "../Models/TaxRule.js";
import { getActivePricingSettings, isTaxRuleUsable } from "../Utils/pricingConfig.js";
import { isValidObjectId, handleControllerError } from "../Utils/validation.js";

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
          updatedBy: req.user?._id || req.user?.id || null,
        },
      },
      { upsert: true, new: true, runValidators: true }
    );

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
        taxMode: "per_product",
      },
    });
  } catch (error) {
    return handleControllerError(res, error, "Update Pricing Settings Error");
  }
};
