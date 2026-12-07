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
import {
  calculateInvoiceBreakdown,
  formatIndianCurrency,
  formatInvoiceDateTime,
  resolveInvoicePaymentState,
  sanitizeGatewayReference,
  type InvoiceBusinessConfig,
} from "./src/utils/invoiceCalculations";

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
  paymentStatus?: "unpaid" | "paid" | "failed";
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

export function getConfiguredBusinessConfig(): InvoiceBusinessConfig {
  const rawGst = process.env.GST_RATE_PERCENT?.trim();
  let gstRatePercent = 5;
  if (rawGst !== undefined && rawGst !== "") {
    const parsed = Number(rawGst);
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 28) {
      gstRatePercent = parsed;
    }
  }
  const gstin = process.env.MERCHANT_GSTIN?.trim() || undefined;
  const businessAddress = process.env.MERCHANT_BUSINESS_ADDRESS?.trim() || undefined;
  return {
    gstRatePercent,
    gstin,
    businessAddress,
  };
}

function resolveAssetPath(candidates: string[]): string | null {
  for (const relOrAbs of candidates) {
    const abs = path.isAbsolute(relOrAbs)
      ? relOrAbs
      : path.resolve(process.cwd(), relOrAbs);
    try {
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        return abs;
      }
    } catch {
      // Try next path
    }
  }
  return null;
}

function resolveUnicodeFonts(): { regular: string | null; bold: string | null } {
  const regular = resolveAssetPath([
    "assets/fonts/DejaVuSans.ttf",
    "public/assets/fonts/DejaVuSans.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
  ]);
  const bold = resolveAssetPath([
    "assets/fonts/DejaVuSans-Bold.ttf",
    "public/assets/fonts/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
  ]);
  return { regular, bold };
}

function resolveLogoAssets(): { whiteOnDark: string | null; darkOnLight: string | null } {
  const whiteOnDark = resolveAssetPath([
    "public/assets/aistudio/logo_monogram_white.png",
    "public/assets/aistudio/logo_white.png",
    "thread-den-ai-stylist/public/assets/aistudio/logo_monogram_white.png",
  ]);
  const darkOnLight = resolveAssetPath([
    "public/assets/aistudio/logo_monogram_dark.png",
    "public/assets/aistudio/logo_transparent.png",
    "thread-den-ai-stylist/public/assets/aistudio/logo_monogram_dark.png",
  ]);
  return { whiteOnDark, darkOnLight };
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
      const biz = getConfiguredBusinessConfig();
      const paymentState = resolveInvoicePaymentState(order);
      const breakdown = calculateInvoiceBreakdown(order, biz.gstRatePercent);
      const billNo = order.billNumber || `BILL-${order.id}`;
      const cleanBrand = (brandName || "THREAD DEN").trim().toUpperCase();
      const invoiceDateLabel = formatInvoiceDateTime(order.createdAt);
      const confirmedDateLabel = order.gatewayConfirmedAt
        ? formatInvoiceDateTime(order.gatewayConfirmedAt)
        : undefined;
      const gatewayRef = sanitizeGatewayReference(order);

      const fonts = resolveUnicodeFonts();
      const hasUnicodeFont = Boolean(fonts.regular && fonts.bold);
      const effectiveCurrency =
        currencySymbol === "₹" && !hasUnicodeFont ? "Rs. " : currencySymbol;
      const fmtMoney = (amt: number) => formatIndianCurrency(amt, effectiveCurrency);

      const doc = new PDFDocument({
        size: "A4",
        margins: { top: 28, bottom: 18, left: 36, right: 36 },
        bufferPages: true,
        info: {
          Title: `${cleanBrand} Invoice ${billNo}`,
          Author: cleanBrand,
          Subject: `${paymentState.documentTitle} for Order ${order.id}`,
        },
      });

      const chunks: Buffer[] = [];
      doc.on("data", (chunk: Buffer) => chunks.push(chunk));
      doc.on("end", () => resolve(Buffer.concat(chunks)));
      doc.on("error", (err: Error) => reject(err));

      const REGULAR_FONT = hasUnicodeFont ? "TDRegular" : "Helvetica";
      const BOLD_FONT = hasUnicodeFont ? "TDBold" : "Helvetica-Bold";
      if (hasUnicodeFont && fonts.regular && fonts.bold) {
        doc.registerFont("TDRegular", fonts.regular);
        doc.registerFont("TDBold", fonts.bold);
      }

      const logos = resolveLogoAssets();
      const left = doc.page.margins.left;
      const pageWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;
      const footerTopY = doc.page.height - 66;
      const safeContentBottomY = footerTopY - 14;

      // =========================================================================
      // 1. BLACK BRAND HEADER BANNER (with actual white-on-black logo asset)
      // =========================================================================
      const headerTop = 30;
      const headerH = 84;
      doc.roundedRect(left, headerTop, pageWidth, headerH, 6).fill("#000000");

      let textStartX = left + 18;
      if (logos.whiteOnDark) {
        // logo_monogram_white.png is 1254x920 (ratio 1.363:1)
        const logoW = 82;
        const logoH = Math.round(logoW * (920 / 1254) * 100) / 100;
        const logoY = headerTop + (headerH - logoH) / 2;
        doc.image(logos.whiteOnDark, left + 14, logoY, {
          width: logoW,
          height: logoH,
        });
        textStartX = left + 108;
      }

      doc
        .fillColor("#ffffff")
        .font(BOLD_FONT)
        .fontSize(17)
        .text(cleanBrand, textStartX, headerTop + 21, { width: 190 });
      doc
        .fillColor("#a1a1aa")
        .font(REGULAR_FONT)
        .fontSize(8.5)
        .text("WEAR YOUR STORY", textStartX, headerTop + 44, {
          width: 190,
          characterSpacing: 1.4,
        });

      if (biz.gstin) {
        doc
          .fillColor("#71717a")
          .font(REGULAR_FONT)
          .fontSize(7.5)
          .text(`GSTIN: ${biz.gstin}`, textStartX, headerTop + 60, { width: 200 });
      }

      // Right-aligned Invoice Metadata Block (measured height so lines never overlap)
      const metaW = 242;
      const metaX = left + pageWidth - metaW - 16;
      doc.font(BOLD_FONT).fontSize(10);
      const docTitleH = doc.heightOfString(paymentState.documentTitle, { width: metaW });
      const titleY = headerTop + 14;
      doc
        .fillColor("#ffffff")
        .text(paymentState.documentTitle, metaX, titleY, {
          width: metaW,
          align: "right",
        });

      const billNoY = titleY + docTitleH + 4;
      doc
        .fillColor("#e4e4e7")
        .font(BOLD_FONT)
        .fontSize(9.5)
        .text(billNo, metaX, billNoY, {
          width: metaW,
          align: "right",
        });
      doc
        .fillColor("#d4d4d8")
        .font(REGULAR_FONT)
        .fontSize(8.2)
        .text(`Order ID: ${order.id}`, metaX, billNoY + 14, {
          width: metaW,
          align: "right",
        });
      doc
        .fillColor("#a1a1aa")
        .font(REGULAR_FONT)
        .fontSize(7.8)
        .text(invoiceDateLabel, metaX, billNoY + 27, {
          width: metaW,
          align: "right",
        });

      // =========================================================================
      // 2. PAYMENT STATUS BAR (PAID / PENDING / FAILED)
      // =========================================================================
      let y = headerTop + headerH + 10;
      const statusBarH = 26;
      const statusPalette = paymentState.isPaid
        ? {
            bg: "#ecfdf5",
            border: "#a7f3d0",
            text: "#065f46",
            badgeBg: "#047857",
            badgeText: "#ffffff",
            leftPrefix: hasUnicodeFont ? "✓ " : "",
          }
        : paymentState.isFailed
        ? {
            bg: "#fef2f2",
            border: "#fecaca",
            text: "#991b1b",
            badgeBg: "#b91c1c",
            badgeText: "#ffffff",
            leftPrefix: "× ",
          }
        : {
            bg: "#fffbeb",
            border: "#fde68a",
            text: "#92400e",
            badgeBg: "#b45309",
            badgeText: "#ffffff",
            leftPrefix: "• ",
          };

      doc
        .roundedRect(left, y, pageWidth, statusBarH, 5)
        .fillAndStroke(statusPalette.bg, statusPalette.border);

      doc
        .fillColor(statusPalette.text)
        .font(BOLD_FONT)
        .fontSize(8.5)
        .text(
          `${statusPalette.leftPrefix}${paymentState.bannerTitle}`,
          left + 12,
          y + 8.5,
          { width: 250 }
        );

      const badgeW = 54;
      const badgeX = left + pageWidth - badgeW - 10;
      doc.roundedRect(badgeX, y + 5, badgeW, 16, 3).fill(statusPalette.badgeBg);
      doc
        .fillColor(statusPalette.badgeText)
        .font(BOLD_FONT)
        .fontSize(7.5)
        .text(paymentState.badgeText, badgeX, y + 9, {
          width: badgeW,
          align: "center",
        });

      doc
        .fillColor(statusPalette.text)
        .font(REGULAR_FONT)
        .fontSize(8)
        .text(paymentState.bannerSubtitle, left + 235, y + 9, {
          width: badgeX - (left + 235) - 10,
          align: "right",
        });

      // =========================================================================
      // 3. CUSTOMER & PAYMENT DETAILS (Dynamic Auto-Height Two-Column Section)
      // =========================================================================
      y += statusBarH + 12;
      const colGap = 14;
      const colW = (pageWidth - colGap) / 2;
      const innerPad = 14;
      const innerW = colW - innerPad * 2;

      const customerLines: Array<{ text: string; font: string; size: number; color: string; gapAfter: number }> = [
        {
          text: order.customerName || "Valued Customer",
          font: BOLD_FONT,
          size: 10,
          color: "#09090b",
          gapAfter: 4,
        },
        {
          text: `Mobile: ${order.customerPhone || "N/A"}`,
          font: REGULAR_FONT,
          size: 8.5,
          color: "#3f3f46",
          gapAfter: 2.5,
        },
        {
          text: `Email: ${order.customerEmail || "Not provided"}`,
          font: REGULAR_FONT,
          size: 8.5,
          color: "#3f3f46",
          gapAfter: 2.5,
        },
        {
          text: `Delivery: ${order.deliveryMethod === "delivery" ? "Hand Delivery" : "Studio Pick-up"}`,
          font: REGULAR_FONT,
          size: 8.5,
          color: "#3f3f46",
          gapAfter: 2.5,
        },
      ];
      if (order.customerAddress) {
        customerLines.push({
          text: `Address: ${order.customerAddress}`,
          font: REGULAR_FONT,
          size: 8.5,
          color: "#52525b",
          gapAfter: 2,
        });
      }

      const defaultPaymentMethod = paymentState.isCod
        ? "Cash on Delivery (COD)"
        : paymentState.isFailed
        ? "Online Payment (Failed)"
        : paymentState.isPending
        ? "UPI / Online (Pending Verification)"
        : "Razorpay Gateway";

      const paymentLines: Array<{ text: string; font: string; size: number; color: string; gapAfter: number }> = [
        {
          text: order.paymentMethod || defaultPaymentMethod,
          font: BOLD_FONT,
          size: 10,
          color: "#09090b",
          gapAfter: 4,
        },
        {
          text: `Status: ${paymentState.badgeText}${
            paymentState.isPending ? " — Payment Pending" : paymentState.isFailed ? " — Payment Failed" : " — Confirmed"
          }`,
          font: BOLD_FONT,
          size: 8.3,
          color: statusPalette.text,
          gapAfter: 2.5,
        },
      ];
      if (order.razorpayPaymentId) {
        paymentLines.push({
          text: `Razorpay Payment ID: ${order.razorpayPaymentId}`,
          font: REGULAR_FONT,
          size: 8.3,
          color: "#3f3f46",
          gapAfter: 2.5,
        });
      } else if (order.transactionId && !/^[a-f0-9]{40,}$/i.test(order.transactionId)) {
        paymentLines.push({
          text: `Transaction Ref: ${order.transactionId}`,
          font: REGULAR_FONT,
          size: 8.3,
          color: "#3f3f46",
          gapAfter: 2.5,
        });
      }
      if (order.razorpayOrderId) {
        paymentLines.push({
          text: `Razorpay Order ID: ${order.razorpayOrderId}`,
          font: REGULAR_FONT,
          size: 8.3,
          color: "#3f3f46",
          gapAfter: 2.5,
        });
      }
      if (gatewayRef) {
        paymentLines.push({
          text: `Gateway Ref: ${gatewayRef}`,
          font: REGULAR_FONT,
          size: 8.3,
          color: "#047857",
          gapAfter: 2.5,
        });
      }
      if (paymentState.isPaid && confirmedDateLabel) {
        paymentLines.push({
          text: `Confirmed: ${confirmedDateLabel}`,
          font: REGULAR_FONT,
          size: 8,
          color: "#52525b",
          gapAfter: 2,
        });
      }

      const measureColumnHeight = (lines: typeof customerLines) => {
        let total = 29; // header offset
        for (const line of lines) {
          doc.font(line.font).fontSize(line.size);
          total += doc.heightOfString(line.text, { width: innerW }) + line.gapAfter;
        }
        return total + 10;
      };

      const cardsH = Math.max(
        108,
        measureColumnHeight(customerLines),
        measureColumnHeight(paymentLines)
      );

      // Draw card frames
      doc.roundedRect(left, y, colW, cardsH, 6).fillAndStroke("#fafafa", "#e4e4e7");
      const rightCardX = left + colW + colGap;
      doc.roundedRect(rightCardX, y, colW, cardsH, 6).fillAndStroke("#fafafa", "#e4e4e7");

      const renderInfoCard = (
        title: string,
        lines: typeof customerLines,
        cardX: number
      ) => {
        doc
          .fillColor("#71717a")
          .font(BOLD_FONT)
          .fontSize(8)
          .text(title, cardX + innerPad, y + 12, {
            width: innerW,
            characterSpacing: 0.6,
          });
        let cy = y + 28;
        for (const line of lines) {
          doc.fillColor(line.color).font(line.font).fontSize(line.size);
          const h = doc.heightOfString(line.text, { width: innerW });
          doc.text(line.text, cardX + innerPad, cy, { width: innerW });
          cy += h + line.gapAfter;
        }
      };

      renderInfoCard("BILLED TO", customerLines, left);
      renderInfoCard("PAYMENT DETAILS", paymentLines, rightCardX);

      y += cardsH + 18;

      // =========================================================================
      // 4. ORDER SUMMARY TABLE (Multi-page with Repeated Black Table Header)
      // =========================================================================
      const colItemX = left + 12;
      const colItemW = 195;
      const colDetX = left + 215;
      const colDetW = 122;
      const colQtyX = left + 341;
      const colQtyW = 34;
      const colRateX = left + 379;
      const colRateW = 68;
      const colAmtX = left + 451;
      const colAmtW = 60;

      const drawContinuationHeader = () => {
        const contH = 38;
        doc.roundedRect(left, 30, pageWidth, contH, 5).fill("#000000");
        doc
          .fillColor("#ffffff")
          .font(BOLD_FONT)
          .fontSize(11)
          .text(cleanBrand, left + 14, 42, { width: 180 });
        doc
          .fillColor("#a1a1aa")
          .font(REGULAR_FONT)
          .fontSize(8)
          .text(`${billNo}  •  Order ${order.id}`, left + 200, 44, {
            width: pageWidth - 214,
            align: "right",
          });
        return 30 + contH + 16;
      };

      const drawItemsTableHeader = (topY: number, continuation = false) => {
        doc
          .fillColor("#52525b")
          .font(BOLD_FONT)
          .fontSize(8.5)
          .text(continuation ? "ORDER SUMMARY (CONTINUED)" : "ORDER SUMMARY", left, topY, {
            characterSpacing: 0.6,
          });
        const barY = topY + 14;
        doc.roundedRect(left, barY, pageWidth, 24, 4).fill("#09090b");
        doc.fillColor("#ffffff").font(BOLD_FONT).fontSize(7.8);
        doc.text("ITEM", colItemX, barY + 8, { width: colItemW });
        doc.text("DETAILS", colDetX, barY + 8, { width: colDetW });
        doc.text("QTY", colQtyX, barY + 8, { width: colQtyW, align: "center" });
        doc.text("UNIT PRICE", colRateX, barY + 8, { width: colRateW, align: "right" });
        doc.text("AMOUNT", colAmtX, barY + 8, { width: colAmtW, align: "right" });
        return barY + 28;
      };

      y = drawItemsTableHeader(y, false);

      const items = Array.isArray(order.items) ? order.items : [];
      items.forEach((item, index) => {
        const itemName = String(item.productName || "Article");
        const detailsText = `Size: ${item.size || "Free Size"}\nColour: ${
          item.color || "Standard"
        }`;

        doc.font(BOLD_FONT).fontSize(9);
        const nameH = doc.heightOfString(itemName, { width: colItemW });
        doc.font(REGULAR_FONT).fontSize(8);
        const detailsH = doc.heightOfString(detailsText, { width: colDetW });
        const rowH = Math.max(36, Math.max(nameH, detailsH) + 14);

        if (y + rowH > safeContentBottomY) {
          doc.addPage();
          y = drawContinuationHeader();
          y = drawItemsTableHeader(y, true);
        }

        if (index % 2 === 1) {
          doc.rect(left, y - 3, pageWidth, rowH).fill("#fafafa");
        }

        doc
          .fillColor("#09090b")
          .font(BOLD_FONT)
          .fontSize(9)
          .text(itemName, colItemX, y + 4, { width: colItemW });

        doc
          .fillColor("#52525b")
          .font(REGULAR_FONT)
          .fontSize(8)
          .text(detailsText, colDetX, y + 3, { width: colDetW });

        doc
          .fillColor("#18181b")
          .font(REGULAR_FONT)
          .fontSize(9)
          .text(String(item.quantity), colQtyX, y + 6, {
            width: colQtyW,
            align: "center",
          });

        doc
          .fillColor("#18181b")
          .font(REGULAR_FONT)
          .fontSize(9)
          .text(fmtMoney(item.price), colRateX, y + 6, {
            width: colRateW,
            align: "right",
          });

        doc
          .fillColor("#09090b")
          .font(BOLD_FONT)
          .fontSize(9)
          .text(fmtMoney(item.price * item.quantity), colAmtX, y + 6, {
            width: colAmtW,
            align: "right",
          });

        doc
          .moveTo(left, y + rowH - 3)
          .lineTo(left + pageWidth, y + rowH - 3)
          .strokeColor("#e4e4e7")
          .lineWidth(0.75)
          .stroke();

        y += rowH;
      });

      // =========================================================================
      // 5. PAYMENT CONFIRMATION BOX (LEFT) & TOTALS CARD (RIGHT)
      // =========================================================================
      const verificationLines: string[] = [];
      if (paymentState.isPaid) {
        verificationLines.push("Payment status: Confirmed & Paid");
        if (order.razorpayPaymentId) {
          verificationLines.push(`Payment ID: ${order.razorpayPaymentId}`);
        }
        if (order.razorpayOrderId) {
          verificationLines.push(`Razorpay Order ID: ${order.razorpayOrderId}`);
        }
        if (gatewayRef) {
          verificationLines.push(`Gateway receipt: ${gatewayRef}`);
        }
        verificationLines.push("Keep this invoice for your records.");
      } else if (paymentState.isFailed) {
        verificationLines.push("Payment status: Payment Failed");
        verificationLines.push("No payment was captured by the gateway.");
        verificationLines.push("This summary is not a paid tax receipt.");
        verificationLines.push(`Order Ref: ${order.id}`);
      } else {
        verificationLines.push(
          paymentState.isCod
            ? "Payment status: Pay on Delivery (COD)"
            : "Payment status: Payment Pending Confirmation"
        );
        verificationLines.push(`Order ID: ${order.id}`);
        verificationLines.push(`Bill Ref: ${billNo}`);
        verificationLines.push("Receipt updates automatically once paid.");
      }

      const totalsCardH = breakdown.gstRatePercent > 0 ? 124 : 106;
      const bottomH = Math.max(totalsCardH, 42 + verificationLines.length * 14 + 14);

      if (y + 18 + bottomH > safeContentBottomY) {
        doc.addPage();
        y = drawContinuationHeader();
      } else {
        y += 18;
      }

      const leftBoxW = 252;
      const totalsW = pageWidth - leftBoxW - 14;
      const totalsX = left + pageWidth - totalsW;

      // Left Verification / Status Box (NEVER includes HMAC signature or secrets)
      const boxColors = paymentState.isPaid
        ? { bg: "#ecfdf5", border: "#a7f3d0", title: "#065f46", text: "#047857" }
        : paymentState.isFailed
        ? { bg: "#fef2f2", border: "#fecaca", title: "#991b1b", text: "#b91c1c" }
        : { bg: "#fffbeb", border: "#fde68a", title: "#92400e", text: "#b45309" };

      doc
        .roundedRect(left, y, leftBoxW, bottomH, 6)
        .fillAndStroke(boxColors.bg, boxColors.border);

      doc
        .fillColor(boxColors.title)
        .font(BOLD_FONT)
        .fontSize(8.5)
        .text(
          paymentState.isPaid
            ? "GATEWAY VERIFICATION"
            : paymentState.isFailed
            ? "PAYMENT FAILED"
            : "PAYMENT PENDING",
          left + 14,
          y + 14,
          { width: leftBoxW - 28, characterSpacing: 0.4 }
        );

      let vy = y + 32;
      for (let i = 0; i < verificationLines.length; i++) {
        const isLastNote = i === verificationLines.length - 1;
        doc
          .fillColor(isLastNote ? boxColors.title : "#27272a")
          .font(REGULAR_FONT)
          .fontSize(8)
          .text(verificationLines[i], left + 14, vy, { width: leftBoxW - 28 });
        vy += doc.heightOfString(verificationLines[i], { width: leftBoxW - 28 }) + 4;
      }

      // Right Totals Summary Card
      doc
        .roundedRect(totalsX, y, totalsW, bottomH, 6)
        .fillAndStroke("#fafafa", "#e4e4e7");

      const drawSummaryRow = (
        label: string,
        value: string,
        rowY: number,
        opts?: { muted?: boolean }
      ) => {
        doc
          .fillColor(opts?.muted ? "#71717a" : "#3f3f46")
          .font(REGULAR_FONT)
          .fontSize(opts?.muted ? 8 : 9)
          .text(label, totalsX + 14, rowY, { width: 138 });
        doc
          .fillColor(opts?.muted ? "#52525b" : "#18181b")
          .font(REGULAR_FONT)
          .fontSize(opts?.muted ? 8.2 : 9)
          .text(value, totalsX + 142, rowY, {
            width: totalsW - 156,
            align: "right",
          });
      };

      drawSummaryRow("Subtotal", fmtMoney(breakdown.itemsSubtotal), y + 16);
      drawSummaryRow(
        "Delivery fee",
        breakdown.deliveryFee > 0 ? fmtMoney(breakdown.deliveryFee) : "Free",
        y + 36
      );
      if (breakdown.gstRatePercent > 0) {
        drawSummaryRow(
          `GST (${breakdown.gstRatePercent}% included)`,
          fmtMoney(breakdown.gstIncludedAmount),
          y + 56,
          { muted: true }
        );
      }

      const dividerY = y + (breakdown.gstRatePercent > 0 ? 78 : 60);
      doc
        .moveTo(totalsX + 14, dividerY)
        .lineTo(totalsX + totalsW - 14, dividerY)
        .strokeColor("#d4d4d8")
        .lineWidth(0.9)
        .stroke();

      const totalRowY = dividerY + 13;
      const totalAccentColor = paymentState.isPaid
        ? "#047857"
        : paymentState.isFailed
        ? "#b91c1c"
        : "#b45309";
      doc
        .fillColor(totalAccentColor)
        .font(BOLD_FONT)
        .fontSize(9)
        .text(paymentState.totalLabel, totalsX + 14, totalRowY + 4, { width: 138 });
      doc
        .fillColor(totalAccentColor)
        .font(BOLD_FONT)
        .fontSize(15)
        .text(fmtMoney(breakdown.grandTotal), totalsX + 142, totalRowY - 1, {
          width: totalsW - 156,
          align: "right",
        });

      // =========================================================================
      // 6. CONSISTENT FOOTER ACROSS ALL PAGES (zero extra blank pages)
      // =========================================================================
      const range = doc.bufferedPageRange();
      const totalPages = range.count;
      for (let i = 0; i < totalPages; i++) {
        doc.switchToPage(range.start + i);
        doc
          .moveTo(left, footerTopY)
          .lineTo(left + pageWidth, footerTopY)
          .strokeColor("#e4e4e7")
          .lineWidth(0.75)
          .stroke();

        doc
          .fillColor("#3f3f46")
          .font(BOLD_FONT)
          .fontSize(8.2)
          .text(
            "Thank you for choosing Thread Den. We appreciate your order.",
            left,
            footerTopY + 8,
            { width: pageWidth, align: "center", lineBreak: false }
          );

        const secondLine = biz.businessAddress
          ? `Registered Office: ${biz.businessAddress} • Please contact Thread Den for order or billing assistance.`
          : "This is a computer-generated document. Please contact Thread Den for order or billing assistance.";

        doc
          .fillColor("#71717a")
          .font(REGULAR_FONT)
          .fontSize(7.2)
          .text(secondLine, left, footerTopY + 20, {
            width: pageWidth,
            align: "center",
            lineBreak: false,
          });

        const pageSuffix = totalPages > 1 ? `  •  Page ${i + 1} of ${totalPages}` : "";
        const gstSuffix = biz.gstin ? `  •  GSTIN: ${biz.gstin}` : "";
        doc
          .fillColor("#71717a")
          .font(REGULAR_FONT)
          .fontSize(7.2)
          .text(
            `${cleanBrand} • WEAR YOUR STORY${gstSuffix}${pageSuffix}`,
            left,
            footerTopY + 31,
            { width: pageWidth, align: "center", lineBreak: false }
          );
      }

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
    overrideFilename,
  } = params;
  const billNumber = (order.billNumber || `BILL-${order.id}`).replace(/[^a-zA-Z0-9._-]/g, "");
  const cleanBrand = brandName.replace(/[^a-zA-Z0-9]+/g, "_");
  const filename = overrideFilename
    ? overrideFilename.replace(/[^a-zA-Z0-9._-]/g, "")
    : `${cleanBrand}_Invoice_${billNumber}.pdf`;

  // Always render the authoritative invoice directly from the canonical PostgreSQL order record
  const buffer = await generateInvoicePdfBuffer(order, currencySymbol, brandName);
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
        id: "ORD-SAMPLE01",
        billNumber: "BILL-TD-2026-SAMPLE01",
        customerName: "Sample Customer",
        customerPhone: "+91 98400 00000",
        customerEmail: "customer@example.com",
        customerAddress: "Sample Delivery Address, Chennai, Tamil Nadu",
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
        createdAt: new Date().toISOString(),
        paymentChannel: "upi",
        paymentMethod: "Razorpay UPI",
        paymentStatus: "paid",
        transactionId: "pay_SamplePreview01",
        razorpayOrderId: "order_SamplePreview01",
        razorpayPaymentId: "pay_SamplePreview01",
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
