import nodemailer from "nodemailer";
import { logger } from "./logger.js";

let pooledTransporter = null;

function getTransporter() {
  if (!pooledTransporter) {
    const port = Number(process.env.SMTP_PORT || 587);
    pooledTransporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port,
      secure: port === 465,
      pool: true,
      maxConnections: Number(process.env.SMTP_MAX_CONNECTIONS || 5),
      maxMessages: Number(process.env.SMTP_MAX_MESSAGES || 100),
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS,
      },
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 15000,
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

export const sendEmail = async (to, subject, text, html = null, attachmentPath = null) => {
  try {
    if (!process.env.SMTP_HOST || !process.env.SMTP_USER) {
      throw new Error("SMTP configuration is missing");
    }

    const transporter = getTransporter();

    const mailOptions = {
      from: `"LabelAadvi" <${process.env.SMTP_USER}>`,
      to,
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
      message: error?.message,
    });
    throw new Error("Email could not be sent");
  }
};
