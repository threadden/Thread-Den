import PDFDocument from "pdfkit";
import express from "express";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  authorizeGuestOrderAccess,
  ensurePgSchema,
  getSessionSecret,
  isPostgresConfigured,
  passesCsrfCheck,
  resolveAuthFromRequest,
  resolveGuestTokenFromRequest,
  SessionSecretMissingError,
} from "./pgDb";

export interface PdfOrderItem {
  productId: string;
  productName: string;
  size: string;
  color: string;
  price: number;
  quantity: number;
}

export interface PdfOrderPayload {
  id: string;
  customerName: string;
  customerPhone: string;
  customerEmail?: string;
  customerAddress?: string;
  deliveryMethod: "pickup" | "delivery";
  items: PdfOrderItem[];
  totalAmount: number;
  status: string;
  createdAt: string;
  paymentMethod?: string;
  paymentChannel?: "cod" | "upi" | "card";
  paymentStatus?: "unpaid" | "paid";
  transactionId?: string;
  billNumber?: string;
  razorpayOrderId?: string;
  razorpayPaymentId?: string;
  razorpaySignature?: string;
  razorpayMeUrl?: string;
  gatewayConfirmedAt?: string;
}

interface StoredBillRecord {
  billNumber: string;
  filename: string;
  filePath: string;
  buffer: Buffer;
  createdAt: string;
  createdAtMs: number;
  sizeBytes: number;
  token: string;
}

const BILLS_DIR = "/tmp/thread_den_bills";
function getBillTokenSecret(): string {
  return getSessionSecret();
}
const MAX_MEMORY_BILLS = 25;
const MEMORY_BILL_TTL_MS = 15 * 60 * 1000;
const DISK_BILL_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_DISK_BILLS = 200;
const BILL_CLEANUP_INTERVAL_MS = 10 * 60 * 1000;

try {
  if (!fs.existsSync(BILLS_DIR)) {
    fs.mkdirSync(BILLS_DIR, { recursive: true });
  }
} catch {
  // Ignore mkdir failures and rely on memory store
}

const storedBills = new Map<string, StoredBillRecord>();

function pruneStoredBillsInMemory(now = Date.now()): void {
  for (const [key, rec] of storedBills.entries()) {
    if (now - rec.createdAtMs > MEMORY_BILL_TTL_MS) {
      storedBills.delete(key);
    }
  }
  while (storedBills.size > MAX_MEMORY_BILLS) {
    const oldestKey = storedBills.keys().next().value;
    if (!oldestKey) break;
    storedBills.delete(oldestKey);
  }
}

function pruneDiskBills(now = Date.now()): void {
  try {
    if (!fs.existsSync(BILLS_DIR)) return;
    const files = fs
      .readdirSync(BILLS_DIR)
      .filter((f) => f.endsWith(".pdf"))
      .map((name) => {
        const fullPath = path.join(BILLS_DIR, name);
        try {
          const stat = fs.statSync(fullPath);
          return { fullPath, mtimeMs: stat.mtimeMs };
        } catch {
          return null;
        }
      })
      .filter((x): x is { fullPath: string; mtimeMs: number } => Boolean(x));

    const remaining: { fullPath: string; mtimeMs: number }[] = [];
    for (const entry of files) {
      if (now - entry.mtimeMs > DISK_BILL_TTL_MS) {
        try {
          fs.unlinkSync(entry.fullPath);
        } catch {
          // Ignore individual unlink failures
        }
      } else {
        remaining.push(entry);
      }
    }

    if (remaining.length > MAX_DISK_BILLS) {
      remaining.sort((a, b) => a.mtimeMs - b.mtimeMs);
      const excess = remaining.length - MAX_DISK_BILLS;
      for (let i = 0; i < excess; i++) {
        try {
          fs.unlinkSync(remaining[i].fullPath);
        } catch {
          // Ignore individual unlink failures
        }
      }
    }
  } catch {
    // Ignore cleanup errors
  }
}

setInterval(() => {
  const now = Date.now();
  pruneStoredBillsInMemory(now);
  pruneDiskBills(now);
}, BILL_CLEANUP_INTERVAL_MS).unref();

function isValidBillToken(billNumber: string, token: string): boolean {
  if (!billNumber || !token) return false;
  const expected = createBillAccessToken(billNumber);
  const expBuf = Buffer.from(expected, "utf8");
  const actBuf = Buffer.from(token.trim(), "utf8");
  return expBuf.length === actBuf.length && crypto.timingSafeEqual(expBuf, actBuf);
}

function formatPdfAmount(amount: number, currencySymbol = "₹"): string {
  const prefix = currencySymbol === "₹" ? "Rs. " : `${currencySymbol} `;
  return `${prefix}${Number(amount || 0).toLocaleString("en-IN")}`;
}

export function createBillAccessToken(billNumber: string): string {
  return crypto
    .createHmac("sha256", getBillTokenSecret())
    .update(billNumber)
    .digest("hex")
    .slice(0, 20);
}

export function getPublicBaseUrl(req?: express.Request): string {
  const fromEnv = process.env.APP_URL?.trim().replace(/\/+$/, "");
  if (req) {
    const proto =
      (req.headers["x-forwarded-proto"] as string)?.split(",")[0]?.trim() ||
      req.protocol ||
      "http";
    const host =
      (req.headers["x-forwarded-host"] as string)?.split(",")[0]?.trim() ||
      req.get("host");
    if (host) {
      return `${proto}://${host}`;
    }
  }
  if (fromEnv && !fromEnv.includes("MY_APP_URL")) {
    return fromEnv;
  }
  return "http://localhost:3000";
}

export async function generateInvoicePdfBuffer(
  order: PdfOrderPayload,
  currencySymbol = "₹",
  brandName = "THREAD DEN"
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({
        size: "A4",
        margin: 44,
        info: {
          Title: `${brandName} Invoice ${order.billNumber || order.id}`,
          Author: brandName,
          Subject: `Tax Invoice & Razorpay Payment Receipt for Order ${order.id}`,
        },
      });

      const chunks: Buffer[] = [];
      doc.on("data", (chunk: Buffer) => chunks.push(chunk));
      doc.on("end", () => resolve(Buffer.concat(chunks)));
      doc.on("error", (err: Error) => reject(err));

      const isCod = order.paymentChannel === "cod";
      const isPendingVerification = !isCod && order.paymentStatus !== "paid";
      const isUnpaid = isCod || isPendingVerification;
      const billNo = order.billNumber || `BILL-${order.id}`;
      const deliveryFee = order.deliveryMethod === "delivery" ? 100 : 0;
      const subtotal = Math.max(0, Number(order.totalAmount || 0) - deliveryFee);
      const gstIncluded = Math.round(Number(order.totalAmount || 0) * 0.0476);

      const pageWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;
      const left = doc.page.margins.left;

      // Top Brand Header Banner
      doc.roundedRect(left, 36, pageWidth, 86, 10).fill("#09090b");
      doc
        .fillColor("#ffffff")
        .font("Helvetica-Bold")
        .fontSize(20)
        .text(brandName.toUpperCase(), left + 20, 52, { width: 280 });
      doc
        .fillColor("#a1a1aa")
        .font("Helvetica")
        .fontSize(9.5)
        .text("OFFICIAL TAX INVOICE & PAYMENT RECEIPT", left + 20, 77, { width: 300 });
      doc
        .fillColor(isUnpaid ? "#fbbf24" : "#34d399")
        .font("Helvetica-Bold")
        .fontSize(9)
        .text(
          isCod
            ? "CASH ON DELIVERY — PAY AT DOORSTEP"
            : isPendingVerification
            ? "PAYMENT PENDING VERIFICATION — UNPAID"
            : "RAZORPAY GATEWAY CONFIRMED • PAID",
          left + 20,
          94,
          { width: 320 }
        );

      // Right side Bill No in Banner
      doc
        .fillColor("#a1a1aa")
        .font("Helvetica")
        .fontSize(8)
        .text("INVOICE / BILL NO", left + pageWidth - 190, 52, {
          width: 170,
          align: "right",
        });
      doc
        .fillColor("#ffffff")
        .font("Helvetica-Bold")
        .fontSize(11.5)
        .text(billNo, left + pageWidth - 220, 65, {
          width: 200,
          align: "right",
        });
      doc
        .fillColor("#d4d4d8")
        .font("Helvetica")
        .fontSize(8.5)
        .text(`Order ID: ${order.id}`, left + pageWidth - 220, 82, {
          width: 200,
          align: "right",
        });
      doc
        .fillColor("#a1a1aa")
        .font("Helvetica")
        .fontSize(8)
        .text(`Date: ${order.createdAt}`, left + pageWidth - 220, 96, {
          width: 200,
          align: "right",
        });

      // Metadata & Customer Two-Column Box
      let y = 138;
      const colGap = 14;
      const colW = (pageWidth - colGap) / 2;

      doc.roundedRect(left, y, colW, 118, 8).fillAndStroke("#fafafa", "#e4e4e7");
      doc.roundedRect(left + colW + colGap, y, colW, 118, 8).fillAndStroke("#fafafa", "#e4e4e7");

      // Left Column: Registered Customer Details
      doc
        .fillColor("#71717a")
        .font("Helvetica-Bold")
        .fontSize(8)
        .text("BILLED TO (REGISTERED CUSTOMER)", left + 14, y + 12);
      doc
        .fillColor("#18181b")
        .font("Helvetica-Bold")
        .fontSize(11)
        .text(order.customerName || "Valued Customer", left + 14, y + 27, {
          width: colW - 28,
        });
      doc
        .fillColor("#3f3f46")
        .font("Helvetica")
        .fontSize(9)
        .text(`Mobile: ${order.customerPhone || "N/A"}`, left + 14, y + 45, {
          width: colW - 28,
        })
        .text(`Email: ${order.customerEmail || "Not provided"}`, left + 14, y + 59, {
          width: colW - 28,
        })
        .text(
          `Logistics: ${
            order.deliveryMethod === "delivery" ? "Hand Delivery" : "Studio Pick-up"
          }`,
          left + 14,
          y + 73,
          { width: colW - 28 }
        );
      if (order.customerAddress) {
        doc
          .fontSize(8.5)
          .fillColor("#52525b")
          .text(`Address: ${order.customerAddress}`, left + 14, y + 87, {
            width: colW - 28,
            height: 26,
            ellipsis: true,
          });
      }

      // Right Column: Razorpay / Payment Gateway Confirmation
      const rx = left + colW + colGap + 14;
      doc
        .fillColor("#71717a")
        .font("Helvetica-Bold")
        .fontSize(8)
        .text("PAYMENT & GATEWAY CONFIRMATION", rx, y + 12);
      doc
        .fillColor("#18181b")
        .font("Helvetica-Bold")
        .fontSize(10)
        .text(
          order.paymentMethod ||
            (isCod ? "Cash on Delivery (COD)" : isPendingVerification ? "UPI Pending Verification" : "Razorpay Gateway"),
          rx,
          y + 27,
          { width: colW - 28 }
        );
      doc
        .fillColor("#3f3f46")
        .font("Helvetica")
        .fontSize(8.5)
        .text(
          `Payment Status: ${
            isCod
              ? "PAY ON DELIVERY (COD)"
              : isPendingVerification
              ? "PENDING VERIFICATION (UNPAID)"
              : "CONFIRMED & PAID"
          }`,
          rx,
          y + 45,
          { width: colW - 28 }
        )
        .text(
          `Razorpay Pay ID: ${order.razorpayPaymentId || order.transactionId || "N/A"}`,
          rx,
          y + 59,
          { width: colW - 28 }
        )
        .text(
          `Razorpay Order ID: ${order.razorpayOrderId || "N/A"}`,
          rx,
          y + 73,
          { width: colW - 28 }
        );
      if (order.razorpayMeUrl) {
        doc
          .fillColor("#047857")
          .font("Helvetica-Bold")
          .fontSize(8.5)
          .text(`Gateway: ${order.razorpayMeUrl}`, rx, y + 88, {
            width: colW - 28,
          });
      }
      if (order.gatewayConfirmedAt) {
        doc
          .fillColor("#52525b")
          .font("Helvetica")
          .fontSize(7.5)
          .text(`Confirmed At: ${order.gatewayConfirmedAt}`, rx, y + 101, {
            width: colW - 28,
          });
      }

      // Line Items Table Header
      y = 276;
      doc
        .fillColor("#18181b")
        .font("Helvetica-Bold")
        .fontSize(10)
        .text("PURCHASED ITEMS", left, y);

      y += 18;
      doc.roundedRect(left, y, pageWidth, 24, 4).fill("#18181b");
      doc.fillColor("#ffffff").font("Helvetica-Bold").fontSize(8.5);
      doc.text("#", left + 10, y + 8, { width: 22 });
      doc.text("ARTICLE / VARIANT", left + 34, y + 8, { width: 245 });
      doc.text("QTY", left + 290, y + 8, { width: 40, align: "center" });
      doc.text("RATE", left + 340, y + 8, { width: 75, align: "right" });
      doc.text("TOTAL", left + 425, y + 8, { width: pageWidth - 435, align: "right" });

      y += 28;
      const items = Array.isArray(order.items) ? order.items : [];
      items.forEach((item, index) => {
        if (y > 680) {
          doc.addPage();
          y = 50;
        }

        const rowH = 34;
        if (index % 2 === 1) {
          doc.rect(left, y - 4, pageWidth, rowH).fill("#fafafa");
        }

        doc.fillColor("#52525b").font("Helvetica").fontSize(9);
        doc.text(String(index + 1), left + 10, y + 4, { width: 22 });

        doc.fillColor("#18181b").font("Helvetica-Bold").fontSize(9.5);
        doc.text(item.productName, left + 34, y + 1, { width: 245, ellipsis: true });

        doc.fillColor("#71717a").font("Helvetica").fontSize(8);
        doc.text(`Size: ${item.size}  |  Color: ${item.color}`, left + 34, y + 14, {
          width: 245,
        });

        doc.fillColor("#18181b").font("Helvetica").fontSize(9);
        doc.text(String(item.quantity), left + 290, y + 6, {
          width: 40,
          align: "center",
        });
        doc.text(formatPdfAmount(item.price, currencySymbol), left + 340, y + 6, {
          width: 75,
          align: "right",
        });
        doc.font("Helvetica-Bold");
        doc.text(
          formatPdfAmount(item.price * item.quantity, currencySymbol),
          left + 425,
          y + 6,
          { width: pageWidth - 435, align: "right" }
        );

        doc
          .moveTo(left, y + rowH - 4)
          .lineTo(left + pageWidth, y + rowH - 4)
          .strokeColor("#f4f4f5")
          .lineWidth(1)
          .stroke();

        y += rowH;
      });

      // Totals Summary Box
      if (y > 640) {
        doc.addPage();
        y = 50;
      }

      y += 14;
      const summaryW = 240;
      const summaryX = left + pageWidth - summaryW;
      doc.roundedRect(summaryX, y, summaryW, 108, 8).fillAndStroke("#fafafa", "#e4e4e7");

      const row = (label: string, val: string, offsetY: number, bold = false, accent = false) => {
        doc
          .fillColor(accent ? "#047857" : bold ? "#18181b" : "#52525b")
          .font(bold ? "Helvetica-Bold" : "Helvetica")
          .fontSize(bold ? 10.5 : 9)
          .text(label, summaryX + 14, y + offsetY, { width: 120 });
        doc
          .fillColor(accent ? "#047857" : "#18181b")
          .font(bold ? "Helvetica-Bold" : "Helvetica")
          .fontSize(bold ? 11 : 9)
          .text(val, summaryX + 120, y + offsetY, { width: summaryW - 134, align: "right" });
      };

      row("Subtotal", formatPdfAmount(subtotal, currencySymbol), 14);
      row(
        "Delivery Fee",
        deliveryFee > 0 ? formatPdfAmount(deliveryFee, currencySymbol) : "Free",
        33
      );
      row("GST (5% Included)", formatPdfAmount(gstIncluded, currencySymbol), 52);

      doc
        .moveTo(summaryX + 12, y + 71)
        .lineTo(summaryX + summaryW - 12, y + 71)
        .strokeColor("#d4d4d8")
        .lineWidth(1)
        .stroke();

      row(
        isCod ? "TOTAL COD DUE" : isPendingVerification ? "TOTAL DUE (UNVERIFIED)" : "TOTAL PAID",
        formatPdfAmount(order.totalAmount, currencySymbol),
        81,
        true,
        !isUnpaid
      );

      // Signature / Gateway Verification Strip on Left of Totals (only for verified paid orders)
      if (!isUnpaid && (order.razorpaySignature || order.razorpayPaymentId)) {
        doc
          .roundedRect(left, y, pageWidth - summaryW - 16, 108, 8)
          .fillAndStroke("#ecfdf5", "#a7f3d0");
        doc
          .fillColor("#065f46")
          .font("Helvetica-Bold")
          .fontSize(9)
          .text("RAZORPAY GATEWAY VERIFICATION", left + 14, y + 14);
        doc
          .fillColor("#047857")
          .font("Helvetica")
          .fontSize(8)
          .text(
            `Payment ID: ${order.razorpayPaymentId || "N/A"}`,
            left + 14,
            y + 32,
            { width: pageWidth - summaryW - 44 }
          )
          .text(
            `Order ID: ${order.razorpayOrderId || "N/A"}`,
            left + 14,
            y + 46,
            { width: pageWidth - summaryW - 44 }
          )
          .text(
            `Gateway: ${order.razorpayMeUrl || "https://razorpay.me/@johnraj"}`,
            left + 14,
            y + 60,
            { width: pageWidth - summaryW - 44 }
          );
        if (order.razorpaySignature) {
          doc
            .fontSize(7.5)
            .text(
              `HMAC Ref: ${order.razorpaySignature.slice(0, 32)}...`,
              left + 14,
              y + 76,
              { width: pageWidth - summaryW - 44 }
            );
        }
      }

      // Footer
      const footerY = doc.page.height - 72;
      doc
        .moveTo(left, footerY)
        .lineTo(left + pageWidth, footerY)
        .strokeColor("#e4e4e7")
        .lineWidth(1)
        .stroke();

      doc
        .fillColor("#71717a")
        .font("Helvetica")
        .fontSize(8.5)
        .text(
          `Thank you for shopping at ${brandName}! This is a computer-generated PDF invoice sent to ${
            order.customerEmail || "your registered email"
          } and ${order.customerPhone || "your registered WhatsApp mobile"}.`,
          left,
          footerY + 12,
          { width: pageWidth, align: "center" }
        );

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

export async function generateAndStorePdfBill(params: {
  order: PdfOrderPayload;
  currencySymbol?: string;
  brandName?: string;
  baseUrl?: string;
  overrideBuffer?: Buffer;
  overrideFilename?: string;
}): Promise<{
  billNumber: string;
  filename: string;
  buffer: Buffer;
  token: string;
  pdfPath: string;
  pdfUrl: string;
}> {
  const {
    order,
    currencySymbol = "₹",
    brandName = "THREAD DEN",
    baseUrl = "",
    overrideBuffer,
    overrideFilename,
  } = params;
  const billNumber = (order.billNumber || `BILL-${order.id}`).replace(/[^a-zA-Z0-9._-]/g, "");
  const cleanBrand = brandName.replace(/[^a-zA-Z0-9]+/g, "_");
  const filename = overrideFilename
    ? overrideFilename.replace(/[^a-zA-Z0-9._-]/g, "")
    : `${cleanBrand}_Invoice_${billNumber}.pdf`;
  const hasValidClientPdf =
    Boolean(overrideBuffer) &&
    overrideBuffer!.length > 64 &&
    overrideBuffer!.subarray(0, 5).toString("utf8") === "%PDF-";
  const buffer = hasValidClientPdf
    ? overrideBuffer!
    : await generateInvoicePdfBuffer(order, currencySymbol, brandName);
  const token = createBillAccessToken(billNumber);
  const filePath = path.join(BILLS_DIR, `${billNumber}.pdf`);

  try {
    fs.writeFileSync(filePath, buffer);
  } catch {
    // Memory cache still holds the full buffer
  }

  const nowMs = Date.now();
  storedBills.delete(billNumber);
  storedBills.set(billNumber, {
    billNumber,
    filename,
    filePath,
    buffer,
    createdAt: new Date(nowMs).toISOString(),
    createdAtMs: nowMs,
    sizeBytes: buffer.byteLength,
    token,
  });
  pruneStoredBillsInMemory(nowMs);
  pruneDiskBills(nowMs);

  const pdfPath = `/api/bills/${encodeURIComponent(billNumber)}.pdf?token=${token}`;
  const pdfUrl = baseUrl ? `${baseUrl.replace(/\/+$/, "")}${pdfPath}` : pdfPath;

  return {
    billNumber,
    filename,
    buffer,
    token,
    pdfPath,
    pdfUrl,
  };
}

export function getStoredPdfBill(billNumber: string): StoredBillRecord | undefined {
  const clean = billNumber.replace(/[^a-zA-Z0-9._-]/g, "");
  const rec = storedBills.get(clean);
  if (!rec) return undefined;
  if (Date.now() - rec.createdAtMs > MEMORY_BILL_TTL_MS) {
    storedBills.delete(clean);
    return undefined;
  }
  return rec;
}

export function registerBillPdfRoutes(app: express.Application) {
  /**
   * Stream a sample post-payment Razorpay Payment Receipt PDF for instant preview/download
   */
  app.get("/api/bills/sample.pdf", async (req, res) => {
    try {
      const download = req.query.download === "1" || req.query.download === "true";
      const sampleOrder: PdfOrderPayload = {
        id: "ORD-842190",
        billNumber: "BILL-TD-2026-842190",
        customerName: "Aarav Sharma",
        customerPhone: "+91 98400 12345",
        customerEmail: "aarav.sharma@example.com",
        customerAddress: "42, Anna Salai, Teynampet, Chennai, Tamil Nadu - 600018",
        deliveryMethod: "delivery",
        items: [
          {
            productId: "td-01",
            productName: "Obsidian Heavyweight Oversized Tee (280 GSM)",
            size: "L",
            color: "Washed Charcoal",
            price: 1299,
            quantity: 1,
          },
          {
            productId: "td-04",
            productName: "Tokyo Drift Puff-Print Drop Shoulder Tee",
            size: "M",
            color: "Off-White",
            price: 1499,
            quantity: 1,
          },
        ],
        totalAmount: 2898,
        status: "completed",
        createdAt: new Date().toLocaleDateString("en-IN", {
          day: "numeric",
          month: "short",
          year: "numeric",
          hour: "2-digit",
          minute: "2-digit",
        }),
        paymentChannel: "upi",
        paymentMethod: "Razorpay UPI (@johnraj)",
        paymentStatus: "paid",
        transactionId: "pay_SampleRzp918273",
        razorpayOrderId: "order_SampleRzp451200",
        razorpayPaymentId: "pay_SampleRzp918273",
        razorpaySignature: "sample_hmac_sha256_verified_8f31c9a04e2b",
        razorpayMeUrl: "https://razorpay.me/@johnraj",
        gatewayConfirmedAt: new Date().toISOString(),
      };

      const buffer = await generateInvoicePdfBuffer(sampleOrder, "₹", "THREAD DEN");
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader(
        "Content-Disposition",
        `${download ? "attachment" : "inline"}; filename="THREAD_DEN_Sample_Payment_Receipt.pdf"`
      );
      res.setHeader("Cache-Control", "no-store");
      return res.send(buffer);
    } catch (err: any) {
      console.error("Sample PDF bill error:", err);
      return res.status(500).json({ error: err?.message || "Failed to generate sample PDF receipt." });
    }
  });

  /**
   * Serve a stored generated PDF invoice by billNumber
   */
  app.get("/api/bills/:billNumber.pdf", (req, res) => {
    const rawBill = String(req.params.billNumber || "");
    const cleanBill = rawBill.replace(/[^a-zA-Z0-9._-]/g, "");
    const token = typeof req.query.token === "string" ? req.query.token : "";

    try {
      if (!cleanBill || !isValidBillToken(cleanBill, token)) {
        return res.status(403).json({ error: "Invalid or missing bill access token." });
      }
    } catch (err: any) {
      if (err instanceof SessionSecretMissingError) {
        return res.status(500).json({ error: err.message, code: "session_secret_missing" });
      }
      return res.status(500).json({ error: "Unable to validate bill access token." });
    }

    const record = getStoredPdfBill(cleanBill);

    if (record) {
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `inline; filename="${record.filename}"`);
      res.setHeader("Cache-Control", "no-store");
      return res.send(record.buffer);
    }

    const diskPath = path.join(BILLS_DIR, `${cleanBill}.pdf`);
    if (fs.existsSync(diskPath)) {
      try {
        const stat = fs.statSync(diskPath);
        if (Date.now() - stat.mtimeMs > DISK_BILL_TTL_MS) {
          fs.unlinkSync(diskPath);
          return res.status(404).json({ error: "Generated PDF invoice not found or expired." });
        }
      } catch {
        // Proceed to serve or fail safely
      }
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `inline; filename="Invoice_${cleanBill}.pdf"`);
      res.setHeader("Cache-Control", "no-store");
      return res.sendFile(diskPath);
    }

    return res.status(404).json({ error: "Generated PDF invoice not found or expired." });
  });

  /**
   * Generate & download/stream a fresh PDF invoice for an authorized order.
   * Requires customer order ownership, admin authentication, or a valid bound guest order token.
   */
  app.post("/api/bills/pdf", async (req, res) => {
    try {
      const {
        orderId: bodyOrderId,
        order,
        currencySymbol = "₹",
        brandName = "THREAD DEN",
        download = true,
      } = (req.body || {}) as {
        orderId?: string;
        order?: PdfOrderPayload;
        currencySymbol?: string;
        brandName?: string;
        download?: boolean;
      };

      const targetOrderId = String(bodyOrderId || order?.id || "").trim();
      if (!targetOrderId) {
        return res.status(400).json({ error: "Missing order ID to generate PDF bill." });
      }

      if (!isPostgresConfigured()) {
        return res.status(503).json({
          error: "PostgreSQL database is not configured.",
        });
      }

      const { payload: auth, viaCookie } = resolveAuthFromRequest(req, "any");
      if ((viaCookie || req.headers.origin) && !passesCsrfCheck(req)) {
        return res.status(403).json({ error: "Invalid request origin." });
      }

      const pool = await ensurePgSchema();
      const guestResolved = !auth
        ? resolveGuestTokenFromRequest(req, targetOrderId)
        : { token: null, viaCookie: false };
      if (guestResolved.viaCookie && !passesCsrfCheck(req)) {
        return res.status(403).json({ error: "Invalid request origin." });
      }
      const guestToken = guestResolved.token;
      let ordRow: any;

      if (auth?.role === "admin") {
        const ordRes = await pool.query("SELECT * FROM orders WHERE id = $1 LIMIT 1", [
          targetOrderId,
        ]);
        if (ordRes.rows.length === 0) {
          return res.status(404).json({ error: "Order not found." });
        }
        ordRow = ordRes.rows[0];
      } else if (auth?.role === "customer") {
        const ordRes = await pool.query("SELECT * FROM orders WHERE id = $1 LIMIT 1", [
          targetOrderId,
        ]);
        if (ordRes.rows.length === 0) {
          return res.status(404).json({ error: "Order not found." });
        }
        ordRow = ordRes.rows[0];
        if (!ordRow.user_id || String(ordRow.user_id) !== auth.sub) {
          return res.status(403).json({ error: "You do not have permission to access this invoice." });
        }
      } else if (guestToken) {
        const guestAuth = await authorizeGuestOrderAccess(pool, targetOrderId, guestToken);
        if (!guestAuth.ok) {
          const denied = guestAuth as { ok: false; status: number; error: string };
          return res.status(denied.status).json({ error: denied.error });
        }
        ordRow = guestAuth.orderRow;
      } else {
        return res.status(401).json({
          error: "Customer authentication or valid guest order token is required.",
        });
      }

      const canonicalOrder: PdfOrderPayload = {
        id: String(ordRow.id),
        customerName: String(ordRow.customer_name),
        customerPhone: String(ordRow.customer_phone || ""),
        customerEmail: ordRow.customer_email || undefined,
        customerAddress: ordRow.customer_address || undefined,
        deliveryMethod: ordRow.delivery_method === "pickup" ? "pickup" : "delivery",
        items: Array.isArray(ordRow.items) ? ordRow.items : [],
        totalAmount: Number(ordRow.total_amount ?? 0),
        status: String(ordRow.status || "pending"),
        createdAt: String(ordRow.created_at || new Date().toISOString()),
        paymentMethod: ordRow.payment_method || undefined,
        paymentChannel: ordRow.payment_channel || undefined,
        paymentStatus: ordRow.payment_status || undefined,
        transactionId: ordRow.transaction_id || undefined,
        billNumber: ordRow.bill_number || undefined,
        razorpayOrderId: ordRow.razorpay_order_id || undefined,
        razorpayPaymentId: ordRow.razorpay_payment_id || undefined,
        razorpaySignature: ordRow.razorpay_signature || undefined,
        razorpayMeUrl: ordRow.razorpay_me_url || undefined,
        gatewayConfirmedAt: ordRow.gateway_confirmed_at || undefined,
      };

      const generated = await generateAndStorePdfBill({
        order: canonicalOrder,
        currencySymbol,
        brandName,
        baseUrl: getPublicBaseUrl(req),
      });

      res.setHeader("Content-Type", "application/pdf");
      res.setHeader(
        "Content-Disposition",
        `${download ? "attachment" : "inline"}; filename="${generated.filename}"`
      );
      res.setHeader("Cache-Control", "no-store");
      return res.send(generated.buffer);
    } catch (err: any) {
      if (err instanceof SessionSecretMissingError) {
        return res.status(500).json({ error: err.message });
      }
      console.error("Generate PDF bill error:", err);
      return res.status(500).json({ error: err?.message || "Failed to generate PDF invoice." });
    }
  });
}
