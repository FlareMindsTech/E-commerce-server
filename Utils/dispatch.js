import { DISPATCH_TYPES } from "../Models/dispatchSchema.js";

const MAX_DELIVERY_DAYS = 365;
const isBlank = (value) => value === undefined || value === null || value === "";

// "2027-01-02", or the same day as the API returns it. Anything with another time of day is refused, not shifted.
const parseCalendarDay = (value) => {
  const match = /^(\d{4}-\d{2}-\d{2})(T00:00:00(\.000)?Z)?$/.exec(String(value).trim());
  if (!match) return null;
  const date = new Date(`${match[1]}T00:00:00.000Z`);
  const isRealDay = !Number.isNaN(date.getTime()) && date.toISOString().startsWith(match[1]);
  return isRealDay ? date : null;
};

const parseDays = (value) => {
  const days = typeof value === "string" ? Number(value.trim() || NaN) : value;
  return Number.isInteger(days) && days >= 0 && days <= MAX_DELIVERY_DAYS ? days : null;
};

/**
 * Dispatch details from a product request body: an object, or the same as JSON text (multipart forms).
 * undefined means "leave as is". When disabled, only { enabled: false } is kept.
 */
export const parseDispatchInput = (raw) => {
  if (raw === undefined) return { provided: false };
  const fail = (error) => ({ provided: true, error });

  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return fail("Invalid dispatch information format");
    }
  }
  if (value === null) return { provided: true, dispatch: { enabled: false } };
  if (typeof value !== "object" || Array.isArray(value)) {
    return fail("Invalid dispatch information format");
  }
  if (typeof value.enabled !== "boolean") return fail("Dispatch enabled must be true or false");
  if (!value.enabled) return { provided: true, dispatch: { enabled: false } };

  if (!DISPATCH_TYPES.includes(value.type)) return fail("Please choose a valid dispatch type");
  const dispatch = { enabled: true, type: value.type };

  if (!isBlank(value.dispatchDate)) {
    dispatch.dispatchDate = parseCalendarDay(value.dispatchDate);
    if (!dispatch.dispatchDate) return fail("Dispatch date must be a valid date (YYYY-MM-DD)");
  } else if (value.type !== "READY_TO_SHIP") {
    return fail("Dispatch date is required for this dispatch type");
  }

  const hasMin = !isBlank(value.minDeliveryDays);
  const hasMax = !isBlank(value.maxDeliveryDays);
  if (hasMin !== hasMax) return fail("Enter both minimum and maximum delivery days, or leave both empty");
  if (hasMin) {
    const min = parseDays(value.minDeliveryDays);
    const max = parseDays(value.maxDeliveryDays);
    if (min === null || max === null) {
      return fail(`Delivery days must be whole numbers from 0 to ${MAX_DELIVERY_DAYS}`);
    }
    if (max < min) return fail("Maximum delivery days cannot be less than minimum delivery days");
    dispatch.minDeliveryDays = min;
    dispatch.maxDeliveryDays = max;
  }
  return { provided: true, dispatch };
};

// Copy for an order item, so later product changes do not alter past orders
export const snapshotDispatch = (dispatch) => {
  if (dispatch?.enabled !== true) return { enabled: false };
  const { type, dispatchDate, minDeliveryDays, maxDeliveryDays } = dispatch;
  return { enabled: true, type, dispatchDate, minDeliveryDays, maxDeliveryDays };
};
