import Review from "../Models/Review.js";
import Product from "../Models/Product.js";
import Order from "../Models/Order.js";
import OrderItem from "../Models/OrderItem.js";
import {
  isValidObjectId,
  parsePagination,
  handleControllerError,
} from "../Utils/validation.js";
import { hasAdminPermission } from "../Utils/adminPermissions.js";

// Create Review (Authenticated verified-purchase customer only; 1 review per product per user)
export const createReview = async (req, res) => {
  try {
    const { product, rating, comment } = req.body || {};

    if (!isValidObjectId(String(product || ""))) {
      return res.status(400).json({ success: false, message: "Valid product ID is required" });
    }

    const numRating = Number(rating);
    if (!Number.isFinite(numRating) || numRating < 1 || numRating > 5) {
      return res.status(400).json({ success: false, message: "Rating must be between 1 and 5" });
    }

    const productDoc = await Product.findOne({ _id: product, isActive: { $ne: false } });
    if (!productDoc) {
      return res.status(404).json({ success: false, message: "Product not found" });
    }

    // Verify user has at least one delivered order containing this product
    const deliveredOrders = await Order.find({
      user: req.user.id,
      status: "delivered",
    })
      .select("_id orderItems")
      .lean();

    if (!deliveredOrders || deliveredOrders.length === 0) {
      return res.status(403).json({
        success: false,
        message: "You can only review products from delivered orders",
        code: "VERIFIED_PURCHASE_REQUIRED",
      });
    }

    const deliveredOrderIds = deliveredOrders.map((o) => o._id);
    const deliveredItemIds = deliveredOrders.flatMap((o) => o.orderItems || []);

    const purchasedItem = await OrderItem.findOne({
      product,
      $or: [
        { order: { $in: deliveredOrderIds } },
        ...(deliveredItemIds.length > 0 ? [{ _id: { $in: deliveredItemIds } }] : []),
      ],
    }).select("order");

    if (!purchasedItem) {
      return res.status(403).json({
        success: false,
        message: "You can only review products from delivered orders",
        code: "VERIFIED_PURCHASE_REQUIRED",
      });
    }

    const existing = await Review.findOne({ user: req.user.id, product });
    if (existing) {
      return res.status(409).json({
        success: false,
        message: "You have already reviewed this product",
        code: "DUPLICATE_REVIEW",
      });
    }

    const review = await Review.create({
      product,
      user: req.user.id,
      order: purchasedItem.order || deliveredOrderIds[0],
      isVerifiedPurchase: true,
      rating: numRating,
      comment: typeof comment === "string" ? comment.trim() : undefined,
    });

    res.status(201).json({ success: true, message: "Review added", review });
  } catch (error) {
    if (error?.code === 11000) {
      return res.status(409).json({
        success: false,
        message: "You have already reviewed this product",
        code: "DUPLICATE_REVIEW",
      });
    }
    return handleControllerError(res, error, "Create Review Error");
  }
};

// Get All Reviews (Admin paginated endpoint)
export const getAllReviews = async (req, res) => {
  try {
    const { product, rating } = req.query;
    const query = {};
    if (product && isValidObjectId(String(product))) {
      query.product = product;
    }
    if (rating !== undefined && rating !== "") {
      const r = Number(rating);
      if (Number.isInteger(r) && r >= 1 && r <= 5) {
        query.rating = r;
      }
    }

    const { page, limit, skip } = parsePagination(req.query, {
      defaultLimit: 25,
      maxLimit: 200,
    });

    const [reviews, total] = await Promise.all([
      Review.find(query)
        .populate("user", "firstName lastName email")
        .populate("product", "name images")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit),
      Review.countDocuments(query),
    ]);

    const totalPages = Math.max(1, Math.ceil(total / limit));

    res.status(200).json({
      success: true,
      count: total,
      page,
      limit,
      totalPages,
      pagination: { page, limit, total, totalPages },
      reviews,
    });
  } catch (error) {
    return handleControllerError(res, error, "Get All Reviews Error");
  }
};

// Get Reviews for a Product (Paginated)
export const getReviewsByVariant = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
      return res.status(400).json({ message: "Invalid product ID" });
    }

    const { page, limit, skip } = parsePagination(req.query, {
      defaultLimit: 20,
      maxLimit: 100,
    });

    const [reviews, total] = await Promise.all([
      Review.find({ product: id })
        .populate("user", "firstName lastName")
        .populate("product", "name")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit),
      Review.countDocuments({ product: id }),
    ]);

    const totalPages = Math.max(1, Math.ceil(total / limit));

    res.status(200).json({
      success: true,
      count: total,
      page,
      limit,
      totalPages,
      pagination: { page, limit, total, totalPages },
      reviews,
    });
  } catch (error) {
    return handleControllerError(res, error, "Get Reviews Error");
  }
};

// Delete Review (Owner or Admin/Super Admin only)
export const deleteReview = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
      return res.status(400).json({ message: "Invalid review ID" });
    }

    const review = await Review.findById(id);
    if (!review) {
      return res.status(404).json({ message: "Review not found" });
    }

    const isAdmin = hasAdminPermission(req.user, "products", "billing");
    if (!isAdmin && review.user.toString() !== req.user.id.toString()) {
      return res.status(403).json({ message: "Access denied" });
    }

    await Review.findByIdAndDelete(id);
    res.status(200).json({ message: "Review deleted successfully" });
  } catch (error) {
    return handleControllerError(res, error, "Delete Review Error");
  }
};
