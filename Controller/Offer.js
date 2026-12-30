import Offer from "../Models/Offer.js";
import Product from "../Models/Product.js";
import Category from "../Models/Category.js";
import Order from "../Models/Order.js";
import CouponUsage from "../Models/CouponUsage.js";
import {
  calculateCouponDiscount,
  calculateEligibleSubtotal,
} from "../Utils/pricingConfig.js";
import {
  isValidObjectId,
  asNonEmptyString,
  escapeRegex,
  parsePagination,
  handleControllerError,
} from "../Utils/validation.js";
import { notifyCouponEvent } from "../Services/notifications/notificationService.js";

const normalizeCouponCode = (raw) => {
  const clean = asNonEmptyString(raw);
  return clean ? clean.toUpperCase() : null;
};

const parseStrictBoolean = (value) => {
  if (typeof value === "boolean") return { valid: true, value };
  return { valid: false, value: null };
};

const formatOfferWithAvailability = (offerDoc) => {
  if (!offerDoc) return offerDoc;
  const obj = typeof offerDoc.toObject === "function" ? offerDoc.toObject() : { ...offerDoc };
  const usageLimit = Number(obj.usage_limit ?? 0);
  const usedCount = Number(obj.used_count || 0);
  const reservedCount = Number(obj.reserved_count || 0);
  obj.available_count = Math.max(0, usageLimit - usedCount - reservedCount);
  return obj;
};

const validateOfferTargetRefs = async ({ applyTo, product, category, existingOffer = null }) => {
  let targetProduct = existingOffer ? existingOffer.product || null : null;
  let targetCategory = existingOffer ? existingOffer.category || null : null;

  if (applyTo !== undefined) {
    const normalizedApplyTo = String(applyTo).trim().toLowerCase();
    if (!["all", "category", "product"].includes(normalizedApplyTo)) {
      return { errorStatus: 400, errorMessage: "applyTo must be one of all, category, product" };
    }
    if (normalizedApplyTo === "all") {
      return { product: null, category: null };
    }
    if (normalizedApplyTo === "product") {
      const prodInput = product !== undefined ? product : targetProduct;
      if (!prodInput || !isValidObjectId(String(prodInput))) {
        return { errorStatus: 400, errorMessage: "Valid product ID is required for product-scoped coupon" };
      }
      const exists = await Product.exists({ _id: prodInput });
      if (!exists) {
        return { errorStatus: 404, errorMessage: "Referenced product not found" };
      }
      return { product: prodInput, category: null };
    }
    const catInput = category !== undefined ? category : targetCategory;
    if (!catInput || !isValidObjectId(String(catInput))) {
      return { errorStatus: 400, errorMessage: "Valid category ID is required for category-scoped coupon" };
    }
    const exists = await Category.exists({ _id: catInput });
    if (!exists) {
      return { errorStatus: 404, errorMessage: "Referenced category not found" };
    }
    return { product: null, category: catInput };
  }

  if (product !== undefined) {
    if (product === null || product === "") {
      targetProduct = null;
    } else {
      if (!isValidObjectId(String(product))) {
        return { errorStatus: 400, errorMessage: "Invalid product ID" };
      }
      const exists = await Product.exists({ _id: product });
      if (!exists) {
        return { errorStatus: 404, errorMessage: "Referenced product not found" };
      }
      targetProduct = product;
      targetCategory = null;
    }
  }

  if (category !== undefined) {
    if (category === null || category === "") {
      targetCategory = null;
    } else {
      if (!isValidObjectId(String(category))) {
        return { errorStatus: 400, errorMessage: "Invalid category ID" };
      }
      const exists = await Category.exists({ _id: category });
      if (!exists) {
        return { errorStatus: 404, errorMessage: "Referenced category not found" };
      }
      if (!targetProduct) {
        targetCategory = category;
      }
    }
  }

  return { product: targetProduct, category: targetCategory };
};

// Create Offer
export const createOffer = async (req, res) => {
  try {
    const couponcode = normalizeCouponCode(req.body?.couponcode);
    const discount_type = req.body?.discount_type;
    const discount_value = Number(req.body?.discount_value);
    const min_order_amount =
      req.body?.min_order_amount !== undefined && req.body?.min_order_amount !== ""
        ? Number(req.body.min_order_amount)
        : 0;
    const expiry_date = req.body?.expiry_date;
    const usage_limit =
      req.body?.usage_limit !== undefined && req.body?.usage_limit !== ""
        ? Number(req.body.usage_limit)
        : 100;
    const per_user_limit =
      req.body?.per_user_limit !== undefined && req.body?.per_user_limit !== ""
        ? Number(req.body.per_user_limit)
        : 1;
    const isActiveInput = req.body?.isActive;
    const category = req.body?.category;
    const product = req.body?.product;

    if (!couponcode || !["flat", "percent"].includes(discount_type) || !expiry_date) {
      return res.status(400).json({ message: "Missing or invalid offer fields" });
    }
    const parsedExpiry = new Date(expiry_date);
    if (Number.isNaN(parsedExpiry.getTime())) {
      return res.status(400).json({ message: "Invalid expiry date" });
    }
    if (!Number.isFinite(discount_value) || discount_value < 0) {
      return res.status(400).json({ message: "Discount value cannot be negative" });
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
    if (!Number.isInteger(per_user_limit) || per_user_limit < 1) {
      return res.status(400).json({ message: "Per customer limit must be at least 1" });
    }

    let isActive = true;
    if (isActiveInput !== undefined) {
      const parsedBool = parseStrictBoolean(isActiveInput);
      if (!parsedBool.valid) {
        return res.status(400).json({ message: "isActive must be a boolean" });
      }
      isActive = parsedBool.value;
    }

    const existingDuplicate = await Offer.findOne({
      couponcode: { $regex: `^${escapeRegex(couponcode)}$`, $options: "i" },
    }).lean();
    if (existingDuplicate) {
      return res.status(409).json({
        success: false,
        message: `Coupon code "${couponcode}" already exists`,
        code: "DUPLICATE_COUPON",
      });
    }

    const offerData = {
      couponcode,
      discount_type,
      discount_value,
      min_order_amount,
      expiry_date: parsedExpiry,
      usage_limit,
      per_user_limit,
      used_count: 0,
      reserved_count: 0,
      isActive,
      category: null,
      product: null,
    };

    const scopeResult = await validateOfferTargetRefs({
      applyTo: req.body?.applyTo,
      product,
      category,
    });
    if (scopeResult.errorMessage) {
      return res.status(scopeResult.errorStatus).json({ message: scopeResult.errorMessage });
    }
    offerData.product = scopeResult.product;
    offerData.category = scopeResult.category;

    const offer = await Offer.create(offerData);
    await offer.populate("category", "name");
    await offer.populate("product", "name");

    await notifyCouponEvent({ action: "created", offer });

    return res.status(201).json({
      message: "Offer created successfully",
      offer: formatOfferWithAvailability(offer),
    });
  } catch (error) {
    return handleControllerError(res, error, "Create Offer Error");
  }
};

// Get all offers (bounded pagination; public sees only active unexpired available offers)
export const getAllOffers = async (req, res) => {
  try {
    const callerRole = (req.user?.role || "").toLowerCase();
    const isAdmin = callerRole === "admin" || callerRole === "super admin";

    const query = isAdmin
      ? {}
      : {
          isActive: { $ne: false },
          expiry_date: { $gt: new Date() },
          $expr: {
            $lt: [
              { $add: [{ $ifNull: ["$used_count", 0] }, { $ifNull: ["$reserved_count", 0] }] },
              { $ifNull: ["$usage_limit", 0] },
            ],
          },
        };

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

    res.json(offers.map(formatOfferWithAvailability));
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
    res.json(formatOfferWithAvailability(offer));
  } catch (error) {
    return handleControllerError(res, error, "Get Offer Error");
  }
};

// Update offer (never allows mutating system-controlled used_count / reserved_count)
export const updateOffer = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: "Invalid offer ID" });
    }

    const existingOffer = await Offer.findById(req.params.id);
    if (!existingOffer) return res.status(404).json({ message: "Offer not found" });

    if (req.body?.couponcode !== undefined) {
      const code = normalizeCouponCode(req.body.couponcode);
      if (!code) return res.status(400).json({ message: "Invalid coupon code" });

      const conflict = await Offer.findOne({
        _id: { $ne: existingOffer._id },
        couponcode: { $regex: `^${escapeRegex(code)}$`, $options: "i" },
      }).lean();
      if (conflict) {
        return res.status(409).json({
          success: false,
          message: `Coupon code "${code}" already exists`,
          code: "DUPLICATE_COUPON",
        });
      }
      existingOffer.couponcode = code;
    }

    if (req.body?.discount_type !== undefined) {
      if (!["flat", "percent"].includes(req.body.discount_type)) {
        return res.status(400).json({ message: "Invalid discount type" });
      }
      existingOffer.discount_type = req.body.discount_type;
    }

    if (req.body?.discount_value !== undefined) {
      const val = Number(req.body.discount_value);
      if (!Number.isFinite(val) || val < 0) {
        return res.status(400).json({ message: "Discount value cannot be negative" });
      }
      existingOffer.discount_value = val;
    }

    if (existingOffer.discount_type === "percent" && existingOffer.discount_value > 100) {
      return res.status(400).json({ message: "Percentage discount cannot exceed 100%" });
    }

    if (req.body?.min_order_amount !== undefined) {
      const minAmt = Number(req.body.min_order_amount || 0);
      if (!Number.isFinite(minAmt) || minAmt < 0) {
        return res.status(400).json({ message: "Invalid minimum order amount" });
      }
      existingOffer.min_order_amount = minAmt;
    }

    if (req.body?.usage_limit !== undefined) {
      const lim = Number(req.body.usage_limit);
      if (!Number.isInteger(lim) || lim < 0) {
        return res.status(400).json({ message: "Usage limit must be a non-negative integer" });
      }
      existingOffer.usage_limit = lim;
    }

    if (req.body?.per_user_limit !== undefined) {
      const perUser = Number(req.body.per_user_limit);
      if (!Number.isInteger(perUser) || perUser < 1) {
        return res.status(400).json({ message: "Per customer limit must be at least 1" });
      }
      existingOffer.per_user_limit = perUser;
    }

    const wasActive = existingOffer.isActive !== false;

    if (req.body?.isActive !== undefined) {
      const parsedBool = parseStrictBoolean(req.body.isActive);
      if (!parsedBool.valid) {
        return res.status(400).json({ message: "isActive must be a boolean" });
      }
      existingOffer.isActive = parsedBool.value;
    }

    if (req.body?.expiry_date !== undefined) {
      const parsedExpiry = new Date(req.body.expiry_date);
      if (Number.isNaN(parsedExpiry.getTime())) {
        return res.status(400).json({ message: "Invalid expiry date" });
      }
      existingOffer.expiry_date = parsedExpiry;
    }

    if (
      req.body?.applyTo !== undefined ||
      req.body?.product !== undefined ||
      req.body?.category !== undefined
    ) {
      const scopeResult = await validateOfferTargetRefs({
        applyTo: req.body?.applyTo,
        product: req.body?.product,
        category: req.body?.category,
        existingOffer,
      });
      if (scopeResult.errorMessage) {
        return res.status(scopeResult.errorStatus).json({ message: scopeResult.errorMessage });
      }
      existingOffer.product = scopeResult.product;
      existingOffer.category = scopeResult.category;
    }

    await existingOffer.save();
    await existingOffer.populate("category", "name");
    await existingOffer.populate("product", "name");

    if (wasActive && existingOffer.isActive === false) {
      await notifyCouponEvent({ action: "disabled", offer: existingOffer });
    } else if (existingOffer.expiry_date && new Date(existingOffer.expiry_date) <= new Date()) {
      await notifyCouponEvent({ action: "expired", offer: existingOffer });
    }

    return res.json({
      message: "Offer updated successfully",
      updatedOffer: formatOfferWithAvailability(existingOffer),
    });
  } catch (error) {
    return handleControllerError(res, error, "Update Offer Error");
  }
};

// Delete offer (preserves historical order references by deactivating if already used in orders)
export const deleteOffer = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: "Invalid offer ID" });
    }
    const existingOffer = await Offer.findById(req.params.id);
    if (!existingOffer) return res.status(404).json({ message: "Offer not found" });

    const [linkedOrder, linkedUsage] = await Promise.all([
      Order.findOne({
        $or: [{ offer: existingOffer._id }, { couponCode: existingOffer.couponcode }],
      })
        .select("_id")
        .lean(),
      CouponUsage.findOne({ couponId: existingOffer._id }).select("_id").lean(),
    ]);

    if (linkedOrder || linkedUsage || (existingOffer.used_count || 0) > 0) {
      existingOffer.isActive = false;
      await existingOffer.save();
      return res.json({
        success: true,
        deactivated: true,
        message: "Coupon is referenced by order history and was deactivated to preserve records",
        offer: existingOffer,
      });
    }

    await Offer.findByIdAndDelete(existingOffer._id);
    return res.json({ success: true, deleted: true, message: "Offer deleted successfully" });
  } catch (error) {
    return handleControllerError(res, error, "Delete Offer Error");
  }
};

// Validate Offer (case-insensitive, read-only: NEVER consumes or mutates usage limits)
export const validateOffer = async (req, res) => {
  try {
    const couponcode = normalizeCouponCode(req.body?.couponcode);
    if (!couponcode) {
      return res.status(400).json({ message: "Coupon code is required" });
    }

    const offer = await Offer.findOne({
      couponcode: { $regex: `^${escapeRegex(couponcode)}$`, $options: "i" },
    })
      .populate("category", "name")
      .populate("product", "name");

    if (!offer) return res.status(404).json({ message: "Invalid coupon code" });

    if (offer.isActive === false) {
      return res.status(400).json({ message: "This coupon is currently inactive" });
    }

    if (new Date() >= new Date(offer.expiry_date)) {
      await notifyCouponEvent({ action: "expired", offer });
      return res.status(400).json({ message: "This coupon has expired" });
    }

    const consumedAndReserved = (Number(offer.used_count) || 0) + (Number(offer.reserved_count) || 0);
    if (consumedAndReserved >= (Number(offer.usage_limit) || 0)) {
      return res.status(400).json({ message: "Coupon usage limit exceeded" });
    }

    // Per-customer limit check if authenticated customer is present via optionalAuth
    if (req.user?.id) {
      const maxPerUser = Number(offer.per_user_limit || 1);
      const userCount = await CouponUsage.countDocuments({
        couponId: offer._id,
        userId: req.user.id,
        status: { $in: ["reserved", "consumed"] },
      });
      if (userCount >= maxPerUser) {
        return res.status(400).json({
          message: `You have reached the usage limit (${maxPerUser}) for coupon "${offer.couponcode}"`,
        });
      }
    }

    const { productId, amount, items } = req.body || {};

    let discountAmount = 0;
    let eligibleSubtotal = null;

    if (Array.isArray(items) && items.length > 0) {
      const productIds = items
        .map((it) => it?.productId)
        .filter((id) => id && isValidObjectId(String(id)));
      const dbProducts = await Product.find({ _id: { $in: productIds } })
        .select("category price variants")
        .lean();
      const prodMap = new Map(dbProducts.map((p) => [String(p._id), p]));

      const evaluatedLines = [];
      for (const item of items) {
        if (!item?.productId || !isValidObjectId(String(item.productId))) {
          return res.status(400).json({ message: "Invalid product ID in cart items" });
        }
        const qty = Number(item.quantity ?? 1);
        if (!Number.isInteger(qty) || qty < 1) {
          return res.status(400).json({ message: "Invalid quantity in cart items" });
        }
        const prod = prodMap.get(String(item.productId));
        if (!prod) {
          return res.status(404).json({ message: "Referenced product not found" });
        }
        let unitPrice = Number(prod.price || 0);
        if (item.variantId && Array.isArray(prod.variants)) {
          const variant = prod.variants.find((v) => String(v._id) === String(item.variantId));
          if (variant) unitPrice = Number(variant.price || 0);
        } else if (Array.isArray(prod.variants) && prod.variants.length > 0 && !unitPrice) {
          unitPrice = Number(prod.variants[0].price || 0);
        }
        evaluatedLines.push({
          productId: prod._id,
          productCategory: prod.category,
          unitPrice,
          quantity: qty,
        });
      }

      const eligible = calculateEligibleSubtotal(evaluatedLines, offer);
      eligibleSubtotal = eligible.eligibleSubtotal;

      if ((offer.product || offer.category) && eligibleSubtotal <= 0) {
        return res
          .status(400)
          .json({ message: "This coupon is not applicable to items in your cart" });
      }
      if (offer.min_order_amount && eligibleSubtotal < offer.min_order_amount) {
        return res.status(400).json({
          message: `Minimum order amount of Rs. ${offer.min_order_amount} required for this coupon`,
        });
      }
      discountAmount = calculateCouponDiscount(offer, eligibleSubtotal);
    } else {
      if (productId !== undefined && productId !== null && productId !== "") {
        if (!isValidObjectId(String(productId))) {
          return res.status(400).json({ message: "Invalid product ID" });
        }
        const offerProdId = offer.product?._id
          ? offer.product._id.toString()
          : offer.product
            ? String(offer.product)
            : null;
        const offerCatId = offer.category?._id
          ? offer.category._id.toString()
          : offer.category
            ? String(offer.category)
            : null;

        if (offerProdId && offerProdId !== String(productId)) {
          return res
            .status(400)
            .json({ message: "This coupon is not applicable to this product" });
        }
        if (offerCatId && !offerProdId) {
          const prod = await Product.findById(productId).select("category").lean();
          const prodCatId = prod?.category?._id
            ? prod.category._id.toString()
            : prod?.category
              ? String(prod.category)
              : null;
          if (!prod || prodCatId !== offerCatId) {
            return res
              .status(400)
              .json({ message: "This coupon is not applicable to this product category" });
          }
        }
      } else if (offer.product || offer.category) {
        // Scoped coupon cannot be blindly validated without product context when productId omitted unless cart matches on checkout
      }

      if (amount !== undefined && amount !== null && amount !== "") {
        const orderAmt = Number(amount);
        if (!Number.isFinite(orderAmt) || orderAmt < 0) {
          return res.status(400).json({ message: "Invalid order amount" });
        }
        if (offer.min_order_amount && orderAmt < offer.min_order_amount) {
          return res.status(400).json({
            message: `Minimum amount Rs. ${offer.min_order_amount} required for this coupon`,
          });
        }
        eligibleSubtotal = orderAmt;
        discountAmount = calculateCouponDiscount(offer, orderAmt);
      }
    }

    return res.json({
      success: true,
      message: "Coupon is valid",
      discountAmount,
      ...(eligibleSubtotal !== null ? { eligibleSubtotal } : {}),
      offer: formatOfferWithAvailability(offer),
    });
  } catch (error) {
    return handleControllerError(res, error, "Validate Offer Error");
  }
};
