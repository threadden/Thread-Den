-- ============================================================================
-- Thread Den — Supabase PostgreSQL Schema, Constraints, Indexes & RLS Migration
-- Target project: thread-den (South Asia / Mumbai, database: postgres)
-- Non-destructive & idempotent: preserves all existing tables and records.
-- ============================================================================

-- 1. Ensure expected columns, constraints, and indexes exist on core tables
ALTER TABLE IF EXISTS users ADD COLUMN IF NOT EXISTS normalized_email TEXT;
ALTER TABLE IF EXISTS users ADD COLUMN IF NOT EXISTS normalized_phone TEXT;
ALTER TABLE IF EXISTS users ADD COLUMN IF NOT EXISTS avatar_url TEXT;
ALTER TABLE IF EXISTS users ADD COLUMN IF NOT EXISTS saved_addresses JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE IF EXISTS users ADD COLUMN IF NOT EXISTS bank_details JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE IF EXISTS users ADD COLUMN IF NOT EXISTS wishlist_product_ids JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE IF EXISTS users ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_users_normalized_phone ON users (normalized_phone);
CREATE INDEX IF NOT EXISTS idx_users_normalized_email ON users (normalized_email);

ALTER TABLE IF EXISTS products ADD COLUMN IF NOT EXISTS collection TEXT NOT NULL DEFAULT 'men';
ALTER TABLE IF EXISTS products ADD COLUMN IF NOT EXISTS back_image TEXT;
ALTER TABLE IF EXISTS products ADD COLUMN IF NOT EXISTS color_images JSONB;
ALTER TABLE IF EXISTS products ADD COLUMN IF NOT EXISTS is_featured BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE IF EXISTS products ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_products_collection_category ON products (collection, category);

ALTER TABLE IF EXISTS orders ADD COLUMN IF NOT EXISTS user_id TEXT;
ALTER TABLE IF EXISTS orders ADD COLUMN IF NOT EXISTS payment_method TEXT;
ALTER TABLE IF EXISTS orders ADD COLUMN IF NOT EXISTS payment_channel TEXT;
ALTER TABLE IF EXISTS orders ADD COLUMN IF NOT EXISTS payment_status TEXT;
ALTER TABLE IF EXISTS orders ADD COLUMN IF NOT EXISTS transaction_id TEXT;
ALTER TABLE IF EXISTS orders ADD COLUMN IF NOT EXISTS bill_number TEXT;
ALTER TABLE IF EXISTS orders ADD COLUMN IF NOT EXISTS razorpay_order_id TEXT;
ALTER TABLE IF EXISTS orders ADD COLUMN IF NOT EXISTS razorpay_payment_id TEXT;
ALTER TABLE IF EXISTS orders ADD COLUMN IF NOT EXISTS razorpay_signature TEXT;
ALTER TABLE IF EXISTS orders ADD COLUMN IF NOT EXISTS razorpay_me_url TEXT;
ALTER TABLE IF EXISTS orders ADD COLUMN IF NOT EXISTS gateway_confirmed_at TEXT;
ALTER TABLE IF EXISTS orders ADD COLUMN IF NOT EXISTS pdf_url TEXT;
ALTER TABLE IF EXISTS orders ADD COLUMN IF NOT EXISTS pdf_filename TEXT;
ALTER TABLE IF EXISTS orders ADD COLUMN IF NOT EXISTS tracking_number TEXT;
ALTER TABLE IF EXISTS orders ADD COLUMN IF NOT EXISTS carrier TEXT;
ALTER TABLE IF EXISTS orders ADD COLUMN IF NOT EXISTS estimated_delivery TEXT;
ALTER TABLE IF EXISTS orders ADD COLUMN IF NOT EXISTS dispatch_status JSONB;
-- Keep stock_deducted nullable with no DEFAULT TRUE backfill so existing pre-migration
-- orders retain NULL (unverified historical deduction state) rather than assuming stock
-- was already deducted or rewriting historical rows.
ALTER TABLE IF EXISTS orders ADD COLUMN IF NOT EXISTS stock_deducted BOOLEAN;
ALTER TABLE IF EXISTS orders ADD COLUMN IF NOT EXISTS is_guest BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE IF EXISTS orders ADD COLUMN IF NOT EXISTS idempotency_key TEXT;
ALTER TABLE IF EXISTS orders ADD COLUMN IF NOT EXISTS created_ts TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE IF EXISTS orders ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_orders_user_id ON orders (user_id);
CREATE INDEX IF NOT EXISTS idx_orders_is_guest ON orders (is_guest);
CREATE INDEX IF NOT EXISTS idx_orders_created_ts ON orders (created_ts DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_idempotency_key_unique
  ON orders (idempotency_key) WHERE idempotency_key IS NOT NULL AND idempotency_key <> '';
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_razorpay_payment_id_unique
  ON orders (razorpay_payment_id) WHERE razorpay_payment_id IS NOT NULL AND razorpay_payment_id <> '';
CREATE INDEX IF NOT EXISTS idx_orders_razorpay_order_id
  ON orders (razorpay_order_id) WHERE razorpay_order_id IS NOT NULL AND razorpay_order_id <> '';

ALTER TABLE IF EXISTS reviews ADD COLUMN IF NOT EXISTS matched_user_id TEXT;
ALTER TABLE IF EXISTS reviews ADD COLUMN IF NOT EXISTS product_id TEXT;
ALTER TABLE IF EXISTS reviews ADD COLUMN IF NOT EXISTS product_name TEXT;
ALTER TABLE IF EXISTS reviews ADD COLUMN IF NOT EXISTS created_ts TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_reviews_created_ts ON reviews (created_ts DESC);

-- 2. Persistent Razorpay Payment Sessions (webhook idempotency & Netlify serverless support)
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

ALTER TABLE IF EXISTS payment_sessions ADD COLUMN IF NOT EXISTS user_id TEXT;
ALTER TABLE IF EXISTS payment_sessions ADD COLUMN IF NOT EXISTS guest_token_hash TEXT;
ALTER TABLE IF EXISTS payment_sessions ADD COLUMN IF NOT EXISTS verification_status TEXT NOT NULL DEFAULT 'pending';
ALTER TABLE IF EXISTS payment_sessions ADD COLUMN IF NOT EXISTS submitted_reference TEXT;

CREATE INDEX IF NOT EXISTS idx_payment_sessions_payment_id
  ON payment_sessions (razorpay_payment_id) WHERE razorpay_payment_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_sessions_razorpay_payment_id_unique
  ON payment_sessions (razorpay_payment_id)
  WHERE gateway_confirmed = TRUE AND razorpay_payment_id IS NOT NULL AND razorpay_payment_id <> '';
CREATE INDEX IF NOT EXISTS idx_payment_sessions_bill_number
  ON payment_sessions (bill_number);
CREATE INDEX IF NOT EXISTS idx_payment_sessions_payment_link_id
  ON payment_sessions (payment_link_id) WHERE payment_link_id IS NOT NULL;

-- 3. Persistent Retryable Fulfillment Outbox (reliable invoice & notification dispatch)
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

-- 4. Durable Per-Channel Delivery Records (prevents duplicate sends on crash/retry)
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

-- 5. Unmatched / Mismatched Webhook Payments Pending Admin Reconciliation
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

-- 6. Guest Order Access Tokens (stores ONLY SHA-256 hash, bound 1:1 to a single guest order)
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

-- 7. Guest Order Recovery OTPs (stores ONLY HMAC-SHA256 hash, 5-min expiry, single-use)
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

-- 8. Distributed Rate Limiting Store (PostgreSQL-backed for serverless instances)
CREATE TABLE IF NOT EXISTS rate_limits (
  rate_key TEXT PRIMARY KEY,
  attempts INTEGER NOT NULL DEFAULT 1,
  window_start TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_rate_limits_expires_at
  ON rate_limits (expires_at);

-- 9. Row Level Security (RLS) for Server-Side Express Architecture
-- All database operations execute through the trusted Express backend (`postgres` / `service_role`).
-- Enabling RLS with no permissive policies for `anon` or `authenticated` blocks direct
-- browser PostgREST exposure while allowing the backend connection full operational access.
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE admins ENABLE ROW LEVEL SECURITY;
ALTER TABLE products ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE fulfillment_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE fulfillment_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE unreconciled_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE guest_order_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE guest_recovery_otps ENABLE ROW LEVEL SECURITY;
ALTER TABLE rate_limits ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE users, admins, products, orders, reviews, payment_sessions, fulfillment_outbox, fulfillment_deliveries, unreconciled_payments, guest_order_tokens, guest_recovery_otps, rate_limits FROM anon;
REVOKE ALL ON TABLE users, admins, products, orders, reviews, payment_sessions, fulfillment_outbox, fulfillment_deliveries, unreconciled_payments, guest_order_tokens, guest_recovery_otps, rate_limits FROM authenticated;

