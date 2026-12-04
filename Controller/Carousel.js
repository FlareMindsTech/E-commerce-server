import mongoose from "mongoose";
import Carousel from "../Models/Carousel.js";
import Category from "../Models/Category.js";
import { deleteFromBunny, extractBunnyStoragePath } from "../Utils/bunny.js";
import {
  ensureMigratedCarousels,
  ensureUniqueSortOrderPerCategory,
} from "../Utils/migrateCarousel.js";
import {
  isValidObjectId,
  asNonEmptyString,
  asOptionalString,
  escapeRegex,
  extractUploadedFiles,
  handleControllerError,
} from "../Utils/validation.js";

const MAX_CAROUSEL_IMAGES = Number(process.env.UPLOAD_MAX_FILES || 10);
let hasCheckedMigration = false;

const ensureLegacyMigration = async () => {
  if (hasCheckedMigration || mongoose.connection.readyState !== 1) return;
  hasCheckedMigration = true;
  try {
    await ensureMigratedCarousels();
    await ensureUniqueSortOrderPerCategory();
  } catch (err) {
    hasCheckedMigration = false;
    throw err;
  }
};

export const resetMigrationCheckForTests = () => {
  hasCheckedMigration = false;
};

const cleanupUploadedFiles = async (files = []) => {
  if (!Array.isArray(files) || files.length === 0) return;
  await Promise.allSettled(
    files.map((file) => {
      const target = file?.filename || file?.public_id || file?.path;
      return target ? deleteFromBunny(target) : Promise.resolve(false);
    })
  );
};

const deleteFromBunnyWithRetry = async (target, retries = 1) => {
  if (!target) return false;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const ok = await deleteFromBunny(target);
    if (ok) return true;
    if (attempt < retries) {
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
  }
  return false;
};

const parseAltsInput = (rawAlts) => {
  if (!rawAlts) return [];
  if (Array.isArray(rawAlts)) return rawAlts;
  if (typeof rawAlts === "string") {
    const trimmed = rawAlts.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    }
    return [trimmed];
  }
  return [];
};

const parsePositiveInteger = (value, defaultValue = null) => {
  if (value === undefined || value === null || value === "") return defaultValue;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) return NaN;
  return parsed;
};

const resolveAndValidateCategoryId = async (rawCategoryId) => {
  if (rawCategoryId === undefined || rawCategoryId === null) {
    return { categoryId: null };
  }

  const str = String(rawCategoryId).trim();
  const normalized = str.toLowerCase();
  if (!str || normalized === "null" || normalized === "global" || normalized === "homepage") {
    return { categoryId: null };
  }

  if (!isValidObjectId(str)) {
    return { status: 400, error: "Invalid category ID" };
  }

  const category = await Category.findOne({ _id: str, isActive: { $ne: false } })
    .select("_id name status")
    .lean();

  if (!category) {
    return { status: 404, error: "Category not found" };
  }

  if (category.status !== "active") {
    return { status: 400, error: "Selected category is inactive" };
  }

  return { categoryId: category._id, category };
};

const sortImagesAscending = (images = []) =>
  [...images].sort((a, b) => {
    const orderDiff = (Number(a?.sortOrder) || 0) - (Number(b?.sortOrder) || 0);
    if (orderDiff !== 0) return orderDiff;
    return String(a?._id || "").localeCompare(String(b?._id || ""));
  });

const formatCustomerCarousel = (carousel) => {
  if (!carousel) return null;
  const sortedImages = sortImagesAscending(carousel.images || []).map((img, idx) => ({
    _id: img._id,
    url: img.url,
    alt: asNonEmptyString(img.alt) || carousel.title,
    sortOrder: Number.isInteger(img.sortOrder) && img.sortOrder >= 1 ? img.sortOrder : idx + 1,
  }));

  return {
    _id: carousel._id,
    title: carousel.title,
    categoryId: carousel.categoryId?._id || carousel.categoryId || null,
    images: sortedImages,
  };
};

/**
 * Combines active carousels in the same placement (ordered by carousel sortOrder asc,
 * then image sortOrder asc) into a single customer slide deck so all active banners scroll cleanly.
 */
const formatCustomerCarouselCollection = (carousels = []) => {
  if (!Array.isArray(carousels) || carousels.length === 0) return null;
  const primary = carousels[0];
  const combinedImages = [];

  for (const c of carousels) {
    const imgs = sortImagesAscending(c.images || []);
    for (const img of imgs) {
      combinedImages.push({
        _id: img._id,
        url: img.url,
        alt: asNonEmptyString(img.alt) || c.title,
        sortOrder: combinedImages.length + 1,
      });
    }
  }

  if (combinedImages.length === 0) return null;

  return {
    _id: primary._id,
    title: primary.title,
    categoryId: primary.categoryId?._id || primary.categoryId || null,
    images: combinedImages,
  };
};

const checkSortOrderAvailable = async ({ categoryId, sortOrder, excludeId = null }) => {
  const filter = {
    categoryId: categoryId || null,
    sortOrder,
  };
  if (excludeId) {
    filter._id = { $ne: excludeId };
  }
  const conflict = await Carousel.findOne(filter).select("_id title sortOrder categoryId").lean();
  return conflict;
};

const formatAdminCarousel = (carousel) => {
  if (!carousel) return null;
  const plain = typeof carousel.toObject === "function" ? carousel.toObject() : { ...carousel };
  const categoryObj =
    plain.categoryId && typeof plain.categoryId === "object" && plain.categoryId.name
      ? {
          _id: plain.categoryId._id,
          name: plain.categoryId.name,
          status: plain.categoryId.status,
        }
      : null;

  return {
    _id: plain._id,
    title: plain.title,
    categoryId: categoryObj ? categoryObj._id : plain.categoryId || null,
    category: categoryObj,
    images: sortImagesAscending(plain.images || []).map((img, idx) => ({
      _id: img._id,
      url: img.url,
      publicId: img.publicId,
      alt: img.alt || "",
      sortOrder: Number.isInteger(img.sortOrder) && img.sortOrder >= 1 ? img.sortOrder : idx + 1,
    })),
    status: plain.status || "active",
    sortOrder: plain.sortOrder || 1,
    createdAt: plain.createdAt,
    updatedAt: plain.updatedAt,
  };
};

const buildUploadedImageDocs = (files, alts = [], startOrder = 1) =>
  files.map((file, idx) => {
    const url = file.path || file.url;
    const publicId = file.filename || file.public_id || extractBunnyStoragePath(url) || url;
    const rawAlt = typeof alts[idx] === "string" ? alts[idx].trim() : "";
    return {
      url,
      publicId,
      alt: rawAlt.slice(0, 200),
      sortOrder: startOrder + idx,
    };
  });

const NO_CACHE_HEADER = "no-store, no-cache, must-revalidate, proxy-revalidate";

/**
 * Public: Get active global/homepage carousel slides ordered by carousel sortOrder asc, then image sortOrder asc
 * GET /api/carousel/home
 */
export const getHomeCarousel = async (_req, res) => {
  try {
    await ensureLegacyMigration();

    res.set("Cache-Control", NO_CACHE_HEADER);

    const carousels = await Carousel.find({
      categoryId: null,
      status: "active",
      "images.0": { $exists: true },
    })
      .sort({ sortOrder: 1, updatedAt: -1, createdAt: -1 })
      .lean();

    return res.status(200).json({
      success: true,
      data: formatCustomerCarouselCollection(carousels),
    });
  } catch (error) {
    return handleControllerError(res, error, "Get Home Carousel Error");
  }
};

/**
 * Public: Get active carousel slides for a specific category ordered by carousel sortOrder asc, then image sortOrder asc
 * GET /api/carousel/category/:categoryId
 */
export const getCategoryCarousel = async (req, res) => {
  try {
    await ensureLegacyMigration();

    res.set("Cache-Control", NO_CACHE_HEADER);

    const { categoryId } = req.params;
    if (!isValidObjectId(String(categoryId || ""))) {
      return res.status(400).json({ success: false, message: "Invalid category ID" });
    }

    const activeCategory = await Category.findOne({
      _id: categoryId,
      isActive: { $ne: false },
      status: "active",
    })
      .select("_id")
      .lean();

    if (!activeCategory) {
      return res.status(200).json({ success: true, data: null });
    }

    const carousels = await Carousel.find({
      categoryId: activeCategory._id,
      status: "active",
      "images.0": { $exists: true },
    })
      .sort({ sortOrder: 1, updatedAt: -1, createdAt: -1 })
      .lean();

    return res.status(200).json({
      success: true,
      data: formatCustomerCarouselCollection(carousels),
    });
  } catch (error) {
    return handleControllerError(res, error, "Get Category Carousel Error");
  }
};

/**
 * Public backward-compatible endpoint: returns active homepage carousel URLs
 * GET /api/carousel/all
 */
export const getCarouselImages = async (_req, res) => {
  try {
    await ensureLegacyMigration();

    res.set("Cache-Control", NO_CACHE_HEADER);

    const carousels = await Carousel.find({
      categoryId: null,
      status: "active",
      "images.0": { $exists: true },
    })
      .sort({ sortOrder: 1, updatedAt: -1, createdAt: -1 })
      .lean();

    const combined = formatCustomerCarouselCollection(carousels);
    if (!combined || !Array.isArray(combined.images) || combined.images.length === 0) {
      return res.status(404).json({ success: false, message: "No images found" });
    }

    const urls = combined.images.map((img) => img.url);
    return res.status(200).json({ success: true, data: urls });
  } catch (error) {
    return handleControllerError(res, error, "Get Carousel Error");
  }
};

/**
 * Admin: List all carousels with category info and sorted images
 * GET /api/carousel/admin/all
 */
export const getAdminCarousels = async (req, res) => {
  try {
    await ensureLegacyMigration();

    const { status, categoryId, search } = req.query || {};
    const query = {};

    if (status === "active" || status === "inactive") {
      query.status = status;
    }

    if (categoryId !== undefined && categoryId !== "") {
      const normalized = String(categoryId).trim().toLowerCase();
      if (normalized === "null" || normalized === "global" || normalized === "homepage") {
        query.categoryId = null;
      } else if (isValidObjectId(String(categoryId))) {
        query.categoryId = categoryId;
      } else {
        return res.status(400).json({ success: false, message: "Invalid categoryId filter" });
      }
    }

    if (typeof search === "string" && search.trim()) {
      query.title = { $regex: escapeRegex(search.trim()), $options: "i" };
    }

    const carousels = await Carousel.find(query)
      .populate("categoryId", "name status isActive")
      .sort({ sortOrder: 1, createdAt: -1 })
      .lean();

    const data = carousels.map(formatAdminCarousel);
    return res.status(200).json({
      success: true,
      total: data.length,
      data,
    });
  } catch (error) {
    return handleControllerError(res, error, "Get Admin Carousels Error");
  }
};

/**
 * Admin: Get single carousel by ID
 * GET /api/carousel/admin/:id
 */
export const getAdminCarouselById = async (req, res) => {
  try {
    await ensureLegacyMigration();

    if (!isValidObjectId(String(req.params.id || ""))) {
      return res.status(400).json({ success: false, message: "Invalid carousel ID" });
    }

    const carousel = await Carousel.findById(req.params.id)
      .populate("categoryId", "name status isActive")
      .lean();

    if (!carousel) {
      return res.status(404).json({ success: false, message: "Carousel not found" });
    }

    return res.status(200).json({
      success: true,
      data: formatAdminCarousel(carousel),
    });
  } catch (error) {
    return handleControllerError(res, error, "Get Admin Carousel By Id Error");
  }
};

/**
 * Admin: Create a new carousel with uploaded Bunny images
 * POST /api/carousel
 */
export const createCarousel = async (req, res) => {
  const files = extractUploadedFiles(req);
  try {
    await ensureLegacyMigration();

    const title = asNonEmptyString(req.body?.title);
    if (!title) {
      await cleanupUploadedFiles(files);
      return res.status(400).json({ success: false, message: "Carousel title is required" });
    }

    const catResult = await resolveAndValidateCategoryId(req.body?.categoryId);
    if (catResult.error) {
      await cleanupUploadedFiles(files);
      return res.status(catResult.status).json({ success: false, message: catResult.error });
    }

    const rawStatus = req.body?.status;
    let status = "active";
    if (rawStatus !== undefined && rawStatus !== "") {
      if (rawStatus !== "active" && rawStatus !== "inactive") {
        await cleanupUploadedFiles(files);
        return res.status(400).json({
          success: false,
          message: "Status must be 'active' or 'inactive'",
        });
      }
      status = rawStatus;
    }

    let sortOrder = parsePositiveInteger(req.body?.sortOrder, null);
    if (Number.isNaN(sortOrder)) {
      await cleanupUploadedFiles(files);
      return res.status(400).json({
        success: false,
        message: "Sort order must be a positive integer",
      });
    }

    if (sortOrder === null) {
      const existingInPlacement = await Carousel.find({ categoryId: catResult.categoryId })
        .select("sortOrder")
        .sort({ sortOrder: -1 })
        .lean();
      sortOrder =
        existingInPlacement.length > 0
          ? (Number(existingInPlacement[0].sortOrder) || 0) + 1
          : 1;
    }

    const sortConflict = await checkSortOrderAvailable({
      categoryId: catResult.categoryId,
      sortOrder,
    });
    if (sortConflict) {
      await cleanupUploadedFiles(files);
      const placementLabel = catResult.category?.name || "Homepage";
      return res.status(409).json({
        success: false,
        message: `Order ${sortOrder} is already used in ${placementLabel} ("${sortConflict.title}"). Please choose another order number.`,
        code: "DUPLICATE_SORT_ORDER",
      });
    }

    if (files.length === 0) {
      return res.status(400).json({
        success: false,
        message: "At least one image is required when creating a carousel",
      });
    }

    if (files.length > MAX_CAROUSEL_IMAGES) {
      await cleanupUploadedFiles(files);
      return res.status(400).json({
        success: false,
        message: `Maximum ${MAX_CAROUSEL_IMAGES} images are allowed per carousel`,
      });
    }

    const alts = parseAltsInput(req.body?.alts);
    const images = buildUploadedImageDocs(files, alts, 1);

    const carousel = await Carousel.create({
      title,
      categoryId: catResult.categoryId,
      images,
      status,
      sortOrder,
    });

    await carousel.populate("categoryId", "name status isActive");

    return res.status(201).json({
      success: true,
      message: "Carousel created successfully",
      data: formatAdminCarousel(carousel),
    });
  } catch (error) {
    await cleanupUploadedFiles(files);
    return handleControllerError(res, error, "Create Carousel Error");
  }
};

/**
 * Admin: Update carousel metadata (title, categoryId, status, sortOrder, optional image alt texts)
 * PUT /api/carousel/:id
 */
export const updateCarousel = async (req, res) => {
  try {
    await ensureLegacyMigration();

    if (!isValidObjectId(String(req.params.id || ""))) {
      return res.status(400).json({ success: false, message: "Invalid carousel ID" });
    }

    const carousel = await Carousel.findById(req.params.id);
    if (!carousel) {
      return res.status(404).json({ success: false, message: "Carousel not found" });
    }

    const { title, categoryId, status, sortOrder, imageAlts, images: imageUpdates } = req.body || {};

    if (title !== undefined) {
      const cleanTitle = asNonEmptyString(title);
      if (!cleanTitle) {
        return res.status(400).json({ success: false, message: "Carousel title cannot be empty" });
      }
      carousel.title = cleanTitle;
    }

    let nextCategoryId = carousel.categoryId || null;
    let nextCategoryName = null;
    if (categoryId !== undefined) {
      const catResult = await resolveAndValidateCategoryId(categoryId);
      if (catResult.error) {
        return res.status(catResult.status).json({ success: false, message: catResult.error });
      }
      nextCategoryId = catResult.categoryId;
      nextCategoryName = catResult.category?.name || null;
      carousel.categoryId = nextCategoryId;
    } else if (nextCategoryId) {
      const existingCat = await Category.findById(nextCategoryId).select("name").lean();
      nextCategoryName = existingCat?.name || null;
    }

    let nextSortOrder = carousel.sortOrder;
    if (sortOrder !== undefined) {
      const parsedOrder = parsePositiveInteger(sortOrder);
      if (Number.isNaN(parsedOrder) || parsedOrder === null) {
        return res.status(400).json({
          success: false,
          message: "Sort order must be a positive integer",
        });
      }
      nextSortOrder = parsedOrder;
      carousel.sortOrder = parsedOrder;
    }

    if (categoryId !== undefined || sortOrder !== undefined) {
      const sortConflict = await checkSortOrderAvailable({
        categoryId: nextCategoryId,
        sortOrder: nextSortOrder,
        excludeId: carousel._id,
      });
      if (sortConflict) {
        return res.status(409).json({
          success: false,
          message: `Order ${nextSortOrder} is already used in ${nextCategoryName || "Homepage"} ("${sortConflict.title}"). Please choose another order number.`,
          code: "DUPLICATE_SORT_ORDER",
        });
      }
    }

    if (status !== undefined) {
      if (status !== "active" && status !== "inactive") {
        return res.status(400).json({
          success: false,
          message: "Status must be 'active' or 'inactive'",
        });
      }
      if (status === "active" && carousel.images.length === 0) {
        return res.status(400).json({
          success: false,
          message: "Cannot activate an empty carousel. Upload at least one image first.",
        });
      }
      carousel.status = status;
    }

    // Support optional alt text updates keyed by imageId or as array
    if (imageAlts && typeof imageAlts === "object" && !Array.isArray(imageAlts)) {
      carousel.images.forEach((img) => {
        const key = String(img._id);
        if (Object.prototype.hasOwnProperty.call(imageAlts, key)) {
          const cleanAlt = asOptionalString(imageAlts[key]);
          if (cleanAlt !== null && cleanAlt !== undefined) {
            img.alt = cleanAlt.slice(0, 200);
          }
        }
      });
    } else if (Array.isArray(imageUpdates)) {
      const altById = new Map();
      imageUpdates.forEach((item) => {
        if (item?._id && item.alt !== undefined) {
          altById.set(String(item._id), asOptionalString(item.alt) ?? "");
        }
      });
      carousel.images.forEach((img) => {
        const key = String(img._id);
        if (altById.has(key)) {
          img.alt = String(altById.get(key)).slice(0, 200);
        }
      });
    }

    await carousel.save();
    await carousel.populate("categoryId", "name status isActive");

    return res.status(200).json({
      success: true,
      message: "Carousel updated successfully",
      data: formatAdminCarousel(carousel),
    });
  } catch (error) {
    return handleControllerError(res, error, "Update Carousel Error");
  }
};

/**
 * Admin: Upload one or more images to an existing carousel
 * POST /api/carousel/:id/images
 */
export const uploadCarouselImages = async (req, res) => {
  const files = extractUploadedFiles(req);
  try {
    await ensureLegacyMigration();

    if (!isValidObjectId(String(req.params.id || ""))) {
      await cleanupUploadedFiles(files);
      return res.status(400).json({ success: false, message: "Invalid carousel ID" });
    }

    if (files.length === 0) {
      return res.status(400).json({ success: false, message: "No images uploaded" });
    }

    const carousel = await Carousel.findById(req.params.id);
    if (!carousel) {
      await cleanupUploadedFiles(files);
      return res.status(404).json({ success: false, message: "Carousel not found" });
    }

    if (carousel.images.length + files.length > MAX_CAROUSEL_IMAGES) {
      await cleanupUploadedFiles(files);
      return res.status(400).json({
        success: false,
        message: `A carousel can have at most ${MAX_CAROUSEL_IMAGES} images`,
      });
    }

    const maxSort = carousel.images.reduce(
      (max, img) => Math.max(max, Number(img.sortOrder) || 0),
      0
    );
    const alts = parseAltsInput(req.body?.alts);
    const newImages = buildUploadedImageDocs(files, alts, maxSort + 1);

    carousel.images.push(...newImages);
    await carousel.save();
    await carousel.populate("categoryId", "name status isActive");

    return res.status(200).json({
      success: true,
      message: "Images uploaded successfully",
      data: formatAdminCarousel(carousel),
    });
  } catch (error) {
    await cleanupUploadedFiles(files);
    return handleControllerError(res, error, "Upload Carousel Images Error");
  }
};

/**
 * Admin: Reorder images (and optionally update alt texts) within a carousel
 * PUT /api/carousel/:id/images/reorder
 */
export const reorderCarouselImages = async (req, res) => {
  try {
    await ensureLegacyMigration();

    if (!isValidObjectId(String(req.params.id || ""))) {
      return res.status(400).json({ success: false, message: "Invalid carousel ID" });
    }

    const carousel = await Carousel.findById(req.params.id);
    if (!carousel) {
      return res.status(404).json({ success: false, message: "Carousel not found" });
    }

    const { orderedImageIds, images: itemsPayload } = req.body || {};

    let orderedEntries = [];
    if (Array.isArray(orderedImageIds) && orderedImageIds.length > 0) {
      orderedEntries = orderedImageIds.map((id) => ({ _id: String(id) }));
    } else if (Array.isArray(itemsPayload) && itemsPayload.length > 0) {
      orderedEntries = [...itemsPayload]
        .sort((a, b) => (Number(a?.sortOrder) || 0) - (Number(b?.sortOrder) || 0))
        .map((item) => ({ _id: String(item?._id || ""), alt: item?.alt }));
    } else {
      return res.status(400).json({
        success: false,
        message: "orderedImageIds or images array is required",
      });
    }

    const existingById = new Map(carousel.images.map((img) => [String(img._id), img]));
    if (orderedEntries.length !== carousel.images.length) {
      return res.status(400).json({
        success: false,
        message: "Reorder payload must include every image in the carousel",
      });
    }

    const seen = new Set();
    const reordered = [];

    for (let i = 0; i < orderedEntries.length; i += 1) {
      const entry = orderedEntries[i];
      if (!existingById.has(entry._id) || seen.has(entry._id)) {
        return res.status(400).json({
          success: false,
          message: "Invalid or duplicate image ID in reorder request",
        });
      }
      seen.add(entry._id);
      const img = existingById.get(entry._id);
      img.sortOrder = i + 1;
      if (entry.alt !== undefined) {
        const cleanAlt = asOptionalString(entry.alt);
        if (cleanAlt !== null && cleanAlt !== undefined) {
          img.alt = cleanAlt.slice(0, 200);
        }
      }
      reordered.push(img);
    }

    carousel.images = reordered;
    await carousel.save();
    await carousel.populate("categoryId", "name status isActive");

    return res.status(200).json({
      success: true,
      message: "Carousel images reordered successfully",
      data: formatAdminCarousel(carousel),
    });
  } catch (error) {
    return handleControllerError(res, error, "Reorder Carousel Images Error");
  }
};

/**
 * Admin: Reorder carousels by updating sortOrder safely without per-category duplicates
 * PUT /api/carousel/reorder
 */
export const reorderCarousels = async (req, res) => {
  try {
    await ensureLegacyMigration();

    const { orderedIds, items } = req.body || {};
    let updates = [];

    if (Array.isArray(orderedIds) && orderedIds.length > 0) {
      const seenIds = new Set();
      for (const rawId of orderedIds) {
        const id = String(rawId || "");
        if (!isValidObjectId(id) || seenIds.has(id)) {
          return res.status(400).json({ success: false, message: `Invalid or duplicate carousel ID: ${id}` });
        }
        seenIds.add(id);
      }
      // Assign sequential 1..N per categoryId group so each category has unique sortOrder values
      const docs = await Carousel.find({}).select("_id categoryId").lean();
      const docMap = new Map(docs.map((d) => [String(d._id), d]));
      const nextByCategory = new Map();
      for (const id of orderedIds) {
        const doc = docMap.get(String(id));
        if (!doc) {
          return res.status(404).json({ success: false, message: `Carousel not found: ${id}` });
        }
        const key = doc.categoryId ? String(doc.categoryId) : "global";
        const nextVal = (nextByCategory.get(key) || 0) + 1;
        nextByCategory.set(key, nextVal);
        updates.push({ id: String(id), categoryId: doc.categoryId || null, sortOrder: nextVal });
      }
    } else if (Array.isArray(items) && items.length > 0) {
      const docs = await Carousel.find({}).select("_id categoryId sortOrder").lean();
      const docMap = new Map(docs.map((d) => [String(d._id), d]));
      const targetIds = new Set();

      for (const item of items) {
        const id = String(item?._id || item?.id || "");
        const sortOrder = parsePositiveInteger(item?.sortOrder);
        if (!isValidObjectId(id) || Number.isNaN(sortOrder) || sortOrder === null) {
          return res.status(400).json({
            success: false,
            message: "Each reorder item requires a valid _id and positive integer sortOrder",
          });
        }
        const doc = docMap.get(id);
        if (!doc) {
          return res.status(404).json({ success: false, message: `Carousel not found: ${id}` });
        }
        targetIds.add(id);
        updates.push({ id, categoryId: doc.categoryId || null, sortOrder });
      }

      // Verify no duplicate (categoryId, sortOrder) inside request or against untouched docs
      const usedKeys = new Set();
      for (const d of docs) {
        if (!targetIds.has(String(d._id))) {
          const k = `${d.categoryId ? String(d.categoryId) : "global"}::${d.sortOrder}`;
          usedKeys.add(k);
        }
      }
      for (const u of updates) {
        const k = `${u.categoryId ? String(u.categoryId) : "global"}::${u.sortOrder}`;
        if (usedKeys.has(k)) {
          return res.status(409).json({
            success: false,
            message: `Order ${u.sortOrder} is already used in that category.`,
            code: "DUPLICATE_SORT_ORDER",
          });
        }
        usedKeys.add(k);
      }
    } else {
      return res.status(400).json({
        success: false,
        message: "orderedIds or items array is required",
      });
    }

    // Two-phase update prevents transient E11000 unique index collisions when swapping sortOrder values
    const TEMP_OFFSET = 1000000;
    await Carousel.bulkWrite(
      updates.map((u, idx) => ({
        updateOne: {
          filter: { _id: u.id },
          update: { $set: { sortOrder: TEMP_OFFSET + idx + 1 } },
        },
      }))
    );

    await Carousel.bulkWrite(
      updates.map((u) => ({
        updateOne: {
          filter: { _id: u.id },
          update: { $set: { sortOrder: u.sortOrder } },
        },
      }))
    );

    const carousels = await Carousel.find({})
      .populate("categoryId", "name status isActive")
      .sort({ sortOrder: 1, createdAt: -1 })
      .lean();

    return res.status(200).json({
      success: true,
      message: "Carousels reordered successfully",
      data: carousels.map(formatAdminCarousel),
    });
  } catch (error) {
    return handleControllerError(res, error, "Reorder Carousels Error");
  }
};

/**
 * Admin: Delete a single image from a carousel and remove it from Bunny Storage
 * DELETE /api/carousel/:id/images/:imageId
 */
export const deleteCarouselImage = async (req, res) => {
  try {
    await ensureLegacyMigration();

    const { id, imageId } = req.params;
    if (!isValidObjectId(String(id || "")) || !isValidObjectId(String(imageId || ""))) {
      return res.status(400).json({
        success: false,
        message: "Valid carousel ID and image ID are required",
      });
    }

    const carousel = await Carousel.findById(id);
    if (!carousel) {
      return res.status(404).json({ success: false, message: "Carousel not found" });
    }

    const targetImage = carousel.images.find((img) => String(img._id) === String(imageId));
    if (!targetImage) {
      return res.status(404).json({ success: false, message: "Image not found in carousel" });
    }

    const storageTarget = targetImage.publicId || targetImage.url;
    const bunnyDeleted = await deleteFromBunnyWithRetry(storageTarget, 1);
    if (!bunnyDeleted) {
      return res.status(502).json({
        success: false,
        message: "Failed to delete image from Bunny storage. Please retry.",
        code: "STORAGE_DELETE_FAILED",
      });
    }

    carousel.images = sortImagesAscending(
      carousel.images.filter((img) => String(img._id) !== String(imageId))
    ).map((img, idx) => {
      img.sortOrder = idx + 1;
      return img;
    });

    if (carousel.images.length === 0 && carousel.status === "active") {
      carousel.status = "inactive";
    }

    await carousel.save();
    await carousel.populate("categoryId", "name status isActive");

    return res.status(200).json({
      success: true,
      message: "Image deleted successfully",
      data: formatAdminCarousel(carousel),
    });
  } catch (error) {
    return handleControllerError(res, error, "Delete Carousel Image Error");
  }
};

/**
 * Admin: Delete an entire carousel and clean up all of its Bunny Storage images
 * DELETE /api/carousel/:id
 */
export const deleteCarousel = async (req, res) => {
  try {
    await ensureLegacyMigration();

    const { id } = req.params;
    if (!isValidObjectId(String(id || ""))) {
      return res.status(400).json({ success: false, message: "Invalid carousel ID" });
    }

    const carousel = await Carousel.findById(id);
    if (!carousel) {
      return res.status(404).json({ success: false, message: "Carousel not found" });
    }

    const images = Array.isArray(carousel.images) ? carousel.images : [];
    const failedImages = [];
    const failedIds = new Set();

    if (images.length > 0) {
      const results = await Promise.all(
        images.map(async (img) => {
          const ok = await deleteFromBunnyWithRetry(img.publicId || img.url, 1);
          return { img, ok };
        })
      );

      results.forEach(({ img, ok }) => {
        if (!ok) {
          failedImages.push(img);
          failedIds.add(String(img._id));
        }
      });
    }

    if (failedImages.length > 0) {
      carousel.images = carousel.images
        .filter((img) => failedIds.has(String(img._id)))
        .map((img, idx) => {
          img.sortOrder = idx + 1;
          return img;
        });
      carousel.status = "inactive";
      await carousel.save();

      return res.status(502).json({
        success: false,
        message: "Failed to delete one or more images from Bunny storage. Please retry deleting the carousel.",
        code: "STORAGE_DELETE_FAILED",
      });
    }

    await Carousel.deleteOne({ _id: carousel._id });

    return res.status(200).json({
      success: true,
      message: "Carousel deleted successfully",
    });
  } catch (error) {
    return handleControllerError(res, error, "Delete Carousel Error");
  }
};
