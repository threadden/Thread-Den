import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import zlib from "node:zlib";
import express from "express";
import type { AddressInfo } from "node:net";

// Configure test environment BEFORE importing application modules
process.env.SESSION_SECRET = "test-persistent-secret-32bytes-minimum-key!!";
process.env.PGHOST = "localhost";
process.env.PGPORT = "5432";
process.env.PGDATABASE = "postgres";
process.env.PGUSER = "postgres";
process.env.PGPASSWORD = "postgres";
process.env.PGSSL = "disable";
process.env.RESEND_API_KEY = "re_test_key_secret_token";
process.env.RESEND_FROM = "Thread Den <noreply@threadden.test>";

// Capture outgoing Resend API email payloads (including PDF attachment base64!)
interface CapturedResendEmail {
  to: string[];
  subject: string;
  text: string;
  html: string;
  attachments?: Array<{ filename: string; content: string }>;
}
const capturedEmails: CapturedResendEmail[] = [];

const originalFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url =
    typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : input.url;

  if (url.startsWith("https://api.resend.com/emails")) {
    const bodyStr = init?.body ? String(init.body) : "{}";
    capturedEmails.push(JSON.parse(bodyStr));
    return new Response(
      JSON.stringify({ id: `email_${crypto.randomBytes(6).toString("hex")}` }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }

  return originalFetch(input as any, init);
}) as typeof fetch;

// Helper to inflate compressed PDFKit content streams for deterministic assertions
function extractPdfPageCountAndStreams(pdfBuffer: Buffer): {
  pageCount: number;
  combinedContent: string;
  rawLatin1: string;
} {
  const rawLatin1 = pdfBuffer.toString("latin1");
  const pageMatches = rawLatin1.match(/\/Type\s*\/Page\b(?!s)/g);
  const pageCount = pageMatches ? pageMatches.length : 0;

  const inflatedParts: string[] = [];
  const streamRegex = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let match: RegExpExecArray | null;
  while ((match = streamRegex.exec(rawLatin1)) !== null) {
    const chunkBuf = Buffer.from(match[1], "latin1");
    try {
      const inflated = zlib.inflateSync(chunkBuf);
      inflatedParts.push(inflated.toString("utf8"));
    } catch {
      inflatedParts.push(chunkBuf.toString("latin1"));
    }
  }

  return {
    pageCount,
    combinedContent: inflatedParts.join("\n"),
    rawLatin1,
  };
}

// Stub transactional PostgreSQL pool for API route tests
interface MemOrder {
  id: string;
  user_id?: string | null;
  is_guest?: boolean;
  customer_name: string;
  customer_phone: string;
  customer_email?: string;
  customer_address?: string;
  delivery_method: string;
  items: any[];
  total_amount: number;
  status: string;
  created_at: string;
  payment_method?: string;
  payment_channel?: string;
  payment_status?: string;
  transaction_id?: string;
  bill_number?: string;
  razorpay_order_id?: string;
  razorpay_payment_id?: string;
  razorpay_signature?: string;
  razorpay_me_url?: string;
  gateway_confirmed_at?: string;
  pdf_url?: string;
  pdf_filename?: string;
  dispatch_status?: any;
}

const memOrders = new Map<string, MemOrder>();
const memOutbox = new Map<string, any>();
const memDeliveries = new Map<string, any>();
const memGuestTokens = new Map<string, any>();

const fakePool = {
  async query(sql: string, params: any[] = []) {
    const trimmed = sql.replace(/\s+/g, " ").trim();

    if (/^SELECT \* FROM orders WHERE id = \$1/i.test(trimmed)) {
      const ord = memOrders.get(String(params[0]));
      return { rows: ord ? [ord] : [] };
    }

    if (/^SELECT \* FROM guest_order_tokens/i.test(trimmed)) {
      const row = memGuestTokens.get(`${params[0]}:${params[1]}`);
      return { rows: row ? [row] : [] };
    }

    if (/^UPDATE guest_order_tokens/i.test(trimmed)) {
      return { rows: [] };
    }

    if (/^SELECT status, result_json FROM fulfillment_outbox/i.test(trimmed)) {
      const job = memOutbox.get(String(params[0]));
      return { rows: job ? [job] : [] };
    }

    if (/^INSERT INTO fulfillment_outbox/i.test(trimmed)) {
      memOutbox.set(String(params[1]), {
        id: params[0],
        order_id: params[1],
        event_type: params[2],
        status: trimmed.includes("'completed'") ? "completed" : "pending",
        result_json: params[4] ? JSON.parse(params[4]) : null,
      });
      return { rows: [] };
    }

    if (/^SELECT \* FROM fulfillment_deliveries/i.test(trimmed)) {
      const key = `${params[0]}:${params[1]}:${params[2]}`;
      const row = memDeliveries.get(key);
      return { rows: row ? [row] : [] };
    }

    if (/^INSERT INTO fulfillment_deliveries/i.test(trimmed)) {
      const key = `${params[1]}:${params[2]}:${params[3]}`;
      const existing = memDeliveries.get(key);
      if (existing && !trimmed.includes("ON CONFLICT (order_id, event_key, channel) DO UPDATE")) {
        return { rows: [] };
      }
      const row = {
        id: params[0],
        order_id: params[1],
        event_key: params[2],
        channel: params[3],
        status: "in_flight",
        recipient: params[4],
        provider: params[5],
        claimed_by: params[6],
        claimed_at: new Date(),
        updated_at: new Date(),
      };
      memDeliveries.set(key, row);
      return { rows: [row] };
    }

    if (/^UPDATE fulfillment_deliveries/i.test(trimmed)) {
      const orderId = params[7];
      const eventKey = params[8];
      const channel = params[9];
      const claimedBy = params[10];
      const key = `${orderId}:${eventKey}:${channel}`;
      const existing = memDeliveries.get(key);
      if (!existing || existing.claimed_by !== claimedBy || existing.status !== "in_flight") {
        return { rows: [] };
      }
      const next = {
        ...existing,
        status: params[0],
        provider: params[1],
        provider_message_id: params[2] || existing.provider_message_id,
        reason: params[3],
        fallback_url: params[4] || existing.fallback_url,
        pdf_filename: params[5] || existing.pdf_filename,
        pdf_url: params[6] || existing.pdf_url,
        delivered_at: params[0] === "delivered" ? new Date() : existing.delivered_at,
        updated_at: new Date(),
      };
      memDeliveries.set(key, next);
      return { rows: [next] };
    }

    if (/^UPDATE orders SET dispatch_status/i.test(trimmed)) {
      const ord = memOrders.get(String(params[3]));
      if (ord) {
        ord.dispatch_status = JSON.parse(params[0]);
        ord.pdf_url = params[1] || ord.pdf_url;
        ord.pdf_filename = params[2] || ord.pdf_filename;
      }
      return { rows: [] };
    }

    return { rows: [] };
  },
  async connect() {
    return {
      query: this.query.bind(this),
      release() {},
    };
  },
};

async function runTests() {
  (globalThis as any).__tdPgPool = fakePool;
  (globalThis as any).__tdPgPoolKey = JSON.stringify([
    "localhost",
    5432,
    "postgres",
    "postgres",
    false,
  ]);
  (globalThis as any).__tdPgSchemaPromise = Promise.resolve();

  const pgDb = await import("../pgDb");
  const invoiceCalc = await import("../src/utils/invoiceCalculations");
  const pdfInvoice = await import("../pdfInvoice");
  const notificationRoutes = await import("../notificationRoutes");
  const clientPdf = await import("../src/utils/generateOrderPDF");

  // -------------------------------------------------------------------------
  // 1. Tax-inclusive GST & breakdown math
  // -------------------------------------------------------------------------
  {
    const order = {
      items: [{ productId: "td-01", productName: "Hoodie", size: "L", color: "Black", price: 1990, quantity: 1 }],
      totalAmount: 2090,
      deliveryMethod: "delivery" as const,
    };
    const b5 = invoiceCalc.calculateInvoiceBreakdown(order, 5);
    assert.equal(b5.itemsSubtotal, 1990);
    assert.equal(b5.deliveryFee, 100);
    assert.equal(b5.grandTotal, 2090, "GST must NEVER be added twice on top of tax-inclusive total");
    assert.equal(b5.gstIncludedAmount, 94.76, "5% inclusive GST extracted from ₹1990 = ₹94.76");
    assert.equal(b5.taxableItemsValue, 1895.24);

    const b0 = invoiceCalc.calculateInvoiceBreakdown(order, 0);
    assert.equal(b0.gstRatePercent, 0);
    assert.equal(b0.gstIncludedAmount, 0);
    assert.equal(b0.grandTotal, 2090);
  }
  console.log("  [PASS] 1. Tax-inclusive GST calculation & zero double-taxing");

  // -------------------------------------------------------------------------
  // 2. Payment state classification (PAID vs PENDING vs FAILED)
  // -------------------------------------------------------------------------
  {
    const paid = invoiceCalc.resolveInvoicePaymentState({
      paymentStatus: "paid",
      paymentChannel: "upi",
      status: "completed",
    });
    assert.equal(paid.badgeText, "PAID");
    assert.equal(paid.totalLabel, "TOTAL PAID");

    const cod = invoiceCalc.resolveInvoicePaymentState({
      paymentStatus: "unpaid",
      paymentChannel: "cod",
      status: "confirmed",
    });
    assert.equal(cod.badgeText, "PENDING");
    assert.equal(cod.totalLabel, "PAYABLE ON DELIVERY");

    const failed = invoiceCalc.resolveInvoicePaymentState({
      paymentStatus: "failed",
      paymentChannel: "card",
      status: "payment_failed",
    });
    assert.equal(failed.badgeText, "FAILED");
    assert.equal(failed.bannerTitle, "PAYMENT FAILED");
    assert.equal(failed.totalLabel, "ORDER TOTAL (UNPAID)");
  }
  console.log("  [PASS] 2. PAID / PENDING / FAILED status classification");

  // -------------------------------------------------------------------------
  // 3. Server PDFKit generation: PAID, zero leaked HMAC signatures, logo & ₹ font embedded
  // -------------------------------------------------------------------------
  const secretSig = "deadbeefcafebabe11223344556677889900aabbccddeeff0011223344556677";
  const paidOrder: import("../pdfInvoice").PdfOrderPayload = {
    id: "ORD-TESTPAID01",
    billNumber: "BILL-TD-2026-000101",
    customerName: "Aarav Krishnamoorthy",
    customerPhone: "+91 98765 43210",
    customerEmail: "aarav@example.com",
    customerAddress: "42 Cathedral Garden Road, Nungambakkam, Chennai, Tamil Nadu 600034",
    deliveryMethod: "delivery",
    items: [
      {
        productId: "td-01",
        productName: "Obsidian Heavyweight Oversized Tee (280 GSM)",
        size: "L",
        color: "Pitch Black",
        price: 1299,
        quantity: 2,
      },
    ],
    totalAmount: 2698,
    status: "completed",
    createdAt: "2026-12-05T12:54:00.000Z",
    paymentChannel: "upi",
    paymentMethod: "Razorpay UPI",
    paymentStatus: "paid",
    transactionId: "pay_LiveTest123456",
    razorpayOrderId: "order_LiveTest987654",
    razorpayPaymentId: "pay_LiveTest123456",
    razorpaySignature: secretSig,
    razorpayMeUrl: "https://razorpay.me/@johnraj",
    gatewayConfirmedAt: "2026-12-05T12:54:12.000Z",
  };

  const paidBuf = await pdfInvoice.generateInvoicePdfBuffer(paidOrder, "₹", "THREAD DEN");
  assert.ok(paidBuf.subarray(0, 5).toString("latin1") === "%PDF-", "Must start with %PDF-");
  const paidStats = extractPdfPageCountAndStreams(paidBuf);
  assert.equal(paidStats.pageCount, 1, "Single-item invoice fits cleanly on 1 page");
  assert.ok(!paidStats.rawLatin1.includes(secretSig), "Must NEVER leak HMAC signature");
  assert.ok(!paidStats.combinedContent.includes("HMAC"), "Must NEVER render HMAC label");
  assert.ok(
    paidStats.rawLatin1.includes("DejaVuSans") &&
      paidStats.rawLatin1.includes("DejaVuSans-Bold"),
    "Unicode DejaVuSans fonts must be embedded for ₹ rendering"
  );
  assert.ok(
    paidStats.rawLatin1.includes("/Subtype /Image"),
    "Actual Thread Den PNG logo image must be embedded inside PDF"
  );
  console.log("  [PASS] 3. Server PDFKit PAID invoice (logo + Unicode font + 0 leaked secrets)");

  // -------------------------------------------------------------------------
  // 4. Server PDFKit FAILED & PENDING & GST_RATE_PERCENT=0 & optional GSTIN
  // -------------------------------------------------------------------------
  const prevGstRate = process.env.GST_RATE_PERCENT;
  const prevGstin = process.env.MERCHANT_GSTIN;
  try {
    process.env.GST_RATE_PERCENT = "0";
    delete process.env.MERCHANT_GSTIN;

    const failedBuf = await pdfInvoice.generateInvoicePdfBuffer(
      {
        ...paidOrder,
        id: "ORD-TESTFAIL01",
        billNumber: "BILL-TD-2026-000102",
        status: "payment_failed",
        paymentStatus: "failed",
        razorpayPaymentId: undefined,
        razorpaySignature: undefined,
      },
      "₹",
      "THREAD DEN"
    );
    assert.ok(failedBuf.subarray(0, 5).toString("latin1") === "%PDF-");
    assert.equal(extractPdfPageCountAndStreams(failedBuf).pageCount, 1);

    process.env.GST_RATE_PERCENT = "5";
    process.env.MERCHANT_GSTIN = "33AABCT1234F1Z5";
    const gstBuf = await pdfInvoice.generateInvoicePdfBuffer(paidOrder, "₹", "THREAD DEN");
    assert.ok(gstBuf.subarray(0, 5).toString("latin1") === "%PDF-");
  } finally {
    if (prevGstRate === undefined) delete process.env.GST_RATE_PERCENT;
    else process.env.GST_RATE_PERCENT = prevGstRate;
    if (prevGstin === undefined) delete process.env.MERCHANT_GSTIN;
    else process.env.MERCHANT_GSTIN = prevGstin;
  }
  console.log("  [PASS] 4. FAILED state + configurable GST rate + optional GSTIN");

  // -------------------------------------------------------------------------
  // 5. Long customer name/address & Multi-item Multi-page Pagination
  // -------------------------------------------------------------------------
  const longItems = Array.from({ length: 18 }, (_, i) => ({
    productId: `td-${i + 1}`,
    productName: `Thread Den Signature Heavyweight Streetwear Garment #${i + 1} (Limited Drop)`,
    size: i % 2 === 0 ? "XL" : "L",
    color: i % 2 === 0 ? "Washed Charcoal" : "Vintage Bone",
    price: 1199 + i * 50,
    quantity: 1,
  }));
  const multiSubtotal = longItems.reduce((s, x) => s + x.price * x.quantity, 0);
  const multiPageOrder: import("../pdfInvoice").PdfOrderPayload = {
    ...paidOrder,
    id: "ORD-MULTIPAGE18",
    billNumber: "BILL-TD-2026-000188",
    customerName: "Venkatesh Subramania Balakrishnan Thirunavukkarasu",
    customerAddress:
      "Flat 14B, Emerald Towers, Wing C, 128 Sardar Patel Road, Adyar Industrial Estate Opposite Block, Guindy, Chennai, Tamil Nadu 600032, India",
    items: longItems,
    totalAmount: multiSubtotal + 100,
  };
  const multiBuf = await pdfInvoice.generateInvoicePdfBuffer(multiPageOrder, "₹", "THREAD DEN");
  const multiStats = extractPdfPageCountAndStreams(multiBuf);
  assert.ok(multiStats.pageCount >= 2, `18-item invoice must span >= 2 pages (got ${multiStats.pageCount})`);
  console.log(`  [PASS] 5. Long customer name/address + multi-page layout (${multiStats.pageCount} pages)`);

  // -------------------------------------------------------------------------
  // 6. Client jsPDF generator parity (no HMAC signature, accurate breakdown, multi-page)
  // -------------------------------------------------------------------------
  {
    const jsPdfRes = clientPdf.generateOrderPDF(
      {
        ...multiPageOrder,
        paymentStatus: "paid",
      } as any,
      { brandName: "THREAD DEN", currencySymbol: "₹" }
    );
    assert.ok(jsPdfRes.base64.length > 1000);
    const decodedClient = Buffer.from(jsPdfRes.base64, "base64").toString("latin1");
    assert.ok(decodedClient.startsWith("%PDF-"));
    assert.ok(!decodedClient.includes(secretSig), "Client jsPDF must NOT leak HMAC signature");
    assert.ok(jsPdfRes.doc.getNumberOfPages() >= 2, "Client jsPDF multi-item order paginates cleanly");
  }
  console.log("  [PASS] 6. Client jsPDF multi-page output & 0 leaked HMAC signature");

  // -------------------------------------------------------------------------
  // 7. Authoritative PostgreSQL Order Fidelity (ignores tampered client payload & clientPdfBase64)
  // -------------------------------------------------------------------------
  const canonicalOrderRow: MemOrder = {
    id: "ORD-PG999111",
    user_id: "usr_cust_1",
    customer_name: "Canonical DB Buyer",
    customer_phone: "+91 90000 11111",
    customer_email: "buyer@threadden.test",
    customer_address: "12 MG Road, Indiranagar, Bengaluru 560038",
    delivery_method: "delivery",
    items: [
      {
        productId: "td-01",
        productName: "Canonical Hooded Sweatshirt",
        size: "L",
        color: "Jet Black",
        price: 1990,
        quantity: 1,
      },
    ],
    total_amount: 2090,
    status: "completed",
    created_at: "2026-12-05T13:00:00.000Z",
    payment_method: "Razorpay UPI",
    payment_channel: "upi",
    payment_status: "paid",
    transaction_id: "pay_CanonicalPg001",
    bill_number: "BILL-TD-2026-999111",
    razorpay_order_id: "order_CanonicalPg001",
    razorpay_payment_id: "pay_CanonicalPg001",
    razorpay_signature: secretSig,
    razorpay_me_url: "https://razorpay.me/@johnraj",
  };
  memOrders.set(canonicalOrderRow.id, canonicalOrderRow);

  const app = express();
  app.use(express.json({ limit: "2mb" }));
  pdfInvoice.registerBillPdfRoutes(app);
  notificationRoutes.registerNotificationRoutes(app);

  const server = await new Promise<import("node:http").Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });

  try {
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    const customerToken = pgDb.signAuthToken("usr_cust_1", "customer");

    // POST /api/bills/pdf must ignore tampered client `order` fields and render canonical PG order
    const pdfResp = await originalFetch(`${baseUrl}/api/bills/pdf`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${customerToken}`,
      },
      body: JSON.stringify({
        orderId: canonicalOrderRow.id,
        order: {
          id: canonicalOrderRow.id,
          customerName: "TAMPERED ATTACKER",
          totalAmount: 1,
          items: [{ productName: "FREE ROLEX", size: "M", color: "Gold", price: 1, quantity: 1 }],
        },
      }),
    });
    assert.equal(pdfResp.status, 200);
    assert.equal(pdfResp.headers.get("content-type"), "application/pdf");
    const serverPdfBuf = Buffer.from(await pdfResp.arrayBuffer());
    assert.ok(serverPdfBuf.subarray(0, 5).toString("latin1") === "%PDF-");
    assert.ok(!serverPdfBuf.toString("latin1").includes("TAMPERED ATTACKER"));
    assert.ok(!serverPdfBuf.toString("latin1").includes(secretSig));

    // Also verify POST /api/notifications/order-dispatch attaches authoritative server PDF (ignoring fake clientPdfBase64)
    const fakePdfBase64 = Buffer.from("%PDF-1.4\n%TAMPERED_CLIENT_PDF\n").toString("base64");
    capturedEmails.length = 0;
    const dispatchResp = await originalFetch(`${baseUrl}/api/notifications/order-dispatch`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${customerToken}`,
      },
      body: JSON.stringify({
        orderId: canonicalOrderRow.id,
        forceResend: true,
        clientPdfBase64: fakePdfBase64,
        clientPdfFilename: "Evil.pdf",
      }),
    });
    assert.equal(dispatchResp.status, 200);
    const dispatchJson = (await dispatchResp.json()) as any;
    assert.equal(dispatchJson.pdfGenerated, true);
    assert.ok(dispatchJson.pdfUrl, "Signed pdfUrl must be returned");
    assert.ok(capturedEmails.length >= 1, "Email dispatch should include PDF attachment");
    for (const email of capturedEmails) {
      const att = email.attachments?.[0];
      assert.ok(att, "PDF attachment expected on dispatched emails");
      const attBuf = Buffer.from(att.content, "base64");
      assert.ok(
        !attBuf.toString("latin1").includes("TAMPERED_CLIENT_PDF"),
        "Server dispatch must NEVER attach tampered client PDF bytes"
      );
      assert.ok(attBuf.subarray(0, 5).toString("latin1") === "%PDF-");
    }

    // Download via signed /api/bills/:billNumber.pdf?token=...
    const signedPath = new URL(dispatchJson.pdfUrl).pathname + new URL(dispatchJson.pdfUrl).search;
    const signedResp = await originalFetch(`${baseUrl}${signedPath}`);
    assert.equal(signedResp.status, 200);
    assert.equal(signedResp.headers.get("content-type"), "application/pdf");
    const signedBuf = Buffer.from(await signedResp.arrayBuffer());
    assert.ok(signedBuf.subarray(0, 5).toString("latin1") === "%PDF-");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  console.log("  [PASS] 7. PostgreSQL fidelity, signed PDF download route & email attachment verification");

  // -------------------------------------------------------------------------
  // 8. Generate visual inspection previews if requested via INVOICE_PREVIEW_DIR
  // -------------------------------------------------------------------------
  const previewDir = process.env.INVOICE_PREVIEW_DIR?.trim();
  if (previewDir) {
    fs.mkdirSync(previewDir, { recursive: true });
    fs.writeFileSync(`${previewDir}/preview_paid.pdf`, paidBuf);
    const pendingCodBuf = await pdfInvoice.generateInvoicePdfBuffer(
      {
        ...paidOrder,
        id: "ORD-COD101",
        billNumber: "BILL-TD-2026-COD101",
        paymentChannel: "cod",
        paymentMethod: "Cash on Delivery (COD)",
        paymentStatus: "unpaid",
        status: "confirmed",
        razorpayOrderId: undefined,
        razorpayPaymentId: undefined,
        razorpayMeUrl: undefined,
        transactionId: "COD-88990011",
      },
      "₹",
      "THREAD DEN"
    );
    fs.writeFileSync(`${previewDir}/preview_pending_cod.pdf`, pendingCodBuf);
    const failedVisualBuf = await pdfInvoice.generateInvoicePdfBuffer(
      {
        ...paidOrder,
        id: "ORD-FAIL101",
        billNumber: "BILL-TD-2026-FAIL101",
        paymentChannel: "card",
        paymentMethod: "Razorpay Card",
        paymentStatus: "failed",
        status: "payment_failed",
        razorpayPaymentId: undefined,
        razorpayMeUrl: undefined,
        transactionId: undefined,
      },
      "₹",
      "THREAD DEN"
    );
    fs.writeFileSync(`${previewDir}/preview_failed.pdf`, failedVisualBuf);
    fs.writeFileSync(`${previewDir}/preview_multipage.pdf`, multiBuf);
  }

  console.log("All Thread Den PDF invoice tests PASSED!");
}

runTests().catch((err) => {
  console.error("invoicePdf.test.ts FAILED:", err);
  process.exit(1);
});
