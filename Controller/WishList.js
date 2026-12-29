import Wishlist from "../Models/WishList.js";
import Product from "../Models/Product.js";
import {
  isValidObjectId,
  parsePagination,
  handleControllerError,
} from "../Utils/validation.js";

// Add to Wishlist
export const addToWishlist = async (req, res) => {
  const userId = req.user.id;
  const { product } = req.body || {};

  try {
    if (!isValidObjectId(String(product || ""))) {
      return res.status(400).json({ message: "Valid product ID is required" });
    }

    const foundProduct = await Product.findById(product);
    if (!foundProduct) return res.status(404).json({ message: "Product not found" });

    const exists = await Wishlist.findOne({ user: userId, product });
    if (exists) return res.status(400).json({ message: "Product already in wishlist" });

    const wishlistItem = new Wishlist({ user: userId, product });
    await wishlistItem.save();

    res.status(201).json({ message: "Product added to wishlist", wishlistItem });
  } catch (error) {
    return handleControllerError(res, error, "Add Wishlist Error");
  }
};

// Get all wishlist items of the logged-in user (bounded to max 200 items, preserving array response)
export const getWishlist = async (req, res) => {
  try {
    const { limit, skip } = parsePagination(req.query, {
      defaultLimit: 200,
      maxLimit: 200,
    });
    const wishlist = await Wishlist.find({ user: req.user.id })
      .populate("product")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit);
    // Deleted products can no longer be opened or bought
    res
      .status(200)
      .json(wishlist.filter((item) => item.product && item.product.isActive !== false));
  } catch (error) {
    return handleControllerError(res, error, "Get Wishlist Error");
  }
};

// Remove a wishlist item (owner only)
export const removeFromWishlist = async (req, res) => {
  const { id } = req.params;
  const userId = req.user.id;

  try {
    if (!isValidObjectId(id)) {
      return res.status(400).json({ message: "Invalid wishlist item ID" });
    }

    const wishlistItem = await Wishlist.findById(id);
    if (!wishlistItem) {
      return res.status(404).json({ message: "Wishlist item not found" });
    }

    if (wishlistItem.user.toString() !== userId.toString()) {
      return res.status(403).json({ message: "Access denied" });
    }

    await Wishlist.findByIdAndDelete(id);
    res.status(200).json({ message: "Wishlist item removed" });
  } catch (error) {
    return handleControllerError(res, error, "Remove Wishlist Error");
  }
};
