import Faq from "../Models/Faq.js";
import {
  asNonEmptyString,
  asOptionalString,
  handleControllerError,
  isValidObjectId,
} from "../Utils/validation.js";

const MAX_QUESTION_LEN = 300;
const MAX_ANSWER_LEN = 3000;
const MAX_CATEGORY_LEN = 80;
const MAX_SORT_ORDER = 100000;

const formatPublicFaq = (faq) => ({
  _id: faq._id,
  question: faq.question,
  answer: faq.answer,
  sortOrder: faq.sortOrder,
});

const parseStrictSortOrder = (rawValue) => {
  if (rawValue === undefined || rawValue === null || rawValue === "") {
    return { provided: false, value: null, error: null };
  }
  const num = Number(rawValue);
  if (!Number.isInteger(num) || num < 1 || num > MAX_SORT_ORDER) {
    return {
      provided: true,
      value: null,
      error: `Sort order must be a whole number between 1 and ${MAX_SORT_ORDER}`,
    };
  }
  return { provided: true, value: num, error: null };
};

const parseStrictBoolean = (rawValue) => {
  if (typeof rawValue === "boolean") {
    return { valid: true, value: rawValue };
  }
  if (typeof rawValue === "string") {
    const normalized = rawValue.trim().toLowerCase();
    if (normalized === "true") return { valid: true, value: true };
    if (normalized === "false") return { valid: true, value: false };
  }
  return { valid: false, value: null };
};

/**
 * Public: Get active FAQs sorted by sortOrder ascending
 * GET /api/faqs
 */
export const getPublicFaqs = async (_req, res) => {
  try {
    const faqs = await Faq.find({ isActive: true })
      .sort({ sortOrder: 1, createdAt: 1, _id: 1 })
      .select("_id question answer sortOrder")
      .lean();

    return res.status(200).json({
      success: true,
      count: faqs.length,
      data: faqs.map(formatPublicFaq),
    });
  } catch (error) {
    return handleControllerError(res, error, "Get Public FAQs Error");
  }
};

/**
 * Admin: Get all FAQs (active + inactive) sorted by sortOrder ascending
 * GET /api/faqs/admin
 */
export const getAdminFaqs = async (req, res) => {
  try {
    const filter = {};
    if (req.query?.status === "active") filter.isActive = true;
    if (req.query?.status === "inactive") filter.isActive = false;

    const categoryFilter = asOptionalString(req.query?.category);
    if (categoryFilter && categoryFilter !== "all") {
      filter.category = categoryFilter;
    }

    const faqs = await Faq.find(filter)
      .sort({ sortOrder: 1, createdAt: 1, _id: 1 })
      .lean();

    return res.status(200).json({
      success: true,
      total: faqs.length,
      data: faqs,
    });
  } catch (error) {
    return handleControllerError(res, error, "Get Admin FAQs Error");
  }
};

/**
 * Admin: Create a new FAQ
 * POST /api/faqs
 */
export const createFaq = async (req, res) => {
  try {
    const { question, answer, category, sortOrder, isActive } = req.body || {};

    const cleanQuestion = asNonEmptyString(question);
    if (!cleanQuestion) {
      return res.status(400).json({
        success: false,
        message: "Question is required",
      });
    }
    if (cleanQuestion.length > MAX_QUESTION_LEN) {
      return res.status(400).json({
        success: false,
        message: `Question cannot exceed ${MAX_QUESTION_LEN} characters`,
      });
    }

    const cleanAnswer = asNonEmptyString(answer);
    if (!cleanAnswer) {
      return res.status(400).json({
        success: false,
        message: "Answer is required",
      });
    }
    if (cleanAnswer.length > MAX_ANSWER_LEN) {
      return res.status(400).json({
        success: false,
        message: `Answer cannot exceed ${MAX_ANSWER_LEN} characters`,
      });
    }

    let cleanCategory = "General";
    if (category !== undefined && category !== null) {
      const parsedCat = asOptionalString(category);
      if (parsedCat === null) {
        return res.status(400).json({
          success: false,
          message: "Category must be a string",
        });
      }
      if (parsedCat.length > MAX_CATEGORY_LEN) {
        return res.status(400).json({
          success: false,
          message: `Category cannot exceed ${MAX_CATEGORY_LEN} characters`,
        });
      }
      cleanCategory = parsedCat || "General";
    }

    const parsedOrder = parseStrictSortOrder(sortOrder);
    if (parsedOrder.error) {
      return res.status(400).json({
        success: false,
        message: parsedOrder.error,
      });
    }

    let resolvedOrder = parsedOrder.value;
    if (!parsedOrder.provided) {
      const highest = await Faq.findOne({}).sort({ sortOrder: -1 }).select("sortOrder").lean();
      resolvedOrder = highest?.sortOrder ? highest.sortOrder + 1 : 1;
    }

    let resolvedIsActive = true;
    if (isActive !== undefined) {
      const parsedActive = parseStrictBoolean(isActive);
      if (!parsedActive.valid) {
        return res.status(400).json({
          success: false,
          message: "isActive must be a boolean",
        });
      }
      resolvedIsActive = parsedActive.value;
    }

    const created = await Faq.create({
      question: cleanQuestion,
      answer: cleanAnswer,
      category: cleanCategory,
      sortOrder: resolvedOrder,
      isActive: resolvedIsActive,
    });

    return res.status(201).json({
      success: true,
      message: "FAQ created successfully",
      data: created.toObject ? created.toObject() : created,
    });
  } catch (error) {
    return handleControllerError(res, error, "Create FAQ Error");
  }
};

/**
 * Admin: Update an existing FAQ (preserves untouched fields)
 * PUT /api/faqs/:id
 */
export const updateFaq = async (req, res) => {
  try {
    const id = String(req.params.id || "");
    if (!isValidObjectId(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid FAQ ID",
      });
    }

    const faq = await Faq.findById(id);
    if (!faq) {
      return res.status(404).json({
        success: false,
        message: "FAQ not found",
      });
    }

    const { question, answer, category, sortOrder, isActive } = req.body || {};

    if (question !== undefined) {
      const cleanQuestion = asNonEmptyString(question);
      if (!cleanQuestion) {
        return res.status(400).json({
          success: false,
          message: "Question cannot be empty",
        });
      }
      if (cleanQuestion.length > MAX_QUESTION_LEN) {
        return res.status(400).json({
          success: false,
          message: `Question cannot exceed ${MAX_QUESTION_LEN} characters`,
        });
      }
      faq.question = cleanQuestion;
    }

    if (answer !== undefined) {
      const cleanAnswer = asNonEmptyString(answer);
      if (!cleanAnswer) {
        return res.status(400).json({
          success: false,
          message: "Answer cannot be empty",
        });
      }
      if (cleanAnswer.length > MAX_ANSWER_LEN) {
        return res.status(400).json({
          success: false,
          message: `Answer cannot exceed ${MAX_ANSWER_LEN} characters`,
        });
      }
      faq.answer = cleanAnswer;
    }

    if (category !== undefined) {
      if (category === null) {
        faq.category = "General";
      } else {
        const parsedCat = asOptionalString(category);
        if (parsedCat === null) {
          return res.status(400).json({
            success: false,
            message: "Category must be a string",
          });
        }
        if (parsedCat.length > MAX_CATEGORY_LEN) {
          return res.status(400).json({
            success: false,
            message: `Category cannot exceed ${MAX_CATEGORY_LEN} characters`,
          });
        }
        faq.category = parsedCat || "General";
      }
    }

    if (sortOrder !== undefined) {
      const parsedOrder = parseStrictSortOrder(sortOrder);
      if (parsedOrder.error || !parsedOrder.provided) {
        return res.status(400).json({
          success: false,
          message: parsedOrder.error || "Sort order must be a whole number at least 1",
        });
      }
      faq.sortOrder = parsedOrder.value;
    }

    if (isActive !== undefined) {
      const parsedActive = parseStrictBoolean(isActive);
      if (!parsedActive.valid) {
        return res.status(400).json({
          success: false,
          message: "isActive must be a boolean",
        });
      }
      faq.isActive = parsedActive.value;
    }

    await faq.save();

    return res.status(200).json({
      success: true,
      message: "FAQ updated successfully",
      data: faq.toObject ? faq.toObject() : faq,
    });
  } catch (error) {
    return handleControllerError(res, error, "Update FAQ Error");
  }
};

/**
 * Admin: Toggle or explicitly set FAQ active/inactive status
 * PATCH /api/faqs/:id/status
 */
export const toggleFaqStatus = async (req, res) => {
  try {
    const id = String(req.params.id || "");
    if (!isValidObjectId(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid FAQ ID",
      });
    }

    const faq = await Faq.findById(id);
    if (!faq) {
      return res.status(404).json({
        success: false,
        message: "FAQ not found",
      });
    }

    if (req.body && req.body.isActive !== undefined) {
      const parsedActive = parseStrictBoolean(req.body.isActive);
      if (!parsedActive.valid) {
        return res.status(400).json({
          success: false,
          message: "isActive must be a boolean",
        });
      }
      faq.isActive = parsedActive.value;
    } else {
      faq.isActive = !faq.isActive;
    }

    await faq.save();

    return res.status(200).json({
      success: true,
      message: `FAQ ${faq.isActive ? "activated" : "deactivated"} successfully`,
      data: faq.toObject ? faq.toObject() : faq,
    });
  } catch (error) {
    return handleControllerError(res, error, "Toggle FAQ Status Error");
  }
};

/**
 * Admin: Delete an FAQ
 * DELETE /api/faqs/:id
 */
export const deleteFaq = async (req, res) => {
  try {
    const id = String(req.params.id || "");
    if (!isValidObjectId(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid FAQ ID",
      });
    }

    const deleted = await Faq.findByIdAndDelete(id);
    if (!deleted) {
      return res.status(404).json({
        success: false,
        message: "FAQ not found",
      });
    }

    return res.status(200).json({
      success: true,
      message: "FAQ deleted successfully",
      data: { _id: deleted._id },
    });
  } catch (error) {
    return handleControllerError(res, error, "Delete FAQ Error");
  }
};
