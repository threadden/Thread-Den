import { jsPDF } from "jspdf";
import autoTable from "jspdf-autotable";
import { Order } from "../types";
import {
  calculateInvoiceBreakdown,
  formatIndianCurrency,
  formatInvoiceDateTime,
  resolveInvoicePaymentState,
  sanitizeGatewayReference,
} from "./invoiceCalculations";

export interface GenerateOrderPdfOptions {
  brandName?: string;
  currencySymbol?: string;
  autoDownload?: boolean;
  gstRatePercent?: number;
  gstin?: string;
  businessAddress?: string;
}

export interface GeneratedOrderPdfResult {
  doc: jsPDF;
  blob: Blob;
  base64: string;
  dataUri: string;
  filename: string;
  billNumber: string;
  orderId: string;
  download: () => void;
}

interface CachedInvoiceAssets {
  logoWhiteDataUrl?: string;
  fontRegularBase64?: string;
  fontBoldBase64?: string;
}

const cachedAssets: CachedInvoiceAssets = {};
let assetPreloadPromise: Promise<void> | null = null;

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function fetchAsBase64(url: string): Promise<string | undefined> {
  try {
    const resp = await fetch(url);
    if (!resp.ok) return undefined;
    const buf = await resp.arrayBuffer();
    if (!buf || buf.byteLength === 0) return undefined;
    return arrayBufferToBase64(buf);
  } catch {
    return undefined;
  }
}

/**
 * Preloads the Thread Den logo PNG and Unicode DejaVu Sans fonts in the browser
 * so jsPDF renders crisp `₹` currency glyphs and the actual brand monogram logo.
 */
export function preloadInvoiceAssets(): Promise<void> {
  if (typeof window === "undefined") {
    return Promise.resolve();
  }
  if (
    cachedAssets.logoWhiteDataUrl &&
    cachedAssets.fontRegularBase64 &&
    cachedAssets.fontBoldBase64
  ) {
    return Promise.resolve();
  }
  if (assetPreloadPromise) {
    return assetPreloadPromise;
  }

  assetPreloadPromise = Promise.all([
    fetchAsBase64("/assets/aistudio/logo_monogram_white.png").then((b64) => {
      if (b64) {
        cachedAssets.logoWhiteDataUrl = `data:image/png;base64,${b64}`;
      }
    }),
    fetchAsBase64("/assets/fonts/DejaVuSans.ttf").then((b64) => {
      if (b64) {
        cachedAssets.fontRegularBase64 = b64;
      }
    }),
    fetchAsBase64("/assets/fonts/DejaVuSans-Bold.ttf").then((b64) => {
      if (b64) {
        cachedAssets.fontBoldBase64 = b64;
      }
    }),
  ])
    .then(() => undefined)
    .catch(() => undefined);

  return assetPreloadPromise;
}

if (typeof window !== "undefined") {
  void preloadInvoiceAssets();
}

function sanitizeBillNumber(order: Order): string {
  const raw = order.billNumber || `BILL-${order.id}`;
  return raw.replace(/[^a-zA-Z0-9._-]/g, "");
}

function getEnvGstRate(): number {
  const metaEnv = (import.meta as unknown as { env?: Record<string, string | undefined> })
    ?.env;
  const raw = metaEnv?.VITE_GST_RATE_PERCENT;
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 28) {
      return parsed;
    }
  }
  return 5;
}

function getEnvBusinessMetadata(): { gstin?: string; businessAddress?: string } {
  const metaEnv = (import.meta as unknown as { env?: Record<string, string | undefined> })
    ?.env;
  return {
    gstin: metaEnv?.VITE_MERCHANT_GSTIN?.trim() || undefined,
    businessAddress: metaEnv?.VITE_MERCHANT_BUSINESS_ADDRESS?.trim() || undefined,
  };
}

/**
 * Generates an A4 Tax Invoice / Payment Summary PDF from a canonical Order
 * using jsPDF + jspdf-autotable. Matches the backend PDFKit invoice layout.
 */
export function generateOrderPDF(
  order: Order,
  options: GenerateOrderPdfOptions = {}
): GeneratedOrderPdfResult {
  const brandName = (options.brandName || "THREAD DEN").trim().toUpperCase();
  const currencySymbol = options.currencySymbol || "₹";
  const billNumber = sanitizeBillNumber(order);
  const cleanBrand = brandName.replace(/[^a-zA-Z0-9]+/g, "_") || "THREAD_DEN";
  const filename = `${cleanBrand}_Invoice_${billNumber}.pdf`;

  const envBiz = getEnvBusinessMetadata();
  const gstRatePercent =
    options.gstRatePercent !== undefined ? options.gstRatePercent : getEnvGstRate();
  const gstin = options.gstin || envBiz.gstin;
  const businessAddress = options.businessAddress || envBiz.businessAddress;

  const paymentState = resolveInvoicePaymentState(order);
  const breakdown = calculateInvoiceBreakdown(order, gstRatePercent);
  const invoiceDateLabel = formatInvoiceDateTime(order.createdAt);
  const gatewayRef = sanitizeGatewayReference(order);

  const doc = new jsPDF({
    orientation: "portrait",
    unit: "mm",
    format: "a4",
  });

  const hasUnicodeFont = Boolean(
    cachedAssets.fontRegularBase64 && cachedAssets.fontBoldBase64
  );
  if (hasUnicodeFont && cachedAssets.fontRegularBase64 && cachedAssets.fontBoldBase64) {
    doc.addFileToVFS("DejaVuSans.ttf", cachedAssets.fontRegularBase64);
    doc.addFont("DejaVuSans.ttf", "TDRegular", "normal");
    doc.addFileToVFS("DejaVuSans-Bold.ttf", cachedAssets.fontBoldBase64);
    doc.addFont("DejaVuSans-Bold.ttf", "TDRegular", "bold");
  }

  const fontFamily = hasUnicodeFont ? "TDRegular" : "helvetica";
  const effectiveCurrency =
    currencySymbol === "₹" && !hasUnicodeFont ? "Rs. " : currencySymbol;
  const fmtMoney = (amt: number) => formatIndianCurrency(amt, effectiveCurrency);

  doc.setProperties({
    title: `${brandName} Invoice ${billNumber}`,
    subject: `${paymentState.documentTitle} for Order ${order.id}`,
    author: brandName,
    creator: `${brandName} Billing Engine`,
  });

  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 12.7;
  const contentW = pageWidth - margin * 2;
  const footerLineY = pageHeight - 21;

  // =========================================================================
  // 1. TOP BLACK BRAND HEADER BANNER (with actual supplied white-on-black logo)
  // =========================================================================
  const headerTop = 10.5;
  const headerH = 29.5;
  doc.setFillColor(0, 0, 0);
  doc.roundedRect(margin, headerTop, contentW, headerH, 2.2, 2.2, "F");

  let textStartX = margin + 6.5;
  if (cachedAssets.logoWhiteDataUrl) {
    // logo_monogram_white.png aspect ratio: 1254 x 920
    const logoW = 28.5;
    const logoH = Math.round(logoW * (920 / 1254) * 100) / 100;
    const logoY = headerTop + (headerH - logoH) / 2;
    doc.addImage(cachedAssets.logoWhiteDataUrl, "PNG", margin + 5, logoY, logoW, logoH);
    textStartX = margin + 37.5;
  }

  doc.setTextColor(255, 255, 255);
  doc.setFont(fontFamily, "bold");
  doc.setFontSize(16.5);
  doc.text(brandName, textStartX, headerTop + 12.5);

  doc.setTextColor(161, 161, 170);
  doc.setFont(fontFamily, "normal");
  doc.setFontSize(8);
  doc.text("WEAR YOUR STORY", textStartX, headerTop + 18.2);

  if (gstin) {
    doc.setTextColor(113, 113, 122);
    doc.setFontSize(7.2);
    doc.text(`GSTIN: ${gstin}`, textStartX, headerTop + 23.8);
  }

  // Right-aligned invoice metadata
  const rightX = margin + contentW - 5.5;
  doc.setTextColor(255, 255, 255);
  doc.setFont(fontFamily, "bold");
  doc.setFontSize(9.6);
  doc.text(paymentState.documentTitle, rightX, headerTop + 8.5, { align: "right" });

  doc.setTextColor(228, 228, 231);
  doc.setFont(fontFamily, "bold");
  doc.setFontSize(9.2);
  doc.text(billNumber, rightX, headerTop + 14.5, { align: "right" });

  doc.setTextColor(212, 212, 216);
  doc.setFont(fontFamily, "normal");
  doc.setFontSize(7.8);
  doc.text(`Order ID: ${order.id}`, rightX, headerTop + 19.8, { align: "right" });

  doc.setTextColor(161, 161, 170);
  doc.setFontSize(7.4);
  doc.text(invoiceDateLabel, rightX, headerTop + 24.5, { align: "right" });

  // =========================================================================
  // 2. PAYMENT STATUS BANNER (PAID / PENDING / FAILED)
  // =========================================================================
  const statusTop = headerTop + headerH + 3.5;
  const statusH = 9.2;
  const statusPalette = paymentState.isPaid
    ? {
        bg: [236, 253, 245] as const,
        border: [167, 243, 208] as const,
        text: [6, 95, 70] as const,
        badge: [4, 120, 87] as const,
      }
    : paymentState.isFailed
    ? {
        bg: [254, 242, 242] as const,
        border: [254, 202, 202] as const,
        text: [153, 27, 27] as const,
        badge: [185, 28, 28] as const,
      }
    : {
        bg: [255, 251, 235] as const,
        border: [253, 230, 138] as const,
        text: [146, 64, 14] as const,
        badge: [180, 83, 9] as const,
      };

  doc.setFillColor(statusPalette.bg[0], statusPalette.bg[1], statusPalette.bg[2]);
  doc.setDrawColor(
    statusPalette.border[0],
    statusPalette.border[1],
    statusPalette.border[2]
  );
  doc.setLineWidth(0.3);
  doc.roundedRect(margin, statusTop, contentW, statusH, 1.8, 1.8, "FD");

  doc.setTextColor(statusPalette.text[0], statusPalette.text[1], statusPalette.text[2]);
  doc.setFont(fontFamily, "bold");
  doc.setFontSize(8);
  doc.text(paymentState.bannerTitle, margin + 4.2, statusTop + 5.8);

  const badgeW = 19;
  const badgeX = margin + contentW - badgeW - 3.5;
  doc.setFillColor(statusPalette.badge[0], statusPalette.badge[1], statusPalette.badge[2]);
  doc.roundedRect(badgeX, statusTop + 1.8, badgeW, 5.6, 1.1, 1.1, "F");
  doc.setTextColor(255, 255, 255);
  doc.setFont(fontFamily, "bold");
  doc.setFontSize(7.2);
  doc.text(paymentState.badgeText, badgeX + badgeW / 2, statusTop + 5.6, {
    align: "center",
  });

  doc.setTextColor(statusPalette.text[0], statusPalette.text[1], statusPalette.text[2]);
  doc.setFont(fontFamily, "normal");
  doc.setFontSize(7.6);
  doc.text(paymentState.bannerSubtitle, badgeX - 3.5, statusTop + 5.7, {
    align: "right",
  });

  // =========================================================================
  // 3. BILLED TO & PAYMENT DETAILS (Dynamic Auto-Height Two-Column Cards)
  // =========================================================================
  const cardTop = statusTop + statusH + 4.2;
  const colGap = 5;
  const colW = (contentW - colGap) / 2;
  const innerPad = 5;
  const innerW = colW - innerPad * 2;

  const customerLines: Array<{
    text: string;
    bold?: boolean;
    size: number;
    color: [number, number, number];
    gapAfter: number;
  }> = [
    {
      text: order.customerName || "Valued Customer",
      bold: true,
      size: 9.8,
      color: [9, 9, 11],
      gapAfter: 1.5,
    },
    {
      text: `Mobile: ${order.customerPhone || "N/A"}`,
      size: 8.2,
      color: [63, 63, 70],
      gapAfter: 1.1,
    },
    {
      text: `Email: ${order.customerEmail || "Not provided"}`,
      size: 8.2,
      color: [63, 63, 70],
      gapAfter: 1.1,
    },
    {
      text: `Delivery: ${
        order.deliveryMethod === "delivery" ? "Hand Delivery" : "Studio Pick-up"
      }`,
      size: 8.2,
      color: [63, 63, 70],
      gapAfter: 1.1,
    },
  ];
  if (order.customerAddress) {
    customerLines.push({
      text: `Address: ${order.customerAddress}`,
      size: 8.1,
      color: [82, 82, 91],
      gapAfter: 1,
    });
  }

  const defaultPaymentMethod = paymentState.isCod
    ? "Cash on Delivery (COD)"
    : paymentState.isFailed
    ? "Online Payment (Failed)"
    : paymentState.isPending
    ? "UPI / Online (Pending Verification)"
    : "Razorpay Gateway";

  const paymentLines: typeof customerLines = [
    {
      text: order.paymentMethod || defaultPaymentMethod,
      bold: true,
      size: 9.8,
      color: [9, 9, 11],
      gapAfter: 1.5,
    },
    {
      text: `Status: ${paymentState.badgeText}${
        paymentState.isPending
          ? " — Payment Pending"
          : paymentState.isFailed
          ? " — Payment Failed"
          : " — Confirmed"
      }`,
      bold: true,
      size: 8.1,
      color: [...statusPalette.text],
      gapAfter: 1.1,
    },
  ];

  if (order.razorpayPaymentId) {
    paymentLines.push({
      text: `Razorpay Payment ID: ${order.razorpayPaymentId}`,
      size: 8.1,
      color: [63, 63, 70],
      gapAfter: 1.1,
    });
  } else if (order.transactionId && !/^[a-f0-9]{40,}$/i.test(order.transactionId)) {
    paymentLines.push({
      text: `Transaction Ref: ${order.transactionId}`,
      size: 8.1,
      color: [63, 63, 70],
      gapAfter: 1.1,
    });
  }
  if (order.razorpayOrderId) {
    paymentLines.push({
      text: `Razorpay Order ID: ${order.razorpayOrderId}`,
      size: 8.1,
      color: [63, 63, 70],
      gapAfter: 1.1,
    });
  }
  if (gatewayRef) {
    paymentLines.push({
      text: `Gateway Ref: ${gatewayRef}`,
      size: 8,
      color: [4, 120, 87],
      gapAfter: 1.1,
    });
  }

  const measureLinesHeight = (lines: typeof customerLines) => {
    let total = 10.5; // section label offset
    for (const line of lines) {
      doc.setFont(fontFamily, line.bold ? "bold" : "normal");
      doc.setFontSize(line.size);
      const wrapped: string[] = doc.splitTextToSize(line.text, innerW);
      total += wrapped.length * (line.size * 0.42) + line.gapAfter;
    }
    return total + 3.5;
  };

  const cardH = Math.max(
    38,
    measureLinesHeight(customerLines),
    measureLinesHeight(paymentLines)
  );

  const rightCardX = margin + colW + colGap;
  doc.setFillColor(250, 250, 250);
  doc.setDrawColor(228, 228, 231);
  doc.setLineWidth(0.3);
  doc.roundedRect(margin, cardTop, colW, cardH, 2.1, 2.1, "FD");
  doc.roundedRect(rightCardX, cardTop, colW, cardH, 2.1, 2.1, "FD");

  const renderInfoCard = (
    title: string,
    lines: typeof customerLines,
    cardX: number
  ) => {
    doc.setTextColor(113, 113, 122);
    doc.setFont(fontFamily, "bold");
    doc.setFontSize(7.6);
    doc.text(title, cardX + innerPad, cardTop + 6);

    let cy = cardTop + 11.8;
    for (const line of lines) {
      doc.setTextColor(...line.color);
      doc.setFont(fontFamily, line.bold ? "bold" : "normal");
      doc.setFontSize(line.size);
      const wrapped: string[] = doc.splitTextToSize(line.text, innerW);
      doc.text(wrapped, cardX + innerPad, cy);
      cy += wrapped.length * (line.size * 0.42) + line.gapAfter;
    }
  };

  renderInfoCard("BILLED TO", customerLines, margin);
  renderInfoCard("PAYMENT DETAILS", paymentLines, rightCardX);

  // =========================================================================
  // 4. ORDER SUMMARY TABLE (Multi-page with Repeated Black Table Header)
  // =========================================================================
  const tableLabelY = cardTop + cardH + 7;
  doc.setTextColor(82, 82, 91);
  doc.setFont(fontFamily, "bold");
  doc.setFontSize(8.5);
  doc.text("ORDER SUMMARY", margin, tableLabelY);

  const itemRows = (order.items || []).map((item) => [
    String(item.productName || "Article"),
    `Size: ${item.size || "Free Size"}\nColour: ${item.color || "Standard"}`,
    String(item.quantity),
    fmtMoney(item.price),
    fmtMoney(item.price * item.quantity),
  ]);

  autoTable(doc, {
    startY: tableLabelY + 2.5,
    margin: { top: 26, left: margin, right: margin, bottom: 26 },
    showHead: "everyPage",
    head: [["ITEM", "DETAILS", "QTY", "UNIT PRICE", "AMOUNT"]],
    body: itemRows,
    theme: "plain",
    styles: {
      font: fontFamily,
      fontSize: 8.5,
      textColor: [24, 24, 27],
      cellPadding: { top: 3.3, right: 3, bottom: 3.3, left: 3 },
      lineColor: [228, 228, 231],
      lineWidth: 0.25,
      valign: "middle",
    },
    headStyles: {
      fillColor: [9, 9, 11],
      textColor: [255, 255, 255],
      fontStyle: "bold",
      fontSize: 7.6,
      cellPadding: { top: 3.1, right: 3, bottom: 3.1, left: 3 },
    },
    alternateRowStyles: {
      fillColor: [250, 250, 250],
    },
    columnStyles: {
      0: { cellWidth: 68, halign: "left", fontStyle: "bold" },
      1: { cellWidth: 44, halign: "left", fontSize: 7.8, textColor: [82, 82, 91] },
      2: { cellWidth: 14, halign: "center" },
      3: { cellWidth: 27, halign: "right" },
      4: { cellWidth: "auto", halign: "right", fontStyle: "bold" },
    },
    didDrawPage: (hookData) => {
      if (hookData.pageNumber > 1) {
        doc.setFillColor(0, 0, 0);
        doc.roundedRect(margin, 9.5, contentW, 11.5, 1.8, 1.8, "F");
        doc.setTextColor(255, 255, 255);
        doc.setFont(fontFamily, "bold");
        doc.setFontSize(9.5);
        doc.text(brandName, margin + 4.5, 16.5);
        doc.setTextColor(161, 161, 170);
        doc.setFont(fontFamily, "normal");
        doc.setFontSize(7.6);
        doc.text(`${billNumber}  •  Order ${order.id}`, margin + contentW - 4.5, 16.4, {
          align: "right",
        });
      }
    },
  });

  // =========================================================================
  // 5. VERIFICATION CALLOUT (LEFT) & TOTALS SUMMARY CARD (RIGHT)
  // =========================================================================
  const lastTableY = (doc as unknown as { lastAutoTable?: { finalY?: number } })
    .lastAutoTable?.finalY;
  let summaryY = (lastTableY || tableLabelY + 28) + 6.5;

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
    verificationLines.push(`Bill Ref: ${billNumber}`);
    verificationLines.push("Receipt updates automatically once paid.");
  }

  const totalsCardH = breakdown.gstRatePercent > 0 ? 44 : 38;
  const summaryBoxH = Math.max(totalsCardH, 16 + verificationLines.length * 5.2 + 5);

  if (summaryY + summaryBoxH > footerLineY - 6) {
    doc.addPage();
    doc.setFillColor(0, 0, 0);
    doc.roundedRect(margin, 9.5, contentW, 11.5, 1.8, 1.8, "F");
    doc.setTextColor(255, 255, 255);
    doc.setFont(fontFamily, "bold");
    doc.setFontSize(9.5);
    doc.text(brandName, margin + 4.5, 16.5);
    doc.setTextColor(161, 161, 170);
    doc.setFont(fontFamily, "normal");
    doc.setFontSize(7.6);
    doc.text(`${billNumber}  •  Order ${order.id}`, margin + contentW - 4.5, 16.4, {
      align: "right",
    });
    summaryY = 28;
  }

  const leftBoxW = 88;
  const summaryBoxW = contentW - leftBoxW - 5;
  const summaryBoxX = margin + contentW - summaryBoxW;

  // Left verification / status box (NEVER prints HMAC signature or secrets)
  doc.setFillColor(statusPalette.bg[0], statusPalette.bg[1], statusPalette.bg[2]);
  doc.setDrawColor(
    statusPalette.border[0],
    statusPalette.border[1],
    statusPalette.border[2]
  );
  doc.setLineWidth(0.3);
  doc.roundedRect(margin, summaryY, leftBoxW, summaryBoxH, 2.1, 2.1, "FD");

  doc.setTextColor(statusPalette.text[0], statusPalette.text[1], statusPalette.text[2]);
  doc.setFont(fontFamily, "bold");
  doc.setFontSize(8.2);
  doc.text(
    paymentState.isPaid
      ? "GATEWAY VERIFICATION"
      : paymentState.isFailed
      ? "PAYMENT FAILED"
      : "PAYMENT PENDING",
    margin + 5,
    summaryY + 6.8
  );

  let vy = summaryY + 13;
  for (let i = 0; i < verificationLines.length; i++) {
    const isLastNote = i === verificationLines.length - 1;
    const lineColor = isLastNote ? statusPalette.text : ([39, 39, 42] as const);
    doc.setTextColor(lineColor[0], lineColor[1], lineColor[2]);
    doc.setFont(fontFamily, "normal");
    doc.setFontSize(7.8);
    doc.text(verificationLines[i], margin + 5, vy, { maxWidth: leftBoxW - 10 });
    vy += 5.1;
  }

  // Right Totals Card
  doc.setFillColor(250, 250, 250);
  doc.setDrawColor(228, 228, 231);
  doc.roundedRect(summaryBoxX, summaryY, summaryBoxW, summaryBoxH, 2.1, 2.1, "FD");

  const drawTotalRow = (
    label: string,
    val: string,
    offsetY: number,
    opts?: { muted?: boolean }
  ) => {
    doc.setFont(fontFamily, "normal");
    doc.setFontSize(opts?.muted ? 7.8 : 8.6);
    if (opts?.muted) {
      doc.setTextColor(113, 113, 122);
    } else {
      doc.setTextColor(63, 63, 70);
    }
    doc.text(label, summaryBoxX + 5, summaryY + offsetY);

    if (opts?.muted) {
      doc.setTextColor(82, 82, 91);
    } else {
      doc.setTextColor(24, 24, 27);
    }
    doc.text(val, summaryBoxX + summaryBoxW - 5, summaryY + offsetY, {
      align: "right",
    });
  };

  drawTotalRow("Subtotal", fmtMoney(breakdown.itemsSubtotal), 7.5);
  drawTotalRow(
    "Delivery fee",
    breakdown.deliveryFee > 0 ? fmtMoney(breakdown.deliveryFee) : "Free",
    14.2
  );
  if (breakdown.gstRatePercent > 0) {
    drawTotalRow(
      `GST (${breakdown.gstRatePercent}% included)`,
      fmtMoney(breakdown.gstIncludedAmount),
      20.9,
      { muted: true }
    );
  }

  const dividerOffset = breakdown.gstRatePercent > 0 ? 25.5 : 19.5;
  doc.setDrawColor(212, 212, 216);
  doc.setLineWidth(0.35);
  doc.line(
    summaryBoxX + 5,
    summaryY + dividerOffset,
    summaryBoxX + summaryBoxW - 5,
    summaryY + dividerOffset
  );

  const totalTextOffset = dividerOffset + 8.5;
  doc.setTextColor(statusPalette.badge[0], statusPalette.badge[1], statusPalette.badge[2]);
  doc.setFont(fontFamily, "bold");
  doc.setFontSize(9.2);
  doc.text(paymentState.totalLabel, summaryBoxX + 5, summaryY + totalTextOffset);
  doc.setFontSize(13.5);
  doc.text(
    fmtMoney(breakdown.grandTotal),
    summaryBoxX + summaryBoxW - 5,
    summaryY + totalTextOffset,
    { align: "right" }
  );

  // =========================================================================
  // 6. CONSISTENT FOOTER ACROSS ALL PAGES
  // =========================================================================
  const totalPages = doc.getNumberOfPages();
  for (let p = 1; p <= totalPages; p++) {
    doc.setPage(p);
    doc.setDrawColor(228, 228, 231);
    doc.setLineWidth(0.3);
    doc.line(margin, footerLineY, margin + contentW, footerLineY);

    doc.setTextColor(63, 63, 70);
    doc.setFont(fontFamily, "bold");
    doc.setFontSize(8);
    doc.text(
      "Thank you for choosing Thread Den. We appreciate your order.",
      pageWidth / 2,
      footerLineY + 5,
      { align: "center" }
    );

    const secondLine = businessAddress
      ? `Registered Office: ${businessAddress} • Please contact Thread Den for order or billing assistance.`
      : "This is a computer-generated document. Please contact Thread Den for order or billing assistance.";

    doc.setTextColor(113, 113, 122);
    doc.setFont(fontFamily, "normal");
    doc.setFontSize(7.1);
    doc.text(secondLine, pageWidth / 2, footerLineY + 9.2, { align: "center" });

    const pageSuffix = totalPages > 1 ? `  •  Page ${p} of ${totalPages}` : "";
    const gstSuffix = gstin ? `  •  GSTIN: ${gstin}` : "";
    doc.text(
      `${brandName} • WEAR YOUR STORY${gstSuffix}${pageSuffix}`,
      pageWidth / 2,
      footerLineY + 13.2,
      { align: "center" }
    );
  }

  const dataUri = doc.output("datauristring");
  const commaIdx = dataUri.indexOf(",");
  const base64 = commaIdx >= 0 ? dataUri.slice(commaIdx + 1) : "";
  const blob = doc.output("blob");

  if (options.autoDownload) {
    doc.save(filename);
  }

  return {
    doc,
    blob,
    base64,
    dataUri,
    filename,
    billNumber,
    orderId: order.id,
    download: () => doc.save(filename),
  };
}

/**
 * Convenience helper to immediately generate and download the Order PDF invoice.
 */
export function downloadOrderPDF(
  order: Order,
  options: Omit<GenerateOrderPdfOptions, "autoDownload"> = {}
): GeneratedOrderPdfResult {
  return generateOrderPDF(order, { ...options, autoDownload: true });
}
