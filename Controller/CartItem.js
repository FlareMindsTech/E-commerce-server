import CartItem from "../Models/CartItem.js";
import Product from "../Models/Product.js";
import { isValidObjectId, handleControllerError } from "../Utils/validation.js";

const getCartData = async (userId) => {
  const items = await CartItem.find({ user: userId })
    .populate("product", "name images variants status")
    .populate("variant", "color size price sku");

  const enrichedItems = items.map((item) => {
    const itemObj = item.toObject();

    if (itemObj.variant) {
      const variantData = itemObj.variant;
      itemObj.selectedColor = Array.isArray(variantData.color)
        ? variantData.color[0]
        : variantData.color;
      itemObj.selectedSize = Array.isArray(variantData.size)
        ? variantData.size[0]
        : variantData.size;
    } else if (itemObj.product && itemObj.product.variants) {
      const matchingVariant = itemObj.product.variants.find(
        (v) => v._id.toString() === item.variant.toString()
      );
      if (matchingVariant) {
        itemObj.selectedColor = Array.isArray(matchingVariant.color)
          ? matchingVariant.color[0]
          : matchingVariant.color;
        itemObj.selectedSize = Array.isArray(matchingVariant.size)
          ? matchingVariant.size[0]
          : matchingVariant.size;
      }
    }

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

    const price = Number(variantObj.price);
    let cartItem = await CartItem.findOne({ user: userId, product, variant });
    const desiredQty = cartItem ? cartItem.quantity + qty : qty;

    if (desiredQty > variantObj.stock) {
      return res.status(400).json({
        success: false,
        message: `Only ${variantObj.stock} item(s) available in stock`,
      });
    }

    if (cartItem) {
      cartItem.quantity = desiredQty;
      cartItem.price = price;
      cartItem.subtotal = desiredQty * price;
    } else {
      cartItem = new CartItem({
        user: userId,
        product,
        variant,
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
    if (!variantObj || qty > variantObj.stock) {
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

// Get cart by userId (admin or self)
export const getUserCart = async (req, res) => {
  try {
    const { userId } = req.params;
    if (!isValidObjectId(userId)) {
      return res.status(400).json({ success: false, message: "Invalid user ID" });
    }

    const callerRole = (req.user.role || "").toLowerCase();
    if (
      req.user.id.toString() !== userId &&
      !["admin", "super admin"].includes(callerRole)
    ) {
      return res.status(403).json({ success: false, message: "Forbidden" });
    }

    const cartData = await getCartData(userId);
    res.status(200).json({ success: true, cart: cartData });
  } catch (error) {
    return handleControllerError(res, error, "Get User Cart Error");
  }
};
