import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { Duplex } from "node:stream";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";

// Configure deterministic test env vars BEFORE importing server modules
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = process.env.JWT_SECRET || "test-jwt-secret-carousel";
process.env.BUNNY_STORAGE_ENDPOINT = "https://storage.bunny.test/zone";
process.env.BUNNY_STORAGE_ACCESS_KEY = "test-bunny-key";
process.env.BUNNY_CDN_URL = "https://cdn.bunny.test";

const { default: app } = await import("../index.js");
const { default: Carousel } = await import("../Models/Carousel.js");
const { default: Category } = await import("../Models/Category.js");
const { default: Admin } = await import("../Models/Admin.js");
const { default: User } = await import("../Models/User.js");
const { resetMigrationCheckForTests } = await import("../Controller/Carousel.js");
const { ensureMigratedCarousels } = await import("../Utils/migrateCarousel.js");

// Minimal valid JPEG buffer matching detectImageTypeFromBuffer (FF D8 FF ...)
const FAKE_JPEG_BUFFER = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
]);

// In-memory backing stores for unit/integration testing without external DB or Bunny network
const db = {
  carousels: [],
  categories: [],
  admins: [],
  users: [],
  bunnyFiles: new Map(),
  bunnyFailDeletes: new Set(),
};

const makeChainableQuery = (resolver) => {
  const query = {
    _sort: null,
    _populate: false,
    sort(s) {
      this._sort = s;
      return this;
    },
    select() {
      return this;
    },
    populate() {
      this._populate = true;
      return this;
    },
    lean() {
      return this;
    },
    then(onFulfilled, onRejected) {
      return Promise.resolve()
        .then(() => resolver({ sort: this._sort, populate: this._populate }))
        .then(onFulfilled, onRejected);
    },
  };
  return query;
};

const matchesFilter = (doc, filter = {}) => {
  for (const [key, cond] of Object.entries(filter)) {
    if (key === "images.0") {
      const hasFirst = Array.isArray(doc.images) && doc.images.length > 0;
      if (cond?.$exists === true && !hasFirst) return false;
      continue;
    }
    const val = doc[key];
    if (cond && typeof cond === "object" && !Array.isArray(cond) && !(cond instanceof mongoose.Types.ObjectId)) {
      if ("$ne" in cond) {
        if (val === cond.$ne) return false;
        continue;
      }
      if ("$regex" in cond) {
        const re = new RegExp(cond.$regex, cond.$options || "");
        if (!re.test(String(val || ""))) return false;
        continue;
      }
    }
    if (cond === null) {
      if (val !== null && val !== undefined) return false;
    } else if (String(val) !== String(cond)) {
      return false;
    }
  }
  return true;
};

const sortDocs = (docs, sortSpec) => {
  if (!sortSpec) return docs;
  return [...docs].sort((a, b) => {
    for (const [k, dir] of Object.entries(sortSpec)) {
      const av = a[k] ?? 0;
      const bv = b[k] ?? 0;
      if (av < bv) return -1 * dir;
      if (av > bv) return 1 * dir;
    }
    return 0;
  });
};

const hydrateCategory = (doc) => {
  if (!doc) return doc;
  const copy = structuredClone(doc);
  if (copy.categoryId) {
    const cat = db.categories.find((c) => String(c._id) === String(copy.categoryId));
    if (cat) {
      copy.categoryId = { _id: cat._id, name: cat.name, status: cat.status, isActive: cat.isActive };
    }
  }
  return copy;
};

const wrapCarouselDoc = (raw) => {
  const doc = structuredClone(raw);
  doc.populate = async () => doc;
  doc.toObject = () => structuredClone({ ...doc, populate: undefined, toObject: undefined, save: undefined });
  doc.save = async () => {
    doc.images = (doc.images || []).map((img) => ({
      ...img,
      _id: img._id ? String(img._id) : new mongoose.Types.ObjectId().toString(),
    }));
    doc.updatedAt = new Date().toISOString();
    const idx = db.carousels.findIndex((c) => String(c._id) === String(doc._id));
    const plain = doc.toObject();
    if (idx >= 0) db.carousels[idx] = plain;
    else db.carousels.push(plain);
    return doc;
  };
  return doc;
};

// Stub Mongoose Model static methods & Bunny Storage fetch
Admin.findById = (id) =>
  makeChainableQuery(() => db.admins.find((a) => String(a._id) === String(id)) || null);

User.findById = (id) =>
  makeChainableQuery(() => db.users.find((u) => String(u._id) === String(id)) || null);

Category.findOne = (filter) =>
  makeChainableQuery(() => db.categories.find((c) => matchesFilter(c, filter)) || null);

Carousel.findOne = (filter) =>
  makeChainableQuery(({ sort, populate }) => {
    const matches = sortDocs(db.carousels.filter((c) => matchesFilter(c, filter)), sort);
    const found = matches[0] || null;
    if (!found) return null;
    return populate ? hydrateCategory(found) : structuredClone(found);
  });

Carousel.find = (filter) =>
  makeChainableQuery(({ sort, populate }) => {
    const matches = sortDocs(db.carousels.filter((c) => matchesFilter(c, filter)), sort);
    return populate ? matches.map(hydrateCategory) : matches.map((m) => structuredClone(m));
  });

Carousel.findById = (id) =>
  makeChainableQuery(({ populate }) => {
    const found = db.carousels.find((c) => String(c._id) === String(id));
    if (!found) return null;
    if (populate) return hydrateCategory(found);
    return wrapCarouselDoc(found);
  });

Carousel.create = async (payload) => {
  const modelDoc = new Carousel(payload);
  const validationErr = modelDoc.validateSync();
  if (validationErr) throw validationErr;
  const now = new Date().toISOString();
  const saved = {
    _id: new mongoose.Types.ObjectId().toString(),
    title: modelDoc.title,
    categoryId: modelDoc.categoryId ? String(modelDoc.categoryId) : null,
    images: modelDoc.images.map((img) => ({
      _id: img._id ? String(img._id) : new mongoose.Types.ObjectId().toString(),
      url: img.url,
      publicId: img.publicId,
      alt: img.alt || "",
      sortOrder: img.sortOrder,
    })),
    status: modelDoc.status,
    sortOrder: modelDoc.sortOrder,
    createdAt: now,
    updatedAt: now,
  };
  db.carousels.push(saved);
  return wrapCarouselDoc(saved);
};

Carousel.deleteOne = async (filter) => {
  const before = db.carousels.length;
  db.carousels = db.carousels.filter((c) => !matchesFilter(c, filter));
  return { deletedCount: before - db.carousels.length };
};

Carousel.bulkWrite = async (ops) => {
  for (const op of ops) {
    if (op.updateOne) {
      const idx = db.carousels.findIndex((c) => matchesFilter(c, op.updateOne.filter));
      if (idx >= 0 && op.updateOne.update?.$set) {
        Object.assign(db.carousels[idx], op.updateOne.update.$set);
      }
    }
  }
  return { modifiedCount: ops.length };
};

const originalFetch = globalThis.fetch;
let adminToken;
let userToken;
let activeCategoryId;
let secondCategoryId;
let inactiveCategoryId;

/**
 * In-process Express request dispatcher so tests run reliably without TCP sockets.
 */
async function requestApp(path, { method = "GET", headers = {}, body = null } = {}) {
  let rawBody = Buffer.alloc(0);
  const reqHeaders = {};
  for (const [k, v] of Object.entries(headers)) {
    reqHeaders[k.toLowerCase()] = String(v);
  }

  if (body instanceof FormData) {
    const tempReq = new Request("http://localhost" + path, { method, body });
    reqHeaders["content-type"] = tempReq.headers.get("content-type");
    rawBody = Buffer.from(await tempReq.arrayBuffer());
  } else if (typeof body === "string") {
    rawBody = Buffer.from(body, "utf8");
  } else if (body && typeof body === "object") {
    rawBody = Buffer.from(JSON.stringify(body), "utf8");
    if (!reqHeaders["content-type"]) reqHeaders["content-type"] = "application/json";
  }

  if (rawBody.length > 0 && !reqHeaders["content-length"]) {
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
    if (chunk) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
    }
    return true;
  };

  const responsePromise = new Promise((resolve, reject) => {
    res.end = (chunk, encoding) => {
      if (chunk) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
      }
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
    req.complete = true; // a real HTTP request sets this; without it the end looks like a dropped upload
    req.push(null);
  });

  return responsePromise;
}

test.before(async () => {
  const adminId = new mongoose.Types.ObjectId().toString();
  const regularUserId = new mongoose.Types.ObjectId().toString();
  activeCategoryId = new mongoose.Types.ObjectId().toString();
  secondCategoryId = new mongoose.Types.ObjectId().toString();
  inactiveCategoryId = new mongoose.Types.ObjectId().toString();

  db.admins.push({ _id: adminId, id: adminId, role: "admin", isActive: true, status: "active" });
  db.users.push({ _id: regularUserId, id: regularUserId, role: "user", isActive: true, status: "active" });
  db.categories.push(
    { _id: activeCategoryId, name: "Anarkali", status: "active", isActive: true },
    { _id: secondCategoryId, name: "Sarees", status: "active", isActive: true },
    { _id: inactiveCategoryId, name: "Archived", status: "inactive", isActive: true }
  );

  adminToken = jwt.sign({ id: adminId, role: "admin" }, process.env.JWT_SECRET);
  userToken = jwt.sign({ id: regularUserId, role: "user" }, process.env.JWT_SECRET);

  // Intercept Bunny Storage network requests
  globalThis.fetch = async (url, init = {}) => {
    const strUrl = String(url);
    if (strUrl.startsWith(process.env.BUNNY_STORAGE_ENDPOINT)) {
      const key = strUrl.slice(process.env.BUNNY_STORAGE_ENDPOINT.length).replace(/^\/+/, "");
      if (init.method === "PUT") {
        db.bunnyFiles.set(key, init.body);
        return new Response("", { status: 201 });
      }
      if (init.method === "DELETE") {
        if (db.bunnyFailDeletes.has(key)) {
          return new Response("Storage error", { status: 500 });
        }
        const existed = db.bunnyFiles.delete(key);
        return new Response("", { status: existed ? 200 : 404 });
      }
    }
    return originalFetch(url, init);
  };
});

test.after(() => {
  globalThis.fetch = originalFetch;
});

test.beforeEach(() => {
  db.carousels = [];
  db.bunnyFiles.clear();
  db.bunnyFailDeletes.clear();
  resetMigrationCheckForTests();
});

const buildCarouselFormData = ({ title, categoryId, status, sortOrder, imageCount = 2, alts } = {}) => {
  const fd = new FormData();
  if (title !== undefined) fd.append("title", title);
  if (categoryId !== undefined && categoryId !== null) fd.append("categoryId", categoryId);
  if (status !== undefined) fd.append("status", status);
  if (sortOrder !== undefined) fd.append("sortOrder", String(sortOrder));
  if (alts !== undefined) fd.append("alts", JSON.stringify(alts));
  for (let i = 0; i < imageCount; i += 1) {
    fd.append("images", new Blob([FAKE_JPEG_BUFFER], { type: "image/jpeg" }), `banner-${i + 1}.jpg`);
  }
  return fd;
};

test("Schema validates carousel structure and rejects invalid image URLs", () => {
  const valid = new Carousel({
    title: "Diwali Collection",
    categoryId: null,
    images: [{ url: "https://cdn.bunny.test/carousel/1.jpg", publicId: "carousel/1.jpg", alt: "", sortOrder: 1 }],
    status: "active",
    sortOrder: 1,
  });
  assert.equal(valid.validateSync(), undefined);

  const invalid = new Carousel({
    title: "Bad Carousel",
    images: [{ url: "not-a-url", publicId: "carousel/bad", sortOrder: 1 }],
  });
  assert.ok(invalid.validateSync()?.errors?.["images.0.url"]);
});

test("1 & 4. Admin creates homepage carousel with multiple images and retrieves primary active homepage carousel", async () => {
  const createRes1 = await requestApp("/api/carousel", {
    method: "POST",
    headers: { token: adminToken },
    body: buildCarouselFormData({
      title: "New Arrivals",
      status: "active",
      sortOrder: 2,
      imageCount: 2,
      alts: ["Secondary Slide 1", ""],
    }),
  });
  assert.equal(createRes1.status, 201);
  const created1 = createRes1.json;
  assert.equal(created1.data.categoryId, null);
  assert.equal(created1.data.images.length, 2);
  assert.ok(created1.data.images[0].publicId.startsWith("carousel/"));

  const createRes2 = await requestApp("/api/carousel", {
    method: "POST",
    headers: { token: adminToken },
    body: buildCarouselFormData({
      title: "Festive Collection",
      status: "active",
      sortOrder: 1,
      imageCount: 3,
      alts: ["Festive Banner 1", "Festive Banner 2", ""],
    }),
  });
  assert.equal(createRes2.status, 201);

  const homeRes = await requestApp("/api/carousel/home");
  assert.equal(homeRes.status, 200);
  const homeBody = homeRes.json;
  assert.equal(homeBody.data.title, "Festive Collection");
  assert.equal(homeBody.data.categoryId, null);
  assert.equal(homeBody.data.images.length, 5);
  // Alt fallback uses carousel title instead of meaningless names, and publicId is not exposed publicly
  assert.equal(homeBody.data.images[2].alt, "Festive Collection");
  assert.equal(homeBody.data.images[3].alt, "Secondary Slide 1");
  assert.equal(homeBody.data.images[4].alt, "New Arrivals");
  assert.equal(homeBody.data.images[0].publicId, undefined);
});

test("2, 5 & 12. Admin creates category carousel, rejects invalid or inactive category ID, and retrieves category carousel", async () => {
  const invalidRes = await requestApp("/api/carousel", {
    method: "POST",
    headers: { token: adminToken },
    body: buildCarouselFormData({ title: "Bad Cat", categoryId: "not-an-id", imageCount: 1 }),
  });
  assert.equal(invalidRes.status, 400);
  // Ensure Multer upload cleanup removed any orphaned Bunny object on validation error
  assert.equal(db.bunnyFiles.size, 0);

  const inactiveCatRes = await requestApp("/api/carousel", {
    method: "POST",
    headers: { token: adminToken },
    body: buildCarouselFormData({ title: "Inactive Cat", categoryId: inactiveCategoryId, imageCount: 1 }),
  });
  assert.equal(inactiveCatRes.status, 400);
  assert.equal(db.bunnyFiles.size, 0);

  const validRes = await requestApp("/api/carousel", {
    method: "POST",
    headers: { token: adminToken },
    body: buildCarouselFormData({ title: "Anarkali Collection", categoryId: activeCategoryId, imageCount: 2 }),
  });
  assert.equal(validRes.status, 201);

  const getCatRes = await requestApp(`/api/carousel/category/${activeCategoryId}`);
  assert.equal(getCatRes.status, 200);
  const getCatBody = getCatRes.json;
  assert.equal(getCatBody.data.title, "Anarkali Collection");
  assert.equal(String(getCatBody.data.categoryId), activeCategoryId);
  assert.equal(getCatBody.data.images.length, 2);

  // Category with no carousel returns null cleanly (no fallback to homepage or another category)
  const emptyCatRes = await requestApp(`/api/carousel/category/${secondCategoryId}`);
  assert.equal(emptyCatRes.status, 200);
  const emptyCatBody = emptyCatRes.json;
  assert.equal(emptyCatBody.data, null);
});

test("6, 7 & 11. Update title, change category, activate/deactivate & public filtering", async () => {
  const createRes = await requestApp("/api/carousel", {
    method: "POST",
    headers: { token: adminToken },
    body: buildCarouselFormData({ title: "Initial Title", categoryId: activeCategoryId, imageCount: 1 }),
  });
  const created = createRes.json.data;

  const updateRes = await requestApp(`/api/carousel/${created._id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", token: adminToken },
    body: JSON.stringify({
      title: "Wedding Sarees",
      categoryId: secondCategoryId,
      status: "inactive",
      sortOrder: 3,
    }),
  });
  assert.equal(updateRes.status, 200);
  const updated = updateRes.json.data;
  assert.equal(updated.title, "Wedding Sarees");
  assert.equal(String(updated.categoryId), secondCategoryId);
  assert.equal(updated.status, "inactive");
  assert.equal(updated.sortOrder, 3);

  // Public request for inactive carousel must NOT expose it
  const publicSareeRes = await requestApp(`/api/carousel/category/${secondCategoryId}`);
  assert.equal(publicSareeRes.status, 200);
  assert.equal(publicSareeRes.json.data, null);

  // Re-activate -> visible again
  const reactivateRes = await requestApp(`/api/carousel/${created._id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", token: adminToken },
    body: JSON.stringify({ status: "active" }),
  });
  assert.equal(reactivateRes.status, 200);
  const publicAfter = (await requestApp(`/api/carousel/category/${secondCategoryId}`)).json;
  assert.equal(publicAfter.data.title, "Wedding Sarees");
});

test("3, 8, 9 & 10. Upload additional images, reorder images, delete single image (+ Bunny fail safety), and delete carousel", async () => {
  const createRes = await requestApp("/api/carousel", {
    method: "POST",
    headers: { token: adminToken },
    body: buildCarouselFormData({ title: "Homepage Mix", imageCount: 2 }),
  });
  const created = createRes.json.data;

  // Upload 1 more image
  const uploadFd = new FormData();
  uploadFd.append("images", new Blob([FAKE_JPEG_BUFFER], { type: "image/jpeg" }), "banner-3.jpg");
  uploadFd.append("alts", JSON.stringify(["Third Slide"]));
  const addImgRes = await requestApp(`/api/carousel/${created._id}/images`, {
    method: "POST",
    headers: { token: adminToken },
    body: uploadFd,
  });
  assert.equal(addImgRes.status, 200);
  const afterUpload = addImgRes.json.data;
  assert.equal(afterUpload.images.length, 3);
  assert.equal(db.bunnyFiles.size, 3);

  // Reorder images: move 3rd to 1st
  const [img1, img2, img3] = afterUpload.images;
  const reorderRes = await requestApp(`/api/carousel/${created._id}/images/reorder`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", token: adminToken },
    body: JSON.stringify({
      orderedImageIds: [img3._id, img1._id, img2._id],
    }),
  });
  assert.equal(reorderRes.status, 200);
  const reordered = reorderRes.json.data;
  assert.deepEqual(
    reordered.images.map((i) => i._id),
    [img3._id, img1._id, img2._id]
  );
  assert.deepEqual(
    reordered.images.map((i) => i.sortOrder),
    [1, 2, 3]
  );

  // Verify public home endpoint returns images in persisted sortOrder
  const publicHome = (await requestApp("/api/carousel/home")).json.data;
  assert.equal(publicHome.images[0].alt, "Third Slide");

  // Simulate Bunny failure on single image delete -> does NOT silently pretend success or remove DB ref
  db.bunnyFailDeletes.add(img2.publicId);
  const failDelImgRes = await requestApp(`/api/carousel/${created._id}/images/${img2._id}`, {
    method: "DELETE",
    headers: { token: adminToken },
  });
  assert.equal(failDelImgRes.status, 502);
  assert.equal(db.carousels[0].images.length, 3);

  // Allow Bunny delete and delete single image cleanly
  db.bunnyFailDeletes.delete(img2.publicId);
  const delImgRes = await requestApp(`/api/carousel/${created._id}/images/${img2._id}`, {
    method: "DELETE",
    headers: { token: adminToken },
  });
  assert.equal(delImgRes.status, 200);
  const afterSingleDel = delImgRes.json.data;
  assert.equal(afterSingleDel.images.length, 2);
  assert.equal(db.bunnyFiles.has(img2.publicId), false);

  // Delete entire carousel -> removes doc and all remaining Bunny files
  const delCarouselRes = await requestApp(`/api/carousel/${created._id}`, {
    method: "DELETE",
    headers: { token: adminToken },
  });
  assert.equal(delCarouselRes.status, 200);
  assert.equal(db.carousels.length, 0);
  assert.equal(db.bunnyFiles.size, 0);
});

test("13 & 15. Unauthorized admin requests blocked (401/403) and empty carousel cannot be created or activated", async () => {
  // Unauthenticated admin request
  const unauthRes = await requestApp("/api/carousel/admin/all");
  assert.equal(unauthRes.status, 401);

  // Non-admin user token
  const nonAdminRes = await requestApp("/api/carousel/admin/all", {
    headers: { token: userToken },
  });
  assert.equal(nonAdminRes.status, 403);

  // Cannot create carousel without images
  const emptyCreateRes = await requestApp("/api/carousel", {
    method: "POST",
    headers: { token: adminToken },
    body: buildCarouselFormData({ title: "No Images Carousel", imageCount: 0 }),
  });
  assert.equal(emptyCreateRes.status, 400);

  // Create with 1 image, delete that image -> status becomes inactive and cannot be activated while empty
  const created = (
    await requestApp("/api/carousel", {
      method: "POST",
      headers: { token: adminToken },
      body: buildCarouselFormData({ title: "Single Img Carousel", imageCount: 1 }),
    })
  ).json.data;

  const delLastImg = await requestApp(`/api/carousel/${created._id}/images/${created.images[0]._id}`, {
    method: "DELETE",
    headers: { token: adminToken },
  });
  assert.equal(delLastImg.status, 200);
  const emptied = delLastImg.json.data;
  assert.equal(emptied.images.length, 0);
  assert.equal(emptied.status, "inactive");

  const activateEmptyRes = await requestApp(`/api/carousel/${created._id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", token: adminToken },
    body: JSON.stringify({ status: "active" }),
  });
  assert.equal(activateEmptyRes.status, 400);
});

test("Backward compatibility: /api/carousel/all returns active homepage image URLs and migration upgrades legacy singleton docs", async () => {
  // Create active homepage carousel and verify /api/carousel/all
  await requestApp("/api/carousel", {
    method: "POST",
    headers: { token: adminToken },
    body: buildCarouselFormData({ title: "Main Home", imageCount: 2 }),
  });
  const legacyEndpointRes = await requestApp("/api/carousel/all");
  assert.equal(legacyEndpointRes.status, 200);
  const legacyBody = legacyEndpointRes.json;
  assert.equal(legacyBody.data.length, 2);
  assert.ok(legacyBody.data[0].startsWith("https://cdn.bunny.test/carousel/"));

  // Test ensureMigratedCarousels against a simulated legacy singleton document
  const legacyId = new mongoose.Types.ObjectId();
  const legacyDocs = [
    {
      _id: legacyId,
      images: [
        "https://aadviecomassets.b-cdn.net/carousel/old-1.jpg",
        "https://aadviecomassets.b-cdn.net/carousel/old-2.jpg",
      ],
    },
  ];
  const updatedRecords = [];
  const originalCollection = Carousel.collection;
  Carousel.collection = {
    find: () => ({ toArray: async () => legacyDocs }),
    updateOne: async (filter, update) => {
      updatedRecords.push({ filter, update });
    },
  };

  try {
    const migratedCount = await ensureMigratedCarousels();
    assert.equal(migratedCount, 1);
    assert.equal(updatedRecords.length, 1);
    const setFields = updatedRecords[0].update.$set;
    assert.equal(setFields.title, "Homepage Carousel");
    assert.equal(setFields.categoryId, null);
    assert.equal(setFields.status, "active");
    assert.equal(setFields.sortOrder, 1);
    assert.equal(setFields.images.length, 2);
    assert.equal(setFields.images[0].url, "https://aadviecomassets.b-cdn.net/carousel/old-1.jpg");
    assert.equal(setFields.images[0].publicId, "carousel/old-1.jpg");
    assert.equal(setFields.images[0].sortOrder, 1);
    assert.equal(setFields.images[1].sortOrder, 2);
  } finally {
    Carousel.collection = originalCollection;
  }
});

test("Admin can list & reorder carousels cleanly via /admin/all and /reorder", async () => {
  const c1 = (
    await requestApp("/api/carousel", {
      method: "POST",
      headers: { token: adminToken },
      body: buildCarouselFormData({ title: "Carousel A", sortOrder: 1, imageCount: 1 }),
    })
  ).json.data;

  const c2 = (
    await requestApp("/api/carousel", {
      method: "POST",
      headers: { token: adminToken },
      body: buildCarouselFormData({ title: "Carousel B", sortOrder: 2, imageCount: 1 }),
    })
  ).json.data;

  const listRes = await requestApp("/api/carousel/admin/all", {
    headers: { token: adminToken },
  });
  assert.equal(listRes.status, 200);
  assert.equal(listRes.json.total, 2);

  const reorderRes = await requestApp("/api/carousel/reorder", {
    method: "PUT",
    headers: { "Content-Type": "application/json", token: adminToken },
    body: JSON.stringify({ orderedIds: [c2._id, c1._id] }),
  });
  assert.equal(reorderRes.status, 200);
  assert.equal(reorderRes.json.data[0].title, "Carousel B");
  assert.equal(reorderRes.json.data[0].sortOrder, 1);

  // Public homepage endpoint now picks Carousel B since it has the lowest sortOrder
  const homeRes = await requestApp("/api/carousel/home");
  assert.equal(homeRes.json.data.title, "Carousel B");
});
