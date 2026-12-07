export interface InvoiceLineItemLike {
  productId?: string;
  productName: string;
  size: string;
  color: string;
  price: number;
  quantity: number;
}

export interface InvoiceOrderLike {
  id: string;
  customerName: string;
  customerPhone: string;
  customerEmail?: string;
  customerAddress?: string;
  deliveryMethod: "pickup" | "delivery";
  items: InvoiceLineItemLike[];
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

export type ResolvedInvoicePaymentState = "paid" | "pending" | "failed";

export interface InvoicePaymentClassification {
  state: ResolvedInvoicePaymentState;
  isCod: boolean;
  isPaid: boolean;
  isPending: boolean;
  isFailed: boolean;
  badgeText: "PAID" | "PENDING" | "FAILED";
  bannerTitle: string;
  bannerSubtitle: string;
  documentTitle: string;
  totalLabel: string;
}

export interface InvoiceBreakdown {
  itemsSubtotal: number;
  deliveryFee: number;
  gstRatePercent: number;
  taxableItemsValue: number;
  gstIncludedAmount: number;
  grandTotal: number;
}

export interface InvoiceBusinessConfig {
  gstRatePercent: number;
  gstin?: string;
  businessAddress?: string;
}

function roundCurrency(value: number): number {
  return Math.round((Number(value) || 0) * 100) / 100;
}

export function resolveInvoicePaymentState(
  order: Pick<
    InvoiceOrderLike,
    "paymentStatus" | "paymentChannel" | "status" | "paymentMethod"
  >
): InvoicePaymentClassification {
  const rawPaymentStatus = String(order.paymentStatus || "").trim().toLowerCase();
  const rawOrderStatus = String(order.status || "").trim().toLowerCase();
  const isCod = order.paymentChannel === "cod";

  const isFailed =
    rawPaymentStatus === "failed" ||
    rawOrderStatus === "payment_failed" ||
    rawOrderStatus === "failed";

  const isPaid = !isFailed && rawPaymentStatus === "paid";
  const state: ResolvedInvoicePaymentState = isFailed
    ? "failed"
    : isPaid
    ? "paid"
    : "pending";

  const channelLabel = isCod
    ? "CASH ON DELIVERY"
    : order.paymentChannel === "card"
    ? "RAZORPAY · CARD"
    : "RAZORPAY · UPI";

  if (state === "paid") {
    return {
      state: "paid",
      isCod: false,
      isPaid: true,
      isPending: false,
      isFailed: false,
      badgeText: "PAID",
      bannerTitle: "PAYMENT CONFIRMED",
      bannerSubtitle: `${channelLabel} | PAID IN FULL`,
      documentTitle: "TAX INVOICE / PAYMENT RECEIPT",
      totalLabel: "TOTAL PAID",
    };
  }

  if (state === "failed") {
    return {
      state: "failed",
      isCod,
      isPaid: false,
      isPending: false,
      isFailed: true,
      badgeText: "FAILED",
      bannerTitle: "PAYMENT FAILED",
      bannerSubtitle: `${channelLabel} | PAYMENT NOT CAPTURED`,
      documentTitle: "ORDER SUMMARY · PAYMENT FAILED",
      totalLabel: "ORDER TOTAL (UNPAID)",
    };
  }

  return {
    state: "pending",
    isCod,
    isPaid: false,
    isPending: true,
    isFailed: false,
    badgeText: "PENDING",
    bannerTitle: isCod ? "CASH ON DELIVERY — PAYMENT PENDING" : "PAYMENT PENDING",
    bannerSubtitle: isCod
      ? "PAYABLE AT DOORSTEP"
      : `${channelLabel} | AWAITING CONFIRMATION`,
    documentTitle: isCod
      ? "COD INVOICE / ORDER SUMMARY"
      : "INVOICE / PAYMENT PENDING",
    totalLabel: isCod ? "PAYABLE ON DELIVERY" : "AMOUNT DUE",
  };
}

/**
 * Thread Den catalog product prices (`products.price`) are tax-inclusive retail MRPs.
 * Total payable equals `itemsSubtotal + deliveryFee`; GST is NEVER added twice on top.
 * When GST is enabled (`gstRatePercent > 0`), the GST component already included inside
 * the tax-inclusive product prices is extracted via:
 *   taxableItemsValue = itemsSubtotal / (1 + gstRatePercent / 100)
 *   gstIncludedAmount = itemsSubtotal - taxableItemsValue
 */
export function calculateInvoiceBreakdown(
  order: Pick<InvoiceOrderLike, "items" | "totalAmount" | "deliveryMethod">,
  gstRatePercent = 5
): InvoiceBreakdown {
  const safeItems = Array.isArray(order.items) ? order.items : [];
  const rawItemsSubtotal = safeItems.reduce((sum, item) => {
    const unit = Number(item?.price || 0);
    const qty = Number(item?.quantity || 0);
    if (!Number.isFinite(unit) || !Number.isFinite(qty) || unit < 0 || qty < 0) {
      return sum;
    }
    return sum + unit * qty;
  }, 0);

  const fallbackDelivery = order.deliveryMethod === "delivery" ? 100 : 0;
  const orderTotal = Number(order.totalAmount);
  const hasItems = safeItems.length > 0;
  const itemsSubtotal = hasItems
    ? roundCurrency(rawItemsSubtotal)
    : roundCurrency(Math.max(0, (Number.isFinite(orderTotal) ? orderTotal : 0) - fallbackDelivery));

  const grandTotal =
    Number.isFinite(orderTotal) && orderTotal >= 0
      ? roundCurrency(orderTotal)
      : roundCurrency(itemsSubtotal + fallbackDelivery);

  const derivedDelivery = hasItems
    ? Math.max(0, roundCurrency(grandTotal - itemsSubtotal))
    : fallbackDelivery;

  const cleanGstRate =
    Number.isFinite(gstRatePercent) && gstRatePercent >= 0 ? gstRatePercent : 0;

  let taxableItemsValue = itemsSubtotal;
  let gstIncludedAmount = 0;
  if (cleanGstRate > 0 && itemsSubtotal > 0) {
    taxableItemsValue = roundCurrency(itemsSubtotal / (1 + cleanGstRate / 100));
    gstIncludedAmount = roundCurrency(itemsSubtotal - taxableItemsValue);
  }

  return {
    itemsSubtotal,
    deliveryFee: derivedDelivery,
    gstRatePercent: cleanGstRate,
    taxableItemsValue,
    gstIncludedAmount,
    grandTotal,
  };
}

export function formatIndianCurrency(
  amount: number,
  currencySymbol = "₹"
): string {
  const numeric = roundCurrency(Number(amount || 0));
  const hasFraction = Math.abs(numeric - Math.round(numeric)) > 0.001;
  const formatted = numeric.toLocaleString("en-IN", {
    minimumFractionDigits: hasFraction ? 2 : 0,
    maximumFractionDigits: hasFraction ? 2 : 0,
  });
  return `${currencySymbol}${formatted}`;
}

export function formatInvoiceDateTime(raw?: string): string {
  if (!raw) {
    return new Date().toLocaleString("en-IN", {
      timeZone: "Asia/Kolkata",
      day: "numeric",
      month: "long",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    }) + " IST";
  }
  const trimmed = String(raw).trim();
  const parsed = new Date(trimmed);
  if (
    !Number.isNaN(parsed.getTime()) &&
    (/\d{4}-\d{2}-\d{2}T/.test(trimmed) || /^\d{4}-\d{2}-\d{2}/.test(trimmed))
  ) {
    const datePart = parsed.toLocaleDateString("en-IN", {
      timeZone: "Asia/Kolkata",
      day: "numeric",
      month: "long",
      year: "numeric",
    });
    const timePart = parsed.toLocaleTimeString("en-IN", {
      timeZone: "Asia/Kolkata",
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    });
    return `${datePart} · ${timePart.toUpperCase()} IST`;
  }
  return trimmed;
}

/**
 * Strips sensitive values and never emits HMAC signatures, secrets, or internal security tokens.
 */
export function sanitizeGatewayReference(
  order: Pick<
    InvoiceOrderLike,
    "razorpayMeUrl" | "transactionId" | "razorpayPaymentId"
  >
): string | undefined {
  const candidates = [order.razorpayMeUrl, order.transactionId];
  for (const raw of candidates) {
    const clean = String(raw || "").trim();
    if (!clean) continue;
    // Skip raw hex signatures or secrets and skip duplicating razorpayPaymentId
    if (/^[a-f0-9]{40,}$/i.test(clean)) continue;
    if (order.razorpayPaymentId && clean === order.razorpayPaymentId) continue;
    return clean.replace(/^https?:\/\//i, "");
  }
  return undefined;
}
