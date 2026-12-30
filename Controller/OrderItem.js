import OrderItem from "../Models/OrderItem.js";
import Product from "../Models/Product.js";
import Offer from "../Models/Offer.js";
import mongoose from "mongoose";
import { snapshotDispatch } from "../Utils/dispatch.js";
import {
  isValidObjectId,
  asNonEmptyString,
  parsePagination,
  handleControllerError,
} from "../Utils/validation.js";

const findMatchingVariant = (productDoc, { variantId, color, size }) => {
  const variants = productDoc.variants || [];
  if (variants.length === 0) return null;

  if (variantId && isValidObjectId(String(variantId))) {
    const byId = productDoc.variants.id(variantId);
    if (byId) return byId;
  }

  if (color || size) {
    const byAttr = variants.find((v) => {
      const colors = Array.isArray(v.color) ? v.color : [v.color].filter(Boolean);
      const sizes = Array.isArray(v.size) ? v.size : [v.size].filter(Boolean);
      const colorOk = !color || colors.some((c) => c.toLowerCase() === String(color).toLowerCase());
      const sizeOk = !size || sizes.some((s) => s.toLowerCase() === String(size).toLowerCase());
      return colorOk && sizeOk;
    });
    if (byAttr) return byAttr;
  }

  return variants[0];
};

// Create Order Item (authoritative server-side price & stock check)
export const createOrderItem = async (req, res) => {
  try {
    const { order, product, variant, variantId, quantity, color, size, appliedCoupon } =
      req.body || {};

    if (!isValidObjectId(String(product || ""))) {
      return res.status(400).json({ success: false, message: "Valid product ID is required" });
    }

    const qty = Number(quantity);
    if (!Number.isInteger(qty) || qty < 1 || qty > 1000) {
      return res
        .status(400)
        .json({ success: false, message: "Quantity must be a positive integer" });
    }

    const orderRef =
      order && isValidObjectId(String(order))
        ? order
        : new mongoose.Types.ObjectId();

    const productDoc = await Product.findById(product);
    if (!productDoc) {
      return res.status(404).json({ success: false, message: "Product not found" });
    }

    if (productDoc.status !== "Available") {
      return res.status(400).json({
        success: false,
        message: `Product "${productDoc.name}" is currently ${productDoc.status}`,
      });
    }

    const variantObj = findMatchingVariant(productDoc, {
      variantId: variantId || variant,
      color,
      size,
    });

    if (!variantObj) {
      return res
        .status(400)
        .json({ success: false, message: "No matching product variant found" });
    }

    if (variantObj.stock < qty) {
      return res.status(400).json({
        success: false,
        message: `Only ${variantObj.stock} item(s) available in stock for ${productDoc.name}`,
      });
    }

    // Always derive unit price from authoritative DB record
    const authoritativePrice = Number(variantObj.price);

    let normalizedCoupon = null;
    let computedDiscount = 0;
    const couponStr = asNonEmptyString(appliedCoupon);
    if (couponStr) {
      const offer = await Offer.findOne({
        couponcode: { $regex: `^${couponStr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, $options: "i" },
      });
      if (
        offer &&
        offer.isActive !== false &&
        (Number(offer.used_count) || 0) + (Number(offer.reserved_count) || 0) <
          (Number(offer.usage_limit) || 0) &&
        new Date(offer.expiry_date) > new Date()
      ) {
        const lineSubtotal = authoritativePrice * qty;
        const matchesProduct =
          !offer.product || offer.product.toString() === productDoc._id.toString();
        const matchesCategory =
          !offer.category ||
          offer.product ||
          offer.category.toString() === productDoc.category?.toString();
        const meetsMin = !offer.min_order_amount || lineSubtotal >= offer.min_order_amount;

        if (matchesProduct && matchesCategory && meetsMin) {
          normalizedCoupon = offer.couponcode;
          computedDiscount =
            offer.discount_type === "flat"
              ? Math.min(offer.discount_value, lineSubtotal)
              : Number(((lineSubtotal * offer.discount_value) / 100).toFixed(2));
        }
      }
    }

    const resolvedColor =
      asNonEmptyString(color) ||
      (Array.isArray(variantObj.color) ? variantObj.color[0] : variantObj.color) ||
      undefined;
    const resolvedSize =
      asNonEmptyString(size) ||
      (Array.isArray(variantObj.size) ? variantObj.size[0] : variantObj.size) ||
      undefined;

    const newOrderItem = await OrderItem.create({
      order: orderRef,
      product: productDoc._id,
      variant: variantObj._id,
      productName: productDoc.name,
      productImage: productDoc.images?.[0]?.url || "",
      sku: variantObj.sku,
      quantity: qty,
      price: authoritativePrice,
      color: resolvedColor,
      size: resolvedSize,
      dispatch: snapshotDispatch(productDoc.dispatch),
      appliedCoupon: normalizedCoupon,
      discount: computedDiscount,
    });

    res.status(201).json({
      success: true,
      message: "Order item created successfully",
      data: newOrderItem,
    });
  } catch (error) {
    return handleControllerError(res, error, "Create OrderItem Error");
  }
};

// Get All (Admin only)
export const getAllOrderItems = async (req, res) => {
  try {
    const {
      search = "",
      sortBy = "createdAt",
      order = "desc",
    } = req.query;

    const { page, limit, skip } = parsePagination(req.query, {
      defaultLimit: 20,
      maxLimit: 200,
    });

    const allowedSortFields = ["createdAt", "price", "quantity"];
    const safeSortBy = allowedSortFields.includes(sortBy) ? sortBy : "createdAt";
    const sortDir = String(order).toLowerCase() === "asc" ? 1 : -1;

    const query = {};
    if (typeof search === "string" && search.trim()) {
      const escaped = search.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const matchingProducts = await Product.find({
        name: { $regex: escaped, $options: "i" },
      }).select("_id");
      const prodIds = matchingProducts.map((p) => p._id);
      query.$or = [
        { product: { $in: prodIds } },
        { productName: { $regex: escaped, $options: "i" } },
      ];
    }

    const [orderItems, total] = await Promise.all([
      OrderItem.find(query)
        .populate("product", "name price images")
        .populate("order", "status total_amount")
        .sort({ [safeSortBy]: sortDir })
        .skip(skip)
        .limit(limit),
      OrderItem.countDocuments(query),
    ]);

    res.json({
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
      data: orderItems,
    });
  } catch (error) {
    return handleControllerError(res, error, "Get All OrderItems Error");
  }
};

// Get by ID (Owner or Admin)
export const getOrderItemById = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: "Invalid order item ID" });
    }

    const orderItem = await OrderItem.findById(req.params.id)
      .populate("order", "user status total_amount")
      .populate("product", "name price images");

    if (!orderItem) {
      return res.status(404).json({ message: "Order Item not found" });
    }

    const callerRole = (req.user.role || "").toLowerCase();
    if (
      !["admin", "super admin"].includes(callerRole) &&
      orderItem.order?.user?.toString() !== req.user.id.toString()
    ) {
      return res.status(403).json({ message: "Access denied" });
    }

    res.json(orderItem);
  } catch (error) {
    return handleControllerError(res, error, "Get OrderItem Error");
  }
};

// Update (Admin only)
export const updateOrderItem = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: "Invalid order item ID" });
    }

    const updates = {};
    if (req.body?.quantity !== undefined) {
      const qty = Number(req.body.quantity);
      if (!Number.isInteger(qty) || qty < 1) {
        return res.status(400).json({ message: "Quantity must be a positive integer" });
      }
      updates.quantity = qty;
    }
    if (typeof req.body?.color === "string") updates.color = req.body.color.trim();
    if (typeof req.body?.size === "string") updates.size = req.body.size.trim();

    const updated = await OrderItem.findByIdAndUpdate(
      req.params.id,
      updates,
      { new: true, runValidators: true }
    );

    if (!updated) {
      return res.status(404).json({ message: "Order Item not found" });
    }

    res.json(updated);
  } catch (error) {
    return handleControllerError(res, error, "Update OrderItem Error");
  }
};

// Delete (Admin only)
export const deleteOrderItem = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: "Invalid order item ID" });
    }

    const deleted = await OrderItem.findByIdAndDelete(req.params.id);

    if (!deleted) {
      return res.status(404).json({ message: "Order Item not found" });
    }

    res.json({ message: "Order Item deleted successfully" });
  } catch (error) {
    return handleControllerError(res, error, "Delete OrderItem Error");
  }
};
