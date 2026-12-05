import crypto from "node:crypto";
import net from "node:net";
import type { Request, Response } from "express";
import bcrypt from "bcryptjs";
import { Pool, type PoolConfig } from "pg";

declare global {
  var __tdPgPool: Pool | undefined;
  var __tdPgPoolKey: string | undefined;
  var __tdPgSchemaPromise: Promise<void> | undefined;
}

export interface PgConnectionOptions {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  ssl: false | { rejectUnauthorized: boolean };
}

function isLocalHostname(host: string): boolean {
  const lower = host.trim().toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "::1";
}

function parseSslSetting(
  rawSsl?: string,
  host?: string
): false | { rejectUnauthorized: boolean } {
  const val = (rawSsl || "").trim().toLowerCase();
  if (val === "false" || val === "disable" || val === "0" || val === "off") {
    return false;
  }
  if (val === "verify-full" || val === "verify-ca" || val === "strict") {
    return { rejectUnauthorized: true };
  }
  if (val === "require" || val === "true" || val === "1" || val === "on") {
    return { rejectUnauthorized: false };
  }
  // Remote hosted databases (e.g., Supabase South Asia Mumbai) require TLS by default
  if (host && !isLocalHostname(host)) {
    return { rejectUnauthorized: false };
  }
  return false;
}

export function resolvePgConnectionOptions(): PgConnectionOptions | null {
  const host = process.env.PGHOST?.trim() || "";
  const database = process.env.PGDATABASE?.trim() || "";
  const user = process.env.PGUSER?.trim() || "";
  const password = process.env.PGPASSWORD ?? "";
  const portRaw = process.env.PGPORT?.trim();
  const port = portRaw ? Number(portRaw) : 5432;

  if (host && database && user) {
    return {
      host,
      port: Number.isFinite(port) && port > 0 ? port : 5432,
      database,
      user,
      password: String(password),
      ssl: parseSslSetting(process.env.PGSSL || process.env.PGSSLMODE, host),
    };
  }

  // Optional URI fallback (DATABASE_URL or POSTGRES_URL in environment/Secrets)
  const uri =
    process.env.DATABASE_URL?.trim() ||
    process.env.POSTGRES_URL?.trim() ||
    "";

  if (uri) {
    try {
      const parsed = new URL(uri);
      const parsedDb = parsed.pathname.replace(/^\/+/, "");
      if (parsed.hostname && parsedDb && parsed.username) {
        const sslMode =
          parsed.searchParams.get("sslmode") ||
          process.env.PGSSL ||
          process.env.PGSSLMODE ||
          undefined;
        return {
          host: parsed.hostname,
          port: parsed.port ? Number(parsed.port) : 5432,
          database: decodeURIComponent(parsedDb),
          user: decodeURIComponent(parsed.username),
          password: decodeURIComponent(parsed.password || ""),
          ssl: parseSslSetting(sslMode, parsed.hostname),
        };
      }
    } catch {
      return null;
    }
  }

  return null;
}

export function isPostgresConfigured(): boolean {
  return resolvePgConnectionOptions() !== null;
}

export class DatabaseNotConfiguredError extends Error {
  constructor() {
    super(
      "PostgreSQL database is not configured yet. Add DATABASE_URL or PGHOST, PGPORT, PGDATABASE, PGUSER, PGPASSWORD in Settings → Secrets."
    );
    this.name = "DatabaseNotConfiguredError";
  }
}

export function getPgPool(): Pool {
  const opts = resolvePgConnectionOptions();
  if (!opts) {
    throw new DatabaseNotConfiguredError();
  }

  const key = JSON.stringify([opts.host, opts.port, opts.database, opts.user, Boolean(opts.ssl)]);
  if (!globalThis.__tdPgPool || globalThis.__tdPgPoolKey !== key) {
    if (globalThis.__tdPgPool) {
      globalThis.__tdPgPool.end().catch(() => {});
      globalThis.__tdPgSchemaPromise = undefined;
    }

    const poolConfig: PoolConfig = {
      host: opts.host,
      port: opts.port,
      database: opts.database,
      user: opts.user,
      password: opts.password,
      ssl: opts.ssl,
      max: 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 15_000,
    };

    const pool = new Pool(poolConfig);
    pool.on("error", (err) => {
      console.error("Unexpected error on idle PostgreSQL pool client:", err.message);
    });

    globalThis.__tdPgPool = pool;
    globalThis.__tdPgPoolKey = key;
  }

  return globalThis.__tdPgPool;
}

/**
 * Non-destructive, idempotent PostgreSQL schema verification & migration.
 * Reuses existing Supabase tables/records (`users`, `admins`, `products`, `orders`, `reviews`)
 * and adds only missing columns, indexes, constraints, or `payment_sessions`.
 */
export async function ensurePgSchema(): Promise<Pool> {
  const pool = getPgPool();
  if (!globalThis.__tdPgSchemaPromise) {
    globalThis.__tdPgSchemaPromise = (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS users (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          email TEXT NOT NULL,
          normalized_email TEXT NOT NULL UNIQUE,
          phone TEXT NOT NULL,
          normalized_phone TEXT NOT NULL,
          password_hash TEXT NOT NULL,
          avatar_url TEXT,
          saved_addresses JSONB NOT NULL DEFAULT '[]'::jsonb,
          bank_details JSONB NOT NULL DEFAULT '{}'::jsonb,
          wishlist_product_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
          created_at TEXT NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        ALTER TABLE users ADD COLUMN IF NOT EXISTS normalized_email TEXT;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS normalized_phone TEXT;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_url TEXT;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS saved_addresses JSONB NOT NULL DEFAULT '[]'::jsonb;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS bank_details JSONB NOT NULL DEFAULT '{}'::jsonb;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS wishlist_product_ids JSONB NOT NULL DEFAULT '[]'::jsonb;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

        CREATE INDEX IF NOT EXISTS idx_users_normalized_phone ON users (normalized_phone);
        CREATE INDEX IF NOT EXISTS idx_users_normalized_email ON users (normalized_email);

        CREATE TABLE IF NOT EXISTS admins (
          id TEXT PRIMARY KEY,
          username TEXT NOT NULL UNIQUE,
          password_hash TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS products (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          base_price NUMERIC(12, 2) NOT NULL DEFAULT 0,
          price NUMERIC(12, 2) NOT NULL,
          collection TEXT NOT NULL DEFAULT 'men',
          category TEXT NOT NULL,
          images JSONB NOT NULL DEFAULT '[]'::jsonb,
          back_image TEXT,
          colors JSONB NOT NULL DEFAULT '[]'::jsonb,
          color_images JSONB,
          sizes JSONB NOT NULL DEFAULT '[]'::jsonb,
          is_available BOOLEAN NOT NULL DEFAULT TRUE,
          stock_count INTEGER NOT NULL DEFAULT 0,
          brand_id TEXT,
          brand_name TEXT,
          brand_shop_name TEXT,
          brand_contact_person TEXT,
          brand_phone TEXT,
          brand_whatsapp TEXT,
          brand_location TEXT,
          brand_email TEXT,
          sku TEXT,
          initial_stock INTEGER,
          sourcing_lead_time TEXT,
          is_featured BOOLEAN NOT NULL DEFAULT FALSE,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        ALTER TABLE products ADD COLUMN IF NOT EXISTS collection TEXT NOT NULL DEFAULT 'men';
        ALTER TABLE products ADD COLUMN IF NOT EXISTS back_image TEXT;
        ALTER TABLE products ADD COLUMN IF NOT EXISTS color_images JSONB;
        ALTER TABLE products ADD COLUMN IF NOT EXISTS is_featured BOOLEAN NOT NULL DEFAULT FALSE;
        ALTER TABLE products ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

        CREATE INDEX IF NOT EXISTS idx_products_collection_category ON products (collection, category);

        CREATE TABLE IF NOT EXISTS orders (
          id TEXT PRIMARY KEY,
          user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
          customer_name TEXT NOT NULL,
          customer_phone TEXT NOT NULL,
          customer_email TEXT,
          customer_address TEXT,
          delivery_method TEXT NOT NULL,
          items JSONB NOT NULL DEFAULT '[]'::jsonb,
          total_amount NUMERIC(12, 2) NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          created_at TEXT NOT NULL,
          payment_method TEXT,
          payment_channel TEXT,
          payment_status TEXT,
          transaction_id TEXT,
          bill_number TEXT,
          razorpay_order_id TEXT,
          razorpay_payment_id TEXT,
          razorpay_signature TEXT,
          razorpay_me_url TEXT,
          gateway_confirmed_at TEXT,
          pdf_url TEXT,
          pdf_filename TEXT,
          tracking_number TEXT,
          carrier TEXT,
          estimated_delivery TEXT,
          dispatch_status JSONB,
          stock_deducted BOOLEAN,
          is_guest BOOLEAN NOT NULL DEFAULT FALSE,
          idempotency_key TEXT,
          created_ts TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        ALTER TABLE orders ADD COLUMN IF NOT EXISTS user_id TEXT;
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_method TEXT;
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_channel TEXT;
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_status TEXT;
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS transaction_id TEXT;
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS bill_number TEXT;
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS razorpay_order_id TEXT;
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS razorpay_payment_id TEXT;
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS razorpay_signature TEXT;
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS razorpay_me_url TEXT;
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS gateway_confirmed_at TEXT;
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS pdf_url TEXT;
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS pdf_filename TEXT;
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS tracking_number TEXT;
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS carrier TEXT;
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS estimated_delivery TEXT;
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS dispatch_status JSONB;
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS stock_deducted BOOLEAN;
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS is_guest BOOLEAN NOT NULL DEFAULT FALSE;
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS idempotency_key TEXT;
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS created_ts TIMESTAMPTZ NOT NULL DEFAULT NOW();
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

        CREATE INDEX IF NOT EXISTS idx_orders_user_id ON orders (user_id);
        CREATE INDEX IF NOT EXISTS idx_orders_is_guest ON orders (is_guest);
        CREATE INDEX IF NOT EXISTS idx_orders_created_ts ON orders (created_ts DESC);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_idempotency_key_unique
          ON orders (idempotency_key) WHERE idempotency_key IS NOT NULL AND idempotency_key <> '';
        CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_razorpay_payment_id_unique
          ON orders (razorpay_payment_id) WHERE razorpay_payment_id IS NOT NULL AND razorpay_payment_id <> '';
        CREATE INDEX IF NOT EXISTS idx_orders_razorpay_order_id
          ON orders (razorpay_order_id) WHERE razorpay_order_id IS NOT NULL AND razorpay_order_id <> '';

        CREATE TABLE IF NOT EXISTS reviews (
          id TEXT PRIMARY KEY,
          reviewer_name TEXT NOT NULL,
          reviewer_email TEXT,
          reviewer_phone TEXT,
          matched_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
          reviewer_avatar TEXT,
          role_or_company TEXT,
          product_id TEXT,
          product_name TEXT,
          rating INTEGER NOT NULL CHECK (rating >= 1 AND rating <= 5),
          highlight TEXT NOT NULL,
          content TEXT NOT NULL,
          created_at TEXT NOT NULL,
          created_ts TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        ALTER TABLE reviews ADD COLUMN IF NOT EXISTS matched_user_id TEXT;
        ALTER TABLE reviews ADD COLUMN IF NOT EXISTS product_id TEXT;
        ALTER TABLE reviews ADD COLUMN IF NOT EXISTS product_name TEXT;
        ALTER TABLE reviews ADD COLUMN IF NOT EXISTS created_ts TIMESTAMPTZ NOT NULL DEFAULT NOW();

        CREATE INDEX IF NOT EXISTS idx_reviews_created_ts ON reviews (created_ts DESC);

        CREATE TABLE IF NOT EXISTS payment_sessions (
          order_id TEXT PRIMARY KEY,
          local_order_id TEXT NOT NULL,
          user_id TEXT,
          bill_number TEXT NOT NULL,
          amount NUMERIC(12, 2) NOT NULL,
          amount_in_paise INTEGER NOT NULL,
          currency TEXT NOT NULL DEFAULT 'INR',
          currency_symbol TEXT NOT NULL DEFAULT '₹',
          brand_name TEXT NOT NULL DEFAULT 'THREAD DEN',
          payment_channel TEXT NOT NULL DEFAULT 'upi',
          delivery_method TEXT NOT NULL DEFAULT 'delivery',
          customer_json JSONB NOT NULL DEFAULT '{}'::jsonb,
          items_json JSONB NOT NULL DEFAULT '[]'::jsonb,
          razorpay_me_url TEXT,
          payment_link_id TEXT,
          payment_link_url TEXT,
          upi_intent_url TEXT,
          auto_amount_mode TEXT,
          gateway_confirmed BOOLEAN NOT NULL DEFAULT FALSE,
          verification_status TEXT NOT NULL DEFAULT 'pending',
          submitted_reference TEXT,
          razorpay_payment_id TEXT,
          razorpay_signature TEXT,
          verification_source TEXT,
          confirmed_at TEXT,
          base_url TEXT,
          dispatch_result JSONB,
          created_ts TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        ALTER TABLE payment_sessions ADD COLUMN IF NOT EXISTS user_id TEXT;
        ALTER TABLE payment_sessions ADD COLUMN IF NOT EXISTS guest_token_hash TEXT;
        ALTER TABLE payment_sessions ADD COLUMN IF NOT EXISTS verification_status TEXT NOT NULL DEFAULT 'pending';
        ALTER TABLE payment_sessions ADD COLUMN IF NOT EXISTS submitted_reference TEXT;

        CREATE INDEX IF NOT EXISTS idx_payment_sessions_payment_id
          ON payment_sessions (razorpay_payment_id) WHERE razorpay_payment_id IS NOT NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_sessions_razorpay_payment_id_unique
          ON payment_sessions (razorpay_payment_id)
          WHERE gateway_confirmed = TRUE AND razorpay_payment_id IS NOT NULL AND razorpay_payment_id <> '';
        CREATE INDEX IF NOT EXISTS idx_payment_sessions_bill_number
          ON payment_sessions (bill_number);
        CREATE INDEX IF NOT EXISTS idx_payment_sessions_payment_link_id
          ON payment_sessions (payment_link_id) WHERE payment_link_id IS NOT NULL;

        CREATE TABLE IF NOT EXISTS fulfillment_outbox (
          id TEXT PRIMARY KEY,
          order_id TEXT NOT NULL UNIQUE,
          event_type TEXT NOT NULL DEFAULT 'order_fulfillment_dispatch',
          status TEXT NOT NULL DEFAULT 'pending',
          attempts INTEGER NOT NULL DEFAULT 0,
          max_attempts INTEGER NOT NULL DEFAULT 5,
          locked_at TIMESTAMPTZ,
          locked_by TEXT,
          next_retry_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          last_error TEXT,
          payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
          result_json JSONB,
          created_ts TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        CREATE INDEX IF NOT EXISTS idx_fulfillment_outbox_due
          ON fulfillment_outbox (status, next_retry_at)
          WHERE status IN ('pending', 'processing', 'failed');

        CREATE TABLE IF NOT EXISTS fulfillment_deliveries (
          id TEXT PRIMARY KEY,
          order_id TEXT NOT NULL,
          event_key TEXT NOT NULL,
          channel TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'in_flight',
          recipient TEXT,
          provider TEXT,
          provider_message_id TEXT,
          reason TEXT,
          fallback_url TEXT,
          pdf_filename TEXT,
          pdf_url TEXT,
          claimed_by TEXT,
          claimed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          delivered_at TIMESTAMPTZ,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          UNIQUE (order_id, event_key, channel)
        );

        CREATE INDEX IF NOT EXISTS idx_fulfillment_deliveries_order_event
          ON fulfillment_deliveries (order_id, event_key);

        CREATE TABLE IF NOT EXISTS unreconciled_payments (
          payment_id TEXT PRIMARY KEY,
          razorpay_order_id TEXT,
          payment_link_id TEXT,
          event_type TEXT,
          amount_in_paise INTEGER NOT NULL DEFAULT 0,
          currency TEXT NOT NULL DEFAULT 'INR',
          customer_email TEXT,
          customer_phone TEXT,
          reason TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
          created_ts TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        CREATE INDEX IF NOT EXISTS idx_unreconciled_payments_status
          ON unreconciled_payments (status, created_ts DESC);

        CREATE TABLE IF NOT EXISTS guest_order_tokens (
          id TEXT PRIMARY KEY,
          order_id TEXT NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
          token_hash TEXT NOT NULL UNIQUE,
          expires_at TIMESTAMPTZ NOT NULL,
          revoked_at TIMESTAMPTZ,
          last_used_at TIMESTAMPTZ,
          created_ts TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        CREATE INDEX IF NOT EXISTS idx_guest_order_tokens_hash
          ON guest_order_tokens (token_hash) WHERE revoked_at IS NULL;

        CREATE TABLE IF NOT EXISTS guest_recovery_otps (
          id TEXT PRIMARY KEY,
          order_id TEXT NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
          otp_hash TEXT NOT NULL,
          expires_at TIMESTAMPTZ NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,
          max_attempts INTEGER NOT NULL DEFAULT 5,
          last_sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          used_at TIMESTAMPTZ,
          created_ts TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        CREATE INDEX IF NOT EXISTS idx_guest_recovery_otps_active
          ON guest_recovery_otps (order_id, expires_at) WHERE used_at IS NULL;

        CREATE TABLE IF NOT EXISTS rate_limits (
          rate_key TEXT PRIMARY KEY,
          attempts INTEGER NOT NULL DEFAULT 1,
          window_start TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          expires_at TIMESTAMPTZ NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        CREATE INDEX IF NOT EXISTS idx_rate_limits_expires_at
          ON rate_limits (expires_at);
      `);
    })().catch((err) => {
      globalThis.__tdPgSchemaPromise = undefined;
      throw err;
    });
  }
  await globalThis.__tdPgSchemaPromise;
  return pool;
}

// ============================================================================
// Password Hashing (bcrypt) & Backward-Compatible scrypt Verification
// ============================================================================

const BCRYPT_ROUNDS = 12;

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, BCRYPT_ROUNDS);
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  if (!storedHash) return false;
  if (storedHash.startsWith("scrypt$")) {
    const parts = storedHash.split("$");
    if (parts.length !== 3) return false;
    const [, salt, expectedHex] = parts;
    const expectedBuf = Buffer.from(expectedHex, "hex");
    const actualBuf = crypto.scryptSync(password, salt, 64);
    return (
      expectedBuf.length === actualBuf.length &&
      crypto.timingSafeEqual(expectedBuf, actualBuf)
    );
  }
  if (storedHash.startsWith("$2a$") || storedHash.startsWith("$2b$") || storedHash.startsWith("$2y$")) {
    return bcrypt.compare(password, storedHash);
  }
  return false;
}

// ============================================================================
// Session Token Signing (HMAC-SHA256) & HTTP Cookie Parsing
// ============================================================================

export class SessionSecretMissingError extends Error {
  statusCode: number;
  constructor() {
    super(
      "Server session signing secret is not configured. Set a persistent SESSION_SECRET environment variable."
    );
    this.name = "SessionSecretMissingError";
    this.statusCode = 500;
  }
}

export function isSessionSecretConfigured(): boolean {
  return Boolean(process.env.SESSION_SECRET?.trim());
}

export function getSessionSecret(): string {
  const envSecret = process.env.SESSION_SECRET?.trim();
  if (!envSecret) {
    throw new SessionSecretMissingError();
  }
  return envSecret;
}

export interface AuthTokenPayload {
  sub: string;
  role: "customer" | "admin";
  exp: number;
}

export function signAuthToken(
  sub: string,
  role: "customer" | "admin",
  ttlSeconds = 60 * 60 * 24 * 7
): string {
  const secret = getSessionSecret();
  const payload: AuthTokenPayload = {
    sub,
    role,
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto
    .createHmac("sha256", secret)
    .update(encoded)
    .digest("base64url");
  return `${encoded}.${sig}`;
}

export function verifyAuthToken(token: string): AuthTokenPayload | null {
  const secret = process.env.SESSION_SECRET?.trim();
  if (!secret) return null;
  const parts = token.trim().split(".");
  if (parts.length !== 2) return null;
  const [encoded, providedSig] = parts;
  const expectedSig = crypto
    .createHmac("sha256", secret)
    .update(encoded)
    .digest("base64url");
  const a = Buffer.from(providedSig, "utf8");
  const b = Buffer.from(expectedSig, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return null;
  }
  try {
    const parsed = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf8")
    ) as AuthTokenPayload;
    if (
      !parsed ||
      typeof parsed.sub !== "string" ||
      (parsed.role !== "customer" && parsed.role !== "admin") ||
      typeof parsed.exp !== "number" ||
      parsed.exp < Math.floor(Date.now() / 1000)
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function parseCookies(cookieHeader?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  const pairs = cookieHeader.split(";");
  for (const pair of pairs) {
    const idx = pair.indexOf("=");
    if (idx <= 0) continue;
    const key = pair.slice(0, idx).trim();
    const rawVal = pair.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(rawVal);
    } catch {
      out[key] = rawVal;
    }
  }
  return out;
}

export const CUSTOMER_COOKIE = "td_customer_session";
export const ADMIN_COOKIE = "td_admin_session";

export function passesCsrfCheck(req: Request): boolean {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") {
    return true;
  }
  const xrw = String(req.headers["x-requested-with"] || "").trim();
  if (xrw === "XMLHttpRequest" || xrw === "fetch") {
    return true;
  }
  const hostHeader = String(req.headers["x-forwarded-host"] || req.headers.host || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  const originHeader = String(req.headers.origin || req.headers.referer || "").trim();
  if (!originHeader || !hostHeader) return false;
  try {
    const parsedOrigin = new URL(originHeader);
    return parsedOrigin.host.toLowerCase() === hostHeader;
  } catch {
    return false;
  }
}

export function resolveAuthFromRequest(
  req: Request,
  preferRole: "any" | "customer" | "admin" = "any"
): { payload: AuthTokenPayload | null; viaCookie: boolean } {
  const header = req.headers.authorization;
  if (header && header.startsWith("Bearer ")) {
    const token = header.slice("Bearer ".length).trim();
    if (token) {
      const payload = verifyAuthToken(token);
      if (payload) {
        if (preferRole === "any" || payload.role === preferRole) {
          return { payload, viaCookie: false };
        }
      }
    }
  }

  const cookies = parseCookies(req.headers.cookie);
  const adminToken = cookies[ADMIN_COOKIE];
  const customerToken = cookies[CUSTOMER_COOKIE];

  if (preferRole === "admin") {
    const payload = adminToken ? verifyAuthToken(adminToken) : null;
    const valid = payload?.role === "admin" ? payload : null;
    return { payload: valid, viaCookie: Boolean(valid) };
  }
  if (preferRole === "customer") {
    const payload = customerToken ? verifyAuthToken(customerToken) : null;
    const valid = payload?.role === "customer" ? payload : null;
    return { payload: valid, viaCookie: Boolean(valid) };
  }

  const adminPayload = adminToken ? verifyAuthToken(adminToken) : null;
  if (adminPayload?.role === "admin") {
    return { payload: adminPayload, viaCookie: true };
  }
  const customerPayload = customerToken ? verifyAuthToken(customerToken) : null;
  if (customerPayload?.role === "customer") {
    return { payload: customerPayload, viaCookie: true };
  }
  return { payload: null, viaCookie: false };
}

// ============================================================================
// Guest Order Access Tokens (256-bit Random, SHA-256 Hashed at Rest)
// ============================================================================

export const GUEST_ORDER_TOKEN_TTL_DAYS = 30;

export function generateGuestOrderToken(): string {
  return crypto.randomBytes(32).toString("base64url");
}

export function hashGuestOrderToken(rawToken: string): string {
  return crypto.createHash("sha256").update(rawToken.trim(), "utf8").digest("hex");
}

export function verifyGuestOrderTokenHash(rawToken: string, storedHash: string): boolean {
  const cleanRaw = rawToken.trim();
  const cleanExpected = storedHash.trim().toLowerCase();
  if (!cleanRaw || !cleanExpected) return false;
  const computed = hashGuestOrderToken(cleanRaw);
  const bufA = Buffer.from(computed, "utf8");
  const bufB = Buffer.from(cleanExpected, "utf8");
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

export const GUEST_ACCESS_COOKIE = "td_guest_access";

export interface GuestAccessCookieEntry {
  id: string;
  t: string;
  exp: number;
}

function isHttpsCookieRequest(req: Request): boolean {
  const fwdProto = String(req.headers["x-forwarded-proto"] || "").toLowerCase();
  return req.secure || fwdProto.includes("https");
}

function getGuestCookieCipherKey(): Buffer | null {
  const secret = process.env.SESSION_SECRET?.trim();
  if (!secret) return null;
  return crypto
    .createHash("sha256")
    .update(`td_guest_access_v1:${secret}`, "utf8")
    .digest();
}

function encryptGuestAccessEntries(entries: GuestAccessCookieEntry[]): string | null {
  const key = getGuestCookieCipherKey();
  if (!key) return null;
  const payload = JSON.stringify({ entries: entries.slice(0, 8) });
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(payload, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("base64url")}.${tag.toString("base64url")}.${encrypted.toString("base64url")}`;
}

function decryptGuestAccessEntries(rawVal?: string): GuestAccessCookieEntry[] {
  if (!rawVal || !rawVal.trim()) return [];
  const key = getGuestCookieCipherKey();
  if (!key) return [];
  const parts = rawVal.trim().split(".");
  if (parts.length !== 3) return [];
  try {
    const [ivB64, tagB64, dataB64] = parts;
    const iv = Buffer.from(ivB64, "base64url");
    const tag = Buffer.from(tagB64, "base64url");
    const data = Buffer.from(dataB64, "base64url");
    if (iv.length !== 12 || tag.length !== 16 || data.length === 0) return [];
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
    const parsed = JSON.parse(decrypted) as { entries?: unknown[] };
    if (!Array.isArray(parsed?.entries)) return [];
    const now = Date.now();
    const out: GuestAccessCookieEntry[] = [];
    for (const item of parsed.entries) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      const id = typeof obj.id === "string" ? obj.id.trim() : "";
      const t = typeof obj.t === "string" ? obj.t.trim() : "";
      const exp = typeof obj.exp === "number" ? obj.exp : Number(obj.exp || 0);
      if (id && t && Number.isFinite(exp) && exp > now) {
        out.push({ id, t, exp });
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function readGuestAccessEntriesFromRequest(req: Request): GuestAccessCookieEntry[] {
  const cookies = parseCookies(req.headers.cookie);
  return decryptGuestAccessEntries(cookies[GUEST_ACCESS_COOKIE]);
}

function writeGuestAccessCookieEntries(
  req: Request,
  res: Response,
  entries: GuestAccessCookieEntry[]
): void {
  const isHttps = isHttpsCookieRequest(req);
  if (entries.length === 0) {
    const clearAttrs = [
      `${GUEST_ACCESS_COOKIE}=`,
      "Path=/",
      "Max-Age=0",
      "Expires=Thu, 01 Jan 1970 00:00:00 GMT",
      "HttpOnly",
      ...(isHttps ? ["Secure", "SameSite=None", "Partitioned"] : ["SameSite=Lax"]),
    ];
    res.append("Set-Cookie", clearAttrs.join("; "));
    return;
  }

  const sealed = encryptGuestAccessEntries(entries);
  if (!sealed) return;
  const maxAge = GUEST_ORDER_TOKEN_TTL_DAYS * 86400;
  const attrs = [
    `${GUEST_ACCESS_COOKIE}=${encodeURIComponent(sealed)}`,
    "Path=/",
    `Max-Age=${maxAge}`,
    "HttpOnly",
    ...(isHttps ? ["Secure", "SameSite=None", "Partitioned"] : ["SameSite=Lax"]),
  ];
  res.append("Set-Cookie", attrs.join("; "));
}

export function upsertGuestAccessCookie(
  req: Request,
  res: Response,
  updates: Array<{ id: string; token: string; expMs?: number }>
): void {
  const validUpdates = updates
    .map((u) => ({
      id: String(u.id || "").trim(),
      t: String(u.token || "").trim(),
      exp:
        u.expMs && Number.isFinite(u.expMs)
          ? u.expMs
          : Date.now() + GUEST_ORDER_TOKEN_TTL_DAYS * 86400_000,
    }))
    .filter((u) => u.id && u.t && u.exp > Date.now());

  if (validUpdates.length === 0) return;

  const existing = readGuestAccessEntriesFromRequest(req);
  const updateIds = new Set(validUpdates.map((u) => u.id));
  const merged = [
    ...validUpdates,
    ...existing.filter((e) => !updateIds.has(e.id)),
  ].slice(0, 8);
  writeGuestAccessCookieEntries(req, res, merged);
}

export function removeGuestAccessCookieEntries(
  req: Request,
  res: Response,
  idsToRemove: string[]
): void {
  const removeSet = new Set(idsToRemove.map((id) => String(id || "").trim()).filter(Boolean));
  if (removeSet.size === 0) return;
  const existing = readGuestAccessEntriesFromRequest(req);
  const filtered = existing.filter((e) => !removeSet.has(e.id));
  writeGuestAccessCookieEntries(req, res, filtered);
}

export function extractGuestOrderToken(req: Request): string | null {
  const directHeader = req.headers["x-guest-order-token"];
  if (typeof directHeader === "string" && directHeader.trim()) {
    return directHeader.trim();
  }
  if (Array.isArray(directHeader) && directHeader[0]?.trim()) {
    return directHeader[0].trim();
  }
  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string" && authHeader.startsWith("Guest ")) {
    const token = authHeader.slice("Guest ".length).trim();
    if (token) return token;
  }
  return null;
}

export function resolveGuestTokenFromRequest(
  req: Request,
  targetIds?: string | string[]
): { token: string | null; viaCookie: boolean } {
  const headerToken = extractGuestOrderToken(req);
  if (headerToken) {
    return { token: headerToken, viaCookie: false };
  }

  const entries = readGuestAccessEntriesFromRequest(req);
  if (entries.length === 0) {
    return { token: null, viaCookie: false };
  }

  const idList = Array.isArray(targetIds)
    ? targetIds.map((id) => String(id || "").trim()).filter(Boolean)
    : targetIds
    ? [String(targetIds).trim()].filter(Boolean)
    : [];

  if (idList.length > 0) {
    const match = entries.find((e) => idList.includes(e.id));
    if (match) {
      return { token: match.t, viaCookie: true };
    }
    return { token: null, viaCookie: false };
  }

  return { token: null, viaCookie: false };
}

export type GuestOrderAuthResult =
  | { ok: true; orderRow: any }
  | { ok: false; status: 401 | 403 | 404; error: string };

export async function authorizeGuestOrderAccess(
  db: Pool,
  orderId: string,
  rawToken: string | null
): Promise<GuestOrderAuthResult> {
  if (!rawToken || !rawToken.trim()) {
    return { ok: false, status: 401, error: "Guest order access token is required." };
  }

  const res = await db.query(
    `SELECT o.*,
            t.id AS guest_token_id,
            t.token_hash AS guest_token_hash,
            t.expires_at AS guest_token_expires_at,
            t.revoked_at AS guest_token_revoked_at
     FROM orders o
     LEFT JOIN guest_order_tokens t ON t.order_id = o.id
     WHERE o.id = $1
     LIMIT 1`,
    [orderId]
  );

  if (res.rows.length === 0) {
    return { ok: false, status: 404, error: "Order not found." };
  }

  const row = res.rows[0];
  if (row.user_id || !row.is_guest) {
    return {
      ok: false,
      status: 403,
      error: "This order belongs to a registered customer account and cannot be accessed with a guest token.",
    };
  }

  if (!row.guest_token_hash || !row.guest_token_id) {
    return { ok: false, status: 403, error: "Guest access token is not valid for this order." };
  }

  if (row.guest_token_revoked_at) {
    return { ok: false, status: 403, error: "Guest order access token has been revoked." };
  }

  if (!row.guest_token_expires_at || new Date(row.guest_token_expires_at).getTime() <= Date.now()) {
    return { ok: false, status: 403, error: "Guest order access token has expired." };
  }

  if (!verifyGuestOrderTokenHash(rawToken, String(row.guest_token_hash))) {
    return { ok: false, status: 403, error: "Invalid guest order access token." };
  }

  await db
    .query("UPDATE guest_order_tokens SET last_used_at = NOW() WHERE id = $1", [
      row.guest_token_id,
    ])
    .catch(() => {});

  return { ok: true, orderRow: row };
}

// ============================================================================
// Guest Order Recovery OTPs (6-Digit Cryptographic OTP, Keyed Hash, 5-Min TTL)
// ============================================================================

export const GUEST_RECOVERY_OTP_TTL_MINUTES = 5;
export const GUEST_RECOVERY_OTP_MAX_ATTEMPTS = 5;
export const GUEST_RECOVERY_OTP_COOLDOWN_SECONDS = 60;

export function generateGuestRecoveryOtp(): string {
  return crypto.randomInt(100000, 1000000).toString();
}

export function hashGuestRecoveryOtp(orderId: string, otp: string): string {
  const secret = getSessionSecret();
  const cleanOrderId = String(orderId || "").trim();
  const cleanOtp = String(otp || "").trim();
  return crypto
    .createHmac("sha256", secret)
    .update(`td_guest_recovery_otp_v1:${cleanOrderId}:${cleanOtp}`, "utf8")
    .digest("hex");
}

export function verifyGuestRecoveryOtpHash(
  orderId: string,
  otp: string,
  storedHash: string
): boolean {
  const cleanOtp = String(otp || "").trim();
  const cleanExpected = String(storedHash || "").trim().toLowerCase();
  if (!/^\d{6}$/.test(cleanOtp) || !cleanExpected) {
    return false;
  }
  const computed = hashGuestRecoveryOtp(orderId, cleanOtp);
  const a = Buffer.from(computed, "utf8");
  const b = Buffer.from(cleanExpected, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ============================================================================
// Trusted Client IP Extraction & Distributed PostgreSQL Rate Limiter
// ============================================================================

/**
 * Parses TRUST_PROXY_HOPS strictly (integer 0..5, defaulting to 1 for single-hop
 * Netlify/Cloud Run/reverse-proxy deployments). Throws on invalid configuration so
 * misconfigurations (such as boolean `true` or excessive hop counts) cannot
 * silently trust client-spoofable X-Forwarded-For headers.
 */
export function resolveTrustProxyHops(rawEnv?: string): number {
  if (rawEnv === undefined || rawEnv === null) {
    return 1;
  }
  const trimmed = String(rawEnv).trim();
  if (!trimmed) {
    return 1;
  }
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      `Invalid TRUST_PROXY_HOPS="${trimmed}". Must be an integer between 0 and 5 (default: 1).`
    );
  }
  const hops = Number(trimmed);
  if (!Number.isSafeInteger(hops) || hops < 0 || hops > 5) {
    throw new Error(
      `Invalid TRUST_PROXY_HOPS=${hops}. Allowed range is 0 to 5 proxy hops.`
    );
  }
  return hops;
}

/**
 * Per-order OTP verification rate-limit configuration (independent of IP).
 * Defaults to 10 attempts per 900 seconds (15 minutes) across all IPs.
 */
export function getGuestOtpVerifyOrderLimitConfig(): {
  maxAttempts: number;
  windowSeconds: number;
} {
  const rawMax = process.env.GUEST_OTP_VERIFY_ORDER_MAX_ATTEMPTS;
  let maxAttempts = 10;
  if (rawMax !== undefined && rawMax.trim() !== "") {
    const trimmed = rawMax.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new Error(
        `Invalid GUEST_OTP_VERIFY_ORDER_MAX_ATTEMPTS="${trimmed}". Must be a positive integer.`
      );
    }
    const parsed = Number(trimmed);
    if (parsed < 1 || parsed > 100) {
      throw new Error(
        `Invalid GUEST_OTP_VERIFY_ORDER_MAX_ATTEMPTS=${parsed}. Must be between 1 and 100.`
      );
    }
    maxAttempts = parsed;
  }

  const rawWin = process.env.GUEST_OTP_VERIFY_ORDER_WINDOW_SECONDS;
  let windowSeconds = 900;
  if (rawWin !== undefined && rawWin.trim() !== "") {
    const trimmed = rawWin.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new Error(
        `Invalid GUEST_OTP_VERIFY_ORDER_WINDOW_SECONDS="${trimmed}". Must be a positive integer in seconds.`
      );
    }
    const parsed = Number(trimmed);
    if (parsed < 60 || parsed > 86400) {
      throw new Error(
        `Invalid GUEST_OTP_VERIFY_ORDER_WINDOW_SECONDS=${parsed}. Must be between 60 and 86400 seconds.`
      );
    }
    windowSeconds = parsed;
  }

  return { maxAttempts, windowSeconds };
}

function normalizeIpCandidate(raw?: string | null): string {
  if (!raw || typeof raw !== "string") return "";
  let cleaned = raw.trim();
  if (!cleaned) return "";
  if (cleaned.startsWith("[") && cleaned.includes("]")) {
    cleaned = cleaned.slice(1, cleaned.indexOf("]"));
  }
  if (cleaned.startsWith("::ffff:")) {
    cleaned = cleaned.slice("::ffff:".length);
  }
  const zoneIdx = cleaned.indexOf("%");
  if (zoneIdx > 0) {
    cleaned = cleaned.slice(0, zoneIdx);
  }
  return net.isIP(cleaned) ? cleaned : "";
}

/**
 * Derives the client IP solely through Express's configured `trust proxy`
 * resolution (`req.ip`) and socket peer fallback, ignoring client-prepended
 * leftmost X-Forwarded-For values that can be spoofed.
 */
export function getTrustedClientIp(req: Request): string {
  const fromExpress = normalizeIpCandidate(req.ip);
  if (fromExpress) return fromExpress;
  const fromSocket = normalizeIpCandidate(req.socket?.remoteAddress);
  if (fromSocket) return fromSocket;
  return "unknown";
}

export interface DistributedRateLimitResult {
  allowed: boolean;
  attempts: number;
  maxAttempts: number;
  retryAfterSeconds: number;
}

export async function consumeDistributedRateLimit(
  db: Pool,
  params: {
    key: string;
    maxAttempts: number;
    windowSeconds: number;
  }
): Promise<DistributedRateLimitResult> {
  const rateKey = String(params.key || "").trim();
  if (!rateKey) {
    throw new Error("Rate limit key must not be empty.");
  }
  const maxAttempts = Math.max(1, Math.floor(params.maxAttempts));
  const windowSeconds = Math.max(1, Math.floor(params.windowSeconds));

  // Opportunistic bounded cleanup of expired entries (~2% of calls)
  if (crypto.randomInt(0, 50) === 0) {
    await db
      .query("DELETE FROM rate_limits WHERE expires_at < NOW() - INTERVAL '1 hour'")
      .catch(() => {});
  }

  const res = await db.query(
    `INSERT INTO rate_limits (rate_key, attempts, window_start, expires_at, updated_at)
     VALUES ($1, 1, NOW(), NOW() + ($2 * INTERVAL '1 second'), NOW())
     ON CONFLICT (rate_key) DO UPDATE
       SET attempts = CASE
             WHEN rate_limits.expires_at <= NOW() THEN 1
             ELSE rate_limits.attempts + 1
           END,
           window_start = CASE
             WHEN rate_limits.expires_at <= NOW() THEN NOW()
             ELSE rate_limits.window_start
           END,
           expires_at = CASE
             WHEN rate_limits.expires_at <= NOW() THEN NOW() + ($2 * INTERVAL '1 second')
             ELSE rate_limits.expires_at
           END,
           updated_at = NOW()
     RETURNING attempts,
               GREATEST(1, CEIL(EXTRACT(EPOCH FROM (expires_at - NOW()))))::int AS retry_after_seconds`,
    [rateKey, windowSeconds]
  );

  const row = res?.rows?.[0];
  const attempts = Number(row?.attempts);
  if (!row || !Number.isFinite(attempts) || attempts < 1) {
    throw new Error("Rate limit storage returned an invalid counter state.");
  }
  const retryAfterSeconds = Math.max(1, Number(row.retry_after_seconds || windowSeconds));
  return {
    allowed: attempts <= maxAttempts,
    attempts,
    maxAttempts,
    retryAfterSeconds,
  };
}



