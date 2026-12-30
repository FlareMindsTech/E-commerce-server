import Offer from "../Models/Offer.js";
import Product from "../Models/Product.js";
import TaxRule from "../Models/TaxRule.js";
import { ShippingError } from "../Services/shipping/shippingUtils.js";
import {
  allocateCouponDiscountAcrossLines,
  calculateCouponDiscount,
  calculateEligibleSubtotal,
  calculateOrderCharges,
  evaluateFreeShipping,
  isDynamicShippingActive,
  roundCurrency,
} from "./pricingConfig.js";
import { asNonEmptyString, escapeRegex, isValidObjectId, resolveVariantOption } from "./validation.js";

const reject = (statusCode, message, code) => {
  throw new ShippingError(statusCode, message, code);
};

const FORBIDDEN_FIELDS = [
  "shippingAmount",
  "shipping_amount",
  "price",
  "subtotal",
  "discountAmount",
  "couponDiscount",
  "totalAmount",
  "total_amount",
];

const findVariantOnProduct = (prod, { variantId, color, size }) => {
  const variants = prod?.variants || [];
  if (variants.length === 0) return null;
  if (variantId && isValidObjectId(String(variantId))) {
    const byId = variants.find((v) => String(v._id) === String(variantId));
    if (byId) return byId;
  }
  if (color || size) {
    return (
      variants.find((v) => {
        const colors = Array.isArray(v.color) ? v.color : [v.color].filter(Boolean);
        const sizes = Array.isArray(v.size) ? v.size : [v.size].filter(Boolean);
        const cOk = !color || colors.some((c) => c.toLowerCase() === String(color).toLowerCase());
        const sOk = !size || sizes.some((s) => s.toLowerCase() === String(size).toLowerCase());
        return cOk && sOk;
      }) || null
    );
  }
  return variants.length === 1 ? variants[0] : null;
};

const findUsableOffer = (code) =>
  Offer.findOne({
    couponcode: { $regex: `^${escapeRegex(code)}$`, $options: "i" },
    isActive: { $ne: false },
    expiry_date: { $gt: new Date() },
  }).lean();

/**
 * Prices the items a customer has in the cart from database prices and coupons.
 * Read only: reserves no stock and uses up no coupon. Never trusts an amount sent by the client.
 */
export const priceCart = async (body = {}, { checkStock = true } = {}) => {
  const rawItems = body.items;
  const hasAmount = (value) => FORBIDDEN_FIELDS.some((k) => value[k] !== undefined);
  if (
    hasAmount(body) ||
    (Array.isArray(rawItems) && rawItems.some((it) => it && typeof it === "object" && hasAmount(it)))
  ) {
    reject(
      400,
      "Shipping quote requests cannot specify client price, discount, or shipping amounts",
      "CLIENT_PRICING_FORBIDDEN"
    );
  }
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    reject(400, "Cart items are required for shipping calculation", "ITEMS_REQUIRED");
  }
  if (rawItems.length > 100) {
    reject(400, "Too many line items in a single order", "TOO_MANY_ITEMS");
  }

  const entries = rawItems.map((entry) => {
    const productId = String(entry?.productId || entry?.product || "");
    const quantity = Number(entry?.quantity);
    if (!isValidObjectId(productId)) {
      reject(400, "Each cart item requires a valid productId", "INVALID_PRODUCT_ID");
    }
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 1000) {
      reject(400, "Each item quantity must be an integer between 1 and 1000", "INVALID_QUANTITY");
    }
    return {
      productId,
      quantity,
      variantId: entry?.variantId || entry?.variant,
      color: asNonEmptyString(entry?.color),
      size: asNonEmptyString(entry?.size),
      couponCode: asNonEmptyString(entry?.couponCode || entry?.appliedCoupon),
    };
  });

  const products = await Product.find({
    _id: { $in: [...new Set(entries.map((e) => e.productId))] },
    isActive: { $ne: false },
  }).lean();
  const productsById = new Map(products.map((p) => [String(p._id), p]));

  let lines = entries.map((entry) => {
    const prod = productsById.get(entry.productId);
    if (!prod || prod.status !== "Available") {
      reject(400, "Product is unavailable", "PRODUCT_UNAVAILABLE");
    }
    const variant = findVariantOnProduct(prod, entry);
    if (!variant) {
      reject(400, `Invalid variant selected for "${prod.name}"`, "INVALID_VARIANT");
    }
    if (checkStock && Number(variant.stock || 0) < entry.quantity) {
      reject(409, `Insufficient stock for "${prod.name}"`, "INSUFFICIENT_STOCK");
    }
    const sizes = [].concat(variant.size || []).filter(Boolean);
    return {
      productId: String(prod._id),
      productCategory: prod.category ? String(prod.category) : null,
      productName: prod.name,
      taxRuleId: prod.taxRuleId ? String(prod.taxRuleId) : null,
      variantId: String(variant._id),
      // Filled in the way checkout does, so the quote still matches the cart when the order is placed
      color: entry.color || [].concat(variant.color || [])[0] || "",
      size: resolveVariantOption(sizes, entry.size) || entry.size || "",
      quantity: entry.quantity,
      unitPrice: Number(variant.price || 0),
      shipping: prod.shipping || {},
      requestedCouponCode: entry.couponCode || null,
    };
  });

  const subtotal = roundCurrency(lines.reduce((sum, l) => sum + l.unitPrice * l.quantity, 0));

  // One group per coupon: the whole cart for an order coupon, else the lines carrying the code
  const orderCoupon = asNonEmptyString(body.couponCode);
  const groups = new Map();
  if (orderCoupon) {
    groups.set(orderCoupon, lines.map((_, idx) => idx));
  } else {
    lines.forEach((line, idx) => {
      const key = line.requestedCouponCode?.toLowerCase();
      if (key) groups.set(key, [...(groups.get(key) || []), idx]);
    });
  }

  let discount = 0;
  for (const [code, indices] of groups) {
    const offer = await findUsableOffer(code);
    if (!offer) continue;
    const { eligibleIndices, eligibleSubtotal } = calculateEligibleSubtotal(
      indices.map((idx) => lines[idx]),
      offer
    );
    // Checkout refuses an item coupon on an item it does not cover
    if (!orderCoupon && eligibleIndices.length !== indices.length) continue;
    if (offer.min_order_amount && eligibleSubtotal < offer.min_order_amount) continue;
    const groupDiscount = calculateCouponDiscount(offer, eligibleSubtotal);
    lines = allocateCouponDiscountAcrossLines(
      lines,
      eligibleIndices.map((i) => indices[i]),
      groupDiscount
    );
    discount += groupDiscount;
  }
  discount = roundCurrency(Math.min(discount, subtotal));

  return {
    lines,
    subtotal,
    discount,
    discountedSubtotal: roundCurrency(subtotal - discount),
  };
};

/** Tax, shipping and total for priced lines. Shared by the cart, the shipping quote and order creation. */
export const calculateCartCharges = async ({
  lines,
  subtotal,
  discountedSubtotal,
  shippingAmount,
  settings,
  now = new Date(),
}) => {
  const ruleIds = [...new Set(lines.map((l) => l.taxRuleId).filter(Boolean))];
  const rules = ruleIds.length > 0 ? await TaxRule.find({ _id: { $in: ruleIds } }).lean() : [];
  const rulesById = new Map((rules || []).map((rule) => [String(rule._id), rule]));

  return calculateOrderCharges(
    {
      lines: lines.map((l) => ({
        ...l,
        productTaxRuleId: l.taxRuleId || null,
        taxRule: l.taxRuleId ? rulesById.get(String(l.taxRuleId)) || null : null,
      })),
      subtotal,
      discountedSubtotal,
      dynamicShippingAmount: shippingAmount,
      taxRulesById: rulesById,
      now,
    },
    settings
  );
};

/**
 * The amounts the cart and checkout show.
 * `shipping` is the calculated quote. Without one (no address yet) a dynamic rate stays null.
 */
export const buildPriceSummary = async ({ cart, settings, shipping = null }) => {
  const freeShipping = evaluateFreeShipping({ ...cart, settings });
  const charges = await calculateCartCharges({
    ...cart,
    shippingAmount: shipping?.shippingAmount,
    settings,
  });

  let source = shipping?.source || null;
  if (!shipping && freeShipping.unlocked) source = "FREE";
  else if (!shipping && !isDynamicShippingActive(settings)) source = "FIXED";
  const amount = source ? charges.shipping_amount : null;

  const { eligibleSubtotal, ...freeShippingRest } = freeShipping;
  return {
    subtotal: cart.subtotal,
    discount: cart.discount,
    discountedSubtotal: cart.discountedSubtotal,
    eligibleSubtotal,
    shipping: { amount, isFree: amount === 0, source },
    freeShipping: {
      ...freeShippingRest,
      progressMessage: settings.freeShippingProgressMessage,
      successMessage: settings.freeShippingSuccessMessage,
    },
    taxEnabled: Boolean(settings.taxEnabled),
    tax: charges.tax_amount,
    total: roundCurrency(cart.discountedSubtotal + charges.tax_amount + (amount || 0)),
  };
};
