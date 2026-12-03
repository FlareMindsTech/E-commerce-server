import Color from "../Models/Color.js";

export const MAIN_COLORS_CATALOG = [
  { sortOrder: 1, name: "Black", slug: "black", hex: "#181416" },
  { sortOrder: 2, name: "White", slug: "white", hex: "#faf7f2", border: "#dcd1c4", isLight: true },
  { sortOrder: 3, name: "Red", slug: "red", hex: "#b91c2c" },
  { sortOrder: 4, name: "Maroon", slug: "maroon", hex: "#822735" },
  { sortOrder: 5, name: "Pink", slug: "pink", hex: "#ec6c9f" },
  { sortOrder: 6, name: "Rose", slug: "rose", hex: "#b56576" },
  { sortOrder: 7, name: "Magenta", slug: "magenta", hex: "#c2185b" },
  { sortOrder: 8, name: "Purple", slug: "purple", hex: "#6a307d" },
  { sortOrder: 9, name: "Lavender", slug: "lavender", hex: "#a78bfa", isLight: true },
  { sortOrder: 10, name: "Blue", slug: "blue", hex: "#1d4ed8" },
  { sortOrder: 11, name: "Navy Blue", slug: "navy-blue", hex: "#172554" },
  { sortOrder: 12, name: "Sky Blue", slug: "sky-blue", hex: "#5ba4cf" },
  { sortOrder: 13, name: "Green", slug: "green", hex: "#15803d" },
  { sortOrder: 14, name: "Dark Green", slug: "dark-green", hex: "#0f4c3a" },
  { sortOrder: 15, name: "Mint Green", slug: "mint-green", hex: "#6ee7b7", isLight: true },
  { sortOrder: 16, name: "Yellow", slug: "yellow", hex: "#eab308", isLight: true },
  { sortOrder: 17, name: "Mustard", slug: "mustard", hex: "#ca8a04" },
  { sortOrder: 18, name: "Orange", slug: "orange", hex: "#d9531e" },
  { sortOrder: 19, name: "Peach", slug: "peach", hex: "#f4a28c", isLight: true },
  { sortOrder: 20, name: "Brown", slug: "brown", hex: "#78350f" },
  { sortOrder: 21, name: "Beige", slug: "beige", hex: "#d6c3a5", border: "#c4b092", isLight: true },
  { sortOrder: 22, name: "Cream", slug: "cream", hex: "#f5ebd6", border: "#d8cbb0", isLight: true },
  { sortOrder: 23, name: "Gold", slug: "gold", hex: "#c5a059" },
  { sortOrder: 24, name: "Silver", slug: "silver", hex: "#9ca3af", border: "#7e8591", isLight: true },
  { sortOrder: 25, name: "Grey", slug: "grey", hex: "#6b7280" },
  { sortOrder: 26, name: "Teal", slug: "teal", hex: "#0d9488" },
  { sortOrder: 27, name: "Turquoise", slug: "turquoise", hex: "#14b8a6" },
  { sortOrder: 28, name: "Wine", slug: "wine", hex: "#5b1929" },
  { sortOrder: 29, name: "Coral", slug: "coral", hex: "#f26b5b" },
  { sortOrder: 30, name: "Multicolor", slug: "multicolor", hex: "#c5a059", isMulticolor: true },
];

const EXACT_LEGACY_SYNONYMS = {
  gray: "grey",
  "navy": "navy-blue",
  "off white": "white",
  "off-white": "white",
  multi: "multicolor",
  "multi color": "multicolor",
  "multi-color": "multicolor",
};

/**
 * Maps an exact or unambiguously synonymous legacy color string to a canonical
 * Main Color slug. Returns null if ambiguous or unrecognized (never guesses).
 */
export const mapLegacyColorToSlug = (rawColor) => {
  if (!rawColor || typeof rawColor !== "string") return null;
  const cleaned = rawColor.trim().toLowerCase().replace(/\s+/g, " ");
  if (!cleaned) return null;

  const exactMatch = MAIN_COLORS_CATALOG.find(
    (c) => c.name.toLowerCase() === cleaned || c.slug === cleaned
  );
  if (exactMatch) return exactMatch.slug;

  return EXACT_LEGACY_SYNONYMS[cleaned] || null;
};

/**
 * Idempotently seeds all 30 system-controlled Main Colors in exact sortOrder.
 */
export const ensureSeededColors = async ({ force = false } = {}) => {
  if (!force) {
    const activeCount = await Color.countDocuments({
      slug: { $in: MAIN_COLORS_CATALOG.map((c) => c.slug) },
      isActive: true,
    });
    if (activeCount === MAIN_COLORS_CATALOG.length) {
      return Color.find({ isActive: true }).sort({ sortOrder: 1 }).lean();
    }
  }

  const ops = MAIN_COLORS_CATALOG.map((item) => ({
    updateOne: {
      filter: { slug: item.slug },
      update: {
        $set: {
          name: item.name,
          slug: item.slug,
          sortOrder: item.sortOrder,
          isActive: true,
          hex: item.hex,
          border: item.border || "",
          isLight: Boolean(item.isLight),
          isMulticolor: Boolean(item.isMulticolor),
        },
      },
      upsert: true,
    },
  }));

  await Color.bulkWrite(ops, { ordered: true });
  return Color.find({ isActive: true }).sort({ sortOrder: 1 }).lean();
};
