import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { Duplex } from "node:stream";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import bcrypt from "bcrypt";

process.env.NODE_ENV = "test";
process.env.JWT_SECRET = process.env.JWT_SECRET || "test-jwt-secret-admin-rbac";

const { default: app } = await import("../index.js");
const { default: Admin } = await import("../Models/Admin.js");
const { default: User } = await import("../Models/User.js");
const { default: TaxRule } = await import("../Models/TaxRule.js");
const { default: Faq } = await import("../Models/Faq.js");
const { default: AboutCard } = await import("../Models/AboutCard.js");
const { default: Order } = await import("../Models/Order.js");
const { default: Report } = await import("../Models/Report.js");
const { default: Carousel } = await import("../Models/Carousel.js");

const db = {
  admins: [],
  users: [],
  taxRules: [],
  faqs: [],
  aboutCards: [],
  orders: [],
  reports: [],
  carousels: [],
};

const clone = (val) => (val === undefined ? undefined : JSON.parse(JSON.stringify(val)));

const matchesFilter = (doc, filter = {}) => {
  for (const [key, cond] of Object.entries(filter)) {
    if (key === "$or" && Array.isArray(cond)) {
      if (!cond.some((sub) => matchesFilter(doc, sub))) return false;
      continue;
    }
    const val = doc[key];
    if (cond && typeof cond === "object" && !Array.isArray(cond)) {
      if ("$ne" in cond) {
        if (String(val) === String(cond.$ne)) return false;
        continue;
      }
      if ("$in" in cond) {
        if (!cond.$in.map(String).includes(String(val))) return false;
        continue;
      }
    }
    if (String(val) !== String(cond)) return false;
  }
  return true;
};

const wrapDoc = (ModelCtor, collection, doc) => {
  const instance = new ModelCtor(doc);
  const plain = clone(doc);
  instance._id = plain._id;
  const origToObject = instance.toObject.bind(instance);
  instance.toObject = () => ({
    ...clone(plain),
    ...clone(origToObject()),
    _id: plain._id,
  });
  instance.save = async () => {
    const idx = collection.findIndex((item) => String(item._id) === String(plain._id));
    const snapshot = instance.toObject();
    snapshot.updatedAt = new Date().toISOString();
    if (idx >= 0) collection[idx] = snapshot;
    else collection.push(snapshot);
    return instance;
  };
  return instance;
};

const makeChainableQuery = (resolver) => {
  const state = { select: null };
  const q = {
    select(s) {
      state.select = s;
      return q;
    },
    sort() {
      return q;
    },
    skip() {
      return q;
    },
    limit() {
      return q;
    },
    populate() {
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

Admin.findById = (id) =>
  makeChainableQuery(({ select }) => {
    const found = db.admins.find((a) => String(a._id) === String(id));
    if (!found) return null;
    const copy = clone(found);
    copy.id = String(copy._id);
    if (select === "-password") delete copy.password;
    return copy;
  });

Admin.findOne = (filter = {}) =>
  makeChainableQuery(({ select }) => {
    const found = db.admins.find((a) => matchesFilter(a, filter));
    if (!found) return null;
    const wrapped = wrapDoc(Admin, db.admins, found);
    if (select === "+password") wrapped.password = found.password;
    return wrapped;
  });

Admin.find = (filter = {}) =>
  makeChainableQuery(() =>
    db.admins.filter((a) => matchesFilter(a, filter)).map((a) => {
      const c = clone(a);
      delete c.password;
      return c;
    })
  );

Admin.countDocuments = async (filter = {}) =>
  db.admins.filter((a) => matchesFilter(a, filter)).length;

Admin.create = async (payload) => {
  const now = new Date().toISOString();
  const saved = {
    _id: new mongoose.Types.ObjectId().toString(),
    status: "Active",
    isActive: true,
    createdAt: now,
    updatedAt: now,
    ...clone(payload),
  };
  db.admins.push(saved);
  return wrapDoc(Admin, db.admins, saved);
};

User.findById = (id) =>
  makeChainableQuery(() => {
    const found = db.users.find((u) => String(u._id) === String(id));
    if (!found) return null;
    return { ...clone(found), id: String(found._id) };
  });

TaxRule.find = () => makeChainableQuery(() => clone(db.taxRules));
Faq.find = () => makeChainableQuery(() => clone(db.faqs));
AboutCard.find = () => makeChainableQuery(() => clone(db.aboutCards));
AboutCard.countDocuments = async () => db.aboutCards.length;
Order.find = () => makeChainableQuery(() => clone(db.orders));
Order.countDocuments = async () => db.orders.length;
Report.find = () => makeChainableQuery(() => clone(db.reports));
Report.countDocuments = async () => db.reports.length;
Carousel.find = () => makeChainableQuery(() => clone(db.carousels));

function makeToken(actor) {
  return jwt.sign({ id: actor._id, role: actor.role }, process.env.JWT_SECRET, { expiresIn: "1h" });
}

function invokeApp(method, path, { headers = {}, body = null } = {}) {
  const rawBody = body === null ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body));
  const reqHeaders = { host: "localhost", ...headers };
  if (rawBody.length > 0) {
    reqHeaders["content-type"] = "application/json";
    reqHeaders["content-length"] = String(rawBody.length);
  }

  const socket = new Duplex({
    read() {},
    write(_chunk, _enc, cb) {
      cb();
    },
  });
  socket.remoteAddress = "127.0.0.1";

  const req = new http.IncomingMessage(socket);
  req.method = method.toUpperCase();
  req.url = path;
  req.headers = reqHeaders;
  req.connection = socket;

  const res = new http.ServerResponse(req);
  const chunks = [];
  res.assignSocket(socket);
  res.write = (chunk, encoding) => {
    if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
    return true;
  };

  const responsePromise = new Promise((resolve, reject) => {
    res.end = (chunk, encoding) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
      res.finished = true;
      const text = Buffer.concat(chunks).toString("utf8");
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      resolve({ status: res.statusCode, text, json });
    };
    app.handle(req, res, (err) => {
      if (err) reject(err);
    });
  });

  process.nextTick(() => {
    if (rawBody.length > 0) req.push(rawBody);
    req.push(null);
  });

  return responsePromise;
}

const superAdminId = new mongoose.Types.ObjectId().toString();
const superAdminActor = {
  _id: superAdminId,
  id: superAdminId,
  name: "Super Owner",
  email: "super@labelaadvi.com",
  role: "super admin",
  status: "Active",
  isActive: true,
};

const legacyAdminId = new mongoose.Types.ObjectId().toString();
const legacyAdminActor = {
  _id: legacyAdminId,
  id: legacyAdminId,
  name: "Legacy Staff",
  email: "legacy@labelaadvi.com",
  role: "admin",
  hasCustomPermissions: false,
  status: "Active",
  isActive: true,
};

const customerId = new mongoose.Types.ObjectId().toString();
const customerActor = {
  _id: customerId,
  id: customerId,
  firstName: "Priya",
  lastName: "Kumar",
  email: "priya@example.com",
  role: "user",
  isActive: true,
  status: "active",
};

const resetFixtures = () => {
  db.admins.length = 0;
  db.users.length = 0;
  db.admins.push(clone(superAdminActor), clone(legacyAdminActor));
  db.users.push(clone(customerActor));
};

test("1. Super Admin creates admin with custom permissions, rejects invalid/empty permissions, and updates permissions dynamically", async () => {
  resetFixtures();
  const superTok = makeToken(superAdminActor);

  // Reject unknown permission module
  const badPerm = await invokeApp("POST", "/api/admins/create", {
    headers: { Authorization: `Bearer ${superTok}` },
    body: {
      name: "Bad Admin",
      email: "bad@labelaadvi.com",
      password: "Password1",
      role: "admin",
      permissions: ["products", "unknown_module"],
    },
  });
  assert.equal(badPerm.status, 400);

  // Reject empty permissions for regular admin
  const emptyPerm = await invokeApp("POST", "/api/admins/create", {
    headers: { Authorization: `Bearer ${superTok}` },
    body: {
      name: "Empty Admin",
      email: "empty@labelaadvi.com",
      password: "Password1",
      role: "admin",
      permissions: [],
    },
  });
  assert.equal(emptyPerm.status, 400);

  // Create customized Admin with ONLY products & billing
  const createRes = await invokeApp("POST", "/api/admins/create", {
    headers: { Authorization: `Bearer ${superTok}` },
    body: {
      name: "Catalog Billing Admin",
      email: "catalog@labelaadvi.com",
      password: "Password1",
      role: "admin",
      permissions: ["billing", "products"],
    },
  });
  assert.equal(createRes.status, 201);
  assert.equal(createRes.json.admin.hasCustomPermissions, true);
  assert.deepEqual(createRes.json.admin.permissions, ["products", "billing"]);

  // Login returns permissions & hasCustomPermissions
  const loginRes = await invokeApp("POST", "/api/admins/login", {
    body: { email: "catalog@labelaadvi.com", password: "Password1" },
  });
  assert.equal(loginRes.status, 200);
  assert.equal(loginRes.json.hasCustomPermissions, true);
  assert.deepEqual(loginRes.json.permissions, ["products", "billing"]);

  const limitedTok = loginRes.json.token;

  // Permitted endpoints succeed
  assert.equal(
    (await invokeApp("GET", "/api/tax-rules", { headers: { Authorization: `Bearer ${limitedTok}` } })).status,
    200
  );
  assert.equal(
    (await invokeApp("GET", "/api/orders/all", { headers: { Authorization: `Bearer ${limitedTok}` } })).status,
    200
  );

  // Disallowed modules are blocked with 403 ADMIN_PERMISSION_DENIED
  const faqBlocked = await invokeApp("GET", "/api/faqs/admin", {
    headers: { Authorization: `Bearer ${limitedTok}` },
  });
  assert.equal(faqBlocked.status, 403);
  assert.equal(faqBlocked.json.code, "ADMIN_PERMISSION_DENIED");

  assert.equal(
    (await invokeApp("GET", "/api/about/admin", { headers: { Authorization: `Bearer ${limitedTok}` } })).status,
    403
  );
  assert.equal(
    (await invokeApp("GET", "/api/carousel/admin/all", { headers: { Authorization: `Bearer ${limitedTok}` } })).status,
    403
  );
  assert.equal(
    (await invokeApp("GET", "/api/reports/all", { headers: { Authorization: `Bearer ${limitedTok}` } })).status,
    403
  );
  assert.equal(
    (await invokeApp("GET", "/api/admin/dashboard/summary", { headers: { Authorization: `Bearer ${limitedTok}` } })).status,
    403
  );
  assert.equal(
    (await invokeApp("GET", "/api/admins/all", { headers: { Authorization: `Bearer ${limitedTok}` } })).status,
    403
  );

  // Super Admin switches permissions to faqs & about -> immediately enforced on existing token
  const createdId = createRes.json.admin.id;
  const updRes = await invokeApp("PUT", `/api/admins/update/${createdId}`, {
    headers: { Authorization: `Bearer ${superTok}` },
    body: { permissions: ["faqs", "about"] },
  });
  assert.equal(updRes.status, 200);
  assert.deepEqual(updRes.json.admin.permissions, ["faqs", "about"]);

  assert.equal(
    (await invokeApp("GET", "/api/faqs/admin", { headers: { Authorization: `Bearer ${limitedTok}` } })).status,
    200
  );
  assert.equal(
    (await invokeApp("GET", "/api/about/admin", { headers: { Authorization: `Bearer ${limitedTok}` } })).status,
    200
  );
  assert.equal(
    (await invokeApp("GET", "/api/orders/all", { headers: { Authorization: `Bearer ${limitedTok}` } })).status,
    403
  );
});

test("2. Legacy admins keep full non-super-admin access and customers retain their own endpoints", async () => {
  resetFixtures();
  const legacyTok = makeToken(legacyAdminActor);
  const custTok = makeToken(customerActor);

  // Legacy admin without hasCustomPermissions accesses FAQs & Orders but not Super Admin routes
  assert.equal(
    (await invokeApp("GET", "/api/faqs/admin", { headers: { Authorization: `Bearer ${legacyTok}` } })).status,
    200
  );
  assert.equal(
    (await invokeApp("GET", "/api/orders/all", { headers: { Authorization: `Bearer ${legacyTok}` } })).status,
    200
  );
  assert.equal(
    (await invokeApp("GET", "/api/admins/all", { headers: { Authorization: `Bearer ${legacyTok}` } })).status,
    403
  );

  // Customer still accesses own GET /api/orders/all while blocked from admin-only endpoints
  assert.equal(
    (await invokeApp("GET", "/api/orders/all", { headers: { Authorization: `Bearer ${custTok}` } })).status,
    200
  );
  // Legacy admin updated by Super Admin transitions cleanly to custom permissions
  const superTok = makeToken(superAdminActor);
  const legacyUpdRes = await invokeApp("PUT", `/api/admins/update/${legacyAdminActor._id}`, {
    headers: { Authorization: `Bearer ${superTok}` },
    body: {
      name: legacyAdminActor.name,
      email: legacyAdminActor.email,
      role: "admin",
      status: "Active",
      permissions: ["dashboard", "faqs"],
    },
  });
  assert.equal(legacyUpdRes.status, 200);
  assert.equal(legacyUpdRes.json.admin.hasCustomPermissions, true);
  assert.deepEqual(legacyUpdRes.json.admin.permissions, ["dashboard", "faqs"]);

  const allRes = await invokeApp("GET", "/api/admins/all", {
    headers: { Authorization: `Bearer ${superTok}` },
  });
  assert.equal(allRes.status, 200);
  const refreshedLegacy = allRes.json.admins.find(
    (a) => String(a._id) === String(legacyAdminActor._id)
  );
  assert.equal(refreshedLegacy.hasCustomPermissions, true);
  assert.deepEqual(refreshedLegacy.permissions, ["dashboard", "faqs"]);

  assert.equal(
    (await invokeApp("GET", "/api/orders/all", { headers: { Authorization: `Bearer ${legacyTok}` } })).status,
    200
  );
  assert.equal(
    (await invokeApp("GET", "/api/about/admin", { headers: { Authorization: `Bearer ${legacyTok}` } })).status,
    403
  );
});
