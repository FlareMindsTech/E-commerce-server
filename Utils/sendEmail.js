import nodemailer from "nodemailer";
import { logger } from "./logger.js";

let pooledTransporter = null;
let overrideTransporterForTests = null;

export const getEmailConfig = () => {
  const user = String(process.env.SMTP_USER || process.env.EMAIL_USER || "").trim();
  const pass = String(
    process.env.SMTP_PASS || process.env.SMTP_PASSWORD || process.env.EMAIL_PASSWORD || ""
  ).trim();
  const explicitHost = String(process.env.SMTP_HOST || "").trim();
  const host =
    explicitHost || (user.toLowerCase().endsWith("@gmail.com") ? "smtp.gmail.com" : "");
  const port = Number(process.env.SMTP_PORT || 587);
  const secure =
    process.env.SMTP_SECURE !== undefined && String(process.env.SMTP_SECURE).trim() !== ""
      ? String(process.env.SMTP_SECURE).trim().toLowerCase() === "true"
      : port === 465;
  const fromAddress =
    String(process.env.EMAIL_FROM || "").trim() || (user ? `"LabelAadvi" <${user}>` : "");

  return {
    host,
    port,
    secure,
    user,
    pass,
    fromAddress,
    maxConnections: Number(process.env.SMTP_MAX_CONNECTIONS || 5),
    maxMessages: Number(process.env.SMTP_MAX_MESSAGES || 100),
  };
};

export const isEmailConfigured = () => {
  const cfg = getEmailConfig();
  return Boolean(
    cfg.host &&
      cfg.user &&
      cfg.pass &&
      Number.isInteger(cfg.port) &&
      cfg.port > 0 &&
      cfg.port <= 65535
  );
};

function getTransporter() {
  if (overrideTransporterForTests) {
    return overrideTransporterForTests;
  }
  if (!pooledTransporter) {
    const cfg = getEmailConfig();
    if (cfg.port === 25) {
      logger.warn("SMTP port 25 is often blocked in cloud environments like AWS; prefer 587 or 465");
    }
    pooledTransporter = nodemailer.createTransport({
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      requireTLS: !cfg.secure && cfg.port === 587,
      pool: true,
      maxConnections: cfg.maxConnections,
      maxMessages: cfg.maxMessages,
      auth: {
        user: cfg.user,
        pass: cfg.pass,
      },
      connectionTimeout: Number(process.env.SMTP_CONNECTION_TIMEOUT_MS || 10000),
      greetingTimeout: Number(process.env.SMTP_GREETING_TIMEOUT_MS || 10000),
      socketTimeout: Number(process.env.SMTP_SOCKET_TIMEOUT_MS || 15000),
    });
  }
  return pooledTransporter;
}

export const resetEmailTransporter = () => {
  if (pooledTransporter && typeof pooledTransporter.close === "function") {
    pooledTransporter.close();
  }
  pooledTransporter = null;
};

export const setEmailTransporterForTests = (customTransporter) => {
  overrideTransporterForTests = customTransporter || null;
};

export const verifyEmailTransporter = async () => {
  if (!isEmailConfigured() && !overrideTransporterForTests) {
    logger.warn("SMTP connection failed", {
      reason: "SMTP configuration is incomplete (check SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS)",
    });
    return { ok: false, reason: "missing_config" };
  }

  const cfg = getEmailConfig();
  try {
    const transporter = getTransporter();
    await transporter.verify();
    logger.info("SMTP connection successful", {
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
    });
    return { ok: true };
  } catch (error) {
    logger.error("SMTP connection failed", {
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      code: error?.code,
      responseCode: error?.responseCode,
      error: error?.message,
    });
    return { ok: false, reason: "verify_failed" };
  }
};

export const sendEmail = async (to, subject, text, html = null, attachmentPath = null) => {
  try {
    if (!overrideTransporterForTests && !isEmailConfigured()) {
      throw new Error("SMTP configuration is missing");
    }
    const cfg = getEmailConfig();
    const recipient = String(to || "").trim();
    if (!recipient) {
      throw new Error("Recipient email is missing");
    }

    const transporter = getTransporter();

    const mailOptions = {
      from: cfg.fromAddress || `"LabelAadvi" <${cfg.user || "noreply@labelaadvi.com"}>`,
      to: recipient,
      subject,
      text,
      html,
    };

    if (attachmentPath) {
      mailOptions.attachments = [
        {
          filename: "invoice.pdf",
          path: attachmentPath,
          contentType: "application/pdf",
        },
      ];
    }

    await transporter.sendMail(mailOptions);
  } catch (error) {
    logger.error("Error sending email", {
      code: error?.code,
      responseCode: error?.responseCode,
      command: error?.command,
      error: error?.message,
    });
    throw new Error("Email could not be sent");
  }
};
