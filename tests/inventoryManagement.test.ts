import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import path from "node:path";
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
process.env.RESEND_API_KEY = "re_test_key_secret_token";
process.env.RESEND_FROM = "Thread Den <noreply@threadden.test>";
process.env.RAZORPAY_KEY_ID = "rzp_test_12345";
process.env.RAZORPAY_KEY_SECRET = "rzp_secret_12345";
process.env.RAZORPAY_WEBHOOK_SECRET = "rzp_webhook_secret_12345";

// Mock Razorpay gateway behavior dynamically per payment ID
interface MockPaymentSpec {
  amountInPaise: number;
  currency: string;
  orderId: string;
  status: "captured" | "failed" | "authorized";
}
const mockPayments = new Map<string, MockPaymentSpec>();

// Mock Razorpay SDK HTTPS calls (orders.create + payment_links)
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
          amount: Number(parsed.amount || 100000),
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

// Mock fetch for Razorpay REST verification & Resend emails
const originalFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url =
    typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : input.url;

  if (url.startsWith("https://api.razorpay.com/v1/payments/")) {
    const cleanPath = url.replace("https://api.razorpay.com/v1/payments/", "").split("?")[0];
    const payId = decodeURIComponent(cleanPath.replace(/\/capture$/, ""));
    const spec = mockPayments.get(payId);
    if (!spec) {
      return new Response(
        JSON.stringify({ error: { description: `Payment ${payId} not found.` } }),
        { status: 404, headers: { "Content-Type": "application/json" } }
      );
    }
    return new Response(
      JSON.stringify({
        id: payId,
        entity: "payment",
        amount: spec.amountInPaise,
        currency: spec.currency,
        order_id: spec.orderId,
        status: spec.status,
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }

  if (url.startsWith("https://api.razorpay.com/v1/payment_links")) {
    return new Response(
      JSON.stringify({
        id: `plink_${crypto.randomBytes(5).toString("hex")}`,
        short_url: "https://rzp.io/i/mockplink",
        status: "created",
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }

  if (url.startsWith("https://api.resend.com/emails")) {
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
  fulfillment_outbox: Map<string, any>;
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
    fulfillment_outbox: new Map(
      Array.from(s.fulfillment_outbox.entries()).map(([k, v]) => [k, structuredClone(v)])
    ),
  };
}

function createInventoryMockPool() {
  let state: MemState = {
    products: new Map(),
    orders: new Map(),
    users: new Map(),
    payment_sessions: new Map(),
    guest_order_tokens: new Map(),
    fulfillment_outbox: new Map(),
  };

  state.users.set("usr_cust_1", {
    id: "usr_cust_1",
    name: "Aarav Sharma",
    email: "aarav@threadden.test",
    normalized_email: "aarav@threadden.test",
    phone: "+91 9876543210",
    normalized_phone: "9876543210",
    password_hash: "$2b$12$placeholder",
    created_at: "2026-01-01",
    saved_addresses: [],
    bank_details: {},
    wishlist_product_ids: [],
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

    // ---- PRODUCTS ----
    if (sql === "SELECT * FROM products ORDER BY id ASC") {
      const rows = Array.from(db.products.values())
        .sort((a, b) => String(a.id).localeCompare(String(b.id)))
        .map((p) => structuredClone(p));
      return { rows };
    }

    if (sql.startsWith("DELETE FROM products WHERE id = $1 RETURNING id")) {
      const [productId] = params;
      if (!db.products.has(productId)) return { rows: [] };
      db.products.delete(productId);
      return { rows: [{ id: productId }] };
    }

    if (sql.startsWith("SELECT") && sql.includes("FROM products WHERE id = $1")) {
      const [id] = params;
      const p = db.products.get(id);
      return { rows: p ? [structuredClone(p)] : [] };
    }

    if (sql.startsWith("INSERT INTO products") && sql.includes("ON CONFLICT (id) DO UPDATE SET")) {
      const [
        id,
        name,
        description,
        basePrice,
        price,
        collection,
        category,
        imagesJson,
        backImage,
        colorsJson,
        colorImagesJson,
        sizesJson,
        isAvailable,
        stockCount,
        brandId,
        brandName,
        brandShopName,
        brandContactPerson,
        brandPhone,
        brandWhatsapp,
        brandLocation,
        brandEmail,
        sku,
        initialStock,
        sourcingLeadTime,
        isFeatured,
        syncStock,
      ] = params;

      const prev = db.products.get(id);
      const nextStock = prev
        ? syncStock
          ? Number(stockCount)
          : Number(prev.stock_count)
        : Number(stockCount);
      const nextAvailable = prev
        ? syncStock
          ? Boolean(isAvailable)
          : Boolean(prev.is_available)
        : Boolean(isAvailable);

      const row = {
        id,
        name,
        description,
        base_price: Number(basePrice),
        price: Number(price),
        collection,
        category,
        images: typeof imagesJson === "string" ? JSON.parse(imagesJson) : imagesJson,
        back_image: backImage,
        colors: typeof colorsJson === "string" ? JSON.parse(colorsJson) : colorsJson,
        color_images:
          colorImagesJson && typeof colorImagesJson === "string"
            ? JSON.parse(colorImagesJson)
            : colorImagesJson,
        sizes: typeof sizesJson === "string" ? JSON.parse(sizesJson) : sizesJson,
        is_available: nextAvailable,
        stock_count: nextStock,
        brand_id: brandId,
        brand_name: brandName,
        brand_shop_name: brandShopName,
        brand_contact_person: brandContactPerson,
        brand_phone: brandPhone,
        brand_whatsapp: brandWhatsapp,
        brand_location: brandLocation,
        brand_email: brandEmail,
        sku,
        initial_stock: prev?.initial_stock ?? initialStock,
        sourcing_lead_time: sourcingLeadTime,
        is_featured: Boolean(isFeatured),
      };
      db.products.set(id, row);
      return { rows: [structuredClone(row)] };
    }

    if (sql.startsWith("UPDATE products SET stock_count = $1, is_available = $2")) {
      const [stockCount, isAvailable, productId] = params;
      const p = db.products.get(productId);
      if (!p) return { rows: [] };
      p.stock_count = Number(stockCount);
      p.is_available = Boolean(isAvailable);
      return { rows: [structuredClone(p)] };
    }

    if (sql.startsWith("UPDATE products SET stock_count = GREATEST(0, stock_count - $1)")) {
      const [qty, productId] = params;
      const p = db.products.get(productId);
      if (!p) return { rows: [] };
      p.stock_count = Math.max(0, Number(p.stock_count) - Number(qty));
      p.is_available = p.stock_count > 0;
      return { rows: [{ id: p.id, stock_count: p.stock_count }] };
    }

    if (sql.startsWith("UPDATE products SET stock_count = stock_count + $1, is_available = TRUE")) {
      const [qty, productId] = params;
      const p = db.products.get(productId);
      if (!p) return { rows: [] };
      p.stock_count = Number(p.stock_count) + Number(qty);
      p.is_available = true;
      return { rows: [{ id: p.id, stock_count: p.stock_count }] };
    }

    if (sql.startsWith("DELETE FROM products WHERE id = $1 RETURNING id")) {
      const [productId] = params;
      if (!db.products.has(productId)) return { rows: [] };
      db.products.delete(productId);
      return { rows: [{ id: productId }] };
    }

    // ---- USERS ----
    if (sql.includes("FROM users WHERE id = $1")) {
      const [id] = params;
      const u = db.users.get(id);
      return { rows: u ? [structuredClone(u)] : [] };
    }

    // ---- PAYMENT SESSIONS ----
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
        gatewayConfirmed,
        verificationStatus,
        submittedReference,
        razorpayPaymentId,
        razorpaySignature,
        verificationSource,
        confirmedAt,
        baseUrl,
        dispatchResult,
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
        gateway_confirmed: existing.gateway_confirmed ?? Boolean(gatewayConfirmed),
        verification_status: existing.gateway_confirmed
          ? existing.verification_status
          : verificationStatus,
        submitted_reference: submittedReference ?? existing.submitted_reference ?? null,
        razorpay_payment_id: razorpayPaymentId ?? existing.razorpay_payment_id ?? null,
        razorpay_signature: razorpaySignature ?? existing.razorpay_signature ?? null,
        verification_source: verificationSource ?? existing.verification_source ?? null,
        confirmed_at: confirmedAt ?? existing.confirmed_at ?? null,
        base_url: baseUrl ?? existing.base_url ?? null,
        dispatch_result: dispatchResult ?? existing.dispatch_result ?? null,
      };
      db.payment_sessions.set(orderId, row);
      return { rows: [structuredClone(row)] };
    }

    if (sql.includes("SELECT * FROM payment_sessions WHERE order_id = $1")) {
      const [orderId] = params;
      const s = db.payment_sessions.get(orderId);
      return { rows: s ? [structuredClone(s)] : [] };
    }

    if (sql.includes("SELECT order_id FROM payment_sessions WHERE razorpay_payment_id = $1")) {
      const [pid, orderId] = params;
      const s = Array.from(db.payment_sessions.values()).find(
        (x) => x.razorpay_payment_id === pid && x.gateway_confirmed && x.order_id !== orderId
      );
      return { rows: s ? [{ order_id: s.order_id }] : [] };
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

    // ---- ORDERS ----
    if (sql.startsWith("SELECT * FROM orders ORDER BY")) {
      const rows = Array.from(db.orders.values()).reverse().map((o) => structuredClone(o));
      return { rows };
    }

    if (sql.includes("FROM orders WHERE user_id = $1 AND user_id IS NOT NULL")) {
      const [uid] = params;
      const rows = Array.from(db.orders.values())
        .filter((o) => o.user_id === uid)
        .map((o) => structuredClone(o));
      return { rows };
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

    if (sql.includes("FROM orders WHERE id = $1 OR ($2::text IS NOT NULL AND idempotency_key = $2)")) {
      const [id, idemp, rzpOrderId, rzpPayId] = params;
      const found = Array.from(db.orders.values()).find(
        (o) =>
          o.id === id ||
          (idemp && o.idempotency_key === idemp) ||
          (rzpOrderId && o.razorpay_order_id === rzpOrderId) ||
          (rzpPayId && o.razorpay_payment_id === rzpPayId)
      );
      return { rows: found ? [structuredClone(found)] : [] };
    }

    if (sql.includes("FROM orders WHERE razorpay_payment_id = $1 AND payment_status = 'paid'")) {
      const [pid, localOrderId, rzpOrderId] = params;
      const found = Array.from(db.orders.values()).find(
        (o) =>
          o.razorpay_payment_id === pid &&
          o.payment_status === "paid" &&
          o.id !== localOrderId &&
          (!o.razorpay_order_id || o.razorpay_order_id !== rzpOrderId)
      );
      return { rows: found ? [{ id: found.id, razorpay_order_id: found.razorpay_order_id }] : [] };
    }

    if (sql.includes("SELECT * FROM orders WHERE id = $1 OR razorpay_order_id = $2")) {
      const [id, rzpOrderId] = params;
      const o = Array.from(db.orders.values()).find(
        (x) => x.id === id || (rzpOrderId && x.razorpay_order_id === rzpOrderId)
      );
      return { rows: o ? [structuredClone(o)] : [] };
    }

    if (sql.includes("FROM orders WHERE id = $1")) {
      const [id] = params;
      const o = db.orders.get(id);
      return { rows: o ? [structuredClone(o)] : [] };
    }

    // Order insert #1: POST /api/db/guest-orders (VALUES ($1, NULL, TRUE, $2, ...))
    if (sql.startsWith("INSERT INTO orders") && sql.includes("VALUES ( $1, NULL, TRUE, $2")) {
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
        is_guest: true,
        idempotency_key: idempotencyKey,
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
        stock_deducted: true,
        dispatch_status: null,
      };
      db.orders.set(id, row);
      return { rows: [structuredClone(row)] };
    }

    // Order insert #2: POST /api/db/orders (authenticated customer/admin)
    if (sql.startsWith("INSERT INTO orders") && sql.includes("$28::jsonb, TRUE")) {
      const [
        id,
        userId,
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
        pdfUrl,
        pdfFilename,
        trackingNumber,
        carrier,
        estimatedDelivery,
        dispatchStatus,
      ] = params;
      const row = {
        id,
        user_id: userId,
        is_guest: false,
        idempotency_key: idempotencyKey,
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
        pdf_url: pdfUrl,
        pdf_filename: pdfFilename,
        tracking_number: trackingNumber,
        carrier,
        estimated_delivery: estimatedDelivery,
        dispatch_status: dispatchStatus ? JSON.parse(dispatchStatus) : null,
        stock_deducted: true,
      };
      db.orders.set(id, row);
      return { rows: [structuredClone(row)] };
    }

    // Order insert #3: confirmGatewayPaymentTransactional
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
        is_guest: Boolean(isGuest),
        idempotency_key: null,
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
        stock_deducted: true,
        dispatch_status: null,
      };
      db.orders.set(id, row);
      return { rows: [structuredClone(row)] };
    }

    if (sql.startsWith("UPDATE orders SET status = 'cancelled'")) {
      const [nextDispatch, orderId] = params;
      const o = db.orders.get(orderId);
      if (!o) return { rows: [] };
      o.status = "cancelled";
      if (o.stock_deducted === true) o.stock_deducted = false;
      if (nextDispatch) o.dispatch_status = JSON.parse(nextDispatch);
      return { rows: [structuredClone(o)] };
    }

    if (sql.startsWith("UPDATE orders SET status = $1")) {
      const [status, nextDispatch, _pdfUrl, _pdfFilename, _tr, _car, _est, orderId] = params;
      const o = db.orders.get(orderId);
      if (!o) return { rows: [] };
      o.status = status;
      if (nextDispatch) o.dispatch_status = JSON.parse(nextDispatch);
      return { rows: [structuredClone(o)] };
    }

    if (sql.startsWith("UPDATE orders SET payment_status = 'paid'")) {
      const [paymentMethodLabel, rzpOrderId, paymentId, sig, confirmedAt, orderId] = params;
      const o = db.orders.get(orderId);
      if (!o) return { rows: [] };
      o.payment_status = "paid";
      if (!o.payment_method) o.payment_method = paymentMethodLabel;
      if (!o.razorpay_order_id) o.razorpay_order_id = rzpOrderId;
      o.razorpay_payment_id = paymentId;
      if (sig) o.razorpay_signature = sig;
      if (!o.gateway_confirmed_at) o.gateway_confirmed_at = confirmedAt;
      o.transaction_id = paymentId;
      o.stock_deducted = true;
      if (o.status === "pending" || o.status === "processing") o.status = "completed";
      return { rows: [structuredClone(o)] };
    }

    // ---- GUEST TOKENS & OUTBOX ----
    if (sql.includes("INSERT INTO guest_order_tokens")) {
      const [id, orderId, tokenHash, ttlDays] = params;
      const row = {
        id,
        order_id: orderId,
        token_hash: tokenHash,
        expires_at: new Date(Date.now() + Number(ttlDays || 30) * 86400_000).toISOString(),
        revoked_at: null,
      };
      db.guest_order_tokens.set(orderId, row);
      return { rows: [structuredClone(row)] };
    }

    if (sql.includes("INSERT INTO fulfillment_outbox")) {
      const [id, orderId, eventType, payloadJson] = params;
      if (!db.fulfillment_outbox.has(orderId)) {
        db.fulfillment_outbox.set(orderId, {
          id,
          order_id: orderId,
          event_type: eventType,
          status: "pending",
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

  // Serializes transactions cleanly so concurrent checkouts execute ACID isolation sequentially
  let txQueue = Promise.resolve();

  const poolMock: any = {
    __state: () => state,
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
  const sharedPool = createInventoryMockPool();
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

  const app = express();
  app.set("trust proxy", 1);
  app.use(
    express.json({
      verify: (req: any, _res, buf) => {
        req.rawBody = buf;
      },
    })
  );
  registerDbRoutes(app);
  registerRazorpayRoutes(app);

  const server = app.listen(0);
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const adminToken = pgDb.signAuthToken("admin", "admin");
  const customerToken = pgDb.signAuthToken("usr_cust_1", "customer");

  const extractGuestCookie = (res: Response): string => {
    const setCookies = res.headers.getSetCookie?.() || [];
    for (const c of setCookies) {
      if (c.startsWith("td_guest_access=")) {
        return c.split(";")[0];
      }
    }
    return "";
  };

  try {
    // ------------------------------------------------------------------------
    // 1. Create product with explicit stock (not hardcoded 999) + reject bad create
    // ------------------------------------------------------------------------
    console.log("1. Creating products with explicit merchant stock quantities...");
    const missingStockCreate = await originalFetch(`${baseUrl}/api/db/products/prod_bad_1`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        id: "prod_bad_1",
        name: "No Stock Tee",
        basePrice: 500,
        price: 999,
        collection: "men",
        category: "Oversized Tshirts (Men)",
        sizes: ["M", "L"],
        colors: [{ name: "Black", hex: "#111111" }],
      }),
    });
    assert.equal(missingStockCreate.status, 400);

    const negStockCreate = await originalFetch(`${baseUrl}/api/db/products/prod_bad_2`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        id: "prod_bad_2",
        name: "Negative Stock Tee",
        basePrice: 500,
        price: 999,
        stockCount: -3,
        collection: "men",
        category: "Oversized Tshirts (Men)",
        sizes: ["M", "L"],
        colors: [{ name: "Black", hex: "#111111" }],
      }),
    });
    assert.equal(negStockCreate.status, 400);

    const createJacketRes = await originalFetch(`${baseUrl}/api/db/products/prod_inv_1`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        id: "prod_inv_1",
        name: "Washed Heavyweight Jacket",
        description: "420 GSM studio washed jacket",
        basePrice: 1200,
        price: 2499,
        stockCount: 15,
        initialStock: 15,
        collection: "men",
        category: "Hoodies & Jackets (Men)",
        images: ["https://example.com/jacket.jpg"],
        colors: [{ name: "Charcoal", hex: "#222222" }],
        sizes: ["S", "M", "L", "XL"],
      }),
    });
    assert.equal(createJacketRes.status, 200);
    const jacketCreated = (await createJacketRes.json()).product;
    assert.equal(jacketCreated.stockCount, 15);
    assert.equal(jacketCreated.isAvailable, true);
    assert.notEqual(jacketCreated.stockCount, 999);

    const createZeroRes = await originalFetch(`${baseUrl}/api/db/products/prod_zero_1`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        id: "prod_zero_1",
        name: "Zero Initial Drop Hoodie",
        basePrice: 900,
        price: 1899,
        stockCount: 0,
        collection: "women",
        category: "Oversized Hoodies (Women)",
        images: ["https://example.com/hoodie.jpg"],
        colors: [{ name: "Sand", hex: "#d6cfc2" }],
        sizes: ["S", "M"],
      }),
    });
    assert.equal(createZeroRes.status, 200);
    const zeroCreated = (await createZeroRes.json()).product;
    assert.equal(zeroCreated.stockCount, 0);
    assert.equal(zeroCreated.isAvailable, false);

    // ------------------------------------------------------------------------
    // 2. Edit product details MUST preserve live stockCount and isAvailable
    // ------------------------------------------------------------------------
    console.log("2. Editing product details without overwriting stockCount/isAvailable...");
    const editInStockRes = await originalFetch(`${baseUrl}/api/db/products/prod_inv_1`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        id: "prod_inv_1",
        name: "Washed Heavyweight Jacket V2",
        description: "Updated studio description",
        basePrice: 1200,
        price: 2599,
        // Even if stale payload carries bogus stockCount/isAvailable without syncStock: true, DB preserves live stock!
        stockCount: 999,
        isAvailable: true,
        collection: "men",
        category: "Hoodies & Jackets (Men)",
        images: ["https://example.com/jacket.jpg"],
        colors: [{ name: "Charcoal", hex: "#222222" }],
        sizes: ["S", "M", "L", "XL"],
      }),
    });
    assert.equal(editInStockRes.status, 200);
    const editedJacket = (await editInStockRes.json()).product;
    assert.equal(editedJacket.name, "Washed Heavyweight Jacket V2");
    assert.equal(editedJacket.price, 2599);
    assert.equal(editedJacket.stockCount, 15);
    assert.equal(editedJacket.isAvailable, true);

    const editOosRes = await originalFetch(`${baseUrl}/api/db/products/prod_zero_1`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        id: "prod_zero_1",
        name: "Zero Initial Drop Hoodie Updated",
        basePrice: 900,
        price: 1999,
        stockCount: 50,
        isAvailable: true,
        collection: "women",
        category: "Oversized Hoodies (Women)",
        images: ["https://example.com/hoodie.jpg"],
        colors: [{ name: "Sand", hex: "#d6cfc2" }],
        sizes: ["S", "M"],
      }),
    });
    assert.equal(editOosRes.status, 200);
    const editedZero = (await editOosRes.json()).product;
    assert.equal(editedZero.stockCount, 0);
    assert.equal(editedZero.isAvailable, false);

    // ------------------------------------------------------------------------
    // 3. Mark product out of stock (stock = 0, isAvailable = false)
    // ------------------------------------------------------------------------
    console.log("3. Marking product out of stock...");
    const markOosRes = await originalFetch(`${baseUrl}/api/db/products/prod_inv_1/stock`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ stockCount: 0 }),
    });
    assert.equal(markOosRes.status, 200);
    const oosProduct = (await markOosRes.json()).product;
    assert.equal(oosProduct.stockCount, 0);
    assert.equal(oosProduct.isAvailable, false);

    // ------------------------------------------------------------------------
    // 4. Ordering an out-of-stock product is rejected across Guest, Customer & Razorpay
    // ------------------------------------------------------------------------
    console.log("4. Verifying out-of-stock orders are blocked across all checkout paths...");
    const oosGuestRes = await originalFetch(`${baseUrl}/api/db/guest-orders`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        idempotencyKey: `oos_guest_${crypto.randomBytes(6).toString("hex")}`,
        customerName: "Guest Blocked",
        customerPhone: "9988776655",
        customerEmail: "blocked@example.com",
        customerAddress: "Mumbai",
        deliveryMethod: "delivery",
        paymentChannel: "cod",
        items: [{ productId: "prod_inv_1", size: "M", color: "Charcoal", quantity: 1 }],
      }),
    });
    assert.equal(oosGuestRes.status, 409);

    const oosCustomerRes = await originalFetch(`${baseUrl}/api/db/orders`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${customerToken}`,
      },
      body: JSON.stringify({
        id: "ORD-OOS-CUST1",
        idempotencyKey: `oos_cust_${crypto.randomBytes(6).toString("hex")}`,
        customerName: "Aarav Sharma",
        customerPhone: "9876543210",
        customerEmail: "aarav@threadden.test",
        customerAddress: "Bengaluru",
        deliveryMethod: "delivery",
        paymentChannel: "cod",
        items: [{ productId: "prod_inv_1", size: "M", color: "Charcoal", quantity: 1 }],
      }),
    });
    assert.equal(oosCustomerRes.status, 409);

    const oosRzpRes = await originalFetch(`${baseUrl}/api/payments/razorpay/create-order`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        currency: "INR",
        paymentChannel: "upi",
        deliveryMethod: "delivery",
        customer: {
          name: "Guest Blocked",
          email: "blocked@example.com",
          phone: "9988776655",
          address: "Mumbai",
        },
        items: [{ productId: "prod_inv_1", size: "M", color: "Charcoal", quantity: 1 }],
      }),
    });
    assert.equal(oosRzpRes.status, 409);
    assert.equal(sharedPool.__state().orders.size, 0);

    // ------------------------------------------------------------------------
    // 5. Restock product makes it available and purchasable again
    // ------------------------------------------------------------------------
    console.log("5. Restocking product and confirming it becomes purchasable again...");
    const restockRes = await originalFetch(`${baseUrl}/api/db/products/prod_inv_1/stock`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ stockCount: 12 }),
    });
    assert.equal(restockRes.status, 200);
    const restocked = (await restockRes.json()).product;
    assert.equal(restocked.stockCount, 12);
    assert.equal(restocked.isAvailable, true);

    const codBuyRes = await originalFetch(`${baseUrl}/api/db/guest-orders`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        idempotencyKey: `cod_buy_${crypto.randomBytes(6).toString("hex")}`,
        customerName: "Meera Nair",
        customerPhone: "9811223344",
        customerEmail: "meera@example.com",
        customerAddress: "Kochi",
        deliveryMethod: "delivery",
        paymentChannel: "cod",
        items: [
          {
            productId: "prod_inv_1",
            size: "L",
            color: "Charcoal",
            // Intentionally send tampered price 1 to confirm server uses 2599!
            price: 1,
            quantity: 2,
          },
        ],
      }),
    });
    assert.equal(codBuyRes.status, 201);
    const codOrder = (await codBuyRes.json()).order;
    assert.equal(codOrder.totalAmount, 2599 * 2 + 100);
    assert.equal(sharedPool.__state().products.get("prod_inv_1").stock_count, 10);

    // ------------------------------------------------------------------------
    // 6. Negative & non-integer stock values rejected with HTTP 400
    // ------------------------------------------------------------------------
    console.log("6. Rejecting negative and non-integer stock values...");
    for (const invalidStock of [-5, -1, 2.5, "abc", null]) {
      const badPatch = await originalFetch(`${baseUrl}/api/db/products/prod_inv_1/stock`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ stockCount: invalidStock }),
      });
      assert.equal(badPatch.status, 400, `Expected 400 for stock=${String(invalidStock)}`);
    }
    assert.equal(sharedPool.__state().products.get("prod_inv_1").stock_count, 10);

    // ------------------------------------------------------------------------
    // 7. Order exceeding available stock rejected (stock stays 10)
    // ------------------------------------------------------------------------
    console.log("7. Blocking orders requesting more units than available stock...");
    const overStockRes = await originalFetch(`${baseUrl}/api/db/guest-orders`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        idempotencyKey: `over_${crypto.randomBytes(6).toString("hex")}`,
        customerName: "Over Buyer",
        customerPhone: "9811223355",
        customerEmail: "over@example.com",
        customerAddress: "Delhi",
        deliveryMethod: "pickup",
        paymentChannel: "cod",
        items: [{ productId: "prod_inv_1", size: "M", color: "Charcoal", quantity: 11 }],
      }),
    });
    assert.equal(overStockRes.status, 409);
    assert.equal(sharedPool.__state().products.get("prod_inv_1").stock_count, 10);

    // ------------------------------------------------------------------------
    // 8. Concurrent orders competing for limited stock cannot oversell
    // ------------------------------------------------------------------------
    console.log("8. Testing concurrent checkout serialization prevents overselling...");
    const setFourRes = await originalFetch(`${baseUrl}/api/db/products/prod_inv_1/stock`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ stockCount: 4 }),
    });
    assert.equal(setFourRes.status, 200);

    const [concA, concB] = await Promise.all([
      originalFetch(`${baseUrl}/api/db/guest-orders`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          idempotencyKey: `concA_${crypto.randomBytes(6).toString("hex")}`,
          customerName: "Concurrent One",
          customerPhone: "9800000001",
          customerEmail: "conc1@example.com",
          customerAddress: "Pune",
          deliveryMethod: "pickup",
          paymentChannel: "cod",
          items: [{ productId: "prod_inv_1", size: "S", color: "Charcoal", quantity: 3 }],
        }),
      }),
      originalFetch(`${baseUrl}/api/db/guest-orders`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          idempotencyKey: `concB_${crypto.randomBytes(6).toString("hex")}`,
          customerName: "Concurrent Two",
          customerPhone: "9800000002",
          customerEmail: "conc2@example.com",
          customerAddress: "Pune",
          deliveryMethod: "pickup",
          paymentChannel: "cod",
          items: [{ productId: "prod_inv_1", size: "M", color: "Charcoal", quantity: 3 }],
        }),
      }),
    ]);

    const statuses = [concA.status, concB.status].sort();
    assert.deepEqual(statuses, [201, 409]);
    assert.equal(sharedPool.__state().products.get("prod_inv_1").stock_count, 1);

    // ------------------------------------------------------------------------
    // 9. Cancelled order restores stock atomically (idempotent on repeat cancel)
    // ------------------------------------------------------------------------
    console.log("9. Cancelling order restores stock atomically without double-crediting...");
    const cancelRes1 = await originalFetch(`${baseUrl}/api/db/orders/${codOrder.id}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ status: "cancelled" }),
    });
    assert.equal(cancelRes1.status, 200);
    assert.equal((await cancelRes1.json()).order.status, "cancelled");
    // Was 1 after concurrent test, +2 restored from codOrder = 3
    assert.equal(sharedPool.__state().products.get("prod_inv_1").stock_count, 3);
    assert.equal(sharedPool.__state().products.get("prod_inv_1").is_available, true);

    // Repeating cancel must be idempotent and NOT restore +2 again
    const cancelRes2 = await originalFetch(`${baseUrl}/api/db/orders/${codOrder.id}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ status: "cancelled" }),
    });
    assert.equal(cancelRes2.status, 200);
    assert.equal(sharedPool.__state().products.get("prod_inv_1").stock_count, 3);

    // ------------------------------------------------------------------------
    // 10. Failed payment does NOT reduce stock; verified payment deducts ONCE
    // ------------------------------------------------------------------------
    console.log("10. Verifying failed payment preserves stock & valid verification deducts once...");
    const rzpSessionRes = await originalFetch(`${baseUrl}/api/payments/razorpay/create-order`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        currency: "INR",
        paymentChannel: "upi",
        deliveryMethod: "pickup",
        customer: {
          name: "Online Buyer",
          email: "online@example.com",
          phone: "9900112233",
        },
        items: [{ productId: "prod_inv_1", size: "M", color: "Charcoal", quantity: 2 }],
      }),
    });
    assert.equal(rzpSessionRes.status, 200);
    const rzpSession = await rzpSessionRes.json();
    const rzpCookie = extractGuestCookie(rzpSessionRes);
    assert.ok(rzpCookie);

    // Creating a payment session alone must NOT reduce stock
    assert.equal(sharedPool.__state().products.get("prod_inv_1").stock_count, 3);

    // Failed Razorpay payment / bad HMAC signature must NOT reduce stock
    const badVerifyRes = await originalFetch(`${baseUrl}/api/verify-payment`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: baseUrl,
        Cookie: rzpCookie,
      },
      body: JSON.stringify({
        razorpay_order_id: rzpSession.orderId,
        razorpay_payment_id: "pay_failed_001",
        razorpay_signature: "invalid_sig",
      }),
    });
    assert.equal(badVerifyRes.status, 400);
    assert.equal(sharedPool.__state().products.get("prod_inv_1").stock_count, 3);

    // Gateway returned failed payment status even with valid HMAC -> still rejected, stock untouched
    const failPayId = "pay_gateway_fail_01";
    mockPayments.set(failPayId, {
      amountInPaise: rzpSession.amount,
      currency: "INR",
      orderId: rzpSession.orderId,
      status: "failed",
    });
    const failHmac = crypto
      .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET!)
      .update(`${rzpSession.orderId}|${failPayId}`)
      .digest("hex");
    const gatewayFailRes = await originalFetch(`${baseUrl}/api/verify-payment`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: baseUrl,
        Cookie: rzpCookie,
      },
      body: JSON.stringify({
        razorpay_order_id: rzpSession.orderId,
        razorpay_payment_id: failPayId,
        razorpay_signature: failHmac,
      }),
    });
    assert.equal(gatewayFailRes.status, 400);
    assert.equal(sharedPool.__state().products.get("prod_inv_1").stock_count, 3);

    // Valid captured Razorpay payment deducts stock strictly ONCE (3 -> 1)
    const okPayId = "pay_captured_001";
    mockPayments.set(okPayId, {
      amountInPaise: rzpSession.amount,
      currency: "INR",
      orderId: rzpSession.orderId,
      status: "captured",
    });
    const okHmac = crypto
      .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET!)
      .update(`${rzpSession.orderId}|${okPayId}`)
      .digest("hex");
    const verifyOk1 = await originalFetch(`${baseUrl}/api/verify-payment`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: baseUrl,
        Cookie: rzpCookie,
      },
      body: JSON.stringify({
        razorpay_order_id: rzpSession.orderId,
        razorpay_payment_id: okPayId,
        razorpay_signature: okHmac,
      }),
    });
    assert.equal(verifyOk1.status, 200);
    assert.equal(sharedPool.__state().products.get("prod_inv_1").stock_count, 1);

    // Repeat verify call must be idempotent and NOT double-deduct stock
    const verifyOk2 = await originalFetch(`${baseUrl}/api/verify-payment`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: baseUrl,
        Cookie: rzpCookie,
      },
      body: JSON.stringify({
        razorpay_order_id: rzpSession.orderId,
        razorpay_payment_id: okPayId,
        razorpay_signature: okHmac,
      }),
    });
    assert.equal(verifyOk2.status, 200);
    assert.equal(sharedPool.__state().products.get("prod_inv_1").stock_count, 1);

    // ------------------------------------------------------------------------
    // 11. Deleting a product removes it from active catalog & preserves historical orders
    // ------------------------------------------------------------------------
    console.log("11. Deleting product removes it from catalog while preserving historical orders...");
    const delRes = await originalFetch(`${baseUrl}/api/db/products/prod_inv_1`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(delRes.status, 200);
    assert.deepEqual(await delRes.json(), { deleted: true, id: "prod_inv_1" });

    // Deleting again returns 404
    const delAgain = await originalFetch(`${baseUrl}/api/db/products/prod_inv_1`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(delAgain.status, 404);

    // Active catalog no longer contains prod_inv_1
    const catRes = await originalFetch(`${baseUrl}/api/db/products`);
    assert.equal(catRes.status, 200);
    const activeIds = (await catRes.json()).products.map((p: any) => p.id);
    assert.equal(activeIds.includes("prod_inv_1"), false);
    assert.equal(activeIds.includes("prod_zero_1"), true);

    // Historical orders referencing prod_inv_1 remain completely intact
    const ordersRes = await originalFetch(`${baseUrl}/api/db/orders`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(ordersRes.status, 200);
    const savedOrders = (await ordersRes.json()).orders;
    const paidOrder = savedOrders.find((o: any) => o.razorpayOrderId === rzpSession.orderId);
    assert.ok(paidOrder, "Historical paid order must remain intact after product deletion");
    assert.equal(paidOrder.items[0].productId, "prod_inv_1");
    assert.equal(paidOrder.items[0].price, 2599);

    // Cancelling an order whose product was already deleted succeeds cleanly without crashing
    const cancelDeletedProdOrder = await originalFetch(
      `${baseUrl}/api/db/orders/${paidOrder.id}`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ status: "cancelled" }),
      }
    );
    assert.equal(cancelDeletedProdOrder.status, 200);

    // ------------------------------------------------------------------------
    // 12. Source-code regression checks for UI inventory guarantees
    // ------------------------------------------------------------------------
    console.log("12. Running static source assertions for MerchantPortal & Storefront...");
    const merchantSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/components/MerchantPortal.tsx"),
      "utf8"
    );
    assert.equal(
      merchantSrc.includes("stockCount: 999"),
      false,
      "MerchantPortal must never hardcode stockCount: 999"
    );
    assert.ok(merchantSrc.includes("Save Stock"));
    assert.ok(merchantSrc.includes("Mark Out of Stock"));
    assert.ok(merchantSrc.includes("Restock / Mark Available"));

    const productCardSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/components/ProductCard.tsx"),
      "utf8"
    );
    assert.ok(productCardSrc.includes("Out of Stock"));

    const detailModalSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/components/ProductDetailModal.tsx"),
      "utf8"
    );
    assert.ok(detailModalSrc.includes("Out of Stock"));

    const cartSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/components/CartSidebar.tsx"),
      "utf8"
    );
    assert.ok(cartSrc.includes("Out of Stock"));
    assert.ok(cartSrc.includes("Remove Out-of-Stock Item to Continue"));

    console.log("ALL 12 INVENTORY MANAGEMENT & SAFETY TESTS PASSED!");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

main().catch((err) => {
  console.error("Test failure:", err);
  process.exit(1);
});
