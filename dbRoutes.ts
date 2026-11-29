import express, { Request, Response, NextFunction } from "express";
import crypto from "node:crypto";
import {
  DatabaseNotConfiguredError,
  ensurePgSchema,
  hashPassword,
  isPostgresConfigured,
  signAuthToken,
  verifyAuthToken,
  verifyPassword,
  type AuthTokenPayload,
} from "./pgDb";

interface AuthedRequest extends Request {
  auth?: AuthTokenPayload;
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
    normalizedEmail: String(row.normalized_email),
    phone: String(row.phone),
    normalizedPhone: String(row.normalized_phone),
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
  console.error(fallbackMessage, err);
  return res.status(500).json({
    configured: isPostgresConfigured(),
    error: fallbackMessage,
  });
}

function extractBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) return null;
  return header.slice("Bearer ".length).trim() || null;
}

function requireAuth(req: AuthedRequest, res: Response, next: NextFunction) {
  const token = extractBearerToken(req);
  if (!token) {
    return res.status(401).json({ error: "Authentication required." });
  }
  const payload = verifyAuthToken(token);
  if (!payload) {
    return res.status(401).json({ error: "Invalid or expired session token." });
  }
  req.auth = payload;
  next();
}

function requireAdmin(req: AuthedRequest, res: Response, next: NextFunction) {
  requireAuth(req, res, () => {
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
    if (!isPostgresConfigured()) {
      return res.status(503).json({
        ok: false,
        configured: false,
        engine: "postgresql",
        error:
          "PostgreSQL database is not configured yet. Add PGHOST, PGPORT, PGDATABASE, PGUSER, PGPASSWORD (or POSTGRES_URL) in Settings → Secrets.",
      });
    }
    try {
      const pool = await ensurePgSchema();
      await pool.query("SELECT 1");
      return res.json({ ok: true, configured: true, engine: "postgresql" });
    } catch (err) {
      return handleDbError(res, err, "Unable to connect to PostgreSQL database.");
    }
  });

  // --------------------------------------------------------------------------
  // 2. CUSTOMER AUTHENTICATION (Phone/Email + Password, scrypt, Bearer JWT)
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
      const passwordHash = hashPassword(password);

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
      if (!verifyPassword(password, String(row.password_hash || ""))) {
        return res
          .status(401)
          .json({ error: "Incorrect password. Please check your password and try again." });
      }

      const user = mapUserRow(row);
      const token = signAuthToken(user.id, "customer");
      return res.json({ user, token });
    } catch (err) {
      return handleDbError(res, err, "Unable to sign in right now.");
    }
  });

  app.get("/api/db/auth/me", requireAuth, async (req: AuthedRequest, res) => {
    if (req.auth?.role !== "customer") {
      return res.status(403).json({ error: "Customer session required." });
    }
    try {
      const pool = await ensurePgSchema();
      const result = await pool.query("SELECT * FROM users WHERE id = $1 LIMIT 1", [
        req.auth.sub,
      ]);
      if (result.rows.length === 0) {
        return res.status(404).json({ error: "Customer account not found." });
      }
      return res.json({ user: mapUserRow(result.rows[0]) });
    } catch (err) {
      return handleDbError(res, err, "Failed to refresh customer profile.");
    }
  });

  app.put("/api/db/users/:id", requireAuth, async (req: AuthedRequest, res) => {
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
        ? req.body.wishlistProductIds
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
  // 3. MERCHANT ADMIN AUTH (Env ADMIN_PASSWORD override OR one-time Postgres claim)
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

      const passwordHash = hashPassword(password);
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
      const envUsername = (process.env.ADMIN_USERNAME?.trim() || "admin");
      if (timingSafeEquals(username, envUsername) && timingSafeEquals(password, envPassword)) {
        const token = signAuthToken(envUsername, "admin");
        return res.json({ ok: true, token });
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
      if (!verifyPassword(password, String(admin.password_hash || ""))) {
        return res.status(401).json({ error: "Invalid admin username or password." });
      }

      const token = signAuthToken(String(admin.username), "admin");
      return res.json({ ok: true, token });
    } catch (err) {
      return handleDbError(res, err, "Unable to verify admin credentials.");
    }
  });

  // --------------------------------------------------------------------------
  // 4. PRODUCTS CATALOG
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

  app.put("/api/db/products/:id", requireAdmin, async (req, res) => {
    const p = req.body || {};
    const productId = String(req.params.id || p.id || "");
    if (!productId || !p.name) {
      return res.status(400).json({ error: "Product ID and name are required." });
    }
    try {
      const pool = await ensurePgSchema();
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
          is_available = EXCLUDED.is_available,
          stock_count = EXCLUDED.stock_count,
          brand_id = EXCLUDED.brand_id,
          brand_name = EXCLUDED.brand_name,
          brand_shop_name = EXCLUDED.brand_shop_name,
          brand_contact_person = EXCLUDED.brand_contact_person,
          brand_phone = EXCLUDED.brand_phone,
          brand_whatsapp = EXCLUDED.brand_whatsapp,
          brand_location = EXCLUDED.brand_location,
          brand_email = EXCLUDED.brand_email,
          sku = EXCLUDED.sku,
          initial_stock = EXCLUDED.initial_stock,
          sourcing_lead_time = EXCLUDED.sourcing_lead_time,
          is_featured = EXCLUDED.is_featured,
          updated_at = NOW()
        RETURNING *`,
        [
          productId,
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
      return res.json({ product: mapProductRow(result.rows[0]) });
    } catch (err) {
      return handleDbError(res, err, "Failed to save product.");
    }
  });

  app.patch("/api/db/products/:id/stock", requireAdmin, async (req, res) => {
    const productId = String(req.params.id || "");
    const stockCount = Math.max(0, Math.floor(Number(req.body?.stockCount ?? 0)));
    try {
      const pool = await ensurePgSchema();
      const result = await pool.query(
        `UPDATE products
         SET stock_count = $1, is_available = $2, updated_at = NOW()
         WHERE id = $3
         RETURNING *`,
        [stockCount, stockCount > 0, productId]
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
    const productId = String(req.params.id || "");
    try {
      const pool = await ensurePgSchema();
      await pool.query("DELETE FROM products WHERE id = $1", [productId]);
      return res.json({ deleted: true });
    } catch (err) {
      return handleDbError(res, err, "Failed to delete product.");
    }
  });

  // --------------------------------------------------------------------------
  // 5. ORDERS (Authenticated user ownership + Admin management + Atomic stock)
  // --------------------------------------------------------------------------
  app.get("/api/db/orders", requireAuth, async (req: AuthedRequest, res) => {
    try {
      const pool = await ensurePgSchema();
      const result =
        req.auth?.role === "admin"
          ? await pool.query("SELECT * FROM orders ORDER BY created_ts DESC LIMIT 500")
          : await pool.query(
              "SELECT * FROM orders WHERE user_id = $1 ORDER BY created_ts DESC LIMIT 200",
              [req.auth?.sub]
            );
      return res.json({ orders: result.rows.map(mapOrderRow) });
    } catch (err) {
      return handleDbError(res, err, "Failed to load orders.");
    }
  });

  app.post("/api/db/orders", requireAuth, async (req: AuthedRequest, res) => {
    const o = req.body || {};
    if (!o?.id || !o?.customerName || !Array.isArray(o?.items)) {
      return res.status(400).json({ error: "Invalid order payload." });
    }
    const ownerUserId =
      req.auth?.role === "customer" ? req.auth.sub : o.userId || null;

    try {
      const pool = await ensurePgSchema();
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const inserted = await client.query(
          `INSERT INTO orders (
            id, user_id, customer_name, customer_phone, customer_email,
            customer_address, delivery_method, items, total_amount, status, created_at,
            payment_method, payment_channel, payment_status, transaction_id,
            bill_number, razorpay_order_id, razorpay_payment_id, razorpay_signature,
            razorpay_me_url, gateway_confirmed_at, pdf_url, pdf_filename,
            tracking_number, carrier, estimated_delivery, dispatch_status
          ) VALUES (
            $1, $2, $3, $4, $5,
            $6, $7, $8::jsonb, $9, $10, $11,
            $12, $13, $14, $15,
            $16, $17, $18, $19,
            $20, $21, $22, $23,
            $24, $25, $26, $27::jsonb
          )
          ON CONFLICT (id) DO UPDATE SET
            status = EXCLUDED.status,
            dispatch_status = COALESCE(EXCLUDED.dispatch_status, orders.dispatch_status),
            updated_at = NOW()
          RETURNING *`,
          [
            String(o.id),
            ownerUserId,
            String(o.customerName),
            String(o.customerPhone || ""),
            o.customerEmail || null,
            o.customerAddress || null,
            o.deliveryMethod === "pickup" ? "pickup" : "delivery",
            JSON.stringify(o.items),
            Number(o.totalAmount ?? 0),
            String(o.status || "pending"),
            String(o.createdAt || new Date().toISOString()),
            o.paymentMethod || null,
            o.paymentChannel || null,
            o.paymentStatus || null,
            o.transactionId || null,
            o.billNumber || null,
            o.razorpayOrderId || null,
            o.razorpayPaymentId || null,
            o.razorpaySignature || null,
            o.razorpayMeUrl || null,
            o.gatewayConfirmedAt || null,
            o.pdfUrl || null,
            o.pdfFilename || null,
            o.trackingNumber || null,
            o.carrier || null,
            o.estimatedDelivery || null,
            o.dispatchStatus ? JSON.stringify(o.dispatchStatus) : null,
          ]
        );

        // Deduct product stock atomically
        for (const item of o.items) {
          if (!item?.productId || !item?.quantity) continue;
          const qty = Math.max(0, Math.floor(Number(item.quantity)));
          if (qty > 0) {
            await client.query(
              `UPDATE products
               SET stock_count = GREATEST(0, stock_count - $1),
                   is_available = (GREATEST(0, stock_count - $1) > 0),
                   updated_at = NOW()
               WHERE id = $2`,
              [qty, String(item.productId)]
            );
          }
        }

        await client.query("COMMIT");
        return res.status(201).json({ order: mapOrderRow(inserted.rows[0]) });
      } catch (txErr) {
        await client.query("ROLLBACK");
        throw txErr;
      } finally {
        client.release();
      }
    } catch (err) {
      return handleDbError(res, err, "Failed to save order.");
    }
  });

  app.patch("/api/db/orders/:id", requireAuth, async (req: AuthedRequest, res) => {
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

      const nextDispatch =
        req.body?.dispatchStatus !== undefined
          ? JSON.stringify(req.body.dispatchStatus)
          : prev.dispatch_status
          ? JSON.stringify(prev.dispatch_status)
          : null;

      // Customers can update dispatchStatus or cancel their own pending order
      const requestedStatus =
        typeof req.body?.status === "string" ? req.body.status : prev.status;

      if (!isAdmin && requestedStatus !== prev.status && requestedStatus !== "cancelled") {
        return res.status(403).json({ error: "Only administrators can change fulfillment status." });
      }

      if (requestedStatus === "cancelled" && prev.status === "pending") {
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          const updated = await client.query(
            `UPDATE orders SET status = 'cancelled', dispatch_status = $1::jsonb, updated_at = NOW()
             WHERE id = $2 RETURNING *`,
            [nextDispatch, orderId]
          );
          const prevItems = Array.isArray(prev.items) ? prev.items : [];
          for (const item of prevItems) {
            const qty = Math.max(0, Math.floor(Number(item?.quantity || 0)));
            if (item?.productId && qty > 0) {
              await client.query(
                `UPDATE products
                 SET stock_count = stock_count + $1, is_available = TRUE, updated_at = NOW()
                 WHERE id = $2`,
                [qty, String(item.productId)]
              );
            }
          }
          await client.query("COMMIT");
          return res.json({ order: mapOrderRow(updated.rows[0]) });
        } catch (txErr) {
          await client.query("ROLLBACK");
          throw txErr;
        } finally {
          client.release();
        }
      }

      const updated = await pool.query(
        `UPDATE orders SET
          status = $1,
          dispatch_status = $2::jsonb,
          tracking_number = COALESCE($3, tracking_number),
          carrier = COALESCE($4, carrier),
          estimated_delivery = COALESCE($5, estimated_delivery),
          updated_at = NOW()
        WHERE id = $6
        RETURNING *`,
        [
          isAdmin ? requestedStatus : prev.status,
          nextDispatch,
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

  // --------------------------------------------------------------------------
  // 6. CUSTOMER REVIEWS (Public read, Admin publish/delete)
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

  app.post("/api/db/reviews", requireAdmin, async (req, res) => {
    const r = req.body || {};
    if (!r?.id || !r?.reviewerName || !r?.highlight || !r?.content) {
      return res.status(400).json({ error: "Review details are required." });
    }
    try {
      const pool = await ensurePgSchema();
      const rating = Math.min(5, Math.max(1, Math.round(Number(r.rating ?? 5))));
      const inserted = await pool.query(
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
          String(r.id),
          String(r.reviewerName),
          r.reviewerEmail || null,
          r.reviewerPhone || null,
          r.matchedUserId || null,
          r.reviewerAvatar || null,
          r.roleOrCompany || null,
          r.productId || null,
          r.productName || null,
          rating,
          String(r.highlight),
          String(r.content),
          String(r.createdAt || new Date().toISOString()),
        ]
      );
      return res.status(201).json({ review: mapReviewRow(inserted.rows[0]) });
    } catch (err) {
      return handleDbError(res, err, "Failed to publish review.");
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
