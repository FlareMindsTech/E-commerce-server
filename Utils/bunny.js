import multer from "multer";
import path from "path";
import crypto from "crypto";
import dotenv from "dotenv";

dotenv.config();

const storageEndpoint = (process.env.BUNNY_STORAGE_ENDPOINT || "").replace(/\/+$/, "");
const storageAccessKey = process.env.BUNNY_STORAGE_ACCESS_KEY;
const cdnUrl = (process.env.BUNNY_CDN_URL || "").replace(/\/+$/, "");

/**
 * Upload a buffer to Bunny Storage
 * @param {Buffer} buffer
 * @param {string} relativePath - e.g. "products/xyz.jpg"
 * @param {string} mimeType
 * @returns {Promise<string>} Public CDN URL
 */
export async function uploadToBunny(buffer, relativePath, mimeType = "application/octet-stream") {
  if (!storageEndpoint || !storageAccessKey) {
    throw new Error("Bunny storage credentials (BUNNY_STORAGE_ENDPOINT, BUNNY_STORAGE_ACCESS_KEY) are missing in environment variables.");
  }

  const cleanPath = relativePath.replace(/^\/+/, "");
  const uploadUrl = `${storageEndpoint}/${cleanPath}`;

  const res = await fetch(uploadUrl, {
    method: "PUT",
    headers: {
      AccessKey: storageAccessKey,
      "Content-Type": mimeType || "application/octet-stream",
    },
    body: buffer,
  });

  if (!res.ok) {
    const errorText = await res.text().catch(() => "");
    throw new Error(`Bunny storage upload failed (${res.status} ${res.statusText}): ${errorText}`);
  }

  return `${cdnUrl}/${cleanPath}`;
}

/**
 * Extract the normalized relative storage path (key) from a Bunny CDN URL or path.
 * @param {string} pathOrUrl
 * @returns {string}
 */
export function extractBunnyStoragePath(pathOrUrl) {
  if (!pathOrUrl || typeof pathOrUrl !== "string") return "";

  let relativePath = pathOrUrl.trim();
  if (!relativePath) return "";

  if (relativePath.startsWith("http://") || relativePath.startsWith("https://")) {
    try {
      const parsed = new URL(relativePath);
      relativePath = parsed.pathname;
    } catch {
      // ignore parsing error, use raw string
    }
  }

  return relativePath.replace(/^\/+/, "");
}

/**
 * Delete a file from Bunny Storage by relative path or full URL
 * @param {string} pathOrUrl - e.g. "products/xyz.jpg" or "https://aadviecomassets.b-cdn.net/products/xyz.jpg"
 * @returns {Promise<boolean>}
 */
export async function deleteFromBunny(pathOrUrl) {
  if (!pathOrUrl || !storageEndpoint || !storageAccessKey) return false;

  const cleanPath = extractBunnyStoragePath(pathOrUrl);
  if (!cleanPath) return false;
  const deleteUrl = `${storageEndpoint}/${cleanPath}`;

  try {
    const res = await fetch(deleteUrl, {
      method: "DELETE",
      headers: {
        AccessKey: storageAccessKey,
      },
    });

    return res.ok || res.status === 404;
  } catch (error) {
    console.error(`Failed to delete file from Bunny Storage (${cleanPath}):`, error.message);
    return false;
  }
}

const ALLOWED_FOLDERS = new Set(["products", "carousel", "profile", "categories", "about", "uploads"]);
const ALLOWED_EXT_TO_MIME = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".avif": "image/avif",
};

export function detectImageTypeFromBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { ext: ".jpg", mime: "image/jpeg" };
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return { ext: ".png", mime: "image/png" };
  }
  // WebP: RIFF....WEBP
  if (
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { ext: ".webp", mime: "image/webp" };
  }
  // AVIF: ....ftypavif or ....ftypavis
  if (buffer.subarray(4, 8).toString("ascii") === "ftyp") {
    const brand = buffer.subarray(8, 12).toString("ascii").toLowerCase();
    if (brand === "avif" || brand === "avis" || brand === "mif1") {
      return { ext: ".avif", mime: "image/avif" };
    }
  }
  return null;
}

/**
 * Custom Multer Storage Engine for Bunny Storage
 */
class BunnyStorageEngine {
  constructor(options = {}) {
    this.folder = options.folder;
  }

  _handleFile(req, file, cb) {
    const chunks = [];
    file.stream.on("data", (chunk) => chunks.push(chunk));
    file.stream.on("error", (err) => cb(err));
    file.stream.on("end", async () => {
      try {
        const buffer = Buffer.concat(chunks);
        const detected = detectImageTypeFromBuffer(buffer);
        if (!detected) {
          const err = new Error("Unsupported or corrupted image file content");
          err.status = 400;
          return cb(err);
        }

        // Determine destination folder from whitelist only (never trust raw req.body.folder paths)
        let candidateFolder = "uploads";
        if (typeof this.folder === "function") {
          candidateFolder = this.folder(req, file);
        } else if (this.folder) {
          candidateFolder = this.folder;
        } else if (req.baseUrl) {
          if (req.baseUrl.includes("product")) candidateFolder = "products";
          else if (req.baseUrl.includes("carousel")) candidateFolder = "carousel";
          else if (req.baseUrl.includes("user")) candidateFolder = "profile";
          else if (req.baseUrl.includes("categor")) candidateFolder = "categories";
          else if (req.baseUrl.includes("about")) candidateFolder = "about";
        } else if (typeof req.body?.folder === "string") {
          candidateFolder = req.body.folder.trim().toLowerCase();
        }

        const folder = ALLOWED_FOLDERS.has(candidateFolder) ? candidateFolder : "uploads";
        const uniqueName = `${Date.now()}-${crypto.randomBytes(6).toString("hex")}${detected.ext}`;
        const relativePath = `${folder}/${uniqueName}`;

        const publicUrl = await uploadToBunny(buffer, relativePath, detected.mime);

        cb(null, {
          path: publicUrl,
          url: publicUrl,
          filename: relativePath,
          public_id: relativePath,
          size: buffer.length,
          mimetype: detected.mime,
        });
      } catch (err) {
        cb(err);
      }
    });
  }

  _removeFile(req, file, cb) {
    if (file.filename) {
      deleteFromBunny(file.filename)
        .then(() => cb(null))
        .catch(cb);
    } else {
      cb(null);
    }
  }
}

const fileFilter = (req, file, cb) => {
  const ext = path.extname(file.originalname || "").toLowerCase();
  const mime = (file.mimetype || "").toLowerCase();

  // Explicitly block SVG and arbitrary MIME types
  if (ext === ".svg" || mime.includes("svg") || !ALLOWED_EXT_TO_MIME[ext]) {
    const err = new Error("Only .jpg, .jpeg, .png, .webp, and .avif image files are allowed");
    err.status = 400;
    return cb(err, false);
  }

  if (mime !== ALLOWED_EXT_TO_MIME[ext] && !(ext === ".jpg" && mime === "image/jpg")) {
    const err = new Error("Image file extension does not match its MIME type");
    err.status = 400;
    return cb(err, false);
  }

  cb(null, true);
};

export const upload = multer({
  storage: new BunnyStorageEngine(),
  fileFilter,
  limits: {
    fileSize: Number(process.env.UPLOAD_MAX_FILE_SIZE || 15 * 1024 * 1024),
    files: Number(process.env.UPLOAD_MAX_FILES || 10),
  },
});

export default upload;
