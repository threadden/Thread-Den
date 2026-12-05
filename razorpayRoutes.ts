import express from "express";
import crypto from "node:crypto";
import Razorpay from "razorpay";
import QRCode from "qrcode";
import { getPublicBaseUrl, PdfOrderItem } from "./pdfInvoice";
import {
  ensurePgSchema,
  generateGuestOrderToken,
  hashGuestOrderToken,
  isPostgresConfigured,
  parseCookies,
  passesCsrfCheck,
  resolveAuthFromRequest,
  resolveGuestTokenFromRequest,
  upsertGuestAccessCookie,
  verifyAuthToken,
  verifyGuestOrderTokenHash,
} from "./pgDb";
import {
  confirmGatewayPaymentTransactional,
  InsufficientStockError,
  mapDbSessionRow,
  OrderValidationError,
  PaymentConflictError,
  PersistedPaymentSession,
  processOutboxJobForOrder,
  reconcileOrphanWebhookPaymentTransactional,
  sweepDueOutboxJobs,
  validateAndPriceOrderItemsTx,
} from "./fulfillmentOutbox";

const DEFAULT_RAZORPAY_ME_URL = "https://razorpay.me/@johnraj";
const RAZORPAY_FETCH_TIMEOUT_MS = 15_000;

export type AutoAmountMode = "razorpay_checkout" | "upi_intent" | "manual_handle";

function getRazorpayMeUrl(): string {
  return process.env.RAZORPAY_ME_URL?.trim() || DEFAULT_RAZORPAY_ME_URL;
}

function getRazorpayHandle(url: string): string {
  const match = url.match(/razorpay\.me\/(@?[a-zA-Z0-9._-]+)/i);
  return match ? match[1] : "@johnraj";
}

function getMerchantUpiVpa(): string | null {
  const vpa = process.env.MERCHANT_UPI_VPA?.trim() || "";
  return vpa && vpa.includes("@") ? vpa : null;
}

export function getRazorpayCredentials(): {
  keyId: string | null;
  keySecret: string | null;
  webhookSecret: string | null;
  configured: boolean;
  webhookConfigured: boolean;
} {
  const keyId = process.env.RAZORPAY_KEY_ID?.trim() || null;
  const keySecret = process.env.RAZORPAY_KEY_SECRET?.trim() || null;
  const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET?.trim() || null;
  return {
    keyId,
    keySecret,
    webhookSecret,
    configured: Boolean(keyId && keySecret),
    webhookConfigured: Boolean(webhookSecret),
  };
}

let cachedRzpCredKey = "";
let cachedRzpInstance: Razorpay | null = null;

function getRazorpayClient(keyId: string, keySecret: string): Razorpay {
  const credKey = `${keyId}:${keySecret}`;
  if (cachedRzpInstance && cachedRzpCredKey === credKey) {
    return cachedRzpInstance;
  }
  cachedRzpCredKey = credKey;
  cachedRzpInstance = new Razorpay({
    key_id: keyId,
    key_secret: keySecret,
  });
  return cachedRzpInstance;
}

function verifyRazorpayHmacSignature(
  orderId: string,
  paymentId: string,
  signature: string,
  keySecret: string
): boolean {
  const expectedSignature = crypto
    .createHmac("sha256", keySecret)
    .update(`${orderId}|${paymentId}`)
    .digest("hex");
  const expectedBuf = Buffer.from(expectedSignature, "utf8");
  const actualBuf = Buffer.from(signature.trim(), "utf8");
  return (
    expectedBuf.length === actualBuf.length &&
    crypto.timingSafeEqual(expectedBuf, actualBuf)
  );
}

function mapRazorpaySdkError(err: any): { status: number; message: string } {
  if (
    err instanceof OrderValidationError ||
    err instanceof InsufficientStockError ||
    err instanceof PaymentConflictError
  ) {
    return { status: err.statusCode, message: err.message };
  }
  const statusCode = Number(err?.statusCode || err?.status || 0);
  const desc =
    err?.error?.description ||
    err?.description ||
    err?.message ||
    "Razorpay API request failed.";
  const isAuth =
    statusCode === 401 ||
    /authentication|unauthorized|invalid key|key_id|bad_request_error.*authentication/i.test(
      String(desc)
    );
  return {
    status: isAuth ? 401 : statusCode >= 400 && statusCode < 600 ? statusCode : 500,
    message: String(desc),
  };
}

function resolveAutoAmountMode(configured: boolean, upiVpa: string | null): AutoAmountMode {
  if (configured) return "razorpay_checkout";
  if (upiVpa) return "upi_intent";
  return "manual_handle";
}

function buildUpiIntentUrl(params: {
  vpa: string;
  payeeName: string;
  amount: number;
  billNumber: string;
}): string {
  const search = new URLSearchParams({
    pa: params.vpa,
    pn: params.payeeName,
    am: params.amount.toFixed(2),
    cu: "INR",
    tr: params.billNumber,
    tn: `${params.payeeName} ${params.billNumber}`,
  });
  return `upi://pay?${search.toString()}`;
}

function generateBillNumber(orderRef?: string): string {
  const year = new Date().getFullYear();
  const suffix = orderRef
    ? orderRef.replace(/[^A-Z0-9]/gi, "").slice(-6).toUpperCase()
    : Math.floor(100000 + Math.random() * 900000).toString();
  return `BILL-TD-${year}-${suffix}`;
}

function normalizePhoneDigits(phone?: string): string {
  const digits = (phone || "").replace(/[^0-9]/g, "");
  return digits.length > 10 ? digits.slice(-10) : digits;
}

function formatContactForRazorpay(phone?: string): string | undefined {
  const digits = (phone || "").replace(/[^0-9]/g, "");
  if (!digits) return undefined;
  if (digits.length === 10) return `+91${digits}`;
  return `+${digits}`;
}

function isValidRazorpayPaymentId(paymentId: string): boolean {
  return /^pay_[A-Za-z0-9]{10,24}$/.test(paymentId.trim());
}

function isValidUpiUtrOrPaymentId(ref: string): boolean {
  const cleaned = ref.trim();
  return isValidRazorpayPaymentId(cleaned) || /^[A-Za-z0-9]{10,28}$/.test(cleaned);
}

function resolveCustomerUserId(req: express.Request): string | undefined {
  const header = req.headers.authorization;
  if (header && header.startsWith("Bearer ")) {
    const token = header.slice("Bearer ".length).trim();
    const payload = token ? verifyAuthToken(token) : null;
    if (payload?.role === "customer") return payload.sub;
  }
  const cookies = parseCookies(req.headers.cookie);
  const cookieToken = cookies["td_customer_session"];
  const payload = cookieToken ? verifyAuthToken(cookieToken) : null;
  return payload?.role === "customer" ? payload.sub : undefined;
}

// ============================================================================
// PostgreSQL Persistence Helpers (Sole Source of Truth Across Instances)
// ============================================================================

function authorizePaymentSessionRequest(
  req: express.Request,
  session: PersistedPaymentSession
): { ok: true } | { ok: false; status: number; error: string } {
  const { payload: auth, viaCookie } = resolveAuthFromRequest(req, "any");
  if ((viaCookie || req.headers.origin) && !passesCsrfCheck(req)) {
    return { ok: false, status: 403, error: "Invalid request origin." };
  }
  if (auth?.role === "admin") {
    return { ok: true };
  }
  if (session.userId) {
    if (auth?.role === "customer" && auth.sub === session.userId) {
      return { ok: true };
    }
    if (!auth) {
      return { ok: false, status: 401, error: "Customer authentication required." };
    }
    return { ok: false, status: 403, error: "You do not have permission to access this payment session." };
  }
  if (session.guestTokenHash) {
    const { token: guestToken, viaCookie: guestViaCookie } = resolveGuestTokenFromRequest(req, [
      session.orderId,
      session.localOrderId,
    ]);
    if (guestViaCookie && !passesCsrfCheck(req)) {
      return { ok: false, status: 403, error: "Invalid request origin." };
    }
    if (!guestToken) {
      return { ok: false, status: 401, error: "Guest checkout token is required." };
    }
    if (!verifyGuestOrderTokenHash(guestToken, session.guestTokenHash)) {
      return { ok: false, status: 403, error: "Invalid guest checkout token." };
    }
    return { ok: true };
  }
  return { ok: false, status: 403, error: "Unauthorized payment session access." };
}

async function saveSessionToPg(session: PersistedPaymentSession): Promise<void> {
  const pool = await ensurePgSchema();
  await pool.query(
    `INSERT INTO payment_sessions (
      order_id, local_order_id, user_id, guest_token_hash, bill_number, amount, amount_in_paise,
      currency, currency_symbol, brand_name, payment_channel, delivery_method,
      customer_json, items_json, razorpay_me_url, payment_link_id, payment_link_url,
      upi_intent_url, auto_amount_mode, gateway_confirmed, verification_status,
      submitted_reference, razorpay_payment_id, razorpay_signature, verification_source,
      confirmed_at, base_url, dispatch_result, updated_at
    ) VALUES (
      $1, $2, $3, $4, $5, $6, $7,
      $8, $9, $10, $11, $12,
      $13::jsonb, $14::jsonb, $15, $16, $17,
      $18, $19, $20, $21,
      $22, $23, $24, $25,
      $26, $27, $28::jsonb, NOW()
    )
    ON CONFLICT (order_id) DO UPDATE SET
      user_id = COALESCE(payment_sessions.user_id, EXCLUDED.user_id),
      guest_token_hash = COALESCE(payment_sessions.guest_token_hash, EXCLUDED.guest_token_hash),
      gateway_confirmed = payment_sessions.gateway_confirmed OR EXCLUDED.gateway_confirmed,
      verification_status = CASE
        WHEN payment_sessions.gateway_confirmed THEN payment_sessions.verification_status
        ELSE EXCLUDED.verification_status
      END,
      submitted_reference = COALESCE(EXCLUDED.submitted_reference, payment_sessions.submitted_reference),
      razorpay_payment_id = COALESCE(EXCLUDED.razorpay_payment_id, payment_sessions.razorpay_payment_id),
      razorpay_signature = COALESCE(EXCLUDED.razorpay_signature, payment_sessions.razorpay_signature),
      verification_source = COALESCE(EXCLUDED.verification_source, payment_sessions.verification_source),
      confirmed_at = COALESCE(EXCLUDED.confirmed_at, payment_sessions.confirmed_at),
      base_url = COALESCE(EXCLUDED.base_url, payment_sessions.base_url),
      dispatch_result = COALESCE(EXCLUDED.dispatch_result, payment_sessions.dispatch_result),
      items_json = EXCLUDED.items_json,
      updated_at = NOW()`,
    [
      session.orderId,
      session.localOrderId,
      session.userId || null,
      session.guestTokenHash || null,
      session.billNumber,
      session.amount,
      session.amountInPaise,
      session.currency,
      session.currencySymbol,
      session.brandName,
      session.paymentChannel,
      session.deliveryMethod,
      JSON.stringify(session.customer || {}),
      JSON.stringify(session.items || []),
      session.razorpayMeUrl || null,
      session.paymentLinkId || null,
      session.paymentLinkUrl || null,
      session.upiIntentUrl || null,
      session.autoAmountMode || null,
      session.gatewayConfirmed,
      session.verificationStatus || "pending",
      session.submittedReference || null,
      session.razorpayPaymentId || null,
      session.razorpaySignature || null,
      session.verificationSource || null,
      session.confirmedAt || null,
      session.baseUrl || null,
      session.dispatchResult ? JSON.stringify(session.dispatchResult) : null,
    ]
  );
}

async function getSessionFromPg(
  orderId: string
): Promise<PersistedPaymentSession | undefined> {
  if (!isPostgresConfigured() || !orderId) return undefined;
  const pool = await ensurePgSchema();
  const res = await pool.query(
    "SELECT * FROM payment_sessions WHERE order_id = $1 LIMIT 1",
    [orderId]
  );
  if (res.rows.length > 0) {
    return mapDbSessionRow(res.rows[0]);
  }
  return undefined;
}

async function findSessionForWebhook(params: {
  rzpOrderId?: string;
  paymentLinkId?: string;
  billNumber?: string;
  amountInPaise: number;
  email: string;
  phoneDigits: string;
}): Promise<PersistedPaymentSession | undefined> {
  if (!isPostgresConfigured()) return undefined;
  const pool = await ensurePgSchema();

  if (params.rzpOrderId) {
    const direct = await getSessionFromPg(params.rzpOrderId);
    if (direct) return direct;
  }

  if (params.paymentLinkId) {
    const r = await pool.query(
      "SELECT * FROM payment_sessions WHERE payment_link_id = $1 LIMIT 1",
      [params.paymentLinkId]
    );
    if (r.rows.length > 0) return mapDbSessionRow(r.rows[0]);
  }

  // If Razorpay sent a specific Checkout order_id that didn't match any session above,
  // do NOT fallback-match an unrelated session by email/phone. Let safe transactional
  // reconciliation inspect the orders table by razorpay_order_id or queue for admin review.
  if (params.rzpOrderId && params.rzpOrderId.startsWith("order_") && !params.rzpOrderId.startsWith("order_rzp_")) {
    return undefined;
  }

  if (params.billNumber) {
    const r = await pool.query(
      "SELECT * FROM payment_sessions WHERE bill_number = $1 LIMIT 1",
      [params.billNumber]
    );
    if (r.rows.length > 0) return mapDbSessionRow(r.rows[0]);
  }

  const recent = await pool.query(
    `SELECT * FROM payment_sessions
     WHERE gateway_confirmed = FALSE
       AND auto_amount_mode <> 'razorpay_checkout'
       AND amount_in_paise = $1
       AND created_ts >= NOW() - INTERVAL '2 hours'
     ORDER BY created_ts DESC
     LIMIT 25`,
    [params.amountInPaise]
  );
  for (const row of recent.rows) {
    const mapped = mapDbSessionRow(row);
    const sEmail = mapped.customer.email.trim().toLowerCase();
    const sDigits = normalizePhoneDigits(mapped.customer.phone);
    if (
      (sEmail && params.email && sEmail === params.email) ||
      (sDigits && params.phoneDigits && sDigits === params.phoneDigits)
    ) {
      return mapped;
    }
  }

  return undefined;
}

async function isPaymentBoundToDifferentOrder(
  paymentId: string,
  expectedOrderId?: string
): Promise<boolean> {
  if (!paymentId || !isPostgresConfigured()) return false;
  const pool = await ensurePgSchema();
  const sessRes = await pool.query(
    `SELECT order_id FROM payment_sessions
     WHERE razorpay_payment_id = $1 AND gateway_confirmed = TRUE
     LIMIT 1`,
    [paymentId]
  );
  if (sessRes.rows.length > 0 && sessRes.rows[0].order_id !== expectedOrderId) {
    return true;
  }
  const ordRes = await pool.query(
    `SELECT razorpay_order_id FROM orders
     WHERE razorpay_payment_id = $1 AND payment_status = 'paid'
     LIMIT 1`,
    [paymentId]
  );
  if (
    ordRes.rows.length > 0 &&
    ordRes.rows[0].razorpay_order_id &&
    ordRes.rows[0].razorpay_order_id !== expectedOrderId
  ) {
    return true;
  }
  return false;
}

/**
 * Strictly validates a Razorpay payment against Razorpay's REST API:
 * - Verifies payment exists
 * - Strictly enforces expected amount (in paise) and currency
 * - Strictly enforces order association (when required or present on payment)
 * - Captures if still authorized, and requires final status === 'captured'
 */
async function verifyOrCapturePaymentWithRazorpayApi(params: {
  paymentId: string;
  expectedAmountInPaise: number;
  expectedCurrency?: string;
  expectedOrderId?: string;
  requireOrderMatch?: boolean;
  minCreatedAtSec?: number;
  keyId: string;
  keySecret: string;
}): Promise<{ ok: boolean; status?: string; payment?: any; error?: string }> {
  const {
    paymentId,
    expectedAmountInPaise,
    expectedCurrency = "INR",
    expectedOrderId,
    requireOrderMatch = true,
    minCreatedAtSec,
    keyId,
    keySecret,
  } = params;
  const authToken = Buffer.from(`${keyId}:${keySecret}`).toString("base64");

  const getResp = await fetch(
    `https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}`,
    {
      method: "GET",
      headers: {
        Authorization: `Basic ${authToken}`,
      },
      signal: AbortSignal.timeout(RAZORPAY_FETCH_TIMEOUT_MS),
    }
  );

  const paymentData = await getResp.json().catch(() => ({}));
  if (!getResp.ok || !paymentData?.id) {
    return {
      ok: false,
      error:
        paymentData?.error?.description ||
        `Razorpay gateway could not find payment ${paymentId}.`,
    };
  }

  const actualCurrency = String(paymentData.currency || "").toUpperCase();
  const targetCurrency = String(expectedCurrency || "INR").toUpperCase();
  if (actualCurrency !== targetCurrency) {
    return {
      ok: false,
      error: `Payment currency mismatch in Razorpay gateway (expected ${targetCurrency}, received ${actualCurrency || "unknown"}).`,
    };
  }

  const actualAmount = Number(paymentData.amount);
  if (!Number.isFinite(actualAmount) || actualAmount !== expectedAmountInPaise) {
    return {
      ok: false,
      error: `Payment amount mismatch in Razorpay gateway (expected ${
        expectedAmountInPaise / 100
      } ${targetCurrency}, received ${actualAmount / 100} ${actualCurrency}).`,
    };
  }

  const actualOrderId = paymentData.order_id ? String(paymentData.order_id) : "";
  if (requireOrderMatch && expectedOrderId) {
    if (actualOrderId !== expectedOrderId) {
      return {
        ok: false,
        error: `Payment ${paymentId} does not belong to Razorpay order ${expectedOrderId}.`,
      };
    }
  } else if (actualOrderId && expectedOrderId && actualOrderId !== expectedOrderId) {
    return {
      ok: false,
      error: `Payment ${paymentId} belongs to a different Razorpay order (${actualOrderId}).`,
    };
  }

  if (
    !actualOrderId &&
    minCreatedAtSec &&
    Number(paymentData.created_at || 0) < minCreatedAtSec
  ) {
    return {
      ok: false,
      error: "Razorpay payment predates this checkout session and cannot be applied.",
    };
  }

  if (paymentData.status === "authorized") {
    const capResp = await fetch(
      `https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}/capture`,
      {
        method: "POST",
        headers: {
          Authorization: `Basic ${authToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          amount: expectedAmountInPaise,
          currency: targetCurrency,
        }),
        signal: AbortSignal.timeout(RAZORPAY_FETCH_TIMEOUT_MS),
      }
    );
    const capData = await capResp.json().catch(() => ({}));
    if (capResp.ok && capData?.status === "captured") {
      return { ok: true, status: "captured", payment: capData };
    }
    return {
      ok: false,
      status: capData?.status || "authorized",
      error:
        capData?.error?.description ||
        "Razorpay payment authorization could not be captured.",
    };
  }

  if (paymentData.status !== "captured") {
    return {
      ok: false,
      status: paymentData.status,
      error: `Razorpay payment status is "${paymentData.status}". Payment must be completed and captured by Razorpay first.`,
    };
  }

  return { ok: true, status: "captured", payment: paymentData };
}

export function registerRazorpayRoutes(app: express.Application) {
  /**
   * Public Razorpay gateway configuration (no secrets exposed)
   */
  app.get("/api/payments/razorpay/config", (_req, res) => {
    const { keyId, configured, webhookConfigured } = getRazorpayCredentials();
    const razorpayMeUrl = getRazorpayMeUrl();
    const razorpayHandle = getRazorpayHandle(razorpayMeUrl);
    const merchantUpiVpa = getMerchantUpiVpa();
    const autoAmountMode = resolveAutoAmountMode(configured, merchantUpiVpa);

    res.json({
      configured,
      sdkConfigured: configured,
      apiVerificationEnabled: configured,
      webhookConfigured,
      upiVpaConfigured: Boolean(merchantUpiVpa),
      mode: configured ? "live_sdk" : "razorpay_me",
      autoAmountMode,
      keyId: configured ? keyId : null,
      razorpayMeUrl,
      razorpayHandle,
      currency: "INR",
    });
  });

  /**
   * Create a Razorpay billing order / Payment Link / UPI intent session persisted in PostgreSQL.
   */
  app.post("/api/payments/razorpay/create-order", async (req, res) => {
    try {
      if (!isPostgresConfigured()) {
        return res.status(503).json({
          error:
            "PostgreSQL database is not configured. Payment sessions require persistent PostgreSQL storage.",
        });
      }

      const {
        currency = "INR",
        receipt,
        paymentChannel = "upi",
        deliveryMethod = "delivery",
        currencySymbol = "₹",
        brandName = "THREAD DEN",
        customer,
        items = [],
        itemsCount = 1,
      } = req.body as {
        amount?: number;
        currency?: string;
        receipt?: string;
        paymentChannel?: "upi" | "card" | "cod";
        deliveryMethod?: "pickup" | "delivery";
        currencySymbol?: string;
        brandName?: string;
        customer?: { name?: string; email?: string; phone?: string; address?: string };
        items?: PdfOrderItem[];
        itemsCount?: number;
      };

      if (req.headers.origin && !passesCsrfCheck(req)) {
        return res.status(403).json({ error: "Invalid request origin." });
      }

      const normalizedCurrency = String(currency || "INR").trim().toUpperCase();
      if (normalizedCurrency !== "INR") {
        return res.status(400).json({ error: "Unsupported payment currency." });
      }

      const normalizedDeliveryMethod: "pickup" | "delivery" =
        deliveryMethod === "pickup" ? "pickup" : "delivery";

      const cleanCustomerName = String(customer?.name || "").trim();
      const cleanCustomerEmail = String(customer?.email || "").trim();
      const cleanCustomerPhone = String(customer?.phone || "").trim();
      const cleanCustomerAddress = String(customer?.address || "").trim();

      if (!cleanCustomerName || normalizePhoneDigits(cleanCustomerPhone).length < 7) {
        return res.status(400).json({
          error: "Customer full name and valid phone number are required before starting payment.",
        });
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanCustomerEmail)) {
        return res.status(400).json({
          error: "A valid email address is required before starting payment.",
        });
      }
      if (normalizedDeliveryMethod === "delivery" && !cleanCustomerAddress) {
        return res.status(400).json({
          error: "Delivery address is required for home delivery orders.",
        });
      }

      const safeItems = Array.isArray(items) ? items.slice(0, 50) : [];
      if (safeItems.length === 0) {
        return res.status(400).json({
          error: "At least one cart item is required to initialize payment.",
        });
      }

      // Strictly compute canonical pricing & validate product IDs, availability, sizes & stock in PostgreSQL
      const pool = await ensurePgSchema();
      const client = await pool.connect();
      let pricing;
      try {
        await client.query("BEGIN");
        pricing = await validateAndPriceOrderItemsTx(
          client,
          safeItems,
          normalizedDeliveryMethod,
          { deductStock: false }
        );
        await client.query("COMMIT");
      } catch (valErr) {
        await client.query("ROLLBACK").catch(() => {});
        throw valErr;
      } finally {
        client.release();
      }

      const numericAmount = pricing.totalAmount;
      const amountInPaise = pricing.totalAmountInPaise;
      if (amountInPaise < 100) {
        return res.status(400).json({
          error: "Minimum order amount is 100 paise (Rs. 1.00).",
        });
      }

      const canonicalItems: PdfOrderItem[] = pricing.items.map((item) => ({
        productId: item.productId,
        productName: item.productName,
        size: item.size,
        color: item.color,
        price: item.price,
        quantity: item.quantity,
      }));

      const receiptId = receipt || `rcpt_td_${Date.now()}`;
      const billNumber = generateBillNumber(receiptId);
      const localOrderId = `ORD-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
      const userId = resolveCustomerUserId(req);
      const guestOrderToken = !userId ? generateGuestOrderToken() : undefined;
      const guestTokenHash = guestOrderToken
        ? hashGuestOrderToken(guestOrderToken)
        : undefined;
      const { keyId, keySecret, configured } = getRazorpayCredentials();
      const razorpayMeUrl = getRazorpayMeUrl();
      const razorpayHandle = getRazorpayHandle(razorpayMeUrl);
      const merchantUpiVpa = getMerchantUpiVpa();
      const autoAmountMode = resolveAutoAmountMode(configured, merchantUpiVpa);
      const baseUrl = getPublicBaseUrl(req);

      let orderId = "";
      let mode: "live_sdk" | "razorpay_me" = "razorpay_me";
      let paymentLinkId: string | undefined;
      let paymentLinkUrl: string | undefined;
      let upiIntentUrl: string | undefined;
      let upiQrDataUrl: string | undefined;

      if (configured && keyId && keySecret) {
        const authToken = Buffer.from(`${keyId}:${keySecret}`).toString("base64");
        const razorpay = getRazorpayClient(keyId, keySecret);

        let rzpData: any;
        try {
          rzpData = await razorpay.orders.create({
            amount: amountInPaise,
            currency: normalizedCurrency,
            receipt: receiptId.slice(0, 40),
            payment_capture: true,
            notes: {
              brand: brandName,
              localOrderId,
              paymentChannel,
              billNumber,
              razorpayMeUrl,
              customerName: customer?.name || "",
              customerEmail: customer?.email || "",
              customerPhone: customer?.phone || "",
              itemsCount: String(itemsCount),
            },
          });
        } catch (sdkErr: any) {
          const mapped = mapRazorpaySdkError(sdkErr);
          console.error("Razorpay order creation failed:", sdkErr);
          return res.status(mapped.status).json({
            error: mapped.message,
          });
        }

        if (!rzpData?.id) {
          return res.status(500).json({
            error: "Razorpay API returned an unexpected order response.",
          });
        }

        orderId = String(rzpData.id);
        mode = "live_sdk";

        // Backup locked-amount Razorpay Payment Link
        try {
          const formattedContact = formatContactForRazorpay(customer?.phone);
          const linkPayload: Record<string, any> = {
            amount: amountInPaise,
            currency: normalizedCurrency,
            accept_partial: false,
            reference_id: billNumber.slice(0, 40),
            description: `${brandName} Order ${localOrderId} (${billNumber})`,
            customer: {
              name: customer?.name?.trim() || "Customer",
              ...(customer?.email?.trim() ? { email: customer.email.trim() } : {}),
              ...(formattedContact ? { contact: formattedContact } : {}),
            },
            notify: { sms: false, email: false },
            reminder_enable: false,
            notes: {
              brand: brandName,
              localOrderId,
              billNumber,
              razorpayOrderId: orderId,
              paymentChannel,
            },
          };
          if (baseUrl && baseUrl.startsWith("https://")) {
            linkPayload.callback_url = `${baseUrl}/?razorpay_bill=${encodeURIComponent(billNumber)}`;
            linkPayload.callback_method = "get";
          }

          const linkResp = await fetch("https://api.razorpay.com/v1/payment_links", {
            method: "POST",
            headers: {
              Authorization: `Basic ${authToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(linkPayload),
            signal: AbortSignal.timeout(RAZORPAY_FETCH_TIMEOUT_MS),
          });
          const linkData = await linkResp.json().catch(() => ({}));
          if (linkResp.ok && linkData?.id && linkData?.short_url) {
            paymentLinkId = String(linkData.id);
            paymentLinkUrl = String(linkData.short_url);
          }
        } catch {
          // Hosted Payment Link is additive
        }
      } else {
        orderId = `order_rzp_${Date.now().toString(36)}_${crypto
          .randomBytes(3)
          .toString("hex")}`;
      }

      if (merchantUpiVpa) {
        upiIntentUrl = buildUpiIntentUrl({
          vpa: merchantUpiVpa,
          payeeName: brandName,
          amount: numericAmount,
          billNumber,
        });
        upiQrDataUrl = await QRCode.toDataURL(upiIntentUrl, {
          width: 260,
          margin: 2,
          color: { dark: "#09090b", light: "#ffffff" },
        }).catch(() => undefined);
      }

      const newSession: PersistedPaymentSession = {
        orderId,
        localOrderId,
        userId,
        guestTokenHash,
        billNumber,
        amount: numericAmount,
        amountInPaise,
        currency: normalizedCurrency,
        currencySymbol,
        brandName,
        paymentChannel,
        deliveryMethod: normalizedDeliveryMethod,
        customer: {
          name: cleanCustomerName,
          email: cleanCustomerEmail,
          phone: cleanCustomerPhone,
          address:
            normalizedDeliveryMethod === "delivery" ? cleanCustomerAddress : undefined,
        },
        items: canonicalItems,
        razorpayMeUrl,
        paymentLinkId,
        paymentLinkUrl,
        upiIntentUrl,
        autoAmountMode,
        createdAtMs: Date.now(),
        gatewayConfirmed: false,
        verificationStatus: "pending",
        baseUrl,
      };

      await saveSessionToPg(newSession);

      if (guestOrderToken) {
        upsertGuestAccessCookie(req, res, [
          { id: orderId, token: guestOrderToken },
          { id: localOrderId, token: guestOrderToken },
        ]);
      }

      return res.json({
        mode,
        autoAmountMode,
        keyId: mode === "live_sdk" ? keyId : null,
        razorpayMeUrl,
        razorpayHandle,
        paymentLinkId: paymentLinkId || null,
        paymentLinkUrl: paymentLinkUrl || null,
        upiIntentUrl: upiIntentUrl || null,
        upiQrDataUrl: upiQrDataUrl || null,
        orderId,
        order_id: orderId,
        localOrderId,
        amount: amountInPaise,
        currency: normalizedCurrency,
        receipt: receiptId,
        billNumber,
        paymentChannel,
        isGuest: !userId,
        ...(guestOrderToken ? { guestOrderToken } : {}),
      });
    } catch (err: any) {
      const mapped = mapRazorpaySdkError(err);
      console.error("Create Razorpay order error:", err);
      return res.status(mapped.status).json({
        error: mapped.message || "Failed to initiate Razorpay billing order.",
      });
    }
  });

  /**
   * Standard Razorpay Order Creation Endpoint (amount in paise, min 100 paise)
   */
  app.post("/api/create-order", async (req, res) => {
    try {
      if (!isPostgresConfigured()) {
        return res.status(503).json({
          error: "PostgreSQL database is not configured.",
        });
      }

      const { amount, currency = "INR", receipt } = (req.body || {}) as {
        amount?: number;
        currency?: string;
        receipt?: string;
      };

      const normalizedCurrency = String(currency || "INR").trim().toUpperCase();
      if (normalizedCurrency !== "INR") {
        return res.status(400).json({ error: "Unsupported payment currency." });
      }

      const amountInPaise = Math.round(Number(amount));
      if (!Number.isFinite(amountInPaise) || amountInPaise < 100) {
        return res.status(400).json({
          error: "Invalid amount. Minimum Razorpay order amount is 100 paise.",
        });
      }

      const { keyId, keySecret, configured } = getRazorpayCredentials();
      if (!configured || !keyId || !keySecret) {
        return res.status(401).json({
          error: "Razorpay API credentials are not configured on the server.",
        });
      }

      const receiptId = (receipt ? String(receipt) : `rcpt_${Date.now()}`).slice(0, 40);
      const razorpay = getRazorpayClient(keyId, keySecret);
      const order = await razorpay.orders.create({
        amount: amountInPaise,
        currency: normalizedCurrency,
        receipt: receiptId,
        payment_capture: true,
      });

      const billNumber = generateBillNumber(receiptId);
      const localOrderId = `ORD-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
      const userId = resolveCustomerUserId(req);
      const guestOrderToken = !userId ? generateGuestOrderToken() : undefined;
      await saveSessionToPg({
        orderId: String(order.id),
        localOrderId,
        userId,
        guestTokenHash: guestOrderToken ? hashGuestOrderToken(guestOrderToken) : undefined,
        billNumber,
        amount: amountInPaise / 100,
        amountInPaise,
        currency: normalizedCurrency,
        currencySymbol: "₹",
        brandName: "THREAD DEN",
        paymentChannel: "upi",
        deliveryMethod: "delivery",
        customer: { name: "", email: "", phone: "" },
        items: [],
        razorpayMeUrl: getRazorpayMeUrl(),
        autoAmountMode: "razorpay_checkout",
        createdAtMs: Date.now(),
        gatewayConfirmed: false,
        verificationStatus: "pending",
        baseUrl: getPublicBaseUrl(req),
      });

      if (guestOrderToken) {
        upsertGuestAccessCookie(req, res, [
          { id: String(order.id), token: guestOrderToken },
          { id: localOrderId, token: guestOrderToken },
        ]);
      }

      return res.json({
        order_id: order.id,
        amount: order.amount,
        currency: order.currency,
        receipt: order.receipt,
        key_id: keyId,
        ...(guestOrderToken ? { guestOrderToken } : {}),
      });
    } catch (err: any) {
      const mapped = mapRazorpaySdkError(err);
      console.error("Standard /api/create-order error:", err);
      return res.status(mapped.status).json({ error: mapped.message });
    }
  });

  /**
   * Standard Razorpay HMAC-SHA256 + Gateway REST API Verification Endpoint
   */
  app.post("/api/verify-payment", async (req, res) => {
    try {
      if (!isPostgresConfigured()) {
        return res.status(503).json({
          success: false,
          verified: false,
          error: "PostgreSQL database is not configured.",
        });
      }

      const { razorpay_order_id, razorpay_payment_id, razorpay_signature } =
        (req.body || {}) as {
          razorpay_order_id?: string;
          razorpay_payment_id?: string;
          razorpay_signature?: string;
        };

      if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
        return res.status(400).json({
          success: false,
          verified: false,
          error:
            "Missing required fields: razorpay_order_id, razorpay_payment_id, and razorpay_signature.",
        });
      }

      const { keyId, keySecret, configured } = getRazorpayCredentials();
      if (!configured || !keyId || !keySecret) {
        return res.status(401).json({
          success: false,
          verified: false,
          error: "Razorpay API credentials are not configured on the server.",
        });
      }

      const orderId = String(razorpay_order_id).trim();
      const paymentId = String(razorpay_payment_id).trim();
      const signature = String(razorpay_signature).trim();

      const session = await getSessionFromPg(orderId);
      if (!session) {
        return res.status(404).json({
          success: false,
          verified: false,
          error: "Checkout payment session not found.",
        });
      }

      const authz = authorizePaymentSessionRequest(req, session);
      if (!authz.ok) {
        const denied = authz as { ok: false; status: number; error: string };
        return res.status(denied.status).json({
          success: false,
          verified: false,
          error: denied.error,
        });
      }

      const isValid = verifyRazorpayHmacSignature(
        orderId,
        paymentId,
        signature,
        keySecret
      );

      if (!isValid) {
        return res.status(400).json({
          success: false,
          verified: false,
          error: "Invalid Razorpay payment signature.",
        });
      }

      const apiCheck = await verifyOrCapturePaymentWithRazorpayApi({
        paymentId,
        expectedOrderId: orderId,
        requireOrderMatch: true,
        expectedAmountInPaise: session.amountInPaise,
        expectedCurrency: session.currency,
        keyId,
        keySecret,
      });
      if (!apiCheck.ok) {
        return res.status(400).json({
          success: false,
          verified: false,
          error: apiCheck.error || "Razorpay gateway did not confirm payment capture.",
        });
      }

      const baseUrl = getPublicBaseUrl(req);
      const result = await confirmGatewayPaymentTransactional({
        razorpayOrderId: orderId,
        paymentId,
        signature,
        verificationSource: "razorpay_standard_checkout",
        baseUrl,
        razorpayHandle: getRazorpayHandle(session.razorpayMeUrl || getRazorpayMeUrl()),
      });

      const dispatchResult =
        result.dispatchResult ||
        (await processOutboxJobForOrder(result.session.localOrderId, baseUrl)) ||
        result.session.dispatchResult;

      return res.json({
        success: true,
        verified: true,
        gatewayConfirmed: true,
        razorpay_order_id: orderId,
        razorpay_payment_id: result.session.razorpayPaymentId || paymentId,
        razorpay_signature: result.session.razorpaySignature || signature,
        localOrderId: result.session.localOrderId,
        billNumber: result.session.billNumber,
        pdfUrl: dispatchResult?.pdfUrl,
        pdfFilename: dispatchResult?.pdfFilename,
        dispatchStatus: dispatchResult,
      });
    } catch (err: any) {
      if (err instanceof InsufficientStockError || err instanceof PaymentConflictError) {
        return res.status(err.statusCode).json({
          success: false,
          verified: false,
          error: err.message,
        });
      }
      console.error("Standard /api/verify-payment error:", err);
      return res.status(500).json({
        success: false,
        verified: false,
        error: err?.message || "Failed to verify Razorpay payment signature.",
      });
    }
  });

  /**
   * Poll live Razorpay Gateway status from PostgreSQL + verified Razorpay REST API.
   */
  app.get("/api/payments/razorpay/gateway-status/:orderId", async (req, res) => {
    try {
      if (!isPostgresConfigured()) {
        return res.status(503).json({
          exists: false,
          gatewayConfirmed: false,
          error: "PostgreSQL database is not configured.",
        });
      }

      const orderId = String(req.params.orderId || "").trim();
      let session = await getSessionFromPg(orderId);
      if (!session) {
        return res.status(404).json({ exists: false, gatewayConfirmed: false });
      }

      const authz = authorizePaymentSessionRequest(req, session);
      if (!authz.ok) {
        const denied = authz as { ok: false; status: number; error: string };
        return res.status(denied.status).json({
          exists: true,
          gatewayConfirmed: false,
          error: denied.error,
        });
      }

      const baseUrl = getPublicBaseUrl(req);
      const razorpayHandle = getRazorpayHandle(session.razorpayMeUrl || getRazorpayMeUrl());

      if (!session.gatewayConfirmed) {
        const { keyId, keySecret, configured } = getRazorpayCredentials();
        if (configured && keyId && keySecret) {
          const authToken = Buffer.from(`${keyId}:${keySecret}`).toString("base64");

          // 1) Check direct payments for Razorpay Checkout order
          if (orderId.startsWith("order_") && !orderId.startsWith("order_rzp_")) {
            const ordPayResp = await fetch(
              `https://api.razorpay.com/v1/orders/${encodeURIComponent(orderId)}/payments`,
              {
                headers: { Authorization: `Basic ${authToken}` },
                signal: AbortSignal.timeout(RAZORPAY_FETCH_TIMEOUT_MS),
              }
            ).catch(() => null);
            const ordPayData = ordPayResp ? await ordPayResp.json().catch(() => ({})) : {};
            const captured = Array.isArray(ordPayData?.items)
              ? ordPayData.items.find(
                  (p: any) =>
                    p.status === "captured" &&
                    Number(p.amount) === session!.amountInPaise &&
                    String(p.currency || "").toUpperCase() === session!.currency.toUpperCase() &&
                    String(p.order_id || "") === orderId
                )
              : null;

            if (captured?.id && !(await isPaymentBoundToDifferentOrder(captured.id, orderId))) {
              const sig = crypto
                .createHmac("sha256", keySecret)
                .update(`${orderId}|${captured.id}`)
                .digest("hex");
              const confirmed = await confirmGatewayPaymentTransactional({
                razorpayOrderId: orderId,
                paymentId: String(captured.id),
                signature: sig,
                verificationSource: "razorpay_gateway_api",
                baseUrl,
                razorpayHandle,
              });
              session = confirmed.session;
            }
          }

          // 2) Check locked-amount Razorpay Hosted Payment Link status
          if (!session.gatewayConfirmed && session.paymentLinkId) {
            const plResp = await fetch(
              `https://api.razorpay.com/v1/payment_links/${encodeURIComponent(session.paymentLinkId)}`,
              {
                headers: { Authorization: `Basic ${authToken}` },
                signal: AbortSignal.timeout(RAZORPAY_FETCH_TIMEOUT_MS),
              }
            ).catch(() => null);
            const plData = plResp ? await plResp.json().catch(() => ({})) : {};
            if (plData?.status === "paid") {
              const payEntry = Array.isArray(plData?.payments) ? plData.payments[0] : null;
              const payId = payEntry?.payment_id ? String(payEntry.payment_id) : "";
              if (payId && !(await isPaymentBoundToDifferentOrder(payId, orderId))) {
                const payCheck = await verifyOrCapturePaymentWithRazorpayApi({
                  paymentId: payId,
                  expectedAmountInPaise: session.amountInPaise,
                  expectedCurrency: session.currency,
                  expectedOrderId: orderId,
                  requireOrderMatch: false,
                  keyId,
                  keySecret,
                });
                if (payCheck.ok) {
                  const sig = crypto
                    .createHmac("sha256", keySecret)
                    .update(`${orderId}|${payId}`)
                    .digest("hex");
                  const confirmed = await confirmGatewayPaymentTransactional({
                    razorpayOrderId: orderId,
                    paymentId: payId,
                    signature: sig,
                    verificationSource: "razorpay_payment_link_api",
                    baseUrl,
                    razorpayHandle,
                  });
                  session = confirmed.session;
                }
              }
            }
          }

          // 3) Check recent non-order-bound razorpay.me payments matching exact amount + currency + email/phone
          if (
            !session.gatewayConfirmed &&
            (!orderId.startsWith("order_") || orderId.startsWith("order_rzp_"))
          ) {
            const recentResp = await fetch(
              "https://api.razorpay.com/v1/payments?count=15",
              {
                headers: { Authorization: `Basic ${authToken}` },
                signal: AbortSignal.timeout(RAZORPAY_FETCH_TIMEOUT_MS),
              }
            ).catch(() => null);
            const recentData = recentResp ? await recentResp.json().catch(() => ({})) : {};
            const custEmail = session.customer.email.trim().toLowerCase();
            const custDigits = normalizePhoneDigits(session.customer.phone);
            const minCreatedSec = Math.floor((session.createdAtMs - 120_000) / 1000);

            const match = Array.isArray(recentData?.items)
              ? recentData.items.find((p: any) => {
                  if (p.status !== "captured") return false;
                  if (p.order_id) return false;
                  if (Number(p.amount) !== session!.amountInPaise) return false;
                  if (String(p.currency || "").toUpperCase() !== session!.currency.toUpperCase()) {
                    return false;
                  }
                  if (Number(p.created_at) < minCreatedSec) return false;
                  const pEmail = String(p.email || "").trim().toLowerCase();
                  const pDigits = normalizePhoneDigits(String(p.contact || ""));
                  return (
                    (custEmail && pEmail === custEmail) ||
                    (custDigits && pDigits === custDigits)
                  );
                })
              : null;

            if (match?.id && !(await isPaymentBoundToDifferentOrder(String(match.id), orderId))) {
              const sig = crypto
                .createHmac("sha256", keySecret)
                .update(`${orderId}|${match.id}`)
                .digest("hex");
              const confirmed = await confirmGatewayPaymentTransactional({
                razorpayOrderId: orderId,
                paymentId: String(match.id),
                signature: sig,
                verificationSource: "razorpay_me_gateway_api",
                baseUrl,
                razorpayHandle,
              });
              session = confirmed.session;
            }
          }
        }
      }

      let dispatchResult = session.dispatchResult;
      if (session.gatewayConfirmed && !dispatchResult) {
        dispatchResult =
          (await processOutboxJobForOrder(session.localOrderId, baseUrl)) || undefined;
      }

      // Opportunistically process any crashed/pending outbox dispatch jobs
      void sweepDueOutboxJobs(3);

      return res.json({
        exists: true,
        gatewayConfirmed: session.gatewayConfirmed,
        verificationStatus: session.verificationStatus,
        submittedReference: session.submittedReference,
        orderId: session.orderId,
        localOrderId: session.localOrderId,
        billNumber: session.billNumber,
        paymentLinkUrl: session.paymentLinkUrl,
        razorpayPaymentId: session.razorpayPaymentId,
        razorpaySignature: session.razorpaySignature,
        verificationSource: session.verificationSource,
        confirmedAt: session.confirmedAt,
        pdfUrl: dispatchResult?.pdfUrl,
        pdfFilename: dispatchResult?.pdfFilename,
        dispatchStatus: dispatchResult,
      });
    } catch (err: any) {
      if (err instanceof InsufficientStockError || err instanceof PaymentConflictError) {
        return res.status(err.statusCode).json({
          exists: true,
          gatewayConfirmed: false,
          error: err.message,
        });
      }
      return res.status(500).json({
        exists: false,
        gatewayConfirmed: false,
        error: err?.message || "Failed to poll Razorpay gateway status.",
      });
    }
  });

  /**
   * Razorpay Official Webhook Receiver (payment.captured / order.paid / payment_link.paid)
   * Strictly verifies HMAC-SHA256 over raw request bytes AND persists atomically via PostgreSQL.
   */
  app.post("/api/payments/razorpay/webhook", async (req, res) => {
    try {
      if (!isPostgresConfigured()) {
        return res.status(503).json({
          received: false,
          error: "PostgreSQL database is not configured.",
        });
      }

      const signature = String(req.headers["x-razorpay-signature"] || "").trim();
      const { webhookSecret } = getRazorpayCredentials();

      if (!webhookSecret) {
        return res.status(401).json({
          received: false,
          error: "Razorpay webhook secret is not configured.",
        });
      }

      if (!signature) {
        return res.status(400).json({
          received: false,
          error: "Missing x-razorpay-signature header.",
        });
      }

      const rawBody = (req as express.Request & { rawBody?: Buffer }).rawBody;
      if (!Buffer.isBuffer(rawBody) || rawBody.byteLength === 0) {
        return res.status(400).json({
          received: false,
          error: "Raw request body is required for webhook signature verification.",
        });
      }

      const expected = crypto
        .createHmac("sha256", webhookSecret)
        .update(rawBody)
        .digest("hex");

      const expBuf = Buffer.from(expected, "utf8");
      const actBuf = Buffer.from(signature, "utf8");
      if (expBuf.length !== actBuf.length || !crypto.timingSafeEqual(expBuf, actBuf)) {
        return res.status(400).json({ received: false, error: "Invalid webhook signature." });
      }

      const event = String(req.body?.event || "");
      const paymentEntity = req.body?.payload?.payment?.entity;
      const paymentLinkEntity = req.body?.payload?.payment_link?.entity;

      if (
        (event === "payment.captured" ||
          event === "order.paid" ||
          event === "payment_link.paid") &&
        paymentEntity?.id
      ) {
        if (paymentEntity.status !== "captured") {
          return res.json({ received: true, ignored: true, reason: "payment_not_captured" });
        }

        const payId = String(paymentEntity.id);
        const rzpOrderId = paymentEntity.order_id
          ? String(paymentEntity.order_id)
          : undefined;
        const plId = paymentLinkEntity?.id ? String(paymentLinkEntity.id) : undefined;
        const pEmail = String(paymentEntity.email || "").trim().toLowerCase();
        const pDigits = normalizePhoneDigits(String(paymentEntity.contact || ""));
        const pAmount = Number(paymentEntity.amount || 0);
        const pCurrency = String(paymentEntity.currency || "INR").toUpperCase();
        const noteBill =
          paymentEntity.notes?.billNumber || paymentLinkEntity?.notes?.billNumber
            ? String(paymentEntity.notes?.billNumber || paymentLinkEntity?.notes?.billNumber)
            : undefined;

        const targetSession = await findSessionForWebhook({
          rzpOrderId,
          paymentLinkId: plId,
          billNumber: noteBill,
          amountInPaise: pAmount,
          email: pEmail,
          phoneDigits: pDigits,
        });

        if (targetSession) {
          if (
            pAmount !== targetSession.amountInPaise ||
            pCurrency !== targetSession.currency.toUpperCase()
          ) {
            return res.status(400).json({
              received: false,
              error: "Webhook payment amount or currency does not match checkout session.",
            });
          }

          const baseUrl = targetSession.baseUrl || getPublicBaseUrl(req);
          const result = await confirmGatewayPaymentTransactional({
            razorpayOrderId: targetSession.orderId,
            paymentId: payId,
            signature,
            verificationSource: "razorpay_webhook",
            baseUrl,
            razorpayHandle: getRazorpayHandle(
              targetSession.razorpayMeUrl || getRazorpayMeUrl()
            ),
          });

          if (!result.alreadyConfirmed || !result.dispatchResult) {
            await processOutboxJobForOrder(result.session.localOrderId, baseUrl);
          }

          return res.json({ received: true, duplicate: result.alreadyConfirmed });
        } else {
          const baseUrl = getPublicBaseUrl(req);
          const reconciliation = await reconcileOrphanWebhookPaymentTransactional({
            paymentId: payId,
            razorpayOrderId: rzpOrderId,
            paymentLinkId: plId,
            eventType: event,
            amountInPaise: pAmount,
            currency: pCurrency,
            customerEmail: pEmail || undefined,
            customerPhone: pDigits || undefined,
            signature,
            rawPayload: req.body,
            confirmedAt: new Date().toISOString(),
            baseUrl,
            razorpayHandle: getRazorpayHandle(getRazorpayMeUrl()),
          });

          if (reconciliation.reconciled && reconciliation.orderId && !reconciliation.duplicate) {
            await processOutboxJobForOrder(reconciliation.orderId, baseUrl);
          }

          return res.json({
            received: true,
            reconciled: reconciliation.reconciled,
            duplicate: Boolean(reconciliation.duplicate),
            pendingAdminReconciliation: Boolean(reconciliation.pendingAdminReconciliation),
          });
        }
      }

      return res.json({ received: true });
    } catch (err: any) {
      if (err instanceof PaymentConflictError) {
        return res.json({ received: true, duplicate: true, conflict: err.message });
      }
      if (err instanceof InsufficientStockError) {
        return res.status(409).json({ received: false, error: err.message });
      }
      console.error("Razorpay webhook processing error:", err);
      return res.status(500).json({ received: false, error: err?.message });
    }
  });

  /**
   * Strict Payment Verification Endpoint:
   * - live_sdk: checks HMAC signature AND confirms amount/currency/order/captured via Razorpay REST API.
   * - razorpay_me: requires webhook confirmation OR Razorpay API verification with valid Payment ID (pay_...).
   * - upi_intent: unless confirmed via Razorpay webhook/API, records UTR/reference as PENDING VERIFICATION (never marks paid!).
   */
  app.post("/api/payments/razorpay/verify", async (req, res) => {
    try {
      if (!isPostgresConfigured()) {
        return res.status(503).json({
          verified: false,
          gatewayConfirmed: false,
          error: "PostgreSQL database is not configured.",
        });
      }

      const {
        mode = "razorpay_me",
        razorpay_order_id,
        razorpay_payment_id,
        razorpay_signature,
        paymentChannel = "upi",
      } = req.body as {
        mode?: "live_sdk" | "razorpay_me" | "upi_intent";
        razorpay_order_id?: string;
        razorpay_payment_id?: string;
        razorpay_signature?: string;
        paymentChannel?: "upi" | "card";
      };

      if (!razorpay_order_id) {
        return res
          .status(400)
          .json({ verified: false, gatewayConfirmed: false, error: "Missing razorpay_order_id." });
      }

      const orderId = String(razorpay_order_id).trim();
      const { keyId, keySecret, configured } = getRazorpayCredentials();
      const razorpayMeUrl = getRazorpayMeUrl();
      const session = await getSessionFromPg(orderId);
      if (!session) {
        return res.status(404).json({
          verified: false,
          gatewayConfirmed: false,
          error: "Payment session not found. Please restart checkout.",
        });
      }

      const authz = authorizePaymentSessionRequest(req, session);
      if (!authz.ok) {
        const denied = authz as { ok: false; status: number; error: string };
        return res.status(denied.status).json({
          verified: false,
          gatewayConfirmed: false,
          error: denied.error,
        });
      }

      const baseUrl = getPublicBaseUrl(req);
      const razorpayHandle = getRazorpayHandle(session.razorpayMeUrl || razorpayMeUrl);

      // 1. Idempotent return if webhook or polling already verified this payment
      if (session.gatewayConfirmed && session.razorpayPaymentId) {
        const dispatchResult =
          session.dispatchResult ||
          (await processOutboxJobForOrder(session.localOrderId, baseUrl)) ||
          undefined;

        return res.json({
          verified: true,
          gatewayConfirmed: true,
          verificationStatus: "verified",
          verificationSource: session.verificationSource || "razorpay_webhook",
          mode,
          paymentChannel,
          razorpayMeUrl: session.paymentLinkUrl || razorpayMeUrl,
          localOrderId: session.localOrderId,
          billNumber: session.billNumber,
          razorpay_order_id: orderId,
          razorpay_payment_id: session.razorpayPaymentId,
          razorpay_signature: session.razorpaySignature,
          verifiedAt: session.confirmedAt,
          pdfUrl: dispatchResult?.pdfUrl,
          pdfFilename: dispatchResult?.pdfFilename,
          dispatchStatus: dispatchResult,
        });
      }

      // 2. LIVE SDK VERIFICATION (HMAC-SHA256 + Razorpay REST API amount/currency/order/capture check)
      if (mode === "live_sdk") {
        if (!configured || !keyId || !keySecret) {
          return res.status(401).json({
            verified: false,
            gatewayConfirmed: false,
            error: "Razorpay API credentials are not configured on the server.",
          });
        }
        if (!razorpay_payment_id || !razorpay_signature) {
          return res.status(400).json({
            verified: false,
            gatewayConfirmed: false,
            error: "Missing Razorpay payment ID or signature.",
          });
        }

        const paymentId = razorpay_payment_id.trim();
        const signature = razorpay_signature.trim();

        const isValid = verifyRazorpayHmacSignature(
          orderId,
          paymentId,
          signature,
          keySecret
        );

        if (!isValid) {
          return res.status(400).json({
            verified: false,
            gatewayConfirmed: false,
            error: "Razorpay signature verification failed.",
          });
        }

        const apiCheck = await verifyOrCapturePaymentWithRazorpayApi({
          paymentId,
          expectedOrderId: orderId,
          requireOrderMatch: true,
          expectedAmountInPaise: session.amountInPaise,
          expectedCurrency: session.currency,
          keyId,
          keySecret,
        });
        if (!apiCheck.ok) {
          return res.status(400).json({
            verified: false,
            gatewayConfirmed: false,
            error: apiCheck.error || "Razorpay gateway did not confirm payment capture.",
          });
        }

        const confirmed = await confirmGatewayPaymentTransactional({
          razorpayOrderId: orderId,
          paymentId,
          signature,
          verificationSource: "razorpay_gateway_sdk",
          baseUrl,
          razorpayHandle,
        });

        const dispatchResult =
          confirmed.dispatchResult ||
          (await processOutboxJobForOrder(confirmed.session.localOrderId, baseUrl)) ||
          undefined;

        return res.json({
          verified: true,
          gatewayConfirmed: true,
          verificationStatus: "verified",
          verificationSource: "razorpay_gateway_sdk",
          mode: "live_sdk",
          paymentChannel,
          razorpayMeUrl: confirmed.session.paymentLinkUrl || razorpayMeUrl,
          localOrderId: confirmed.session.localOrderId,
          billNumber: confirmed.session.billNumber,
          razorpay_order_id: orderId,
          razorpay_payment_id: paymentId,
          razorpay_signature: signature,
          verifiedAt: confirmed.session.confirmedAt,
          pdfUrl: dispatchResult?.pdfUrl,
          pdfFilename: dispatchResult?.pdfFilename,
          dispatchStatus: dispatchResult,
        });
      }

      // 3. MANUAL UPI UTR / RAZORPAY.ME CHECK
      const cleanPaymentId = razorpay_payment_id?.trim() || "";
      const isUpiIntentMode = mode === "upi_intent" && Boolean(getMerchantUpiVpa());

      if (isUpiIntentMode) {
        if (!isValidUpiUtrOrPaymentId(cleanPaymentId)) {
          return res.status(400).json({
            verified: false,
            gatewayConfirmed: false,
            error:
              "Please complete your exact-amount UPI payment and enter a valid 10-28 character UPI UTR / Reference Number.",
          });
        }

        // If user entered a Razorpay pay_... ID AND API keys are configured, verify via Razorpay API
        if (configured && keyId && keySecret && isValidRazorpayPaymentId(cleanPaymentId)) {
          const minCreatedSec = Math.floor((session.createdAtMs - 120_000) / 1000);
          const apiCheck = await verifyOrCapturePaymentWithRazorpayApi({
            paymentId: cleanPaymentId,
            expectedOrderId: orderId,
            requireOrderMatch: false,
            expectedAmountInPaise: session.amountInPaise,
            expectedCurrency: session.currency,
            minCreatedAtSec: minCreatedSec,
            keyId,
            keySecret,
          });
          if (!apiCheck.ok) {
            return res.status(400).json({
              verified: false,
              gatewayConfirmed: false,
              error: apiCheck.error || "Razorpay could not verify that payment ID.",
            });
          }

          const verifiedSig = crypto
            .createHmac("sha256", keySecret)
            .update(`${orderId}|${cleanPaymentId}`)
            .digest("hex");

          const confirmed = await confirmGatewayPaymentTransactional({
            razorpayOrderId: orderId,
            paymentId: cleanPaymentId,
            signature: verifiedSig,
            verificationSource: "razorpay_me_gateway_api",
            baseUrl,
            razorpayHandle,
          });
          const dispatchResult =
            confirmed.dispatchResult ||
            (await processOutboxJobForOrder(confirmed.session.localOrderId, baseUrl)) ||
            undefined;

          return res.json({
            verified: true,
            gatewayConfirmed: true,
            verificationStatus: "verified",
            verificationSource: "razorpay_me_gateway_api",
            mode,
            paymentChannel,
            razorpayMeUrl: confirmed.session.paymentLinkUrl || razorpayMeUrl,
            localOrderId: confirmed.session.localOrderId,
            billNumber: confirmed.session.billNumber,
            razorpay_order_id: orderId,
            razorpay_payment_id: cleanPaymentId,
            razorpay_signature: verifiedSig,
            verifiedAt: confirmed.session.confirmedAt,
            pdfUrl: dispatchResult?.pdfUrl,
            pdfFilename: dispatchResult?.pdfFilename,
            dispatchStatus: dispatchResult,
          });
        }

        // Manual UPI UTR submitted: NEVER mark as paid/verified! Record as pending merchant verification.
        const pool = await ensurePgSchema();
        await pool.query(
          `UPDATE payment_sessions
           SET verification_status = 'pending_merchant_verification',
               submitted_reference = $1,
               verification_source = 'upi_utr_pending_verification',
               base_url = COALESCE($2, base_url),
               updated_at = NOW()
           WHERE order_id = $3 AND gateway_confirmed = FALSE`,
          [cleanPaymentId, baseUrl || null, orderId]
        );

        return res.json({
          verified: false,
          gatewayConfirmed: false,
          pendingVerification: true,
          verificationStatus: "pending_verification",
          verificationSource: "upi_utr_pending_verification",
          submittedReference: cleanPaymentId,
          mode,
          paymentChannel,
          razorpayMeUrl: session.paymentLinkUrl || razorpayMeUrl,
          localOrderId: session.localOrderId,
          billNumber: session.billNumber,
          razorpay_order_id: orderId,
          message:
            "UPI UTR reference recorded for merchant verification. Order will be marked Paid once verified.",
        });
      }

      // 4. RAZORPAY.ME MODE: strictly requires valid Razorpay Payment ID verified via Razorpay API
      if (!isValidRazorpayPaymentId(cleanPaymentId)) {
        return res.status(400).json({
          verified: false,
          gatewayConfirmed: false,
          error:
            "Payment is not yet confirmed by Razorpay. Please complete your payment on Razorpay and enter your valid Razorpay Payment ID (e.g. pay_Q7xYz123AbCdEf) shown on the confirmation screen.",
        });
      }

      if (!configured || !keyId || !keySecret) {
        return res.status(401).json({
          verified: false,
          gatewayConfirmed: false,
          error:
            "Cannot independently verify Razorpay Payment ID because RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET are not configured on the server.",
        });
      }

      const minCreatedSec = Math.floor((session.createdAtMs - 120_000) / 1000);
      const apiCheck = await verifyOrCapturePaymentWithRazorpayApi({
        paymentId: cleanPaymentId,
        expectedOrderId: orderId,
        requireOrderMatch: false,
        expectedAmountInPaise: session.amountInPaise,
        expectedCurrency: session.currency,
        minCreatedAtSec: minCreatedSec,
        keyId,
        keySecret,
      });
      if (!apiCheck.ok) {
        return res.status(400).json({
          verified: false,
          gatewayConfirmed: false,
          error:
            apiCheck.error ||
            "Razorpay Gateway has not confirmed this payment ID as captured yet.",
        });
      }

      const finalSig = crypto
        .createHmac("sha256", keySecret)
        .update(`${orderId}|${cleanPaymentId}`)
        .digest("hex");

      const confirmed = await confirmGatewayPaymentTransactional({
        razorpayOrderId: orderId,
        paymentId: cleanPaymentId,
        signature: finalSig,
        verificationSource: "razorpay_me_gateway_api",
        baseUrl,
        razorpayHandle,
      });

      const dispatchResult =
        confirmed.dispatchResult ||
        (await processOutboxJobForOrder(confirmed.session.localOrderId, baseUrl)) ||
        undefined;

      return res.json({
        verified: true,
        gatewayConfirmed: true,
        verificationStatus: "verified",
        verificationSource: "razorpay_me_gateway_api",
        mode,
        paymentChannel,
        razorpayMeUrl: confirmed.session.paymentLinkUrl || razorpayMeUrl,
        localOrderId: confirmed.session.localOrderId,
        billNumber: confirmed.session.billNumber,
        razorpay_order_id: orderId,
        razorpay_payment_id: cleanPaymentId,
        razorpay_signature: finalSig,
        verifiedAt: confirmed.session.confirmedAt,
        pdfUrl: dispatchResult?.pdfUrl,
        pdfFilename: dispatchResult?.pdfFilename,
        dispatchStatus: dispatchResult,
      });
    } catch (err: any) {
      if (err instanceof InsufficientStockError || err instanceof PaymentConflictError) {
        return res.status(err.statusCode).json({
          verified: false,
          gatewayConfirmed: false,
          error: err.message,
        });
      }
      console.error("Verify Razorpay payment error:", err);
      return res.status(500).json({
        verified: false,
        gatewayConfirmed: false,
        error: err?.message || "Failed to verify Razorpay payment.",
      });
    }
  });
}
