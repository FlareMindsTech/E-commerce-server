import { Server } from "socket.io";
import { logger } from "../Utils/logger.js";
import { hasAdminPermission } from "../Utils/adminPermissions.js";

/**
 * Live updates (Socket.IO). Messages only say WHAT changed; the page then loads the new data through
 * the normal API, where the usual access checks apply. Nothing private is ever sent here.
 *
 *   product:changed { productId }  -> everyone
 *   order:changed   { orderId }    -> the customer who placed it, and admins who may see orders
 *   admin:notification(s:sync)     -> one admin (same content as the older notification stream)
 *
 * Works for one server process. Running several needs a shared adapter such as Redis.
 */
let io = null;

const userRoom = (id) => `user:${id}`;
const adminRoom = (id) => `admin:${id}`;
const ORDER_ADMINS = "admins:orders";

const tokenFrom = (socket) => {
  const token = socket.handshake.auth?.token;
  return typeof token === "string" && token ? token : null;
};

/** loadAccount(token) resolves to { account, expiresAt } or null. */
export const startRealtime = (httpServer, { isOriginAllowed, loadAccount }) => {
  io = new Server(httpServer, {
    serveClient: false,
    maxHttpBufferSize: 10_000, // pages only listen, they never send anything large
    cors: { origin: (origin, done) => done(null, isOriginAllowed(origin)) },
    allowRequest: (req, done) => done(null, isOriginAllowed(req.headers.origin)),
  });

  io.use(async (socket, next) => {
    try {
      const token = tokenFrom(socket);
      const login = token ? await loadAccount(token) : null;
      socket.data.account = login?.account || null;
      socket.data.expiresAt = login?.expiresAt || null;
    } catch (error) {
      logger.warn("Live update login failed", { error: error?.message });
      socket.data.account = null;
    }
    next(); // without a valid login the visitor still gets stock and price changes
  });

  io.on("connection", (socket) => {
    const { account, expiresAt } = socket.data;
    if (!account) return;
    const role = String(account.role || "").toLowerCase();
    if (["admin", "super admin"].includes(role)) {
      socket.join(adminRoom(account._id));
      if (hasAdminPermission(account, "billing") || hasAdminPermission(account, "dashboard")) {
        socket.join(ORDER_ADMINS);
      }
    } else {
      socket.join(userRoom(account._id));
    }
    // A login that ends must not keep receiving through an old connection
    const timer = setTimeout(() => socket.disconnect(true), Math.min(expiresAt - Date.now(), 2 ** 31 - 1));
    timer.unref?.();
    socket.on("disconnect", () => clearTimeout(timer));
  });

  return io;
};

export const stopRealtime = () => {
  if (!io) return;
  io.disconnectSockets(true);
  io.engine.close();
  io = null;
};

/** Password, access or status changed: the page has to connect again with its new rights. */
export const dropLiveConnections = (accountId) => {
  io?.in([userRoom(accountId), adminRoom(accountId)]).disconnectSockets(true);
};

export const emitToAdmin = (adminId, event, payload) => {
  io?.to(adminRoom(adminId)).emit(event, payload);
};

// One checkout saves the same order and product several times, partly inside a transaction. Waiting a
// moment sends one message, after the final save.
const SETTLE_MS = 400;
const waiting = new Map();

const sendSoon = (key, send) => {
  if (!io) return;
  clearTimeout(waiting.get(key));
  const timer = setTimeout(() => {
    waiting.delete(key);
    send();
  }, SETTLE_MS);
  timer.unref?.();
  waiting.set(key, timer);
};

export const announceProduct = (productId) => {
  if (!productId) return;
  const id = String(productId);
  sendSoon(`product:${id}`, () => io?.emit("product:changed", { productId: id }));
};

export const announceOrder = (order) => {
  if (!order?._id) return;
  const id = String(order._id);
  const owner = order.user?._id || order.user;
  sendSoon(`order:${id}`, () => {
    let target = io?.to(ORDER_ADMINS);
    if (owner) target = target?.to(userRoom(owner));
    target?.emit("order:changed", { orderId: id });
  });
};
