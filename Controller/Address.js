import Address from "../Models/Address.js";
import User from "../Models/User.js";
import {
  isValidObjectId,
  escapeRegex,
  parsePagination,
  handleControllerError,
} from "../Utils/validation.js";

// -------------------- CREATE ADDRESS --------------------
export const createAddress = async (req, res) => {
  try {
    const { user_id, street, city, state, pincode, country, phone, is_default } =
      req.body || {};

    const callerRole = (req.user.role || "").toLowerCase();
    const isAdmin = callerRole === "admin" || callerRole === "super admin";

    const targetUserId =
      isAdmin && isValidObjectId(String(user_id || ""))
        ? String(user_id)
        : req.user.id.toString();

    if (!isAdmin && user_id && req.user.id.toString() !== String(user_id)) {
      return res
        .status(403)
        .json({ message: "Users can only create their own addresses" });
    }

    const user = await User.findById(targetUserId);
    if (!user) return res.status(404).json({ message: "User not found" });

    if (is_default) {
      await Address.updateMany({ user_id: targetUserId }, { is_default: false });
    }

    const address = await Address.create({
      user_id: targetUserId,
      street,
      city,
      state,
      pincode,
      country,
      phone,
      is_default: Boolean(is_default),
    });

    res.status(201).json({ message: "Address created successfully", address });
  } catch (error) {
    return handleControllerError(res, error, "Create Address Error");
  }
};

// -------------------- GET ALL ADDRESSES --------------------
export const getAllAddresses = async (req, res) => {
  try {
    const { search } = req.query;
    const callerRole = (req.user.role || "").toLowerCase();
    if (!["admin", "super admin"].includes(callerRole)) {
      return res.status(403).json({ message: "Access denied" });
    }

    const { page, limit, skip } = parsePagination(req.query, {
      defaultLimit: 20,
      maxLimit: 200,
    });

    const query = {};
    if (typeof search === "string" && search.trim()) {
      const regex = { $regex: escapeRegex(search.trim()), $options: "i" };
      query.$or = [
        { street: regex },
        { city: regex },
        { state: regex },
        { country: regex },
        { pincode: regex },
        { phone: regex },
      ];
    }

    const [total, addresses] = await Promise.all([
      Address.countDocuments(query),
      Address.find(query)
        .populate("user_id", "firstName lastName email")
        .skip(skip)
        .limit(limit)
        .lean(),
    ]);

    res.json({
      success: true,
      total,
      page,
      pages: Math.max(1, Math.ceil(total / limit)),
      data: addresses,
    });
  } catch (error) {
    return handleControllerError(res, error, "Get All Addresses Error");
  }
};

// -------------------- GET USER ADDRESSES --------------------
export const getUserAddresses = async (req, res) => {
  try {
    const userId = req.params.userId;
    if (!isValidObjectId(userId)) {
      return res.status(400).json({ message: "Invalid user ID" });
    }

    const callerRole = (req.user.role || "").toLowerCase();
    if (!["admin", "super admin"].includes(callerRole) && req.user.id.toString() !== userId) {
      return res.status(403).json({ message: "Access denied" });
    }

    const { search } = req.query;
    const { page, limit, skip } = parsePagination(req.query, {
      defaultLimit: 50,
      maxLimit: 200,
    });

    const query = { user_id: userId };
    if (typeof search === "string" && search.trim()) {
      const regex = { $regex: escapeRegex(search.trim()), $options: "i" };
      query.$or = [
        { street: regex },
        { city: regex },
        { state: regex },
        { country: regex },
        { pincode: regex },
        { phone: regex },
      ];
    }

    const [total, addresses] = await Promise.all([
      Address.countDocuments(query),
      Address.find(query).skip(skip).limit(limit).lean(),
    ]);

    res.json({
      success: true,
      total,
      page,
      pages: Math.max(1, Math.ceil(total / limit)),
      data: addresses,
    });
  } catch (error) {
    return handleControllerError(res, error, "Get User Addresses Error");
  }
};

// -------------------- UPDATE ADDRESS --------------------
export const updateAddress = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: "Invalid address ID" });
    }

    const { street, city, state, pincode, country, phone, is_default } = req.body || {};
    const address = await Address.findById(req.params.id);

    if (!address) return res.status(404).json({ message: "Address not found" });

    const callerRole = (req.user.role || "").toLowerCase();
    if (
      !["admin", "super admin"].includes(callerRole) &&
      req.user.id.toString() !== address.user_id.toString()
    ) {
      return res.status(403).json({ message: "Access denied" });
    }

    if (is_default) {
      await Address.updateMany({ user_id: address.user_id }, { is_default: false });
    }

    if (street !== undefined) address.street = street;
    if (city !== undefined) address.city = city;
    if (state !== undefined) address.state = state;
    if (pincode !== undefined) address.pincode = pincode;
    if (country !== undefined) address.country = country;
    if (phone !== undefined) address.phone = phone;
    if (is_default !== undefined) address.is_default = Boolean(is_default);

    await address.save();

    res.json({ message: "Address updated successfully", address });
  } catch (error) {
    return handleControllerError(res, error, "Update Address Error");
  }
};

// -------------------- DELETE ADDRESS --------------------
export const deleteAddress = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: "Invalid address ID" });
    }

    const address = await Address.findById(req.params.id);
    if (!address) return res.status(404).json({ message: "Address not found" });

    const callerRole = (req.user.role || "").toLowerCase();
    if (
      !["admin", "super admin"].includes(callerRole) &&
      req.user.id.toString() !== address.user_id.toString()
    ) {
      return res.status(403).json({ message: "Access denied" });
    }

    await Address.deleteOne({ _id: req.params.id });
    res.json({ message: "Address deleted successfully" });
  } catch (error) {
    return handleControllerError(res, error, "Delete Address Error");
  }
};
