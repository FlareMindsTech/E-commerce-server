import { logger } from "../../Utils/logger.js";
import { SHIPPING_ERROR_CODES, ShippingError } from "./shippingUtils.js";

const DEFAULT_BASE_URL = "https://apiv2.shiprocket.in/v1/external";
// Shiprocket JWTs remain valid for 10 days (240 hours); keep a 10-minute safety buffer
const TEN_DAYS_MS = 10 * 24 * 60 * 60 * 1000;
const EXPIRY_SAFETY_BUFFER_MS = 10 * 60 * 1000;
const AUTH_TIMEOUT_MS = 10000;

let tokenState = {
  token: null,
  expiresAt: 0,
};

let inFlightLoginPromise = null;
let authFetchOverrideForTests = null;

export const getShiprocketBaseUrl = () =>
  String(process.env.SHIPROCKET_API_BASE_URL || DEFAULT_BASE_URL)
    .trim()
    .replace(/\/+$/, "");

export const hasShiprocketCredentials = () =>
  Boolean(
    String(process.env.SHIPROCKET_API_EMAIL || "").trim() &&
      String(process.env.SHIPROCKET_API_PASSWORD || "").trim()
  );

export const resetShiprocketToken = () => {
  tokenState = { token: null, expiresAt: 0 };
  inFlightLoginPromise = null;
};

export const setShiprocketAuthFetchForTests = (fn) => {
  authFetchOverrideForTests = fn || null;
};

export const setCachedShiprocketTokenForTests = (token, expiresAt) => {
  tokenState = {
    token: token || null,
    expiresAt: Number(expiresAt || 0),
  };
};

export const getCachedShiprocketTokenState = () => ({
  hasToken: Boolean(tokenState.token),
  expiresAt: tokenState.expiresAt || 0,
});

const parseJwtExpiryMs = (jwtToken) => {
  try {
    const parts = String(jwtToken || "").split(".");
    if (parts.length < 2) return null;
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const payload = JSON.parse(Buffer.from(base64, "base64").toString("utf8"));
    if (payload && typeof payload.exp === "number" && Number.isFinite(payload.exp)) {
      return payload.exp * 1000;
    }
    return null;
  } catch {
    return null;
  }
};

const performShiprocketLogin = async ({ requestId = null, reason = "initial" } = {}) => {
  const email = String(process.env.SHIPROCKET_API_EMAIL || "").trim();
  const password = String(process.env.SHIPROCKET_API_PASSWORD || "").trim();

  if (!email || !password) {
    throw new ShippingError(
      503,
      "Shipping service is not configured",
      SHIPPING_ERROR_CODES.PROVIDER_NOT_CONFIGURED
    );
  }

  const baseUrl = getShiprocketBaseUrl();
  const url = `${baseUrl}/auth/login`;
  const fetchImpl = authFetchOverrideForTests || globalThis.fetch;

  if (typeof fetchImpl !== "function") {
    throw new ShippingError(
      503,
      "HTTP client unavailable for shipping authentication",
      SHIPPING_ERROR_CODES.PROVIDER_UNAVAILABLE
    );
  }

  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => controller.abort(), AUTH_TIMEOUT_MS);

  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": "LabelAadvi-Ecommerce/1.0",
      },
      body: JSON.stringify({ email, password }),
      signal: controller.signal,
    });

    const payload = await response.json().catch(() => ({}));

    if (!response.ok || !payload?.token) {
      logger.error("shiprocket_auth_failed", {
        shippingProvider: "shiprocket",
        requestId,
        endpoint: "/auth/login",
        httpStatus: response.status,
        contentType: response.headers.get("content-type") || undefined,
        cfRay: response.headers.get("cf-ray") || undefined,
        providerMessage: typeof payload?.message === "string" ? payload.message.slice(0, 160) : undefined,
        errorCode:
          response.status === 401 || response.status === 403
            ? SHIPPING_ERROR_CODES.AUTH_FAILED
            : SHIPPING_ERROR_CODES.PROVIDER_UNAVAILABLE,
      });

      if (response.status === 401 || response.status === 403) {
        throw new ShippingError(
          503,
          "Shipping provider authentication failed",
          SHIPPING_ERROR_CODES.AUTH_FAILED
        );
      }

      throw new ShippingError(
        503,
        "Unable to authenticate with shipping provider",
        SHIPPING_ERROR_CODES.PROVIDER_UNAVAILABLE
      );
    }

    const decodedExpMs = parseJwtExpiryMs(payload.token);
    const expiresAt = decodedExpMs || Date.now() + TEN_DAYS_MS;
    tokenState = {
      token: String(payload.token),
      expiresAt,
    };

    const eventName = reason === "refresh" ? "shiprocket_token_refreshed" : "shiprocket_auth_success";
    logger.info(eventName, {
      shippingProvider: "shiprocket",
      requestId,
      endpoint: "/auth/login",
      httpStatus: response.status,
      expiresAt: new Date(expiresAt).toISOString(),
    });

    return tokenState.token;
  } catch (err) {
    if (err instanceof ShippingError) throw err;

    const isAbort = err?.name === "AbortError";
    logger.error("shiprocket_auth_failed", {
      shippingProvider: "shiprocket",
      requestId,
      endpoint: "/auth/login",
      errorCode: isAbort ? "TIMEOUT" : err?.code || SHIPPING_ERROR_CODES.PROVIDER_UNAVAILABLE,
    });
    throw new ShippingError(
      503,
      "Shipping authentication service unavailable",
      SHIPPING_ERROR_CODES.PROVIDER_UNAVAILABLE
    );
  } finally {
    clearTimeout(timeoutHandle);
  }
};

/**
 * Returns a valid Shiprocket JWT using in-memory cache + expiry safety buffer.
 * Deduplicates concurrent login calls so parallel requests share a single /auth/login call.
 */
export const getShiprocketToken = async ({ forceRefresh = false, requestId = null } = {}) => {
  const now = Date.now();
  const hasUsableCachedToken =
    !forceRefresh &&
    tokenState.token &&
    tokenState.expiresAt > now + EXPIRY_SAFETY_BUFFER_MS;

  if (hasUsableCachedToken) {
    return tokenState.token;
  }

  const reason = tokenState.token ? "refresh" : "initial";
  if (forceRefresh) {
    resetShiprocketToken();
  }

  if (!inFlightLoginPromise) {
    inFlightLoginPromise = performShiprocketLogin({ requestId, reason }).finally(() => {
      inFlightLoginPromise = null;
    });
  }

  return inFlightLoginPromise;
};
