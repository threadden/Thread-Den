import crypto from "node:crypto";
import express from "express";
import nodemailer from "nodemailer";
import {
  generateAndStorePdfBill,
  getConfiguredBusinessConfig,
  getPublicBaseUrl,
  PdfOrderPayload,
} from "./pdfInvoice";
import {
  calculateInvoiceBreakdown,
  formatIndianCurrency,
  formatInvoiceDateTime,
  resolveInvoicePaymentState,
  sanitizeGatewayReference,
} from "./src/utils/invoiceCalculations";
import {
  authorizeGuestOrderAccess,
  ensurePgSchema,
  isPostgresConfigured,
  passesCsrfCheck,
  resolveAuthFromRequest,
  resolveGuestTokenFromRequest,
  type AuthTokenPayload,
} from "./pgDb";
import { processOutboxJobForOrder } from "./fulfillmentOutbox";

export interface DispatchOrderItem {
  productId: string;
  productName: string;
  size: string;
  color: string;
  price: number;
  quantity: number;
}

export interface DispatchOrderPayload extends PdfOrderPayload {}

export type DeliveryStatus =
  | "in_flight"
  | "delivered"
  | "failed"
  | "fallback"
  | "uncertain";

export interface ChannelDispatchResult {
  channel: "whatsapp" | "sms" | "email" | "bill_email";
  status?: DeliveryStatus;
  delivered: boolean;
  mode: "api" | "fallback_link";
  provider: string;
  recipient: string;
  reason?: string;
  messageId?: string;
  fallbackUrl?: string;
  timestamp: string;
}

export interface OrderDispatchResponse {
  dispatchedAt: string;
  pdfGenerated: boolean;
  pdfFilename?: string;
  pdfPath?: string;
  pdfUrl?: string;
  whatsappText?: string;
  whatsapp: ChannelDispatchResult;
  sms: ChannelDispatchResult;
  email: ChannelDispatchResult;
  billEmail: ChannelDispatchResult;
}

function normalizePhoneDigits(phone: string, defaultCountryCode = "91"): string {
  const digits = (phone || "").replace(/[^0-9]/g, "");
  if (!digits) return "";
  if (digits.length === 10) return `${defaultCountryCode}${digits}`;
  if (digits.startsWith("0") && digits.length === 11) {
    return `${defaultCountryCode}${digits.slice(1)}`;
  }
  return digits;
}

function toE164(phone: string, defaultCountryCode = "91"): string {
  const digits = normalizePhoneDigits(phone, defaultCountryCode);
  return digits ? `+${digits}` : "";
}

function escapeHtml(value: string): string {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function hasSmtpConfig(): boolean {
  return Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
}

const EXTERNAL_FETCH_TIMEOUT_MS = 15_000;

type PooledTransporter = ReturnType<typeof nodemailer.createTransport>;
let cachedSmtpKey = "";
let cachedSmtpTransporter: PooledTransporter | null = null;

function getPooledSmtpTransporter(): PooledTransporter {
  const host = process.env.SMTP_HOST || "";
  const port = Number(process.env.SMTP_PORT || 465);
  const secure =
    process.env.SMTP_SECURE !== undefined
      ? process.env.SMTP_SECURE === "true"
      : port === 465;
  const user = process.env.SMTP_USER || "";
  const pass = process.env.SMTP_PASS || "";
  const nextKey = `${host}|${port}|${secure}|${user}|${pass}`;

  if (cachedSmtpTransporter && cachedSmtpKey === nextKey) {
    return cachedSmtpTransporter;
  }

  if (cachedSmtpTransporter) {
    try {
      cachedSmtpTransporter.close();
    } catch {
      // Ignore close failures on stale transporter
    }
  }

  cachedSmtpTransporter = nodemailer.createTransport({
    host,
    port,
    secure,
    pool: true,
    maxConnections: 3,
    maxMessages: 100,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000,
    auth: { user, pass },
  });
  cachedSmtpKey = nextKey;
  return cachedSmtpTransporter;
}

function hasResendConfig(): boolean {
  return Boolean(process.env.RESEND_API_KEY);
}

function hasWhatsAppConfig(): boolean {
  const hasMeta = Boolean(process.env.WHATSAPP_CLOUD_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID);
  const hasTwilioWa = Boolean(
    process.env.TWILIO_ACCOUNT_SID &&
      process.env.TWILIO_AUTH_TOKEN &&
      process.env.TWILIO_WHATSAPP_FROM
  );
  return hasMeta || hasTwilioWa;
}

function hasSmsConfig(): boolean {
  const hasTwilioSms = Boolean(
    process.env.TWILIO_ACCOUNT_SID &&
      process.env.TWILIO_AUTH_TOKEN &&
      process.env.TWILIO_SMS_FROM
  );
  const hasFast2Sms = Boolean(process.env.FAST2SMS_API_KEY);
  return hasTwilioSms || hasFast2Sms;
}

function getOrderPaymentState(order: DispatchOrderPayload) {
  const resolved = resolveInvoicePaymentState(order);
  return {
    isCod: resolved.isCod,
    isPaid: resolved.isPaid,
    isFailed: resolved.isFailed,
    isPendingVerification: !resolved.isCod && resolved.isPending,
    resolved,
  };
}

function buildWhatsAppBillText(
  order: DispatchOrderPayload,
  currencySymbol: string,
  brandName: string,
  pdfUrl?: string
): string {
  const { isCod, isFailed, isPendingVerification } = getOrderPaymentState(order);
  const billNo = order.billNumber || `BILL-${order.id}`;
  const gatewayRef = sanitizeGatewayReference(order);
  const itemLines = order.items
    .map(
      (item, idx) =>
        `${idx + 1}. ${item.productName} (${item.size} / ${item.color}) x${item.quantity} = ${formatIndianCurrency(
          item.price * item.quantity,
          currencySymbol
        )}`
    )
    .join("\n");

  const headerStatus = isFailed
    ? "PAYMENT FAILED — ACTION REQUIRED"
    : isCod
    ? "COD ORDER CONFIRMED"
    : isPendingVerification
    ? "ORDER RECEIVED — PAYMENT PENDING VERIFICATION"
    : "RAZORPAY PAYMENT CONFIRMED";

  const amountLine = isFailed
    ? `Order Total (Payment Failed / Unpaid): ${formatIndianCurrency(order.totalAmount, currencySymbol)}`
    : isCod
    ? `Amount Payable on Delivery: ${formatIndianCurrency(order.totalAmount, currencySymbol)} (Cash on Delivery)`
    : isPendingVerification
    ? `Amount Due (Pending Verification): ${formatIndianCurrency(order.totalAmount, currencySymbol)} (${
        order.paymentMethod || "UPI / Online"
      })`
    : `Amount Paid: ${formatIndianCurrency(order.totalAmount, currencySymbol)} (${
        order.paymentMethod || "Razorpay Gateway"
      })`;

  return [
    `*${brandName.toUpperCase()} — ${headerStatus}*`,
    `Order ID: ${order.id}`,
    `Invoice / Bill No: ${billNo}`,
    amountLine,
    ...(order.razorpayPaymentId
      ? [`Razorpay Payment ID: ${order.razorpayPaymentId}`]
      : []),
    ...(order.razorpayOrderId ? [`Razorpay Order ID: ${order.razorpayOrderId}`] : []),
    ...(gatewayRef ? [`Gateway Ref: ${gatewayRef}`] : []),
    `Registered Customer: ${order.customerName} (${order.customerPhone})`,
    `Registered Email: ${order.customerEmail || "N/A"}`,
    `Fulfillment: ${
      order.deliveryMethod === "delivery"
        ? `Delivery to ${order.customerAddress || "Registered Address"}`
        : "Local Studio Pickup"
    }`,
    "",
    "*Items Ordered:*",
    itemLines,
    "",
    ...(pdfUrl
      ? [
          `*Download Official PDF Invoice (${billNo}.pdf):*`,
          pdfUrl,
          "",
        ]
      : []),
    `Your official PDF document (${billNo}.pdf) has also been sent to ${
      order.customerEmail || "your registered email"
    }. Thank you for choosing ${brandName}!`,
  ].join("\n");
}

function buildSmsText(
  order: DispatchOrderPayload,
  currencySymbol: string,
  brandName: string
): string {
  const { isCod, isFailed, isPendingVerification } = getOrderPaymentState(order);
  const billNo = order.billNumber || `BILL-${order.id}`;
  const itemsCount = order.items.reduce((sum, i) => sum + i.quantity, 0);
  if (isFailed) {
    return `${brandName}: Payment failed for Order ${order.id} (${formatIndianCurrency(
      order.totalAmount,
      currencySymbol
    )}). No amount was captured. Summary ${billNo} generated.`;
  }
  if (isCod) {
    return `${brandName}: Order ${order.id} CONFIRMED (COD)! Payable on delivery: ${formatIndianCurrency(
      order.totalAmount,
      currencySymbol
    )} (${itemsCount} item${itemsCount === 1 ? "" : "s"}). PDF Bill ${billNo} sent to ${
      order.customerEmail || "your email"
    }.`;
  }
  if (isPendingVerification) {
    return `${brandName}: Order ${order.id} received (${formatIndianCurrency(
      order.totalAmount,
      currencySymbol
    )}). Payment verification pending${
      order.transactionId ? ` (Ref: ${order.transactionId})` : ""
    }. Bill ${billNo} generated.`;
  }
  return `${brandName}: Order ${order.id} CONFIRMED via Razorpay! ${formatIndianCurrency(
    order.totalAmount,
    currencySymbol
  )} (${itemsCount} item${itemsCount === 1 ? "" : "s"}). Pay ID: ${
    order.razorpayPaymentId || order.transactionId || "VERIFIED"
  }. PDF Bill ${billNo} sent to ${order.customerEmail || "your email"} & WhatsApp.`;
}

function buildPlainTextBill(
  order: DispatchOrderPayload,
  currencySymbol: string,
  brandName: string,
  pdfUrl?: string
): string {
  const biz = getConfiguredBusinessConfig();
  const breakdown = calculateInvoiceBreakdown(order, biz.gstRatePercent);
  const { isCod, isFailed, resolved } = getOrderPaymentState(order);
  const billNo = order.billNumber || `BILL-${order.id}`;
  const gatewayRef = sanitizeGatewayReference(order);

  const lines = [
    "====================================================",
    `              ${brandName.toUpperCase()} — WEAR YOUR STORY`,
    `        ${resolved.documentTitle}`,
    "====================================================",
    "",
    ...(biz.gstin ? [`Merchant GSTIN:     ${biz.gstin}`] : []),
    `Invoice / Bill No:  ${billNo}`,
    `Order ID:           ${order.id}`,
    `Date & Time:        ${formatInvoiceDateTime(order.createdAt)}`,
    `Payment Method:     ${
      order.paymentMethod ||
      (isCod ? "Cash on Delivery (COD)" : isFailed ? "Online Payment (Failed)" : "Razorpay Gateway")
    }`,
    ...(order.razorpayOrderId ? [`Razorpay Order ID:  ${order.razorpayOrderId}`] : []),
    ...(order.razorpayPaymentId ? [`Razorpay Pay ID:    ${order.razorpayPaymentId}`] : []),
    ...(gatewayRef ? [`Gateway Ref:        ${gatewayRef}`] : []),
    `Transaction Ref:    ${
      order.razorpayPaymentId ||
      (order.transactionId && !/^[a-f0-9]{40,}$/i.test(order.transactionId)
        ? order.transactionId
        : isCod
        ? "PAYABLE ON DELIVERY"
        : "N/A")
    }`,
    `Payment Status:     ${resolved.bannerTitle} (${resolved.badgeText})`,
    ...(pdfUrl ? [`PDF Invoice Link:   ${pdfUrl}`] : []),
    "",
    "----------------------------------------------------",
    "BILLED TO",
    "----------------------------------------------------",
    `Customer:           ${order.customerName}`,
    `Email:              ${order.customerEmail || "Not provided"}`,
    `Mobile / WhatsApp:  ${order.customerPhone}`,
    `Delivery Method:    ${
      order.deliveryMethod === "delivery" ? "Hand Delivery" : "Studio Pick-up"
    }`,
  ];

  if (order.customerAddress) {
    lines.push(`Delivery Address:   ${order.customerAddress}`);
  }

  lines.push(
    "",
    "----------------------------------------------------",
    "ORDER SUMMARY",
    "----------------------------------------------------"
  );

  order.items.forEach((item, idx) => {
    lines.push(`${idx + 1}. ${item.productName}`);
    lines.push(`   Size: ${item.size} | Colour: ${item.color}`);
    lines.push(
      `   Qty: ${item.quantity} x ${formatIndianCurrency(
        item.price,
        currencySymbol
      )} = ${formatIndianCurrency(item.price * item.quantity, currencySymbol)}`
    );
  });

  lines.push(
    "",
    "----------------------------------------------------",
    "BILL BREAKDOWN",
    "----------------------------------------------------",
    `Subtotal:           ${formatIndianCurrency(breakdown.itemsSubtotal, currencySymbol)}`,
    `Delivery Fee:       ${
      breakdown.deliveryFee > 0
        ? formatIndianCurrency(breakdown.deliveryFee, currencySymbol)
        : "Free"
    }`,
    ...(breakdown.gstRatePercent > 0
      ? [
          `GST (${breakdown.gstRatePercent}% Included):  ${formatIndianCurrency(
            breakdown.gstIncludedAmount,
            currencySymbol
          )}`,
        ]
      : []),
    `${resolved.totalLabel}: ${formatIndianCurrency(breakdown.grandTotal, currencySymbol)}`,
    "",
    "====================================================",
    `Thank you for choosing ${brandName}. We appreciate your order.`,
    ...(biz.businessAddress ? [`Registered Office: ${biz.businessAddress}`] : []),
    "===================================================="
  );

  return lines.join("\n");
}

function buildConfirmationEmailHtml(
  order: DispatchOrderPayload,
  currencySymbol: string,
  brandName: string,
  pdfUrl?: string
): string {
  const itemRows = order.items
    .map(
      (item) => `
      <tr>
        <td style="padding:10px 8px;border-bottom:1px solid #e4e4e7;">
          <strong>${escapeHtml(item.productName)}</strong><br/>
          <span style="font-size:12px;color:#71717a;">Size: ${escapeHtml(item.size)} | Colour: ${escapeHtml(item.color)}</span>
        </td>
        <td style="padding:10px 8px;border-bottom:1px solid #e4e4e7;text-align:center;">${item.quantity}</td>
        <td style="padding:10px 8px;border-bottom:1px solid #e4e4e7;text-align:right;font-weight:700;">
          ${escapeHtml(formatIndianCurrency(item.price * item.quantity, currencySymbol))}
        </td>
      </tr>`
    )
    .join("");

  const { isCod, isFailed, isPendingVerification, resolved } = getOrderPaymentState(order);
  const billNo = order.billNumber || `BILL-${order.id}`;
  const gatewayRef = sanitizeGatewayReference(order);
  const headerAccent = isFailed ? "#f87171" : isCod || isPendingVerification ? "#fbbf24" : "#34d399";

  return `
  <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#f4f4f5;padding:24px;">
    <div style="max-width:600px;margin:0 auto;background:#ffffff;border-radius:16px;border:1px solid #e4e4e7;overflow:hidden;">
      <div style="background:#000000;color:#ffffff;padding:24px;text-align:center;">
        <div style="font-size:11px;letter-spacing:2px;color:${headerAccent};text-transform:uppercase;font-weight:700;">${escapeHtml(
    resolved.bannerTitle
  )}</div>
        <h1 style="margin:8px 0 4px;font-size:22px;letter-spacing:1.2px;">${escapeHtml(brandName)}</h1>
        <p style="margin:0 0 6px;font-size:10px;letter-spacing:2.4px;color:#a1a1aa;text-transform:uppercase;">Wear Your Story</p>
        <p style="margin:0;font-size:12px;color:#d4d4d8;">Order #${escapeHtml(order.id)} • Invoice #${escapeHtml(billNo)}</p>
      </div>
      <div style="padding:24px;color:#18181b;font-size:14px;line-height:1.6;">
        <p style="margin-top:0;">Hi <strong>${escapeHtml(order.customerName)}</strong>,</p>
        <p>${
          isFailed
            ? `Your online payment attempt for <strong>${escapeHtml(
                formatIndianCurrency(order.totalAmount, currencySymbol)
              )}</strong> did not succeed and no payment was captured. Your order summary PDF is attached.`
            : isCod
            ? `Your Cash on Delivery order of <strong>${escapeHtml(
                formatIndianCurrency(order.totalAmount, currencySymbol)
              )}</strong> is confirmed. Your official PDF invoice is attached.`
            : isPendingVerification
            ? `Your order of <strong>${escapeHtml(
                formatIndianCurrency(order.totalAmount, currencySymbol)
              )}</strong> has been received and is awaiting payment verification. Your invoice summary is attached.`
            : `Your Razorpay payment of <strong>${escapeHtml(
                formatIndianCurrency(order.totalAmount, currencySymbol)
              )}</strong> has been confirmed. Your official PDF tax invoice is attached.`
        }</p>
        <div style="background:#fafafa;border:1px solid #e4e4e7;border-radius:12px;padding:14px;font-size:12px;margin:16px 0;">
          <div><strong>Order ID:</strong> ${escapeHtml(order.id)}</div>
          <div><strong>Invoice No:</strong> ${escapeHtml(billNo)}</div>
          <div><strong>Date &amp; Time:</strong> ${escapeHtml(formatInvoiceDateTime(order.createdAt))}</div>
          <div><strong>Payment Method:</strong> ${escapeHtml(order.paymentMethod || (isCod ? "Cash on Delivery (COD)" : "Razorpay"))}</div>
          <div><strong>Status:</strong> ${escapeHtml(resolved.badgeText)}</div>
          ${order.razorpayPaymentId ? `<div><strong>Razorpay Payment ID:</strong> ${escapeHtml(order.razorpayPaymentId)}</div>` : ""}
          ${order.razorpayOrderId ? `<div><strong>Razorpay Order ID:</strong> ${escapeHtml(order.razorpayOrderId)}</div>` : ""}
          ${gatewayRef ? `<div><strong>Gateway Ref:</strong> ${escapeHtml(gatewayRef)}</div>` : ""}
          <div><strong>Registered Mobile:</strong> ${escapeHtml(order.customerPhone)}</div>
          <div><strong>Fulfillment:</strong> ${order.deliveryMethod === "delivery" ? `Hand Delivery — ${escapeHtml(order.customerAddress || "")}` : "Local Studio Pick-up"}</div>
        </div>
        ${
          pdfUrl
            ? `<div style="text-align:center;margin:18px 0;">
                 <a href="${escapeHtml(pdfUrl)}" style="display:inline-block;padding:10px 20px;background:#047857;color:#ffffff;font-weight:700;text-decoration:none;border-radius:10px;font-size:13px;">Download PDF Invoice (${escapeHtml(billNo)}.pdf)</a>
               </div>`
            : ""
        }
        <table style="width:100%;border-collapse:collapse;font-size:13px;margin-top:12px;">
          <thead>
            <tr style="background:#09090b;color:#ffffff;font-size:11px;text-transform:uppercase;">
              <th style="text-align:left;padding:8px;">Item</th>
              <th style="text-align:center;padding:8px;">Qty</th>
              <th style="text-align:right;padding:8px;">Amount</th>
            </tr>
          </thead>
          <tbody>${itemRows}</tbody>
        </table>
      </div>
    </div>
  </div>`;
}

function buildPaymentBillEmailHtml(
  order: DispatchOrderPayload,
  currencySymbol: string,
  brandName: string,
  pdfUrl?: string
): string {
  const biz = getConfiguredBusinessConfig();
  const breakdown = calculateInvoiceBreakdown(order, biz.gstRatePercent);
  const { isCod, isFailed, resolved } = getOrderPaymentState(order);
  const billNo = order.billNumber || `BILL-${order.id}`;
  const gatewayRef = sanitizeGatewayReference(order);

  const badgeStyles = resolved.isPaid
    ? { bg: "#ecfdf5", border: "#a7f3d0", color: "#047857" }
    : isFailed
    ? { bg: "#fef2f2", border: "#fecaca", color: "#b91c1c" }
    : { bg: "#fffbeb", border: "#fde68a", color: "#b45309" };

  const itemRows = order.items
    .map(
      (item) => `
      <tr>
        <td style="padding:10px 6px;border-bottom:1px solid #f4f4f5;">
          <strong>${escapeHtml(item.productName)}</strong><br/>
          <span style="font-size:11px;color:#71717a;">Size: ${escapeHtml(item.size)} | Colour: ${escapeHtml(item.color)}</span>
        </td>
        <td style="padding:10px 6px;border-bottom:1px solid #f4f4f5;text-align:center;">${item.quantity}</td>
        <td style="padding:10px 6px;border-bottom:1px solid #f4f4f5;text-align:right;">${escapeHtml(
          formatIndianCurrency(item.price, currencySymbol)
        )}</td>
        <td style="padding:10px 6px;border-bottom:1px solid #f4f4f5;text-align:right;font-weight:700;">
          ${escapeHtml(formatIndianCurrency(item.price * item.quantity, currencySymbol))}
        </td>
      </tr>`
    )
    .join("");

  return `
  <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#f4f4f5;padding:24px;">
    <div style="max-width:620px;margin:0 auto;background:#ffffff;border-radius:16px;border:1px solid #e4e4e7;overflow:hidden;">
      <div style="background:#000000;color:#ffffff;padding:22px 28px;text-align:center;">
        <h1 style="margin:0;font-size:20px;letter-spacing:1.6px;text-transform:uppercase;color:#ffffff;">${escapeHtml(
          brandName
        )}</h1>
        <p style="margin:4px 0 6px;font-size:10px;letter-spacing:2.4px;text-transform:uppercase;color:#a1a1aa;">Wear Your Story</p>
        <p style="margin:0;font-size:12px;color:#d4d4d8;">${escapeHtml(resolved.documentTitle)}</p>
        ${
          biz.gstin
            ? `<p style="margin:4px 0 0;font-size:10px;color:#a1a1aa;">GSTIN: ${escapeHtml(biz.gstin)}</p>`
            : ""
        }
      </div>
      <div style="padding:26px;">
        <div style="text-align:center;margin-bottom:18px;">
          <span style="display:inline-block;padding:5px 14px;background:${badgeStyles.bg};border:1px solid ${badgeStyles.border};color:${badgeStyles.color};border-radius:6px;font-size:11px;font-weight:700;">
            ${escapeHtml(resolved.badgeText)} — ${escapeHtml(resolved.bannerTitle)}
          </span>
        </div>

        <table style="width:100%;background:#fafafa;border:1px solid #e4e4e7;border-radius:12px;padding:12px;font-size:12px;margin-bottom:18px;">
          <tr>
            <td style="padding:4px 8px;">
              <span style="color:#71717a;">INVOICE / BILL NO</span><br/>
              <strong>${escapeHtml(billNo)} (${escapeHtml(order.id)})</strong>
            </td>
            <td style="padding:4px 8px;text-align:right;">
              <span style="color:#71717a;">INVOICE DATE</span><br/>
              <strong>${escapeHtml(formatInvoiceDateTime(order.createdAt))}</strong>
            </td>
          </tr>
          <tr>
            <td style="padding:4px 8px;">
              <span style="color:#71717a;">${order.razorpayPaymentId ? "RAZORPAY PAYMENT ID" : "TRANSACTION REF"}</span><br/>
              <strong>${escapeHtml(
                order.razorpayPaymentId ||
                  (order.transactionId && !/^[a-f0-9]{40,}$/i.test(order.transactionId)
                    ? order.transactionId
                    : isCod
                    ? "COD-ON-DELIVERY"
                    : "N/A")
              )}</strong>
              ${gatewayRef ? `<br/><span style="font-size:10px;color:#047857;">Via ${escapeHtml(gatewayRef)}</span>` : ""}
            </td>
            <td style="padding:4px 8px;text-align:right;">
              <span style="color:#71717a;">PAYMENT METHOD</span><br/>
              <strong>${escapeHtml(
                order.paymentMethod || (isCod ? "Cash on Delivery (COD)" : "Razorpay Gateway")
              )}</strong>
            </td>
          </tr>
        </table>

        <div style="font-size:12px;color:#3f3f46;margin-bottom:18px;line-height:1.6;">
          <div style="font-size:11px;font-weight:800;text-transform:uppercase;color:#18181b;border-bottom:1px solid #e4e4e7;padding-bottom:4px;margin-bottom:8px;">Billed To</div>
          <div><strong>Customer:</strong> ${escapeHtml(order.customerName)}</div>
          <div><strong>Email:</strong> ${escapeHtml(order.customerEmail || "Not provided")}</div>
          <div><strong>Mobile:</strong> ${escapeHtml(order.customerPhone)}</div>
          <div><strong>Delivery:</strong> ${
            order.deliveryMethod === "delivery"
              ? `Hand Delivery — ${escapeHtml(order.customerAddress || "")}`
              : "Studio Pick-up"
          }</div>
        </div>

        ${
          pdfUrl
            ? `<div style="text-align:center;margin:14px 0 18px;">
                 <a href="${escapeHtml(pdfUrl)}" style="display:inline-block;padding:10px 18px;background:#09090b;color:#ffffff;font-weight:700;text-decoration:none;border-radius:10px;font-size:12px;">Open / Download Official PDF Invoice</a>
               </div>`
            : ""
        }

        <table style="width:100%;border-collapse:collapse;font-size:12px;">
          <thead>
            <tr style="background:#09090b;color:#ffffff;">
              <th style="text-align:left;padding:8px 6px;">Item</th>
              <th style="text-align:center;padding:8px 6px;">Qty</th>
              <th style="text-align:right;padding:8px 6px;">Unit Price</th>
              <th style="text-align:right;padding:8px 6px;">Amount</th>
            </tr>
          </thead>
          <tbody>${itemRows}</tbody>
        </table>

        <div style="margin-top:18px;border-top:1px solid #e4e4e7;padding-top:12px;font-size:12px;color:#3f3f46;">
          <div style="display:flex;justify-content:space-between;margin-bottom:6px;">
            <span>Subtotal:</span>
            <span>${escapeHtml(formatIndianCurrency(breakdown.itemsSubtotal, currencySymbol))}</span>
          </div>
          <div style="display:flex;justify-content:space-between;margin-bottom:6px;">
            <span>Delivery fee:</span>
            <span>${
              breakdown.deliveryFee > 0
                ? escapeHtml(formatIndianCurrency(breakdown.deliveryFee, currencySymbol))
                : "Free"
            }</span>
          </div>
          ${
            breakdown.gstRatePercent > 0
              ? `<div style="display:flex;justify-content:space-between;margin-bottom:8px;color:#71717a;font-size:11px;">
                   <span>GST (${breakdown.gstRatePercent}% included):</span>
                   <span>${escapeHtml(formatIndianCurrency(breakdown.gstIncludedAmount, currencySymbol))}</span>
                 </div>`
              : ""
          }
          <div style="display:flex;justify-content:space-between;font-size:16px;font-weight:800;color:${badgeStyles.color};border-top:2px solid #e4e4e7;padding-top:10px;">
            <span>${escapeHtml(resolved.totalLabel)}:</span>
            <span>${escapeHtml(formatIndianCurrency(breakdown.grandTotal, currencySymbol))}</span>
          </div>
        </div>

        <p style="margin-top:24px;padding-top:14px;border-top:1px solid #f4f4f5;font-size:11px;color:#71717a;text-align:center;">
          Thank you for choosing Thread Den. We appreciate your order.
          ${
            biz.businessAddress
              ? `<br/>Registered Office: ${escapeHtml(biz.businessAddress)}`
              : ""
          }
        </p>
      </div>
    </div>
  </div>`;
}

export type DeliveryChannel =
  | "pdf_invoice"
  | "whatsapp"
  | "sms"
  | "email"
  | "bill_email";

export interface QueryableDb {
  query: (sql: string, params?: any[]) => Promise<{ rows: any[] }>;
}

export function mapDbOrderRowToDispatchPayload(row: any): DispatchOrderPayload {
  const rawPayStatus = String(row.payment_status || "").trim().toLowerCase();
  const paymentStatus: "paid" | "failed" | "unpaid" =
    rawPayStatus === "paid"
      ? "paid"
      : rawPayStatus === "failed"
      ? "failed"
      : "unpaid";

  return {
    id: String(row.id),
    customerName: String(row.customer_name || ""),
    customerPhone: String(row.customer_phone || ""),
    customerEmail: row.customer_email ? String(row.customer_email) : undefined,
    customerAddress: row.customer_address ? String(row.customer_address) : undefined,
    deliveryMethod: row.delivery_method === "pickup" ? "pickup" : "delivery",
    items: Array.isArray(row.items) ? row.items : [],
    totalAmount: Number(row.total_amount ?? 0),
    status: String(row.status || "pending"),
    createdAt: String(row.created_at || ""),
    paymentChannel:
      row.payment_channel === "cod"
        ? "cod"
        : row.payment_channel === "card"
        ? "card"
        : "upi",
    paymentMethod: row.payment_method ? String(row.payment_method) : undefined,
    paymentStatus,
    transactionId: row.transaction_id ? String(row.transaction_id) : undefined,
    billNumber: row.bill_number ? String(row.bill_number) : undefined,
    razorpayOrderId: row.razorpay_order_id ? String(row.razorpay_order_id) : undefined,
    razorpayPaymentId: row.razorpay_payment_id
      ? String(row.razorpay_payment_id)
      : undefined,
    razorpaySignature: row.razorpay_signature
      ? String(row.razorpay_signature)
      : undefined,
    razorpayMeUrl: row.razorpay_me_url ? String(row.razorpay_me_url) : undefined,
    gatewayConfirmedAt: row.gateway_confirmed_at
      ? String(row.gateway_confirmed_at)
      : undefined,
  };
}

export function normalizeOrderEventKey(
  order: DispatchOrderPayload,
  explicitEventKey?: string
): string {
  if (explicitEventKey && explicitEventKey.trim()) {
    return explicitEventKey.trim().slice(0, 80);
  }
  const { isCod, isPendingVerification } = getOrderPaymentState(order);
  if (isCod) return "cod_order_fulfillment";
  if (isPendingVerification) return "pending_verify_dispatch";
  return "paid_order_fulfillment";
}

function isRetryableHttpStatus(status: number): boolean {
  return status >= 500 || status === 429 || status === 408;
}

function isUncertainTimeoutOrSocketReset(err: any): boolean {
  const name = String(err?.name || "");
  const code = String(err?.code || err?.cause?.code || "");
  const msg = String(err?.message || "");
  if (name === "TimeoutError" || name === "AbortError") return true;
  if (code === "ECONNRESET" || code === "ETIMEDOUT" || code === "EPIPE") return true;
  return /timeout|timed out|aborted|socket hang up|ECONNRESET|ETIMEDOUT/i.test(msg);
}

export type DeliveryClaimResult =
  | { action: "proceed"; priorStatus?: DeliveryStatus }
  | { action: "already_delivered"; row: any }
  | { action: "uncertain_state"; row: any }
  | { action: "in_flight_active"; row: any }
  | { action: "skip_existing"; row: any };

export async function claimChannelDeliveryOnDb(
  db: QueryableDb,
  params: {
    orderId: string;
    eventKey: string;
    channel: DeliveryChannel;
    recipient: string;
    providerHint: string;
    claimedBy: string;
    forceResend?: boolean;
    recoverUncertain?: boolean;
    allowResendStaleReclaim?: boolean;
    targetChannels?: DeliveryChannel[];
  }
): Promise<DeliveryClaimResult> {
  if (params.targetChannels && !params.targetChannels.includes(params.channel)) {
    const existingRes = await db.query(
      `SELECT * FROM fulfillment_deliveries
       WHERE order_id = $1 AND event_key = $2 AND channel = $3
       LIMIT 1`,
      [params.orderId, params.eventKey, params.channel]
    );
    return { action: "skip_existing", row: existingRes.rows[0] || null };
  }

  const id = `deliv_${crypto
    .createHash("sha256")
    .update(`${params.orderId}:${params.eventKey}:${params.channel}`)
    .digest("hex")
    .slice(0, 24)}`;

  if (params.forceResend) {
    const forceClaimRes = await db.query(
      `INSERT INTO fulfillment_deliveries (
        id, order_id, event_key, channel, status, recipient, provider, claimed_by, claimed_at, updated_at
      ) VALUES (
        $1, $2, $3, $4, 'in_flight', $5, $6, $7, NOW(), NOW()
      )
      ON CONFLICT (order_id, event_key, channel) DO UPDATE SET
        status = 'in_flight',
        recipient = EXCLUDED.recipient,
        provider = EXCLUDED.provider,
        claimed_by = EXCLUDED.claimed_by,
        claimed_at = NOW(),
        updated_at = NOW()
      WHERE (
        fulfillment_deliveries.status IN ('delivered', 'failed', 'fallback')
        OR (
          $8::boolean = TRUE
          AND fulfillment_deliveries.status IN ('in_flight', 'uncertain')
          AND (
            fulfillment_deliveries.status = 'uncertain'
            OR fulfillment_deliveries.claimed_at < NOW() - INTERVAL '30 seconds'
          )
        )
      )
      RETURNING *`,
      [
        id,
        params.orderId,
        params.eventKey,
        params.channel,
        params.recipient,
        params.providerHint,
        params.claimedBy,
        Boolean(params.recoverUncertain),
      ]
    );

    if (forceClaimRes.rows.length > 0) {
      return { action: "proceed" };
    }

    const existingRes = await db.query(
      `SELECT * FROM fulfillment_deliveries
       WHERE order_id = $1 AND event_key = $2 AND channel = $3
       LIMIT 1`,
      [params.orderId, params.eventKey, params.channel]
    );
    const existing = existingRes.rows[0];
    if (existing?.status === "uncertain") {
      return { action: "uncertain_state", row: existing };
    }
    return { action: "in_flight_active", row: existing || null };
  }

  // Normal automated / retryable claim: fresh insert OR retry of confirmed failed/fallback records
  const claimRes = await db.query(
    `INSERT INTO fulfillment_deliveries (
      id, order_id, event_key, channel, status, recipient, provider, claimed_by, claimed_at, updated_at
    ) VALUES (
      $1, $2, $3, $4, 'in_flight', $5, $6, $7, NOW(), NOW()
    )
    ON CONFLICT (order_id, event_key, channel) DO UPDATE SET
      status = 'in_flight',
      recipient = EXCLUDED.recipient,
      provider = EXCLUDED.provider,
      claimed_by = EXCLUDED.claimed_by,
      claimed_at = NOW(),
      updated_at = NOW()
    WHERE fulfillment_deliveries.status IN ('failed', 'fallback')
    RETURNING *`,
    [
      id,
      params.orderId,
      params.eventKey,
      params.channel,
      params.recipient,
      params.providerHint,
      params.claimedBy,
    ]
  );

  if (claimRes.rows.length > 0) {
    return { action: "proceed" };
  }

  const existingRes = await db.query(
    `SELECT * FROM fulfillment_deliveries
     WHERE order_id = $1 AND event_key = $2 AND channel = $3
     LIMIT 1`,
    [params.orderId, params.eventKey, params.channel]
  );
  const existing = existingRes.rows[0];
  if (!existing) {
    return { action: "in_flight_active", row: null };
  }

  if (existing.status === "delivered") {
    return { action: "already_delivered", row: existing };
  }

  if (existing.status === "uncertain") {
    return { action: "uncertain_state", row: existing };
  }

  if (existing.status === "in_flight") {
    // Reclaim stale in_flight ONLY when provider supports deterministic Idempotency-Key (Resend)
    if (params.allowResendStaleReclaim) {
      const reclaimed = await db.query(
        `UPDATE fulfillment_deliveries
         SET claimed_by = $1,
             claimed_at = NOW(),
             updated_at = NOW()
         WHERE order_id = $2
           AND event_key = $3
           AND channel = $4
           AND status = 'in_flight'
           AND claimed_at < NOW() - INTERVAL '2 minutes'
         RETURNING *`,
        [params.claimedBy, params.orderId, params.eventKey, params.channel]
      );
      if (reclaimed.rows.length > 0) {
        return { action: "proceed", priorStatus: "in_flight" };
      }
      return { action: "in_flight_active", row: existing };
    }

    // For non-idempotent providers (WhatsApp, SMS, SMTP), promote stale in_flight (> 2m)
    // to explicit 'uncertain' state rather than auto-resending duplicates.
    const promoted = await db.query(
      `UPDATE fulfillment_deliveries
       SET status = 'uncertain',
           reason = 'Previous worker crashed or timed out after provider handoff; requires admin recovery check to avoid duplicate sends.',
           updated_at = NOW()
       WHERE order_id = $1
         AND event_key = $2
         AND channel = $3
         AND status = 'in_flight'
         AND claimed_at < NOW() - INTERVAL '2 minutes'
       RETURNING *`,
      [params.orderId, params.eventKey, params.channel]
    );
    if (promoted.rows.length > 0) {
      return { action: "uncertain_state", row: promoted.rows[0] };
    }
    return { action: "in_flight_active", row: existing };
  }

  return { action: "in_flight_active", row: existing };
}

async function claimChannelDelivery(params: {
  orderId: string;
  eventKey: string;
  channel: DeliveryChannel;
  recipient: string;
  providerHint: string;
  claimedBy: string;
  forceResend?: boolean;
  recoverUncertain?: boolean;
  allowResendStaleReclaim?: boolean;
  targetChannels?: DeliveryChannel[];
}): Promise<DeliveryClaimResult> {
  if (!isPostgresConfigured()) {
    return { action: "proceed" };
  }
  const pool = await ensurePgSchema();
  return claimChannelDeliveryOnDb(pool, params);
}

export async function completeChannelDeliveryOnDb(
  db: QueryableDb,
  params: {
    orderId: string;
    eventKey: string;
    channel: DeliveryChannel;
    claimedBy: string;
    delivered: boolean;
    transientFailure?: boolean;
    uncertain?: boolean;
    provider: string;
    messageId?: string;
    reason?: string;
    fallbackUrl?: string;
    pdfFilename?: string;
    pdfUrl?: string;
  }
): Promise<{ updated: boolean; row: any | null }> {
  const nextStatus: DeliveryStatus = params.delivered
    ? "delivered"
    : params.uncertain
    ? "uncertain"
    : params.transientFailure
    ? "failed"
    : "fallback";

  const updateRes = await db.query(
    `UPDATE fulfillment_deliveries
     SET status = $1,
         provider = $2,
         provider_message_id = COALESCE($3, provider_message_id),
         reason = $4,
         fallback_url = COALESCE($5, fallback_url),
         pdf_filename = COALESCE($6, pdf_filename),
         pdf_url = COALESCE($7, pdf_url),
         delivered_at = CASE WHEN $1 = 'delivered' THEN COALESCE(delivered_at, NOW()) ELSE delivered_at END,
         updated_at = NOW()
     WHERE order_id = $8
       AND event_key = $9
       AND channel = $10
       AND status = 'in_flight'
       AND claimed_by = $11
     RETURNING *`,
    [
      nextStatus,
      params.provider,
      params.messageId || null,
      params.delivered ? null : params.reason || null,
      params.fallbackUrl || null,
      params.pdfFilename || null,
      params.pdfUrl || null,
      params.orderId,
      params.eventKey,
      params.channel,
      params.claimedBy,
    ]
  );

  if (updateRes.rows.length > 0) {
    return { updated: true, row: updateRes.rows[0] };
  }

  const currentRes = await db.query(
    `SELECT * FROM fulfillment_deliveries
     WHERE order_id = $1 AND event_key = $2 AND channel = $3
     LIMIT 1`,
    [params.orderId, params.eventKey, params.channel]
  );
  return { updated: false, row: currentRes.rows[0] || null };
}

async function completeChannelDelivery(params: {
  orderId: string;
  eventKey: string;
  channel: DeliveryChannel;
  claimedBy: string;
  delivered: boolean;
  transientFailure?: boolean;
  uncertain?: boolean;
  provider: string;
  messageId?: string;
  reason?: string;
  fallbackUrl?: string;
  pdfFilename?: string;
  pdfUrl?: string;
}): Promise<{ updated: boolean; row: any | null }> {
  if (!isPostgresConfigured()) {
    return { updated: true, row: null };
  }
  const pool = await ensurePgSchema();
  return completeChannelDeliveryOnDb(pool, params);
}

interface ProviderSendOutcome {
  delivered: boolean;
  transientFailure?: boolean;
  uncertain?: boolean;
  provider: string;
  messageId?: string;
  reason?: string;
}

async function sendEmailViaProvider(params: {
  to: string;
  subject: string;
  text: string;
  html: string;
  brandName: string;
  idempotencyKey?: string;
  attachment?: { filename: string; content: Buffer; contentType: string };
}): Promise<ProviderSendOutcome> {
  const { to, subject, text, html, brandName, idempotencyKey, attachment } = params;

  if (!to || !to.includes("@")) {
    return {
      delivered: false,
      transientFailure: false,
      provider: hasSmtpConfig() ? "SMTP" : hasResendConfig() ? "Resend" : "Mail Fallback",
      reason: "Customer email address is missing or invalid.",
    };
  }

  // Option 1: Pooled Nodemailer SMTP with real PDF attachment
  if (hasSmtpConfig()) {
    try {
      const transporter = getPooledSmtpTransporter();

      const fromAddress =
        process.env.SMTP_FROM || `"${brandName}" <${process.env.SMTP_USER}>`;

      const info = await transporter.sendMail({
        from: fromAddress,
        to,
        subject,
        text,
        html,
        ...(attachment
          ? {
              attachments: [
                {
                  filename: attachment.filename,
                  content: attachment.content,
                  contentType: attachment.contentType,
                },
              ],
            }
          : {}),
      });

      return {
        delivered: true,
        provider: "SMTP (Nodemailer PDF)",
        messageId: info.messageId,
      };
    } catch (err: any) {
      const uncertain = isUncertainTimeoutOrSocketReset(err);
      return {
        delivered: false,
        transientFailure: !uncertain,
        uncertain,
        provider: "SMTP (Nodemailer PDF)",
        reason: uncertain
          ? `SMTP connection timed out/reset after handoff (${err?.message || "timeout"}); marked uncertain to prevent duplicate email.`
          : err?.message || "SMTP delivery failed",
      };
    }
  }

  // Option 2: Resend API with base64 PDF attachment & Idempotency-Key deduplication
  if (hasResendConfig()) {
    try {
      const fromAddress =
        process.env.RESEND_FROM || `${brandName} <onboarding@resend.dev>`;

      const bodyPayload: Record<string, any> = {
        from: fromAddress,
        to: [to],
        subject,
        text,
        html,
      };

      if (attachment) {
        bodyPayload.attachments = [
          {
            filename: attachment.filename,
            content: attachment.content.toString("base64"),
          },
        ];
      }

      const headers: Record<string, string> = {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
      };
      if (idempotencyKey) {
        headers["Idempotency-Key"] = idempotencyKey.slice(0, 255);
      }

      const resp = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers,
        body: JSON.stringify(bodyPayload),
        signal: AbortSignal.timeout(EXTERNAL_FETCH_TIMEOUT_MS),
      });

      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        return {
          delivered: false,
          transientFailure: isRetryableHttpStatus(resp.status),
          provider: "Resend API (PDF)",
          reason: data?.message || `Resend error (${resp.status})`,
        };
      }

      return {
        delivered: true,
        provider: "Resend API (PDF)",
        messageId: data?.id,
      };
    } catch (err: any) {
      // With Idempotency-Key sent to Resend, retries with the same key remain deduplicated
      return {
        delivered: false,
        transientFailure: Boolean(idempotencyKey) || !isUncertainTimeoutOrSocketReset(err),
        uncertain: !idempotencyKey && isUncertainTimeoutOrSocketReset(err),
        provider: "Resend API (PDF)",
        reason: err?.message || "Resend request failed",
      };
    }
  }

  return {
    delivered: false,
    transientFailure: false,
    provider: "Not Configured",
    reason:
      "Configure SMTP_HOST/SMTP_USER/SMTP_PASS or RESEND_API_KEY in Settings > Secrets for automatic PDF email delivery.",
  };
}

export async function sendGuestRecoveryOtpEmail(params: {
  toEmail: string;
  orderId: string;
  otp: string;
  expiresInMinutes?: number;
  brandName?: string;
}): Promise<ProviderSendOutcome> {
  const brandName = params.brandName || "THREAD DEN";
  const expiresMinutes = params.expiresInMinutes ?? 5;
  const safeOrderId = escapeHtml(params.orderId);
  const safeBrand = escapeHtml(brandName);
  const safeOtp = escapeHtml(params.otp);

  const subject = `${brandName} Guest Order Verification Code`;
  const text = [
    `Hello,`,
    ``,
    `Use the following 6-digit verification code to restore access to your ${brandName} guest order (${params.orderId}):`,
    ``,
    `${params.otp}`,
    ``,
    `This code expires in ${expiresMinutes} minutes and can only be used once.`,
    `If you did not request this code, you can safely ignore this email.`,
  ].join("\n");

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 520px; margin: 0 auto; padding: 24px; color: #18181b; background: #ffffff; border: 1px solid #e4e4e7; border-radius: 12px;">
      <p style="font-size: 12px; letter-spacing: 0.14em; text-transform: uppercase; color: #71717a; margin: 0 0 8px;">${safeBrand}</p>
      <h2 style="margin: 0 0 12px; font-size: 20px; color: #09090b;">Guest Order Verification Code</h2>
      <p style="font-size: 14px; line-height: 1.5; color: #3f3f46; margin: 0 0 20px;">
        Enter this one-time code to verify your email address and restore access to guest order <strong>${safeOrderId}</strong>:
      </p>
      <div style="font-size: 28px; font-weight: 700; letter-spacing: 0.25em; text-align: center; padding: 16px 20px; background: #f4f4f5; border-radius: 10px; color: #09090b; margin: 0 0 20px;">
        ${safeOtp}
      </div>
      <p style="font-size: 12px; line-height: 1.5; color: #71717a; margin: 0;">
        This verification code expires in ${expiresMinutes} minutes and can only be used once. If you did not request guest order access, you can ignore this email.
      </p>
    </div>
  `;

  return sendEmailViaProvider({
    to: params.toEmail,
    subject,
    text,
    html,
    brandName,
    idempotencyKey: `guest_otp_${crypto
      .createHash("sha256")
      .update(`${params.orderId}:${params.otp}:${Math.floor(Date.now() / 5000)}`)
      .digest("hex")
      .slice(0, 32)}`,
  });
}

async function sendWhatsAppViaProvider(params: {
  recipientPhone: string;
  messageText: string;
  pdfFilename?: string;
  pdfBuffer?: Buffer;
  pdfUrl?: string;
}): Promise<ProviderSendOutcome> {
  const { recipientPhone, messageText, pdfFilename, pdfBuffer, pdfUrl } = params;
  const digits = normalizePhoneDigits(recipientPhone);
  const e164 = toE164(recipientPhone);

  if (!digits) {
    return {
      delivered: false,
      transientFailure: false,
      provider: "WhatsApp",
      reason: "Registered customer mobile number is missing.",
    };
  }

  // Option 1: Meta WhatsApp Cloud API (sends WhatsApp text + uploaded PDF document)
  if (process.env.WHATSAPP_CLOUD_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID) {
    const token = process.env.WHATSAPP_CLOUD_TOKEN;
    const phoneId = process.env.WHATSAPP_PHONE_NUMBER_ID;

    try {
      const textResp = await fetch(
        `https://graph.facebook.com/v20.0/${phoneId}/messages`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            messaging_product: "whatsapp",
            recipient_type: "individual",
            to: digits,
            type: "text",
            text: { preview_url: Boolean(pdfUrl), body: messageText },
          }),
          signal: AbortSignal.timeout(EXTERNAL_FETCH_TIMEOUT_MS),
        }
      );

      const textData = await textResp.json().catch(() => ({}));
      if (!textResp.ok) {
        return {
          delivered: false,
          transientFailure: isRetryableHttpStatus(textResp.status),
          provider: "Meta WhatsApp Cloud API",
          reason: textData?.error?.message || `Meta API error (${textResp.status})`,
        };
      }

      // Upload and attach PDF document if buffer available
      if (pdfBuffer && pdfFilename) {
        try {
          const formData = new FormData();
          formData.append("messaging_product", "whatsapp");
          formData.append(
            "file",
            new Blob([new Uint8Array(pdfBuffer)], { type: "application/pdf" }),
            pdfFilename
          );

          const uploadResp = await fetch(
            `https://graph.facebook.com/v20.0/${phoneId}/media`,
            {
              method: "POST",
              headers: {
                Authorization: `Bearer ${token}`,
              },
              body: formData,
              signal: AbortSignal.timeout(EXTERNAL_FETCH_TIMEOUT_MS),
            }
          );

          const uploadData = await uploadResp.json().catch(() => ({}));
          if (uploadResp.ok && uploadData?.id) {
            await fetch(`https://graph.facebook.com/v20.0/${phoneId}/messages`, {
              method: "POST",
              headers: {
                Authorization: `Bearer ${token}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                messaging_product: "whatsapp",
                recipient_type: "individual",
                to: digits,
                type: "document",
                document: {
                  id: uploadData.id,
                  filename: pdfFilename,
                  caption: `Official PDF Tax Invoice (${pdfFilename})`,
                },
              }),
              signal: AbortSignal.timeout(EXTERNAL_FETCH_TIMEOUT_MS),
            });
          }
        } catch {
          // Keep primary text + PDF link delivery intact even if media attachment fails
        }
      }

      return {
        delivered: true,
        provider: "Meta WhatsApp Cloud API (Text + PDF)",
        messageId: textData?.messages?.[0]?.id,
      };
    } catch (err: any) {
      const uncertain = isUncertainTimeoutOrSocketReset(err);
      return {
        delivered: false,
        transientFailure: !uncertain,
        uncertain,
        provider: "Meta WhatsApp Cloud API",
        reason: uncertain
          ? `Meta WhatsApp API timed out/reset mid-request (${err?.message || "timeout"}); marked uncertain to avoid duplicate sends.`
          : err?.message || "WhatsApp Cloud API call failed",
      };
    }
  }

  // Option 2: Twilio WhatsApp API (sends text + MediaUrl PDF link when public https URL)
  if (
    process.env.TWILIO_ACCOUNT_SID &&
    process.env.TWILIO_AUTH_TOKEN &&
    process.env.TWILIO_WHATSAPP_FROM
  ) {
    try {
      const sid = process.env.TWILIO_ACCOUNT_SID;
      const token = process.env.TWILIO_AUTH_TOKEN;
      const fromWa = process.env.TWILIO_WHATSAPP_FROM.startsWith("whatsapp:")
        ? process.env.TWILIO_WHATSAPP_FROM
        : `whatsapp:${process.env.TWILIO_WHATSAPP_FROM}`;

      const form = new URLSearchParams({
        From: fromWa,
        To: `whatsapp:${e164}`,
        Body: messageText,
      });

      if (pdfUrl && pdfUrl.startsWith("https://")) {
        form.append("MediaUrl", pdfUrl);
      }

      const resp = await fetch(
        `https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`,
        {
          method: "POST",
          headers: {
            Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString("base64")}`,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: form.toString(),
          signal: AbortSignal.timeout(EXTERNAL_FETCH_TIMEOUT_MS),
        }
      );

      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        return {
          delivered: false,
          transientFailure: isRetryableHttpStatus(resp.status),
          provider: "Twilio WhatsApp",
          reason: data?.message || `Twilio error (${resp.status})`,
        };
      }

      return {
        delivered: true,
        provider: "Twilio WhatsApp (Text + PDF)",
        messageId: data?.sid,
      };
    } catch (err: any) {
      const uncertain = isUncertainTimeoutOrSocketReset(err);
      return {
        delivered: false,
        transientFailure: !uncertain,
        uncertain,
        provider: "Twilio WhatsApp",
        reason: uncertain
          ? `Twilio WhatsApp API timed out/reset mid-request (${err?.message || "timeout"}); marked uncertain to avoid duplicate sends.`
          : err?.message || "Twilio WhatsApp call failed",
      };
    }
  }

  return {
    delivered: false,
    transientFailure: false,
    provider: "Not Configured",
    reason:
      "Configure WHATSAPP_CLOUD_TOKEN + WHATSAPP_PHONE_NUMBER_ID or TWILIO_WHATSAPP_FROM in Secrets for automated server WhatsApp dispatch.",
  };
}

async function sendSmsViaProvider(
  recipientPhone: string,
  smsText: string
): Promise<ProviderSendOutcome> {
  const digits = normalizePhoneDigits(recipientPhone);
  const e164 = toE164(recipientPhone);

  if (!digits) {
    return {
      delivered: false,
      transientFailure: false,
      provider: "SMS",
      reason: "Customer phone number is missing.",
    };
  }

  if (
    process.env.TWILIO_ACCOUNT_SID &&
    process.env.TWILIO_AUTH_TOKEN &&
    process.env.TWILIO_SMS_FROM
  ) {
    try {
      const sid = process.env.TWILIO_ACCOUNT_SID;
      const token = process.env.TWILIO_AUTH_TOKEN;

      const form = new URLSearchParams({
        From: process.env.TWILIO_SMS_FROM,
        To: e164,
        Body: smsText,
      });

      const resp = await fetch(
        `https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`,
        {
          method: "POST",
          headers: {
            Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString("base64")}`,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: form.toString(),
          signal: AbortSignal.timeout(EXTERNAL_FETCH_TIMEOUT_MS),
        }
      );

      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        return {
          delivered: false,
          transientFailure: isRetryableHttpStatus(resp.status),
          provider: "Twilio SMS",
          reason: data?.message || `Twilio SMS error (${resp.status})`,
        };
      }

      return {
        delivered: true,
        provider: "Twilio SMS",
        messageId: data?.sid,
      };
    } catch (err: any) {
      const uncertain = isUncertainTimeoutOrSocketReset(err);
      return {
        delivered: false,
        transientFailure: !uncertain,
        uncertain,
        provider: "Twilio SMS",
        reason: uncertain
          ? `Twilio SMS timed out/reset mid-request (${err?.message || "timeout"}); marked uncertain to avoid duplicate SMS.`
          : err?.message || "Twilio SMS call failed",
      };
    }
  }

  if (process.env.FAST2SMS_API_KEY) {
    try {
      const localTen = digits.slice(-10);
      const resp = await fetch("https://www.fast2sms.com/dev/bulkV2", {
        method: "POST",
        headers: {
          authorization: process.env.FAST2SMS_API_KEY,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          route: "q",
          message: smsText,
          language: "english",
          flash: 0,
          numbers: localTen,
        }),
        signal: AbortSignal.timeout(EXTERNAL_FETCH_TIMEOUT_MS),
      });

      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || data?.return === false) {
        return {
          delivered: false,
          transientFailure: isRetryableHttpStatus(resp.status),
          provider: "Fast2SMS",
          reason: data?.message?.toString() || `Fast2SMS error (${resp.status})`,
        };
      }

      return {
        delivered: true,
        provider: "Fast2SMS",
        messageId: data?.request_id,
      };
    } catch (err: any) {
      const uncertain = isUncertainTimeoutOrSocketReset(err);
      return {
        delivered: false,
        transientFailure: !uncertain,
        uncertain,
        provider: "Fast2SMS",
        reason: uncertain
          ? `Fast2SMS timed out/reset mid-request (${err?.message || "timeout"}); marked uncertain to avoid duplicate SMS.`
          : err?.message || "Fast2SMS request failed",
      };
    }
  }

  return {
    delivered: false,
    transientFailure: false,
    provider: "Not Configured",
    reason:
      "Configure TWILIO_SMS_FROM (with Twilio SID/Token) or FAST2SMS_API_KEY in Secrets for automated SMS delivery.",
  };
}

function mapDeliveryRowToChannelResult(
  channel: "whatsapp" | "sms" | "email" | "bill_email",
  row: any,
  fallbackRecipient: string,
  fallbackUrl?: string,
  fallbackNow?: string
): ChannelDispatchResult {
  const now = fallbackNow || new Date().toISOString();
  const status: DeliveryStatus =
    row?.status === "delivered" ||
    row?.status === "failed" ||
    row?.status === "fallback" ||
    row?.status === "in_flight" ||
    row?.status === "uncertain"
      ? row.status
      : "fallback";
  const delivered = status === "delivered";

  let reason = row?.reason ? String(row.reason) : undefined;
  if (!reason && status === "uncertain") {
    reason =
      "Previous delivery attempt is uncertain (worker crashed or timed out mid-flight). Automatic retry suppressed; admin recovery required.";
  } else if (!reason && status === "in_flight") {
    reason = "Delivery is currently in progress by another worker.";
  }

  return {
    channel,
    status,
    delivered,
    mode: delivered ? "api" : "fallback_link",
    provider: row?.provider || (status === "uncertain" ? "Uncertain (Guard)" : "Dispatch Guard"),
    recipient: row?.recipient || fallbackRecipient,
    reason: delivered ? undefined : reason,
    messageId: row?.provider_message_id || undefined,
    fallbackUrl: row?.fallback_url || fallbackUrl,
    timestamp: row?.delivered_at
      ? new Date(row.delivered_at).toISOString()
      : row?.updated_at
      ? new Date(row.updated_at).toISOString()
      : now,
  };
}

/**
 * Reusable core function: Generate PDF invoice + dispatch WhatsApp text (+PDF) to registered mobile + Email (+PDF attachment)
 * Protected by durable per-channel idempotency and worker ownership (`claimed_by`) records in `fulfillment_deliveries`.
 */
export async function dispatchOrderNotificationsToUser(params: {
  order: DispatchOrderPayload;
  currencySymbol?: string;
  brandName?: string;
  baseUrl?: string;
  clientPdfBase64?: string;
  clientPdfFilename?: string;
  eventKey?: string;
  forceResend?: boolean;
  recoverUncertain?: boolean;
  targetChannels?: DeliveryChannel[];
  workerId?: string;
}): Promise<OrderDispatchResponse & { generatedBillText: string; retryableErrors: string[] }> {
  const {
    order,
    currencySymbol = "₹",
    brandName = "THREAD DEN",
    baseUrl = getPublicBaseUrl(),
    clientPdfBase64,
    clientPdfFilename,
    forceResend = false,
    recoverUncertain = false,
    targetChannels,
    workerId = `worker_${process.pid}_${crypto.randomUUID()}`,
  } = params;

  const eventKey = normalizeOrderEventKey(order, params.eventKey);
  const now = new Date().toISOString();
  const billNo = order.billNumber || `BILL-${order.id}`;
  const { isCod, isFailed, isPendingVerification } = getOrderPaymentState(order);

  // 1. Store/generate authoritative PDF invoice directly from the canonical PostgreSQL order record
  const pdfClaim = await claimChannelDelivery({
    orderId: order.id,
    eventKey,
    channel: "pdf_invoice",
    recipient: order.customerEmail || order.customerPhone || order.id,
    providerHint: "PDFKit Invoice Store",
    claimedBy: workerId,
    forceResend,
    recoverUncertain,
    allowResendStaleReclaim: true,
    targetChannels,
  });

  const generatedPdf = await generateAndStorePdfBill({
    order: { ...order, billNumber: billNo },
    currencySymbol,
    brandName,
    baseUrl,
  });

  if (pdfClaim.action === "proceed") {
    await completeChannelDelivery({
      orderId: order.id,
      eventKey,
      channel: "pdf_invoice",
      claimedBy: workerId,
      delivered: true,
      provider: "PDFKit Invoice Store",
      pdfFilename: generatedPdf.filename,
      pdfUrl: generatedPdf.pdfUrl,
    });
  }

  const customerDigits = normalizePhoneDigits(order.customerPhone);
  const whatsappText = buildWhatsAppBillText(
    order,
    currencySymbol,
    brandName,
    generatedPdf.pdfUrl
  );
  const smsText = buildSmsText(order, currencySymbol, brandName);
  const billText = buildPlainTextBill(
    order,
    currencySymbol,
    brandName,
    generatedPdf.pdfUrl
  );

  const waFallbackUrl = customerDigits
    ? `https://wa.me/${customerDigits}?text=${encodeURIComponent(whatsappText)}`
    : undefined;
  const smsFallbackUrl = customerDigits
    ? `sms:+${customerDigits}?body=${encodeURIComponent(smsText)}`
    : undefined;

  const confirmSubject = `${brandName} — ${
    isFailed
      ? "Payment Failed (Action Required)"
      : isCod
      ? "COD Order Confirmed"
      : isPendingVerification
      ? "Order Received (Pending Verification)"
      : "Razorpay Payment Confirmed"
  } (#${order.id})`;
  const billSubject = `${brandName} — Official PDF Tax Invoice ${billNo} (#${order.id})`;

  const confirmMailtoUrl = order.customerEmail
    ? `mailto:${encodeURIComponent(order.customerEmail)}?subject=${encodeURIComponent(
        confirmSubject
      )}&body=${encodeURIComponent(whatsappText)}`
    : undefined;
  const billMailtoUrl = order.customerEmail
    ? `mailto:${encodeURIComponent(order.customerEmail)}?subject=${encodeURIComponent(
        billSubject
      )}&body=${encodeURIComponent(billText)}`
    : undefined;

  const usesResendIdempotency = !hasSmtpConfig() && hasResendConfig();
  const retryableErrors: string[] = [];

  async function executeChannel<T extends "whatsapp" | "sms" | "email" | "bill_email">(
    channel: T,
    recipient: string,
    providerHint: string,
    fallbackUrl: string | undefined,
    allowResendStaleReclaim: boolean,
    sender: (useIdempotencyKey: boolean) => Promise<ProviderSendOutcome>
  ): Promise<ChannelDispatchResult> {
    const claim = await claimChannelDelivery({
      orderId: order.id,
      eventKey,
      channel,
      recipient,
      providerHint,
      claimedBy: workerId,
      forceResend,
      recoverUncertain,
      allowResendStaleReclaim,
      targetChannels,
    });

    if (
      claim.action === "already_delivered" ||
      claim.action === "uncertain_state" ||
      claim.action === "in_flight_active" ||
      claim.action === "skip_existing"
    ) {
      if (!claim.row) {
        return {
          channel,
          status: claim.action === "uncertain_state" ? "uncertain" : "fallback",
          delivered: false,
          mode: "fallback_link",
          provider: providerHint,
          recipient,
          fallbackUrl,
          timestamp: now,
        };
      }
      return mapDeliveryRowToChannelResult(channel, claim.row, recipient, fallbackUrl, now);
    }

    const useIdempotencyKey =
      !forceResend || recoverUncertain || claim.priorStatus === "in_flight";
    const sendRes = await sender(useIdempotencyKey);

    const completion = await completeChannelDelivery({
      orderId: order.id,
      eventKey,
      channel,
      claimedBy: workerId,
      delivered: sendRes.delivered,
      transientFailure: sendRes.transientFailure,
      uncertain: sendRes.uncertain,
      provider: sendRes.provider,
      messageId: sendRes.messageId,
      reason: sendRes.reason,
      fallbackUrl,
      pdfFilename: generatedPdf.filename,
      pdfUrl: generatedPdf.pdfUrl,
    });

    if (!completion.updated && completion.row) {
      // Another worker took ownership while this worker was executing; return the authoritative DB row
      return mapDeliveryRowToChannelResult(
        channel,
        completion.row,
        recipient,
        fallbackUrl,
        now
      );
    }

    if (!sendRes.delivered && sendRes.transientFailure && !sendRes.uncertain) {
      retryableErrors.push(`${channel}: ${sendRes.reason || "Transient delivery error"}`);
    }

    const derivedStatus: DeliveryStatus = sendRes.delivered
      ? "delivered"
      : sendRes.uncertain
      ? "uncertain"
      : sendRes.transientFailure
      ? "failed"
      : "fallback";

    return {
      channel,
      status: derivedStatus,
      delivered: sendRes.delivered,
      mode: sendRes.delivered ? "api" : "fallback_link",
      provider: sendRes.provider,
      recipient,
      reason: sendRes.reason,
      messageId: sendRes.messageId,
      fallbackUrl,
      timestamp: now,
    };
  }

  // 2. Dispatch each channel under durable per-channel idempotency & worker ownership checks
  const [whatsapp, sms, email, billEmail] = await Promise.all([
    executeChannel(
      "whatsapp",
      order.customerPhone || "N/A",
      "WhatsApp",
      waFallbackUrl,
      false,
      () =>
        sendWhatsAppViaProvider({
          recipientPhone: order.customerPhone,
          messageText: whatsappText,
          pdfFilename: generatedPdf.filename,
          pdfBuffer: generatedPdf.buffer,
          pdfUrl: generatedPdf.pdfUrl,
        })
    ),
    executeChannel(
      "sms",
      order.customerPhone || "N/A",
      "SMS",
      smsFallbackUrl,
      false,
      () => sendSmsViaProvider(order.customerPhone, smsText)
    ),
    executeChannel(
      "email",
      order.customerEmail || "Not provided",
      hasSmtpConfig() ? "SMTP" : hasResendConfig() ? "Resend" : "Email",
      confirmMailtoUrl,
      usesResendIdempotency,
      (useIdempotencyKey) =>
        sendEmailViaProvider({
          to: order.customerEmail || "",
          subject: confirmSubject,
          text: billText,
          html: buildConfirmationEmailHtml(
            order,
            currencySymbol,
            brandName,
            generatedPdf.pdfUrl
          ),
          brandName,
          idempotencyKey: useIdempotencyKey
            ? `td:${order.id}:${eventKey}:email`
            : undefined,
          attachment: {
            filename: generatedPdf.filename,
            content: generatedPdf.buffer,
            contentType: "application/pdf",
          },
        })
    ),
    executeChannel(
      "bill_email",
      order.customerEmail || "Not provided",
      hasSmtpConfig() ? "SMTP" : hasResendConfig() ? "Resend" : "Email",
      billMailtoUrl,
      usesResendIdempotency,
      (useIdempotencyKey) =>
        sendEmailViaProvider({
          to: order.customerEmail || "",
          subject: billSubject,
          text: billText,
          html: buildPaymentBillEmailHtml(
            order,
            currencySymbol,
            brandName,
            generatedPdf.pdfUrl
          ),
          brandName,
          idempotencyKey: useIdempotencyKey
            ? `td:${order.id}:${eventKey}:bill_email`
            : undefined,
          attachment: {
            filename: generatedPdf.filename,
            content: generatedPdf.buffer,
            contentType: "application/pdf",
          },
        })
    ),
  ]);

  return {
    dispatchedAt: now,
    generatedBillText: billText,
    retryableErrors,
    pdfGenerated: true,
    pdfFilename: generatedPdf.filename,
    pdfPath: generatedPdf.pdfPath,
    pdfUrl: generatedPdf.pdfUrl,
    whatsappText,
    whatsapp,
    sms,
    email,
    billEmail,
  };
}

/**
 * Admin recovery helper for uncertain/in_flight deliveries (WhatsApp, SMS, SMTP, Email).
 * Supports verifying delivery externally (`mark_delivered`), resetting (`mark_failed`), or explicitly re-sending (`resend`).
 */
export async function recoverUncertainDeliveriesForOrder(params: {
  orderId: string;
  resolution: "resend" | "mark_delivered" | "mark_failed";
  channels?: DeliveryChannel[];
  eventKey?: string;
  note?: string;
  baseUrl?: string;
  adminUsername: string;
}): Promise<{
  orderId: string;
  eventKey: string;
  resolution: string;
  updatedRows: any[];
  dispatchStatus?: OrderDispatchResponse;
}> {
  const pool = await ensurePgSchema();
  const ordRes = await pool.query("SELECT * FROM orders WHERE id = $1 LIMIT 1", [
    params.orderId,
  ]);
  if (ordRes.rows.length === 0) {
    throw new Error(`Order ${params.orderId} not found.`);
  }

  const canonicalOrder = mapDbOrderRowToDispatchPayload(ordRes.rows[0]);
  const eventKey = normalizeOrderEventKey(canonicalOrder, params.eventKey);
  const allowedChannels: DeliveryChannel[] = ["whatsapp", "sms", "email", "bill_email"];
  const targetChannels: DeliveryChannel[] =
    Array.isArray(params.channels) && params.channels.length > 0
      ? params.channels.filter((c): c is DeliveryChannel => allowedChannels.includes(c))
      : allowedChannels;

  if (targetChannels.length === 0) {
    throw new Error("No valid notification channels specified for recovery.");
  }

  if (params.resolution === "mark_delivered" || params.resolution === "mark_failed") {
    const nextStatus = params.resolution === "mark_delivered" ? "delivered" : "failed";
    const reasonText =
      params.resolution === "mark_delivered"
        ? null
        : params.note ||
          `Marked failed by admin (${params.adminUsername}) for retry.`;

    const upd = await pool.query(
      `UPDATE fulfillment_deliveries
       SET status = $1,
           reason = $2,
           delivered_at = CASE WHEN $1 = 'delivered' THEN COALESCE(delivered_at, NOW()) ELSE delivered_at END,
           claimed_by = $3,
           updated_at = NOW()
       WHERE order_id = $4
         AND event_key = $5
         AND channel = ANY($6::text[])
         AND status IN ('uncertain', 'in_flight', 'failed')
       RETURNING *`,
      [
        nextStatus,
        reasonText,
        `admin_recovery:${params.adminUsername}`,
        params.orderId,
        eventKey,
        targetChannels,
      ]
    );

    const allRows = await pool.query(
      `SELECT * FROM fulfillment_deliveries
       WHERE order_id = $1 AND event_key = $2`,
      [params.orderId, eventKey]
    );
    const byChannel = new Map<string, any>(allRows.rows.map((r) => [String(r.channel), r]));
    const existingDispatch =
      ordRes.rows[0].dispatch_status && typeof ordRes.rows[0].dispatch_status === "object"
        ? ordRes.rows[0].dispatch_status
        : {};
    const now = new Date().toISOString();

    const refreshedDispatch: OrderDispatchResponse = {
      dispatchedAt: existingDispatch.dispatchedAt || now,
      pdfGenerated: Boolean(existingDispatch.pdfGenerated ?? true),
      pdfFilename: existingDispatch.pdfFilename,
      pdfPath: existingDispatch.pdfPath,
      pdfUrl: existingDispatch.pdfUrl,
      whatsapp: byChannel.has("whatsapp")
        ? mapDeliveryRowToChannelResult(
            "whatsapp",
            byChannel.get("whatsapp"),
            canonicalOrder.customerPhone || "N/A",
            existingDispatch.whatsapp?.fallbackUrl,
            now
          )
        : existingDispatch.whatsapp,
      sms: byChannel.has("sms")
        ? mapDeliveryRowToChannelResult(
            "sms",
            byChannel.get("sms"),
            canonicalOrder.customerPhone || "N/A",
            existingDispatch.sms?.fallbackUrl,
            now
          )
        : existingDispatch.sms,
      email: byChannel.has("email")
        ? mapDeliveryRowToChannelResult(
            "email",
            byChannel.get("email"),
            canonicalOrder.customerEmail || "Not provided",
            existingDispatch.email?.fallbackUrl,
            now
          )
        : existingDispatch.email,
      billEmail: byChannel.has("bill_email")
        ? mapDeliveryRowToChannelResult(
            "bill_email",
            byChannel.get("bill_email"),
            canonicalOrder.customerEmail || "Not provided",
            existingDispatch.billEmail?.fallbackUrl,
            now
          )
        : existingDispatch.billEmail,
    };

    await pool.query(
      `UPDATE orders SET dispatch_status = $1::jsonb, updated_at = NOW() WHERE id = $2`,
      [JSON.stringify(refreshedDispatch), params.orderId]
    );
    await pool.query(
      `UPDATE fulfillment_outbox SET result_json = $1::jsonb, updated_at = NOW() WHERE order_id = $2`,
      [JSON.stringify(refreshedDispatch), params.orderId]
    );

    return {
      orderId: params.orderId,
      eventKey,
      resolution: params.resolution,
      updatedRows: upd.rows,
      dispatchStatus: refreshedDispatch,
    };
  }

  // resolution === "resend": atomically claim uncertain/stale in_flight channels as admin and re-dispatch
  const workerToken = `admin_recover_${params.adminUsername}_${crypto.randomUUID()}`;
  const response = await dispatchOrderNotificationsToUser({
    order: canonicalOrder,
    currencySymbol: "₹",
    brandName: "THREAD DEN",
    baseUrl: params.baseUrl || getPublicBaseUrl(),
    eventKey,
    forceResend: true,
    recoverUncertain: true,
    targetChannels,
    workerId: workerToken,
  });

  const {
    generatedBillText: _omitText,
    whatsappText: _omitWa,
    retryableErrors: _omitRetry,
    ...compactDispatch
  } = response;

  await pool.query(
    `UPDATE orders
     SET dispatch_status = $1::jsonb,
         pdf_url = COALESCE($2, pdf_url),
         pdf_filename = COALESCE($3, pdf_filename),
         updated_at = NOW()
     WHERE id = $4`,
    [
      JSON.stringify(compactDispatch),
      compactDispatch.pdfUrl || null,
      compactDispatch.pdfFilename || null,
      params.orderId,
    ]
  );
  await pool.query(
    `UPDATE fulfillment_outbox
     SET result_json = $1::jsonb, updated_at = NOW()
     WHERE order_id = $2`,
    [JSON.stringify(compactDispatch), params.orderId]
  );

  const afterRows = await pool.query(
    `SELECT * FROM fulfillment_deliveries WHERE order_id = $1 AND event_key = $2`,
    [params.orderId, eventKey]
  );

  return {
    orderId: params.orderId,
    eventKey,
    resolution: "resend",
    updatedRows: afterRows.rows,
    dispatchStatus: compactDispatch,
  };
}

export function registerNotificationRoutes(app: express.Application) {
  /**
   * Non-secret status check for Merchant Hub settings panel
   */
  app.get("/api/integrations/status", (_req, res) => {
    const emailConfigured = hasSmtpConfig() || hasResendConfig();
    const whatsappConfigured = hasWhatsAppConfig();
    const smsConfigured = hasSmsConfig();

    res.json({
      email: {
        configured: emailConfigured,
        provider: hasSmtpConfig()
          ? "SMTP (Nodemailer PDF)"
          : hasResendConfig()
          ? "Resend API (PDF)"
          : "Fallback mailto link",
      },
      whatsapp: {
        configured: whatsappConfigured,
        provider:
          process.env.WHATSAPP_CLOUD_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID
            ? "Meta WhatsApp Cloud API (Text + PDF)"
            : process.env.TWILIO_WHATSAPP_FROM
            ? "Twilio WhatsApp (Text + PDF)"
            : "Fallback wa.me link (Text + PDF URL)",
      },
      sms: {
        configured: smsConfigured,
        provider: process.env.TWILIO_SMS_FROM
          ? "Twilio SMS"
          : process.env.FAST2SMS_API_KEY
          ? "Fast2SMS"
          : "Fallback sms: link",
      },
    });
  });

  /**
   * Secure Order Confirmation & PDF Invoice Dispatch Endpoint.
   * - Requires authenticated customer owning the order OR authenticated administrator.
   * - Never trusts client-supplied order objects; always loads canonical order from PostgreSQL.
   * - Protects `forceResend` and admin resend flags against unauthenticated or cross-user abuse.
   */
  app.post("/api/notifications/order-dispatch", async (req, res) => {
    try {
      if (!isPostgresConfigured()) {
        return res.status(503).json({
          error:
            "PostgreSQL database is not configured. Authenticated order dispatch requires PostgreSQL.",
        });
      }

      const body = (req.body || {}) as {
        orderId?: string;
        order?: { id?: string };
        clientPdfBase64?: string;
        clientPdfFilename?: string;
        forceResend?: boolean;
        adminResend?: boolean;
        recoverUncertain?: boolean;
      };

      const adminRequested = Boolean(body.adminResend || body.recoverUncertain);
      const { payload: auth, viaCookie } = resolveAuthFromRequest(
        req,
        adminRequested ? "admin" : "any"
      );

      if ((viaCookie || req.headers.origin) && !passesCsrfCheck(req)) {
        return res.status(403).json({ error: "Invalid request origin." });
      }

      const orderId = String(body.orderId || body.order?.id || "").trim();
      if (!orderId) {
        return res.status(400).json({ error: "Order ID is required." });
      }

      if (adminRequested) {
        if (!auth) {
          return res.status(401).json({ error: "Administrator authentication required." });
        }
        if (auth.role !== "admin") {
          return res.status(403).json({ error: "Administrator access required." });
        }
      }

      const pool = await ensurePgSchema();
      const guestResolved = !auth
        ? resolveGuestTokenFromRequest(req, orderId)
        : { token: null, viaCookie: false };
      if (guestResolved.viaCookie && !passesCsrfCheck(req)) {
        return res.status(403).json({ error: "Invalid request origin." });
      }
      const guestToken = guestResolved.token;
      let ordRow: any;
      let actorLabel = auth?.role || "guest";

      if (auth?.role === "admin") {
        const ordRes = await pool.query("SELECT * FROM orders WHERE id = $1 LIMIT 1", [
          orderId,
        ]);
        if (ordRes.rows.length === 0) {
          return res.status(404).json({ error: "Order not found." });
        }
        ordRow = ordRes.rows[0];
      } else if (auth?.role === "customer") {
        const ordRes = await pool.query("SELECT * FROM orders WHERE id = $1 LIMIT 1", [
          orderId,
        ]);
        if (ordRes.rows.length === 0) {
          return res.status(404).json({ error: "Order not found." });
        }
        ordRow = ordRes.rows[0];
        if (!ordRow.user_id || String(ordRow.user_id) !== auth.sub) {
          return res.status(403).json({
            error: "You do not have permission to dispatch notifications for this order.",
          });
        }
      } else if (guestToken) {
        const guestAuth = await authorizeGuestOrderAccess(pool, orderId, guestToken);
        if (!guestAuth.ok) {
          const denied = guestAuth as { ok: false; status: number; error: string };
          return res.status(denied.status).json({ error: denied.error });
        }
        ordRow = guestAuth.orderRow;
        actorLabel = "guest";
      } else {
        return res.status(401).json({
          error:
            "Customer authentication or valid guest order token is required.",
        });
      }

      const canonicalOrder = mapDbOrderRowToDispatchPayload(ordRow);
      const currencySymbol = "₹";
      const brandName = "THREAD DEN";
      const baseUrl = getPublicBaseUrl(req);
      const outboxJobId = `outbox_${canonicalOrder.id}`;
      const eventKey = normalizeOrderEventKey(canonicalOrder);
      const forceResend = Boolean(body.forceResend);
      const recoverUncertain = Boolean(auth?.role === "admin" && body.recoverUncertain);

      if (!forceResend) {
        const existingOutbox = await pool.query(
          "SELECT status, result_json FROM fulfillment_outbox WHERE order_id = $1 LIMIT 1",
          [canonicalOrder.id]
        );
        if (
          existingOutbox.rows.length > 0 &&
          existingOutbox.rows[0].status === "completed" &&
          existingOutbox.rows[0].result_json
        ) {
          return res.json({
            ...existingOutbox.rows[0].result_json,
            duplicate: true,
          });
        }

        if (ordRow.dispatch_status && typeof ordRow.dispatch_status === "object") {
          return res.json({
            ...ordRow.dispatch_status,
            duplicate: true,
          });
        }

        await pool.query(
          `INSERT INTO fulfillment_outbox (
            id, order_id, event_type, status, payload_json, next_retry_at, updated_at
          ) VALUES (
            $1, $2, $3, 'pending', $4::jsonb, NOW(), NOW()
          )
          ON CONFLICT (order_id) DO NOTHING`,
          [
            outboxJobId,
            canonicalOrder.id,
            eventKey,
            JSON.stringify({ order: canonicalOrder, currencySymbol, brandName, baseUrl }),
          ]
        );

        const outboxResult = await processOutboxJobForOrder(canonicalOrder.id, baseUrl, {
          clientPdfBase64: body.clientPdfBase64,
          clientPdfFilename: body.clientPdfFilename,
        });
        if (outboxResult) {
          return res.json(outboxResult);
        }

        const latest = await pool.query(
          "SELECT status, result_json, last_error FROM fulfillment_outbox WHERE order_id = $1 LIMIT 1",
          [canonicalOrder.id]
        );
        if (latest.rows[0]?.result_json) {
          return res.json({ ...latest.rows[0].result_json, duplicate: true });
        }
        if (latest.rows[0]?.status === "failed") {
          return res.status(502).json({
            error:
              latest.rows[0].last_error ||
              "Fulfillment notification delivery failed; retry scheduled.",
          });
        }
        return res.json({
          dispatchedAt: new Date().toISOString(),
          queued: true,
          duplicate: true,
        });
      }

      // Authenticated customer/admin or authorized guest explicit manual resend on canonical PostgreSQL order
      const manualWorkerId = `manual_${actorLabel}_${process.pid}_${crypto.randomUUID()}`;
      const response = await dispatchOrderNotificationsToUser({
        order: canonicalOrder,
        currencySymbol,
        brandName,
        baseUrl,
        clientPdfBase64: body.clientPdfBase64,
        clientPdfFilename: body.clientPdfFilename,
        eventKey,
        forceResend: true,
        recoverUncertain,
        workerId: manualWorkerId,
      });

      const {
        generatedBillText: _omitText,
        whatsappText: _omitWa,
        retryableErrors: _omitRetry,
        ...compactDispatch
      } = response;

      await pool.query(
        `INSERT INTO fulfillment_outbox (
          id, order_id, event_type, status, payload_json, result_json, locked_at, locked_by, last_error, updated_at
        ) VALUES (
          $1, $2, $3, 'completed', $4::jsonb, $5::jsonb, NULL, NULL, NULL, NOW()
        )
        ON CONFLICT (order_id) DO UPDATE SET
          event_type = EXCLUDED.event_type,
          status = 'completed',
          payload_json = EXCLUDED.payload_json,
          result_json = EXCLUDED.result_json,
          locked_at = NULL,
          locked_by = NULL,
          last_error = NULL,
          updated_at = NOW()`,
        [
          outboxJobId,
          canonicalOrder.id,
          eventKey,
          JSON.stringify({ order: canonicalOrder, currencySymbol, brandName, baseUrl }),
          JSON.stringify(compactDispatch),
        ]
      );

      await pool.query(
        `UPDATE orders
         SET dispatch_status = $1::jsonb,
             pdf_url = COALESCE($2, pdf_url),
             pdf_filename = COALESCE($3, pdf_filename),
             updated_at = NOW()
         WHERE id = $4`,
        [
          JSON.stringify(compactDispatch),
          compactDispatch.pdfUrl || null,
          compactDispatch.pdfFilename || null,
          canonicalOrder.id,
        ]
      );

      return res.json(response);
    } catch (err: any) {
      console.error("Order dispatch error:", err);
      return res
        .status(500)
        .json({ error: err?.message || "Failed to dispatch notifications" });
    }
  });

  /**
   * Secure endpoint to generate and mail/resend the official PDF Tax Invoice to the order's canonical customer email.
   * Requires customer order ownership or admin authentication; loads canonical order from PostgreSQL.
   */
  app.post("/api/notifications/send-bill", async (req, res) => {
    try {
      if (!isPostgresConfigured()) {
        return res.status(503).json({
          error:
            "PostgreSQL database is not configured. Bill resend requires PostgreSQL.",
        });
      }

      const body = (req.body || {}) as {
        orderId?: string;
        order?: { id?: string };
        clientPdfBase64?: string;
        clientPdfFilename?: string;
      };

      const { payload: auth, viaCookie } = resolveAuthFromRequest(req, "any");
      if ((viaCookie || req.headers.origin) && !passesCsrfCheck(req)) {
        return res.status(403).json({ error: "Invalid request origin." });
      }

      const orderId = String(body.orderId || body.order?.id || "").trim();
      if (!orderId) {
        return res.status(400).json({ error: "Order ID is required." });
      }

      const pool = await ensurePgSchema();
      const guestResolved = !auth
        ? resolveGuestTokenFromRequest(req, orderId)
        : { token: null, viaCookie: false };
      if (guestResolved.viaCookie && !passesCsrfCheck(req)) {
        return res.status(403).json({ error: "Invalid request origin." });
      }
      const guestToken = guestResolved.token;
      let ordRow: any;
      let actorLabel = auth?.role || "guest";

      if (auth?.role === "admin") {
        const ordRes = await pool.query("SELECT * FROM orders WHERE id = $1 LIMIT 1", [
          orderId,
        ]);
        if (ordRes.rows.length === 0) {
          return res.status(404).json({ error: "Order not found." });
        }
        ordRow = ordRes.rows[0];
      } else if (auth?.role === "customer") {
        const ordRes = await pool.query("SELECT * FROM orders WHERE id = $1 LIMIT 1", [
          orderId,
        ]);
        if (ordRes.rows.length === 0) {
          return res.status(404).json({ error: "Order not found." });
        }
        ordRow = ordRes.rows[0];
        if (!ordRow.user_id || String(ordRow.user_id) !== auth.sub) {
          return res.status(403).json({
            error: "You do not have permission to send invoices for this order.",
          });
        }
      } else if (guestToken) {
        const guestAuth = await authorizeGuestOrderAccess(pool, orderId, guestToken);
        if (!guestAuth.ok) {
          const denied = guestAuth as { ok: false; status: number; error: string };
          return res.status(denied.status).json({ error: denied.error });
        }
        ordRow = guestAuth.orderRow;
        actorLabel = "guest";
      } else {
        return res.status(401).json({
          error: "Customer authentication or valid guest order token is required.",
        });
      }

      const canonicalOrder = mapDbOrderRowToDispatchPayload(ordRow);
      const currencySymbol = "₹";
      const brandName = "THREAD DEN";
      const baseUrl = getPublicBaseUrl(req);
      const eventKey = normalizeOrderEventKey(canonicalOrder);
      const billNo = canonicalOrder.billNumber || `BILL-${canonicalOrder.id}`;
      const workerId = `bill_resend_${actorLabel}_${process.pid}_${crypto.randomUUID()}`;

      const claim = await claimChannelDelivery({
        orderId: canonicalOrder.id,
        eventKey,
        channel: "bill_email",
        recipient: canonicalOrder.customerEmail || "Not provided",
        providerHint: hasSmtpConfig() ? "SMTP" : hasResendConfig() ? "Resend" : "Email",
        claimedBy: workerId,
        forceResend: true,
        recoverUncertain: auth?.role === "admin",
      });

      const billSubject = `${brandName} — Official PDF Tax Invoice ${billNo} (#${canonicalOrder.id})`;
      const fallbackText = buildPlainTextBill(canonicalOrder, currencySymbol, brandName);
      const billMailtoUrl = canonicalOrder.customerEmail
        ? `mailto:${encodeURIComponent(canonicalOrder.customerEmail)}?subject=${encodeURIComponent(
            billSubject
          )}&body=${encodeURIComponent(fallbackText)}`
        : undefined;

      if (claim.action === "uncertain_state" || claim.action === "in_flight_active") {
        if (claim.row) {
          return res.json(
            mapDeliveryRowToChannelResult(
              "bill_email",
              claim.row,
              canonicalOrder.customerEmail || "Not provided",
              billMailtoUrl
            )
          );
        }
      }

      const generatedPdf = await generateAndStorePdfBill({
        order: { ...canonicalOrder, billNumber: billNo },
        currencySymbol,
        brandName,
        baseUrl,
      });

      const billText = buildPlainTextBill(
        canonicalOrder,
        currencySymbol,
        brandName,
        generatedPdf.pdfUrl
      );
      const fullMailtoUrl = canonicalOrder.customerEmail
        ? `mailto:${encodeURIComponent(canonicalOrder.customerEmail)}?subject=${encodeURIComponent(
            billSubject
          )}&body=${encodeURIComponent(billText)}`
        : undefined;

      const billSend = await sendEmailViaProvider({
        to: canonicalOrder.customerEmail || "",
        subject: billSubject,
        text: billText,
        html: buildPaymentBillEmailHtml(
          canonicalOrder,
          currencySymbol,
          brandName,
          generatedPdf.pdfUrl
        ),
        brandName,
        attachment: {
          filename: generatedPdf.filename,
          content: generatedPdf.buffer,
          contentType: "application/pdf",
        },
      });

      const completion = await completeChannelDelivery({
        orderId: canonicalOrder.id,
        eventKey,
        channel: "bill_email",
        claimedBy: workerId,
        delivered: billSend.delivered,
        transientFailure: billSend.transientFailure,
        uncertain: billSend.uncertain,
        provider: billSend.provider,
        messageId: billSend.messageId,
        reason: billSend.reason,
        fallbackUrl: fullMailtoUrl,
        pdfFilename: generatedPdf.filename,
        pdfUrl: generatedPdf.pdfUrl,
      });

      if (!completion.updated && completion.row) {
        return res.json(
          mapDeliveryRowToChannelResult(
            "bill_email",
            completion.row,
            canonicalOrder.customerEmail || "Not provided",
            fullMailtoUrl
          )
        );
      }

      const now = new Date().toISOString();
      const status: DeliveryStatus = billSend.delivered
        ? "delivered"
        : billSend.uncertain
        ? "uncertain"
        : billSend.transientFailure
        ? "failed"
        : "fallback";

      return res.json({
        channel: "bill_email",
        status,
        delivered: billSend.delivered,
        mode: billSend.delivered ? "api" : "fallback_link",
        provider: billSend.provider,
        recipient: canonicalOrder.customerEmail || "Not provided",
        reason: billSend.reason,
        messageId: billSend.messageId,
        fallbackUrl: fullMailtoUrl,
        timestamp: now,
      } satisfies ChannelDispatchResult);
    } catch (err: any) {
      console.error("Send bill email error:", err);
      return res
        .status(500)
        .json({ error: err?.message || "Failed to send payment bill PDF email" });
    }
  });
}
