import Report from "../Models/Report.js";
import User from "../Models/User.js";
import Admin from "../Models/Admin.js";
import { sendEmail } from "../Utils/sendEmail.js";
import {
  isValidObjectId,
  asNonEmptyString,
  escapeRegex,
  parsePagination,
  handleControllerError,
} from "../Utils/validation.js";

const escapeHtml = (str) =>
  String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

// Create Report & Notify Admins
export const createReport = async (req, res) => {
  try {
    const name = asNonEmptyString(req.body?.name);
    const emailRaw = asNonEmptyString(req.body?.email);
    const phone = asNonEmptyString(req.body?.phone);
    const message = asNonEmptyString(req.body?.message);
    const label = ["work", "other"].includes(req.body?.label) ? req.body.label : "other";

    if (!name || !emailRaw || !message) {
      return res.status(400).json({ message: "Name, email, and message are required" });
    }

    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: "Unauthorized: User not logged in" });
    }

    const checkUser = await User.findById(userId);
    if (!checkUser) {
      return res.status(404).json({ message: "User not found" });
    }

    const report = await Report.create({
      user: userId,
      name,
      email: emailRaw.toLowerCase(),
      phone: phone || undefined,
      message,
      label,
    });

    const admins = await Admin.find({
      role: { $in: ["super admin", "admin"] },
      status: "Active",
    });
    const adminEmails = admins.map((a) => a.email).filter(Boolean);

    if (adminEmails.length > 0) {
      const subject = `New Report Submitted by ${name}`;
      const html = `
        <h2>New Report Notification</h2>
        <p><strong>User:</strong> ${escapeHtml(name)} (${escapeHtml(emailRaw)})</p>
        <p><strong>Phone:</strong> ${escapeHtml(phone || "N/A")}</p>
        <p><strong>Label:</strong> ${escapeHtml(label)}</p>
        <p><strong>Message:</strong></p>
        <p>${escapeHtml(message)}</p>
      `;

      try {
        await Promise.all(
          adminEmails.map((adminEmail) => sendEmail(adminEmail, subject, message, html))
        );
      } catch (emailErr) {
        console.error("Error sending emails to admins:", emailErr.message);
      }
    }

    res.status(201).json({
      message: "Report created successfully and admin notified",
      report,
    });
  } catch (error) {
    return handleControllerError(res, error, "Create Report Error");
  }
};

// Get all Reports (Admin only, paginated + optional search)
export const getReports = async (req, res) => {
  try {
    const { page, limit, skip } = parsePagination(req.query, {
      defaultLimit: 20,
      maxLimit: 200,
    });

    const query = {};
    const search = asNonEmptyString(req.query?.search);
    if (search) {
      const rx = { $regex: escapeRegex(search), $options: "i" };
      query.$or = [
        { name: rx },
        { email: rx },
        { phone: rx },
        { message: rx },
      ];
    }

    const [reports, total] = await Promise.all([
      Report.find(query)
        .populate("user", "firstName lastName email")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit),
      Report.countDocuments(query),
    ]);

    res.status(200).json({
      count: total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
      reports,
    });
  } catch (error) {
    return handleControllerError(res, error, "Get Reports Error");
  }
};

// Get single Report by ID (Admin only)
export const getReportById = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: "Invalid report ID" });
    }

    const report = await Report.findById(req.params.id).populate(
      "user",
      "firstName lastName email"
    );
    if (!report) {
      return res.status(404).json({ message: "Report not found" });
    }
    res.status(200).json(report);
  } catch (error) {
    return handleControllerError(res, error, "Get Report Error");
  }
};

// Delete Report (Admin only)
export const deleteReport = async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: "Invalid report ID" });
    }

    const report = await Report.findByIdAndDelete(req.params.id);
    if (!report) {
      return res.status(404).json({ message: "Report not found" });
    }
    res.status(200).json({ message: "Report deleted successfully" });
  } catch (error) {
    return handleControllerError(res, error, "Delete Report Error");
  }
};
