import Offer from "../Models/Offer.js";
import Product from "../Models/Product.js";
import {
  isValidObjectId,
  asNonEmptyString,
  escapeRegex,
  parsePagination,
  handleControllerError,
} from "../Utils/validation.js";

// Create Offer
export const createOffer = async (req, res) => {
  try {
    const couponcode = asNonEmptyString(req.body?.couponcode);
    const discount_type = req.body?.discount_type;
    const discount_value = Number(req.body?.discount_value);
    const min_order_amount = Number(req.body?.min_order_amount || 0);
    const expiry_date = req.body?.expiry_date;
    const usage_limit =
      req.body?.usage_limit !== undefined ? Number(req.body.usage_limit) : 1;
    const category = req.body?.category;
    const product = req.body?.product;

    if (!couponcode || !["flat", "percent"].includes(discount_type) || !expiry_date) {
      return res.status(400).json({ message: "Missing or invalid offer fields" });
    }
    if (!Number.isFinite(discount_value) || discount_value < 0) {
      return res.status(400).json({ message: "Invalid discount value" });
    }
    if (discount_type === "percent" && discount_value > 100) {
      return res.status(400).json({ message: "Percentage discount cannot exceed 100%" });
    }
    if (!Number.isFinite(min_order_amount) || min_order_amount < 0) {
      return res.status(400).json({ message: "Invalid minimum order amount" });
    }
    if (!Number.isInteger(usage_limit) || usage_limit < 0) {
      return res.status(400).json({ message: "Usage limit must be a non-negative integer" });
    }

    const offerData = {
      couponcode,
      discount_type,
      discount_value,
      min_order_amount,
      expiry_date,
      usage_limit,
    };
    if (category && isValidObjectId(String(category))) offerData.category = category;
    if (product && isValidObjectId(String(product))) offerData.product = product;

    const offer = new Offer(offerData);
    await offer.save();
    res.status(201).json({ message: "Offer created successfully", offer });
  } catch (error) {
    return handleControllerError(res, error, "Create Offer Error");
  }
};

// Get all offers (bounded pagination; public sees only active unexpired offers)
export const getAllOffers = async (req, res) => {
  try {
    const callerRole = (req.user?.role || "").toLowerCase();
    const isAdmin = callerRole === "admin" || callerRole === "super admin";

    const query = isAdmin
      ? {}
      : { expiry_date: { $gt: new Date() }, usage_limit: { $gt: 0 } };

    const { limit, skip } = parsePagination(req.query, {
      defaultLimit: 100,
      maxLimit: 500,
    });

    const offers = await Offer.find(query)
      .populate("category", "name")
      .populate("product", "name")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit);

    res.json(offers);
  } catch (error) {
    return handleControllerError(res, error, "Get All Offers Error");
  }
};

// Get offer by ID
export const getOfferById = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: "Invalid offer ID" });
    }
    const offer = await Offer.findById(req.params.id)
      .populate("category", "name")
      .populate("product", "name");
    if (!offer) return res.status(404).json({ message: "Offer not found" });
    res.json(offer);
  } catch (error) {
    return handleControllerError(res, error, "Get Offer Error");
  }
};

// Update offer
export const updateOffer = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: "Invalid offer ID" });
    }

    const updates = {};
    if (req.body?.couponcode !== undefined) {
      const code = asNonEmptyString(req.body.couponcode);
      if (!code) return res.status(400).json({ message: "Invalid coupon code" });
      updates.couponcode = code;
    }
    if (req.body?.discount_type !== undefined) {
      if (!["flat", "percent"].includes(req.body.discount_type)) {
        return res.status(400).json({ message: "Invalid discount type" });
      }
      updates.discount_type = req.body.discount_type;
    }
    if (req.body?.discount_value !== undefined) {
      const val = Number(req.body.discount_value);
      if (!Number.isFinite(val) || val < 0) {
        return res.status(400).json({ message: "Invalid discount value" });
      }
      updates.discount_value = val;
    }
    if (req.body?.min_order_amount !== undefined) {
      const minAmt = Number(req.body.min_order_amount);
      if (!Number.isFinite(minAmt) || minAmt < 0) {
        return res.status(400).json({ message: "Invalid minimum order amount" });
      }
      updates.min_order_amount = minAmt;
    }
    if (req.body?.usage_limit !== undefined) {
      const lim = Number(req.body.usage_limit);
      if (!Number.isInteger(lim) || lim < 0) {
        return res.status(400).json({ message: "Invalid usage limit" });
      }
      updates.usage_limit = lim;
    }
    if (req.body?.expiry_date) updates.expiry_date = req.body.expiry_date;
    if (req.body?.category && isValidObjectId(String(req.body.category))) {
      updates.category = req.body.category;
    }
    if (req.body?.product && isValidObjectId(String(req.body.product))) {
      updates.product = req.body.product;
    }

    const updatedOffer = await Offer.findByIdAndUpdate(req.params.id, updates, {
      new: true,
      runValidators: true,
    });

    if (!updatedOffer) return res.status(404).json({ message: "Offer not found" });

    await updatedOffer.populate("category", "name");
    await updatedOffer.populate("product", "name");

    res.json({ message: "Offer updated successfully", updatedOffer });
  } catch (error) {
    return handleControllerError(res, error, "Update Offer Error");
  }
};

// Delete offer
export const deleteOffer = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: "Invalid offer ID" });
    }
    const deletedOffer = await Offer.findByIdAndDelete(req.params.id);
    if (!deletedOffer) return res.status(404).json({ message: "Offer not found" });
    res.json({ message: "Offer deleted successfully" });
  } catch (error) {
    return handleControllerError(res, error, "Delete Offer Error");
  }
};

// Validate Offer (case-insensitive string-safe + product/category/min amount checks)
export const validateOffer = async (req, res) => {
  try {
    const couponcode = asNonEmptyString(req.body?.couponcode);
    if (!couponcode) {
      return res.status(400).json({ message: "Coupon code is required" });
    }

    const offer = await Offer.findOne({
      couponcode: { $regex: `^${escapeRegex(couponcode)}$`, $options: "i" },
    })
      .populate("category", "name")
      .populate("product", "name");

    if (!offer) return res.status(404).json({ message: "Invalid coupon code" });

    if (new Date() > new Date(offer.expiry_date)) {
      return res.status(400).json({ message: "This coupon has expired" });
    }

    if (offer.usage_limit <= 0) {
      return res.status(400).json({ message: "Coupon usage limit exceeded" });
    }

    const { productId, amount } = req.body || {};
    if (amount !== undefined && amount !== null) {
      const orderAmt = Number(amount);
      if (offer.min_order_amount && orderAmt < offer.min_order_amount) {
        return res.status(400).json({
          message: `Minimum amount Rs. ${offer.min_order_amount} required for this coupon`,
        });
      }
    }

    if (productId && isValidObjectId(String(productId))) {
      if (offer.product && offer.product._id.toString() !== String(productId)) {
        return res
          .status(400)
          .json({ message: "This coupon is not applicable to this product" });
      }
      if (offer.category && !offer.product) {
        const prod = await Product.findById(productId).select("category");
        if (prod && prod.category?.toString() !== offer.category._id.toString()) {
          return res
            .status(400)
            .json({ message: "This coupon is not applicable to this product category" });
        }
      }
    }

    res.json({ success: true, message: "Coupon is valid", offer });
  } catch (error) {
    return handleControllerError(res, error, "Validate Offer Error");
  }
};
