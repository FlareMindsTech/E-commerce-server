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

function createTransporterForConfig(cfg, overrides = {}) {
  const port = Number(overrides.port ?? cfg.port);
  const secure =
    overrides.secure !== undefined
      ? Boolean(overrides.secure)
      : process.env.SMTP_SECURE !== undefined && String(process.env.SMTP_SECURE).trim() !== ""
        ? String(process.env.SMTP_SECURE).trim().toLowerCase() === "true"
        : port === 465;

  const usePool = process.env.SMTP_POOL === "true";

  return nodemailer.createTransport({
    host: cfg.host,
    port,
    secure,
    requireTLS: !secure && port === 587,
    family: Number(process.env.SMTP_IP_FAMILY || 4),
    pool: usePool,
    ...(usePool
      ? {
          maxConnections: cfg.maxConnections,
          maxMessages: cfg.maxMessages,
        }
      : {}),
    auth: {
      user: cfg.user,
      pass: cfg.pass,
    },
    tls: {
      minVersion: "TLSv1.2",
    },
    connectionTimeout: Number(process.env.SMTP_CONNECTION_TIMEOUT_MS || 10000),
    greetingTimeout: Number(process.env.SMTP_GREETING_TIMEOUT_MS || 10000),
    socketTimeout: Number(process.env.SMTP_SOCKET_TIMEOUT_MS || 15000),
  });
}

function getTransporter() {
  if (overrideTransporterForTests) {
    return overrideTransporterForTests;
  }
  const cfg = getEmailConfig();
  if (cfg.port === 25) {
    logger.warn("SMTP port 25 is often blocked in cloud environments like AWS; prefer 587 or 465");
  }
  if (process.env.SMTP_POOL === "true") {
    if (!pooledTransporter) {
      pooledTransporter = createTransporterForConfig(cfg);
    }
    return pooledTransporter;
  }
  return createTransporterForConfig(cfg);
}

const TRANSIENT_SMTP_NET_CODES = new Set([
  "ETIMEDOUT",
  "ESOCKET",
  "ECONNECTION",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EDNS",
]);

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
    const cfg = getEmailConfig();
    const isTransientPort587Failure =
      !overrideTransporterForTests &&
      cfg.port === 587 &&
      TRANSIENT_SMTP_NET_CODES.has(String(error?.code || "").toUpperCase());

    if (isTransientPort587Failure) {
      resetEmailTransporter();
      let fallbackTransporter = null;
      try {
        logger.warn("Primary SMTP port 587 connection failed; retrying once on port 465 SSL", {
          host: cfg.host,
          code: error?.code,
        });
        fallbackTransporter = createTransporterForConfig(cfg, { port: 465, secure: true });
        await fallbackTransporter.sendMail({
          from:
            cfg.fromAddress ||
            `"LabelAadvi" <${cfg.user || "noreply@labelaadvi.com"}>`,
          to: String(to || "").trim(),
          subject,
          text,
          html,
          ...(attachmentPath
            ? {
                attachments: [
                  {
                    filename: "invoice.pdf",
                    path: attachmentPath,
                    contentType: "application/pdf",
                  },
                ],
              }
            : {}),
        });
        return;
      } catch (fallbackError) {
        logger.error("Fallback SMTP port 465 send failed", {
          host: cfg.host,
          port: 465,
          secure: true,
          code: fallbackError?.code,
          responseCode: fallbackError?.responseCode,
          command: fallbackError?.command,
          error: fallbackError?.message,
        });
      } finally {
        if (fallbackTransporter && typeof fallbackTransporter.close === "function") {
          fallbackTransporter.close();
        }
      }
    }

    resetEmailTransporter();
    logger.error("Error sending email", {
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      code: error?.code,
      responseCode: error?.responseCode,
      command: error?.command,
      error: error?.message,
    });
    throw new Error("Email could not be sent");
  }
};
