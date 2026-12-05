import express, { Request, Response, NextFunction } from "express";
import crypto from "node:crypto";
import {
  ADMIN_COOKIE,
  authorizeGuestOrderAccess,
  consumeDistributedRateLimit,
  CUSTOMER_COOKIE,
  DatabaseNotConfiguredError,
  ensurePgSchema,
  generateGuestOrderToken,
  generateGuestRecoveryOtp,
  getGuestOtpVerifyOrderLimitConfig,
  getTrustedClientIp,
  GUEST_ORDER_TOKEN_TTL_DAYS,
  GUEST_RECOVERY_OTP_COOLDOWN_SECONDS,
  GUEST_RECOVERY_OTP_MAX_ATTEMPTS,
  GUEST_RECOVERY_OTP_TTL_MINUTES,
  hashGuestOrderToken,
  hashGuestRecoveryOtp,
  hashPassword,
  isPostgresConfigured,
  isSessionSecretConfigured,
  parseCookies,
  passesCsrfCheck,
  readGuestAccessEntriesFromRequest,
  removeGuestAccessCookieEntries,
  resolveAuthFromRequest,
  resolveGuestTokenFromRequest,
  SessionSecretMissingError,
  signAuthToken,
  upsertGuestAccessCookie,
  verifyAuthToken,
  verifyGuestOrderTokenHash,
  verifyGuestRecoveryOtpHash,
  verifyPassword,
  type AuthTokenPayload,
} from "./pgDb";
import {
  InsufficientStockError,
  OrderValidationError,
  PaymentConflictError,
  processOutboxJobForOrder,
  sweepDueOutboxJobs,
  enqueueOutboxDispatchTx,
  deductStockForOrderItems,
  validateAndPriceOrderItemsTx,
  verifyOrderItemsAndDeliveryMatch,
  verifyOrderMatchesPaymentSession,
} from "./fulfillmentOutbox";
import {
  mapDbOrderRowToDispatchPayload,
  recoverUncertainDeliveriesForOrder,
  sendGuestRecoveryOtpEmail,
  type DeliveryChannel,
} from "./notificationRoutes";
import { generateAndStorePdfBill, getPublicBaseUrl } from "./pdfInvoice";

interface AuthedRequest extends Request {
  auth?: AuthTokenPayload;
}

const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 7; // 7 days

function isHttpsRequest(req: Request): boolean {
  const fwdProto = String(req.headers["x-forwarded-proto"] || "").toLowerCase();
  return req.secure || fwdProto.includes("https");
}

function setSessionCookie(req: Request, res: Response, name: string, token: string): void {
  const isHttps = isHttpsRequest(req);
  const attrs = [
    `${name}=${encodeURIComponent(token)}`,
    "Path=/",
    `Max-Age=${SESSION_MAX_AGE_SECONDS}`,
    "HttpOnly",
    ...(isHttps ? ["Secure", "SameSite=None", "Partitioned"] : ["SameSite=Lax"]),
  ];
  res.append("Set-Cookie", attrs.join("; "));
}

function clearSessionCookie(req: Request, res: Response, name: string): void {
  const isHttps = isHttpsRequest(req);
  const attrs = [
    `${name}=`,
    "Path=/",
    "Max-Age=0",
    "Expires=Thu, 01 Jan 1970 00:00:00 GMT",
    "HttpOnly",
    ...(isHttps ? ["Secure", "SameSite=None", "Partitioned"] : ["SameSite=Lax"]),
  ];
  res.append("Set-Cookie", attrs.join("; "));
}

function normalizePhone(phone: string): string {
  return String(phone || "").replace(/[^0-9]/g, "");
}

function normalizePhoneKey(phone: string): string {
  const digits = normalizePhone(phone);
  return digits.length > 10 ? digits.slice(-10) : digits;
}

function normalizeEmail(email: string): string {
  return String(email || "").trim().toLowerCase();
}

function mapUserRow(row: any) {
  return {
    id: String(row.id),
    name: String(row.name),
    email: String(row.email),
    normalizedEmail: String(row.normalized_email || normalizeEmail(row.email)),
    phone: String(row.phone),
    normalizedPhone: String(row.normalized_phone || normalizePhoneKey(row.phone)),
    avatarUrl: row.avatar_url || undefined,
    createdAt: String(row.created_at),
    savedAddresses: Array.isArray(row.saved_addresses) ? row.saved_addresses : [],
    bankDetails:
      row.bank_details && typeof row.bank_details === "object" ? row.bank_details : {},
    wishlistProductIds: Array.isArray(row.wishlist_product_ids)
      ? row.wishlist_product_ids
      : [],
  };
}

function mapProductRow(row: any) {
  return {
    id: String(row.id),
    name: String(row.name),
    description: String(row.description || ""),
    basePrice: Number(row.base_price ?? 0),
    price: Number(row.price ?? 0),
    collection: row.collection === "women" ? "women" : "men",
    category: String(row.category || ""),
    images: Array.isArray(row.images) ? row.images : [],
    backImage: row.back_image || undefined,
    colors: Array.isArray(row.colors) ? row.colors : [],
    colorImages:
      row.color_images && typeof row.color_images === "object"
        ? row.color_images
        : undefined,
    sizes: Array.isArray(row.sizes) ? row.sizes : [],
    isAvailable: Boolean(row.is_available),
    stockCount: Number(row.stock_count ?? 0),
    brandId: row.brand_id || undefined,
    brandName: row.brand_name || undefined,
    brandShopName: row.brand_shop_name || undefined,
    brandContactPerson: row.brand_contact_person || undefined,
    brandPhone: row.brand_phone || undefined,
    brandWhatsapp: row.brand_whatsapp || undefined,
    brandLocation: row.brand_location || undefined,
    brandEmail: row.brand_email || undefined,
    sku: row.sku || undefined,
    initialStock: row.initial_stock != null ? Number(row.initial_stock) : undefined,
    sourcingLeadTime: row.sourcing_lead_time || undefined,
    isFeatured: Boolean(row.is_featured),
  };
}

function mapOrderRow(row: any) {
  return {
    id: String(row.id),
    userId: row.user_id || undefined,
    isGuest: Boolean(row.is_guest || !row.user_id),
    customerName: String(row.customer_name),
    customerPhone: String(row.customer_phone),
    customerEmail: row.customer_email || undefined,
    customerAddress: row.customer_address || undefined,
    deliveryMethod: row.delivery_method === "pickup" ? "pickup" : "delivery",
    items: Array.isArray(row.items) ? row.items : [],
    totalAmount: Number(row.total_amount ?? 0),
    status: String(row.status || "pending"),
    createdAt: String(row.created_at),
    paymentMethod: row.payment_method || undefined,
    paymentChannel: row.payment_channel || undefined,
    paymentStatus: row.payment_status || undefined,
    transactionId: row.transaction_id || undefined,
    billNumber: row.bill_number || undefined,
    razorpayOrderId: row.razorpay_order_id || undefined,
    razorpayPaymentId: row.razorpay_payment_id || undefined,
    razorpaySignature: row.razorpay_signature || undefined,
    razorpayMeUrl: row.razorpay_me_url || undefined,
    gatewayConfirmedAt: row.gateway_confirmed_at || undefined,
    pdfUrl: row.pdf_url || undefined,
    pdfFilename: row.pdf_filename || undefined,
    trackingNumber: row.tracking_number || undefined,
    carrier: row.carrier || undefined,
    estimatedDelivery: row.estimated_delivery || undefined,
    dispatchStatus:
      row.dispatch_status && typeof row.dispatch_status === "object"
        ? row.dispatch_status
        : undefined,
  };
}

function mapReviewRow(row: any) {
  return {
    id: String(row.id),
    reviewerName: String(row.reviewer_name),
    reviewerEmail: row.reviewer_email || undefined,
    reviewerPhone: row.reviewer_phone || undefined,
    matchedUserId: row.matched_user_id || undefined,
    reviewerAvatar: row.reviewer_avatar || undefined,
    roleOrCompany: row.role_or_company || undefined,
    productId: row.product_id || undefined,
    productName: row.product_name || undefined,
    rating: Number(row.rating ?? 5),
    highlight: String(row.highlight || ""),
    content: String(row.content || ""),
    createdAt: String(row.created_at),
  };
}

function handleDbError(res: Response, err: unknown, fallbackMessage: string) {
  if (err instanceof DatabaseNotConfiguredError) {
    return res.status(503).json({
      configured: false,
      error: err.message,
    });
  }
  if (err instanceof SessionSecretMissingError) {
    return res.status(500).json({
      configured: isPostgresConfigured(),
      code: "session_secret_missing",
      error: err.message,
    });
  }
  if (
    err instanceof OrderValidationError ||
    err instanceof InsufficientStockError ||
    err instanceof PaymentConflictError
  ) {
    return res.status(err.statusCode).json({
      error: err.message,
    });
  }
  console.error(fallbackMessage, err);
  return res.status(500).json({
    configured: isPostgresConfigured(),
    error: fallbackMessage,
  });
}

function requireAuth(preferRole: "any" | "customer" | "admin" = "any") {
  return (req: AuthedRequest, res: Response, next: NextFunction) => {
    const { payload, viaCookie } = resolveAuthFromRequest(req, preferRole);
    if (!payload) {
      return res.status(401).json({ error: "Authentication required." });
    }
    if (viaCookie && !passesCsrfCheck(req)) {
      return res.status(403).json({ error: "Invalid request origin." });
    }
    req.auth = payload;
    next();
  };
}

function requireAdmin(req: AuthedRequest, res: Response, next: NextFunction) {
  requireAuth("admin")(req, res, () => {
    if (req.auth?.role !== "admin") {
      return res.status(403).json({ error: "Administrator access required." });
    }
    next();
  });
}

function timingSafeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function registerDbRoutes(app: express.Express) {
  // --------------------------------------------------------------------------
  // 1. HEALTH & STATUS
  // --------------------------------------------------------------------------
  app.get("/api/db/health", async (_req, res) => {
    const sessionConfigured = isSessionSecretConfigured();
    if (!isPostgresConfigured()) {
      return res.status(503).json({
        ok: false,
        configured: false,
        sessionConfigured,
        engine: "postgresql",
        error:
          "PostgreSQL database is not configured yet. Add DATABASE_URL or PGHOST, PGPORT, PGDATABASE, PGUSER, PGPASSWORD in Settings → Secrets.",
      });
    }
    try {
      const pool = await ensurePgSchema();
      await pool.query("SELECT 1");
      return res.json({
        ok: true,
        configured: true,
        sessionConfigured,
        engine: "postgresql",
      });
    } catch (err) {
      return handleDbError(res, err, "Unable to connect to PostgreSQL database.");
    }
  });

  // --------------------------------------------------------------------------
  // 2. SESSION RESTORE & LOGOUT (HTTP-Only Cookies + Bearer Support)
  // --------------------------------------------------------------------------
  app.get("/api/db/auth/session", async (req, res) => {
    const configured = isPostgresConfigured();
    const cookies = parseCookies(req.headers.cookie);

    const adminAuth = resolveAuthFromRequest(req, "admin");
    const isAdmin = Boolean(adminAuth.payload?.role === "admin");
    const adminUsername = isAdmin ? adminAuth.payload?.sub || "admin" : null;

    let customer: any = null;
    const customerToken =
      cookies[CUSTOMER_COOKIE] ||
      (req.headers.authorization?.startsWith("Bearer ")
        ? req.headers.authorization.slice("Bearer ".length).trim()
        : "");
    const customerPayload = customerToken ? verifyAuthToken(customerToken) : null;

    if (customerPayload?.role === "customer" && configured) {
      try {
        const pool = await ensurePgSchema();
        const result = await pool.query("SELECT * FROM users WHERE id = $1 LIMIT 1", [
          customerPayload.sub,
        ]);
        if (result.rows.length > 0) {
          customer = mapUserRow(result.rows[0]);
        }
      } catch {
        // Return null customer cleanly if DB temporarily unavailable
      }
    }

    return res.json({
      configured,
      customer,
      isAdmin,
      adminUsername,
    });
  });

  app.post("/api/db/auth/logout", (req, res) => {
    clearSessionCookie(req, res, CUSTOMER_COOKIE);
    return res.json({ ok: true });
  });

  app.post("/api/db/admin/logout", (req, res) => {
    clearSessionCookie(req, res, ADMIN_COOKIE);
    return res.json({ ok: true });
  });

  // --------------------------------------------------------------------------
  // 3. CUSTOMER AUTHENTICATION (Phone/Email + Password, bcrypt, HTTP-only cookie)
  // --------------------------------------------------------------------------
  app.post("/api/db/auth/signup", async (req, res) => {
    try {
      const pool = await ensurePgSchema();
      const name = String(req.body?.name || "").trim();
      const email = String(req.body?.email || "").trim();
      const phone = String(req.body?.phone || "").trim();
      const password = String(req.body?.password || "");
      const avatarUrl =
        typeof req.body?.avatarUrl === "string" ? req.body.avatarUrl.trim() : null;

      if (!name || name.length > 120) {
        return res.status(400).json({ error: "Please enter a valid full name." });
      }
      const normEmail = normalizeEmail(email);
      const normPhone = normalizePhoneKey(phone);
      if (!normEmail || !normEmail.includes("@") || !normEmail.includes(".")) {
        return res.status(400).json({ error: "Please enter a valid email ID." });
      }
      if (normPhone.length < 8) {
        return res
          .status(400)
          .json({ error: "Please enter a valid phone number (at least 8 digits)." });
      }
      if (password.length < 4 || password.length > 200) {
        return res
          .status(400)
          .json({ error: "Please create a password (at least 4 characters)." });
      }

      const dupEmail = await pool.query(
        "SELECT id FROM users WHERE normalized_email = $1 LIMIT 1",
        [normEmail]
      );
      if (dupEmail.rows.length > 0) {
        return res.status(409).json({
          error: "An account with this email ID already exists. Please login instead.",
        });
      }

      const dupPhone = await pool.query(
        "SELECT id FROM users WHERE normalized_phone = $1 LIMIT 1",
        [normPhone]
      );
      if (dupPhone.rows.length > 0) {
        return res.status(409).json({
          error: "An account with this phone number already exists. Please login instead.",
        });
      }

      const id = `usr_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
      const createdAt = new Date().toISOString().split("T")[0];
      const passwordHash = await hashPassword(password);

      const inserted = await pool.query(
        `INSERT INTO users (
          id, name, email, normalized_email, phone, normalized_phone,
          password_hash, avatar_url, saved_addresses, bank_details, wishlist_product_ids, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, '[]'::jsonb, '{}'::jsonb, '[]'::jsonb, $9)
        RETURNING *`,
        [id, name, email, normEmail, phone, normPhone, passwordHash, avatarUrl, createdAt]
      );

      const user = mapUserRow(inserted.rows[0]);
      const token = signAuthToken(user.id, "customer");
      setSessionCookie(req, res, CUSTOMER_COOKIE, token);
      return res.status(201).json({ user, token });
    } catch (err) {
      return handleDbError(res, err, "Failed to create customer account.");
    }
  });

  app.post("/api/db/auth/login", async (req, res) => {
    try {
      const pool = await ensurePgSchema();
      const identifier = String(req.body?.identifier || "").trim();
      const password = String(req.body?.password || "");
      const loginMethod = req.body?.loginMethod === "email" ? "email" : "phone";

      if (!identifier || !password) {
        return res
          .status(400)
          .json({ error: "Please enter your phone/email and password." });
      }

      const normEmail = normalizeEmail(identifier);
      const normPhone = normalizePhoneKey(identifier);

      const result =
        loginMethod === "email"
          ? await pool.query(
              "SELECT * FROM users WHERE normalized_email = $1 LIMIT 1",
              [normEmail]
            )
          : await pool.query(
              "SELECT * FROM users WHERE normalized_phone = $1 LIMIT 1",
              [normPhone]
            );

      if (result.rows.length === 0) {
        return res.status(404).json({
          error:
            loginMethod === "phone"
              ? "No customer account found with this phone number. Please switch to Email ID or Sign Up first."
              : "No customer account found with this email ID. Please switch to Phone Number or Sign Up first.",
        });
      }

      const row = result.rows[0];
      const passwordOk = await verifyPassword(password, String(row.password_hash || ""));
      if (!passwordOk) {
        return res
          .status(401)
          .json({ error: "Incorrect password. Please check your password and try again." });
      }

      // Seamlessly upgrade legacy scrypt hashes to bcrypt on login
      if (String(row.password_hash || "").startsWith("scrypt$")) {
        const nextHash = await hashPassword(password);
        await pool.query(
          "UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2",
          [nextHash, row.id]
        );
      }

      const user = mapUserRow(row);
      const token = signAuthToken(user.id, "customer");
      setSessionCookie(req, res, CUSTOMER_COOKIE, token);
      return res.json({ user, token });
    } catch (err) {
      return handleDbError(res, err, "Unable to sign in right now.");
    }
  });

  app.get("/api/db/auth/me", requireAuth("customer"), async (req: AuthedRequest, res) => {
    try {
      const pool = await ensurePgSchema();
      const result = await pool.query("SELECT * FROM users WHERE id = $1 LIMIT 1", [
        req.auth!.sub,
      ]);
      if (result.rows.length === 0) {
        return res.status(404).json({ error: "Customer account not found." });
      }
      return res.json({ user: mapUserRow(result.rows[0]) });
    } catch (err) {
      return handleDbError(res, err, "Failed to refresh customer profile.");
    }
  });

  app.put("/api/db/users/:id", requireAuth("any"), async (req: AuthedRequest, res) => {
    const targetId = String(req.params.id || "");
    if (req.auth?.role !== "admin" && req.auth?.sub !== targetId) {
      return res.status(403).json({ error: "You can only update your own profile." });
    }
    try {
      const pool = await ensurePgSchema();
      const existingRes = await pool.query("SELECT * FROM users WHERE id = $1 LIMIT 1", [
        targetId,
      ]);
      if (existingRes.rows.length === 0) {
        return res.status(404).json({ error: "Customer account not found." });
      }
      const prev = existingRes.rows[0];

      const name =
        typeof req.body?.name === "string" && req.body.name.trim()
          ? req.body.name.trim().slice(0, 120)
          : prev.name;
      const email =
        typeof req.body?.email === "string" && req.body.email.trim()
          ? req.body.email.trim()
          : prev.email;
      const phone =
        typeof req.body?.phone === "string" && req.body.phone.trim()
          ? req.body.phone.trim()
          : prev.phone;
      const avatarUrl =
        typeof req.body?.avatarUrl === "string" ? req.body.avatarUrl.trim() : prev.avatar_url;
      const savedAddresses = Array.isArray(req.body?.savedAddresses)
        ? req.body.savedAddresses
        : prev.saved_addresses;
      const bankDetails =
        req.body?.bankDetails && typeof req.body.bankDetails === "object"
          ? req.body.bankDetails
          : prev.bank_details;
      const wishlistProductIds = Array.isArray(req.body?.wishlistProductIds)
        ? req.body.wishlistProductIds.filter((id: unknown) => typeof id === "string")
        : prev.wishlist_product_ids;

      const updated = await pool.query(
        `UPDATE users SET
          name = $1,
          email = $2,
          normalized_email = $3,
          phone = $4,
          normalized_phone = $5,
          avatar_url = $6,
          saved_addresses = $7::jsonb,
          bank_details = $8::jsonb,
          wishlist_product_ids = $9::jsonb,
          updated_at = NOW()
        WHERE id = $10
        RETURNING *`,
        [
          name,
          email,
          normalizeEmail(email),
          phone,
          normalizePhoneKey(phone),
          avatarUrl,
          JSON.stringify(savedAddresses || []),
          JSON.stringify(bankDetails || {}),
          JSON.stringify(wishlistProductIds || []),
          targetId,
        ]
      );

      return res.json({ user: mapUserRow(updated.rows[0]) });
    } catch (err) {
      return handleDbError(res, err, "Failed to update customer profile.");
    }
  });

  app.patch(
    "/api/db/users/:id/wishlist",
    requireAuth("any"),
    async (req: AuthedRequest, res) => {
      const targetId = String(req.params.id || "");
      if (req.auth?.role !== "admin" && req.auth?.sub !== targetId) {
        return res.status(403).json({ error: "You can only update your own wishlist." });
      }
      const wishlistIds = Array.isArray(req.body?.wishlistProductIds)
        ? Array.from(
            new Set(
              req.body.wishlistProductIds
                .filter((x: unknown): x is string => typeof x === "string")
                .map((x: string) => x.trim())
                .filter(Boolean)
            )
          ).slice(0, 200)
        : null;

      if (!wishlistIds) {
        return res.status(400).json({ error: "wishlistProductIds array is required." });
      }

      try {
        const pool = await ensurePgSchema();
        const updated = await pool.query(
          `UPDATE users SET wishlist_product_ids = $1::jsonb, updated_at = NOW()
           WHERE id = $2 RETURNING wishlist_product_ids`,
          [JSON.stringify(wishlistIds), targetId]
        );
        if (updated.rows.length === 0) {
          return res.status(404).json({ error: "Customer account not found." });
        }
        return res.json({ wishlistProductIds: updated.rows[0].wishlist_product_ids || [] });
      } catch (err) {
        return handleDbError(res, err, "Failed to update saved wishlist items.");
      }
    }
  );

  app.get("/api/db/users", requireAdmin, async (_req, res) => {
    try {
      const pool = await ensurePgSchema();
      const result = await pool.query(
        "SELECT * FROM users ORDER BY updated_at DESC LIMIT 500"
      );
      return res.json({ users: result.rows.map(mapUserRow) });
    } catch (err) {
      return handleDbError(res, err, "Failed to fetch registered users.");
    }
  });

  app.delete("/api/db/users", requireAdmin, async (_req, res) => {
    try {
      const pool = await ensurePgSchema();
      const result = await pool.query("DELETE FROM users");
      return res.json({ deletedCount: result.rowCount || 0 });
    } catch (err) {
      return handleDbError(res, err, "Failed to purge customer accounts.");
    }
  });

  // --------------------------------------------------------------------------
  // 4. MERCHANT ADMIN AUTH (Env ADMIN_PASSWORD override OR one-time Postgres claim)
  // --------------------------------------------------------------------------
  app.get("/api/db/admin/status", async (_req, res) => {
    const envPassConfigured = Boolean(process.env.ADMIN_PASSWORD?.trim());
    if (!isPostgresConfigured()) {
      return res.json({
        configured: false,
        configuredByEnv: envPassConfigured,
        claimed: false,
      });
    }
    try {
      const pool = await ensurePgSchema();
      const snap = await pool.query("SELECT id, username FROM admins LIMIT 1");
      return res.json({
        configured: true,
        configuredByEnv: envPassConfigured,
        claimed: snap.rows.length > 0,
      });
    } catch (err) {
      return handleDbError(res, err, "Failed to check admin status.");
    }
  });

  app.post("/api/db/admin/claim", async (req, res) => {
    if (process.env.ADMIN_PASSWORD?.trim()) {
      return res.status(403).json({
        error: "Admin credentials are managed via server environment configuration.",
      });
    }
    try {
      const pool = await ensurePgSchema();
      const username = String(req.body?.username || "admin").trim() || "admin";
      const password = String(req.body?.password || "");
      if (username.length < 2 || username.length > 64) {
        return res.status(400).json({ error: "Enter a valid admin username." });
      }
      if (password.length < 6 || password.length > 200) {
        return res
          .status(400)
          .json({ error: "Admin password must be at least 6 characters." });
      }

      const existing = await pool.query("SELECT id FROM admins LIMIT 1");
      if (existing.rows.length > 0) {
        return res
          .status(409)
          .json({ error: "Merchant admin account has already been claimed. Please sign in." });
      }

      const passwordHash = await hashPassword(password);
      const inserted = await pool.query(
        `INSERT INTO admins (id, username, password_hash)
         VALUES ('admin', $1, $2)
         ON CONFLICT (id) DO NOTHING
         RETURNING id`,
        [username, passwordHash]
      );
      if (inserted.rows.length === 0) {
        return res
          .status(409)
          .json({ error: "Merchant admin account has already been claimed." });
      }

      const token = signAuthToken(username, "admin");
      setSessionCookie(req, res, ADMIN_COOKIE, token);
      return res.status(201).json({ ok: true, token });
    } catch (err) {
      return handleDbError(res, err, "Failed to claim admin account.");
    }
  });

  app.post("/api/db/admin/login", async (req, res) => {
    const username = String(req.body?.username || "").trim();
    const password = String(req.body?.password || "");
    if (!username || !password) {
      return res
        .status(400)
        .json({ error: "Please enter both admin username and password." });
    }

    const envPassword = process.env.ADMIN_PASSWORD?.trim();
    if (envPassword) {
      const envUsername = process.env.ADMIN_USERNAME?.trim() || "admin";
      if (timingSafeEquals(username, envUsername) && timingSafeEquals(password, envPassword)) {
        try {
          const token = signAuthToken(envUsername, "admin");
          setSessionCookie(req, res, ADMIN_COOKIE, token);
          return res.json({ ok: true, token });
        } catch (err) {
          return handleDbError(res, err, "Unable to create admin session.");
        }
      }
      return res.status(401).json({ error: "Invalid admin username or password." });
    }

    try {
      const pool = await ensurePgSchema();
      const result = await pool.query(
        "SELECT * FROM admins WHERE username = $1 LIMIT 1",
        [username]
      );
      if (result.rows.length === 0) {
        const anyAdmin = await pool.query("SELECT id FROM admins LIMIT 1");
        if (anyAdmin.rows.length === 0) {
          return res.status(404).json({
            needsSetup: true,
            error: "No admin account has been configured yet. Create your Merchant Admin password below.",
          });
        }
        return res.status(401).json({ error: "Invalid admin username or password." });
      }

      const admin = result.rows[0];
      const passwordOk = await verifyPassword(password, String(admin.password_hash || ""));
      if (!passwordOk) {
        return res.status(401).json({ error: "Invalid admin username or password." });
      }

      if (String(admin.password_hash || "").startsWith("scrypt$")) {
        const nextHash = await hashPassword(password);
        await pool.query("UPDATE admins SET password_hash = $1 WHERE id = $2", [
          nextHash,
          admin.id,
        ]);
      }

      const token = signAuthToken(String(admin.username), "admin");
      setSessionCookie(req, res, ADMIN_COOKIE, token);
      return res.json({ ok: true, token });
    } catch (err) {
      return handleDbError(res, err, "Unable to verify admin credentials.");
    }
  });

  // --------------------------------------------------------------------------
  // 5. PRODUCTS CATALOG
  // --------------------------------------------------------------------------
  app.get("/api/db/products", async (_req, res) => {
    try {
      const pool = await ensurePgSchema();
      const result = await pool.query("SELECT * FROM products ORDER BY id ASC");
      return res.json({ products: result.rows.map(mapProductRow) });
    } catch (err) {
      return handleDbError(res, err, "Failed to load catalog products.");
    }
  });

  app.post("/api/db/products/seed", async (req, res) => {
    const items = Array.isArray(req.body?.products) ? req.body.products : [];
    if (items.length === 0) {
      return res.json({ seeded: false });
    }
    try {
      const pool = await ensurePgSchema();
      const countRes = await pool.query("SELECT COUNT(*)::int AS cnt FROM products");
      if (Number(countRes.rows[0]?.cnt || 0) > 0) {
        return res.json({ seeded: false });
      }

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        for (const p of items) {
          if (!p?.id || !p?.name) continue;
          await client.query(
            `INSERT INTO products (
              id, name, description, base_price, price, collection, category,
              images, back_image, colors, color_images, sizes, is_available,
              stock_count, brand_id, brand_name, brand_shop_name, brand_contact_person,
              brand_phone, brand_whatsapp, brand_location, brand_email,
              sku, initial_stock, sourcing_lead_time, is_featured
            ) VALUES (
              $1, $2, $3, $4, $5, $6, $7,
              $8::jsonb, $9, $10::jsonb, $11::jsonb, $12::jsonb, $13,
              $14, $15, $16, $17, $18,
              $19, $20, $21, $22,
              $23, $24, $25, $26
            )
            ON CONFLICT (id) DO NOTHING`,
            [
              String(p.id),
              String(p.name),
              String(p.description || ""),
              Number(p.basePrice ?? 0),
              Number(p.price ?? 0),
              p.collection === "women" ? "women" : "men",
              String(p.category || "Oversized Tshirts (Men)"),
              JSON.stringify(Array.isArray(p.images) ? p.images : []),
              p.backImage || null,
              JSON.stringify(Array.isArray(p.colors) ? p.colors : []),
              p.colorImages ? JSON.stringify(p.colorImages) : null,
              JSON.stringify(Array.isArray(p.sizes) ? p.sizes : []),
              p.isAvailable !== false,
              Math.max(0, Number(p.stockCount ?? 0)),
              p.brandId || null,
              p.brandName || null,
              p.brandShopName || null,
              p.brandContactPerson || null,
              p.brandPhone || null,
              p.brandWhatsapp || null,
              p.brandLocation || null,
              p.brandEmail || null,
              p.sku || null,
              p.initialStock != null ? Number(p.initialStock) : null,
              p.sourcingLeadTime || null,
              Boolean(p.isFeatured),
            ]
          );
        }
        await client.query("COMMIT");
      } catch (txErr) {
        await client.query("ROLLBACK");
        throw txErr;
      } finally {
        client.release();
      }
      return res.json({ seeded: true });
    } catch (err) {
      return handleDbError(res, err, "Failed to seed catalog products.");
    }
  });

  function parseNonNegativeStockInt(raw: unknown): { ok: true; value: number } | { ok: false; error: string } {
    if (raw === undefined || raw === null || raw === "") {
      return { ok: false, error: "Stock quantity is required and must be a non-negative integer." };
    }
    const num = typeof raw === "number" ? raw : Number(String(raw).trim());
    if (!Number.isFinite(num) || !Number.isInteger(num) || num < 0) {
      return { ok: false, error: "Stock quantity cannot be negative and must be a whole number." };
    }
    return { ok: true, value: num };
  }

  app.put("/api/db/products/:id", requireAdmin, async (req, res) => {
    const p = req.body || {};
    const productId = String(req.params.id || p.id || "").trim();
    if (!productId || !String(p.name || "").trim()) {
      return res.status(400).json({ error: "Product ID and name are required." });
    }
    const basePrice = Number(p.basePrice ?? 0);
    const price = Number(p.price ?? 0);
    if (!Number.isFinite(basePrice) || basePrice < 0 || !Number.isFinite(price) || price < 0) {
      return res.status(400).json({ error: "Wholesale and retail prices must be valid non-negative numbers." });
    }

    const syncStock = Boolean(p.syncStock);
    const hasStockField = p.stockCount !== undefined && p.stockCount !== null && p.stockCount !== "";
    let validatedInsertStock = 0;
    if (hasStockField) {
      const parsed = parseNonNegativeStockInt(p.stockCount);
      if (!parsed.ok) {
        return res.status(400).json({ error: (parsed as { ok: false; error: string }).error });
      }
      validatedInsertStock = parsed.value;
    } else if (syncStock) {
      return res.status(400).json({ error: "Stock quantity is required when updating stock." });
    }

    const parsedInitialStock =
      p.initialStock !== undefined && p.initialStock !== null && p.initialStock !== ""
        ? parseNonNegativeStockInt(p.initialStock)
        : null;
    if (parsedInitialStock && !parsedInitialStock.ok) {
      return res.status(400).json({ error: (parsedInitialStock as { ok: false; error: string }).error });
    }

    try {
      const pool = await ensurePgSchema();
      const existingRes = await pool.query(
        "SELECT id, stock_count, is_available FROM products WHERE id = $1 LIMIT 1",
        [productId]
      );
      if (existingRes.rows.length === 0 && !hasStockField) {
        return res.status(400).json({
          error: "Initial stock quantity is required when creating a new product.",
        });
      }

      const effectiveInsertAvailable = validatedInsertStock > 0;
      const result = await pool.query(
        `INSERT INTO products (
          id, name, description, base_price, price, collection, category,
          images, back_image, colors, color_images, sizes, is_available,
          stock_count, brand_id, brand_name, brand_shop_name, brand_contact_person,
          brand_phone, brand_whatsapp, brand_location, brand_email,
          sku, initial_stock, sourcing_lead_time, is_featured, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7,
          $8::jsonb, $9, $10::jsonb, $11::jsonb, $12::jsonb, $13,
          $14, $15, $16, $17, $18,
          $19, $20, $21, $22,
          $23, $24, $25, $26, NOW()
        )
        ON CONFLICT (id) DO UPDATE SET
          name = EXCLUDED.name,
          description = EXCLUDED.description,
          base_price = EXCLUDED.base_price,
          price = EXCLUDED.price,
          collection = EXCLUDED.collection,
          category = EXCLUDED.category,
          images = EXCLUDED.images,
          back_image = EXCLUDED.back_image,
          colors = EXCLUDED.colors,
          color_images = EXCLUDED.color_images,
          sizes = EXCLUDED.sizes,
          is_available = CASE WHEN $27::boolean THEN EXCLUDED.is_available ELSE products.is_available END,
          stock_count = CASE WHEN $27::boolean THEN EXCLUDED.stock_count ELSE products.stock_count END,
          brand_id = EXCLUDED.brand_id,
          brand_name = EXCLUDED.brand_name,
          brand_shop_name = EXCLUDED.brand_shop_name,
          brand_contact_person = EXCLUDED.brand_contact_person,
          brand_phone = EXCLUDED.brand_phone,
          brand_whatsapp = EXCLUDED.brand_whatsapp,
          brand_location = EXCLUDED.brand_location,
          brand_email = EXCLUDED.brand_email,
          sku = EXCLUDED.sku,
          initial_stock = COALESCE(products.initial_stock, EXCLUDED.initial_stock),
          sourcing_lead_time = EXCLUDED.sourcing_lead_time,
          is_featured = EXCLUDED.is_featured,
          updated_at = NOW()
        RETURNING *`,
        [
          productId,
          String(p.name).trim(),
          String(p.description || ""),
          basePrice,
          price,
          p.collection === "women" ? "women" : "men",
          String(p.category || "Oversized Tshirts (Men)"),
          JSON.stringify(Array.isArray(p.images) ? p.images : []),
          p.backImage || null,
          JSON.stringify(Array.isArray(p.colors) ? p.colors : []),
          p.colorImages ? JSON.stringify(p.colorImages) : null,
          JSON.stringify(Array.isArray(p.sizes) ? p.sizes : []),
          effectiveInsertAvailable,
          validatedInsertStock,
          p.brandId || null,
          p.brandName || null,
          p.brandShopName || null,
          p.brandContactPerson || null,
          p.brandPhone || null,
          p.brandWhatsapp || null,
          p.brandLocation || null,
          p.brandEmail || null,
          p.sku || null,
          parsedInitialStock && parsedInitialStock.ok
            ? parsedInitialStock.value
            : validatedInsertStock,
          p.sourcingLeadTime || null,
          Boolean(p.isFeatured),
          syncStock,
        ]
      );
      return res.json({ product: mapProductRow(result.rows[0]) });
    } catch (err) {
      return handleDbError(res, err, "Failed to save product.");
    }
  });

  app.patch("/api/db/products/:id/stock", requireAdmin, async (req, res) => {
    const productId = String(req.params.id || "").trim();
    if (!productId) {
      return res.status(400).json({ error: "Product ID is required." });
    }
    const parsedStock = parseNonNegativeStockInt(req.body?.stockCount);
    if (!parsedStock.ok) {
      return res.status(400).json({ error: (parsedStock as { ok: false; error: string }).error });
    }
    const stockCount = parsedStock.value;
    const isAvailable = stockCount > 0;
    try {
      const pool = await ensurePgSchema();
      const result = await pool.query(
        `UPDATE products
         SET stock_count = $1, is_available = $2, updated_at = NOW()
         WHERE id = $3
         RETURNING *`,
        [stockCount, isAvailable, productId]
      );
      if (result.rows.length === 0) {
        return res.status(404).json({ error: "Product not found." });
      }
      return res.json({ product: mapProductRow(result.rows[0]) });
    } catch (err) {
      return handleDbError(res, err, "Failed to update product stock.");
    }
  });

  app.delete("/api/db/products/:id", requireAdmin, async (req, res) => {
    const productId = String(req.params.id || "").trim();
    if (!productId) {
      return res.status(400).json({ error: "Product ID is required." });
    }
    try {
      const pool = await ensurePgSchema();
      const result = await pool.query(
        "DELETE FROM products WHERE id = $1 RETURNING id",
        [productId]
      );
      if (result.rows.length === 0) {
        return res.status(404).json({ error: "Product not found." });
      }
      return res.json({ deleted: true, id: productId });
    } catch (err) {
      return handleDbError(res, err, "Failed to delete product.");
    }
  });

  // --------------------------------------------------------------------------
  // 6. ORDERS (Strict Transaction + Stock Validation + Idempotent Duplicate Guard)
  // --------------------------------------------------------------------------
  const GENERIC_GUEST_RECOVERY_OTP_SENT_MESSAGE =
    "If a matching guest order exists, a 6-digit verification code has been sent to the checkout email.";
  const GENERIC_GUEST_RECOVERY_VERIFY_ERROR =
    "Verification failed. Check your order details and verification code, or request a new code.";

  function digestRateLimitPart(value: string): string {
    return crypto.createHash("sha256").update(value, "utf8").digest("hex").slice(0, 32);
  }

  async function enforceGuestOtpRequestLimits(
    pool: Awaited<ReturnType<typeof ensurePgSchema>>,
    clientIp: string,
    lookupKey: string
  ): Promise<{ allowed: boolean; retryAfterSeconds: number; message: string }> {
    const windowSeconds = 15 * 60;
    const normalizedLookup = lookupKey.trim().toLowerCase();

    // General IP-based abuse protection only — order-specific cooldown is NEVER consumed
    // until order ownership and matching email + phone have been verified in PostgreSQL.
    const ipLimit = await consumeDistributedRateLimit(pool, {
      key: `otp_req_ip:${digestRateLimitPart(clientIp)}`,
      maxAttempts: 10,
      windowSeconds,
    });
    if (!ipLimit.allowed) {
      return {
        allowed: false,
        retryAfterSeconds: ipLimit.retryAfterSeconds,
        message: "Too many verification code requests. Please wait a few minutes and try again.",
      };
    }

    const targetIpLimit = await consumeDistributedRateLimit(pool, {
      key: `otp_req_target:${digestRateLimitPart(`${clientIp}|${normalizedLookup}`)}`,
      maxAttempts: 5,
      windowSeconds,
    });
    if (!targetIpLimit.allowed) {
      return {
        allowed: false,
        retryAfterSeconds: targetIpLimit.retryAfterSeconds,
        message: "Too many verification code requests for this order. Please wait and try again.",
      };
    }

    return { allowed: true, retryAfterSeconds: 0, message: "" };
  }

  async function enforceGuestOtpVerifyOrderLimit(
    pool: Awaited<ReturnType<typeof ensurePgSchema>>,
    orderOrReferenceKey: string
  ): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
    const normalizedKey = orderOrReferenceKey.trim().toLowerCase();
    const { maxAttempts, windowSeconds } = getGuestOtpVerifyOrderLimitConfig();
    const orderLimit = await consumeDistributedRateLimit(pool, {
      key: `otp_verify_order:${digestRateLimitPart(normalizedKey)}`,
      maxAttempts,
      windowSeconds,
    });
    return {
      allowed: orderLimit.allowed,
      retryAfterSeconds: orderLimit.retryAfterSeconds,
    };
  }

  async function enforceGuestOtpVerifyLimits(
    pool: Awaited<ReturnType<typeof ensurePgSchema>>,
    clientIp: string,
    lookupKey: string
  ): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
    const windowSeconds = 15 * 60;
    const normalizedLookup = lookupKey.trim().toLowerCase();

    const ipLimit = await consumeDistributedRateLimit(pool, {
      key: `otp_verify_ip:${digestRateLimitPart(clientIp)}`,
      maxAttempts: 20,
      windowSeconds,
    });
    if (!ipLimit.allowed) {
      return { allowed: false, retryAfterSeconds: ipLimit.retryAfterSeconds };
    }

    const targetLimit = await consumeDistributedRateLimit(pool, {
      key: `otp_verify_target:${digestRateLimitPart(`${clientIp}|${normalizedLookup}`)}`,
      maxAttempts: 8,
      windowSeconds,
    });
    if (!targetLimit.allowed) {
      return { allowed: false, retryAfterSeconds: targetLimit.retryAfterSeconds };
    }

    // IP-independent per-order / checkout-reference verification rate limit
    const orderLimit = await enforceGuestOtpVerifyOrderLimit(pool, normalizedLookup);
    if (!orderLimit.allowed) {
      return { allowed: false, retryAfterSeconds: orderLimit.retryAfterSeconds };
    }

    return { allowed: true, retryAfterSeconds: 0 };
  }

  app.post("/api/db/guest-orders", async (req, res) => {
    if (!isPostgresConfigured()) {
      return res.status(503).json({
        configured: false,
        error: "PostgreSQL database is not configured yet.",
      });
    }
    if (req.headers.origin && !passesCsrfCheck(req)) {
      return res.status(403).json({ error: "Invalid request origin." });
    }

    const o = req.body || {};
    const idempotencyKey =
      typeof o.idempotencyKey === "string" ? o.idempotencyKey.trim() : "";
    if (!idempotencyKey || idempotencyKey.length < 8 || idempotencyKey.length > 128) {
      return res.status(400).json({
        error: "A valid idempotencyKey (8–128 characters) is required for guest checkout.",
      });
    }

    const customerName = String(o.customerName || "").trim();
    const customerPhone = String(o.customerPhone || "").trim();
    const customerEmail = String(o.customerEmail || "").trim();
    const deliveryMethod: "pickup" | "delivery" =
      o.deliveryMethod === "pickup" ? "pickup" : o.deliveryMethod === "delivery" ? "delivery" : "delivery";
    if (o.deliveryMethod !== "pickup" && o.deliveryMethod !== "delivery") {
      return res.status(400).json({ error: "Invalid deliveryMethod. Must be 'pickup' or 'delivery'." });
    }
    const customerAddress =
      deliveryMethod === "delivery" ? String(o.customerAddress || "").trim() : undefined;

    if (!customerName || customerName.length < 2) {
      return res.status(400).json({ error: "Customer full name is required." });
    }
    if (normalizePhone(customerPhone).length < 7) {
      return res.status(400).json({ error: "A valid customer phone number is required." });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)) {
      return res.status(400).json({ error: "A valid customer email address is required." });
    }
    if (deliveryMethod === "delivery" && !customerAddress) {
      return res.status(400).json({ error: "Delivery address is required for home delivery." });
    }
    if (!Array.isArray(o.items) || o.items.length === 0) {
      return res.status(400).json({ error: "At least one item is required to place an order." });
    }
    if (
      o.paymentChannel !== "cod" &&
      o.paymentChannel !== "upi" &&
      o.paymentChannel !== "card"
    ) {
      return res.status(400).json({ error: "Invalid paymentChannel." });
    }

    const paymentChannel: "cod" | "upi" | "card" = o.paymentChannel;
    const requestedPaymentStatus = o.paymentStatus === "paid" ? "paid" : "unpaid";
    const razorpayOrderId = o.razorpayOrderId ? String(o.razorpayOrderId).trim() : null;
    const razorpayPaymentId = o.razorpayPaymentId ? String(o.razorpayPaymentId).trim() : null;
    const baseUrl = getPublicBaseUrl(req);

    try {
      const pool = await ensurePgSchema();
      const client = await pool.connect();
      let queuedCodDispatch = false;

      try {
        await client.query("BEGIN");

        // 1. Idempotency check across idempotency_key, razorpay_order_id, razorpay_payment_id
        // SECURITY: Idempotency keys ONLY prevent duplicate creation — they NEVER authorize returning PII!
        const existingRes = await client.query(
          `SELECT * FROM orders
           WHERE idempotency_key = $1
              OR ($2::text IS NOT NULL AND razorpay_order_id = $2)
              OR ($3::text IS NOT NULL AND razorpay_payment_id = $3)
           LIMIT 1
           FOR UPDATE`,
          [idempotencyKey, razorpayOrderId, razorpayPaymentId]
        );

        if (existingRes.rows.length > 0) {
          let row = existingRes.rows[0];
          if (row.user_id || !row.is_guest) {
            await client.query("ROLLBACK");
            return res.status(403).json({
              error: "This order belongs to a registered customer account.",
            });
          }

          const targetLookupIds = [
            String(row.id),
            ...(row.razorpay_order_id ? [String(row.razorpay_order_id)] : []),
          ];
          const { token: incomingGuestToken, viaCookie } = resolveGuestTokenFromRequest(
            req,
            targetLookupIds
          );

          if (viaCookie && !passesCsrfCheck(req)) {
            await client.query("ROLLBACK");
            return res.status(403).json({ error: "Invalid request origin." });
          }

          if (!incomingGuestToken) {
            await client.query("ROLLBACK");
            return res.status(401).json({
              error:
                "Order already exists. A valid guest order token is required to access existing order details.",
              duplicatePrevented: true,
            });
          }

          const tokRes = await client.query(
            `SELECT id, token_hash, revoked_at, expires_at
             FROM guest_order_tokens
             WHERE order_id = $1 LIMIT 1`,
            [row.id]
          );
          const tokRow = tokRes.rows[0];
          if (!tokRow || !tokRow.token_hash) {
            await client.query("ROLLBACK");
            return res.status(403).json({
              error: "Guest access token is not valid for this order.",
              duplicatePrevented: true,
            });
          }
          if (tokRow.revoked_at) {
            await client.query("ROLLBACK");
            return res.status(403).json({
              error: "Guest order access token has been revoked.",
              duplicatePrevented: true,
            });
          }
          if (!tokRow.expires_at || new Date(tokRow.expires_at).getTime() <= Date.now()) {
            await client.query("ROLLBACK");
            return res.status(403).json({
              error: "Guest order access token has expired.",
              duplicatePrevented: true,
            });
          }
          if (!verifyGuestOrderTokenHash(incomingGuestToken, String(tokRow.token_hash))) {
            await client.query("ROLLBACK");
            return res.status(403).json({
              error: "Invalid guest order access token.",
              duplicatePrevented: true,
            });
          }

          if (row.payment_status === "paid" || requestedPaymentStatus === "paid") {
            verifyOrderItemsAndDeliveryMatch(
              o.items,
              deliveryMethod,
              Array.isArray(row.items) ? row.items : [],
              String(row.delivery_method || "delivery")
            );
          }

          if (!row.idempotency_key) {
            const patched = await client.query(
              "UPDATE orders SET idempotency_key = $1, updated_at = NOW() WHERE id = $2 RETURNING *",
              [idempotencyKey, row.id]
            );
            row = patched.rows[0] || row;
          }

          await client
            .query("UPDATE guest_order_tokens SET last_used_at = NOW() WHERE id = $1", [
              tokRow.id,
            ])
            .catch(() => {});

          await client.query("COMMIT");

          upsertGuestAccessCookie(req, res, [
            { id: String(row.id), token: incomingGuestToken },
            ...(row.razorpay_order_id
              ? [{ id: String(row.razorpay_order_id), token: incomingGuestToken }]
              : []),
          ]);

          return res.status(200).json({ order: mapOrderRow(row), duplicate: true });
        }

        // 2. Lock optional payment session & enforce server-side payment rules before validating/deducting stock
        let verifiedSessionRow: any = null;
        let effectivePaymentStatus: "paid" | "unpaid" = "unpaid";
        let effectiveStatus = "pending";
        let verifiedGatewayAt: string | null = null;
        let sessionGuestToken: string | null = null;

        if (paymentChannel === "cod") {
          effectivePaymentStatus = "unpaid";
          effectiveStatus = "confirmed";
        } else if (requestedPaymentStatus === "paid") {
          if (!razorpayOrderId || !razorpayPaymentId) {
            await client.query("ROLLBACK");
            return res.status(400).json({
              error:
                "Verified Razorpay order ID and payment ID are required for paid online orders.",
            });
          }
          const sessRes = await client.query(
            `SELECT * FROM payment_sessions WHERE order_id = $1 LIMIT 1 FOR UPDATE`,
            [razorpayOrderId]
          );
          if (sessRes.rows.length === 0) {
            await client.query("ROLLBACK");
            return res.status(402).json({
              error: "Payment session not found or not verified by the Razorpay gateway.",
            });
          }
          verifiedSessionRow = sessRes.rows[0];
          if (verifiedSessionRow.user_id) {
            await client.query("ROLLBACK");
            return res.status(403).json({
              error: "This payment session belongs to a registered customer account.",
            });
          }
          const { token: sessTok, viaCookie: sessViaCookie } = resolveGuestTokenFromRequest(
            req,
            [razorpayOrderId, String(verifiedSessionRow.local_order_id || "")].filter(Boolean)
          );
          if (sessViaCookie && !passesCsrfCheck(req)) {
            await client.query("ROLLBACK");
            return res.status(403).json({ error: "Invalid request origin." });
          }
          if (
            verifiedSessionRow.guest_token_hash &&
            (!sessTok ||
              !verifyGuestOrderTokenHash(sessTok, String(verifiedSessionRow.guest_token_hash)))
          ) {
            await client.query("ROLLBACK");
            return res.status(403).json({
              error: "Invalid or missing guest checkout token for this payment session.",
            });
          }
          sessionGuestToken = sessTok;
          if (
            !verifiedSessionRow.gateway_confirmed ||
            verifiedSessionRow.razorpay_payment_id !== razorpayPaymentId
          ) {
            await client.query("ROLLBACK");
            return res.status(402).json({
              error:
                "Payment has not been verified by the Razorpay gateway yet. Order cannot be marked paid.",
            });
          }
          effectivePaymentStatus = "paid";
          effectiveStatus = "completed";
          verifiedGatewayAt =
            verifiedSessionRow.confirmed_at || new Date().toISOString();
        } else {
          // Pending manual UPI verification
          if (razorpayOrderId) {
            const sessRes = await client.query(
              "SELECT * FROM payment_sessions WHERE order_id = $1 LIMIT 1 FOR UPDATE",
              [razorpayOrderId]
            );
            if (sessRes.rows.length > 0) {
              const s = sessRes.rows[0];
              if (s.user_id) {
                await client.query("ROLLBACK");
                return res.status(403).json({
                  error: "This payment session belongs to a registered customer account.",
                });
              }
              const { token: sessTok, viaCookie: sessViaCookie } = resolveGuestTokenFromRequest(
                req,
                [razorpayOrderId, String(s.local_order_id || "")].filter(Boolean)
              );
              if (sessViaCookie && !passesCsrfCheck(req)) {
                await client.query("ROLLBACK");
                return res.status(403).json({ error: "Invalid request origin." });
              }
              if (
                s.guest_token_hash &&
                (!sessTok || !verifyGuestOrderTokenHash(sessTok, String(s.guest_token_hash)))
              ) {
                await client.query("ROLLBACK");
                return res.status(403).json({
                  error: "Invalid guest checkout token for this payment session.",
                });
              }
              sessionGuestToken = sessTok;
              verifiedSessionRow = s;
            }
          }
          effectivePaymentStatus = "unpaid";
          effectiveStatus = "pending";
        }

        // 3. Validate product IDs, availability, sizes & stock and compute canonical prices WITHOUT deducting stock yet
        const pricing = await validateAndPriceOrderItemsTx(
          client,
          o.items,
          deliveryMethod,
          { deductStock: false }
        );

        // 4. Bind order items, quantities, sizes, colors, deliveryMethod, currency, amount & customer details to payment_sessions
        if (verifiedSessionRow) {
          verifyOrderMatchesPaymentSession({
            sessionRow: verifiedSessionRow,
            pricingItems: pricing.items,
            pricingTotalAmountInPaise: pricing.totalAmountInPaise,
            deliveryMethod,
            customerName,
            customerPhone,
            customerEmail,
            customerAddress,
            currency: o.currency ? String(o.currency) : "INR",
            razorpaySignature: o.razorpaySignature ? String(o.razorpaySignature) : undefined,
          });
        }

        // 5. All authorization, payment, pricing, and session-binding checks passed — now deduct stock atomically
        await deductStockForOrderItems(client, pricing.items);

        // 6. Generate canonical server order ID and guest token hash
        let serverOrderId =
          verifiedSessionRow?.local_order_id &&
          typeof verifiedSessionRow.local_order_id === "string"
            ? String(verifiedSessionRow.local_order_id)
            : `ORD-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;

        const idCheck = await client.query("SELECT id FROM orders WHERE id = $1 LIMIT 1", [
          serverOrderId,
        ]);
        if (idCheck.rows.length > 0) {
          serverOrderId = `ORD-${crypto.randomBytes(5).toString("hex").toUpperCase()}`;
        }

        const existingSessionTokenHash = verifiedSessionRow?.guest_token_hash
          ? String(verifiedSessionRow.guest_token_hash)
          : null;
        const mintedGuestOrderToken = existingSessionTokenHash
          ? undefined
          : generateGuestOrderToken();
        const storedTokenHash = existingSessionTokenHash
          ? existingSessionTokenHash
          : hashGuestOrderToken(mintedGuestOrderToken!);

        const year = new Date().getFullYear();
        const canonicalBillNumber =
          (verifiedSessionRow?.bill_number && String(verifiedSessionRow.bill_number)) ||
          (o.billNumber ? String(o.billNumber).trim() : null) ||
          `BILL-TD-${year}-${serverOrderId.replace(/[^A-Z0-9]/gi, "").slice(-6).toUpperCase()}`;

        const createdAt = new Date().toLocaleDateString("en-IN", {
          day: "numeric",
          month: "short",
          year: "numeric",
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
        });

        const canonicalPaymentMethod =
          paymentChannel === "cod"
            ? "Cash on Delivery (COD)"
            : o.paymentMethod
            ? String(o.paymentMethod)
            : paymentChannel === "card"
            ? "Razorpay Card"
            : "UPI Payment";

        const effectiveTransactionId =
          paymentChannel === "cod"
            ? o.transactionId
              ? String(o.transactionId)
              : `COD-${crypto.randomBytes(4).toString("hex").toUpperCase()}`
            : effectivePaymentStatus === "paid"
            ? razorpayPaymentId
            : o.transactionId
            ? String(o.transactionId).trim()
            : verifiedSessionRow?.submitted_reference || null;

        const inserted = await client.query(
          `INSERT INTO orders (
            id, user_id, is_guest, idempotency_key,
            customer_name, customer_phone, customer_email,
            customer_address, delivery_method, items, total_amount, status, created_at,
            payment_method, payment_channel, payment_status, transaction_id,
            bill_number, razorpay_order_id, razorpay_payment_id, razorpay_signature,
            razorpay_me_url, gateway_confirmed_at, stock_deducted
          ) VALUES (
            $1, NULL, TRUE, $2,
            $3, $4, $5,
            $6, $7, $8::jsonb, $9, $10, $11,
            $12, $13, $14, $15,
            $16, $17, $18, $19,
            $20, $21, TRUE
          )
          RETURNING *`,
          [
            serverOrderId,
            idempotencyKey,
            customerName,
            customerPhone,
            customerEmail,
            customerAddress || null,
            deliveryMethod,
            JSON.stringify(pricing.items),
            pricing.totalAmount,
            effectiveStatus,
            createdAt,
            canonicalPaymentMethod,
            paymentChannel,
            effectivePaymentStatus,
            effectiveTransactionId,
            canonicalBillNumber,
            razorpayOrderId,
            effectivePaymentStatus === "paid" ? razorpayPaymentId : null,
            effectivePaymentStatus === "paid" ? o.razorpaySignature || null : null,
            o.razorpayMeUrl ? String(o.razorpayMeUrl) : null,
            verifiedGatewayAt,
          ]
        );

        await client.query(
          `INSERT INTO guest_order_tokens (id, order_id, token_hash, expires_at)
           VALUES ($1, $2, $3, NOW() + ($4 * INTERVAL '1 day'))
           ON CONFLICT (order_id) DO NOTHING`,
          [
            `got_${serverOrderId}`,
            serverOrderId,
            storedTokenHash,
            GUEST_ORDER_TOKEN_TTL_DAYS,
          ]
        );

        if (paymentChannel === "cod") {
          await enqueueOutboxDispatchTx(client, {
            order: {
              id: serverOrderId,
              customerName,
              customerPhone,
              customerEmail,
              customerAddress,
              deliveryMethod,
              items: pricing.items,
              totalAmount: pricing.totalAmount,
              status: effectiveStatus,
              createdAt,
              paymentChannel: "cod",
              paymentMethod: canonicalPaymentMethod,
              paymentStatus: "unpaid",
              transactionId: effectiveTransactionId || undefined,
              billNumber: canonicalBillNumber,
            },
            currencySymbol: "₹",
            brandName: "THREAD DEN",
            baseUrl,
            eventType: "cod_order_fulfillment",
          });
          queuedCodDispatch = true;
        }

        await client.query("COMMIT");

        if (queuedCodDispatch) {
          void processOutboxJobForOrder(serverOrderId, baseUrl);
        }

        const cookieToken = mintedGuestOrderToken || sessionGuestToken;
        if (cookieToken) {
          upsertGuestAccessCookie(req, res, [
            { id: serverOrderId, token: cookieToken },
            ...(razorpayOrderId ? [{ id: razorpayOrderId, token: cookieToken }] : []),
          ]);
        }

        return res.status(201).json({
          order: mapOrderRow(inserted.rows[0]),
        });
      } catch (txErr) {
        await client.query("ROLLBACK").catch(() => {});
        throw txErr;
      } finally {
        client.release();
      }
    } catch (err) {
      return handleDbError(res, err, "Failed to save guest order.");
    }
  });

  app.get("/api/db/guest-orders/session", async (req, res) => {
    if (!isPostgresConfigured()) {
      return res.json({ orders: [] });
    }
    const entries = readGuestAccessEntriesFromRequest(req);
    if (entries.length === 0) {
      return res.json({ orders: [] });
    }

    try {
      const pool = await ensurePgSchema();
      const seenOrderIds = new Set<string>();
      const validOrders: any[] = [];
      const staleEntryIds: string[] = [];

      for (const entry of entries) {
        const ordRes = await pool.query(
          `SELECT o.*,
                  t.id AS guest_token_id,
                  t.token_hash AS guest_token_hash,
                  t.expires_at AS guest_token_expires_at,
                  t.revoked_at AS guest_token_revoked_at
           FROM orders o
           LEFT JOIN guest_order_tokens t ON t.order_id = o.id
           WHERE o.id = $1 OR o.razorpay_order_id = $1
           LIMIT 1`,
          [entry.id]
        );
        if (ordRes.rows.length === 0) {
          const sessRes = await pool.query(
            "SELECT guest_token_hash FROM payment_sessions WHERE order_id = $1 OR local_order_id = $1 LIMIT 1",
            [entry.id]
          );
          const sessRow = sessRes.rows[0];
          if (
            !sessRow?.guest_token_hash ||
            !verifyGuestOrderTokenHash(entry.t, String(sessRow.guest_token_hash))
          ) {
            staleEntryIds.push(entry.id);
          }
          continue;
        }

        const row = ordRes.rows[0];
        if (
          row.user_id ||
          !row.is_guest ||
          !row.guest_token_hash ||
          row.guest_token_revoked_at ||
          !row.guest_token_expires_at ||
          new Date(row.guest_token_expires_at).getTime() <= Date.now() ||
          !verifyGuestOrderTokenHash(entry.t, String(row.guest_token_hash))
        ) {
          staleEntryIds.push(entry.id);
          continue;
        }

        const orderIdStr = String(row.id);
        if (!seenOrderIds.has(orderIdStr)) {
          seenOrderIds.add(orderIdStr);
          validOrders.push(mapOrderRow(row));
        }
      }

      if (staleEntryIds.length > 0) {
        removeGuestAccessCookieEntries(req, res, staleEntryIds);
      }

      return res.json({ orders: validOrders });
    } catch (err) {
      return handleDbError(res, err, "Failed to restore guest order session.");
    }
  });

  app.post("/api/db/guest-orders/recover/request-otp", async (req, res) => {
    if (!isPostgresConfigured()) {
      return res.status(503).json({
        configured: false,
        error: "PostgreSQL database is not configured yet.",
      });
    }
    if (req.headers.origin && !passesCsrfCheck(req)) {
      return res.status(403).json({ error: "Invalid request origin." });
    }

    const body = req.body || {};
    const orderId = typeof body.orderId === "string" ? body.orderId.trim() : "";
    const idempotencyKey =
      typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "";
    const cleanEmail = normalizeEmail(typeof body.email === "string" ? body.email : "");
    const cleanPhoneKey = normalizePhoneKey(typeof body.phone === "string" ? body.phone : "");

    if (!orderId && !idempotencyKey) {
      return res.status(400).json({
        error: "An Order ID or checkout reference is required.",
      });
    }
    if (!cleanEmail || !cleanEmail.includes("@") || cleanPhoneKey.length < 7) {
      return res.status(400).json({
        error: "Both a valid email address and phone number are required.",
      });
    }

    const uniformSuccessPayload = {
      otpRequested: true,
      expiresInSeconds: GUEST_RECOVERY_OTP_TTL_MINUTES * 60,
      cooldownSeconds: GUEST_RECOVERY_OTP_COOLDOWN_SECONDS,
      message: GENERIC_GUEST_RECOVERY_OTP_SENT_MESSAGE,
    };

    try {
      const pool = await ensurePgSchema();
      const clientIp = getTrustedClientIp(req);
      const lookupKey = orderId || idempotencyKey;
      const limitCheck = await enforceGuestOtpRequestLimits(
        pool,
        clientIp,
        lookupKey
      );
      if (!limitCheck.allowed) {
        res.setHeader("Retry-After", String(limitCheck.retryAfterSeconds));
        return res.status(429).json({
          error: limitCheck.message,
          retryAfterSeconds: limitCheck.retryAfterSeconds,
        });
      }

      const client = await pool.connect();
      let emailSentOrSkipped = true;

      try {
        await client.query("BEGIN");

        const resOrder = orderId
          ? await client.query(
              `SELECT o.*,
                      t.id AS guest_token_id,
                      t.expires_at AS guest_token_expires_at,
                      t.revoked_at AS guest_token_revoked_at
               FROM orders o
               LEFT JOIN guest_order_tokens t ON t.order_id = o.id
               WHERE o.id = $1
               LIMIT 1
               FOR UPDATE OF o`,
              [orderId]
            )
          : await client.query(
              `SELECT o.*,
                      t.id AS guest_token_id,
                      t.expires_at AS guest_token_expires_at,
                      t.revoked_at AS guest_token_revoked_at
               FROM orders o
               LEFT JOIN guest_order_tokens t ON t.order_id = o.id
               WHERE o.idempotency_key = $1
               LIMIT 1
               FOR UPDATE OF o`,
              [idempotencyKey]
            );

        if (resOrder.rows.length > 0) {
          const row = resOrder.rows[0];
          const isGuestOrder = !row.user_id && Boolean(row.is_guest);
          const idempotencyMatches =
            !idempotencyKey || !orderId || !row.idempotency_key || row.idempotency_key === idempotencyKey;
          const storedEmail = normalizeEmail(row.customer_email || "");
          const storedPhoneKey = normalizePhoneKey(row.customer_phone || "");
          const contactMatches =
            Boolean(storedEmail) &&
            storedEmail === cleanEmail &&
            Boolean(storedPhoneKey) &&
            storedPhoneKey === cleanPhoneKey;
          const tokenActive =
            Boolean(row.guest_token_id) &&
            !row.guest_token_revoked_at &&
            Boolean(row.guest_token_expires_at) &&
            new Date(row.guest_token_expires_at).getTime() > Date.now();

          // Order-specific cooldown is ONLY checked & updated after order and email+phone match
          if (isGuestOrder && idempotencyMatches && contactMatches && tokenActive) {
            const existingOtpRes = await client.query(
              `SELECT id, used_at, expires_at, last_sent_at
               FROM guest_recovery_otps
               WHERE order_id = $1
               LIMIT 1
               FOR UPDATE`,
              [row.id]
            );
            const existingOtp = existingOtpRes.rows[0];
            const cooldownCutoff = Date.now() - GUEST_RECOVERY_OTP_COOLDOWN_SECONDS * 1000;
            const withinOrderCooldown =
              existingOtp &&
              !existingOtp.used_at &&
              new Date(existingOtp.expires_at).getTime() > Date.now() &&
              new Date(existingOtp.last_sent_at).getTime() > cooldownCutoff;

            if (!withinOrderCooldown) {
              const generatedOtp = generateGuestRecoveryOtp();
              const otpHash = hashGuestRecoveryOtp(String(row.id), generatedOtp);
              const otpChallengeId = `OTP-${crypto.randomBytes(8).toString("hex").toUpperCase()}`;

              await client.query(
                `INSERT INTO guest_recovery_otps (
                   id, order_id, otp_hash, expires_at, attempts, max_attempts, last_sent_at, used_at, created_ts
                 )
                 VALUES (
                   $1, $2, $3,
                   NOW() + ($4 * INTERVAL '1 minute'),
                   0, $5, NOW(), NULL, NOW()
                 )
                 ON CONFLICT (order_id) DO UPDATE
                   SET id = EXCLUDED.id,
                       otp_hash = EXCLUDED.otp_hash,
                       expires_at = EXCLUDED.expires_at,
                       attempts = 0,
                       max_attempts = EXCLUDED.max_attempts,
                       last_sent_at = NOW(),
                       used_at = NULL,
                       created_ts = NOW()`,
                [
                  otpChallengeId,
                  row.id,
                  otpHash,
                  GUEST_RECOVERY_OTP_TTL_MINUTES,
                  GUEST_RECOVERY_OTP_MAX_ATTEMPTS,
                ]
              );

              // Deliver email BEFORE committing OTP hash & cooldown so provider failures
              // roll back cleanly, leave any prior valid OTP usable, and allow immediate retry.
              let mailDelivered = false;
              let mailProvider = "Email Provider";
              try {
                const mailOutcome = await sendGuestRecoveryOtpEmail({
                  toEmail: String(row.customer_email || cleanEmail),
                  orderId: String(row.id),
                  otp: generatedOtp,
                  expiresInMinutes: GUEST_RECOVERY_OTP_TTL_MINUTES,
                  brandName: "THREAD DEN",
                });
                mailDelivered = Boolean(mailOutcome.delivered);
                mailProvider = mailOutcome.provider || mailProvider;
              } catch {
                mailDelivered = false;
              }

              if (!mailDelivered) {
                emailSentOrSkipped = false;
                console.warn(
                  `Guest recovery OTP email delivery failed via ${mailProvider}; rolled back pending OTP update.`
                );
              }
            }
          }
        }

        if (emailSentOrSkipped) {
          await client.query("COMMIT");
        } else {
          await client.query("ROLLBACK");
        }
      } catch (txErr) {
        await client.query("ROLLBACK").catch(() => {});
        throw txErr;
      } finally {
        client.release();
      }

      return res.json(uniformSuccessPayload);
    } catch (err) {
      return handleDbError(res, err, "Failed to initiate guest order verification.");
    }
  });

  async function handleGuestOrderOtpRecovery(req: Request, res: Response) {
    if (!isPostgresConfigured()) {
      return res.status(503).json({
        configured: false,
        error: "PostgreSQL database is not configured yet.",
      });
    }
    if (req.headers.origin && !passesCsrfCheck(req)) {
      return res.status(403).json({ error: "Invalid request origin." });
    }

    const body = req.body || {};
    const orderId = typeof body.orderId === "string" ? body.orderId.trim() : "";
    const idempotencyKey =
      typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "";
    const cleanEmail = normalizeEmail(typeof body.email === "string" ? body.email : "");
    const cleanPhoneKey = normalizePhoneKey(typeof body.phone === "string" ? body.phone : "");
    const cleanOtp = typeof body.otp === "string" ? body.otp.trim() : "";

    if (!orderId && !idempotencyKey) {
      return res.status(400).json({
        error: "An Order ID or checkout reference is required to recover a guest order.",
      });
    }
    if (!cleanEmail || !cleanEmail.includes("@") || cleanPhoneKey.length < 7) {
      return res.status(400).json({
        error:
          "Both the matching customer email address and phone number are required to recover a guest order.",
      });
    }
    if (!cleanOtp) {
      return res.status(400).json({
        error: "A 6-digit email verification code (OTP) is required to recover a guest order.",
      });
    }

    try {
      const pool = await ensurePgSchema();
      const clientIp = getTrustedClientIp(req);
      const lookupKey = orderId || idempotencyKey;
      const limitCheck = await enforceGuestOtpVerifyLimits(pool, clientIp, lookupKey);
      if (!limitCheck.allowed) {
        res.setHeader("Retry-After", String(limitCheck.retryAfterSeconds));
        return res.status(429).json({
          error: "Too many guest order verification attempts. Please wait a few minutes and try again.",
          retryAfterSeconds: limitCheck.retryAfterSeconds,
        });
      }

      const client = await pool.connect();
      try {
        await client.query("BEGIN");

        const resOrder = orderId
          ? await client.query(
              `SELECT o.*,
                      t.id AS guest_token_id,
                      t.token_hash AS guest_token_hash,
                      t.expires_at AS guest_token_expires_at,
                      t.revoked_at AS guest_token_revoked_at
               FROM orders o
               LEFT JOIN guest_order_tokens t ON t.order_id = o.id
               WHERE o.id = $1
               LIMIT 1
               FOR UPDATE OF o`,
              [orderId]
            )
          : await client.query(
              `SELECT o.*,
                      t.id AS guest_token_id,
                      t.token_hash AS guest_token_hash,
                      t.expires_at AS guest_token_expires_at,
                      t.revoked_at AS guest_token_revoked_at
               FROM orders o
               LEFT JOIN guest_order_tokens t ON t.order_id = o.id
               WHERE o.idempotency_key = $1
               LIMIT 1
               FOR UPDATE OF o`,
              [idempotencyKey]
            );

        if (resOrder.rows.length === 0) {
          await client.query("ROLLBACK");
          return res.status(403).json({ error: GENERIC_GUEST_RECOVERY_VERIFY_ERROR });
        }

        const row = resOrder.rows[0];
        const canonicalOrderKey = String(row.id || "").trim().toLowerCase();
        if (canonicalOrderKey && canonicalOrderKey !== lookupKey.trim().toLowerCase()) {
          const canonicalLimit = await enforceGuestOtpVerifyOrderLimit(pool, canonicalOrderKey);
          if (!canonicalLimit.allowed) {
            await client.query("ROLLBACK");
            res.setHeader("Retry-After", String(canonicalLimit.retryAfterSeconds));
            return res.status(429).json({
              error: "Too many guest order verification attempts. Please wait a few minutes and try again.",
              retryAfterSeconds: canonicalLimit.retryAfterSeconds,
            });
          }
        }

        const isGuestOrder = !row.user_id && Boolean(row.is_guest);
        const idempotencyMatches =
          !idempotencyKey || !orderId || !row.idempotency_key || row.idempotency_key === idempotencyKey;
        const storedEmail = normalizeEmail(row.customer_email || "");
        const storedPhoneKey = normalizePhoneKey(row.customer_phone || "");
        const contactMatches =
          Boolean(storedEmail) &&
          storedEmail === cleanEmail &&
          Boolean(storedPhoneKey) &&
          storedPhoneKey === cleanPhoneKey;
        const tokenActive =
          Boolean(row.guest_token_id) &&
          !row.guest_token_revoked_at &&
          Boolean(row.guest_token_expires_at) &&
          new Date(row.guest_token_expires_at).getTime() > Date.now();

        if (!isGuestOrder || !idempotencyMatches || !contactMatches || !tokenActive) {
          await client.query("ROLLBACK");
          return res.status(403).json({ error: GENERIC_GUEST_RECOVERY_VERIFY_ERROR });
        }

        const otpRes = await client.query(
          `SELECT * FROM guest_recovery_otps
           WHERE order_id = $1
           LIMIT 1
           FOR UPDATE`,
          [row.id]
        );
        if (otpRes.rows.length === 0) {
          await client.query("ROLLBACK");
          return res.status(403).json({ error: GENERIC_GUEST_RECOVERY_VERIFY_ERROR });
        }

        const otpRow = otpRes.rows[0];
        const currentAttempts = Number(otpRow.attempts || 0);
        const maxAttempts = Number(otpRow.max_attempts || GUEST_RECOVERY_OTP_MAX_ATTEMPTS);
        const otpExpired =
          !otpRow.expires_at || new Date(otpRow.expires_at).getTime() <= Date.now();
        const otpAlreadyUsed = Boolean(otpRow.used_at);
        const otpExhausted = currentAttempts >= maxAttempts;

        if (otpExpired || otpAlreadyUsed || otpExhausted) {
          await client.query("ROLLBACK");
          return res.status(403).json({ error: GENERIC_GUEST_RECOVERY_VERIFY_ERROR });
        }

        const otpValid = verifyGuestRecoveryOtpHash(
          String(row.id),
          cleanOtp,
          String(otpRow.otp_hash || "")
        );

        if (!otpValid) {
          const nextAttempts = currentAttempts + 1;
          const lockChallenge = nextAttempts >= maxAttempts;
          await client.query(
            `UPDATE guest_recovery_otps
             SET attempts = $1,
                 used_at = CASE WHEN $2::boolean THEN NOW() ELSE used_at END
             WHERE id = $3`,
            [nextAttempts, lockChallenge, otpRow.id]
          );
          await client.query("COMMIT");
          return res.status(403).json({ error: GENERIC_GUEST_RECOVERY_VERIFY_ERROR });
        }

        // Single-use enforcement: atomically mark OTP used inside transaction before token rotation
        const consumeOtpRes = await client.query(
          `UPDATE guest_recovery_otps
           SET used_at = NOW(),
               attempts = attempts + 1
           WHERE id = $1
             AND order_id = $2
             AND used_at IS NULL
             AND expires_at > NOW()
             AND attempts < max_attempts
           RETURNING id`,
          [otpRow.id, row.id]
        );
        if (consumeOtpRes.rows.length === 0) {
          await client.query("ROLLBACK");
          return res.status(403).json({ error: GENERIC_GUEST_RECOVERY_VERIFY_ERROR });
        }

        // Rotate the single per-order token hash ONLY after OTP verification succeeds
        const rotatedToken = generateGuestOrderToken();
        const rotatedHash = hashGuestOrderToken(rotatedToken);
        const rotRes = await client.query(
          `UPDATE guest_order_tokens
           SET token_hash = $1,
               last_used_at = NOW()
           WHERE id = $2
             AND order_id = $3
             AND revoked_at IS NULL
             AND expires_at > NOW()
           RETURNING id, expires_at`,
          [rotatedHash, row.guest_token_id, row.id]
        );
        if (rotRes.rows.length === 0) {
          await client.query("ROLLBACK");
          return res.status(403).json({ error: GENERIC_GUEST_RECOVERY_VERIFY_ERROR });
        }

        if (row.razorpay_order_id) {
          await client.query(
            `UPDATE payment_sessions
             SET guest_token_hash = $1, updated_at = NOW()
             WHERE order_id = $2 AND user_id IS NULL`,
            [rotatedHash, row.razorpay_order_id]
          );
        }

        await client.query("COMMIT");

        const expMs = new Date(rotRes.rows[0].expires_at).getTime();
        upsertGuestAccessCookie(req, res, [
          { id: String(row.id), token: rotatedToken, expMs },
          ...(row.razorpay_order_id
            ? [{ id: String(row.razorpay_order_id), token: rotatedToken, expMs }]
            : []),
        ]);

        return res.json({
          order: mapOrderRow(row),
          recovered: true,
        });
      } catch (txErr) {
        await client.query("ROLLBACK").catch(() => {});
        throw txErr;
      } finally {
        client.release();
      }
    } catch (err) {
      return handleDbError(res, err, "Failed to recover guest order.");
    }
  }

  app.post("/api/db/guest-orders/recover/verify-otp", handleGuestOrderOtpRecovery);
  app.post("/api/db/guest-orders/recover", handleGuestOrderOtpRecovery);

  app.get("/api/db/guest-orders/:id", async (req, res) => {
    if (!isPostgresConfigured()) {
      return res.status(503).json({
        configured: false,
        error: "PostgreSQL database is not configured yet.",
      });
    }
    const orderId = String(req.params.id || "").trim();
    if (!orderId) {
      return res.status(400).json({ error: "Order ID is required." });
    }

    try {
      const pool = await ensurePgSchema();
      const { token: rawToken } = resolveGuestTokenFromRequest(req, orderId);
      const authz = await authorizeGuestOrderAccess(pool, orderId, rawToken);
      if (!authz.ok) {
        const denied = authz as { ok: false; status: number; error: string };
        return res.status(denied.status).json({ error: denied.error });
      }
      return res.json({ order: mapOrderRow(authz.orderRow) });
    } catch (err) {
      return handleDbError(res, err, "Failed to fetch guest order.");
    }
  });

  app.get("/api/db/guest-orders/:id/invoice", async (req, res) => {
    if (!isPostgresConfigured()) {
      return res.status(503).json({
        configured: false,
        error: "PostgreSQL database is not configured yet.",
      });
    }
    const orderId = String(req.params.id || "").trim();
    if (!orderId) {
      return res.status(400).json({ error: "Order ID is required." });
    }

    try {
      const pool = await ensurePgSchema();
      const { token: rawToken } = resolveGuestTokenFromRequest(req, orderId);
      const authz = await authorizeGuestOrderAccess(pool, orderId, rawToken);
      if (!authz.ok) {
        const denied = authz as { ok: false; status: number; error: string };
        return res.status(denied.status).json({ error: denied.error });
      }
      const canonicalOrder = mapDbOrderRowToDispatchPayload(authz.orderRow);
      const generated = await generateAndStorePdfBill({
        order: canonicalOrder,
        currencySymbol: "₹",
        brandName: "THREAD DEN",
        baseUrl: getPublicBaseUrl(req),
      });
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader(
        "Content-Disposition",
        `inline; filename="${generated.filename}"`
      );
      res.setHeader("Cache-Control", "no-store");
      return res.send(generated.buffer);
    } catch (err) {
      return handleDbError(res, err, "Failed to generate guest order invoice.");
    }
  });

  app.post("/api/db/guest-orders/:id/revoke", async (req, res) => {
    if (!isPostgresConfigured()) {
      return res.status(503).json({
        configured: false,
        error: "PostgreSQL database is not configured yet.",
      });
    }
    const orderId = String(req.params.id || "").trim();
    if (!orderId) {
      return res.status(400).json({ error: "Order ID is required." });
    }

    try {
      const pool = await ensurePgSchema();
      const { payload: auth, viaCookie } = resolveAuthFromRequest(req, "admin");
      if (viaCookie && !passesCsrfCheck(req)) {
        return res.status(403).json({ error: "Invalid request origin." });
      }
      if (auth?.role !== "admin") {
        const { token: rawToken, viaCookie: guestViaCookie } = resolveGuestTokenFromRequest(
          req,
          orderId
        );
        if ((guestViaCookie || req.headers.origin) && !passesCsrfCheck(req)) {
          return res.status(403).json({ error: "Invalid request origin." });
        }
        const authz = await authorizeGuestOrderAccess(pool, orderId, rawToken);
        if (!authz.ok) {
          const denied = authz as { ok: false; status: number; error: string };
          return res.status(denied.status).json({ error: denied.error });
        }
      }
      const revRes = await pool.query(
        `UPDATE guest_order_tokens
         SET revoked_at = NOW()
         WHERE order_id = $1 AND revoked_at IS NULL`,
        [orderId]
      );
      const ordMeta = await pool.query(
        "SELECT razorpay_order_id FROM orders WHERE id = $1 LIMIT 1",
        [orderId]
      );
      const idsToPrune = [
        orderId,
        ...(ordMeta.rows[0]?.razorpay_order_id
          ? [String(ordMeta.rows[0].razorpay_order_id)]
          : []),
      ];
      removeGuestAccessCookieEntries(req, res, idsToPrune);
      return res.json({ revoked: (revRes.rowCount ?? 0) >= 0, orderId });
    } catch (err) {
      return handleDbError(res, err, "Failed to revoke guest order access token.");
    }
  });

  app.get("/api/db/orders", requireAuth("any"), async (req: AuthedRequest, res) => {
    try {
      const pool = await ensurePgSchema();
      const result =
        req.auth?.role === "admin"
          ? await pool.query("SELECT * FROM orders ORDER BY created_ts DESC LIMIT 500")
          : await pool.query(
              "SELECT * FROM orders WHERE user_id = $1 AND user_id IS NOT NULL ORDER BY created_ts DESC LIMIT 200",
              [req.auth?.sub]
            );
      return res.json({ orders: result.rows.map(mapOrderRow) });
    } catch (err) {
      return handleDbError(res, err, "Failed to load orders.");
    }
  });

  app.post("/api/db/orders", requireAuth("any"), async (req: AuthedRequest, res) => {
    const o = req.body || {};
    if (!o?.id || !o?.customerName || !Array.isArray(o?.items) || o.items.length === 0) {
      return res.status(400).json({ error: "Invalid order payload." });
    }
    const ownerUserId =
      req.auth?.role === "customer" ? req.auth.sub : o.userId || null;
    if (!ownerUserId && req.auth?.role !== "admin") {
      return res.status(403).json({ error: "Authenticated customer account required." });
    }

    const deliveryMethod: "pickup" | "delivery" =
      o.deliveryMethod === "pickup" ? "pickup" : "delivery";
    const paymentChannel =
      o.paymentChannel === "cod" ? "cod" : o.paymentChannel === "card" ? "card" : "upi";
    const requestedPaymentStatus = o.paymentStatus === "paid" ? "paid" : "unpaid";
    const razorpayOrderId = o.razorpayOrderId ? String(o.razorpayOrderId).trim() : null;
    const razorpayPaymentId = o.razorpayPaymentId ? String(o.razorpayPaymentId).trim() : null;
    const idempotencyKey =
      typeof o.idempotencyKey === "string" && o.idempotencyKey.trim().length >= 8
        ? o.idempotencyKey.trim()
        : null;
    const baseUrl = getPublicBaseUrl(req);

    try {
      const pool = await ensurePgSchema();
      const client = await pool.connect();
      let queuedCodDispatch = false;

      try {
        await client.query("BEGIN");

        // 1. Idempotency check across id, idempotency_key, razorpay_order_id, razorpay_payment_id
        const existingRes = await client.query(
          `SELECT * FROM orders
           WHERE id = $1
              OR ($2::text IS NOT NULL AND idempotency_key = $2)
              OR ($3::text IS NOT NULL AND razorpay_order_id = $3)
              OR ($4::text IS NOT NULL AND razorpay_payment_id = $4)
           LIMIT 1
           FOR UPDATE`,
          [String(o.id), idempotencyKey, razorpayOrderId, razorpayPaymentId]
        );
        if (existingRes.rows.length > 0) {
          let row = existingRes.rows[0];
          if (
            req.auth?.role !== "admin" &&
            row.user_id &&
            String(row.user_id) !== req.auth?.sub
          ) {
            await client.query("ROLLBACK");
            return res.status(403).json({
              error: "This order belongs to another customer account.",
            });
          }
          if (row.payment_status === "paid" || requestedPaymentStatus === "paid") {
            verifyOrderItemsAndDeliveryMatch(
              o.items,
              deliveryMethod,
              Array.isArray(row.items) ? row.items : [],
              String(row.delivery_method || "delivery")
            );
          }
          if (!row.user_id && ownerUserId && !row.is_guest) {
            const patched = await client.query(
              "UPDATE orders SET user_id = $1, updated_at = NOW() WHERE id = $2 RETURNING *",
              [ownerUserId, row.id]
            );
            row = patched.rows[0] || row;
          }
          await client.query("COMMIT");
          return res.status(200).json({ order: mapOrderRow(row), duplicate: true });
        }

        // 2. Enforce strict server-side payment verification rules
        let verifiedSessionRow: any = null;
        let effectivePaymentStatus: "paid" | "unpaid" = "unpaid";
        let effectiveStatus = String(o.status || "pending");
        let verifiedGatewayAt: string | null = null;

        if (paymentChannel === "cod") {
          effectivePaymentStatus = "unpaid";
          effectiveStatus = effectiveStatus === "cancelled" ? "cancelled" : "confirmed";
        } else if (requestedPaymentStatus === "paid") {
          if (!razorpayOrderId || !razorpayPaymentId) {
            await client.query("ROLLBACK");
            return res.status(400).json({
              error:
                "Verified Razorpay order ID and payment ID are required for paid online orders.",
            });
          }
          const sessRes = await client.query(
            `SELECT * FROM payment_sessions WHERE order_id = $1 LIMIT 1 FOR UPDATE`,
            [razorpayOrderId]
          );
          if (
            sessRes.rows.length === 0 ||
            !sessRes.rows[0].gateway_confirmed ||
            sessRes.rows[0].razorpay_payment_id !== razorpayPaymentId
          ) {
            await client.query("ROLLBACK");
            return res.status(402).json({
              error:
                "Payment has not been verified by the Razorpay gateway yet. Order cannot be marked paid.",
            });
          }
          verifiedSessionRow = sessRes.rows[0];
          if (
            req.auth?.role !== "admin" &&
            verifiedSessionRow.user_id &&
            String(verifiedSessionRow.user_id) !== req.auth?.sub
          ) {
            await client.query("ROLLBACK");
            return res.status(403).json({
              error: "This payment session belongs to another customer.",
            });
          }
          effectivePaymentStatus = "paid";
          verifiedGatewayAt =
            verifiedSessionRow.confirmed_at || o.gatewayConfirmedAt || new Date().toISOString();
        } else {
          // Pending UPI / manual verification order — must remain unpaid + pending until merchant verifies
          if (razorpayOrderId) {
            const sessRes = await client.query(
              `SELECT * FROM payment_sessions WHERE order_id = $1 LIMIT 1 FOR UPDATE`,
              [razorpayOrderId]
            );
            if (sessRes.rows.length > 0) {
              const s = sessRes.rows[0];
              if (
                req.auth?.role !== "admin" &&
                s.user_id &&
                String(s.user_id) !== req.auth?.sub
              ) {
                await client.query("ROLLBACK");
                return res.status(403).json({
                  error: "This payment session belongs to another customer.",
                });
              }
              verifiedSessionRow = s;
            }
          }
          effectivePaymentStatus = "unpaid";
          effectiveStatus = "pending";
        }

        // 3. Validate catalog pricing, availability, sizes & stock WITHOUT deducting stock yet
        const pricing = await validateAndPriceOrderItemsTx(
          client,
          o.items,
          deliveryMethod,
          { deductStock: false }
        );

        // 4. Bind order items, quantities, sizes, colors, deliveryMethod, currency, amount & customer details to payment_sessions
        if (verifiedSessionRow) {
          verifyOrderMatchesPaymentSession({
            sessionRow: verifiedSessionRow,
            pricingItems: pricing.items,
            pricingTotalAmountInPaise: pricing.totalAmountInPaise,
            deliveryMethod,
            customerName: String(o.customerName),
            customerPhone: String(o.customerPhone || ""),
            customerEmail: o.customerEmail ? String(o.customerEmail) : undefined,
            customerAddress:
              deliveryMethod === "delivery" && o.customerAddress
                ? String(o.customerAddress)
                : undefined,
            currency: o.currency ? String(o.currency) : "INR",
            razorpaySignature: o.razorpaySignature ? String(o.razorpaySignature) : undefined,
          });
        }

        // 5. All checks passed — deduct inventory atomically
        await deductStockForOrderItems(client, pricing.items);

        // 6. Insert order record with canonical items/totalAmount and stock_deducted = TRUE
        const createdAt = String(o.createdAt || new Date().toISOString());
        const inserted = await client.query(
          `INSERT INTO orders (
            id, user_id, is_guest, idempotency_key, customer_name, customer_phone, customer_email,
            customer_address, delivery_method, items, total_amount, status, created_at,
            payment_method, payment_channel, payment_status, transaction_id,
            bill_number, razorpay_order_id, razorpay_payment_id, razorpay_signature,
            razorpay_me_url, gateway_confirmed_at, pdf_url, pdf_filename,
            tracking_number, carrier, estimated_delivery, dispatch_status, stock_deducted
          ) VALUES (
            $1, $2, FALSE, $3, $4, $5, $6,
            $7, $8, $9::jsonb, $10, $11, $12,
            $13, $14, $15, $16,
            $17, $18, $19, $20,
            $21, $22, $23, $24,
            $25, $26, $27, $28::jsonb, TRUE
          )
          RETURNING *`,
          [
            String(o.id),
            ownerUserId,
            idempotencyKey,
            String(o.customerName),
            String(o.customerPhone || ""),
            o.customerEmail || null,
            deliveryMethod === "delivery" ? o.customerAddress || null : null,
            deliveryMethod,
            JSON.stringify(pricing.items),
            pricing.totalAmount,
            effectiveStatus,
            createdAt,
            o.paymentMethod || null,
            paymentChannel,
            effectivePaymentStatus,
            o.transactionId || null,
            o.billNumber || null,
            razorpayOrderId,
            effectivePaymentStatus === "paid" ? razorpayPaymentId : null,
            effectivePaymentStatus === "paid" ? o.razorpaySignature || null : null,
            o.razorpayMeUrl || null,
            verifiedGatewayAt,
            o.pdfUrl || null,
            o.pdfFilename || null,
            o.trackingNumber || null,
            o.carrier || null,
            o.estimatedDelivery || null,
            o.dispatchStatus ? JSON.stringify(o.dispatchStatus) : null,
          ]
        );

        // 7. Enqueue reliable outbox dispatch for confirmed COD orders
        if (paymentChannel === "cod") {
          await enqueueOutboxDispatchTx(client, {
            order: {
              id: String(o.id),
              customerName: String(o.customerName),
              customerPhone: String(o.customerPhone || ""),
              customerEmail: o.customerEmail || undefined,
              customerAddress:
                deliveryMethod === "delivery" ? o.customerAddress || undefined : undefined,
              deliveryMethod,
              items: pricing.items,
              totalAmount: pricing.totalAmount,
              status: effectiveStatus,
              createdAt,
              paymentChannel: "cod",
              paymentMethod: o.paymentMethod || "Cash on Delivery (COD)",
              paymentStatus: "unpaid",
              transactionId: o.transactionId || undefined,
              billNumber: o.billNumber || undefined,
            },
            currencySymbol: "₹",
            brandName: "THREAD DEN",
            baseUrl,
            eventType: "cod_order_fulfillment",
          });
          queuedCodDispatch = true;
        }

        await client.query("COMMIT");

        if (queuedCodDispatch) {
          void processOutboxJobForOrder(String(o.id), baseUrl);
        }

        return res.status(201).json({ order: mapOrderRow(inserted.rows[0]) });
      } catch (txErr) {
        await client.query("ROLLBACK").catch(() => {});
        throw txErr;
      } finally {
        client.release();
      }
    } catch (err) {
      return handleDbError(res, err, "Failed to save order.");
    }
  });

  app.patch("/api/db/orders/:id", requireAuth("any"), async (req: AuthedRequest, res) => {
    const orderId = String(req.params.id || "");
    try {
      const pool = await ensurePgSchema();
      const existingRes = await pool.query("SELECT * FROM orders WHERE id = $1 LIMIT 1", [
        orderId,
      ]);
      if (existingRes.rows.length === 0) {
        return res.status(404).json({ error: "Order not found." });
      }
      const prev = existingRes.rows[0];
      const isAdmin = req.auth?.role === "admin";
      const isOwner = prev.user_id && prev.user_id === req.auth?.sub;
      if (!isAdmin && !isOwner) {
        return res.status(403).json({ error: "You do not have permission to update this order." });
      }

      if (!isAdmin && req.body?.paymentStatus !== undefined) {
        return res
          .status(403)
          .json({ error: "Only verified gateway callbacks or administrators can alter payment status." });
      }

      const nextDispatch =
        req.body?.dispatchStatus !== undefined
          ? JSON.stringify(req.body.dispatchStatus)
          : prev.dispatch_status
          ? JSON.stringify(prev.dispatch_status)
          : null;

      const requestedStatus =
        typeof req.body?.status === "string" ? req.body.status : prev.status;

      if (!isAdmin && requestedStatus !== prev.status && requestedStatus !== "cancelled") {
        return res.status(403).json({ error: "Only administrators can change fulfillment status." });
      }

      if (
        !isAdmin &&
        requestedStatus === "cancelled" &&
        prev.payment_status === "paid"
      ) {
        return res.status(403).json({
          error: "Paid orders require administrator review for cancellation and refund.",
        });
      }

      if (
        requestedStatus === "cancelled" &&
        prev.status !== "cancelled" &&
        (isAdmin || prev.status === "pending")
      ) {
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          const lockedRes = await client.query(
            "SELECT * FROM orders WHERE id = $1 FOR UPDATE",
            [orderId]
          );
          if (lockedRes.rows.length === 0) {
            await client.query("COMMIT");
            return res.status(404).json({ error: "Order not found." });
          }
          const lockedOrder = lockedRes.rows[0];
          if (lockedOrder.status === "cancelled") {
            await client.query("COMMIT");
            return res.json({ order: mapOrderRow(lockedOrder) });
          }

          const updated = await client.query(
            `UPDATE orders
             SET status = 'cancelled',
                 stock_deducted = CASE WHEN stock_deducted = TRUE THEN FALSE ELSE stock_deducted END,
                 dispatch_status = $1::jsonb,
                 updated_at = NOW()
             WHERE id = $2
             RETURNING *`,
            [nextDispatch, orderId]
          );
          if (lockedOrder.stock_deducted === true) {
            const prevItems = Array.isArray(lockedOrder.items) ? lockedOrder.items : [];
            const qtyByProductId = new Map<string, number>();
            for (const item of prevItems) {
              const pid = String(item?.productId || "").trim();
              const qty = Math.max(0, Math.floor(Number(item?.quantity || 0)));
              if (pid && qty > 0) {
                qtyByProductId.set(pid, (qtyByProductId.get(pid) || 0) + qty);
              }
            }
            const sortedProductIds = Array.from(qtyByProductId.keys()).sort();
            for (const pid of sortedProductIds) {
              await client.query("SELECT id FROM products WHERE id = $1 FOR UPDATE", [pid]);
            }
            for (const pid of sortedProductIds) {
              const qty = qtyByProductId.get(pid)!;
              await client.query(
                `UPDATE products
                 SET stock_count = stock_count + $1, is_available = TRUE, updated_at = NOW()
                 WHERE id = $2`,
                [qty, pid]
              );
            }
          }
          await client.query("COMMIT");
          return res.json({ order: mapOrderRow(updated.rows[0]) });
        } catch (txErr) {
          await client.query("ROLLBACK").catch(() => {});
          throw txErr;
        } finally {
          client.release();
        }
      }

      const updated = await pool.query(
        `UPDATE orders SET
          status = $1,
          dispatch_status = $2::jsonb,
          pdf_url = COALESCE($3, pdf_url),
          pdf_filename = COALESCE($4, pdf_filename),
          tracking_number = COALESCE($5, tracking_number),
          carrier = COALESCE($6, carrier),
          estimated_delivery = COALESCE($7, estimated_delivery),
          updated_at = NOW()
        WHERE id = $8
        RETURNING *`,
        [
          isAdmin ? requestedStatus : prev.status,
          nextDispatch,
          req.body?.pdfUrl ?? req.body?.dispatchStatus?.pdfUrl ?? null,
          req.body?.pdfFilename ?? req.body?.dispatchStatus?.pdfFilename ?? null,
          isAdmin ? req.body?.trackingNumber ?? null : null,
          isAdmin ? req.body?.carrier ?? null : null,
          isAdmin ? req.body?.estimatedDelivery ?? null : null,
          orderId,
        ]
      );
      return res.json({ order: mapOrderRow(updated.rows[0]) });
    } catch (err) {
      return handleDbError(res, err, "Failed to update order.");
    }
  });

  /**
   * Authenticated Merchant Verification for Manual UPI UTR / Pending Online Payments
   */
  app.post(
    "/api/db/admin/orders/:id/verify-payment",
    requireAdmin,
    async (req: AuthedRequest, res) => {
      const orderId = String(req.params.id || "").trim();
      const txRef = req.body?.transactionReference
        ? String(req.body.transactionReference).trim()
        : undefined;
      const baseUrl = getPublicBaseUrl(req);
      const confirmedAt = new Date().toISOString();

      try {
        const pool = await ensurePgSchema();
        const client = await pool.connect();
        let updatedRow: any;
        let shouldProcessOutbox = false;

        try {
          await client.query("BEGIN");
          const ordRes = await client.query(
            "SELECT * FROM orders WHERE id = $1 FOR UPDATE",
            [orderId]
          );
          if (ordRes.rows.length === 0) {
            await client.query("ROLLBACK");
            return res.status(404).json({ error: "Order not found." });
          }

          const ord = ordRes.rows[0];
          if (ord.status === "cancelled") {
            await client.query("ROLLBACK");
            return res.status(409).json({
              error: "Cannot verify payment on a cancelled order.",
            });
          }

          if (ord.payment_status === "paid") {
            await client.query("COMMIT");
            return res.json({ order: mapOrderRow(ord), alreadyPaid: true });
          }

          if (ord.stock_deducted === false && Array.isArray(ord.items) && ord.items.length > 0) {
            await deductStockForOrderItems(client, ord.items);
          }

          const effectiveTx = txRef || ord.transaction_id || `VERIFIED-${orderId}`;

          const updated = await client.query(
            `UPDATE orders
             SET payment_status = 'paid',
                 status = CASE WHEN status = 'pending' THEN 'confirmed' ELSE status END,
                 transaction_id = $1,
                 gateway_confirmed_at = $2,
                 stock_deducted = CASE WHEN stock_deducted = FALSE THEN TRUE ELSE stock_deducted END,
                 updated_at = NOW()
             WHERE id = $3
             RETURNING *`,
            [effectiveTx, confirmedAt, orderId]
          );
          updatedRow = updated.rows[0];

          if (ord.razorpay_order_id) {
            await client.query(
              `UPDATE payment_sessions
               SET gateway_confirmed = TRUE,
                   verification_status = 'merchant_verified',
                   verification_source = 'admin_manual_verification',
                   submitted_reference = COALESCE($1, submitted_reference),
                   confirmed_at = $2,
                   updated_at = NOW()
               WHERE order_id = $3`,
              [txRef || null, confirmedAt, ord.razorpay_order_id]
            );
          }

          const mapped = mapOrderRow(updatedRow);
          const outboxPayload = {
            order: {
              id: mapped.id,
              customerName: mapped.customerName,
              customerPhone: mapped.customerPhone,
              customerEmail: mapped.customerEmail,
              customerAddress: mapped.customerAddress,
              deliveryMethod: mapped.deliveryMethod,
              items: mapped.items,
              totalAmount: mapped.totalAmount,
              status: mapped.status,
              createdAt: mapped.createdAt,
              paymentChannel: (mapped.paymentChannel || "upi") as "upi" | "card" | "cod",
              paymentMethod: mapped.paymentMethod,
              paymentStatus: "paid" as const,
              transactionId: mapped.transactionId,
              billNumber: mapped.billNumber,
              razorpayOrderId: mapped.razorpayOrderId,
              razorpayPaymentId: mapped.razorpayPaymentId,
              razorpaySignature: mapped.razorpaySignature,
              razorpayMeUrl: mapped.razorpayMeUrl,
              gatewayConfirmedAt: mapped.gatewayConfirmedAt,
            },
            currencySymbol: "₹",
            brandName: "THREAD DEN",
            baseUrl,
          };

          await client.query(
            `INSERT INTO fulfillment_outbox (
              id, order_id, event_type, status, attempts, payload_json, next_retry_at, locked_at, locked_by, last_error, updated_at
            ) VALUES (
              $1, $2, 'merchant_verified_paid_invoice', 'pending', 0, $3::jsonb, NOW(), NULL, NULL, NULL, NOW()
            )
            ON CONFLICT (order_id) DO UPDATE SET
              event_type = 'merchant_verified_paid_invoice',
              status = 'pending',
              attempts = 0,
              payload_json = EXCLUDED.payload_json,
              next_retry_at = NOW(),
              locked_at = NULL,
              locked_by = NULL,
              last_error = NULL,
              updated_at = NOW()`,
            [`outbox_${mapped.id}`, mapped.id, JSON.stringify(outboxPayload)]
          );
          shouldProcessOutbox = true;

          await client.query("COMMIT");
        } catch (txErr) {
          await client.query("ROLLBACK").catch(() => {});
          throw txErr;
        } finally {
          client.release();
        }

        const dispatchStatus = shouldProcessOutbox
          ? await processOutboxJobForOrder(orderId, baseUrl)
          : null;

        const refreshed = await pool.query("SELECT * FROM orders WHERE id = $1 LIMIT 1", [
          orderId,
        ]);

        return res.json({
          order: mapOrderRow(refreshed.rows[0] || updatedRow),
          dispatchStatus,
        });
      } catch (err) {
        return handleDbError(res, err, "Failed to verify customer payment.");
      }
    }
  );

  /**
   * Admin Outbox Inspection & Crash-Recovery Retry Trigger
   */
  app.get("/api/db/admin/outbox", requireAdmin, async (_req, res) => {
    try {
      const pool = await ensurePgSchema();
      const result = await pool.query(
        `SELECT id, order_id, event_type, status, attempts, max_attempts,
                last_error, next_retry_at, created_ts, updated_at
         FROM fulfillment_outbox
         ORDER BY updated_at DESC
         LIMIT 100`
      );
      return res.json({ jobs: result.rows });
    } catch (err) {
      return handleDbError(res, err, "Failed to load fulfillment outbox.");
    }
  });

  app.post("/api/db/admin/outbox/retry", requireAdmin, async (_req, res) => {
    try {
      const summary = await sweepDueOutboxJobs(20);
      return res.json({ ok: true, ...summary });
    } catch (err) {
      return handleDbError(res, err, "Failed to sweep fulfillment outbox.");
    }
  });

  app.get("/api/db/admin/reconciliation", requireAdmin, async (_req, res) => {
    try {
      const pool = await ensurePgSchema();
      const result = await pool.query(
        `SELECT payment_id, razorpay_order_id, payment_link_id, event_type,
                amount_in_paise, currency, customer_email, customer_phone,
                reason, status, created_ts, updated_at
         FROM unreconciled_payments
         ORDER BY created_ts DESC
         LIMIT 100`
      );
      return res.json({ payments: result.rows });
    } catch (err) {
      return handleDbError(res, err, "Failed to load unreconciled payments.");
    }
  });

  /**
   * Admin Crash Recovery for Uncertain / Stale In-Flight Notification Deliveries
   * (WhatsApp, SMS, SMTP, Email) where an external provider may or may not have processed the send.
   */
  app.get("/api/db/admin/deliveries/uncertain", requireAdmin, async (_req, res) => {
    try {
      const pool = await ensurePgSchema();
      const result = await pool.query(
        `SELECT d.order_id, d.event_key, d.channel, d.status, d.provider,
                d.provider_message_id, d.recipient, d.reason, d.claimed_by,
                d.claimed_at, d.delivered_at, d.updated_at,
                o.customer_name, o.customer_phone, o.customer_email, o.payment_status
         FROM fulfillment_deliveries d
         LEFT JOIN orders o ON o.id = d.order_id
         WHERE d.status = 'uncertain'
            OR (d.status = 'in_flight' AND d.claimed_at < NOW() - INTERVAL '2 minutes')
         ORDER BY d.updated_at DESC
         LIMIT 100`
      );
      return res.json({ deliveries: result.rows });
    } catch (err) {
      return handleDbError(res, err, "Failed to load uncertain notification deliveries.");
    }
  });

  app.post(
    "/api/db/admin/deliveries/:orderId/recover",
    requireAdmin,
    async (req: AuthedRequest, res) => {
      const orderId = String(req.params.orderId || "").trim();
      const body = (req.body || {}) as {
        resolution?: "resend" | "mark_delivered" | "mark_failed";
        channels?: DeliveryChannel[];
        eventKey?: string;
        note?: string;
      };

      const resolution = body.resolution;
      if (
        resolution !== "resend" &&
        resolution !== "mark_delivered" &&
        resolution !== "mark_failed"
      ) {
        return res.status(400).json({
          error: "Valid resolution ('resend', 'mark_delivered', or 'mark_failed') is required.",
        });
      }

      if (!orderId) {
        return res.status(400).json({ error: "Order ID is required." });
      }

      try {
        const result = await recoverUncertainDeliveriesForOrder({
          orderId,
          resolution,
          channels: Array.isArray(body.channels) ? body.channels : undefined,
          eventKey: body.eventKey ? String(body.eventKey).trim() : undefined,
          note: body.note ? String(body.note).trim() : undefined,
          baseUrl: getPublicBaseUrl(req),
          adminUsername: req.auth?.sub || "admin",
        });
        return res.json({ ok: true, ...result });
      } catch (err: any) {
        if (String(err?.message || "").includes("not found")) {
          return res.status(404).json({ error: err.message });
        }
        return handleDbError(res, err, "Failed to recover uncertain notification deliveries.");
      }
    }
  );

  // --------------------------------------------------------------------------
  // 7. CUSTOMER REVIEWS (Public read, Admin publish/delete, Customer submit)
  // --------------------------------------------------------------------------
  app.get("/api/db/reviews", async (_req, res) => {
    try {
      const pool = await ensurePgSchema();
      const result = await pool.query(
        "SELECT * FROM reviews ORDER BY created_ts DESC LIMIT 200"
      );
      return res.json({ reviews: result.rows.map(mapReviewRow) });
    } catch (err) {
      return handleDbError(res, err, "Failed to load customer reviews.");
    }
  });

  app.post("/api/db/reviews", requireAuth("any"), async (req: AuthedRequest, res) => {
    const r = req.body || {};
    const isAdmin = req.auth?.role === "admin";
    const highlight = String(r.highlight || "").trim().slice(0, 140);
    const content = String(r.content || "").trim().slice(0, 1500);
    const rawRating = Number(r.rating ?? 5);

    if (!Number.isFinite(rawRating) || rawRating < 1 || rawRating > 5) {
      return res.status(400).json({ error: "Rating must be between 1 and 5." });
    }
    if (!highlight || !content) {
      return res.status(400).json({ error: "Review headline and content are required." });
    }

    try {
      const pool = await ensurePgSchema();
      let reviewerName = String(r.reviewerName || "").trim();
      let reviewerEmail = r.reviewerEmail ? String(r.reviewerEmail).trim() : null;
      let reviewerPhone = r.reviewerPhone ? String(r.reviewerPhone).trim() : null;
      let reviewerAvatar = r.reviewerAvatar ? String(r.reviewerAvatar).trim() : null;
      let matchedUserId = r.matchedUserId ? String(r.matchedUserId).trim() : null;

      if (!isAdmin) {
        // Authenticated customer can only submit a new review under their own verified profile
        const userRes = await pool.query("SELECT * FROM users WHERE id = $1 LIMIT 1", [
          req.auth!.sub,
        ]);
        if (userRes.rows.length === 0) {
          return res.status(403).json({ error: "Verified customer account required." });
        }
        const u = userRes.rows[0];
        reviewerName = String(u.name);
        reviewerEmail = String(u.email);
        reviewerPhone = String(u.phone);
        reviewerAvatar = u.avatar_url || null;
        matchedUserId = String(u.id);
      } else if (!reviewerName) {
        return res.status(400).json({ error: "Reviewer name is required." });
      }

      const reviewId =
        isAdmin && r.id
          ? String(r.id)
          : `rev_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
      const rating = Math.min(5, Math.max(1, Math.round(rawRating)));

      const inserted = isAdmin
        ? await pool.query(
            `INSERT INTO reviews (
              id, reviewer_name, reviewer_email, reviewer_phone, matched_user_id,
              reviewer_avatar, role_or_company, product_id, product_name,
              rating, highlight, content, created_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
            ON CONFLICT (id) DO UPDATE SET
              reviewer_name = EXCLUDED.reviewer_name,
              rating = EXCLUDED.rating,
              highlight = EXCLUDED.highlight,
              content = EXCLUDED.content
            RETURNING *`,
            [
              reviewId,
              reviewerName,
              reviewerEmail,
              reviewerPhone,
              matchedUserId,
              reviewerAvatar,
              r.roleOrCompany || null,
              r.productId || null,
              r.productName || null,
              rating,
              highlight,
              content,
              String(r.createdAt || new Date().toISOString()),
            ]
          )
        : await pool.query(
            `INSERT INTO reviews (
              id, reviewer_name, reviewer_email, reviewer_phone, matched_user_id,
              reviewer_avatar, role_or_company, product_id, product_name,
              rating, highlight, content, created_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
            RETURNING *`,
            [
              reviewId,
              reviewerName,
              reviewerEmail,
              reviewerPhone,
              matchedUserId,
              reviewerAvatar,
              r.roleOrCompany || "Verified Customer",
              r.productId || null,
              r.productName || null,
              rating,
              highlight,
              content,
              new Date().toISOString().split("T")[0],
            ]
          );

      return res.status(201).json({ review: mapReviewRow(inserted.rows[0]) });
    } catch (err) {
      return handleDbError(res, err, "Failed to save review.");
    }
  });

  app.delete("/api/db/reviews/:id", requireAdmin, async (req, res) => {
    const reviewId = String(req.params.id || "");
    try {
      const pool = await ensurePgSchema();
      await pool.query("DELETE FROM reviews WHERE id = $1", [reviewId]);
      return res.json({ deleted: true });
    } catch (err) {
      return handleDbError(res, err, "Failed to delete review.");
    }
  });
}
