import TaxRule from "../Models/TaxRule.js";
import Product from "../Models/Product.js";
import StoreSettings from "../Models/StoreSettings.js";
import OrderItem from "../Models/OrderItem.js";
import { isTaxRuleUsable } from "../Utils/pricingConfig.js";
import {
  isValidObjectId,
  asNonEmptyString,
  escapeRegex,
  handleControllerError,
} from "../Utils/validation.js";

const CODE_REGEX = /^[A-Z0-9_-]{2,64}$/;

const parseStrictRate = (value) => {
  if (typeof value === "boolean" || value === null || value === undefined || value === "") {
    return { valid: false };
  }
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0 || num > 100) {
    return { valid: false };
  }
  return { valid: true, value: Math.round((num + Number.EPSILON) * 100) / 100 };
};

const parseOptionalDate = (raw, { endOfDayIfDateOnly = false } = {}) => {
  if (raw === undefined) {
    return { provided: false, valid: true, value: undefined };
  }
  if (raw === null || raw === "") {
    return { provided: true, valid: true, value: null };
  }
  if (raw instanceof Date) {
    if (Number.isNaN(raw.getTime())) return { provided: true, valid: false };
    return { provided: true, valid: true, value: raw };
  }
  if (typeof raw !== "string" && typeof raw !== "number") {
    return { provided: true, valid: false };
  }
  const str = String(raw).trim();
  if (!str) {
    return { provided: true, valid: true, value: null };
  }
  let parsed;
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    parsed = new Date(endOfDayIfDateOnly ? `${str}T23:59:59.999Z` : `${str}T00:00:00.000Z`);
  } else {
    parsed = new Date(str);
  }
  if (Number.isNaN(parsed.getTime())) {
    return { provided: true, valid: false };
  }
  return { provided: true, valid: true, value: parsed };
};

const normalizeHsnCode = (value) => {
  if (value === undefined || value === null) return "";
  return String(value).trim().replace(/\s+/g, "").toUpperCase();
};

const formatTaxRule = (doc, now = new Date()) => {
  const plain = typeof doc?.toObject === "function" ? doc.toObject() : { ...doc };
  return {
    ...plain,
    isUsableNow: isTaxRuleUsable(plain, now),
  };
};

// GET /api/tax-rules (Admin / Super Admin only)
export const getAllTaxRules = async (req, res) => {
  try {
    const { activeOnly, usableOnly, search } = req.query || {};
    const query = {};
    if (String(activeOnly).toLowerCase() === "true") {
      query.isActive = true;
    }
    if (typeof search === "string" && search.trim()) {
      const rx = { $regex: escapeRegex(search.trim()), $options: "i" };
      query.$or = [{ name: rx }, { code: rx }, { hsnCode: rx }];
    }

    const rules = await TaxRule.find(query).sort({ createdAt: -1 }).lean();
    const now = new Date();
    let formatted = (rules || []).map((r) => formatTaxRule(r, now));
    if (String(usableOnly).toLowerCase() === "true") {
      formatted = formatted.filter((r) => r.isUsableNow);
    }

    return res.status(200).json({
      success: true,
      count: formatted.length,
      data: formatted,
    });
  } catch (error) {
    return handleControllerError(res, error, "Get Tax Rules Error");
  }
};

// POST /api/tax-rules (Admin / Super Admin only)
export const createTaxRule = async (req, res) => {
  try {
    const body = req.body || {};
    const cleanName = asNonEmptyString(body.name);
    if (!cleanName || cleanName.length < 2) {
      return res.status(400).json({
        success: false,
        message: "Tax rule name is required (at least 2 characters)",
      });
    }

    const rawCode = asNonEmptyString(body.code);
    const normalizedCode = rawCode ? rawCode.replace(/\s+/g, "_").toUpperCase() : "";
    if (!normalizedCode || !CODE_REGEX.test(normalizedCode)) {
      return res.status(400).json({
        success: false,
        message:
          "Tax rule code is required (2-64 chars: uppercase letters, numbers, underscores, or hyphens)",
      });
    }

    const rateCheck = parseStrictRate(body.rate);
    if (!rateCheck.valid) {
      return res.status(400).json({
        success: false,
        message: "Tax rate must be a finite number between 0 and 100",
      });
    }

    if (body.isActive !== undefined && typeof body.isActive !== "boolean") {
      return res.status(400).json({
        success: false,
        message: "isActive must be a boolean",
      });
    }

    const fromCheck = parseOptionalDate(body.effectiveFrom, { endOfDayIfDateOnly: false });
    if (!fromCheck.valid) {
      return res.status(400).json({
        success: false,
        message: "effectiveFrom must be a valid date",
      });
    }

    const toCheck = parseOptionalDate(body.effectiveTo, { endOfDayIfDateOnly: true });
    if (!toCheck.valid) {
      return res.status(400).json({
        success: false,
        message: "effectiveTo must be a valid date",
      });
    }

    if (fromCheck.value && toCheck.value && toCheck.value.getTime() < fromCheck.value.getTime()) {
      return res.status(400).json({
        success: false,
        message: "effectiveTo cannot be earlier than effectiveFrom",
      });
    }

    const duplicate = await TaxRule.findOne({ code: normalizedCode }).select("_id").lean();
    if (duplicate) {
      return res.status(409).json({
        success: false,
        message: `Tax rule code "${normalizedCode}" already exists`,
      });
    }

    const hsnCode = normalizeHsnCode(body.hsnCode);
    if (hsnCode.length > 32) {
      return res.status(400).json({
        success: false,
        message: "HSN code cannot exceed 32 characters",
      });
    }

    const adminId = req.user?._id || req.user?.id || null;
    const rule = await TaxRule.create({
      name: cleanName,
      code: normalizedCode,
      hsnCode,
      rate: rateCheck.value,
      isActive: body.isActive !== undefined ? body.isActive : true,
      effectiveFrom: fromCheck.provided ? fromCheck.value : null,
      effectiveTo: toCheck.provided ? toCheck.value : null,
      createdBy: adminId,
      updatedBy: adminId,
    });

    return res.status(201).json({
      success: true,
      message: "Tax rule created successfully",
      data: formatTaxRule(rule),
    });
  } catch (error) {
    return handleControllerError(res, error, "Create Tax Rule Error");
  }
};

// PUT /api/tax-rules/:id (Admin / Super Admin only)
export const updateTaxRule = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid tax rule ID" });
    }

    const existing = await TaxRule.findById(req.params.id);
    if (!existing) {
      return res.status(404).json({ success: false, message: "Tax rule not found" });
    }

    const body = req.body || {};

    if (body.name !== undefined) {
      const cleanName = asNonEmptyString(body.name);
      if (!cleanName || cleanName.length < 2) {
        return res.status(400).json({
          success: false,
          message: "Tax rule name must be at least 2 characters",
        });
      }
      existing.name = cleanName;
    }

    if (body.code !== undefined) {
      const rawCode = asNonEmptyString(body.code);
      const normalizedCode = rawCode ? rawCode.replace(/\s+/g, "_").toUpperCase() : "";
      if (!normalizedCode || !CODE_REGEX.test(normalizedCode)) {
        return res.status(400).json({
          success: false,
          message:
            "Tax rule code is required (2-64 chars: uppercase letters, numbers, underscores, or hyphens)",
        });
      }
      const duplicate = await TaxRule.findOne({
        code: normalizedCode,
        _id: { $ne: existing._id },
      })
        .select("_id")
        .lean();
      if (duplicate) {
        return res.status(409).json({
          success: false,
          message: `Tax rule code "${normalizedCode}" already exists`,
        });
      }
      existing.code = normalizedCode;
    }

    if (body.hsnCode !== undefined) {
      const hsnCode = normalizeHsnCode(body.hsnCode);
      if (hsnCode.length > 32) {
        return res.status(400).json({
          success: false,
          message: "HSN code cannot exceed 32 characters",
        });
      }
      existing.hsnCode = hsnCode;
    }

    if (body.rate !== undefined) {
      const rateCheck = parseStrictRate(body.rate);
      if (!rateCheck.valid) {
        return res.status(400).json({
          success: false,
          message: "Tax rate must be a finite number between 0 and 100",
        });
      }
      existing.rate = rateCheck.value;
    }

    if (body.isActive !== undefined) {
      if (typeof body.isActive !== "boolean") {
        return res.status(400).json({
          success: false,
          message: "isActive must be a boolean",
        });
      }
      existing.isActive = body.isActive;
    }

    const fromCheck = parseOptionalDate(body.effectiveFrom, { endOfDayIfDateOnly: false });
    if (!fromCheck.valid) {
      return res.status(400).json({
        success: false,
        message: "effectiveFrom must be a valid date",
      });
    }

    const toCheck = parseOptionalDate(body.effectiveTo, { endOfDayIfDateOnly: true });
    if (!toCheck.valid) {
      return res.status(400).json({
        success: false,
        message: "effectiveTo must be a valid date",
      });
    }

    const nextFrom = fromCheck.provided ? fromCheck.value : existing.effectiveFrom;
    const nextTo = toCheck.provided ? toCheck.value : existing.effectiveTo;
    if (nextFrom && nextTo && new Date(nextTo).getTime() < new Date(nextFrom).getTime()) {
      return res.status(400).json({
        success: false,
        message: "effectiveTo cannot be earlier than effectiveFrom",
      });
    }

    if (fromCheck.provided) existing.effectiveFrom = fromCheck.value;
    if (toCheck.provided) existing.effectiveTo = toCheck.value;
    existing.updatedBy = req.user?._id || req.user?.id || existing.updatedBy;

    await existing.save();

    return res.status(200).json({
      success: true,
      message: "Tax rule updated successfully",
      data: formatTaxRule(existing),
    });
  } catch (error) {
    return handleControllerError(res, error, "Update Tax Rule Error");
  }
};

// PATCH /api/tax-rules/:id/status (Admin / Super Admin only)
export const updateTaxRuleStatus = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid tax rule ID" });
    }

    const existing = await TaxRule.findById(req.params.id);
    if (!existing) {
      return res.status(404).json({ success: false, message: "Tax rule not found" });
    }

    const body = req.body || {};
    if (body.isActive !== undefined && typeof body.isActive !== "boolean") {
      return res.status(400).json({
        success: false,
        message: "isActive must be a boolean",
      });
    }

    existing.isActive =
      typeof body.isActive === "boolean" ? body.isActive : !Boolean(existing.isActive);
    existing.updatedBy = req.user?._id || req.user?.id || existing.updatedBy;
    await existing.save();

    return res.status(200).json({
      success: true,
      message: `Tax rule ${existing.isActive ? "activated" : "deactivated"} successfully`,
      data: formatTaxRule(existing),
    });
  } catch (error) {
    return handleControllerError(res, error, "Update Tax Rule Status Error");
  }
};

// DELETE /api/tax-rules/:id (Protected: rejects deletion if referenced; prefers deactivation)
export const deleteTaxRule = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid tax rule ID" });
    }

    const existing = await TaxRule.findById(req.params.id);
    if (!existing) {
      return res.status(404).json({ success: false, message: "Tax rule not found" });
    }

    const [usedByProduct, usedBySettings, usedByOrderItem] = await Promise.all([
      Product.findOne({ taxRuleId: existing._id }).select("_id").lean(),
      StoreSettings.findOne({ defaultTaxRuleId: existing._id }).select("_id").lean(),
      OrderItem.findOne({ taxRuleIdSnapshot: existing._id }).select("_id").lean(),
    ]);

    if (usedByProduct || usedBySettings || usedByOrderItem) {
      return res.status(409).json({
        success: false,
        message:
          "Cannot delete a tax rule referenced by products, store settings, or historical orders. Deactivate it instead.",
      });
    }

    await TaxRule.deleteOne({ _id: existing._id });
    return res.status(200).json({
      success: true,
      message: "Tax rule deleted successfully",
    });
  } catch (error) {
    return handleControllerError(res, error, "Delete Tax Rule Error");
  }
};
