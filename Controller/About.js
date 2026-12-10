import AboutCard from "../Models/AboutCard.js";
import Product from "../Models/Product.js";
import { deleteFromBunny, extractBunnyStoragePath } from "../Utils/bunny.js";
import {
  asNonEmptyString,
  asOptionalString,
  escapeRegex,
  extractUploadedFiles,
  handleControllerError,
  isValidObjectId,
} from "../Utils/validation.js";

const MAX_DISPLAY_ORDER = 100000;
const MAX_FEATURE_TAGS = 12;
const MAX_FEATURE_TAG_LEN = 60;

const cleanupUploadedFiles = async (files = []) => {
  if (!Array.isArray(files) || files.length === 0) return;
  await Promise.allSettled(
    files.map((file) => {
      const target = file?.filename || file?.public_id || file?.path;
      return target ? deleteFromBunny(target) : Promise.resolve(false);
    })
  );
};

const parseStatus = (raw) => {
  if (raw === undefined || raw === null || raw === "") {
    return { provided: false, value: null, error: null };
  }
  const normalized = String(raw).trim().toLowerCase();
  if (normalized === "active" || normalized === "true") {
    return { provided: true, value: "Active", error: null };
  }
  if (normalized === "inactive" || normalized === "false") {
    return { provided: true, value: "Inactive", error: null };
  }
  return {
    provided: true,
    value: null,
    error: "Status must be either Active or Inactive",
  };
};

const parseDisplayOrder = (raw) => {
  if (raw === undefined || raw === null || raw === "") {
    return { provided: false, value: null, error: null };
  }
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 1 || num > MAX_DISPLAY_ORDER) {
    return {
      provided: true,
      value: null,
      error: `Display order must be a whole number between 1 and ${MAX_DISPLAY_ORDER}`,
    };
  }
  return { provided: true, value: num, error: null };
};

const parseOptionalPrice = (raw) => {
  if (raw === undefined) {
    return { provided: false, value: null, error: null };
  }
  if (raw === null || String(raw).trim() === "") {
    return { provided: true, value: null, error: null };
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0 || num > 10000000) {
    return {
      provided: true,
      value: null,
      error: "Price must be a valid non-negative number",
    };
  }
  return { provided: true, value: Number(num.toFixed(2)), error: null };
};

const validateOptionalHttpUrl = (raw, label) => {
  if (raw === undefined) return { provided: false, value: "", error: null };
  if (raw === null) return { provided: true, value: "", error: null };
  const clean = String(raw).trim();
  if (!clean) return { provided: true, value: "", error: null };
  if (clean.length > 500) {
    return { provided: true, value: "", error: `${label} cannot exceed 500 characters` };
  }
  if (/^(javascript|data|vbscript):/i.test(clean)) {
    return { provided: true, value: "", error: `${label} uses an unsupported protocol` };
  }
  let parsed;
  try {
    parsed = new URL(clean);
  } catch {
    return { provided: true, value: "", error: `${label} must be a valid http(s) URL` };
  }
  if (!["http:", "https:"].includes(parsed.protocol)) {
    return { provided: true, value: "", error: `${label} must start with http:// or https://` };
  }
  return { provided: true, value: clean, error: null };
};

const validateImageStringUrl = (raw) => {
  const clean = asNonEmptyString(raw);
  if (!clean) return { value: "", error: "Main image is required" };
  if (/^data:/i.test(clean)) {
    return { value: "", error: "Base64 images are not allowed. Upload an image file instead." };
  }
  if (/^(javascript|vbscript):/i.test(clean)) {
    return { value: "", error: "Invalid image URL" };
  }
  if (clean.startsWith("http://") || clean.startsWith("https://")) {
    try {
      new URL(clean);
      return { value: clean, error: null };
    } catch {
      return { value: "", error: "Invalid image URL" };
    }
  }
  // Allow clean relative Bunny storage paths (e.g. "about/123.webp") without traversal
  if (!clean.includes("..") && /^[a-z0-9/_.-]+$/i.test(clean)) {
    return { value: clean, error: null };
  }
  return { value: "", error: "Image must be a valid uploaded file or http(s) URL" };
};

const parseFeatureTags = (raw) => {
  if (raw === undefined) return { provided: false, value: [], error: null };

  let arr = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) {
      return { provided: true, value: [], error: null };
    }
    if (trimmed.startsWith("[")) {
      try {
        arr = JSON.parse(trimmed);
      } catch {
        return { provided: true, value: [], error: "Feature tags must be a valid array" };
      }
    } else {
      return { provided: true, value: [], error: "Feature tags must be an array" };
    }
  }

  if (!Array.isArray(arr)) {
    return { provided: true, value: [], error: "Feature tags must be an array" };
  }

  const cleaned = [];
  const seen = new Set();
  for (const tag of arr) {
    if (typeof tag !== "string" && typeof tag !== "number") {
      return { provided: true, value: [], error: "Feature tags must contain text items only" };
    }
    const text = String(tag).trim();
    if (!text) continue;
    if (text.length > MAX_FEATURE_TAG_LEN) {
      return {
        provided: true,
        value: [],
        error: `Each feature tag cannot exceed ${MAX_FEATURE_TAG_LEN} characters`,
      };
    }
    const key = text.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      cleaned.push(text);
    }
  }

  if (cleaned.length > MAX_FEATURE_TAGS) {
    return {
      provided: true,
      value: [],
      error: `Maximum ${MAX_FEATURE_TAGS} feature tags allowed`,
    };
  }

  return { provided: true, value: cleaned, error: null };
};

const deriveProductPrice = (prod) => {
  if (!prod || typeof prod !== "object") return null;
  if (Array.isArray(prod.variants) && prod.variants.length > 0) {
    const priced = prod.variants.find((v) => Number.isFinite(Number(v?.price)));
    if (priced) return Number(Number(priced.price).toFixed(2));
  }
  if (Number.isFinite(Number(prod.price))) {
    return Number(Number(prod.price).toFixed(2));
  }
  return null;
};

const formatAboutCard = (doc, { includeAdminFields = false } = {}) => {
  const plain = typeof doc?.toObject === "function" ? doc.toObject() : { ...doc };
  const linkedProduct =
    plain.productId && typeof plain.productId === "object" && plain.productId._id
      ? plain.productId
      : null;

  const derivedPrice = linkedProduct ? deriveProductPrice(linkedProduct) : null;
  const effectivePrice =
    plain.price !== undefined && plain.price !== null
      ? Number(plain.price)
      : derivedPrice;

  const payload = {
    _id: plain._id,
    productId: linkedProduct ? linkedProduct._id : plain.productId || null,
    productCode: plain.productCode || "",
    categoryLabel: plain.categoryLabel || "",
    title: plain.title,
    description: plain.description || "",
    price: effectivePrice,
    badge: plain.badge || "",
    instagramHandle: plain.instagramHandle || "@label_aadvi",
    instagramUrl: plain.instagramUrl || "",
    image: plain.image,
    reelUrl: plain.reelUrl || "",
    featureTags: Array.isArray(plain.featureTags) ? plain.featureTags : [],
    atelierNotes: plain.atelierNotes || "",
    inquireUrl: plain.inquireUrl || "",
    status: plain.status || "Active",
    displayOrder: Number(plain.displayOrder || 1),
  };

  if (includeAdminFields) {
    payload.imagePublicId = plain.imagePublicId || "";
    payload.product = linkedProduct
      ? {
          _id: linkedProduct._id,
          name: linkedProduct.name,
          price: derivedPrice,
        }
      : null;
    payload.createdAt = plain.createdAt;
    payload.updatedAt = plain.updatedAt;
  }

  return payload;
};

/**
 * Public: Get active About cards sorted by displayOrder ascending
 * GET /api/about
 */
export const getPublicAboutCards = async (_req, res) => {
  try {
    const cards = await AboutCard.find({ status: "Active" })
      .populate("productId", "name price variants")
      .sort({ displayOrder: 1, createdAt: 1, _id: 1 })
      .lean();

    return res.status(200).json({
      success: true,
      count: cards.length,
      data: cards.map((card) => formatAboutCard(card, { includeAdminFields: false })),
    });
  } catch (error) {
    return handleControllerError(res, error, "Get Public About Cards Error");
  }
};

/**
 * Admin: List all About cards (supports search & status filter)
 * GET /api/about/admin
 */
export const getAdminAboutCards = async (req, res) => {
  try {
    const filter = {};
    const statusParam = parseStatus(req.query?.status);
    if (statusParam.provided && !statusParam.error) {
      filter.status = statusParam.value;
    }

    const search = asOptionalString(req.query?.search);
    if (search) {
      const regex = { $regex: escapeRegex(search), $options: "i" };
      filter.$or = [
        { title: regex },
        { productCode: regex },
        { categoryLabel: regex },
        { description: regex },
        { badge: regex },
      ];
    }

    const [cards, totalCount, activeCount] = await Promise.all([
      AboutCard.find(filter)
        .populate("productId", "name price variants")
        .sort({ displayOrder: 1, createdAt: 1, _id: 1 })
        .lean(),
      AboutCard.countDocuments({}),
      AboutCard.countDocuments({ status: "Active" }),
    ]);

    return res.status(200).json({
      success: true,
      total: cards.length,
      stats: {
        total: totalCount,
        active: activeCount,
        inactive: Math.max(0, totalCount - activeCount),
      },
      data: cards.map((card) => formatAboutCard(card, { includeAdminFields: true })),
    });
  } catch (error) {
    return handleControllerError(res, error, "Get Admin About Cards Error");
  }
};

/**
 * Admin: Get single About card by ID
 * GET /api/about/admin/:id
 */
export const getAdminAboutCardById = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid About card ID" });
    }

    const card = await AboutCard.findById(req.params.id)
      .populate("productId", "name price variants")
      .lean();
    if (!card) {
      return res.status(404).json({ success: false, message: "About card not found" });
    }

    return res.status(200).json({
      success: true,
      data: formatAboutCard(card, { includeAdminFields: true }),
    });
  } catch (error) {
    return handleControllerError(res, error, "Get Admin About Card Error");
  }
};

/**
 * Admin: Create an About card (supports multipart image upload to Bunny Storage)
 * POST /api/about
 */
export const createAboutCard = async (req, res) => {
  const files = extractUploadedFiles(req);
  const uploadedFile = files[0] || null;

  try {
    const body = req.body || {};
    const title = asNonEmptyString(body.title);
    if (!title) {
      await cleanupUploadedFiles(files);
      return res.status(400).json({ success: false, message: "Product title is required" });
    }
    if (title.length > 160) {
      await cleanupUploadedFiles(files);
      return res.status(400).json({ success: false, message: "Title cannot exceed 160 characters" });
    }

    const productCode = asOptionalString(body.productCode) || "";
    if (productCode.length > 40) {
      await cleanupUploadedFiles(files);
      return res
        .status(400)
        .json({ success: false, message: "Product code cannot exceed 40 characters" });
    }

    const categoryLabel = asOptionalString(body.categoryLabel) || "";
    if (categoryLabel.length > 80) {
      await cleanupUploadedFiles(files);
      return res
        .status(400)
        .json({ success: false, message: "Category label cannot exceed 80 characters" });
    }

    const description = asOptionalString(body.description) || "";
    if (description.length > 500) {
      await cleanupUploadedFiles(files);
      return res
        .status(400)
        .json({ success: false, message: "Description cannot exceed 500 characters" });
    }

    const badge = asOptionalString(body.badge) || "";
    if (badge.length > 60) {
      await cleanupUploadedFiles(files);
      return res.status(400).json({ success: false, message: "Badge cannot exceed 60 characters" });
    }

    const instagramHandle = asOptionalString(body.instagramHandle) || "@label_aadvi";
    if (instagramHandle.length > 80) {
      await cleanupUploadedFiles(files);
      return res
        .status(400)
        .json({ success: false, message: "Instagram handle cannot exceed 80 characters" });
    }

    const atelierNotes =
      body.atelierNotes !== undefined && body.atelierNotes !== null
        ? String(body.atelierNotes).trim()
        : "";
    if (atelierNotes.length > 3000) {
      await cleanupUploadedFiles(files);
      return res
        .status(400)
        .json({ success: false, message: "Atelier notes cannot exceed 3000 characters" });
    }

    const parsedPrice = parseOptionalPrice(body.price);
    if (parsedPrice.error) {
      await cleanupUploadedFiles(files);
      return res.status(400).json({ success: false, message: parsedPrice.error });
    }

    const parsedReelUrl = validateOptionalHttpUrl(body.reelUrl, "Reel URL");
    if (parsedReelUrl.error) {
      await cleanupUploadedFiles(files);
      return res.status(400).json({ success: false, message: parsedReelUrl.error });
    }

    const parsedInquireUrl = validateOptionalHttpUrl(body.inquireUrl, "Inquire URL");
    if (parsedInquireUrl.error) {
      await cleanupUploadedFiles(files);
      return res.status(400).json({ success: false, message: parsedInquireUrl.error });
    }

    const parsedInstagramUrl = validateOptionalHttpUrl(body.instagramUrl, "Instagram URL");
    if (parsedInstagramUrl.error) {
      await cleanupUploadedFiles(files);
      return res.status(400).json({ success: false, message: parsedInstagramUrl.error });
    }

    const parsedTags = parseFeatureTags(body.featureTags);
    if (parsedTags.error) {
      await cleanupUploadedFiles(files);
      return res.status(400).json({ success: false, message: parsedTags.error });
    }

    const parsedStatus = parseStatus(body.status);
    if (parsedStatus.error) {
      await cleanupUploadedFiles(files);
      return res.status(400).json({ success: false, message: parsedStatus.error });
    }

    const parsedOrder = parseDisplayOrder(body.displayOrder);
    if (parsedOrder.error) {
      await cleanupUploadedFiles(files);
      return res.status(400).json({ success: false, message: parsedOrder.error });
    }

    let resolvedProductId = null;
    if (body.productId !== undefined && body.productId !== null && String(body.productId).trim() !== "") {
      if (!isValidObjectId(String(body.productId))) {
        await cleanupUploadedFiles(files);
        return res.status(400).json({ success: false, message: "Invalid productId" });
      }
      const existingProduct = await Product.exists({ _id: body.productId });
      if (!existingProduct) {
        await cleanupUploadedFiles(files);
        return res.status(404).json({ success: false, message: "Referenced product not found" });
      }
      resolvedProductId = body.productId;
    }

    let imageUrl = "";
    let imagePublicId = "";
    if (uploadedFile) {
      imageUrl = uploadedFile.path || uploadedFile.url || "";
      imagePublicId =
        uploadedFile.filename ||
        uploadedFile.public_id ||
        extractBunnyStoragePath(imageUrl);
    } else {
      const urlCheck = validateImageStringUrl(body.image);
      if (urlCheck.error) {
        await cleanupUploadedFiles(files);
        return res.status(400).json({ success: false, message: urlCheck.error });
      }
      imageUrl = urlCheck.value;
      imagePublicId = extractBunnyStoragePath(imageUrl);
    }

    let finalOrder = parsedOrder.value;
    if (!parsedOrder.provided) {
      const lastCard = await AboutCard.findOne({}).sort({ displayOrder: -1 }).select("displayOrder").lean();
      finalOrder = Math.min(MAX_DISPLAY_ORDER, Number(lastCard?.displayOrder || 0) + 1);
    }

    const created = await AboutCard.create({
      productId: resolvedProductId,
      productCode,
      categoryLabel,
      title,
      description,
      price: parsedPrice.value,
      badge,
      instagramHandle,
      instagramUrl: parsedInstagramUrl.value,
      image: imageUrl,
      imagePublicId,
      reelUrl: parsedReelUrl.value,
      featureTags: parsedTags.value,
      atelierNotes,
      inquireUrl: parsedInquireUrl.value,
      status: parsedStatus.provided ? parsedStatus.value : "Active",
      displayOrder: finalOrder,
      createdBy: req.user?.id || null,
      updatedBy: req.user?.id || null,
    });

    await created.populate("productId", "name price variants");

    return res.status(201).json({
      success: true,
      message: "About card created successfully",
      data: formatAboutCard(created, { includeAdminFields: true }),
    });
  } catch (error) {
    await cleanupUploadedFiles(files);
    return handleControllerError(res, error, "Create About Card Error");
  }
};

/**
 * Admin: Update About card (supports optional image replacement and Bunny cleanup)
 * PUT /api/about/:id  and  PATCH /api/about/:id
 */
export const updateAboutCard = async (req, res) => {
  const files = extractUploadedFiles(req);
  const uploadedFile = files[0] || null;

  try {
    if (!isValidObjectId(req.params.id)) {
      await cleanupUploadedFiles(files);
      return res.status(400).json({ success: false, message: "Invalid About card ID" });
    }

    const card = await AboutCard.findById(req.params.id);
    if (!card) {
      await cleanupUploadedFiles(files);
      return res.status(404).json({ success: false, message: "About card not found" });
    }

    const body = req.body || {};

    if (body.title !== undefined) {
      const cleanTitle = asNonEmptyString(body.title);
      if (!cleanTitle) {
        await cleanupUploadedFiles(files);
        return res.status(400).json({ success: false, message: "Product title is required" });
      }
      if (cleanTitle.length > 160) {
        await cleanupUploadedFiles(files);
        return res
          .status(400)
          .json({ success: false, message: "Title cannot exceed 160 characters" });
      }
      card.title = cleanTitle;
    }

    if (body.productCode !== undefined) {
      const code = body.productCode === null ? "" : String(body.productCode).trim();
      if (code.length > 40) {
        await cleanupUploadedFiles(files);
        return res
          .status(400)
          .json({ success: false, message: "Product code cannot exceed 40 characters" });
      }
      card.productCode = code;
    }

    if (body.categoryLabel !== undefined) {
      const cat = body.categoryLabel === null ? "" : String(body.categoryLabel).trim();
      if (cat.length > 80) {
        await cleanupUploadedFiles(files);
        return res
          .status(400)
          .json({ success: false, message: "Category label cannot exceed 80 characters" });
      }
      card.categoryLabel = cat;
    }

    if (body.description !== undefined) {
      const desc = body.description === null ? "" : String(body.description).trim();
      if (desc.length > 500) {
        await cleanupUploadedFiles(files);
        return res
          .status(400)
          .json({ success: false, message: "Description cannot exceed 500 characters" });
      }
      card.description = desc;
    }

    if (body.badge !== undefined) {
      const badge = body.badge === null ? "" : String(body.badge).trim();
      if (badge.length > 60) {
        await cleanupUploadedFiles(files);
        return res.status(400).json({ success: false, message: "Badge cannot exceed 60 characters" });
      }
      card.badge = badge;
    }

    if (body.instagramHandle !== undefined) {
      const handle = body.instagramHandle === null ? "" : String(body.instagramHandle).trim();
      if (handle.length > 80) {
        await cleanupUploadedFiles(files);
        return res
          .status(400)
          .json({ success: false, message: "Instagram handle cannot exceed 80 characters" });
      }
      card.instagramHandle = handle || "@label_aadvi";
    }

    if (body.atelierNotes !== undefined) {
      const notes = body.atelierNotes === null ? "" : String(body.atelierNotes).trim();
      if (notes.length > 3000) {
        await cleanupUploadedFiles(files);
        return res
          .status(400)
          .json({ success: false, message: "Atelier notes cannot exceed 3000 characters" });
      }
      card.atelierNotes = notes;
    }

    if (body.price !== undefined) {
      const parsedPrice = parseOptionalPrice(body.price);
      if (parsedPrice.error) {
        await cleanupUploadedFiles(files);
        return res.status(400).json({ success: false, message: parsedPrice.error });
      }
      card.price = parsedPrice.value;
    }

    if (body.reelUrl !== undefined) {
      const parsedReel = validateOptionalHttpUrl(body.reelUrl, "Reel URL");
      if (parsedReel.error) {
        await cleanupUploadedFiles(files);
        return res.status(400).json({ success: false, message: parsedReel.error });
      }
      card.reelUrl = parsedReel.value;
    }

    if (body.inquireUrl !== undefined) {
      const parsedInquire = validateOptionalHttpUrl(body.inquireUrl, "Inquire URL");
      if (parsedInquire.error) {
        await cleanupUploadedFiles(files);
        return res.status(400).json({ success: false, message: parsedInquire.error });
      }
      card.inquireUrl = parsedInquire.value;
    }

    if (body.instagramUrl !== undefined) {
      const parsedIg = validateOptionalHttpUrl(body.instagramUrl, "Instagram URL");
      if (parsedIg.error) {
        await cleanupUploadedFiles(files);
        return res.status(400).json({ success: false, message: parsedIg.error });
      }
      card.instagramUrl = parsedIg.value;
    }

    if (body.featureTags !== undefined) {
      const parsedTags = parseFeatureTags(body.featureTags);
      if (parsedTags.error) {
        await cleanupUploadedFiles(files);
        return res.status(400).json({ success: false, message: parsedTags.error });
      }
      card.featureTags = parsedTags.value;
    }

    if (body.status !== undefined) {
      const parsedStatus = parseStatus(body.status);
      if (parsedStatus.error) {
        await cleanupUploadedFiles(files);
        return res.status(400).json({ success: false, message: parsedStatus.error });
      }
      if (parsedStatus.provided) card.status = parsedStatus.value;
    }

    if (body.displayOrder !== undefined) {
      const parsedOrder = parseDisplayOrder(body.displayOrder);
      if (parsedOrder.error) {
        await cleanupUploadedFiles(files);
        return res.status(400).json({ success: false, message: parsedOrder.error });
      }
      if (parsedOrder.provided) card.displayOrder = parsedOrder.value;
    }

    if (body.productId !== undefined) {
      if (body.productId === null || String(body.productId).trim() === "") {
        card.productId = null;
      } else {
        if (!isValidObjectId(String(body.productId))) {
          await cleanupUploadedFiles(files);
          return res.status(400).json({ success: false, message: "Invalid productId" });
        }
        const exists = await Product.exists({ _id: body.productId });
        if (!exists) {
          await cleanupUploadedFiles(files);
          return res.status(404).json({ success: false, message: "Referenced product not found" });
        }
        card.productId = body.productId;
      }
    }

    const oldPublicId = card.imagePublicId || extractBunnyStoragePath(card.image);
    let replacedImage = false;
    if (uploadedFile) {
      card.image = uploadedFile.path || uploadedFile.url || "";
      card.imagePublicId =
        uploadedFile.filename ||
        uploadedFile.public_id ||
        extractBunnyStoragePath(card.image);
      replacedImage = Boolean(oldPublicId && oldPublicId !== card.imagePublicId);
    } else if (body.image !== undefined && body.image !== card.image) {
      const urlCheck = validateImageStringUrl(body.image);
      if (urlCheck.error) {
        await cleanupUploadedFiles(files);
        return res.status(400).json({ success: false, message: urlCheck.error });
      }
      card.image = urlCheck.value;
      card.imagePublicId = extractBunnyStoragePath(urlCheck.value);
      replacedImage = Boolean(oldPublicId && oldPublicId !== card.imagePublicId);
    }

    card.updatedBy = req.user?.id || null;
    await card.save();
    await card.populate("productId", "name price variants");

    if (replacedImage && oldPublicId) {
      await deleteFromBunny(oldPublicId).catch(() => false);
    }

    return res.status(200).json({
      success: true,
      message: "About card updated successfully",
      data: formatAboutCard(card, { includeAdminFields: true }),
    });
  } catch (error) {
    await cleanupUploadedFiles(files);
    return handleControllerError(res, error, "Update About Card Error");
  }
};

/**
 * Admin: Toggle or explicitly set Active / Inactive status
 * PATCH /api/about/:id/status
 */
export const toggleAboutCardStatus = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid About card ID" });
    }

    const card = await AboutCard.findById(req.params.id);
    if (!card) {
      return res.status(404).json({ success: false, message: "About card not found" });
    }

    const parsed = parseStatus(req.body?.status ?? req.body?.isActive);
    if (parsed.error) {
      return res.status(400).json({ success: false, message: parsed.error });
    }

    card.status = parsed.provided
      ? parsed.value
      : card.status === "Active"
        ? "Inactive"
        : "Active";
    card.updatedBy = req.user?.id || null;

    await card.save();
    await card.populate("productId", "name price variants");

    return res.status(200).json({
      success: true,
      message: `About card marked ${card.status}`,
      data: formatAboutCard(card, { includeAdminFields: true }),
    });
  } catch (error) {
    return handleControllerError(res, error, "Toggle About Card Status Error");
  }
};

/**
 * Admin: Batch update displayOrder for About cards
 * PATCH /api/about/reorder
 */
export const reorderAboutCards = async (req, res) => {
  try {
    const items = req.body?.items;
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, message: "items array is required" });
    }

    const normalized = [];
    for (const entry of items) {
      if (!entry?._id || !isValidObjectId(String(entry._id))) {
        return res.status(400).json({ success: false, message: "Each reorder item requires valid _id" });
      }
      const parsedOrder = parseDisplayOrder(entry.displayOrder);
      if (!parsedOrder.provided || parsedOrder.error) {
        return res.status(400).json({
          success: false,
          message: parsedOrder.error || "Each reorder item requires a valid displayOrder",
        });
      }
      normalized.push({ _id: String(entry._id), displayOrder: parsedOrder.value });
    }

    await Promise.all(
      normalized.map(({ _id, displayOrder }) =>
        AboutCard.findByIdAndUpdate(_id, {
          $set: { displayOrder, updatedBy: req.user?.id || null },
        })
      )
    );

    const updated = await AboutCard.find({})
      .populate("productId", "name price variants")
      .sort({ displayOrder: 1, createdAt: 1, _id: 1 })
      .lean();

    return res.status(200).json({
      success: true,
      message: "About cards reordered successfully",
      data: updated.map((card) => formatAboutCard(card, { includeAdminFields: true })),
    });
  } catch (error) {
    return handleControllerError(res, error, "Reorder About Cards Error");
  }
};

/**
 * Admin: Delete About card (editorial content standard: remove record & Bunny asset)
 * DELETE /api/about/:id
 */
export const deleteAboutCard = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid About card ID" });
    }

    const card = await AboutCard.findByIdAndDelete(req.params.id);
    if (!card) {
      return res.status(404).json({ success: false, message: "About card not found" });
    }

    const storageKey = card.imagePublicId || extractBunnyStoragePath(card.image);
    if (storageKey) {
      await deleteFromBunny(storageKey).catch(() => false);
    }

    return res.status(200).json({
      success: true,
      message: "About card deleted successfully",
    });
  } catch (error) {
    return handleControllerError(res, error, "Delete About Card Error");
  }
};
