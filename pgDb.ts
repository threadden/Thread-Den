import crypto from "node:crypto";
import { Pool, type PoolConfig } from "pg";

declare global {
  var __tdPgPool: Pool | undefined;
  var __tdPgPoolKey: string | undefined;
  var __tdPgSchemaPromise: Promise<void> | undefined;
  var __tdSessionSecret: string | undefined;
}

export interface PgConnectionOptions {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  ssl: false | { rejectUnauthorized: boolean };
}

function parseSslSetting(rawSsl?: string): false | { rejectUnauthorized: boolean } {
  const val = (rawSsl || "").trim().toLowerCase();
  if (!val || val === "false" || val === "disable" || val === "0") {
    return false;
  }
  if (val === "verify-full" || val === "verify-ca" || val === "strict") {
    return { rejectUnauthorized: true };
  }
  // Common hosted Postgres providers (Neon, Supabase, Render, Railway) use TLS poolers
  return { rejectUnauthorized: false };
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
      ssl: parseSslSetting(process.env.PGSSL || process.env.PGSSLMODE),
    };
  }

  // Optional URI fallback (e.g. POSTGRES_URL or DATABASE_URL in Secrets), parsed into Object Method
  const uri =
    process.env.POSTGRES_URL?.trim() ||
    process.env.DATABASE_URL?.trim() ||
    "";

  if (uri) {
    try {
      const parsed = new URL(uri);
      const parsedDb = parsed.pathname.replace(/^\/+/, "");
      if (parsed.hostname && parsedDb && parsed.username) {
        const sslMode = parsed.searchParams.get("sslmode") || process.env.PGSSL || "require";
        return {
          host: parsed.hostname,
          port: parsed.port ? Number(parsed.port) : 5432,
          database: decodeURIComponent(parsedDb),
          user: decodeURIComponent(parsed.username),
          password: decodeURIComponent(parsed.password || ""),
          ssl: parseSslSetting(sslMode),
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
      "PostgreSQL database is not configured yet. Add PGHOST, PGPORT, PGDATABASE, PGUSER, PGPASSWORD (or POSTGRES_URL) in Settings → Secrets."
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

        CREATE INDEX IF NOT EXISTS idx_users_normalized_phone ON users (normalized_phone);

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
          created_ts TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        CREATE INDEX IF NOT EXISTS idx_orders_user_id ON orders (user_id);
        CREATE INDEX IF NOT EXISTS idx_orders_created_ts ON orders (created_ts DESC);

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

        CREATE INDEX IF NOT EXISTS idx_reviews_created_ts ON reviews (created_ts DESC);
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
// Password Hashing (scrypt) & Session Token Signing (HMAC-SHA256)
// ============================================================================

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return `scrypt$${salt}$${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") {
    return false;
  }
  const [, salt, expectedHex] = parts;
  const expectedBuf = Buffer.from(expectedHex, "hex");
  const actualBuf = crypto.scryptSync(password, salt, 64);
  return (
    expectedBuf.length === actualBuf.length &&
    crypto.timingSafeEqual(expectedBuf, actualBuf)
  );
}

function getSessionSecret(): string {
  const envSecret = process.env.SESSION_SECRET?.trim();
  if (envSecret) return envSecret;
  if (!globalThis.__tdSessionSecret) {
    globalThis.__tdSessionSecret = crypto.randomBytes(32).toString("hex");
  }
  return globalThis.__tdSessionSecret;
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
  const payload: AuthTokenPayload = {
    sub,
    role,
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto
    .createHmac("sha256", getSessionSecret())
    .update(encoded)
    .digest("base64url");
  return `${encoded}.${sig}`;
}

export function verifyAuthToken(token: string): AuthTokenPayload | null {
  const parts = token.trim().split(".");
  if (parts.length !== 2) return null;
  const [encoded, providedSig] = parts;
  const expectedSig = crypto
    .createHmac("sha256", getSessionSecret())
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
