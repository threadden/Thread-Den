import assert from "node:assert/strict";
import crypto from "node:crypto";
import https from "node:https";
import { EventEmitter } from "node:events";
import express from "express";
import type { AddressInfo } from "node:net";

// Configure test environment before importing application modules
process.env.SESSION_SECRET = "test-persistent-secret-32bytes-minimum-key!!";
process.env.PGHOST = "localhost";
process.env.PGPORT = "5432";
process.env.PGDATABASE = "postgres";
process.env.PGUSER = "postgres";
process.env.PGPASSWORD = "postgres";
process.env.PGSSL = "disable";
process.env.TRUST_PROXY_HOPS = "1";
process.env.GUEST_OTP_VERIFY_ORDER_MAX_ATTEMPTS = "10";
process.env.GUEST_OTP_VERIFY_ORDER_WINDOW_SECONDS = "900";
process.env.RESEND_API_KEY = "re_test_key_secret_token";
process.env.RESEND_FROM = "Thread Den <noreply@threadden.test>";
process.env.RAZORPAY_KEY_ID = "rzp_test_12345";
process.env.RAZORPAY_KEY_SECRET = "rzp_secret_12345";
process.env.RAZORPAY_WEBHOOK_SECRET = "rzp_webhook_secret_12345";

interface SentEmailRecord {
  to: string[];
  subject: string;
  text: string;
  html: string;
}

const sentEmails: SentEmailRecord[] = [];
let emailProviderMode: "ok" | "http_error" | "network_throw" = "ok";

// Mock Razorpay SDK Node HTTPS calls cleanly
const origHttpsRequest = https.request;
(https as any).request = function mockedHttpsRequest(options: any, cb?: any) {
  const host =
    typeof options === "string"
      ? new URL(options).hostname
      : options?.hostname || options?.host || "";
  if (String(host).includes("api.razorpay.com")) {
    const pathStr =
      typeof options === "string" ? new URL(options).pathname : options?.path || "";
    const reqStream = new EventEmitter() as any;
    const bodyChunks: Buffer[] = [];
    reqStream.write = (chunk: any) => {
      bodyChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return true;
    };
    reqStream.setTimeout = () => reqStream;
    reqStream.abort = () => {};
    reqStream.destroy = () => {};
    reqStream.end = (chunk?: any) => {
      if (chunk) bodyChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      const rawBody = Buffer.concat(bodyChunks).toString("utf8");
      const parsed = rawBody ? JSON.parse(rawBody) : {};

      let respPayload: any = {};
      if (
        pathStr.includes("/orders") &&
        (!options?.method || options.method.toUpperCase() === "POST")
      ) {
        respPayload = {
          id: `order_rzp_${crypto.randomBytes(5).toString("hex")}`,
          entity: "order",
          amount: Number(parsed.amount || 139900),
          currency: parsed.currency || "INR",
          receipt: parsed.receipt || "rcpt",
          status: "created",
        };
      } else if (pathStr.includes("/payment_links")) {
        respPayload = {
          id: `plink_${crypto.randomBytes(5).toString("hex")}`,
          short_url: "https://rzp.io/i/mockplink",
          status: "created",
        };
      } else if (pathStr.includes("/payments/")) {
        respPayload = {
          id: pathStr.split("/").pop(),
          entity: "payment",
          amount: 139900,
          currency: "INR",
          status: "captured",
        };
      }

      const resStream = new EventEmitter() as any;
      resStream.statusCode = 200;
      resStream.headers = { "content-type": "application/json" };
      resStream.pipe = () => resStream;
      resStream.setEncoding = () => {};

      process.nextTick(() => {
        if (typeof cb === "function") cb(resStream);
        reqStream.emit("response", resStream);
        resStream.emit("data", Buffer.from(JSON.stringify(respPayload)));
        resStream.emit("end");
      });
      return reqStream;
    };
    return reqStream;
  }
  return origHttpsRequest.apply(https, arguments as any);
};

// Intercept Resend REST API fetch calls
const originalFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url =
    typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : input.url;

  if (url.startsWith("https://api.resend.com/emails")) {
    if (emailProviderMode === "network_throw") {
      throw new Error("Simulated ECONNRESET from re_test_key_secret_token provider");
    }
    if (emailProviderMode === "http_error") {
      return new Response(
        JSON.stringify({ message: "Upstream SMTP/Resend 503 outage (secret_ref)" }),
        { status: 503, headers: { "Content-Type": "application/json" } }
      );
    }
    const body = JSON.parse(String(init?.body || "{}"));
    sentEmails.push({
      to: body.to || [],
      subject: body.subject || "",
      text: body.text || "",
      html: body.html || "",
    });
    return new Response(
      JSON.stringify({ id: `email_${crypto.randomBytes(6).toString("hex")}` }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }

  return originalFetch(input as any, init);
}) as typeof fetch;

// ============================================================================
// Transactional In-Memory PostgreSQL Pool Simulation
// ============================================================================
interface MemState {
  products: Map<string, any>;
  orders: Map<string, any>;
  users: Map<string, any>;
  payment_sessions: Map<string, any>;
  guest_order_tokens: Map<string, any>;
  guest_recovery_otps: Map<string, any>;
  rate_limits: Map<string, any>;
  fulfillment_outbox: Map<string, any>;
  fulfillment_deliveries: Map<string, any>;
  unreconciled_payments: Map<string, any>;
}

function cloneState(s: MemState): MemState {
  return {
    products: new Map(Array.from(s.products.entries()).map(([k, v]) => [k, structuredClone(v)])),
    orders: new Map(Array.from(s.orders.entries()).map(([k, v]) => [k, structuredClone(v)])),
    users: new Map(Array.from(s.users.entries()).map(([k, v]) => [k, structuredClone(v)])),
    payment_sessions: new Map(
      Array.from(s.payment_sessions.entries()).map(([k, v]) => [k, structuredClone(v)])
    ),
    guest_order_tokens: new Map(
      Array.from(s.guest_order_tokens.entries()).map(([k, v]) => [k, structuredClone(v)])
    ),
    guest_recovery_otps: new Map(
      Array.from(s.guest_recovery_otps.entries()).map(([k, v]) => [k, structuredClone(v)])
    ),
    rate_limits: new Map(
      Array.from(s.rate_limits.entries()).map(([k, v]) => [k, structuredClone(v)])
    ),
    fulfillment_outbox: new Map(
      Array.from(s.fulfillment_outbox.entries()).map(([k, v]) => [k, structuredClone(v)])
    ),
    fulfillment_deliveries: new Map(
      Array.from(s.fulfillment_deliveries.entries()).map(([k, v]) => [k, structuredClone(v)])
    ),
    unreconciled_payments: new Map(
      Array.from(s.unreconciled_payments.entries()).map(([k, v]) => [k, structuredClone(v)])
    ),
  };
}

function createSharedMockPool() {
  let state: MemState = {
    products: new Map(),
    orders: new Map(),
    users: new Map(),
    payment_sessions: new Map(),
    guest_order_tokens: new Map(),
    guest_recovery_otps: new Map(),
    rate_limits: new Map(),
    fulfillment_outbox: new Map(),
    fulfillment_deliveries: new Map(),
    unreconciled_payments: new Map(),
  };

  let rateLimitFaultMode: "none" | "throw" | "empty_rows" = "none";

  state.products.set("prod-tee-1", {
    id: "prod-tee-1",
    name: "Heavyweight Boxy Tee",
    description: "280 GSM cotton tee",
    base_price: 999,
    price: 1299,
    collection: "men",
    category: "tshirts",
    images: ["https://example.com/tee.jpg"],
    colors: [{ name: "Black", hex: "#111111" }],
    sizes: ["S", "M", "L", "XL"],
    is_available: true,
    stock_count: 20,
  });

  state.users.set("usr-registered-1", {
    id: "usr-registered-1",
    name: "Registered Buyer",
    email: "registered@threadden.test",
    normalized_email: "registered@threadden.test",
    phone: "+91 9876543210",
    normalized_phone: "919876543210",
    password_hash: "$2b$12$placeholder",
    created_at: new Date().toISOString(),
  });

  state.orders.set("ORD-REGUSER1", {
    id: "ORD-REGUSER1",
    user_id: "usr-registered-1",
    customer_name: "Registered Buyer",
    customer_phone: "9876543210",
    customer_email: "registered@threadden.test",
    customer_address: "Mumbai",
    delivery_method: "delivery",
    items: [
      {
        productId: "prod-tee-1",
        productName: "Heavyweight Boxy Tee",
        size: "M",
        color: "Black",
        price: 1299,
        quantity: 1,
      },
    ],
    total_amount: 1299,
    status: "pending",
    created_at: new Date().toISOString(),
    payment_method: "Cash on Delivery",
    payment_channel: "cod",
    payment_status: "unpaid",
    is_guest: false,
    idempotency_key: "reg-idem-key-12345678",
    stock_deducted: true,
  });

  function runSql(db: MemState, rawSql: string, params: any[] = []): { rows: any[] } {
    const sql = rawSql.replace(/\s+/g, " ").trim();

    if (
      sql.startsWith("CREATE TABLE") ||
      sql.startsWith("ALTER TABLE") ||
      sql.startsWith("CREATE INDEX") ||
      sql.startsWith("CREATE UNIQUE INDEX") ||
      sql === "BEGIN" ||
      sql === "COMMIT" ||
      sql === "ROLLBACK"
    ) {
      return { rows: [] };
    }

    if (sql.includes("INSERT INTO rate_limits")) {
      if (rateLimitFaultMode === "throw") {
        throw new Error("Simulated PostgreSQL connection lost on rate_limits table");
      }
      if (rateLimitFaultMode === "empty_rows") {
        return { rows: [] };
      }
      const [rateKey, windowSeconds] = params;
      const nowMs = Date.now();
      const existing = db.rate_limits.get(rateKey);
      if (!existing || new Date(existing.expires_at).getTime() <= nowMs) {
        const expiresAt = new Date(nowMs + Number(windowSeconds) * 1000).toISOString();
        const entry = {
          rate_key: rateKey,
          attempts: 1,
          window_start: new Date(nowMs).toISOString(),
          expires_at: expiresAt,
          updated_at: new Date(nowMs).toISOString(),
        };
        db.rate_limits.set(rateKey, entry);
        return { rows: [{ attempts: 1, retry_after_seconds: Number(windowSeconds) }] };
      } else {
        existing.attempts += 1;
        existing.updated_at = new Date(nowMs).toISOString();
        const retrySec = Math.max(
          1,
          Math.ceil((new Date(existing.expires_at).getTime() - nowMs) / 1000)
        );
        return { rows: [{ attempts: existing.attempts, retry_after_seconds: retrySec }] };
      }
    }

    if (sql.includes("DELETE FROM rate_limits")) {
      return { rows: [] };
    }

    if (sql.includes("FROM orders WHERE idempotency_key = $1")) {
      const [idemp, rzpOrderId, rzpPayId] = params;
      const found = Array.from(db.orders.values()).find(
        (o) =>
          o.idempotency_key === idemp ||
          (rzpOrderId && o.razorpay_order_id === rzpOrderId) ||
          (rzpPayId && o.razorpay_payment_id === rzpPayId)
      );
      return { rows: found ? [structuredClone(found)] : [] };
    }

    if (sql.includes("FROM products WHERE id = $1")) {
      const [id] = params;
      const p = db.products.get(id);
      return { rows: p ? [structuredClone(p)] : [] };
    }

    if (sql.startsWith("UPDATE products SET stock_count = GREATEST(0, stock_count - $1)")) {
      const [qty, productId] = params;
      const p = db.products.get(productId);
      if (!p) return { rows: [] };
      p.stock_count = Math.max(0, p.stock_count - Number(qty));
      p.is_available = p.stock_count > 0;
      return { rows: [{ id: p.id, stock_count: p.stock_count }] };
    }

    if (sql.includes("INSERT INTO payment_sessions")) {
      const [
        orderId,
        localOrderId,
        userId,
        guestTokenHash,
        billNumber,
        amount,
        amountInPaise,
        currency,
        currencySymbol,
        brandName,
        paymentChannel,
        deliveryMethod,
        customerJson,
        itemsJson,
        razorpayMeUrl,
        paymentLinkId,
        paymentLinkUrl,
        upiIntentUrl,
        autoAmountMode,
        baseUrl,
      ] = params;
      const existing = db.payment_sessions.get(orderId) || {};
      const row = {
        ...existing,
        order_id: orderId,
        local_order_id: localOrderId,
        user_id: userId,
        guest_token_hash: guestTokenHash,
        bill_number: billNumber,
        amount: Number(amount),
        amount_in_paise: Number(amountInPaise),
        currency,
        currency_symbol: currencySymbol,
        brand_name: brandName,
        payment_channel: paymentChannel,
        delivery_method: deliveryMethod,
        customer_json: typeof customerJson === "string" ? JSON.parse(customerJson) : customerJson,
        items_json: typeof itemsJson === "string" ? JSON.parse(itemsJson) : itemsJson,
        razorpay_me_url: razorpayMeUrl,
        payment_link_id: paymentLinkId,
        payment_link_url: paymentLinkUrl,
        upi_intent_url: upiIntentUrl,
        auto_amount_mode: autoAmountMode,
        gateway_confirmed: existing.gateway_confirmed ?? false,
        verification_status: existing.verification_status ?? "pending",
        submitted_reference: existing.submitted_reference ?? null,
        razorpay_payment_id: existing.razorpay_payment_id ?? null,
        razorpay_signature: existing.razorpay_signature ?? null,
        verification_source: existing.verification_source ?? null,
        confirmed_at: existing.confirmed_at ?? null,
        base_url: baseUrl,
      };
      db.payment_sessions.set(orderId, row);
      return { rows: [structuredClone(row)] };
    }

    if (sql.includes("SELECT * FROM payment_sessions WHERE order_id = $1")) {
      const [orderId] = params;
      const s = db.payment_sessions.get(orderId);
      return { rows: s ? [structuredClone(s)] : [] };
    }

    if (sql.includes("SELECT * FROM payment_sessions WHERE payment_link_id = $1")) {
      const [linkId] = params;
      const s = Array.from(db.payment_sessions.values()).find(
        (x) => x.payment_link_id === linkId
      );
      return { rows: s ? [structuredClone(s)] : [] };
    }

    if (
      sql.includes(
        "SELECT order_id FROM payment_sessions WHERE razorpay_payment_id = $1 AND order_id <> $2"
      )
    ) {
      const [pid, orderId] = params;
      const s = Array.from(db.payment_sessions.values()).find(
        (x) => x.razorpay_payment_id === pid && x.gateway_confirmed && x.order_id !== orderId
      );
      return { rows: s ? [structuredClone(s)] : [] };
    }

    if (sql.includes("SELECT * FROM payment_sessions WHERE razorpay_payment_id = $1")) {
      const [pid] = params;
      const s = Array.from(db.payment_sessions.values()).find(
        (x) => x.razorpay_payment_id === pid
      );
      return { rows: s ? [structuredClone(s)] : [] };
    }

    if (sql.startsWith("UPDATE payment_sessions SET gateway_confirmed = TRUE")) {
      const [pid, sig, src, confirmedAt, baseUrl, orderId] = params;
      const s = db.payment_sessions.get(orderId);
      if (!s) return { rows: [] };
      s.gateway_confirmed = true;
      s.verification_status = "verified";
      s.razorpay_payment_id = pid;
      if (sig) s.razorpay_signature = sig;
      s.verification_source = src;
      s.confirmed_at = confirmedAt;
      if (baseUrl) s.base_url = baseUrl;
      return { rows: [structuredClone(s)] };
    }

    if (sql.startsWith("UPDATE payment_sessions SET guest_token_hash = $1")) {
      const [hash, rzpOrderId] = params;
      const s = db.payment_sessions.get(rzpOrderId);
      if (s && !s.user_id) s.guest_token_hash = hash;
      return { rows: [] };
    }

    if (sql.includes("FROM orders o LEFT JOIN guest_order_tokens t ON t.order_id = o.id")) {
      const [val] = params;
      const o = sql.includes("WHERE o.id = $1")
        ? db.orders.get(val)
        : Array.from(db.orders.values()).find((x) => x.idempotency_key === val);
      if (!o) return { rows: [] };
      const t = db.guest_order_tokens.get(o.id);
      return {
        rows: [
          {
            ...structuredClone(o),
            guest_token_id: t?.id ?? null,
            guest_token_hash: t?.token_hash ?? null,
            guest_token_expires_at: t?.expires_at ?? null,
            guest_token_revoked_at: t?.revoked_at ?? null,
          },
        ],
      };
    }

    if (sql.includes("SELECT * FROM orders WHERE id = $1 OR razorpay_order_id = $2")) {
      const [id, rzpOrderId] = params;
      const o = Array.from(db.orders.values()).find(
        (x) => x.id === id || (rzpOrderId && x.razorpay_order_id === rzpOrderId)
      );
      return { rows: o ? [structuredClone(o)] : [] };
    }

    if (sql.includes("SELECT * FROM orders WHERE razorpay_order_id = $1 OR id = $1")) {
      const [id] = params;
      const o = Array.from(db.orders.values()).find(
        (x) => x.razorpay_order_id === id || x.id === id
      );
      return { rows: o ? [structuredClone(o)] : [] };
    }

    if (sql.includes("SELECT * FROM orders WHERE id = $1")) {
      const [id] = params;
      const o = db.orders.get(id);
      return { rows: o ? [structuredClone(o)] : [] };
    }

    if (sql.startsWith("UPDATE orders SET idempotency_key = $1 WHERE id = $2")) {
      const [idemp, id] = params;
      const o = db.orders.get(id);
      if (o) o.idempotency_key = idemp;
      return { rows: o ? [structuredClone(o)] : [] };
    }

    if (sql.startsWith("INSERT INTO orders") && sql.includes("idempotency_key")) {
      const [
        id,
        idempotencyKey,
        customerName,
        customerPhone,
        customerEmail,
        customerAddress,
        deliveryMethod,
        itemsJson,
        totalAmount,
        status,
        createdAt,
        paymentMethod,
        paymentChannel,
        paymentStatus,
        transactionId,
        billNumber,
        razorpayOrderId,
        razorpayPaymentId,
        razorpaySignature,
        razorpayMeUrl,
        gatewayConfirmedAt,
      ] = params;
      const row = {
        id,
        user_id: null,
        customer_name: customerName,
        customer_phone: customerPhone,
        customer_email: customerEmail,
        customer_address: customerAddress,
        delivery_method: deliveryMethod,
        items: typeof itemsJson === "string" ? JSON.parse(itemsJson) : itemsJson,
        total_amount: Number(totalAmount),
        status,
        created_at: createdAt,
        payment_method: paymentMethod,
        payment_channel: paymentChannel,
        payment_status: paymentStatus,
        transaction_id: transactionId,
        bill_number: billNumber,
        razorpay_order_id: razorpayOrderId,
        razorpay_payment_id: razorpayPaymentId,
        razorpay_signature: razorpaySignature,
        razorpay_me_url: razorpayMeUrl,
        gateway_confirmed_at: gatewayConfirmedAt,
        is_guest: true,
        idempotency_key: idempotencyKey,
        stock_deducted: true,
        dispatch_status: null,
      };
      db.orders.set(id, row);
      return { rows: [structuredClone(row)] };
    }

    if (sql.startsWith("INSERT INTO orders")) {
      const [
        id,
        userId,
        isGuest,
        customerName,
        customerPhone,
        customerEmail,
        customerAddress,
        deliveryMethod,
        itemsJson,
        totalAmount,
        status,
        createdAt,
        paymentMethod,
        paymentChannel,
        paymentStatus,
        transactionId,
        billNumber,
        razorpayOrderId,
        razorpayPaymentId,
        razorpaySignature,
        razorpayMeUrl,
        gatewayConfirmedAt,
      ] = params;
      const row = {
        id,
        user_id: userId,
        customer_name: customerName,
        customer_phone: customerPhone,
        customer_email: customerEmail,
        customer_address: customerAddress,
        delivery_method: deliveryMethod,
        items: typeof itemsJson === "string" ? JSON.parse(itemsJson) : itemsJson,
        total_amount: Number(totalAmount),
        status,
        created_at: createdAt,
        payment_method: paymentMethod,
        payment_channel: paymentChannel,
        payment_status: paymentStatus,
        transaction_id: transactionId,
        bill_number: billNumber,
        razorpay_order_id: razorpayOrderId,
        razorpay_payment_id: razorpayPaymentId,
        razorpay_signature: razorpaySignature,
        razorpay_me_url: razorpayMeUrl,
        gateway_confirmed_at: gatewayConfirmedAt,
        is_guest: Boolean(isGuest),
        idempotency_key: null,
        stock_deducted: true,
        dispatch_status: null,
      };
      db.orders.set(id, row);
      return { rows: [structuredClone(row)] };
    }

    if (sql.includes("INSERT INTO guest_order_tokens")) {
      const [id, orderId, tokenHash, ttlDays] = params;
      const row = {
        id,
        order_id: orderId,
        token_hash: tokenHash,
        expires_at: new Date(Date.now() + Number(ttlDays || 30) * 86400_000).toISOString(),
        revoked_at: null,
        last_used_at: null,
        created_ts: new Date().toISOString(),
      };
      db.guest_order_tokens.set(orderId, row);
      return { rows: [structuredClone(row)] };
    }

    if (
      sql.includes(
        "SELECT id, token_hash, revoked_at, expires_at FROM guest_order_tokens WHERE order_id = $1"
      )
    ) {
      const [orderId] = params;
      const t = db.guest_order_tokens.get(orderId);
      return { rows: t ? [structuredClone(t)] : [] };
    }

    if (sql.startsWith("UPDATE guest_order_tokens SET token_hash = $1, last_used_at = NOW()")) {
      const [rotatedHash, tokId, orderId] = params;
      const t = db.guest_order_tokens.get(orderId);
      if (
        !t ||
        t.id !== tokId ||
        t.revoked_at ||
        new Date(t.expires_at).getTime() <= Date.now()
      ) {
        return { rows: [] };
      }
      t.token_hash = rotatedHash;
      t.last_used_at = new Date().toISOString();
      return { rows: [{ id: t.id, expires_at: t.expires_at }] };
    }

    if (sql.startsWith("UPDATE guest_order_tokens SET last_used_at = NOW()")) {
      return { rows: [] };
    }

    if (sql.includes("FROM guest_recovery_otps WHERE order_id = $1")) {
      const [orderId] = params;
      const r = db.guest_recovery_otps.get(orderId);
      return { rows: r ? [structuredClone(r)] : [] };
    }

    if (sql.includes("INSERT INTO guest_recovery_otps")) {
      const [id, orderId, otpHash, ttlMin, maxAttempts] = params;
      const now = Date.now();
      const row = {
        id,
        order_id: orderId,
        otp_hash: otpHash,
        expires_at: new Date(now + Number(ttlMin) * 60_000).toISOString(),
        attempts: 0,
        max_attempts: Number(maxAttempts),
        last_sent_at: new Date(now).toISOString(),
        used_at: null,
        created_ts: new Date(now).toISOString(),
      };
      db.guest_recovery_otps.set(orderId, row);
      return { rows: [structuredClone(row)] };
    }

    if (sql.startsWith("UPDATE guest_recovery_otps SET attempts = $1")) {
      const [nextAttempts, lockChallenge, otpId] = params;
      for (const row of db.guest_recovery_otps.values()) {
        if (row.id === otpId) {
          row.attempts = Number(nextAttempts);
          if (lockChallenge) row.used_at = new Date().toISOString();
          return { rows: [structuredClone(row)] };
        }
      }
      return { rows: [] };
    }

    if (sql.startsWith("UPDATE guest_recovery_otps SET used_at = NOW(), attempts = attempts + 1")) {
      const [otpId, orderId] = params;
      const row = db.guest_recovery_otps.get(orderId);
      if (
        !row ||
        row.id !== otpId ||
        row.used_at ||
        new Date(row.expires_at).getTime() <= Date.now() ||
        row.attempts >= row.max_attempts
      ) {
        return { rows: [] };
      }
      row.used_at = new Date().toISOString();
      row.attempts += 1;
      return { rows: [{ id: row.id }] };
    }

    if (sql.includes("INSERT INTO fulfillment_outbox")) {
      const [id, orderId, eventType, payloadJson] = params;
      if (!db.fulfillment_outbox.has(orderId)) {
        db.fulfillment_outbox.set(orderId, {
          id,
          order_id: orderId,
          event_type: eventType,
          status: "pending",
          attempts: 0,
          max_attempts: 5,
          payload_json: typeof payloadJson === "string" ? JSON.parse(payloadJson) : payloadJson,
        });
      }
      return { rows: [{ id }] };
    }

    if (sql.includes("FROM fulfillment_outbox WHERE order_id = $1")) {
      const [orderId] = params;
      const j = db.fulfillment_outbox.get(orderId);
      return { rows: j ? [structuredClone(j)] : [] };
    }

    return { rows: [] };
  }

  let txQueue = Promise.resolve();

  const poolMock: any = {
    __state: () => state,
    __setRateLimitFault: (mode: "none" | "throw" | "empty_rows") => {
      rateLimitFaultMode = mode;
    },
    query: async (sql: string, params?: any[]) => runSql(state, sql, params || []),
    connect: async () => {
      let releaseFn: () => void = () => {};
      const acquired = new Promise<void>((res) => {
        txQueue = txQueue.then(
          () =>
            new Promise<void>((done) => {
              releaseFn = done;
              res();
            })
        );
      });
      await acquired;

      let workingState = state;
      let inTx = false;
      let released = false;

      return {
        query: async (sql: string, params?: any[]) => {
          const clean = sql.trim().toUpperCase();
          if (clean === "BEGIN") {
            inTx = true;
            workingState = cloneState(state);
            return { rows: [] };
          }
          if (clean === "COMMIT") {
            if (inTx) {
              state = workingState;
              inTx = false;
            }
            return { rows: [] };
          }
          if (clean === "ROLLBACK") {
            inTx = false;
            workingState = state;
            return { rows: [] };
          }
          return runSql(inTx ? workingState : state, sql, params || []);
        },
        release: () => {
          if (!released) {
            released = true;
            releaseFn();
          }
        },
      };
    },
    on: () => {},
    end: async () => {},
  };

  return poolMock;
}

async function main() {
  const sharedPool = createSharedMockPool();
  (globalThis as any).__tdPgPool = sharedPool;
  (globalThis as any).__tdPgPoolKey = JSON.stringify([
    "localhost",
    5432,
    "postgres",
    "postgres",
    false,
  ]);
  (globalThis as any).__tdPgSchemaPromise = Promise.resolve();

  const pgDb = await import("../pgDb");
  const { registerDbRoutes } = await import("../dbRoutes");
  const { registerRazorpayRoutes } = await import("../razorpayRoutes");

  // --------------------------------------------------------------------------
  // TEST 1: Trusted Proxy Hop Validation
  // --------------------------------------------------------------------------
  console.log("1. Verifying TRUST_PROXY_HOPS strict validation & spoofing resistance...");
  assert.equal(pgDb.resolveTrustProxyHops(undefined), 1);
  assert.equal(pgDb.resolveTrustProxyHops(""), 1);
  assert.equal(pgDb.resolveTrustProxyHops("0"), 0);
  assert.equal(pgDb.resolveTrustProxyHops("2"), 2);
  for (const invalidVal of ["true", "false", "all", "-1", "1.5", "10", "abc"]) {
    assert.throws(
      () => pgDb.resolveTrustProxyHops(invalidVal),
      /Invalid TRUST_PROXY_HOPS/,
      `Should reject invalid TRUST_PROXY_HOPS="${invalidVal}"`
    );
  }

  // Boot two independent Express instances sharing the same PostgreSQL pool
  const buildInstance = () => {
    const app = express();
    app.set("trust proxy", pgDb.resolveTrustProxyHops(process.env.TRUST_PROXY_HOPS));
    app.use(
      express.json({
        verify: (req: any, _res, buf) => {
          req.rawBody = buf;
        },
      })
    );
    registerDbRoutes(app);
    registerRazorpayRoutes(app);
    return app;
  };

  const serverA = buildInstance().listen(0);
  const serverB = buildInstance().listen(0);
  const baseA = `http://127.0.0.1:${(serverA.address() as AddressInfo).port}`;
  const baseB = `http://127.0.0.1:${(serverB.address() as AddressInfo).port}`;

  const extractCookie = (res: Response): string => {
    const setCookies = res.headers.getSetCookie?.() || [];
    for (const c of setCookies) {
      if (c.startsWith("td_guest_access=")) {
        assert.ok(c.includes("HttpOnly"), "td_guest_access cookie must be HttpOnly");
        return c.split(";")[0];
      }
    }
    return "";
  };

  const createGuestOrder = async (
    suffix: string,
    email: string,
    phone: string,
    qty = 1
  ): Promise<{ orderId: string; idempotencyKey: string; cookie: string }> => {
    const idempotencyKey = `guest_reg_${suffix}_${crypto.randomBytes(4).toString("hex")}`;
    const res = await originalFetch(`${baseA}/api/db/guest-orders`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        idempotencyKey,
        customerName: `Guest ${suffix}`,
        customerPhone: phone,
        customerEmail: email,
        customerAddress: "12 MG Road, Bengaluru",
        deliveryMethod: "delivery",
        paymentChannel: "cod",
        items: [
          {
            productId: "prod-tee-1",
            productName: "Heavyweight Boxy Tee",
            size: "M",
            color: "Black",
            price: 1299,
            quantity: qty,
          },
        ],
      }),
    });
    assert.equal(res.status, 201);
    const json = await res.json();
    assert.equal("guestOrderToken" in json, false, "Must never return raw guestOrderToken");
    const cookie = extractCookie(res);
    assert.ok(cookie, "Encrypted HttpOnly cookie must be returned");
    return { orderId: json.order.id, idempotencyKey, cookie };
  };

  try {
    // ------------------------------------------------------------------------
    // TEST 2: COD, Duplicate Check, Session Restore, Razorpay & Webhook
    // ------------------------------------------------------------------------
    console.log("2. Testing COD, duplicate guard, cookie restoration, Razorpay & webhooks...");
    const order1 = await createGuestOrder("core", "asha@example.com", "+91 9988776655", 2);
    assert.equal(sharedPool.__state().products.get("prod-tee-1").stock_count, 18);

    const dupNoCookie = await originalFetch(`${baseB}/api/db/guest-orders`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        idempotencyKey: order1.idempotencyKey,
        customerName: "Guest core",
        customerPhone: "+91 9988776655",
        customerEmail: "asha@example.com",
        customerAddress: "12 MG Road, Bengaluru",
        deliveryMethod: "delivery",
        paymentChannel: "cod",
        items: [{ productId: "prod-tee-1", size: "M", color: "Black", quantity: 2 }],
      }),
    });
    assert.equal(dupNoCookie.status, 401);
    const dupJson = await dupNoCookie.json();
    assert.equal(dupJson.duplicatePrevented, true);
    assert.equal("order" in dupJson, false);

    const sessionRes = await originalFetch(`${baseB}/api/db/guest-orders/session`, {
      headers: { Cookie: order1.cookie },
    });
    assert.equal(sessionRes.status, 200);
    const sessionJson = await sessionRes.json();
    assert.equal(sessionJson.orders.length, 1);
    assert.equal(sessionJson.orders[0].id, order1.orderId);

    const rzpResp = await originalFetch(`${baseA}/api/payments/razorpay/create-order`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        amount: 1399,
        currency: "INR",
        paymentChannel: "upi",
        deliveryMethod: "delivery",
        customer: {
          name: "Ravi Paid",
          email: "ravi@example.com",
          phone: "9123456789",
          address: "Pune",
        },
        items: [
          {
            productId: "prod-tee-1",
            productName: "Heavyweight Boxy Tee",
            size: "L",
            color: "Black",
            price: 1299,
            quantity: 1,
          },
        ],
      }),
    });
    assert.equal(rzpResp.status, 200);
    const rzpJson = await rzpResp.json();
    assert.equal("guestOrderToken" in rzpJson, false);
    const rzpCookie = extractCookie(rzpResp);
    assert.ok(rzpCookie);

    const webhookBody = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: "pay_reg_001",
            order_id: rzpJson.orderId,
            amount: 139900,
            currency: "INR",
            status: "captured",
          },
        },
      },
    });
    const webhookSig = crypto
      .createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET!)
      .update(webhookBody)
      .digest("hex");
    const wh1 = await originalFetch(`${baseB}/api/payments/razorpay/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-razorpay-signature": webhookSig },
      body: webhookBody,
    });
    assert.equal(wh1.status, 200);
    const wh2 = await originalFetch(`${baseA}/api/payments/razorpay/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-razorpay-signature": webhookSig },
      body: webhookBody,
    });
    assert.equal(wh2.status, 200);
    assert.equal(sharedPool.__state().products.get("prod-tee-1").stock_count, 17);

    // ------------------------------------------------------------------------
    // TEST 3: Incorrect phone/email attempts CANNOT lock customer's order cooldown
    // ------------------------------------------------------------------------
    console.log("3. Testing invalid phone/email cannot consume customer's order cooldown...");
    for (let i = 1; i <= 3; i++) {
      const attackerReq = await originalFetch(
        `${baseA}/api/db/guest-orders/recover/request-otp`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Forwarded-For": `spoof.${i}, 198.51.100.${i}`,
          },
          body: JSON.stringify({
            orderId: order1.orderId,
            email: "asha@example.com",
            phone: "9000000000", // wrong phone!
          }),
        }
      );
      assert.equal(attackerReq.status, 200);
      assert.equal(sentEmails.length, 0);
      assert.equal(sharedPool.__state().guest_recovery_otps.has(order1.orderId), false);
    }

    // Legitimate customer from their IP MUST immediately receive OTP (not blocked by attacker!)
    const legitReq = await originalFetch(`${baseB}/api/db/guest-orders/recover/request-otp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": "spoof.9, 198.51.100.200",
      },
      body: JSON.stringify({
        orderId: order1.orderId,
        email: "asha@example.com",
        phone: "9988776655",
      }),
    });
    assert.equal(legitReq.status, 200);
    assert.equal(sentEmails.length, 1);
    const otp1 = sentEmails[0].text.match(/\b(\d{6})\b/)![1];
    assert.equal(
      sentEmails[0].subject.includes(otp1),
      false,
      "Email subject must NEVER include raw OTP"
    );

    // Legitimate repeat request within 60s silently avoids duplicate email (anti-enumeration 200)
    const repeatInCooldown = await originalFetch(
      `${baseA}/api/db/guest-orders/recover/request-otp`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-For": "198.51.100.200",
        },
        body: JSON.stringify({
          orderId: order1.orderId,
          email: "asha@example.com",
          phone: "9988776655",
        }),
      }
    );
    assert.equal(repeatInCooldown.status, 200);
    assert.equal(sentEmails.length, 1, "Within cooldown must not dispatch duplicate email");

    // ------------------------------------------------------------------------
    // TEST 4: Email Provider Failure Handling & Existing OTP Preservation
    // ------------------------------------------------------------------------
    console.log("4. Testing email provider failure rollback & existing OTP preservation...");
    // 4A. Fresh order where initial email delivery fails -> immediate retry works when provider recovers
    const orderFailInit = await createGuestOrder("failinit", "fail@example.com", "9777777777", 1);
    emailProviderMode = "http_error";
    const failedSendRes = await originalFetch(
      `${baseA}/api/db/guest-orders/recover/request-otp`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.50" },
        body: JSON.stringify({
          orderId: orderFailInit.orderId,
          email: "fail@example.com",
          phone: "9777777777",
        }),
      }
    );
    assert.equal(failedSendRes.status, 200, "Must return generic 200 on email outage");
    const failedSendText = await failedSendRes.text();
    assert.equal(failedSendText.includes("secret_ref"), false, "Must never expose provider errors");
    assert.equal(failedSendText.includes("re_test_key"), false, "Must never expose credentials");
    assert.equal(
      sharedPool.__state().guest_recovery_otps.has(orderFailInit.orderId),
      false,
      "Failed email delivery must roll back OTP row so no unusable OTP is committed"
    );

    // Retry immediately after provider recovers -> must NOT be blocked by false cooldown!
    emailProviderMode = "ok";
    const retrySuccessRes = await originalFetch(
      `${baseB}/api/db/guest-orders/recover/request-otp`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.50" },
        body: JSON.stringify({
          orderId: orderFailInit.orderId,
          email: "fail@example.com",
          phone: "9777777777",
        }),
      }
    );
    assert.equal(retrySuccessRes.status, 200);
    assert.equal(sentEmails.length, 2, "Immediate retry after email failure must deliver OTP");

    // 4B. Previously delivered OTP #1 remains usable when a subsequent resend fails!
    sharedPool.__state().guest_recovery_otps.get(order1.orderId).last_sent_at = new Date(
      Date.now() - 120_000
    ).toISOString();
    emailProviderMode = "network_throw";
    const resendFailRes = await originalFetch(
      `${baseB}/api/db/guest-orders/recover/request-otp`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.201" },
        body: JSON.stringify({
          orderId: order1.orderId,
          email: "asha@example.com",
          phone: "9988776655",
        }),
      }
    );
    assert.equal(resendFailRes.status, 200);
    const resendFailText = await resendFailRes.text();
    assert.equal(resendFailText.includes("ECONNRESET"), false);
    assert.equal(resendFailText.includes("re_test_key"), false);
    emailProviderMode = "ok";

    // Previously delivered OTP #1 MUST STILL SUCCEED!
    const verifyOldOtpStillWorks = await originalFetch(
      `${baseA}/api/db/guest-orders/recover/verify-otp`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.201" },
        body: JSON.stringify({
          orderId: order1.orderId,
          email: "asha@example.com",
          phone: "9988776655",
          otp: otp1,
        }),
      }
    );
    assert.equal(
      verifyOldOtpStillWorks.status,
      200,
      "Previously delivered OTP must stay valid when resend fails"
    );
    const rotatedCookie1 = extractCookie(verifyOldOtpStillWorks);
    assert.ok(rotatedCookie1 && rotatedCookie1 !== order1.cookie);

    // Previous cookie invalidated & OTP single-use enforced
    const oldCookieRejected = await originalFetch(`${baseB}/api/db/guest-orders/${order1.orderId}`, {
      headers: { Cookie: order1.cookie },
    });
    assert.equal(oldCookieRejected.status, 403);
    const replayOtpRejected = await originalFetch(
      `${baseB}/api/db/guest-orders/recover/verify-otp`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.202" },
        body: JSON.stringify({
          orderId: order1.orderId,
          email: "asha@example.com",
          phone: "9988776655",
          otp: otp1,
        }),
      }
    );
    assert.equal(replayOtpRejected.status, 403);

    // ------------------------------------------------------------------------
    // TEST 5: OTP Expiry & 5-Attempt Exhaustion
    // ------------------------------------------------------------------------
    console.log("5. Testing OTP expiry & 5-attempt exhaustion...");
    const orderExp = await createGuestOrder("exp", "exp@example.com", "9666666666", 1);
    await originalFetch(`${baseA}/api/db/guest-orders/recover/request-otp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.60" },
      body: JSON.stringify({
        orderId: orderExp.orderId,
        email: "exp@example.com",
        phone: "9666666666",
      }),
    });
    const otpExp = sentEmails[sentEmails.length - 1].text.match(/\b(\d{6})\b/)![1];
    sharedPool.__state().guest_recovery_otps.get(orderExp.orderId).expires_at = new Date(
      Date.now() - 1000
    ).toISOString();
    const expiredRes = await originalFetch(`${baseA}/api/db/guest-orders/recover/verify-otp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.61" },
      body: JSON.stringify({
        orderId: orderExp.orderId,
        email: "exp@example.com",
        phone: "9666666666",
        otp: otpExp,
      }),
    });
    assert.equal(expiredRes.status, 403);

    // Fresh OTP for exhaustion test (5 wrong attempts lock challenge)
    sharedPool.__state().guest_recovery_otps.get(orderExp.orderId).last_sent_at = new Date(
      Date.now() - 120_000
    ).toISOString();
    await originalFetch(`${baseB}/api/db/guest-orders/recover/request-otp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.62" },
      body: JSON.stringify({
        orderId: orderExp.orderId,
        email: "exp@example.com",
        phone: "9666666666",
      }),
    });
    const otpExh = sentEmails[sentEmails.length - 1].text.match(/\b(\d{6})\b/)![1];
    const wrongExh = otpExh === "000000" ? "111111" : "000000";

    for (let i = 1; i <= 5; i++) {
      const r = await originalFetch(`${baseA}/api/db/guest-orders/recover/verify-otp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Forwarded-For": `203.0.113.${10 + i}` },
        body: JSON.stringify({
          orderId: orderExp.orderId,
          email: "exp@example.com",
          phone: "9666666666",
          otp: wrongExh,
        }),
      });
      assert.equal(r.status, 403);
    }
    // 6th attempt using real OTP fails because challenge locked at 5
    const afterLock = await originalFetch(`${baseB}/api/db/guest-orders/recover/verify-otp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "203.0.113.19" },
      body: JSON.stringify({
        orderId: orderExp.orderId,
        email: "exp@example.com",
        phone: "9666666666",
        otp: otpExh,
      }),
    });
    assert.equal(afterLock.status, 403);

    // ------------------------------------------------------------------------
    // TEST 6: Per-Order Rate Limit Across Multiple Distinct IPs + Request-OTP Never Resets It
    // ------------------------------------------------------------------------
    console.log("6. Testing per-order verification limit across 11 distinct IPs...");
    const orderMultiIp = await createGuestOrder("multiip", "multi@example.com", "9555555555", 1);
    await originalFetch(`${baseA}/api/db/guest-orders/recover/request-otp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.70" },
      body: JSON.stringify({
        orderId: orderMultiIp.orderId,
        email: "multi@example.com",
        phone: "9555555555",
      }),
    });

    // Attempts 1..10 use 10 completely different IPs + mixed case Order ID -> must count on same order key!
    for (let i = 1; i <= 10; i++) {
      const targetBase = i % 2 === 0 ? baseB : baseA;
      const useIdemp = i === 10; // Even alternating to idempotencyKey increments canonical order limit!
      const resMulti = await originalFetch(`${targetBase}/api/db/guest-orders/recover/verify-otp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-For": `9.9.9.${i}, 203.0.113.${100 + i}`,
        },
        body: JSON.stringify({
          ...(useIdemp
            ? { idempotencyKey: orderMultiIp.idempotencyKey }
            : { orderId: i % 2 === 0 ? orderMultiIp.orderId.toLowerCase() : orderMultiIp.orderId }),
          email: "multi@example.com",
          phone: "9555555555",
          otp: "999999",
        }),
      });
      assert.equal(resMulti.status, 403, `Attempt ${i} should reach verify (under order cap 10)`);
    }

    // Requesting a new OTP MUST NOT reset the per-order verification limit!
    sharedPool.__state().guest_recovery_otps.get(orderMultiIp.orderId).last_sent_at = new Date(
      Date.now() - 120_000
    ).toISOString();
    await originalFetch(`${baseA}/api/db/guest-orders/recover/request-otp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.71" },
      body: JSON.stringify({
        orderId: orderMultiIp.orderId,
        email: "multi@example.com",
        phone: "9555555555",
      }),
    });
    const newOtpAfterLimit = sentEmails[sentEmails.length - 1].text.match(/\b(\d{6})\b/)![1];

    // 11th verification attempt from brand-new IP MUST hit 429!
    const eleventhAttempt = await originalFetch(
      `${baseB}/api/db/guest-orders/recover/verify-otp`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Forwarded-For": "203.0.113.250" },
        body: JSON.stringify({
          orderId: orderMultiIp.orderId,
          email: "multi@example.com",
          phone: "9555555555",
          otp: newOtpAfterLimit,
        }),
      }
    );
    assert.equal(
      eleventhAttempt.status,
      429,
      "11th attempt from new IP must hit per-order 429 even after requesting a new OTP"
    );

    // ------------------------------------------------------------------------
    // TEST 7: Concurrent Verification Attempts Cannot Bypass Per-Order Limit or Single-Use OTP
    // ------------------------------------------------------------------------
    console.log("7. Testing concurrent verification requests & single-use concurrency...");
    const orderConc = await createGuestOrder("conc", "conc@example.com", "9444444444", 1);
    await originalFetch(`${baseA}/api/db/guest-orders/recover/request-otp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.80" },
      body: JSON.stringify({
        orderId: orderConc.orderId,
        email: "conc@example.com",
        phone: "9444444444",
      }),
    });
    const otpConc = sentEmails[sentEmails.length - 1].text.match(/\b(\d{6})\b/)![1];

    // Fire 12 concurrent verification attempts across different IPs (limit = 10)
    const concResults = await Promise.all(
      Array.from({ length: 12 }, (_, idx) => {
        const targetBase = idx % 2 === 0 ? baseA : baseB;
        return originalFetch(`${targetBase}/api/db/guest-orders/recover/verify-otp`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Forwarded-For": `203.0.113.${50 + idx}`,
          },
          body: JSON.stringify({
            orderId: orderConc.orderId,
            email: "conc@example.com",
            phone: "9444444444",
            otp: "123456" === otpConc ? "654321" : "123456",
          }),
        }).then((r) => r.status);
      })
    );
    const non429Count = concResults.filter((s) => s !== 429).length;
    const count429 = concResults.filter((s) => s === 429).length;
    assert.equal(non429Count, 10, "Exactly 10 concurrent requests allowed before per-order cap");
    assert.equal(count429, 2, "Remaining 2 concurrent requests must return 429");

    // Concurrent single-use valid OTP race on a fresh order: strictly 1 succeeds (200)
    const orderRace = await createGuestOrder("race", "race@example.com", "9333333333", 1);
    await originalFetch(`${baseA}/api/db/guest-orders/recover/request-otp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.90" },
      body: JSON.stringify({
        orderId: orderRace.orderId,
        email: "race@example.com",
        phone: "9333333333",
      }),
    });
    const otpRace = sentEmails[sentEmails.length - 1].text.match(/\b(\d{6})\b/)![1];
    const raceStatuses = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        originalFetch(`${idx % 2 === 0 ? baseA : baseB}/api/db/guest-orders/recover/verify-otp`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Forwarded-For": `203.0.113.${210 + idx}`,
          },
          body: JSON.stringify({
            orderId: orderRace.orderId,
            email: "race@example.com",
            phone: "9333333333",
            otp: otpRace,
          }),
        }).then((r) => r.status)
      )
    );
    assert.equal(
      raceStatuses.filter((s) => s === 200).length,
      1,
      "Single-use OTP must succeed for strictly 1 concurrent request"
    );
    assert.equal(raceStatuses.filter((s) => s === 403).length, 4);

    // ------------------------------------------------------------------------
    // TEST 8: Database Errors Fail Closed for Rate Limiting
    // ------------------------------------------------------------------------
    console.log("8. Testing fail-closed DB rate limiting on DB errors & malformed rows...");
    for (const mode of ["throw", "empty_rows"] as const) {
      sharedPool.__setRateLimitFault(mode);

      const failReqOtp = await originalFetch(`${baseA}/api/db/guest-orders/recover/request-otp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.95" },
        body: JSON.stringify({
          orderId: order1.orderId,
          email: "asha@example.com",
          phone: "9988776655",
        }),
      });
      assert.equal(failReqOtp.status, 500, `request-otp must fail closed on DB mode=${mode}`);

      const failVerOtp = await originalFetch(
        `${baseB}/api/db/guest-orders/recover/verify-otp`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.95" },
          body: JSON.stringify({
            orderId: order1.orderId,
            email: "asha@example.com",
            phone: "9988776655",
            otp: "123456",
          }),
        }
      );
      assert.equal(failVerOtp.status, 500, `verify-otp must fail closed on DB mode=${mode}`);
    }
    sharedPool.__setRateLimitFault("none");

    console.log("\nALL REGRESSION TESTS PASSED SUCCESSFULLY!");
  } finally {
    serverA.close();
    serverB.close();
  }
}

main().catch((err) => {
  console.error("Regression test suite failed:", err);
  process.exit(1);
});
