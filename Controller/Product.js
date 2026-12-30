import Category from "../Models/Category.js";
import Color from "../Models/Color.js";
import Product from "../Models/Product.js";
import TaxRule from "../Models/TaxRule.js";
import { deleteFromBunny } from "../Utils/bunny.js";
import { validatePositiveMeasure } from "../Services/shipping/shippingUtils.js";
import {
  DEFAULT_LOW_STOCK_THRESHOLD,
  checkAndNotifyStockTransition,
  notifyProductLifecycle,
} from "../Services/notifications/notificationService.js";

const parseAndValidateShippingInput = (rawShipping) => {
  if (rawShipping === undefined) return { provided: false };
  let parsed = rawShipping;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return { provided: true, error: "Invalid shipping configuration format" };
    }
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { provided: true, error: "Invalid shipping configuration object" };
  }

  const fields = [
    ["weightKg", "Shipping weight (kg)"],
    ["lengthCm", "Package length (cm)"],
    ["breadthCm", "Package breadth (cm)"],
    ["heightCm", "Package height (cm)"],
  ];
  const clean = {};
  for (const [key, label] of fields) {
    const res = validatePositiveMeasure(parsed[key], label);
    if (res.provided && !res.valid) {
      return { provided: true, error: res.error };
    }
    clean[key] = res.provided ? res.value : null;
  }
  return { provided: true, shipping: clean };
};
import { parseDispatchInput } from "../Utils/dispatch.js";
import { recordInventoryTransaction } from "../Utils/reservationExpiry.js";
import {
  isValidObjectId,
  asNonEmptyString,
  escapeRegex,
  parsePagination,
  parseSizeGuideInput,
  extractUploadedFiles,
  handleControllerError,
} from "../Utils/validation.js";

const COLOR_POPULATE_FIELDS = "name slug sortOrder hex border isLight isMulticolor";

const parseVariantsInput = (variants) => {
  if (typeof variants === "string") {
    try {
      return JSON.parse(variants);
    } catch {
      return variants;
    }
  }
  return variants;
};

const computeStatusFromVariants = (variants, currentStatus) => {
  if (currentStatus === "Discontinued") return "Discontinued";
  if (!Array.isArray(variants) || variants.length === 0) return currentStatus || "Available";
  const totalStock = variants.reduce((sum, v) => sum + (Number(v.stock) || 0), 0);
  return totalStock === 0 ? "Out of Stock" : "Available";
};

const extractVariantMainColorId = (v) => {
  const raw = v?.mainColorId && typeof v.mainColorId === "object" ? v.mainColorId._id : v?.mainColorId;
  return raw === undefined || raw === null ? "" : String(raw).trim();
};

/**
 * Validates and normalizes product variants: enforces colorName, active mainColorId,
 * valid sizes/SKU/stock/price, uniqueness of SKUs, and preserves legacy color=[colorName].
 */
const prepareValidatedVariants = async (
  variants,
  { excludeProductId = null, requireAtLeastOne = false } = {}
) => {
  if (!Array.isArray(variants) || variants.length === 0) {
    if (requireAtLeastOne) {
      return { error: "At least one product variant is required" };
    }
    return { variants: [] };
  }

  const requestedColorIds = new Set();
  const skus = new Set();

  for (const v of variants) {
    if (!v || typeof v !== "object") {
      return { error: "Invalid variant entry" };
    }
    const cleanColorName = asNonEmptyString(v.colorName);
    if (!cleanColorName) {
      return { error: "Each variant requires a Color Name" };
    }

    const rawColorId = extractVariantMainColorId(v);
    if (!rawColorId || !isValidObjectId(rawColorId)) {
      return { error: "Each variant requires a valid Main Color" };
    }
    requestedColorIds.add(rawColorId);

    const sku = String(v.sku || "").trim().toUpperCase();
    if (!sku) {
      return { error: "Each variant requires a SKU" };
    }
    if (skus.has(sku)) {
      return { error: `Duplicate SKU ${sku} in request` };
    }
    skus.add(sku);
  }

  const activeColors = await Color.find({
    _id: { $in: Array.from(requestedColorIds) },
    isActive: true,
  })
    .select("_id name slug")
    .lean();
  const activeColorMap = new Map(activeColors.map((c) => [String(c._id), c]));

  for (const id of requestedColorIds) {
    if (!activeColorMap.has(id)) {
      return { error: "Selected Main Color is invalid or inactive" };
    }
  }

  const skuQuery = {
    "variants.sku": { $in: Array.from(skus) },
    isActive: { $ne: false },
  };
  if (excludeProductId) {
    skuQuery._id = { $ne: excludeProductId };
  }
  const existingSkuProduct = await Product.findOne(skuQuery).select("variants.sku").lean();
  if (existingSkuProduct) {
    const conflictingSku = (existingSkuProduct.variants || []).find((sv) =>
      skus.has(String(sv.sku || "").trim().toUpperCase())
    )?.sku;
    return { error: `SKU ${conflictingSku || "provided"} already exists` };
  }

  const normalized = variants.map((v) => {
    const cleanColorName = asNonEmptyString(v.colorName);
    const activeColor = activeColorMap.get(extractVariantMainColorId(v));
    const variantObj = {
      colorName: cleanColorName,
      mainColorId: activeColor._id,
      color: [cleanColorName],
      size: v.size,
      sku: String(v.sku).trim().toUpperCase(),
      stock: Number(v.stock ?? 0),
      price: Number(v.price),
    };
    if (v._id && isValidObjectId(String(v._id))) {
      variantObj._id = v._id;
    }
    return variantObj;
  });

  return { variants: normalized };
};

const TAX_RULE_POPULATE_FIELDS = "_id name code hsnCode rate isActive effectiveFrom effectiveTo";

const validateAndResolveProductTaxRule = async (rawTaxRuleId) => {
  if (rawTaxRuleId === undefined) {
    return { provided: false };
  }
  if (rawTaxRuleId === null || rawTaxRuleId === "") {
    return { provided: true, taxRuleId: null };
  }
  const idStr = String(rawTaxRuleId).trim();
  if (!isValidObjectId(idStr)) {
    return { provided: true, status: 400, error: "Invalid taxRuleId" };
  }
  const rule = await TaxRule.findById(idStr).lean();
  if (!rule) {
    return { provided: true, status: 404, error: "Selected Tax Rule not found" };
  }
  if (rule.isActive !== true) {
    return {
      provided: true,
      status: 400,
      error: "Selected Tax Rule is inactive. Please select an active Tax Rule.",
    };
  }
  return { provided: true, taxRuleId: rule._id, rule };
};

const formatProductForResponse = (product, { includeTaxRule = false } = {}) => {
  const plain = typeof product?.toObject === "function" ? product.toObject() : { ...product };
  const formatted = {
    ...plain,
    shipping: plain.shipping || {
      weightKg: null,
      lengthCm: null,
      breadthCm: null,
      heightCm: null,
    },
    dispatch: plain.dispatch || { enabled: false },
    images: Array.isArray(plain.images)
      ? plain.images.map((img) => (typeof img === "object" ? img.url : img))
      : [],
    variants: Array.isArray(plain.variants)
      ? plain.variants.map((v) => ({
          ...v,
          colorName: v.colorName || (Array.isArray(v.color) ? v.color[0] : v.color) || "",
        }))
      : [],
  };

  if (includeTaxRule) {
    const rawRule = plain.taxRuleId;
    if (rawRule && typeof rawRule === "object" && rawRule._id) {
      formatted.taxRuleId = String(rawRule._id);
      formatted.taxRule = {
        _id: rawRule._id,
        name: rawRule.name,
        code: rawRule.code,
        hsnCode: rawRule.hsnCode || "",
        rate: Number(rawRule.rate || 0),
        isActive: Boolean(rawRule.isActive),
        effectiveFrom: rawRule.effectiveFrom || null,
        effectiveTo: rawRule.effectiveTo || null,
      };
    } else {
      formatted.taxRuleId = rawRule ? String(rawRule) : null;
      formatted.taxRule = null;
    }
  } else {
    delete formatted.taxRuleId;
    delete formatted.taxRule;
  }

  return formatted;
};

// Create Product
export const createProduct = async (req, res) => {
  try {
    let { category, name, description, status, taxRuleId } = req.body || {};
    let variants = parseVariantsInput(req.body?.variants);

    const cleanName = asNonEmptyString(name);
    if (!cleanName) {
      return res.status(400).json({ success: false, message: "Product name is required" });
    }
    if (!isValidObjectId(String(category || ""))) {
      return res.status(400).json({ success: false, message: "Valid category ID is required" });
    }

    const cat = await Category.findOne({ _id: category, isActive: { $ne: false } });
    if (!cat) return res.status(404).json({ success: false, message: "Category not found" });

    const taxRuleValidation = await validateAndResolveProductTaxRule(taxRuleId);
    if (taxRuleValidation.error) {
      return res
        .status(taxRuleValidation.status || 400)
        .json({ success: false, message: taxRuleValidation.error });
    }

    const shippingInput = parseAndValidateShippingInput(
      req.body?.shipping !== undefined
        ? req.body.shipping
        : req.body?.shippingWeightKg !== undefined || req.body?.weightKg !== undefined
          ? {
              weightKg: req.body?.shippingWeightKg ?? req.body?.weightKg,
              lengthCm: req.body?.shippingLengthCm ?? req.body?.lengthCm,
              breadthCm: req.body?.shippingBreadthCm ?? req.body?.breadthCm,
              heightCm: req.body?.shippingHeightCm ?? req.body?.heightCm,
            }
          : undefined
    );
    if (shippingInput.error) {
      return res.status(400).json({ success: false, message: shippingInput.error });
    }

    const sizeGuideInput = parseSizeGuideInput(req.body?.sizeGuide);
    if (sizeGuideInput.error) {
      return res.status(400).json({ success: false, message: sizeGuideInput.error });
    }

    const dispatchInput = parseDispatchInput(req.body?.dispatch);
    if (dispatchInput.error) {
      return res.status(400).json({ success: false, message: dispatchInput.error });
    }

    const existingProduct = await Product.findOne({ name: cleanName, isActive: { $ne: false } });
    if (existingProduct) {
      return res.status(400).json({ success: false, message: "Product name already exists" });
    }

    const variantResult = await prepareValidatedVariants(variants, { requireAtLeastOne: true });
    if (variantResult.error) {
      return res.status(400).json({ success: false, message: variantResult.error });
    }

    const files = extractUploadedFiles(req);
    const initialImages = files.map((f) => ({ url: f.path, public_id: f.filename }));

    const resolvedStatus = computeStatusFromVariants(
      variantResult.variants,
      ["Available", "Out of Stock", "Discontinued"].includes(status) ? status : "Available"
    );

    const product = await Product.create({
      category,
      taxRuleId: taxRuleValidation.provided ? taxRuleValidation.taxRuleId : null,
      ...(shippingInput.provided ? { shipping: shippingInput.shipping } : {}),
      name: cleanName,
      description,
      status: resolvedStatus,
      variants: variantResult.variants,
      images: initialImages,
      ...(sizeGuideInput.provided ? { sizeGuide: sizeGuideInput.sizeGuide } : {}),
      ...(dispatchInput.provided ? { dispatch: dispatchInput.dispatch } : {}),
      isActive: true,
    });

    await product.populate("variants.mainColorId", COLOR_POPULATE_FIELDS);
    await product.populate("taxRuleId", TAX_RULE_POPULATE_FIELDS);

    await notifyProductLifecycle({ action: "created", product });
    for (const v of product.variants || []) {
      const stockVal = Number(v.stock ?? 0);
      if (stockVal === 0) {
        await checkAndNotifyStockTransition({
          product,
          sku: v.sku,
          beforeStock: 1,
          afterStock: 0,
        });
      } else if (stockVal <= DEFAULT_LOW_STOCK_THRESHOLD) {
        await checkAndNotifyStockTransition({
          product,
          sku: v.sku,
          beforeStock: DEFAULT_LOW_STOCK_THRESHOLD + 1,
          afterStock: stockVal,
        });
      }
    }

    res.status(201).json({
      success: true,
      message: "Product created successfully",
      data: formatProductForResponse(product, { includeTaxRule: true }),
    });
  } catch (error) {
    return handleControllerError(res, error, "Create Product Error");
  }
};

// Get All Products
export const getAllProducts = async (req, res) => {
  try {
    const {
      search,
      color,
      mainColor,
      mainColorId,
      category,
      sortBy = "createdAt",
      order = "desc",
    } = req.query;
    const query = { isActive: { $ne: false } };

    const callerRole = (req.user?.role || "").toLowerCase();
    const isAdmin = callerRole === "admin" || callerRole === "super admin";
    if (!isAdmin) {
      query.status = "Available";
    }

    const andConditions = [];

    const buildMainColorMatch = (colorDoc) => {
      const exactLegacyPattern =
        colorDoc.name === "Grey" ? "^(grey|gray)$" : `^${escapeRegex(colorDoc.name)}$`;
      return {
        variants: {
          $elemMatch: {
            $or: [
              { mainColorId: colorDoc._id },
              {
                $and: [
                  { $or: [{ mainColorId: null }, { mainColorId: { $exists: false } }] },
                  { color: { $regex: exactLegacyPattern, $options: "i" } },
                ],
              },
            ],
          },
        },
      };
    };

    if (
      typeof mainColorId === "string" &&
      mainColorId.trim() &&
      mainColorId.trim().toLowerCase() !== "all"
    ) {
      const trimmedId = mainColorId.trim();
      if (!isValidObjectId(trimmedId)) {
        return res.status(400).json({ success: false, message: "Invalid mainColorId" });
      }
      const colorDoc = await Color.findOne({ _id: trimmedId, isActive: true }).lean();
      if (!colorDoc) {
        return res.json({
          success: true,
          total: 0,
          page: 1,
          limit: 100,
          pages: 1,
          pagination: { page: 1, limit: 100, total: 0, totalPages: 1 },
          data: [],
        });
      }
      andConditions.push(buildMainColorMatch(colorDoc));
    } else {
      const rawColorParam =
        typeof mainColor === "string" && mainColor.trim()
          ? mainColor.trim()
          : typeof color === "string" && color.trim()
            ? color.trim()
            : "";

      if (rawColorParam && rawColorParam.toLowerCase() !== "all") {
        const matchedColor = await Color.findOne({
          isActive: true,
          $or: [
            { slug: rawColorParam.toLowerCase() },
            { name: { $regex: `^${escapeRegex(rawColorParam)}$`, $options: "i" } },
          ],
        }).lean();

        if (matchedColor) {
          andConditions.push(buildMainColorMatch(matchedColor));
        } else {
          const colorRegex = { $regex: escapeRegex(rawColorParam), $options: "i" };
          andConditions.push({
            $or: [{ "variants.colorName": colorRegex }, { "variants.color": colorRegex }],
          });
        }
      }
    }

    if (typeof category === "string" && category.trim()) {
      const cat = await Category.findOne({
        name: { $regex: `^${escapeRegex(category.trim())}$`, $options: "i" },
        isActive: { $ne: false },
      });
      if (!cat) {
        return res.json({
          success: true,
          total: 0,
          page: 1,
          limit: 100,
          pages: 1,
          pagination: { page: 1, limit: 100, total: 0, totalPages: 1 },
          data: [],
        });
      }
      andConditions.push({ category: cat._id });
    }

    if (typeof search === "string" && search.trim()) {
      const trimmed = search.trim();
      const regex = { $regex: escapeRegex(trimmed), $options: "i" };
      const searchOr = [
        { name: regex },
        { description: regex },
        { "variants.sku": regex },
        { "variants.colorName": regex },
        { "variants.color": regex },
        { "variants.size": regex },
      ];
      if (!isNaN(Number(trimmed))) {
        searchOr.push({ "variants.price": Number(trimmed) });
      }
      andConditions.push({ $or: searchOr });
    }

    if (andConditions.length > 0) {
      query.$and = andConditions;
    }

    const allowedSortFields = ["createdAt", "name", "updatedAt"];
    const safeSortBy = allowedSortFields.includes(sortBy) ? sortBy : "createdAt";
    const sortOrder = String(order).toLowerCase() === "asc" ? 1 : -1;

    const { page, limit, skip } = parsePagination(req.query, {
      defaultLimit: 100,
      maxLimit: 500,
    });

    const [products, total] = await Promise.all([
      Product.find(query)
        .populate("category", "name sizeGuide")
        .populate("variants.mainColorId", COLOR_POPULATE_FIELDS)
        .populate("taxRuleId", TAX_RULE_POPULATE_FIELDS)
        .sort({ [safeSortBy]: sortOrder })
        .skip(skip)
        .limit(limit)
        .lean(),
      Product.countDocuments(query),
    ]);

    const formattedProducts = (products || []).map((prod) =>
      formatProductForResponse(prod, { includeTaxRule: isAdmin })
    );

    const totalPages = Math.max(1, Math.ceil(total / limit));

    res.json({
      success: true,
      total,
      page,
      limit,
      pages: totalPages,
      pagination: { page, limit, total, totalPages },
      data: formattedProducts,
    });
  } catch (error) {
    return handleControllerError(res, error, "Get All Products Error");
  }
};

// Get Product by ID
export const getProductById = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid product ID" });
    }

    const product = await Product.findOne({
      _id: req.params.id,
      isActive: { $ne: false },
    })
      .populate("category", "name sizeGuide")
      .populate("variants.mainColorId", COLOR_POPULATE_FIELDS)
      .populate("taxRuleId", TAX_RULE_POPULATE_FIELDS)
      .lean();
    if (!product) return res.status(404).json({ success: false, message: "Product not found" });

    const callerRole = (req.user?.role || "").toLowerCase();
    const isAdmin = callerRole === "admin" || callerRole === "super admin";
    // Out-of-stock items stay viewable from orders, wishlists and shared links; the page shows them as sold out
    if (!isAdmin && product.status === "Discontinued") {
      return res.status(403).json({ success: false, message: "Product is not available" });
    }

    res.json({
      success: true,
      data: formatProductForResponse(product, { includeTaxRule: isAdmin }),
    });
  } catch (error) {
    return handleControllerError(res, error, "Get Product Error");
  }
};

// Upload Product Image
export const uploadProductImage = async (req, res) => {
  try {
    const { productId } = req.body || {};
    if (!isValidObjectId(String(productId || ""))) {
      return res.status(400).json({ message: "Valid productId is required" });
    }

    const files = extractUploadedFiles(req);
    if (files.length === 0) return res.status(400).json({ message: "No file uploaded" });

    const product = await Product.findOne({ _id: productId, isActive: { $ne: false } });
    if (!product) return res.status(404).json({ message: "Product not found" });

    files.forEach((f) => {
      product.images.push({ url: f.path, public_id: f.filename });
    });
    await product.save();

    res.json({ success: true, message: "Image uploaded successfully", data: product });
  } catch (error) {
    return handleControllerError(res, error, "Upload Product Image Error");
  }
};

// Delete Product Image
export const deleteProductImage = async (req, res) => {
  try {
    const { productId, public_id } = req.body || {};
    if (!isValidObjectId(String(productId || "")) || !asNonEmptyString(public_id)) {
      return res.status(400).json({ message: "Valid productId & public_id required" });
    }

    const product = await Product.findOne({ _id: productId, isActive: { $ne: false } });
    if (!product) return res.status(404).json({ message: "Product not found" });

    await deleteFromBunny(public_id);
    product.images = product.images.filter((img) => img.public_id !== public_id);
    await product.save();

    res.json({ success: true, message: "Image deleted", images: product.images });
  } catch (error) {
    return handleControllerError(res, error, "Delete Product Image Error");
  }
};

// Update Product
export const updateProduct = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: "Invalid product ID" });
    }

    const { category, name, description, status, removeImages, taxRuleId } = req.body || {};
    const variants = parseVariantsInput(req.body?.variants);

    const product = await Product.findOne({ _id: req.params.id, isActive: { $ne: false } });
    if (!product) return res.status(404).json({ message: "Product not found" });

    if (taxRuleId !== undefined) {
      const taxRuleValidation = await validateAndResolveProductTaxRule(taxRuleId);
      if (taxRuleValidation.error) {
        return res
          .status(taxRuleValidation.status || 400)
          .json({ success: false, message: taxRuleValidation.error });
      }
      product.taxRuleId = taxRuleValidation.taxRuleId;
    }

    const shippingUpdateInput = parseAndValidateShippingInput(
      req.body?.shipping !== undefined
        ? req.body.shipping
        : req.body?.shippingWeightKg !== undefined || req.body?.weightKg !== undefined
          ? {
              weightKg: req.body?.shippingWeightKg ?? req.body?.weightKg,
              lengthCm: req.body?.shippingLengthCm ?? req.body?.lengthCm,
              breadthCm: req.body?.shippingBreadthCm ?? req.body?.breadthCm,
              heightCm: req.body?.shippingHeightCm ?? req.body?.heightCm,
            }
          : undefined
    );
    if (shippingUpdateInput.error) {
      return res.status(400).json({ success: false, message: shippingUpdateInput.error });
    }
    if (shippingUpdateInput.provided) {
      product.shipping = shippingUpdateInput.shipping;
    }

    const sizeGuideInput = parseSizeGuideInput(req.body?.sizeGuide);
    if (sizeGuideInput.error) {
      return res.status(400).json({ success: false, message: sizeGuideInput.error });
    }
    if (sizeGuideInput.provided) product.sizeGuide = sizeGuideInput.sizeGuide;

    const dispatchInput = parseDispatchInput(req.body?.dispatch);
    if (dispatchInput.error) {
      return res.status(400).json({ success: false, message: dispatchInput.error });
    }
    if (dispatchInput.provided) product.dispatch = dispatchInput.dispatch;

    if (category) {
      if (!isValidObjectId(String(category))) {
        return res.status(400).json({ message: "Invalid category ID" });
      }
      const cat = await Category.findOne({ _id: category, isActive: { $ne: false } });
      if (!cat) return res.status(404).json({ message: "Category not found" });
      product.category = category;
    }

    const cleanName = asNonEmptyString(name);
    if (cleanName) {
      const existingProduct = await Product.findOne({
        name: cleanName,
        _id: { $ne: req.params.id },
        isActive: { $ne: false },
      });
      if (existingProduct) return res.status(400).json({ message: "Product name exists" });
      product.name = cleanName;
    }

    if (description !== undefined) product.description = description;
    if (status && ["Available", "Out of Stock", "Discontinued"].includes(status)) {
      product.status = status;
    }

    const previousVariantStockById = new Map(
      (product.variants || []).map((v) => [String(v._id), Number(v.stock ?? 0)])
    );
    const previousVariantStockBySku = new Map(
      (product.variants || []).map((v) => [String(v.sku || "").toUpperCase(), Number(v.stock ?? 0)])
    );

    if (req.body?.variants !== undefined) {
      const variantResult = await prepareValidatedVariants(variants, {
        excludeProductId: req.params.id,
        requireAtLeastOne: true,
      });
      if (variantResult.error) {
        return res.status(400).json({ success: false, message: variantResult.error });
      }
      // The form was filled with the stock at that time. If it says which number that was, apply only the
      // admin's change, so items sold while the form was open are not put back.
      product.variants = variantResult.variants.map((next, i) => {
        const shownStock = Number(variants[i]?.originalStock);
        const current = next._id ? product.variants.id(next._id) : null;
        if (!current || variants[i]?.originalStock === undefined || !Number.isInteger(shownStock)) {
          return next;
        }
        return { ...next, stock: Math.max(0, current.stock + (next.stock - shownStock)) };
      });
      product.status = computeStatusFromVariants(product.variants, product.status);
    }

    if (Array.isArray(removeImages) && removeImages.length > 0) {
      for (const id of removeImages) {
        await deleteFromBunny(id);
        product.images = product.images.filter((img) => img.public_id !== id);
      }
    }

    const newFiles = extractUploadedFiles(req);
    newFiles.forEach((f) => {
      product.images.push({ url: f.path, public_id: f.filename });
    });

    await product.save();
    await product.populate("variants.mainColorId", COLOR_POPULATE_FIELDS);
    await product.populate("taxRuleId", TAX_RULE_POPULATE_FIELDS);

    await notifyProductLifecycle({ action: "updated", product });
    if (req.body?.variants !== undefined) {
      for (const v of product.variants || []) {
        const before =
          previousVariantStockById.get(String(v._id)) ??
          previousVariantStockBySku.get(String(v.sku || "").toUpperCase());
        if (before !== undefined) {
          await checkAndNotifyStockTransition({
            product,
            sku: v.sku,
            beforeStock: before,
            afterStock: Number(v.stock ?? 0),
          });
        }
      }
    }

    res.json({
      success: true,
      message: "Product updated successfully",
      data: formatProductForResponse(product, { includeTaxRule: true }),
    });
  } catch (error) {
    return handleControllerError(res, error, "Update Product Error");
  }
};

// Soft Delete Product (preserves historical OrderItem/Review references)
export const deleteProduct = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: "Invalid product ID" });
    }

    const product = await Product.findOneAndUpdate(
      { _id: req.params.id, isActive: { $ne: false } },
      {
        isActive: false,
        status: "Discontinued",
        deletedAt: new Date(),
        deletedBy: req.user?.id || null,
      },
      { new: true }
    );
    if (!product) return res.status(404).json({ message: "Product not found" });

    res.json({ success: true, message: "Product deleted", data: product });
  } catch (error) {
    return handleControllerError(res, error, "Delete Product Error");
  }
};

// Atomic Stock Decrease
export const decreaseStock = async (req, res) => {
  try {
    const { productId, variantSku, quantity, reason } = req.body || {};
    if (!isValidObjectId(String(productId || "")) || !asNonEmptyString(variantSku)) {
      return res.status(400).json({ message: "Valid productId and variantSku are required" });
    }
    const qty = Number(quantity);
    if (!Number.isInteger(qty) || qty <= 0) {
      return res.status(400).json({ message: "Quantity must be a positive integer" });
    }

    const sku = variantSku.trim().toUpperCase();
    const updated = await Product.findOneAndUpdate(
      {
        _id: productId,
        isActive: { $ne: false },
        variants: { $elemMatch: { sku, stock: { $gte: qty } } },
      },
      { $inc: { "variants.$.stock": -qty } },
      { new: true }
    );

    if (!updated) {
      const exists = await Product.findOne({ _id: productId, isActive: { $ne: false } });
      if (!exists) return res.status(404).json({ message: "Product not found" });
      const variant = exists.variants.find((v) => v.sku === sku);
      if (!variant) return res.status(404).json({ message: "Variant not found" });
      return res.status(400).json({ message: `Only ${variant.stock} items left` });
    }

    const variant = updated.variants.find((v) => v.sku === sku);
    const afterStock = Number(variant?.stock ?? 0);

    await recordInventoryTransaction({
      productId: updated._id,
      variantId: variant?._id || null,
      sku,
      type: "MANUAL_ADJUSTMENT",
      quantity: -qty,
      beforeStock: afterStock + qty,
      afterStock,
      reason: asNonEmptyString(reason) || "Admin manual stock decrease",
      createdBy: req.user?.id || null,
    });

    if (updated.status !== "Discontinued") {
      const totalStock = updated.variants.reduce((sum, v) => sum + (v.stock || 0), 0);
      const nextStatus = totalStock === 0 ? "Out of Stock" : "Available";
      if (updated.status !== nextStatus) {
        updated.status = nextStatus;
        await updated.save();
      }
    }

    await checkAndNotifyStockTransition({
      product: updated,
      sku,
      beforeStock: afterStock + qty,
      afterStock,
    });

    res.json({ success: true, message: `Stock decreased by ${qty}`, data: updated });
  } catch (error) {
    return handleControllerError(res, error, "Decrease Stock Error");
  }
};

// Atomic Stock Increase
export const increaseStock = async (req, res) => {
  try {
    const { productId, variantSku, quantity, reason } = req.body || {};
    if (!isValidObjectId(String(productId || "")) || !asNonEmptyString(variantSku)) {
      return res.status(400).json({ message: "Valid productId and variantSku are required" });
    }
    const qty = Number(quantity);
    if (!Number.isInteger(qty) || qty <= 0) {
      return res.status(400).json({ message: "Quantity must be a positive integer" });
    }

    const sku = variantSku.trim().toUpperCase();
    const updated = await Product.findOneAndUpdate(
      { _id: productId, isActive: { $ne: false }, "variants.sku": sku },
      { $inc: { "variants.$.stock": qty } },
      { new: true }
    );

    if (!updated) {
      const exists = await Product.findOne({ _id: productId, isActive: { $ne: false } });
      if (!exists) return res.status(404).json({ message: "Product not found" });
      return res.status(404).json({ message: "Variant not found" });
    }

    const variant = updated.variants.find((v) => v.sku === sku);
    const afterStock = Number(variant?.stock ?? 0);

    await recordInventoryTransaction({
      productId: updated._id,
      variantId: variant?._id || null,
      sku,
      type: "MANUAL_ADJUSTMENT",
      quantity: qty,
      beforeStock: Math.max(0, afterStock - qty),
      afterStock,
      reason: asNonEmptyString(reason) || "Admin manual stock increase",
      createdBy: req.user?.id || null,
    });

    if (updated.status !== "Discontinued") {
      const totalStock = updated.variants.reduce((sum, v) => sum + (v.stock || 0), 0);
      const nextStatus = totalStock === 0 ? "Out of Stock" : "Available";
      if (updated.status !== nextStatus) {
        updated.status = nextStatus;
        await updated.save();
      }
    }

    res.json({ success: true, message: `Stock increased by ${qty}`, data: updated });
  } catch (error) {
    return handleControllerError(res, error, "Increase Stock Error");
  }
};
