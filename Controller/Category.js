import Category from "../Models/Category.js";
import { deleteFromBunny } from "../Utils/bunny.js";
import {
  isValidObjectId,
  asNonEmptyString,
  escapeRegex,
  parsePagination,
  parseSizeGuideInput,
  extractUploadedFiles,
  handleControllerError,
} from "../Utils/validation.js";

// ---------------- Create Category ----------------
export const createCategory = async (req, res) => {
  try {
    const { description, status } = req.body || {};
    const name = asNonEmptyString(req.body?.name);

    if (!name) {
      return res.status(400).json({ success: false, message: "Category name is required" });
    }

    const sizeGuideInput = parseSizeGuideInput(req.body?.sizeGuide);
    if (sizeGuideInput.error) {
      return res.status(400).json({ success: false, message: sizeGuideInput.error });
    }

    const existingCategory = await Category.findOne({
      name: { $regex: `^${escapeRegex(name)}$`, $options: "i" },
      isActive: { $ne: false },
    });

    if (existingCategory) {
      return res.status(400).json({ success: false, message: "Category already exists" });
    }

    const files = extractUploadedFiles(req);
    const file = files[0];
    const image = file ? file.path : req.body?.image || "";
    const imagePublicId = file ? file.filename : "";

    const category = await Category.create({
      name,
      description,
      status: ["active", "inactive"].includes(status) ? status : "active",
      image,
      imagePublicId,
      ...(sizeGuideInput.provided ? { sizeGuide: sizeGuideInput.sizeGuide } : {}),
      isActive: true,
    });
    res.status(201).json({ success: true, message: "Category created", category });
  } catch (error) {
    return handleControllerError(res, error, "Create Category Error");
  }
};

// ---------------- Get All Categories with Search & Pagination ----------------
export const getAllCategories = async (req, res) => {
  try {
    const { search = "", sortBy = "createdAt", order = "desc" } = req.query;
    const query = { isActive: { $ne: false } };

    const callerRole = (req.user?.role || "").toLowerCase();
    const isAdmin = callerRole === "admin" || callerRole === "super admin";
    if (!isAdmin) {
      query.status = "active";
    }

    if (typeof search === "string" && search.trim()) {
      const regex = { $regex: escapeRegex(search.trim()), $options: "i" };
      query.$or = [{ name: regex }, { description: regex }];
    }

    const allowedSortFields = ["createdAt", "name", "updatedAt"];
    const safeSortBy = allowedSortFields.includes(sortBy) ? sortBy : "createdAt";
    const sortDir = String(order).toLowerCase() === "asc" ? 1 : -1;

    const { page, limit, skip } = parsePagination(req.query, {
      defaultLimit: 100,
      maxLimit: 500,
    });

    const [total, categories] = await Promise.all([
      Category.countDocuments(query),
      Category.find(query)
        .sort({ [safeSortBy]: sortDir })
        .skip(skip)
        .limit(limit),
    ]);

    const totalPages = Math.max(1, Math.ceil(total / limit));

    res.json({
      success: true,
      total,
      page,
      limit,
      pages: totalPages,
      pagination: { page, limit, total, totalPages },
      categories,
    });
  } catch (error) {
    return handleControllerError(res, error, "Get All Categories Error");
  }
};

// ---------------- Get Category By Id ----------------
export const getCategoryById = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid category ID" });
    }

    const category = await Category.findOne({ _id: req.params.id, isActive: { $ne: false } });
    if (!category) return res.status(404).json({ success: false, message: "Category not found" });

    const callerRole = (req.user?.role || "").toLowerCase();
    const isAdmin = callerRole === "admin" || callerRole === "super admin";
    if (!isAdmin && category.status !== "active") {
      return res.status(403).json({ success: false, message: "Access denied: category is inactive" });
    }

    res.json({ success: true, category });
  } catch (error) {
    return handleControllerError(res, error, "Get Category Error");
  }
};

// ---------------- Update Category ----------------
export const updateCategory = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid category ID" });
    }

    const { description, status } = req.body || {};
    const name = asNonEmptyString(req.body?.name);

    if (name) {
      const duplicate = await Category.findOne({
        _id: { $ne: req.params.id },
        name: { $regex: `^${escapeRegex(name)}$`, $options: "i" },
        isActive: { $ne: false },
      });
      if (duplicate) {
        return res.status(400).json({ success: false, message: "Category with this name already exists" });
      }
    }

    const sizeGuideInput = parseSizeGuideInput(req.body?.sizeGuide);
    if (sizeGuideInput.error) {
      return res.status(400).json({ success: false, message: sizeGuideInput.error });
    }

    const updateData = {};
    if (sizeGuideInput.provided) updateData.sizeGuide = sizeGuideInput.sizeGuide;
    if (description !== undefined) updateData.description = description;
    if (status && ["active", "inactive"].includes(status)) updateData.status = status;
    if (name) updateData.name = name;

    const files = extractUploadedFiles(req);
    const file = files[0];
    if (file) {
      const existing = await Category.findOne({ _id: req.params.id, isActive: { $ne: false } });
      if (existing?.imagePublicId) {
        await deleteFromBunny(existing.imagePublicId);
      } else if (existing?.image) {
        await deleteFromBunny(existing.image);
      }
      updateData.image = file.path;
      updateData.imagePublicId = file.filename;
    } else if (req.body?.removeImage === true || req.body?.removeImage === "true") {
      const existing = await Category.findOne({ _id: req.params.id, isActive: { $ne: false } });
      if (existing?.imagePublicId) {
        await deleteFromBunny(existing.imagePublicId);
      } else if (existing?.image) {
        await deleteFromBunny(existing.image);
      }
      updateData.image = "";
      updateData.imagePublicId = "";
    }

    const category = await Category.findOneAndUpdate(
      { _id: req.params.id, isActive: { $ne: false } },
      updateData,
      { new: true, runValidators: true }
    );

    if (!category) return res.status(404).json({ success: false, message: "Category not found" });
    res.json({ success: true, message: "Category updated", category });
  } catch (error) {
    return handleControllerError(res, error, "Update Category Error");
  }
};

// ---------------- Soft Delete Category ----------------
export const deleteCategory = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: "Invalid category ID" });
    }

    const category = await Category.findOneAndUpdate(
      { _id: req.params.id, isActive: { $ne: false } },
      {
        isActive: false,
        status: "inactive",
        deletedAt: new Date(),
        deletedBy: req.user?.id || null,
      },
      { new: true }
    );
    if (!category) return res.status(404).json({ success: false, message: "Category not found" });

    res.json({ success: true, message: "Category deleted", category });
  } catch (error) {
    return handleControllerError(res, error, "Delete Category Error");
  }
};
