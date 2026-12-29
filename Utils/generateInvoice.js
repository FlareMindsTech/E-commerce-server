import PDFDocument from "pdfkit";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { logger } from "./logger.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// --- Serverless-safe directory (/tmp) ---
const invoiceDir = "/tmp/invoices";
const logoPath = path.join(__dirname, "assets", "images", "LABEL AADVI-10.png");

let dirReadyPromise = null;
const ensureInvoiceDir = () => {
  if (!dirReadyPromise) {
    dirReadyPromise = fs.promises.mkdir(invoiceDir, { recursive: true }).catch((err) => {
      dirReadyPromise = null;
      throw err;
    });
  }
  return dirReadyPromise;
};

let cachedLogoPromise = null;
export const preloadInvoiceLogo = () => {
  if (!cachedLogoPromise) {
    cachedLogoPromise = fs.promises.readFile(logoPath).catch((err) => {
      if (err?.code !== "ENOENT") {
        logger.warn("Failed to read invoice logo", { logoPath, error: err?.message });
      } else {
        logger.warn("Invoice logo not found", { logoPath });
      }
      return null;
    });
  }
  return cachedLogoPromise;
};

export const generateInvoicePDF = async (order) => {
  await ensureInvoiceDir();
  const logoBuffer = await preloadInvoiceLogo();

  const pdfPath = path.join(invoiceDir, `invoice_${order._id}.pdf`);
  const doc = new PDFDocument({ size: "A4", margin: 45 });
  const stream = fs.createWriteStream(pdfPath);

  const streamCompletion = new Promise((resolve, reject) => {
    const cleanup = () => {
      stream.off("finish", onFinish);
      stream.off("error", onError);
      doc.off("error", onError);
    };
    const onFinish = () => {
      cleanup();
      resolve(pdfPath);
    };
    const onError = (err) => {
      cleanup();
      if (!stream.destroyed) {
        stream.destroy();
      }
      reject(err);
    };
    stream.once("finish", onFinish);
    stream.once("error", onError);
    doc.once("error", onError);
  });
  // Prevent unhandled rejection if drawing throws synchronously before awaiting streamCompletion
  streamCompletion.catch(() => {});

  try {
    doc.pipe(stream);

    // ---------------- COLORS ----------------
    const primary = "#FFFFFF";
    const accent = "#D9D9D9";
    const soft = "#5a189a";
    const text = "#111111";

    // ---------------- LOGO (TOP CENTER) ----------------
    if (logoBuffer) {
      const logoWidth = 100;
      const pageWidth = doc.page.width;
      const x = (pageWidth - logoWidth) / 2;

      doc.image(logoBuffer, x, 20, { width: logoWidth });
      doc.moveDown(4); // spacing after logo
    }


    // ---------------- HEADER ----------------
    doc.fillColor(soft).fontSize(28).text("LABEL AADVI", { align: "center" });

    doc.fontSize(10)
      .fillColor("#444")
      .text("No.1, near Thangalakshmi Jewellery, Palladam, Tamil Nadu 641664", { align: "center" })
      .text("Phone: +91 8807427126", { align: "center" });

    doc.moveDown(1.5);

    // ---------------- INVOICE BOX ----------------
    let boxY = doc.y;
    doc.roundedRect(40, boxY, 520, 70, 10).fill(soft).stroke(accent);

    doc.fillColor(primary).fontSize(22).text("INVOICE", 60, boxY + 30);

    doc.fontSize(12)
      .fillColor(primary)
      .text(`Invoice No: INV-${order._id}`, 380, boxY + 15)
      .text(`Date: ${new Date(order.paidAt || order.createdAt || Date.now()).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata" })}`, 380, boxY + 45);

    doc.y = boxY + 90;

    // ---------------- BILL TO BOX ----------------
    let customerBoxY = doc.y;
    doc.roundedRect(40, customerBoxY, 520, 110, 10).fill(accent).stroke(accent);

    doc.fillColor(text).fontSize(16).text("BILL TO", 60, customerBoxY + 12);

    doc.fontSize(12)
      .text(`Name: ${order.user?.firstName || ""} ${order.user?.lastName || ""}`, 60, customerBoxY + 35)
      .text(`Email: ${order.user?.email || "N/A"}`, 60, customerBoxY + 55)
      .text(`Phone: ${order.address?.phone || "N/A"}`, 60, customerBoxY + 75);

    const rightX = 320;
    const addressText = `${order.address?.street || ""}, ${order.address?.city || ""}, ${order.address?.state || ""} - ${order.address?.pincode || ""}`;

    doc.text(`Address:`, rightX, customerBoxY + 35);
    doc.fontSize(11).fillColor("#333")
      .text(addressText, rightX, customerBoxY + 55, { width: 220, align: "left" });

    doc.y = customerBoxY + 130;

    // ---------------- ORDER DETAILS CARD ----------------
    let detailsBoxY = doc.y;
    const boxWidth = 520;
    const boxHeight = 40;
    const boxX = 40;

    doc.roundedRect(boxX, detailsBoxY, boxWidth, boxHeight, 10).fill(soft).stroke(accent);

    const title = "ORDER DETAILS";
    doc.fontSize(16).fillColor(primary);

    const textWidth = doc.widthOfString(title);
    const textX = boxX + (boxWidth - textWidth) / 2;
    const textY = detailsBoxY + (boxHeight - 16) / 2;

    doc.text(title, textX, textY);

    doc.y = detailsBoxY + boxHeight + 20;

    // ---------------- TABLE HEADER CARD ----------------
    const headerCardY = doc.y;
    doc.roundedRect(40, headerCardY, 520, 35, 10).fillAndStroke("#D9D9D9", "#D9D9D9");

    const col0 = 60;
    const col1 = 100;
    const col2 = 280;
    const col3 = 370;
    const col4 = 460;

    doc.font("Helvetica-Bold")
      .fontSize(12)
      .fillColor("#111")
      .text("S.No", col0, headerCardY + 10)
      .text("Product", col1, headerCardY + 10)
      .text("Price", col2, headerCardY + 10)
      .text("Qty", col3, headerCardY + 10)
      .text("Total", col4, headerCardY + 10);

    doc.y = headerCardY + 45;

    // ---------------- TABLE ROWS ----------------
    let rowY = doc.y;
    let subtotal = 0;

    doc.font("Helvetica").fillColor("#111");

    const items = Array.isArray(order.orderItems) ? order.orderItems : [];
    items.forEach((item, index) => {
      const productName = item.productName || item.product?.name || "Unknown Product";
      const price = item.price || 0;
      const qty = item.quantity || 1;
      const total = price * qty;
      subtotal += total;

      const details = [
        item.size && `Size: ${item.size}`,
        item.color && `Colour: ${item.color}`,
        item.hsnCodeSnapshot && `HSN: ${item.hsnCodeSnapshot}`,
      ].filter(Boolean).join("  ");
      const nameWidth = col2 - col1 - 10;
      doc.fontSize(12);
      const nameHeight = doc.heightOfString(productName, { width: nameWidth });
      doc.fontSize(9);
      const detailHeight = details ? doc.heightOfString(details, { width: nameWidth }) : 0;
      const rowHeight = nameHeight + detailHeight + 8;

      if (rowY + rowHeight > doc.page.height - 60) {
        doc.addPage();
        rowY = 50;
      }

      doc.fontSize(12).fillColor("#111")
        .text(String(index + 1), col0, rowY)
        .text(productName, col1, rowY, { width: nameWidth })
        .text(Number(price).toFixed(2), col2, rowY)
        .text(String(qty), col3, rowY)
        .text(total.toFixed(2), col4, rowY);
      if (details) {
        doc.fontSize(9).fillColor("#555").text(details, col1, rowY + nameHeight, { width: nameWidth });
      }

      rowY += rowHeight;
      doc.strokeColor("#E5E7EB").moveTo(40, rowY).lineTo(550, rowY).stroke();
      rowY += 8;
    });

    doc.y = rowY + 12;

    // ---------------- TOTAL BOX ----------------
    const finalTotal = order.total_amount !== undefined ? Number(order.total_amount) : subtotal;
    const discount = Number(order.couponDiscount || 0);
    const shipping = Number(order.shipping_amount || 0);
    const tax = Number(order.tax_amount || 0);

    const lines = [[`Subtotal: Rs ${subtotal.toFixed(2)}`, "#111"]];
    if (discount > 0) lines.push([`Discount: - Rs ${discount.toFixed(2)}`, "red"]);
    if (shipping > 0) lines.push([`Shipping: Rs ${shipping.toFixed(2)}`, "#111"]);
    if (tax > 0) lines.push([`Tax: Rs ${tax.toFixed(2)}`, "#111"]);

    const totalBoxHeight = 50 + lines.length * 20;
    if (doc.y + totalBoxHeight > doc.page.height - 95) {
      doc.addPage();
      doc.y = 50;
    }
    const totalY = doc.y;
    doc.roundedRect(300, totalY, 260, totalBoxHeight, 10).fill("#F8F9FF");
    doc.fontSize(12);
    lines.forEach(([label, color], i) => {
      doc.fillColor(color).text(label, 320, totalY + 15 + i * 20);
    });
    doc.fontSize(14)
      .fillColor("#000")
      .text(`Grand Total: Rs ${finalTotal.toFixed(2)}`, 320, totalY + 20 + lines.length * 20);
    doc.x = 45;

    // ---------------- FOOTER ----------------
    doc.y = totalY + totalBoxHeight + 20;

    doc.fontSize(10)
      .fillColor("#666")
      .text("Thank you for shopping with LABEL AADVI!", { align: "center" })
      .text("For support contact: labelaadvi@gmail.com", { align: "center" });

    doc.end();

    return await streamCompletion;
  } catch (err) {
    if (!stream.destroyed) {
      stream.destroy();
    }
    await fs.promises.unlink(pdfPath).catch(() => {});
    logger.error("PDF generation failed", {
      orderId: String(order?._id || ""),
      error: err?.message,
    });
    throw err;
  }
};
