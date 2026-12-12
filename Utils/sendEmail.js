import nodemailer from "nodemailer";
import { logger } from "./logger.js";

let pooledTransporter = null;
let overrideTransporterForTests = null;
let activePooledSends = 0;
let pendingPoolReset = false;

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

function acquireTransporter() {
  if (overrideTransporterForTests) {
    return {
      transporter: overrideTransporterForTests,
      isPooled: false,
      shouldClose: false,
    };
  }
  const cfg = getEmailConfig();
  if (cfg.port === 25) {
    logger.warn("SMTP port 25 is often blocked in cloud environments like AWS; prefer 587 or 465");
  }
  if (process.env.SMTP_POOL === "true") {
    if (!pooledTransporter) {
      pooledTransporter = createTransporterForConfig(cfg);
      pendingPoolReset = false;
    }
    return {
      transporter: pooledTransporter,
      isPooled: true,
      shouldClose: false,
    };
  }
  return {
    transporter: createTransporterForConfig(cfg),
    isPooled: false,
    shouldClose: true,
  };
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
  if (activePooledSends > 0) {
    pendingPoolReset = true;
    return;
  }
  if (pooledTransporter && typeof pooledTransporter.close === "function") {
    pooledTransporter.close();
  }
  pooledTransporter = null;
  pendingPoolReset = false;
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
  let acquired = null;
  try {
    acquired = acquireTransporter();
    await acquired.transporter.verify();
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
  } finally {
    if (acquired?.shouldClose && typeof acquired.transporter?.close === "function") {
      acquired.transporter.close();
    }
  }
};

export const sendEmail = async (to, subject, text, html = null, attachmentPath = null) => {
  let acquired = null;
  let countedAsPooled = false;

  try {
    if (!overrideTransporterForTests && !isEmailConfigured()) {
      throw new Error("SMTP configuration is missing");
    }
    const cfg = getEmailConfig();
    const recipient = String(to || "").trim();
    if (!recipient) {
      throw new Error("Recipient email is missing");
    }

    acquired = acquireTransporter();
    if (acquired.isPooled) {
      activePooledSends += 1;
      countedAsPooled = true;
    }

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

    await acquired.transporter.sendMail(mailOptions);
  } catch (error) {
    const cfg = getEmailConfig();
    const isTransientPort587Failure =
      !overrideTransporterForTests &&
      cfg.port === 587 &&
      TRANSIENT_SMTP_NET_CODES.has(String(error?.code || "").toUpperCase());

    if (isTransientPort587Failure) {
      if (acquired?.isPooled) {
        pendingPoolReset = true;
      }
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

    if (acquired?.isPooled) {
      pendingPoolReset = true;
    }

    logger.error("Error sending email", {
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      code: error?.code,
      responseCode: error?.responseCode,
      command: error?.command,
      error: error?.message,
    });

    const outErr = new Error(
      error?.code
        ? `Email could not be sent (${error.code}${error.responseCode ? ` ${error.responseCode}` : ""})`
        : "Email could not be sent"
    );
    if (error?.code) outErr.code = error.code;
    if (error?.responseCode) outErr.responseCode = error.responseCode;
    if (error?.command) outErr.command = error.command;
    outErr.cause = error;
    throw outErr;
  } finally {
    if (acquired?.shouldClose && typeof acquired.transporter?.close === "function") {
      acquired.transporter.close();
    }
    if (countedAsPooled) {
      activePooledSends = Math.max(0, activePooledSends - 1);
      if (pendingPoolReset && activePooledSends === 0) {
        resetEmailTransporter();
      }
    }
  }
};

export const enqueueEmail = ({
  to,
  subject,
  text,
  html = null,
  attachmentPath = null,
  context = "Background email",
  meta = {},
}) => {
  const recipients = (Array.isArray(to) ? to : [to])
    .map((addr) => String(addr || "").trim())
    .filter(Boolean);

  if (recipients.length === 0) return;

  setImmediate(() => {
    (async () => {
      for (const recipient of recipients) {
        try {
          await sendEmail(recipient, subject, text, html, attachmentPath);
        } catch (emailErr) {
          logger.warn(`${context} failed`, {
            ...meta,
            recipient,
            code: emailErr?.code,
            responseCode: emailErr?.responseCode,
            error: emailErr?.message,
          });
        }
      }
    })().catch((err) => {
      logger.error("Unhandled background email error", {
        context,
        ...meta,
        error: err?.message,
      });
    });
  });
};
