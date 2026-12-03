import Color from "../Models/Color.js";
import { ensureSeededColors } from "../Utils/seedColors.js";
import { handleControllerError } from "../Utils/validation.js";

// GET /api/colors — Public read-only list of active system-controlled Main Colors
export const getAllColors = async (_req, res) => {
  try {
    let colors = await Color.find({ isActive: true })
      .sort({ sortOrder: 1 })
      .select("_id name slug sortOrder isActive hex border isLight isMulticolor")
      .lean();

    if (!colors || colors.length === 0) {
      colors = await ensureSeededColors();
    }

    return res.json({
      success: true,
      count: colors.length,
      data: colors,
    });
  } catch (error) {
    return handleControllerError(res, error, "Get All Colors Error");
  }
};
