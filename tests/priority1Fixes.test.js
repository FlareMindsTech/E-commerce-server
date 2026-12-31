import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import crypto from "node:crypto";
import mongoose from "mongoose";

process.env.NODE_ENV = "test";
process.env.RAZORPAY_WEBHOOK_SECRET = "test_webhook_secret_123";
process.env.SMTP_HOST = "smtp.test.local";
process.env.SMTP_PORT = "587";
process.env.SMTP_USER = "test@labelaadvi.com";
process.env.SMTP_PASS = "test-pass";

const {
  releaseExpiredOrderReservations,
  startReservationExpiryWorker,
  stopReservationExpiryWorker,
  isReservationExpiryRunning,
} = await import("../Utils/reservationExpiry.js");
const { generateInvoicePDF, preloadInvoiceLogo } = await import("../Utils/generateInvoice.js");
const { enqueueOrderInvoice, getInvoiceQueueStats } = await import("../Utils/invoiceQueue.js");
const { sendEmail, enqueueEmail, setEmailTransporterForTests } = await import("../Utils/sendEmail.js");

const { default: Order } = await import("../Models/Order.js");
const { default: OrderItem } = await import("../Models/OrderItem.js");
const { default: Payment } = await import("../Models/Payment.js");
const { default: Product } = await import("../Models/Product.js");
const { default: Offer } = await import("../Models/Offer.js");
const { default: CouponUsage } = await import("../Models/CouponUsage.js");
const { default: InventoryTransaction } = await import("../Models/InventoryTransaction.js");
const { default: WebhookEvent } = await import("../Models/WebhookEvent.js");
const { default: Report } = await import("../Models/Report.js");
const { default: User } = await import("../Models/User.js");
const { default: Admin } = await import("../Models/Admin.js");

const { razorpayWebhook } = await import("../Controller/Payment.js");
const { updateShipment, refundOrderPayment } = await import("../Controller/Order.js");
const { createReport } = await import("../Controller/Report.js");

const makeQuery = (resolver) => {
  const state = { sort: null, limit: null };
  const q = {
    sort(s) {
      state.sort = s;
      return q;
    },
    limit(n) {
      state.limit = n;
      return q;
    },
    select() {
      return q;
    },
    populate() {
      return q;
    },
    session() {
      return q;
    },
    lean() {
      return q;
    },
    then(onFulfilled, onRejected) {
      return Promise.resolve().then(() => resolver(state)).then(onFulfilled, onRejected);
    },
    catch(onRejected) {
      return Promise.resolve().then(() => resolver(state)).catch(onRejected);
    },
  };
  return q;
};

const makeMockRes = () => {
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
  return res;
};

test("1a. releaseExpiredOrderReservations prevents concurrent re-entrancy & worker skips overlapping ticks", async () => {
  const origOrderFind = Order.find;
  let orderFindCalls = 0;
  let releaseFirstFind;
  const blocker = new Promise((resolve) => {
    releaseFirstFind = resolve;
  });

  Order.find = () => {
    orderFindCalls += 1;
    return makeQuery(async () => {
      await blocker;
      return [];
    });
  };

  try {
    const p1 = releaseExpiredOrderReservations();
    assert.equal(isReservationExpiryRunning(), true);
    const p2 = releaseExpiredOrderReservations();
    assert.equal(orderFindCalls, 1);

    releaseFirstFind();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.deepEqual(r1, { expiredCount: 0, reconciledCount: 0 });
    assert.deepEqual(r2, { expiredCount: 0, reconciledCount: 0 });
    assert.equal(isReservationExpiryRunning(), false);

    // Also test interval overlap skipping
    orderFindCalls = 0;
    let tickBlockerResolve;
    const tickBlocker = new Promise((resolve) => {
      tickBlockerResolve = resolve;
    });
    Order.find = () => {
      orderFindCalls += 1;
      return makeQuery(async () => {
        await tickBlocker;
        return [];
      });
    };

    startReservationExpiryWorker({ intervalMs: 15, allowInTest: true });
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(orderFindCalls, 1);
    tickBlockerResolve();
    await new Promise((r) => setTimeout(r, 25));
  } finally {
    stopReservationExpiryWorker();
    Order.find = origOrderFind;
  }
});

test("1b. releaseExpiredOrderReservations batches Payment/OrderItem with $in and reconciles paid/refunded orders", async () => {
  const orig = {
    OrderFind: Order.find,
    OrderFindOneAndUpdate: Order.findOneAndUpdate,
    PaymentFind: Payment.find,
    PaymentFindOne: Payment.findOne,
    OrderItemFind: OrderItem.find,
    ProductFindOneAndUpdate: Product.findOneAndUpdate,
    InventoryCreate: InventoryTransaction.create,
    CouponFind: CouponUsage.find,
    CouponFindOneAndUpdate: CouponUsage.findOneAndUpdate,
    OfferFindOneAndUpdate: Offer.findOneAndUpdate,
  };

  const unpaidOrderId = new mongoose.Types.ObjectId();
  const paidOrderId = new mongoose.Types.ObjectId();
  const refundedOrderId = new mongoose.Types.ObjectId();
  const item1Id = new mongoose.Types.ObjectId();
  const item2Id = new mongoose.Types.ObjectId();
  const prodId = new mongoose.Types.ObjectId();
  const varId = new mongoose.Types.ObjectId();
  const couponId = new mongoose.Types.ObjectId();
  const usagePaidId = new mongoose.Types.ObjectId();
  const usageExpiredId = new mongoose.Types.ObjectId();

  const past = new Date(Date.now() - 60_000);
  const orders = [
    {
      _id: unpaidOrderId,
      status: "pending_payment",
      stockReserved: true,
      reservationExpiresAt: past,
      orderItems: [item1Id],
      shipmentStatus: "pending",
    },
    {
      _id: paidOrderId,
      status: "pending_payment",
      stockReserved: true,
      reservationExpiresAt: past,
      orderItems: [],
      shipmentStatus: "pending",
    },
    {
      _id: refundedOrderId,
      status: "pending_payment",
      stockReserved: true,
      reservationExpiresAt: past,
      orderItems: [item2Id],
      total_amount: 500,
      shipmentStatus: "pending",
    },
  ];

  const payments = [
    { _id: new mongoose.Types.ObjectId(), order: paidOrderId, status: "paid", capturedAt: new Date() },
    { _id: new mongoose.Types.ObjectId(), order: refundedOrderId, status: "refunded", refundedAmount: 500 },
  ];

  const orderItems = [
    { _id: item1Id, order: unpaidOrderId, product: prodId, variant: varId, sku: "SKU1", quantity: 2 },
    { _id: item2Id, order: refundedOrderId, product: prodId, variant: varId, sku: "SKU1", quantity: 1 },
  ];

  let paymentFindCalls = 0;
  let paymentFindOneCalls = 0;
  let orderItemFindCalls = 0;
  let stockRestoredQty = 0;

  Order.find = (filter) =>
    makeQuery(() =>
      orders.filter((o) => {
        if (filter.status?.$in && !filter.status.$in.includes(o.status)) return false;
        if (filter.stockReserved !== undefined && o.stockReserved !== filter.stockReserved) return false;
        if (filter.reservationExpiresAt?.$lte && (!o.reservationExpiresAt || o.reservationExpiresAt > filter.reservationExpiresAt.$lte)) return false;
        return true;
      })
    );

  Order.findOneAndUpdate = async (filter, update) => {
    const doc = orders.find((o) => String(o._id) === String(filter._id));
    if (!doc) return null;
    if (filter.status?.$in && !filter.status.$in.includes(doc.status)) return null;
    if (filter.stockReserved !== undefined && doc.stockReserved !== filter.stockReserved) return null;
    Object.assign(doc, update.$set);
    return doc;
  };

  Payment.find = (filter) => {
    paymentFindCalls += 1;
    assert.ok(Array.isArray(filter.order?.$in));
    return makeQuery(() =>
      payments.filter((p) => filter.order.$in.map(String).includes(String(p.order)))
    );
  };

  Payment.findOne = () => {
    paymentFindOneCalls += 1;
    return makeQuery(() => null);
  };

  OrderItem.find = (filter) => {
    orderItemFindCalls += 1;
    assert.ok(Array.isArray(filter._id?.$in));
    return makeQuery(() =>
      orderItems.filter((it) => filter._id.$in.map(String).includes(String(it._id)))
    );
  };

  Product.findOneAndUpdate = async (_filter, update) => {
    stockRestoredQty += update.$inc["variants.$.stock"] || 0;
    return {
      _id: prodId,
      status: "Available",
      variants: [{ _id: varId, sku: "SKU1", stock: 5 }],
      save: async () => {},
    };
  };

  InventoryTransaction.create = async () => [];
  CouponUsage.find = (filter) =>
    makeQuery(() => {
      if (String(filter.orderId) === String(paidOrderId)) {
        return [{ _id: usagePaidId, couponId, orderId: paidOrderId, status: "reserved" }];
      }
      if (String(filter.orderId) === String(unpaidOrderId)) {
        return [{ _id: usageExpiredId, couponId, orderId: unpaidOrderId, status: "reserved" }];
      }
      return [];
    });
  CouponUsage.findOneAndUpdate = async (filter, update) => ({
    _id: filter._id,
    ...update.$set,
  });
  Offer.findOneAndUpdate = async () => ({ _id: couponId });

  try {
    const first = await releaseExpiredOrderReservations();
    assert.deepEqual(first, { expiredCount: 1, reconciledCount: 2 });
    assert.equal(paymentFindCalls, 1);
    assert.equal(paymentFindOneCalls, 0);
    assert.equal(orderItemFindCalls, 1);
    assert.equal(stockRestoredQty, 3);

    // Confirm paid & refunded orders moved out of pending_payment and cleared reservationExpiresAt
    assert.equal(orders[0].status, "expired");
    assert.equal(orders[0].reservationExpiresAt, null);
    assert.equal(orders[1].status, "confirmed");
    assert.equal(orders[1].reservationExpiresAt, null);
    assert.equal(orders[2].status, "refunded");
    assert.equal(orders[2].reservationExpiresAt, null);

    // Second tick must find 0 candidates (no infinite re-scanning)
    const second = await releaseExpiredOrderReservations();
    assert.deepEqual(second, { expiredCount: 0, reconciledCount: 0 });
    assert.equal(paymentFindCalls, 1);
  } finally {
    Order.find = orig.OrderFind;
    Order.findOneAndUpdate = orig.OrderFindOneAndUpdate;
    Payment.find = orig.PaymentFind;
    Payment.findOne = orig.PaymentFindOne;
    OrderItem.find = orig.OrderItemFind;
    Product.findOneAndUpdate = orig.ProductFindOneAndUpdate;
    InventoryTransaction.create = orig.InventoryCreate;
    CouponUsage.find = orig.CouponFind;
    CouponUsage.findOneAndUpdate = orig.CouponFindOneAndUpdate;
    Offer.findOneAndUpdate = orig.OfferFindOneAndUpdate;
  }
});

test("2a. generateInvoicePDF preloads logo buffer once and handles stream errors without crashing", async () => {
  const buf1 = await preloadInvoiceLogo();
  const buf2 = await preloadInvoiceLogo();
  assert.ok(Buffer.isBuffer(buf1));
  assert.equal(buf1, buf2);

  const validOrderId = `test_${Date.now()}`;
  const pdfPath = await generateInvoicePDF({
    _id: validOrderId,
    user: { firstName: "Asha", lastName: "Rao", email: "asha@example.com" },
    address: { street: "12 MG Rd", city: "Salem", state: "TN", pincode: "636001", phone: "9999999999" },
    orderItems: [{ productName: "Silk Saree", price: 1500, quantity: 1 }],
    total_amount: 1500,
  });

  try {
    const fileBuf = await fs.promises.readFile(pdfPath);
    assert.equal(fileBuf.subarray(0, 5).toString("ascii"), "%PDF-");
  } finally {
    await fs.promises.unlink(pdfPath).catch(() => {});
  }

  // Trigger a write stream ENOENT error by passing a non-existent subdirectory in _id
  await assert.rejects(
    () =>
      generateInvoicePDF({
        _id: `nonexistent_dir_${Date.now()}/invoice`,
        user: { firstName: "Test" },
        address: {},
        orderItems: [],
        total_amount: 100,
      }),
    (err) => err && (err.code === "ENOENT" || Boolean(err.message))
  );
});

test("2b. enqueueOrderInvoice bounds concurrent jobs and deduplicates queued orderIds", async () => {
  const origFindById = Order.findById;
  const origFindByIdAndUpdate = Order.findByIdAndUpdate;
  const origReadyState = mongoose.connection._readyState;

  let active = 0;
  let maxObservedActive = 0;
  let processed = 0;

  mongoose.connection._readyState = 1;
  Order.findById = (id) =>
    makeQuery(async () => {
      active += 1;
      maxObservedActive = Math.max(maxObservedActive, active);
      await new Promise((r) => setTimeout(r, 35));
      active -= 1;
      processed += 1;
      // Return already-sent so dispatch exits cleanly after simulating async work
      return { _id: id, invoiceStatus: "sent" };
    });
  Order.findByIdAndUpdate = async () => ({});

  try {
    const stats = getInvoiceQueueStats();
    assert.ok(stats.concurrency >= 1 && stats.concurrency <= 3);

    const ids = [1, 2, 3, 4, 5].map(() => new mongoose.Types.ObjectId().toString());
    // Enqueue 5 distinct + 1 duplicate of ids[0]
    ids.forEach((id) => enqueueOrderInvoice(id));
    enqueueOrderInvoice(ids[0]);

    for (let waited = 0; processed < 5 && waited < 3000; waited += 25) {
      await new Promise((r) => setTimeout(r, 25));
    }
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(processed, 5);
    assert.ok(maxObservedActive <= stats.concurrency);
    assert.equal(getInvoiceQueueStats().active, 0);
    assert.equal(getInvoiceQueueStats().pending, 0);
  } finally {
    mongoose.connection._readyState = origReadyState;
    Order.findById = origFindById;
    Order.findByIdAndUpdate = origFindByIdAndUpdate;
  }
});

test("3a. sendEmail preserves SMTP error code/responseCode and enqueueEmail is non-blocking", async () => {
  setEmailTransporterForTests({
    sendMail: async () => {
      const err = new Error("Invalid login: 535-5.7.8 Username and Password not accepted");
      err.code = "EAUTH";
      err.responseCode = 535;
      err.command = "AUTH PLAIN";
      throw err;
    },
  });

  try {
    await assert.rejects(
      () => sendEmail("user@example.com", "Test", "Body"),
      (err) =>
        err.code === "EAUTH" &&
        err.responseCode === 535 &&
        err.message.includes("EAUTH")
    );

    const t0 = Date.now();
    enqueueEmail({
      to: ["a@example.com", "b@example.com"],
      subject: "Non-blocking",
      text: "Test",
      context: "Test background email",
    });
    assert.ok(Date.now() - t0 < 20);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setTimeout(r, 20));
  } finally {
    setEmailTransporterForTests(null);
  }
});

test("3b. createReport, updateShipment, and refundOrderPayment do not block on slow SMTP", async () => {
  const origUserFindById = User.findById;
  const origReportCreate = Report.create;
  const origAdminFind = Admin.find;
  const origOrderFindById = Order.findById;
  const origPaymentFindByIdAndUpdate = Payment.findByIdAndUpdate;

  setEmailTransporterForTests({
    sendMail: async () => {
      await new Promise((r) => setTimeout(r, 250));
    },
  });

  try {
    const userId = new mongoose.Types.ObjectId();
    const orderId = new mongoose.Types.ObjectId();

    User.findById = () => makeQuery(() => ({ _id: userId }));
    Report.create = async (doc) => ({ _id: new mongoose.Types.ObjectId(), ...doc });
    Admin.find = () => makeQuery(() => [{ email: "admin1@example.com" }, { email: "admin2@example.com" }]);

    const reportRes = makeMockRes();
    const tReport = Date.now();
    await createReport(
      {
        user: { id: userId.toString() },
        body: { name: "Nila", email: "nila@example.com", message: "Help please" },
      },
      reportRes
    );
    assert.equal(reportRes.statusCode, 201);
    assert.ok(Date.now() - tReport < 100);

    const mockOrder = {
      _id: orderId,
      status: "confirmed",
      shipmentStatus: "pending",
      total_amount: 400,
      refundedAmount: 0,
      stockReserved: false,
      user: { firstName: "Nila", lastName: "S", email: "nila@example.com" },
      payment: null,
      statusDates: new Map(),
      statusHistory: [],
      save: async () => mockOrder,
    };
    Order.findById = () => makeQuery(() => mockOrder);
    Payment.findByIdAndUpdate = async () => ({});

    const shipRes = makeMockRes();
    const tShip = Date.now();
    await updateShipment(
      {
        params: { id: orderId.toString() },
        user: { _id: new mongoose.Types.ObjectId(), role: "admin" },
        body: { status: "shipped" },
      },
      shipRes
    );
    assert.equal(shipRes.statusCode, 200);
    assert.ok(Date.now() - tShip < 100);

    const tRefund = Date.now();
    const refundOut = await refundOrderPayment(orderId.toString(), 400, { skipGateway: true });
    assert.equal(refundOut.success, true);
    assert.ok(Date.now() - tRefund < 100);

    await new Promise((r) => setTimeout(r, 280));
  } finally {
    setEmailTransporterForTests(null);
    User.findById = origUserFindById;
    Report.create = origReportCreate;
    Admin.find = origAdminFind;
    Order.findById = origOrderFindById;
    Payment.findByIdAndUpdate = origPaymentFindByIdAndUpdate;
  }
});

test("3c. razorpayWebhook atomically rejects concurrent 'processing' duplicates, reclaims 'failed', and sends payment.failed email asynchronously", async () => {
  const origWebhookCreate = WebhookEvent.create;
  const origWebhookFindOneAndUpdate = WebhookEvent.findOneAndUpdate;
  const origWebhookFindByIdAndUpdate = WebhookEvent.findByIdAndUpdate;
  const origPaymentFindOne = Payment.findOne;
  const origPaymentFindOneAndUpdate = Payment.findOneAndUpdate;
  const origOrderFindById = Order.findById;

  const events = new Map();
  let paymentLookupCount = 0;

  WebhookEvent.create = async (doc) => {
    if (events.has(doc.eventId)) {
      const err = new Error("E11000 duplicate key");
      err.code = 11000;
      throw err;
    }
    const saved = { _id: new mongoose.Types.ObjectId(), ...doc, updatedAt: new Date() };
    events.set(doc.eventId, saved);
    return saved;
  };

  WebhookEvent.findOneAndUpdate = async (filter, update) => {
    const existing = events.get(filter.eventId);
    if (!existing) return null;
    const matchesFailed = existing.status === "failed";
    const staleCutoff = filter.$or?.[1]?.updatedAt?.$lte;
    const matchesStale =
      existing.status === "processing" &&
      staleCutoff &&
      new Date(existing.updatedAt) <= staleCutoff;
    if (!matchesFailed && !matchesStale) return null;
    Object.assign(existing, update.$set, { updatedAt: new Date() });
    return existing;
  };

  WebhookEvent.findByIdAndUpdate = async (id, update) => {
    for (const ev of events.values()) {
      if (String(ev._id) === String(id)) {
        Object.assign(ev, update, { updatedAt: new Date() });
      }
    }
    return {};
  };

  const orderId = new mongoose.Types.ObjectId();
  const paymentId = new mongoose.Types.ObjectId();
  const orderDoc = {
    _id: orderId,
    status: "pending_payment",
    shipmentStatus: "pending",
    reservationExpiresAt: new Date(Date.now() + 60_000),
    stockReserved: true,
    statusHistory: [],
    save: async () => orderDoc,
  };

  Payment.findOne = () => {
    paymentLookupCount += 1;
    return makeQuery(() => ({
      _id: paymentId,
      amount: 500,
      currency: "INR",
      processedWebhookEvents: [],
      order: {
        _id: orderId,
        status: "pending_payment",
        user: { firstName: "Nila", lastName: "S", email: "nila@example.com" },
      },
    }));
  };
  Payment.findOneAndUpdate = async () => ({ _id: paymentId });
  Order.findById = () => makeQuery(() => orderDoc);

  setEmailTransporterForTests({
    sendMail: async () => {
      await new Promise((r) => setTimeout(r, 250));
    },
  });

  const buildWebhookReq = (eventId, payloadObj) => {
    const raw = Buffer.from(JSON.stringify(payloadObj), "utf8");
    const sig = crypto
      .createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET)
      .update(raw)
      .digest("hex");
    return {
      headers: {
        "x-razorpay-signature": sig,
        "x-razorpay-event-id": eventId,
      },
      body: raw,
      rawBody: raw,
    };
  };

  try {
    // Seed an active "processing" event -> incoming retry must be treated as duplicate without touching Payment
    events.set("evt_in_flight", {
      _id: new mongoose.Types.ObjectId(),
      eventId: "evt_in_flight",
      status: "processing",
      updatedAt: new Date(),
    });
    const dupRes = makeMockRes();
    await razorpayWebhook(
      buildWebhookReq("evt_in_flight", {
        event: "payment.captured",
        payload: { payment: { entity: { id: "pay_1", order_id: "order_1", amount: 50000, currency: "INR" } } },
      }),
      dupRes
    );
    assert.equal(dupRes.statusCode, 200);
    assert.deepEqual(dupRes.body, { received: true, duplicate: true });
    assert.equal(paymentLookupCount, 0);

    // Seed a "failed" event -> retry reclaims atomically and processes payment.failed non-blockingly
    events.set("evt_failed_retry", {
      _id: new mongoose.Types.ObjectId(),
      eventId: "evt_failed_retry",
      status: "failed",
      updatedAt: new Date(),
    });
    const failRes = makeMockRes();
    const t0 = Date.now();
    await razorpayWebhook(
      buildWebhookReq("evt_failed_retry", {
        event: "payment.failed",
        payload: { payment: { entity: { id: "pay_2", order_id: "order_2" } } },
      }),
      failRes
    );
    assert.equal(failRes.statusCode, 200);
    assert.deepEqual(failRes.body, { received: true });
    assert.equal(paymentLookupCount, 1);
    assert.equal(events.get("evt_failed_retry").status, "processed");
    assert.ok(Date.now() - t0 < 100);

    await new Promise((r) => setTimeout(r, 280));
  } finally {
    setEmailTransporterForTests(null);
    WebhookEvent.create = origWebhookCreate;
    WebhookEvent.findOneAndUpdate = origWebhookFindOneAndUpdate;
    WebhookEvent.findByIdAndUpdate = origWebhookFindByIdAndUpdate;
    Payment.findOne = origPaymentFindOne;
    Payment.findOneAndUpdate = origPaymentFindOneAndUpdate;
    Order.findById = origOrderFindById;
  }
});

