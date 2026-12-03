import mongoose from "mongoose";
import Carousel from "../Models/Carousel.js";
import { extractBunnyStoragePath } from "./bunny.js";

/**
 * Normalizes a legacy image entry (raw URL string or partial object) into the
 * structured carousel image subdocument format without discarding existing URLs.
 */
export function normalizeLegacyImageEntry(entry, index = 0) {
  if (typeof entry === "string") {
    const url = entry.trim();
    if (!url) return null;
    const publicId = extractBunnyStoragePath(url) || url;
    return {
      _id: new mongoose.Types.ObjectId(),
      url,
      publicId,
      alt: "",
      sortOrder: index + 1,
    };
  }

  if (entry && typeof entry === "object" && typeof entry.url === "string") {
    const url = entry.url.trim();
    if (!url) return null;
    const publicId =
      (typeof entry.publicId === "string" && entry.publicId.trim()) ||
      extractBunnyStoragePath(url) ||
      url;
    const rawOrder = Number(entry.sortOrder);
    return {
      _id: entry._id || new mongoose.Types.ObjectId(),
      url,
      publicId,
      alt: typeof entry.alt === "string" ? entry.alt.trim() : "",
      sortOrder: Number.isInteger(rawOrder) && rawOrder >= 1 ? rawOrder : index + 1,
    };
  }

  return null;
}

/**
 * Safely migrates any legacy singleton Carousel documents ({ images: ["https://..."] })
 * in MongoDB into the structured multi-carousel schema with zero image loss.
 */
export async function ensureMigratedCarousels() {
  if (!Carousel?.collection) return 0;

  const legacyDocs = await Carousel.collection
    .find({
      $or: [
        { title: { $exists: false } },
        { title: null },
        { title: "" },
        { status: { $exists: false } },
        { sortOrder: { $exists: false } },
        { categoryId: { $exists: false } },
        { "images.0": { $type: "string" } },
      ],
    })
    .toArray();

  if (!legacyDocs || legacyDocs.length === 0) return 0;

  let migratedCount = 0;

  for (let i = 0; i < legacyDocs.length; i += 1) {
    const doc = legacyDocs[i];
    const rawImages = Array.isArray(doc.images) ? doc.images : [];
    const normalizedImages = rawImages
      .map((item, idx) => normalizeLegacyImageEntry(item, idx))
      .filter(Boolean)
      .map((img, idx) => ({ ...img, sortOrder: idx + 1 }));

    const title =
      typeof doc.title === "string" && doc.title.trim()
        ? doc.title.trim()
        : legacyDocs.length > 1
          ? `Homepage Carousel ${i + 1}`
          : "Homepage Carousel";

    const status =
      doc.status === "active" || doc.status === "inactive"
        ? doc.status
        : normalizedImages.length > 0
          ? "active"
          : "inactive";

    const rawSortOrder = Number(doc.sortOrder);
    const sortOrder =
      Number.isInteger(rawSortOrder) && rawSortOrder >= 1 ? rawSortOrder : i + 1;

    await Carousel.collection.updateOne(
      { _id: doc._id },
      {
        $set: {
          title,
          categoryId: doc.categoryId ?? null,
          images: normalizedImages,
          status: normalizedImages.length === 0 ? "inactive" : status,
          sortOrder,
          updatedAt: new Date(),
        },
      }
    );

    migratedCount += 1;
  }

  return migratedCount;
}
