import StoreSettings from "../Models/StoreSettings.js";
import { getActivePricingSettings } from "../Utils/pricingConfig.js";
import { handleControllerError } from "../Utils/validation.js";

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
  return { valid: true, value: Number(num.toFixed(2)) };
};

/**
 * Public / Customer Read-Only Pricing Settings
 * GET /api/settings/pricing
 */
export const getPricingSettings = async (_req, res) => {
  try {
    const settings = await getActivePricingSettings();
    return res.status(200).json({
      success: true,
      data: {
        taxEnabled: Boolean(settings.taxEnabled),
        taxRate: Number(settings.taxRate || 0),
        shippingFee: Number(settings.shippingFee || 0),
        freeShippingThreshold: Number(settings.freeShippingThreshold || 0),
      },
    });
  } catch (error) {
    return handleControllerError(res, error, "Get Pricing Settings Error");
  }
};

/**
 * Admin: Update Pricing Settings (Tax & Shipping)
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

    const parsedTaxRate = parseBoundedNumber(body.taxRate, { min: 0, max: 100 });
    if (!parsedTaxRate.valid) {
      return res.status(400).json({
        success: false,
        message: "taxRate must be a valid number between 0 and 100",
      });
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
          taxRate: parsedTaxRate.value,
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
        taxRate: Number(updated.taxRate || 0),
        shippingFee: Number(updated.shippingFee || 0),
        freeShippingThreshold: Number(updated.freeShippingThreshold || 0),
      },
    });
  } catch (error) {
    return handleControllerError(res, error, "Update Pricing Settings Error");
  }
};
