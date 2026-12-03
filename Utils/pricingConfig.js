/**
 * Business pricing & reservation configuration.
 * All rates default to the existing application behavior (0% tax, free shipping, 15m reservation)
 * and can be overridden via environment variables without code edits.
 */
export const getPricingConfig = () => {
  const taxEnabled = String(process.env.TAX_ENABLED || "false").toLowerCase() === "true";
  const defaultTaxRate = Math.max(0, Number(process.env.DEFAULT_TAX_RATE || 0)) || 0;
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
    freeShippingThreshold,
    defaultShippingFee,
    reservationMinutes,
    restockOnPhysicalReturnRefund,
  };
};

export const calculateOrderCharges = (discountedSubtotal) => {
  const cfg = getPricingConfig();
  const base = Math.max(0, Number(discountedSubtotal) || 0);

  const taxAmount = cfg.taxEnabled
    ? Number(((base * cfg.defaultTaxRate) / 100).toFixed(2))
    : 0;

  let shippingAmount = 0;
  if (cfg.defaultShippingFee > 0) {
    if (cfg.freeShippingThreshold <= 0 || base < cfg.freeShippingThreshold) {
      shippingAmount = Number(cfg.defaultShippingFee.toFixed(2));
    }
  }

  return {
    tax_amount: taxAmount,
    shipping_amount: shippingAmount,
    total_amount: Number((base + taxAmount + shippingAmount).toFixed(2)),
  };
};
