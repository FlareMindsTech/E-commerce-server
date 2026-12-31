import express from "express";
import Product from "../Models/Product.js";
import { handleControllerError } from "../Utils/validation.js";

const router = express.Router();
const PAGES = ["", "/products", "/about", "/contact", "/faq", "/shipping-policy", "/cancellation-refunds"];

const storeAddress = () => {
  const first = String(process.env.FRONTEND_URL || "").split(",")[0].trim().replace(/\/+$/, "");
  return /^https:\/\/[^\s/<>&"']+$/.test(first) ? first : "https://labelaadvi.com";
};

// The store's robots.txt points search engines here
router.get("/sitemap.xml", async (_req, res) => {
  try {
    const products = await Product.find({ isActive: { $ne: false }, status: "Available" })
      .select("_id updatedAt")
      .sort({ updatedAt: -1 })
      .limit(45000)
      .lean();
    const base = storeAddress();
    const entries = [
      ...PAGES.map((page) => `<url><loc>${base}${page || "/"}</loc></url>`),
      ...products.map((p) => {
        const changed = p.updatedAt ? `<lastmod>${new Date(p.updatedAt).toISOString()}</lastmod>` : "";
        return `<url><loc>${base}/product/${p._id}</loc>${changed}</url>`;
      }),
    ];
    res
      .type("application/xml")
      .set("Cache-Control", "public, max-age=3600")
      .send(
        `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries.join("\n")}\n</urlset>\n`
      );
  } catch (error) {
    return handleControllerError(res, error, "Sitemap Error");
  }
});

export default router;
