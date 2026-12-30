import mongoose from "mongoose";
import { logger } from "./logger.js";

export const isValidObjectId = (id) =>
  typeof id === "string" && mongoose.Types.ObjectId.isValid(id);

export const asNonEmptyString = (val) => {
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
};

export const asOptionalString = (val) => {
  if (val === undefined || val === null) return undefined;
  if (typeof val !== "string") return null;
  return val.trim();
};

/**
 * Pick a variant option (size or colour) from the ones it offers.
 * Asked for: the matching option, or null when it is not offered.
 * Not asked for: the only option there is, or null because nobody may guess for the customer.
 */
export const resolveVariantOption = (options, requested) => {
  const list = (Array.isArray(options) ? options : [options]).filter(Boolean);
  if (requested) {
    const wanted = String(requested).trim().toLowerCase();
    return list.find((o) => String(o).toLowerCase() === wanted) || null;
  }
  return list.length === 1 ? list[0] : null;
};

/**
 * Size charts from a request body: one chart, a list, or either as JSON text (multipart forms).
 * undefined means "leave as is"; null or "" clears them. The model checks the contents.
 */
export const parseSizeGuideInput = (raw) => {
  if (raw === undefined) return { provided: false };
  let value = raw;
  if (typeof value === "string" && value.trim()) {
    try {
      value = JSON.parse(value);
    } catch {
      return { provided: true, error: "Invalid size guide format" };
    }
  }
  if (value === null || value === "" || (typeof value === "string" && !value.trim())) {
    return { provided: true, sizeGuide: [] };
  }
  const charts = Array.isArray(value) ? value : [value];
  const isValid = charts.every(
    (chart) =>
      asNonEmptyString(chart?.type) &&
      Array.isArray(chart.measurements) &&
      chart.measurements.every((row) => asNonEmptyString(row?.size))
  );
  return isValid
    ? { provided: true, sizeGuide: charts }
    : { provided: true, error: "Each size chart needs a type and measurements with a size" };
};

export const escapeRegex = (str) =>
  String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const parsePagination = (
  query = {},
  { defaultLimit = 50, maxLimit = 200 } = {}
) => {
  const rawPage = parseInt(query.page, 10);
  const page = Number.isFinite(rawPage) && rawPage >= 1 ? rawPage : 1;

  const rawLimit = parseInt(query.limit, 10);
  let limit = defaultLimit;
  if (Number.isFinite(rawLimit) && rawLimit >= 1) {
    limit = Math.min(rawLimit, maxLimit);
  }

  return {
    page,
    limit,
    skip: (page - 1) * limit,
  };
};

export const extractUploadedFiles = (req) => {
  if (!req) return [];
  if (req.file) return [req.file];
  if (Array.isArray(req.files)) return req.files;
  if (req.files && typeof req.files === "object") {
    return Object.values(req.files).flat().filter(Boolean);
  }
  return [];
};

export const sendError = (res, status, message, code = "REQUEST_ERROR") =>
  res.status(status).json({
    success: false,
    message,
    code,
  });

export const handleControllerError = (
  res,
  error,
  context = "Server Error",
  code = null
) => {
  if (error?.name === "ValidationError") {
    return res.status(400).json({
      success: false,
      message:
        Object.values(error.errors || {})
          .map((e) => e.message)
          .join(", ") || "Validation error",
      code: code || "VALIDATION_ERROR",
    });
  }
  if (error?.name === "CastError") {
    return res.status(400).json({
      success: false,
      message: "Invalid resource identifier",
      code: code || "INVALID_ID",
    });
  }
  if (error?.code === 11000) {
    const field = Object.keys(error.keyValue || {})[0] || "Field";
    return res.status(409).json({
      success: false,
      message: `${field} already exists`,
      code: code || "DUPLICATE_RESOURCE",
    });
  }
  if (error?.name === "MulterError" || error?.status === 400) {
    return res.status(400).json({
      success: false,
      message: error.message || "Bad request",
      code: code || "BAD_REQUEST",
    });
  }
  logger.error(context, {
    message:
      error?.message ||
      error?.error?.description ||
      (error && typeof error === "object" ? JSON.stringify(error).slice(0, 300) : String(error)),
    name: error?.name,
  });
  return res.status(500).json({
    success: false,
    message: "Internal server error",
    code: code || "INTERNAL_ERROR",
  });
};
