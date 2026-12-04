import StoreSettings from "../Models/StoreSettings.js";

/**
 * Business pricing & reservation configuration.
 * All rates default to the existing application behavior (0% tax, free shipping, 15m reservation)
 * and can be overridden via database StoreSettings (preferred) or environment variables.
 */
export const getPricingConfig = () => {
  const taxEnabled = String(process.env.TAX_ENABLED || "false").toLowerCase() === "true";
  const defaultTaxRate = Math.max(0, Math.min(100, Number(process.env.DEFAULT_TAX_RATE || 0))) || 0;
  const freeShippingThreshold =
    Math.max(0, Number(process.env.FREE_SHIPPING_THRESHOLD || 0)) || 0;
  const defaultShippingFee =
    Math.max(0, Number(process.env.DEFAULT_SHIPPING_FEE || 0)) || 0;
  const reservationMinutes = Math.max(
    1,
    Number(process.env.ORDER_RESERVATION_MINUTES || 15) || 15
  );
  const restockOnPhysicalReturnRefund =
    String(process.env.RETURN_INVENTORY_RESTOCK_ON_REFUND || "false").toLowerCase() === "true";

  return {
    taxEnabled,
    defaultTaxRate,
    taxRate: defaultTaxRate,
    freeShippingThreshold,
    defaultShippingFee,
    shippingFee: defaultShippingFee,
    reservationMinutes,
    orderReservationMinutes: reservationMinutes,
    restockOnPhysicalReturnRefund,
    returnInventoryRestockOnRefund: restockOnPhysicalReturnRefund,
  };
};

/**
 * Load active StoreSettings from MongoDB, safely falling back to env defaults on missing/error.
 */
export const getActivePricingSettings = async () => {
  const envDefaults = getPricingConfig();
  const fallback = {
    taxEnabled: envDefaults.taxEnabled,
    taxRate: envDefaults.defaultTaxRate,
    shippingFee: envDefaults.defaultShippingFee,
    freeShippingThreshold: envDefaults.freeShippingThreshold,
  };

  try {
    const doc = await StoreSettings.findOne({ key: "pricing" }).lean();
    if (!doc) return fallback;

    const taxRate = Number(doc.taxRate);
    const shippingFee = Number(doc.shippingFee);
    const freeShippingThreshold = Number(doc.freeShippingThreshold);

    return {
      taxEnabled: typeof doc.taxEnabled === "boolean" ? doc.taxEnabled : fallback.taxEnabled,
      taxRate: Number.isFinite(taxRate) && taxRate >= 0 && taxRate <= 100 ? taxRate : fallback.taxRate,
      shippingFee: Number.isFinite(shippingFee) && shippingFee >= 0 ? shippingFee : fallback.shippingFee,
      freeShippingThreshold:
        Number.isFinite(freeShippingThreshold) && freeShippingThreshold >= 0
          ? freeShippingThreshold
          : fallback.freeShippingThreshold,
    };
  } catch {
    return fallback;
  }
};

/**
 * Authoritative single coupon discount calculator shared across coupon validation and order checkout.
 */
export const calculateCouponDiscount = (offer, eligibleAmount) => {
  const base = Math.max(0, Number(eligibleAmount) || 0);
  if (!offer || base <= 0) return 0;

  const val = Math.max(0, Number(offer.discount_value) || 0);
  const raw =
    offer.discount_type === "flat"
      ? Math.min(val, base)
      : Math.min((base * val) / 100, base);

  return Number(Math.max(0, raw).toFixed(2));
};

/**
 * Authoritative single tax + shipping + final total calculator.
 */
export const calculateOrderCharges = (discountedSubtotal, settingsOverride = null) => {
  const cfg = settingsOverride || getPricingConfig();
  const base = Math.max(0, Number(discountedSubtotal) || 0);

  const taxEnabled = Boolean(cfg.taxEnabled);
  const taxRate = Math.max(0, Math.min(100, Number(cfg.taxRate ?? cfg.defaultTaxRate ?? 0) || 0));
  const shippingFee = Math.max(0, Number(cfg.shippingFee ?? cfg.defaultShippingFee ?? 0) || 0);
  const freeThreshold = Math.max(0, Number(cfg.freeShippingThreshold ?? 0) || 0);

  const taxAmount = taxEnabled
    ? Number(((base * taxRate) / 100).toFixed(2))
    : 0;

  let shippingAmount = 0;
  if (shippingFee > 0) {
    if (freeThreshold <= 0 || base < freeThreshold) {
      shippingAmount = Number(shippingFee.toFixed(2));
    }
  }

  return {
    tax_amount: taxAmount,
    shipping_amount: shippingAmount,
    total_amount: Number((base + taxAmount + shippingAmount).toFixed(2)),
  };
};
