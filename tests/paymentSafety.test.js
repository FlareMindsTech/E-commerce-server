import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

process.env.NODE_ENV = "test";
process.env.RAZORPAY_WEBHOOK_SECRET = "test_webhook_secret_123";
process.env.RAZORPAY_KEY_ID = "rzp_test_dummy";
process.env.RAZORPAY_KEY_SECRET = "dummy_secret";

const load = async (path) => (await import(path)).default;
const Order = await load("../Models/Order.js");
const OrderItem = await load("../Models/OrderItem.js");
const Payment = await load("../Models/Payment.js");
const WebhookEvent = await load("../Models/WebhookEvent.js");
const CouponUsage = await load("../Models/CouponUsage.js");
const Admin = await load("../Models/Admin.js");
const CartItem = await load("../Models/CartItem.js");
const Product = await load("../Models/Product.js");
const razorpay = await load("../Utils/razorpay.js");
const { razorpayWebhook, verifyRazorpayPayment } = await import("../Controller/Payment.js");
const { cancelOrder, refundOrderPayment, updateOrder } = await import("../Controller/Order.js");
const { addItem } = await import("../Controller/CartItem.js");
const { resolveVariantOption } = await import("../Utils/validation.js");

const ORDER_ID = "64b000000000000000000001";
const USER_ID = "64b000000000000000000002";
const PAYMENT_ID = "64b000000000000000000003";

let order;
let payment;
let gatewayRefunds;

// Awaitable stand-in for a Mongoose query
const query = (value) => {
  const q = { then: (ok, fail) => Promise.resolve(value()).then(ok, fail) };
  for (const m of ["populate", "session", "sort", "select", "lean"]) q[m] = () => q;
  return q;
};

const applyUpdate = (doc, update) => {
  for (const [key, value] of Object.entries(update)) {
    if (!key.startsWith("$")) doc[key] = value;
  }
  Object.assign(doc, update.$set || {});
  if (update.$push?.refunds) doc.refunds.push(update.$push.refunds);
  if (update.$addToSet?.processedWebhookEvents) {
    doc.processedWebhookEvents.push(update.$addToSet.processedWebhookEvents);
  }
  return doc;
};

const statusAllowed = (filter, doc) =>
  (!filter.status?.$in || filter.status.$in.includes(doc.status)) &&
  (!filter.status?.$nin || !filter.status.$nin.includes(doc.status));

const setup = ({ orderStatus, paymentStatus, ...extra }) => {
  gatewayRefunds = [];
  payment = {
    _id: PAYMENT_ID,
    amount: 1000,
    currency: "INR",
    status: paymentStatus,
    razorpayPaymentId: "pay_x",
    razorpayOrderId: "order_x",
    refundedAmount: 0,
    refundLockedAt: null,
    refunds: [],
    processedWebhookEvents: [],
    verifyRazorpaySignature: () => true,
  };
  order = {
    _id: ORDER_ID,
    user: USER_ID,
    total_amount: 1000,
    status: orderStatus,
    shipmentStatus: "pending",
    stockReserved: false,
    orderItems: [],
    statusDates: new Map(),
    statusHistory: [],
    shippingAddress: { street: "x" },
    payment,
    save: async () => {},
    ...extra,
  };
  payment.order = order;

  Order.findById = () => query(() => order);
  Order.updateOne = async (_f, u) => applyUpdate(order, u);
  Order.findOneAndUpdate = async (f, u) => (statusAllowed(f, order) ? applyUpdate(order, u) : null);
  Order.findByIdAndUpdate = async (_f, u) => applyUpdate(order, u);
  Payment.findOne = () => query(() => payment);
  Payment.findById = () => query(() => payment);
  Payment.findByIdAndUpdate = async (_f, u) => applyUpdate(payment, u);
  Payment.findOneAndUpdate = (f, u) => {
    const lockBusy = u.$set?.refundLockedAt && payment.refundLockedAt;
    const result = !lockBusy && statusAllowed(f, payment) ? applyUpdate(payment, u) : null;
    return query(() => result);
  };
  WebhookEvent.create = async (d) => ({ _id: "w", ...d });
  WebhookEvent.findByIdAndUpdate = async () => ({});
  OrderItem.find = () => query(() => []);
  CouponUsage.find = () => query(() => []);
  Admin.find = async () => [];
  razorpay.payments.fetch = async () => ({ status: "captured", order_id: "order_x", amount: 100000, currency: "INR" });
  razorpay.payments.refund = async (_id, { amount }) => {
    gatewayRefunds.push(amount / 100);
    return { id: `rfnd_${gatewayRefunds.length}` };
  };
};

const response = () => ({
  statusCode: 200,
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(body) {
    this.body = body;
    return this;
  },
});

const sendWebhook = async (event, payload, eventId) => {
  const rawBody = Buffer.from(JSON.stringify({ event, payload }));
  const signature = crypto
    .createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET)
    .update(rawBody)
    .digest("hex");
  const res = response();
  await razorpayWebhook(
    { rawBody, body: {}, headers: { "x-razorpay-signature": signature, "x-razorpay-event-id": eventId } },
    res
  );
  return res;
};

const captured = { payment: { entity: { id: "pay_x", order_id: "order_x", amount: 100000, currency: "INR" } } };
const refundEvent = (id, rupees) => ({ ...captured, refund: { entity: { id, amount: rupees * 100 } } });
const customer = { id: USER_ID, _id: USER_ID, role: "user" };
const admin = { id: "64b000000000000000000009", _id: "64b000000000000000000009", role: "admin" };

const verify = async () => {
  const res = response();
  await verifyRazorpayPayment(
    {
      body: { razorpay_order_id: "order_x", razorpay_payment_id: "pay_x", razorpay_signature: "s" },
      user: customer,
    },
    res
  );
  return res;
};

test("payment that arrives after the order expired is refunded in full, once", async () => {
  setup({ orderStatus: "expired", paymentStatus: "created" });
  const hook = await sendWebhook("payment.captured", captured, "e1");
  assert.equal(hook.statusCode, 200);
  assert.deepEqual(gatewayRefunds, [1000]);
  assert.equal(order.status, "refunded");

  // The browser reports the same payment afterwards: no success message, no second refund
  const res = await verify();
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, "PAYMENT_REFUNDED");
  assert.deepEqual(gatewayRefunds, [1000]);
});

test("payment in time confirms the order and refunds nothing", async () => {
  setup({ orderStatus: "pending_payment", paymentStatus: "created" });
  const res = await verify();
  assert.equal(res.statusCode, 200);
  assert.equal(order.status, "confirmed");
  assert.deepEqual(gatewayRefunds, []);
});

test("when the automatic refund fails, Razorpay is asked to send the event again", async () => {
  setup({ orderStatus: "cancelled", paymentStatus: "created" });
  razorpay.payments.refund = async () => {
    throw new Error("gateway down");
  };
  const res = await sendWebhook("payment.captured", captured, "e2");
  assert.equal(res.statusCode, 500);
  assert.deepEqual(payment.processedWebhookEvents, []);
  assert.equal(payment.refundLockedAt, null);
});

test("a second successful payment for an already paid order is refunded and the order kept", async () => {
  setup({ orderStatus: "confirmed", paymentStatus: "created" });
  order.payment = { _id: "64b0000000000000000000aa", status: "paid" };
  const res = await verify();
  assert.equal(res.statusCode, 409);
  assert.deepEqual(gatewayRefunds, [1000]);
  assert.equal(payment.status, "refunded");
  assert.equal(order.status, "confirmed");
});

test("our own refund is not counted again when Razorpay reports it", async () => {
  setup({ orderStatus: "delivered", paymentStatus: "paid" });
  await refundOrderPayment(ORDER_ID, 200, {});
  await sendWebhook("refund.processed", refundEvent("rfnd_1", 200), "e3");
  assert.equal(payment.refundedAmount, 200);

  // A refund made by hand in Razorpay is new, so it does count
  await sendWebhook("refund.processed", refundEvent("rfnd_by_hand", 300), "e4");
  assert.equal(payment.refundedAmount, 500);
  assert.deepEqual(gatewayRefunds, [200]);
});

test("two refunds at the same moment send money once", async () => {
  setup({ orderStatus: "confirmed", paymentStatus: "paid" });
  const results = await Promise.all([
    refundOrderPayment(ORDER_ID, 1000, {}),
    refundOrderPayment(ORDER_ID, 1000, {}),
  ]);
  assert.equal(results.filter((r) => r.success).length, 1);
  assert.equal(results.find((r) => !r.success).statusCode, 409);
  assert.deepEqual(gatewayRefunds, [1000]);
});

test("customer cannot cancel a delivered order after a part refund", async () => {
  setup({ orderStatus: "delivered", paymentStatus: "paid", shipmentStatus: "delivered" });
  await refundOrderPayment(ORDER_ID, 100, {});
  assert.equal(order.status, "partially_refunded");
  const res = response();
  await cancelOrder({ params: { id: ORDER_ID }, body: {}, user: customer }, res);
  assert.equal(res.statusCode, 400);
  assert.deepEqual(gatewayRefunds, [100]);
});

test("admin cannot type in a refund, or confirm an order nobody paid for", async () => {
  const change = async (status) => {
    const res = response();
    await updateOrder({ params: { id: ORDER_ID }, body: { status }, user: admin }, res);
    return res;
  };
  setup({ orderStatus: "confirmed", paymentStatus: "paid" });
  assert.equal((await change("refunded")).body.code, "REFUND_ACTION_REQUIRED");
  setup({ orderStatus: "pending_payment", paymentStatus: "created" });
  assert.equal((await change("confirmed")).body.code, "PAYMENT_NOT_COMPLETED");
  setup({ orderStatus: "expired", paymentStatus: "created" });
  assert.equal((await change("shipped")).body.code, "ORDER_CLOSED");
  assert.equal(order.status, "expired");
});

test("size: matched when asked for, taken when it is the only one, never guessed", () => {
  assert.equal(resolveVariantOption(["S", "M"], "m"), "M");
  assert.equal(resolveVariantOption(["S", "M"], "XL"), null);
  assert.equal(resolveVariantOption(["FREE"], null), "FREE");
  assert.equal(resolveVariantOption(["S", "M"], null), null);
});

test("cart keeps sizes on separate lines but shares one stock number between them", async () => {
  const productId = "64b0000000000000000000b1";
  const variantId = "64b0000000000000000000b2";
  const variants = [{ _id: variantId, size: ["S", "M"], color: ["Ivory"], price: 500, stock: 3 }];
  variants.id = () => variants[0];
  Product.findById = async () => ({ status: "Available", variants });

  const lines = [];
  CartItem.findOne = async ({ size }) =>
    lines.find((l) => (typeof size === "string" ? l.size === size : !l.size)) || null;
  CartItem.find = () => {
    const q = query(() => lines);
    q.populate = async () => [];
    return q;
  };
  CartItem.prototype.save = async function () {
    if (!lines.includes(this)) lines.push(this);
  };

  const add = async (size, quantity) => {
    const res = response();
    await addItem(
      { body: { product: productId, variant: variantId, quantity, selectedSize: size }, user: { id: USER_ID } },
      res
    );
    return res;
  };

  assert.equal((await add(undefined, 1)).body.code, "SIZE_REQUIRED");
  assert.equal((await add("S", 2)).statusCode, 200);
  assert.equal((await add("M", 1)).statusCode, 200);
  assert.deepEqual(lines.map((l) => [l.size, l.quantity]), [["S", 2], ["M", 1]]);
  assert.equal((await add("M", 1)).statusCode, 400);
});
