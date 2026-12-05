import crypto from "node:crypto";
import type { PoolClient } from "pg";
import {
  ensurePgSchema,
  GUEST_ORDER_TOKEN_TTL_DAYS,
  isPostgresConfigured,
} from "./pgDb";
import {
  dispatchOrderNotificationsToUser,
  type DispatchOrderPayload,
  type OrderDispatchResponse,
} from "./notificationRoutes";
import type { PdfOrderItem } from "./pdfInvoice";

export class OrderValidationError extends Error {
  statusCode: number;
  constructor(message: string) {
    super(message);
    this.name = "OrderValidationError";
    this.statusCode = 400;
  }
}

export class InsufficientStockError extends Error {
  statusCode: number;
  constructor(message: string) {
    super(message);
    this.name = "InsufficientStockError";
    this.statusCode = 409;
  }
}

export class PaymentConflictError extends Error {
  statusCode: number;
  constructor(message: string) {
    super(message);
    this.name = "PaymentConflictError";
    this.statusCode = 409;
  }
}

export interface PersistedPaymentSession {
  orderId: string;
  localOrderId: string;
  userId?: string;
  guestTokenHash?: string;
  billNumber: string;
  amount: number;
  amountInPaise: number;
  currency: string;
  currencySymbol: string;
  brandName: string;
  paymentChannel: "upi" | "card" | "cod";
  deliveryMethod: "pickup" | "delivery";
  customer: {
    name: string;
    email: string;
    phone: string;
    address?: string;
  };
  items: PdfOrderItem[];
  razorpayMeUrl: string;
  paymentLinkId?: string;
  paymentLinkUrl?: string;
  upiIntentUrl?: string;
  autoAmountMode: string;
  createdAtMs: number;
  gatewayConfirmed: boolean;
  verificationStatus: string;
  submittedReference?: string;
  razorpayPaymentId?: string;
  razorpaySignature?: string;
  verificationSource?: string;
  confirmedAt?: string;
  baseUrl?: string;
  dispatchResult?: OrderDispatchResponse;
}

export function mapDbSessionRow(row: any): PersistedPaymentSession {
  const customerObj =
    row.customer_json && typeof row.customer_json === "object" ? row.customer_json : {};
  return {
    orderId: String(row.order_id),
    localOrderId: String(row.local_order_id),
    userId: row.user_id || undefined,
    guestTokenHash: row.guest_token_hash || undefined,
    billNumber: String(row.bill_number),
    amount: Number(row.amount ?? 0),
    amountInPaise: Number(row.amount_in_paise ?? 0),
    currency: String(row.currency || "INR"),
    currencySymbol: String(row.currency_symbol || "₹"),
    brandName: String(row.brand_name || "THREAD DEN"),
    paymentChannel:
      row.payment_channel === "card"
        ? "card"
        : row.payment_channel === "cod"
        ? "cod"
        : "upi",
    deliveryMethod: row.delivery_method === "pickup" ? "pickup" : "delivery",
    customer: {
      name: String(customerObj.name || ""),
      email: String(customerObj.email || ""),
      phone: String(customerObj.phone || ""),
      address: customerObj.address ? String(customerObj.address) : undefined,
    },
    items: Array.isArray(row.items_json) ? row.items_json : [],
    razorpayMeUrl: String(row.razorpay_me_url || ""),
    paymentLinkId: row.payment_link_id || undefined,
    paymentLinkUrl: row.payment_link_url || undefined,
    upiIntentUrl: row.upi_intent_url || undefined,
    autoAmountMode: String(row.auto_amount_mode || "razorpay_checkout"),
    createdAtMs: row.created_ts ? new Date(row.created_ts).getTime() : Date.now(),
    gatewayConfirmed: Boolean(row.gateway_confirmed),
    verificationStatus: String(row.verification_status || "pending"),
    submittedReference: row.submitted_reference || undefined,
    razorpayPaymentId: row.razorpay_payment_id || undefined,
    razorpaySignature: row.razorpay_signature || undefined,
    verificationSource: row.verification_source || undefined,
    confirmedAt: row.confirmed_at || undefined,
    baseUrl: row.base_url || undefined,
    dispatchResult:
      row.dispatch_result && typeof row.dispatch_result === "object"
        ? row.dispatch_result
        : undefined,
  };
}

export interface CanonicalOrderItem extends PdfOrderItem {
  brandId?: string;
  brandName?: string;
}

export interface CanonicalOrderPricingResult {
  items: CanonicalOrderItem[];
  subtotal: number;
  deliveryFee: number;
  totalAmount: number;
  totalAmountInPaise: number;
}

/**
 * Validates order line items against PostgreSQL `products`, verifies product existence,
 * availability, sizes, and stock, calculates canonical prices/totals strictly from database
 * product pricing (never trusting client-supplied prices or totals), and optionally deducts
 * inventory atomically in deterministic product-ID order.
 */
export async function validateAndPriceOrderItemsTx(
  client: PoolClient,
  rawItems: Array<{
    productId?: unknown;
    quantity?: unknown;
    size?: unknown;
    color?: unknown;
  }>,
  deliveryMethod: "pickup" | "delivery",
  options?: { deductStock?: boolean }
): Promise<CanonicalOrderPricingResult> {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    throw new OrderValidationError("At least one order item is required.");
  }
  if (rawItems.length > 50) {
    throw new OrderValidationError("Too many line items in a single order.");
  }

  const parsedInputs: Array<{
    productId: string;
    quantity: number;
    size: string;
    color: string;
  }> = [];
  const normalizedQuantities = new Map<string, number>();

  for (const raw of rawItems) {
    const productId = String(raw?.productId || "").trim();
    const rawQty = Number(raw?.quantity);
    if (!productId || !Number.isInteger(rawQty) || rawQty <= 0 || rawQty > 100) {
      throw new OrderValidationError(
        "Each order item must specify a valid productId and positive integer quantity (1–100)."
      );
    }
    const size = String(raw?.size || "").trim();
    const color = String(raw?.color || "").trim() || "Standard";
    parsedInputs.push({ productId, quantity: rawQty, size, color });
    normalizedQuantities.set(productId, (normalizedQuantities.get(productId) || 0) + rawQty);
  }

  const sortedProductIds = Array.from(normalizedQuantities.keys()).sort();
  const lockedProducts = new Map<string, any>();

  for (const productId of sortedProductIds) {
    const totalQty = normalizedQuantities.get(productId)!;
    const prodRes = await client.query(
      `SELECT id, name, price, stock_count, is_available, sizes, brand_id, brand_name
       FROM products
       WHERE id = $1
       FOR UPDATE`,
      [productId]
    );
    if (prodRes.rows.length === 0) {
      throw new InsufficientStockError(
        `Product "${productId}" does not exist or is no longer available.`
      );
    }
    const prod = prodRes.rows[0];
    const availableStock = Number(prod.stock_count ?? 0);
    if (!prod.is_available || availableStock < totalQty) {
      throw new InsufficientStockError(
        `Insufficient stock for "${prod.name}". Only ${availableStock} unit(s) remaining.`
      );
    }
    const catalogPrice = Number(prod.price);
    if (!Number.isFinite(catalogPrice) || catalogPrice <= 0) {
      throw new OrderValidationError(
        `Product "${prod.name}" does not have a valid catalog price.`
      );
    }
    lockedProducts.set(productId, prod);
  }

  const canonicalItems: CanonicalOrderItem[] = [];
  let subtotal = 0;

  for (const item of parsedInputs) {
    const prod = lockedProducts.get(item.productId)!;
    const allowedSizes = Array.isArray(prod.sizes)
      ? prod.sizes.map((s: unknown) => String(s).trim()).filter(Boolean)
      : [];

    let canonicalSize = item.size;
    if (allowedSizes.length > 0) {
      const matched = allowedSizes.find(
        (s: string) => s.toLowerCase() === item.size.toLowerCase()
      );
      if (!matched) {
        throw new OrderValidationError(
          `Invalid size "${item.size || "none"}" for "${prod.name}". Available sizes: ${allowedSizes.join(", ")}.`
        );
      }
      canonicalSize = matched;
    } else if (!canonicalSize) {
      canonicalSize = "Free Size";
    }

    const unitPrice = Math.round(Number(prod.price) * 100) / 100;
    subtotal += unitPrice * item.quantity;

    canonicalItems.push({
      productId: String(prod.id),
      productName: String(prod.name),
      size: canonicalSize,
      color: item.color,
      price: unitPrice,
      quantity: item.quantity,
      ...(prod.brand_id ? { brandId: String(prod.brand_id) } : {}),
      ...(prod.brand_name ? { brandName: String(prod.brand_name) } : {}),
    });
  }

  subtotal = Math.round(subtotal * 100) / 100;
  const deliveryFee = deliveryMethod === "delivery" ? 100 : 0;
  const totalAmount = Math.round((subtotal + deliveryFee) * 100) / 100;
  const totalAmountInPaise = Math.round(totalAmount * 100);

  if (options?.deductStock) {
    for (const productId of sortedProductIds) {
      const totalQty = normalizedQuantities.get(productId)!;
      await client.query(
        `UPDATE products
         SET stock_count = GREATEST(0, stock_count - $1),
             is_available = (GREATEST(0, stock_count - $1) > 0),
             updated_at = NOW()
         WHERE id = $2`,
        [totalQty, productId]
      );
    }
  }

  return {
    items: canonicalItems,
    subtotal,
    deliveryFee,
    totalAmount,
    totalAmountInPaise,
  };
}

function normalizeComparableItemMap(
  rawItems: Array<{
    productId?: unknown;
    quantity?: unknown;
    size?: unknown;
    color?: unknown;
  }>
): Map<string, number> {
  const map = new Map<string, number>();
  for (const raw of rawItems || []) {
    const productId = String(raw?.productId || "").trim();
    const size = String(raw?.size || "Free Size").trim().toLowerCase();
    const color = (String(raw?.color || "Standard").trim() || "Standard").toLowerCase();
    const qty = Math.floor(Number(raw?.quantity || 0));
    if (!productId || !Number.isFinite(qty) || qty <= 0) continue;
    const key = `${productId}::${size}::${color}`;
    map.set(key, (map.get(key) || 0) + qty);
  }
  return map;
}

function normalizedPhoneCompareKey(phone?: string): string {
  const digits = String(phone || "").replace(/[^0-9]/g, "");
  return digits.length > 10 ? digits.slice(-10) : digits;
}

function normalizeWhitespaceLower(val?: string | null): string {
  return String(val || "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

export function verifyOrderItemsAndDeliveryMatch(
  submittedItems: Array<{
    productId?: unknown;
    quantity?: unknown;
    size?: unknown;
    color?: unknown;
  }>,
  submittedDeliveryMethod: "pickup" | "delivery",
  expectedItems: Array<{
    productId?: unknown;
    quantity?: unknown;
    size?: unknown;
    color?: unknown;
  }>,
  expectedDeliveryMethod: string
): void {
  const normalizedExpectedDelivery: "pickup" | "delivery" =
    expectedDeliveryMethod === "pickup" ? "pickup" : "delivery";
  if (submittedDeliveryMethod !== normalizedExpectedDelivery) {
    throw new OrderValidationError(
      "Order delivery method does not match the original payment session."
    );
  }

  const submittedMap = normalizeComparableItemMap(submittedItems);
  const expectedMap = normalizeComparableItemMap(expectedItems);

  if (submittedMap.size !== expectedMap.size) {
    throw new OrderValidationError(
      "Order items do not match the original payment session."
    );
  }

  for (const [key, expectedQty] of expectedMap.entries()) {
    if (submittedMap.get(key) !== expectedQty) {
      throw new OrderValidationError(
        "Order item quantities, sizes, colors, or products do not match the original payment session."
      );
    }
  }
}

export function verifyOrderMatchesPaymentSession(params: {
  sessionRow: any;
  pricingItems: CanonicalOrderItem[];
  pricingTotalAmountInPaise: number;
  deliveryMethod: "pickup" | "delivery";
  customerName?: string;
  customerPhone?: string;
  customerEmail?: string;
  customerAddress?: string;
  currency?: string;
  razorpaySignature?: string;
}): void {
  const { sessionRow, pricingItems, pricingTotalAmountInPaise, deliveryMethod } = params;

  const sessionCurrency = String(sessionRow.currency || "INR").trim().toUpperCase();
  const submittedCurrency = String(params.currency || "INR").trim().toUpperCase();
  if (submittedCurrency !== sessionCurrency) {
    throw new OrderValidationError(
      "Order currency does not match the verified payment session currency."
    );
  }

  if (Number(sessionRow.amount_in_paise) !== pricingTotalAmountInPaise) {
    throw new OrderValidationError(
      "Order total does not match verified payment session amount."
    );
  }

  const sessionItems = Array.isArray(sessionRow.items_json) ? sessionRow.items_json : [];
  if (sessionItems.length > 0) {
    verifyOrderItemsAndDeliveryMatch(
      pricingItems,
      deliveryMethod,
      sessionItems,
      String(sessionRow.delivery_method || "delivery")
    );
  } else if (
    sessionRow.delivery_method &&
    (sessionRow.delivery_method === "pickup" ? "pickup" : "delivery") !== deliveryMethod
  ) {
    throw new OrderValidationError(
      "Order delivery method does not match the original payment session."
    );
  }

  if (
    params.razorpaySignature &&
    sessionRow.razorpay_signature &&
    String(params.razorpaySignature).trim() !== String(sessionRow.razorpay_signature).trim()
  ) {
    throw new OrderValidationError(
      "Razorpay signature does not match the verified payment session."
    );
  }

  const customerObj =
    sessionRow.customer_json && typeof sessionRow.customer_json === "object"
      ? sessionRow.customer_json
      : {};

  if (customerObj.email && params.customerEmail !== undefined) {
    if (
      normalizeWhitespaceLower(customerObj.email) !==
      normalizeWhitespaceLower(params.customerEmail)
    ) {
      throw new OrderValidationError(
        "Customer email does not match the original payment session."
      );
    }
  }

  if (customerObj.phone && normalizedPhoneCompareKey(customerObj.phone).length >= 7 && params.customerPhone !== undefined) {
    if (
      normalizedPhoneCompareKey(customerObj.phone) !==
      normalizedPhoneCompareKey(params.customerPhone)
    ) {
      throw new OrderValidationError(
        "Customer phone number does not match the original payment session."
      );
    }
  }

  if (customerObj.name && params.customerName !== undefined) {
    if (
      normalizeWhitespaceLower(customerObj.name) !==
      normalizeWhitespaceLower(params.customerName)
    ) {
      throw new OrderValidationError(
        "Customer name does not match the original payment session."
      );
    }
  }

  if (deliveryMethod === "delivery" && customerObj.address) {
    if (
      !params.customerAddress ||
      normalizeWhitespaceLower(customerObj.address) !==
        normalizeWhitespaceLower(params.customerAddress)
    ) {
      throw new OrderValidationError(
        "Delivery address does not match the original payment session."
      );
    }
  }
}

/**
 * Validate and deduct inventory stock atomically in deterministic product-ID order
 * to avoid row lock deadlocks under concurrent checkouts.
 */
export async function deductStockForOrderItems(
  client: PoolClient,
  items: Array<{ productId?: string; quantity?: number }>
): Promise<void> {
  const normalizedQuantities = new Map<string, number>();
  for (const item of items) {
    const productId = String(item?.productId || "").trim();
    const qty = Math.floor(Number(item?.quantity || 0));
    if (!productId || !Number.isFinite(qty) || qty <= 0) {
      throw new InsufficientStockError("Invalid product or quantity in order items.");
    }
    normalizedQuantities.set(productId, (normalizedQuantities.get(productId) || 0) + qty);
  }

  const sortedProductIds = Array.from(normalizedQuantities.keys()).sort();

  for (const productId of sortedProductIds) {
    const totalQty = normalizedQuantities.get(productId)!;
    const prodRes = await client.query(
      "SELECT id, name, stock_count, is_available FROM products WHERE id = $1 FOR UPDATE",
      [productId]
    );
    if (prodRes.rows.length === 0) {
      throw new InsufficientStockError(
        `Product "${productId}" does not exist or is no longer available.`
      );
    }
    const prod = prodRes.rows[0];
    const availableStock = Number(prod.stock_count ?? 0);
    if (!prod.is_available || availableStock < totalQty) {
      throw new InsufficientStockError(
        `Insufficient stock for "${prod.name}". Only ${availableStock} unit(s) remaining.`
      );
    }
  }

  for (const productId of sortedProductIds) {
    const totalQty = normalizedQuantities.get(productId)!;
    await client.query(
      `UPDATE products
       SET stock_count = GREATEST(0, stock_count - $1),
           is_available = (GREATEST(0, stock_count - $1) > 0),
           updated_at = NOW()
       WHERE id = $2`,
      [totalQty, productId]
    );
  }
}

export async function enqueueOutboxDispatchTx(
  client: PoolClient,
  params: {
    order: DispatchOrderPayload;
    currencySymbol: string;
    brandName: string;
    baseUrl?: string;
    eventType?: string;
  }
): Promise<void> {
  const jobId = `outbox_${params.order.id}`;
  await client.query(
    `INSERT INTO fulfillment_outbox (
      id, order_id, event_type, status, payload_json, next_retry_at, updated_at
    ) VALUES (
      $1, $2, $3, 'pending', $4::jsonb, NOW(), NOW()
    )
    ON CONFLICT (order_id) DO NOTHING`,
    [
      jobId,
      params.order.id,
      params.eventType || "order_fulfillment_dispatch",
      JSON.stringify({
        order: params.order,
        currencySymbol: params.currencySymbol || "₹",
        brandName: params.brandName || "THREAD DEN",
        baseUrl: params.baseUrl || undefined,
      }),
    ]
  );
}

/**
 * Atomically confirm a Razorpay gateway payment inside PostgreSQL:
 * - Prevents cross-order payment_id replay
 * - Ensures idempotency across webhooks / SDK / polling / serverless instances
 * - Creates/updates the order record as paid and deducts stock ONCE (`stock_deducted = TRUE`)
 * - Enqueues fulfillment dispatch in `fulfillment_outbox` inside the same transaction
 */
export async function confirmGatewayPaymentTransactional(params: {
  razorpayOrderId: string;
  paymentId: string;
  signature?: string;
  verificationSource: string;
  baseUrl?: string;
  razorpayHandle: string;
}): Promise<{
  session: PersistedPaymentSession;
  alreadyConfirmed: boolean;
  dispatchResult?: OrderDispatchResponse;
}> {
  const pool = await ensurePgSchema();
  const client = await pool.connect();
  const confirmedAt = new Date().toISOString();

  try {
    await client.query("BEGIN");

    // 1. Lock the payment session row
    const sessRes = await client.query(
      "SELECT * FROM payment_sessions WHERE order_id = $1 FOR UPDATE",
      [params.razorpayOrderId]
    );
    if (sessRes.rows.length === 0) {
      throw new Error(`Payment session ${params.razorpayOrderId} not found.`);
    }

    const sessionRow = sessRes.rows[0];

    // 2. Ensure this razorpay_payment_id has NOT already been confirmed on a DIFFERENT order
    const conflictSess = await client.query(
      `SELECT order_id FROM payment_sessions
       WHERE razorpay_payment_id = $1 AND gateway_confirmed = TRUE AND order_id <> $2
       LIMIT 1`,
      [params.paymentId, params.razorpayOrderId]
    );
    if (conflictSess.rows.length > 0) {
      throw new PaymentConflictError(
        `Razorpay payment ${params.paymentId} is already bound to another order.`
      );
    }

    const conflictOrd = await client.query(
      `SELECT id, razorpay_order_id FROM orders
       WHERE razorpay_payment_id = $1 AND payment_status = 'paid'
         AND id <> $2 AND (razorpay_order_id IS NULL OR razorpay_order_id <> $3)
       LIMIT 1`,
      [params.paymentId, sessionRow.local_order_id, params.razorpayOrderId]
    );
    if (conflictOrd.rows.length > 0) {
      throw new PaymentConflictError(
        `Razorpay payment ${params.paymentId} has already been applied to order ${conflictOrd.rows[0].id}.`
      );
    }

    // 3. If already confirmed for THIS session, ensure outbox result is returned idempotently
    if (sessionRow.gateway_confirmed) {
      const mapped = mapDbSessionRow(sessionRow);
      const outboxRes = await client.query(
        "SELECT result_json FROM fulfillment_outbox WHERE order_id = $1 LIMIT 1",
        [mapped.localOrderId]
      );
      await client.query("COMMIT");
      return {
        session: mapped,
        alreadyConfirmed: true,
        dispatchResult:
          mapped.dispatchResult ||
          (outboxRes.rows[0]?.result_json as OrderDispatchResponse | undefined),
      };
    }

    // 4. Mark payment_session confirmed atomically
    const updatedSessRes = await client.query(
      `UPDATE payment_sessions
       SET gateway_confirmed = TRUE,
           verification_status = 'verified',
           razorpay_payment_id = $1,
           razorpay_signature = COALESCE($2, razorpay_signature),
           verification_source = $3,
           confirmed_at = $4,
           base_url = COALESCE($5, base_url),
           updated_at = NOW()
       WHERE order_id = $6
       RETURNING *`,
      [
        params.paymentId,
        params.signature || null,
        params.verificationSource,
        confirmedAt,
        params.baseUrl || null,
        params.razorpayOrderId,
      ]
    );
    const session = mapDbSessionRow(updatedSessRes.rows[0]);

    const paymentMethodLabel =
      session.paymentChannel === "card"
        ? `Razorpay Card (${params.razorpayHandle})`
        : `Razorpay UPI (${params.razorpayHandle})`;

    const createdAtDisplay = new Date().toLocaleDateString("en-IN", {
      day: "numeric",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });

    // 5. Upsert / lock order & perform atomic one-time stock deduction
    const existingOrderRes = await client.query(
      `SELECT * FROM orders
       WHERE id = $1 OR razorpay_order_id = $2
       FOR UPDATE`,
      [session.localOrderId, session.orderId]
    );

    let effectiveOrderId = session.localOrderId;
    let effectiveDispatchPayload: DispatchOrderPayload;

    if (existingOrderRes.rows.length > 0) {
      const ordRow = existingOrderRes.rows[0];
      effectiveOrderId = String(ordRow.id);

      if (ordRow.stock_deducted === false && Array.isArray(ordRow.items) && ordRow.items.length > 0) {
        await deductStockForOrderItems(client, ordRow.items);
      }

      await client.query(
        `UPDATE orders
         SET payment_status = 'paid',
             payment_method = COALESCE(NULLIF(payment_method, ''), $1),
             razorpay_order_id = COALESCE(NULLIF(razorpay_order_id, ''), $2),
             razorpay_payment_id = $3,
             razorpay_signature = COALESCE($4, razorpay_signature),
             gateway_confirmed_at = COALESCE(NULLIF(gateway_confirmed_at, ''), $5),
             transaction_id = $3,
             is_guest = CASE WHEN user_id IS NULL THEN TRUE ELSE is_guest END,
             stock_deducted = CASE WHEN stock_deducted = FALSE THEN TRUE ELSE stock_deducted END,
             status = CASE WHEN status IN ('pending', 'processing') THEN 'completed' ELSE status END,
             updated_at = NOW()
         WHERE id = $6`,
        [
          paymentMethodLabel,
          session.orderId,
          params.paymentId,
          params.signature || null,
          confirmedAt,
          effectiveOrderId,
        ]
      );

      effectiveDispatchPayload = {
        id: effectiveOrderId,
        customerName: String(ordRow.customer_name || session.customer.name),
        customerPhone: String(ordRow.customer_phone || session.customer.phone),
        customerEmail: ordRow.customer_email || session.customer.email || undefined,
        customerAddress: ordRow.customer_address || session.customer.address || undefined,
        deliveryMethod: ordRow.delivery_method === "pickup" ? "pickup" : "delivery",
        items: Array.isArray(ordRow.items) && ordRow.items.length > 0 ? ordRow.items : session.items,
        totalAmount: Number(ordRow.total_amount ?? session.amount),
        status: "completed",
        createdAt: String(ordRow.created_at || createdAtDisplay),
        paymentChannel: session.paymentChannel === "card" ? "card" : "upi",
        paymentMethod: ordRow.payment_method || paymentMethodLabel,
        paymentStatus: "paid",
        transactionId: params.paymentId,
        billNumber: ordRow.bill_number || session.billNumber,
        razorpayOrderId: session.orderId,
        razorpayPaymentId: params.paymentId,
        razorpaySignature: params.signature,
        razorpayMeUrl: session.paymentLinkUrl || session.razorpayMeUrl,
        gatewayConfirmedAt: confirmedAt,
      };
    } else {
      if (session.items.length > 0) {
        await deductStockForOrderItems(client, session.items);
      }

      effectiveDispatchPayload = {
        id: session.localOrderId,
        customerName: session.customer.name || "Customer",
        customerPhone: session.customer.phone || "",
        customerEmail: session.customer.email || undefined,
        customerAddress:
          session.deliveryMethod === "delivery" ? session.customer.address : undefined,
        deliveryMethod: session.deliveryMethod,
        items: session.items,
        totalAmount: session.amount,
        status: "completed",
        createdAt: createdAtDisplay,
        paymentChannel: session.paymentChannel === "card" ? "card" : "upi",
        paymentMethod: paymentMethodLabel,
        paymentStatus: "paid",
        transactionId: params.paymentId,
        billNumber: session.billNumber,
        razorpayOrderId: session.orderId,
        razorpayPaymentId: params.paymentId,
        razorpaySignature: params.signature,
        razorpayMeUrl: session.paymentLinkUrl || session.razorpayMeUrl,
        gatewayConfirmedAt: confirmedAt,
      };

      await client.query(
        `INSERT INTO orders (
          id, user_id, is_guest, customer_name, customer_phone, customer_email,
          customer_address, delivery_method, items, total_amount, status, created_at,
          payment_method, payment_channel, payment_status, transaction_id,
          bill_number, razorpay_order_id, razorpay_payment_id, razorpay_signature,
          razorpay_me_url, gateway_confirmed_at, stock_deducted
        ) VALUES (
          $1, $2, $3, $4, $5, $6,
          $7, $8, $9::jsonb, $10, $11, $12,
          $13, $14, $15, $16,
          $17, $18, $19, $20,
          $21, $22, TRUE
        )`,
        [
          effectiveDispatchPayload.id,
          session.userId || null,
          !session.userId,
          effectiveDispatchPayload.customerName,
          effectiveDispatchPayload.customerPhone,
          effectiveDispatchPayload.customerEmail || null,
          effectiveDispatchPayload.customerAddress || null,
          effectiveDispatchPayload.deliveryMethod,
          JSON.stringify(effectiveDispatchPayload.items),
          effectiveDispatchPayload.totalAmount,
          effectiveDispatchPayload.status,
          effectiveDispatchPayload.createdAt,
          effectiveDispatchPayload.paymentMethod || null,
          effectiveDispatchPayload.paymentChannel || "upi",
          "paid",
          params.paymentId,
          session.billNumber,
          session.orderId,
          params.paymentId,
          params.signature || null,
          effectiveDispatchPayload.razorpayMeUrl || null,
          confirmedAt,
        ]
      );
    }

    if (!session.userId && session.guestTokenHash) {
      await client.query(
        `INSERT INTO guest_order_tokens (id, order_id, token_hash, expires_at)
         VALUES ($1, $2, $3, NOW() + ($4 * INTERVAL '1 day'))
         ON CONFLICT (order_id) DO NOTHING`,
        [
          `got_${effectiveOrderId}`,
          effectiveOrderId,
          session.guestTokenHash,
          GUEST_ORDER_TOKEN_TTL_DAYS,
        ]
      );
    }

    // 6. Durably enqueue fulfillment notification/PDF generation inside the SAME transaction
    if (effectiveDispatchPayload.items.length > 0 && effectiveDispatchPayload.customerName) {
      await enqueueOutboxDispatchTx(client, {
        order: effectiveDispatchPayload,
        currencySymbol: session.currencySymbol,
        brandName: session.brandName,
        baseUrl: params.baseUrl || session.baseUrl,
        eventType: "paid_order_fulfillment",
      });
    }

    await client.query("COMMIT");
    return {
      session,
      alreadyConfirmed: false,
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Safely reconciles a verified Razorpay webhook payment that has no matching payment_sessions row:
 * - Validates payment uniqueness across all sessions/orders
 * - Locks matching order by razorpay_order_id and validates amount, currency, cancellation state, and payment ID
 * - Deducts stock once (`stock_deducted`) and enqueues outbox dispatch inside the same PostgreSQL transaction
 * - If unmatched or mismatched, records in `unreconciled_payments` (`pending`) for admin reconciliation
 *   and NEVER blindly marks an order paid.
 */
export async function reconcileOrphanWebhookPaymentTransactional(params: {
  paymentId: string;
  razorpayOrderId?: string;
  paymentLinkId?: string;
  eventType: string;
  amountInPaise: number;
  currency: string;
  customerEmail?: string;
  customerPhone?: string;
  signature?: string;
  rawPayload?: unknown;
  confirmedAt: string;
  baseUrl?: string;
  razorpayHandle: string;
}): Promise<{
  reconciled: boolean;
  duplicate?: boolean;
  pendingAdminReconciliation?: boolean;
  orderId?: string;
  reason?: string;
}> {
  const pool = await ensurePgSchema();
  const client = await pool.connect();

  const recordUnreconciledAndCommit = async (reason: string) => {
    await client.query(
      `INSERT INTO unreconciled_payments (
        payment_id, razorpay_order_id, payment_link_id, event_type,
        amount_in_paise, currency, customer_email, customer_phone,
        reason, status, payload_json, updated_at
      ) VALUES (
        $1, $2, $3, $4,
        $5, $6, $7, $8,
        $9, 'pending', $10::jsonb, NOW()
      )
      ON CONFLICT (payment_id) DO NOTHING`,
      [
        params.paymentId,
        params.razorpayOrderId || null,
        params.paymentLinkId || null,
        params.eventType,
        Math.max(0, Math.round(Number(params.amountInPaise || 0))),
        String(params.currency || "INR").toUpperCase(),
        params.customerEmail || null,
        params.customerPhone || null,
        reason,
        JSON.stringify(params.rawPayload ?? {}),
      ]
    );
    await client.query("COMMIT");
    return {
      reconciled: false,
      pendingAdminReconciliation: true,
      reason,
    };
  };

  try {
    await client.query("BEGIN");

    // 1. Check cross-order / cross-session payment ID conflicts under row lock
    const conflictSess = await client.query(
      `SELECT order_id FROM payment_sessions
       WHERE razorpay_payment_id = $1 AND gateway_confirmed = TRUE
       LIMIT 1 FOR UPDATE`,
      [params.paymentId]
    );
    if (
      conflictSess.rows.length > 0 &&
      conflictSess.rows[0].order_id !== params.razorpayOrderId
    ) {
      throw new PaymentConflictError(
        `Razorpay payment ${params.paymentId} is already bound to session ${conflictSess.rows[0].order_id}.`
      );
    }

    const conflictOrd = await client.query(
      `SELECT id, razorpay_order_id FROM orders
       WHERE razorpay_payment_id = $1 AND payment_status = 'paid'
       LIMIT 1 FOR UPDATE`,
      [params.paymentId]
    );
    if (conflictOrd.rows.length > 0) {
      const existingOrd = conflictOrd.rows[0];
      if (
        params.razorpayOrderId &&
        existingOrd.razorpay_order_id === params.razorpayOrderId
      ) {
        await client.query("COMMIT");
        return {
          reconciled: true,
          duplicate: true,
          orderId: String(existingOrd.id),
        };
      }
      throw new PaymentConflictError(
        `Razorpay payment ${params.paymentId} is already bound to order ${existingOrd.id}.`
      );
    }

    if (!params.razorpayOrderId) {
      return await recordUnreconciledAndCommit(
        "Webhook payment has no associated checkout session or razorpay_order_id; queued for admin reconciliation."
      );
    }

    // 2. Lock matching order row exclusively by razorpay_order_id
    const ordRes = await client.query(
      `SELECT * FROM orders WHERE razorpay_order_id = $1 FOR UPDATE`,
      [params.razorpayOrderId]
    );

    if (ordRes.rows.length === 0) {
      return await recordUnreconciledAndCommit(
        `No checkout session or order row matched razorpay_order_id "${params.razorpayOrderId}".`
      );
    }

    const ord = ordRes.rows[0];
    const orderId = String(ord.id);

    if (ord.status === "cancelled") {
      return await recordUnreconciledAndCommit(
        `Matched order ${orderId} is already cancelled; manual admin reconciliation required.`
      );
    }

    const normalizedCurrency = String(params.currency || "").trim().toUpperCase();
    if (normalizedCurrency !== "INR") {
      return await recordUnreconciledAndCommit(
        `Currency mismatch for order ${orderId}: webhook currency "${normalizedCurrency}", expected "INR".`
      );
    }

    const expectedAmountInPaise = Math.round(Number(ord.total_amount ?? 0) * 100);
    if (
      !Number.isFinite(expectedAmountInPaise) ||
      expectedAmountInPaise <= 0 ||
      expectedAmountInPaise !== params.amountInPaise
    ) {
      return await recordUnreconciledAndCommit(
        `Amount mismatch for order ${orderId}: webhook ${params.amountInPaise} paise vs order ${expectedAmountInPaise} paise.`
      );
    }

    if (ord.payment_status === "paid") {
      if (ord.razorpay_payment_id === params.paymentId) {
        await client.query("COMMIT");
        return {
          reconciled: true,
          duplicate: true,
          orderId,
        };
      }
      return await recordUnreconciledAndCommit(
        `Order ${orderId} is already marked paid with payment ${ord.razorpay_payment_id || "unknown"}; conflicting payment ${params.paymentId}.`
      );
    }

    // 3. One-time stock deduction only if explicitly known not yet deducted (FALSE);
    // preserve NULL on legacy pre-migration orders without rewriting historical records.
    const items = Array.isArray(ord.items) ? ord.items : [];
    if (ord.stock_deducted === false && items.length > 0) {
      await deductStockForOrderItems(client, items);
    }

    const paymentMethodLabel =
      ord.payment_channel === "card"
        ? `Razorpay Card (${params.razorpayHandle})`
        : `Razorpay UPI (${params.razorpayHandle})`;

    await client.query(
      `UPDATE orders
       SET payment_status = 'paid',
           payment_method = COALESCE(NULLIF(payment_method, ''), $1),
           razorpay_payment_id = $2,
           razorpay_signature = COALESCE($3, razorpay_signature),
           gateway_confirmed_at = COALESCE(NULLIF(gateway_confirmed_at, ''), $4),
           transaction_id = $2,
           stock_deducted = CASE WHEN stock_deducted = FALSE THEN TRUE ELSE stock_deducted END,
           status = CASE WHEN status IN ('pending', 'processing') THEN 'completed' ELSE status END,
           updated_at = NOW()
       WHERE id = $5`,
      [
        paymentMethodLabel,
        params.paymentId,
        params.signature || null,
        params.confirmedAt,
        orderId,
      ]
    );

    if (items.length > 0 && ord.customer_name) {
      await enqueueOutboxDispatchTx(client, {
        order: {
          id: orderId,
          customerName: String(ord.customer_name),
          customerPhone: String(ord.customer_phone || ""),
          customerEmail: ord.customer_email || undefined,
          customerAddress: ord.customer_address || undefined,
          deliveryMethod: ord.delivery_method === "pickup" ? "pickup" : "delivery",
          items,
          totalAmount: Number(ord.total_amount ?? 0),
          status: "completed",
          createdAt: String(ord.created_at || params.confirmedAt),
          paymentChannel: ord.payment_channel === "card" ? "card" : "upi",
          paymentMethod: ord.payment_method || paymentMethodLabel,
          paymentStatus: "paid",
          transactionId: params.paymentId,
          billNumber: ord.bill_number || undefined,
          razorpayOrderId: params.razorpayOrderId,
          razorpayPaymentId: params.paymentId,
          razorpaySignature: params.signature,
          razorpayMeUrl: ord.razorpay_me_url || undefined,
          gatewayConfirmedAt: params.confirmedAt,
        },
        currencySymbol: "₹",
        brandName: "THREAD DEN",
        baseUrl: params.baseUrl,
        eventType: "paid_order_fulfillment",
      });
    }

    await client.query("COMMIT");
    return {
      reconciled: true,
      duplicate: false,
      orderId,
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

const WORKER_INSTANCE_ID = `worker_${process.pid}_${crypto.randomBytes(3).toString("hex")}`;
const LEASE_HEARTBEAT_MS = 30_000;

/**
 * Claims and executes the fulfillment outbox job for a specific order.
 * Safe against crashes (per-attempt lease token, 30s heartbeat renewal, 2-minute stale lock recovery)
 * and concurrent serverless invocations.
 */
export async function processOutboxJobForOrder(
  orderId: string,
  overrideBaseUrl?: string,
  clientPdf?: { clientPdfBase64?: string; clientPdfFilename?: string }
): Promise<OrderDispatchResponse | null> {
  if (!isPostgresConfigured() || !orderId) return null;

  const pool = await ensurePgSchema();

  // Check if already completed first
  const existing = await pool.query(
    "SELECT status, result_json FROM fulfillment_outbox WHERE order_id = $1 LIMIT 1",
    [orderId]
  );
  if (existing.rows.length > 0 && existing.rows[0].status === "completed") {
    return (existing.rows[0].result_json as OrderDispatchResponse) || null;
  }

  // Unique per-attempt lease token so concurrent workers can never clobber each other
  const leaseToken = `${WORKER_INSTANCE_ID}:${crypto.randomUUID()}`;

  // Atomically claim the job
  const claimRes = await pool.query(
    `UPDATE fulfillment_outbox
     SET status = 'processing',
         locked_at = NOW(),
         locked_by = $1,
         updated_at = NOW()
     WHERE order_id = $2
       AND (
         status = 'pending'
         OR (status = 'failed' AND attempts < max_attempts AND next_retry_at <= NOW())
         OR (status = 'processing' AND (locked_at IS NULL OR locked_at < NOW() - INTERVAL '2 minutes'))
       )
     RETURNING *`,
    [leaseToken, orderId]
  );

  if (claimRes.rows.length === 0) {
    return (existing.rows[0]?.result_json as OrderDispatchResponse) || null;
  }

  const jobRow = claimRes.rows[0];
  const payload = (jobRow.payload_json || {}) as {
    order?: DispatchOrderPayload;
    currencySymbol?: string;
    brandName?: string;
    baseUrl?: string;
  };

  if (!payload.order || !payload.order.id) {
    await pool.query(
      `UPDATE fulfillment_outbox
       SET status = 'failed',
           attempts = max_attempts,
           last_error = 'Missing order payload in outbox job.',
           locked_at = NULL,
           locked_by = NULL,
           updated_at = NOW()
       WHERE id = $1 AND status = 'processing' AND locked_by = $2`,
      [jobRow.id, leaseToken]
    );
    return null;
  }

  let leaseLost = false;
  const heartbeatTimer = setInterval(() => {
    void pool
      .query(
        `UPDATE fulfillment_outbox
         SET locked_at = NOW(),
             updated_at = NOW()
         WHERE id = $1 AND status = 'processing' AND locked_by = $2
         RETURNING id`,
        [jobRow.id, leaseToken]
      )
      .then((hbRes) => {
        if (hbRes.rows.length === 0) {
          leaseLost = true;
        }
      })
      .catch(() => {
        // Ignore transient DB heartbeat error; completion check enforces locked_by ownership
      });
  }, LEASE_HEARTBEAT_MS);
  heartbeatTimer.unref();

  try {
    const fullDispatch = await dispatchOrderNotificationsToUser({
      order: payload.order,
      currencySymbol: payload.currencySymbol || "₹",
      brandName: payload.brandName || "THREAD DEN",
      baseUrl: overrideBaseUrl || payload.baseUrl,
      clientPdfBase64: clientPdf?.clientPdfBase64,
      clientPdfFilename: clientPdf?.clientPdfFilename,
      eventKey: jobRow.event_type || undefined,
      workerId: leaseToken,
    });

    const {
      generatedBillText: _omitText,
      whatsappText: _omitWa,
      retryableErrors,
      ...compactDispatch
    } = fullDispatch;

    if (leaseLost) {
      const latest = await pool.query(
        "SELECT result_json FROM fulfillment_outbox WHERE order_id = $1 LIMIT 1",
        [orderId]
      );
      return (latest.rows[0]?.result_json as OrderDispatchResponse) || compactDispatch;
    }

    if (retryableErrors.length > 0) {
      const nextAttempts = Number(jobRow.attempts || 0) + 1;
      const backoffSeconds = Math.min(300, Math.pow(2, nextAttempts) * 5);
      const retryUpdate = await pool.query(
        `UPDATE fulfillment_outbox
         SET status = 'failed',
             attempts = $1,
             last_error = $2,
             next_retry_at = NOW() + ($3 * INTERVAL '1 second'),
             result_json = $4::jsonb,
             locked_at = NULL,
             locked_by = NULL,
             updated_at = NOW()
         WHERE id = $5 AND status = 'processing' AND locked_by = $6
         RETURNING id`,
        [
          nextAttempts,
          retryableErrors.join("; ").slice(0, 500),
          backoffSeconds,
          JSON.stringify(compactDispatch),
          jobRow.id,
          leaseToken,
        ]
      );

      if (retryUpdate.rows.length > 0) {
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
            orderId,
          ]
        );
      }

      return compactDispatch;
    }

    const completeRes = await pool.query(
      `UPDATE fulfillment_outbox
       SET status = 'completed',
           result_json = $1::jsonb,
           locked_at = NULL,
           locked_by = NULL,
           last_error = NULL,
           updated_at = NOW()
       WHERE id = $2 AND status = 'processing' AND locked_by = $3
       RETURNING id`,
      [JSON.stringify(compactDispatch), jobRow.id, leaseToken]
    );

    if (completeRes.rows.length === 0) {
      console.warn(
        `Outbox worker lease ownership lost before completion for order ${orderId}; skipping state overwrite.`
      );
      const latest = await pool.query(
        "SELECT result_json FROM fulfillment_outbox WHERE order_id = $1 LIMIT 1",
        [orderId]
      );
      return (latest.rows[0]?.result_json as OrderDispatchResponse) || compactDispatch;
    }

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
        orderId,
      ]
    );

    await pool.query(
      `UPDATE payment_sessions
       SET dispatch_result = $1::jsonb,
           updated_at = NOW()
       WHERE local_order_id = $2 OR ($3::text IS NOT NULL AND order_id = $3)`,
      [JSON.stringify(compactDispatch), orderId, payload.order.razorpayOrderId || null]
    );

    return compactDispatch;
  } catch (err: any) {
    const nextAttempts = Number(jobRow.attempts || 0) + 1;
    const backoffSeconds = Math.min(300, Math.pow(2, nextAttempts) * 5);
    await pool
      .query(
        `UPDATE fulfillment_outbox
         SET status = 'failed',
             attempts = $1,
             last_error = $2,
             next_retry_at = NOW() + ($3 * INTERVAL '1 second'),
             locked_at = NULL,
             locked_by = NULL,
             updated_at = NOW()
         WHERE id = $4 AND status = 'processing' AND locked_by = $5`,
        [
          nextAttempts,
          String(err?.message || "Dispatch failed").slice(0, 500),
          backoffSeconds,
          jobRow.id,
          leaseToken,
        ]
      )
      .catch(() => {});
    console.error(`Outbox fulfillment dispatch failed for order ${orderId}:`, err);
    return null;
  } finally {
    clearInterval(heartbeatTimer);
  }
}

let sweepInProgress = false;

/**
 * Picks up any pending, retryable-failed, or crashed (stale-locked) fulfillment outbox jobs.
 */
export async function sweepDueOutboxJobs(limit = 5): Promise<{ processed: number }> {
  if (!isPostgresConfigured() || sweepInProgress) {
    return { processed: 0 };
  }
  sweepInProgress = true;
  let processed = 0;
  try {
    const pool = await ensurePgSchema();
    const due = await pool.query(
      `SELECT order_id FROM fulfillment_outbox
       WHERE (
         status = 'pending'
         OR (status = 'failed' AND attempts < max_attempts AND next_retry_at <= NOW())
         OR (status = 'processing' AND (locked_at IS NULL OR locked_at < NOW() - INTERVAL '2 minutes'))
       )
       ORDER BY created_ts ASC
       LIMIT $1`,
      [limit]
    );
    for (const row of due.rows) {
      await processOutboxJobForOrder(String(row.order_id));
      processed += 1;
    }
  } catch (err) {
    console.warn("Outbox sweep warning:", err);
  } finally {
    sweepInProgress = false;
  }
  return { processed };
}

// Background sweeper for long-running Express deployments (does not hold event loop open)
setInterval(() => {
  void sweepDueOutboxJobs(5);
}, 60_000).unref();
