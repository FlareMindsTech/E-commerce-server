import CartItem from "../Models/CartItem.js";
import Product from "../Models/Product.js";
import { ShippingError } from "../Services/shipping/shippingUtils.js";
import { hasAdminPermission } from "../Utils/adminPermissions.js";
import { buildPriceSummary, priceCart } from "../Utils/cartPricing.js";
import { getActivePricingSettings } from "../Utils/pricingConfig.js";
import {
  asNonEmptyString,
  handleControllerError,
  isValidObjectId,
  resolveVariantOption,
} from "../Utils/validation.js";

// All sizes of a variant share one stock number, so count every cart line of that variant
const quantityInOtherLines = async (userId, variant, exceptId = null) => {
  const lines = await CartItem.find({ user: userId, variant });
  return lines
    .filter((line) => String(line._id) !== String(exceptId || ""))
    .reduce((sum, line) => sum + line.quantity, 0);
};

const getCartData = async (userId) => {
  const items = await CartItem.find({ user: userId })
    .populate("product", "name images variants status dispatch");

  const enrichedItems = items.map((item) => {
    const itemObj = item.toObject();

    const matchingVariant = itemObj.product?.variants?.find(
      (v) => String(v._id) === String(item.variant)
    );
    // Lines saved before sizes were stored have none: leave it empty so the customer is asked, never guessed for
    itemObj.selectedSize =
      item.size || resolveVariantOption(matchingVariant?.size, null) || "";
    itemObj.selectedColor =
      item.color || matchingVariant?.color?.[0] || matchingVariant?.colorName || "";

    return itemObj;
  });

  const totalAmount = enrichedItems.reduce((acc, item) => acc + item.subtotal, 0);
  return { items: enrichedItems, totalAmount };
};

// Add item to cart
export const addItem = async (req, res) => {
  try {
    const { product, variant, quantity } = req.body || {};
    const userId = req.user.id;

    if (!isValidObjectId(String(product || "")) || !isValidObjectId(String(variant || ""))) {
      return res
        .status(400)
        .json({ success: false, message: "Valid product and variant IDs are required" });
    }

    const qty = Number(quantity);
    if (!Number.isInteger(qty) || qty < 1 || qty > 100) {
      return res
        .status(400)
        .json({ success: false, message: "Quantity must be a positive integer" });
    }

    const productDoc = await Product.findById(product);
    if (!productDoc) {
      return res.status(404).json({ success: false, message: "Product not found" });
    }
    if (productDoc.status !== "Available") {
      return res.status(400).json({ success: false, message: "Product is not available" });
    }

    const variantObj = productDoc.variants.id(variant);
    if (!variantObj) {
      return res.status(404).json({ success: false, message: "Variant not found" });
    }

    const requestedSize = asNonEmptyString(req.body?.size || req.body?.selectedSize);
    const size = resolveVariantOption(variantObj.size, requestedSize);
    if (variantObj.size?.length > 0 && !size) {
      return res.status(400).json({
        success: false,
        code: "SIZE_REQUIRED",
        message: requestedSize
          ? `Size "${requestedSize}" is not available for this product`
          : "Please choose a size",
      });
    }
    const requestedColor = asNonEmptyString(req.body?.color || req.body?.selectedColor);
    const color =
      resolveVariantOption(variantObj.color, requestedColor) ||
      variantObj.color?.[0] ||
      variantObj.colorName ||
      "";

    const price = Number(variantObj.price);
    // A line saved before sizes were stored is taken over by the first size chosen for it
    let cartItem =
      (await CartItem.findOne({ user: userId, product, variant, size, color })) ||
      (await CartItem.findOne({ user: userId, product, variant, size: { $in: ["", null] } }));
    const isSizeForOldLine = Boolean(cartItem) && Boolean(size) && !cartItem.size;
    let desiredQty = qty;
    if (cartItem) {
      desiredQty = isSizeForOldLine ? Math.max(cartItem.quantity, qty) : cartItem.quantity + qty;
    }
    const otherLines = await quantityInOtherLines(userId, variant, cartItem?._id);

    if (desiredQty + otherLines > variantObj.stock) {
      return res.status(400).json({
        success: false,
        message: `Only ${variantObj.stock} item(s) available in stock`,
      });
    }

    if (cartItem) {
      cartItem.size = size || "";
      cartItem.color = color;
      cartItem.quantity = desiredQty;
      cartItem.price = price;
      cartItem.subtotal = desiredQty * price;
    } else {
      cartItem = new CartItem({
        user: userId,
        product,
        variant,
        size: size || "",
        color,
        quantity: desiredQty,
        price,
        subtotal: desiredQty * price,
      });
    }

    await cartItem.save();
    const cartData = await getCartData(userId);
    res.status(200).json({ success: true, cart: cartData });
  } catch (error) {
    return handleControllerError(res, error, "Add Cart Item Error");
  }
};

// Update quantity
export const updateQuantity = async (req, res) => {
  try {
    const { itemId, quantity } = req.body || {};
    const userId = req.user.id;

    if (!isValidObjectId(String(itemId || ""))) {
      return res.status(400).json({ success: false, message: "Valid itemId is required" });
    }

    const qty = Number(quantity);
    if (!Number.isInteger(qty) || qty < 1 || qty > 100) {
      return res
        .status(400)
        .json({ success: false, message: "Quantity must be a positive integer" });
    }

    const cartItem = await CartItem.findOne({ _id: itemId, user: userId });
    if (!cartItem) {
      return res.status(404).json({ success: false, message: "Cart item not found" });
    }

    const productDoc = await Product.findById(cartItem.product);
    const variantObj = productDoc?.variants?.id(cartItem.variant);
    const otherLines = await quantityInOtherLines(userId, cartItem.variant, cartItem._id);
    if (!variantObj || qty + otherLines > variantObj.stock) {
      return res.status(400).json({
        success: false,
        message: `Only ${variantObj?.stock ?? 0} item(s) available in stock`,
      });
    }

    cartItem.quantity = qty;
    cartItem.price = Number(variantObj.price);
    cartItem.subtotal = qty * cartItem.price;

    await cartItem.save();
    const cartData = await getCartData(userId);
    res.status(200).json({ success: true, cart: cartData });
  } catch (error) {
    return handleControllerError(res, error, "Update Cart Quantity Error");
  }
};

// Remove item
export const removeItem = async (req, res) => {
  try {
    const { itemId } = req.params;
    const userId = req.user.id;

    if (!isValidObjectId(itemId)) {
      return res.status(400).json({ success: false, message: "Invalid cart item ID" });
    }

    const deleted = await CartItem.findOneAndDelete({ _id: itemId, user: userId });
    if (!deleted) {
      return res.status(404).json({ success: false, message: "Cart item not found" });
    }

    const cartData = await getCartData(userId);
    res.status(200).json({ success: true, message: "Item removed", cart: cartData });
  } catch (error) {
    return handleControllerError(res, error, "Remove Cart Item Error");
  }
};

// Get current user's cart
export const getCart = async (req, res) => {
  try {
    const cartData = await getCartData(req.user.id);
    res.status(200).json({ success: true, cart: cartData });
  } catch (error) {
    return handleControllerError(res, error, "Get Cart Error");
  }
};

// Totals and free shipping progress for the items shown in the cart (guests keep theirs in the browser)
export const getCartSummary = async (req, res) => {
  try {
    const [cart, settings] = await Promise.all([
      priceCart(req.body || {}, { checkStock: false }),
      getActivePricingSettings(),
    ]);
    res.status(200).json({ success: true, data: await buildPriceSummary({ cart, settings }) });
  } catch (error) {
    if (error instanceof ShippingError) {
      return res
        .status(error.statusCode)
        .json({ success: false, message: error.message, code: error.code });
    }
    return handleControllerError(res, error, "Cart Summary Error");
  }
};

// Get cart by userId (admin or self)
export const getUserCart = async (req, res) => {
  try {
    const { userId } = req.params;
    if (!isValidObjectId(userId)) {
      return res.status(400).json({ success: false, message: "Invalid user ID" });
    }

    if (
      req.user.id.toString() !== userId &&
      !hasAdminPermission(req.user, "users", "billing")
    ) {
      return res.status(403).json({ success: false, message: "Forbidden" });
    }

    const cartData = await getCartData(userId);
    res.status(200).json({ success: true, cart: cartData });
  } catch (error) {
    return handleControllerError(res, error, "Get User Cart Error");
  }
};
