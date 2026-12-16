import { logger } from "../../Utils/logger.js";
import {
  getShiprocketBaseUrl,
  getShiprocketToken,
  resetShiprocketToken,
} from "./ShiprocketAuth.js";
import { SHIPPING_ERROR_CODES, ShippingError } from "./shippingUtils.js";

const DEFAULT_TIMEOUT_MS = Number(process.env.SHIPROCKET_TIMEOUT_MS || 10000);
let httpClientOverrideForTests = null;

export const setShiprocketHttpClientForTests = (fn) => {
  httpClientOverrideForTests = fn || null;
};

const buildQuery = (params = {}) => {
  const search = new URLSearchParams();
  Object.entries(params).forEach(([k, v]) => {
    if (v !== undefined && v !== null && v !== "") {
      search.append(k, String(v));
    }
  });
  const str = search.toString();
  return str ? `?${str}` : "";
};

const shiprocketRequest = async ({
  method = "GET",
  endpoint,
  query = null,
  body = null,
  requestId = null,
  meta = {},
}) => {
  const fetchImpl = httpClientOverrideForTests || globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new ShippingError(
      503,
      "HTTP client unavailable for shipping provider",
      SHIPPING_ERROR_CODES.PROVIDER_UNAVAILABLE
    );
  }

  const url = `${getShiprocketBaseUrl()}${endpoint}${query ? buildQuery(query) : ""}`;
  let retriedAfter401 = false;

  while (true) {
    const token = await getShiprocketToken({
      forceRefresh: retriedAfter401,
      requestId,
    });

    const controller = new AbortController();
    const timeoutHandle = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);

    try {
      const response = await fetchImpl(url, {
        method,
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "User-Agent": "LabelAadvi-Ecommerce/1.0",
          Authorization: `Bearer ${token}`,
        },
        ...(body !== null && method !== "GET" ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });

      const data = await response.json().catch(() => ({}));

      if (response.status === 401 && !retriedAfter401) {
        retriedAfter401 = true;
        resetShiprocketToken();
        logger.warn("shiprocket_401_retry", {
          shippingProvider: "shiprocket",
          requestId,
          endpoint,
          httpStatus: 401,
          ...meta,
        });
        continue;
      }

      if (response.status === 401 || response.status === 403) {
        logger.error("shiprocket_auth_failed", {
          shippingProvider: "shiprocket",
          requestId,
          endpoint,
          httpStatus: response.status,
          errorCode: SHIPPING_ERROR_CODES.AUTH_FAILED,
          ...meta,
        });
        throw new ShippingError(
          503,
          "Shipping provider authentication failed",
          SHIPPING_ERROR_CODES.AUTH_FAILED
        );
      }

      if (!response.ok) {
        logger.error("shiprocket_request_failed", {
          shippingProvider: "shiprocket",
          requestId,
          endpoint,
          httpStatus: response.status,
          errorCode:
            response.status === 429
              ? "SHIPPING_RATE_LIMITED"
              : SHIPPING_ERROR_CODES.PROVIDER_UNAVAILABLE,
          ...meta,
        });

        if (response.status === 429) {
          throw new ShippingError(
            429,
            "Shipping service is busy. Please try again in a moment.",
            SHIPPING_ERROR_CODES.PROVIDER_UNAVAILABLE
          );
        }

        if (response.status === 400 || response.status === 422) {
          throw new ShippingError(
            422,
            data?.message || "Delivery is not available for this pincode.",
            SHIPPING_ERROR_CODES.PINCODE_NOT_SERVICEABLE
          );
        }

        throw new ShippingError(
          503,
          "Shipping service is temporarily unavailable. Please try again.",
          SHIPPING_ERROR_CODES.PROVIDER_UNAVAILABLE
        );
      }

      return data;
    } catch (err) {
      if (err instanceof ShippingError) throw err;

      const isAbort = err?.name === "AbortError";
      logger.error("shiprocket_request_error", {
        shippingProvider: "shiprocket",
        requestId,
        endpoint,
        errorCode: isAbort ? "TIMEOUT" : err?.code || SHIPPING_ERROR_CODES.PROVIDER_UNAVAILABLE,
        ...meta,
      });

      throw new ShippingError(
        503,
        isAbort
          ? "Shipping provider request timed out. Please try again."
          : "Shipping service is temporarily unavailable.",
        SHIPPING_ERROR_CODES.PROVIDER_UNAVAILABLE
      );
    } finally {
      clearTimeout(timeoutHandle);
    }
  }
};

export const checkServiceability = async (
  {
    pickup_postcode,
    delivery_postcode,
    cod = 0,
    weight,
    length,
    breadth,
    height,
    declared_value,
    mode,
  },
  { requestId = null } = {}
) => {
  return shiprocketRequest({
    method: "GET",
    endpoint: "/courier/serviceability/",
    query: {
      pickup_postcode,
      delivery_postcode,
      cod,
      weight,
      length,
      breadth,
      height,
      declared_value,
      mode,
    },
    requestId,
    meta: {
      destinationPincode: String(delivery_postcode || ""),
      weight,
    },
  });
};

export const createCustomOrder = async (payload, { requestId = null } = {}) => {
  return shiprocketRequest({
    method: "POST",
    endpoint: "/orders/create/adhoc",
    body: payload,
    requestId,
    meta: { orderId: payload?.order_id },
  });
};

export const assignAWB = async ({ shipment_id, courier_id }, { requestId = null } = {}) => {
  return shiprocketRequest({
    method: "POST",
    endpoint: "/courier/assign/awb",
    body: { shipment_id, ...(courier_id ? { courier_id } : {}) },
    requestId,
    meta: { shipmentId: shipment_id },
  });
};

export const generateLabel = async ({ shipment_id }, { requestId = null } = {}) => {
  return shiprocketRequest({
    method: "POST",
    endpoint: "/courier/generate/label",
    body: { shipment_id: Array.isArray(shipment_id) ? shipment_id : [shipment_id] },
    requestId,
    meta: { shipmentId: shipment_id },
  });
};

export const trackShipment = async (shipmentId, { requestId = null } = {}) => {
  return shiprocketRequest({
    method: "GET",
    endpoint: `/courier/track/shipment/${encodeURIComponent(String(shipmentId))}`,
    requestId,
    meta: { shipmentId },
  });
};

export const cancelOrders = async (ids = [], { requestId = null } = {}) => {
  return shiprocketRequest({
    method: "POST",
    endpoint: "/orders/cancel",
    body: { ids: Array.isArray(ids) ? ids : [ids] },
    requestId,
  });
};

export const getCourierList = async ({ type = "active", requestId = null } = {}) => {
  return shiprocketRequest({
    method: "GET",
    endpoint: "/courier/courierListWithCounts",
    query: type ? { type } : {},
    requestId,
    meta: { action: "courier_list" },
  });
};
