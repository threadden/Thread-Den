import { Product, UserProfile, Order, CustomerReview } from "./types";

// ============================================================================
// Session State (HTTP-Only Cookies on Backend + Optional In-Memory Bearer)
// Never stored in localStorage/sessionStorage
// ============================================================================
let customerAuthToken: string | null = null;
let adminAuthToken: string | null = null;
let hasRestoredCustomerSession = false;
let hasRestoredAdminSession = false;
let pgConfiguredStatus: boolean | null = null;

export function createCheckoutIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `idem_${crypto.randomUUID()}`;
  }
  const arr = new Uint8Array(16);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(arr);
  }
  const hex = Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
  return `idem_${Date.now().toString(36)}_${hex}`;
}

export function clearCustomerToken(): void {
  customerAuthToken = null;
  hasRestoredCustomerSession = false;
  void fetch("/api/db/auth/logout", {
    method: "POST",
    credentials: "include",
    headers: { "X-Requested-With": "XMLHttpRequest" },
  }).catch(() => {});
  notifyOrderListeners();
}

export function clearAdminToken(): void {
  adminAuthToken = null;
  hasRestoredAdminSession = false;
  void fetch("/api/db/admin/logout", {
    method: "POST",
    credentials: "include",
    headers: { "X-Requested-With": "XMLHttpRequest" },
  }).catch(() => {});
  notifyOrderListeners();
  notifyUserListeners();
}

export function hasCustomerToken(): boolean {
  return Boolean(customerAuthToken || hasRestoredCustomerSession);
}

export function hasAdminToken(): boolean {
  return Boolean(adminAuthToken || hasRestoredAdminSession);
}

export class DbUnconfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DbUnconfiguredError";
  }
}

export class ApiRequestError extends Error {
  status: number;
  needsSetup?: boolean;
  duplicatePrevented?: boolean;

  constructor(
    message: string,
    status: number,
    needsSetup?: boolean,
    duplicatePrevented?: boolean
  ) {
    super(message);
    this.name = "ApiRequestError";
    this.status = status;
    this.needsSetup = needsSetup;
    this.duplicatePrevented = duplicatePrevented;
  }
}

type Listener<T> = (data: T) => void;
const productListeners = new Set<Listener<Product[]>>();
const orderListeners = new Set<Listener<Order[]>>();
const userListeners = new Set<Listener<UserProfile[]>>();
const reviewListeners = new Set<Listener<CustomerReview[]>>();

export function normalizePhone(phone: string): string {
  return (phone || "").replace(/[^0-9]/g, "");
}

export function getAuthHeaders(
  tokenMode: "customer" | "admin" | "any" | "none" = "customer"
): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "X-Requested-With": "XMLHttpRequest",
  };

  let token: string | null = null;
  if (tokenMode === "admin") token = adminAuthToken;
  else if (tokenMode === "customer") token = customerAuthToken;
  else if (tokenMode === "any") token = adminAuthToken || customerAuthToken;

  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
  }
  return headers;
}

async function apiFetch<T>(
  url: string,
  options: RequestInit & { tokenMode?: "customer" | "admin" | "any" | "none" } = {}
): Promise<T> {
  const { tokenMode = "none", headers: customHeaders, ...rest } = options;

  const headers: Record<string, string> = {
    ...getAuthHeaders(tokenMode),
    ...(rest.body ? { "Content-Type": "application/json" } : {}),
    ...((customHeaders as Record<string, string>) || {}),
  };

  const res = await fetch(url, {
    ...rest,
    credentials: "include",
    cache: "no-store",
    headers,
  });

  const contentType = res.headers.get("content-type") || "";
  if (!contentType.includes("application/json")) {
    throw new ApiRequestError(
      `Unexpected non-JSON response (${res.status}) from ${url}.`,
      res.status
    );
  }

  const data = await res.json();

  if (res.status === 503 && data?.configured === false) {
    pgConfiguredStatus = false;
    throw new DbUnconfiguredError(
      data?.error ||
        "PostgreSQL database is not configured yet. Add DATABASE_URL or PGHOST, PGPORT, PGDATABASE, PGUSER, PGPASSWORD in Settings → Secrets."
    );
  }

  if (!res.ok) {
    throw new ApiRequestError(
      data?.error || `Request failed (${res.status}).`,
      res.status,
      Boolean(data?.needsSetup),
      Boolean(data?.duplicatePrevented)
    );
  }

  pgConfiguredStatus = true;
  return data as T;
}

async function notifyProductListeners(): Promise<void> {
  if (productListeners.size === 0) return;
  try {
    const data = await apiFetch<{ products: Product[] }>("/api/db/products");
    if (Array.isArray(data.products)) {
      productListeners.forEach((cb) => cb(data.products));
    }
  } catch (err) {
    if (!(err instanceof DbUnconfiguredError)) {
      console.warn("Product sync warning:", err);
    }
  }
}

async function notifyOrderListeners(): Promise<void> {
  if (orderListeners.size === 0) return;
  if (!hasAdminToken() && !hasCustomerToken()) {
    return;
  }
  try {
    const data = await apiFetch<{ orders: Order[] }>("/api/db/orders", {
      tokenMode: "any",
    });
    if (Array.isArray(data.orders)) {
      orderListeners.forEach((cb) => cb(data.orders));
    }
  } catch (err) {
    if (!(err instanceof DbUnconfiguredError)) {
      console.warn("Orders sync warning:", err);
    }
  }
}

async function notifyUserListeners(): Promise<void> {
  if (userListeners.size === 0 || !hasAdminToken()) return;
  try {
    const data = await apiFetch<{ users: UserProfile[] }>("/api/db/users", {
      tokenMode: "admin",
    });
    if (Array.isArray(data.users)) {
      userListeners.forEach((cb) => cb(data.users));
    }
  } catch (err) {
    if (!(err instanceof DbUnconfiguredError)) {
      console.warn("Users sync warning:", err);
    }
  }
}

async function notifyReviewListeners(): Promise<void> {
  if (reviewListeners.size === 0) return;
  try {
    const data = await apiFetch<{ reviews: CustomerReview[] }>("/api/db/reviews");
    if (Array.isArray(data.reviews)) {
      reviewListeners.forEach((cb) => cb(data.reviews));
    }
  } catch (err) {
    if (!(err instanceof DbUnconfiguredError)) {
      console.warn("Reviews sync warning:", err);
    }
  }
}

// ============================================================================
// 1. DATABASE CONNECTION TEST & SESSION RESTORATION
// ============================================================================
export async function testDbConnection(): Promise<boolean> {
  try {
    const data = await apiFetch<{ ok: boolean; configured: boolean }>("/api/db/health");
    pgConfiguredStatus = Boolean(data.configured);
    return Boolean(data.ok);
  } catch {
    return false;
  }
}

export async function restoreAuthSession(): Promise<{
  configured: boolean;
  customer: UserProfile | null;
  isAdmin: boolean;
  adminUsername: string | null;
}> {
  try {
    const data = await apiFetch<{
      configured: boolean;
      customer: UserProfile | null;
      isAdmin: boolean;
      adminUsername: string | null;
    }>("/api/db/auth/session", { tokenMode: "any" });

    pgConfiguredStatus = Boolean(data.configured);
    hasRestoredCustomerSession = Boolean(data.customer);
    hasRestoredAdminSession = Boolean(data.isAdmin);

    if (hasRestoredCustomerSession || hasRestoredAdminSession) {
      void notifyOrderListeners();
    }
    if (hasRestoredAdminSession) {
      void notifyUserListeners();
    }

    return data;
  } catch {
    return {
      configured: false,
      customer: null,
      isAdmin: false,
      adminUsername: null,
    };
  }
}

// ============================================================================
// 2. CUSTOMER ACCOUNTS & AUTHENTICATION
// ============================================================================
export async function loginCustomerAccount(
  identifier: string,
  password: string,
  loginMethod: "phone" | "email"
): Promise<UserProfile> {
  const data = await apiFetch<{ user: UserProfile; token: string }>("/api/db/auth/login", {
    method: "POST",
    body: JSON.stringify({ identifier, password, loginMethod }),
  });
  customerAuthToken = data.token;
  hasRestoredCustomerSession = true;
  void notifyOrderListeners();
  return data.user;
}

export async function signupCustomerAccount(payload: {
  name: string;
  phone: string;
  email: string;
  password: string;
  avatarUrl?: string;
}): Promise<UserProfile> {
  const data = await apiFetch<{ user: UserProfile; token: string }>("/api/db/auth/signup", {
    method: "POST",
    body: JSON.stringify(payload),
  });
  customerAuthToken = data.token;
  hasRestoredCustomerSession = true;
  void notifyOrderListeners();
  return data.user;
}

export async function getUserProfile(): Promise<UserProfile | null> {
  if (!hasCustomerToken()) return null;
  try {
    const data = await apiFetch<{ user: UserProfile }>("/api/db/auth/me", {
      tokenMode: "customer",
    });
    return data.user;
  } catch {
    return null;
  }
}

export async function saveUserProfile(user: UserProfile): Promise<UserProfile> {
  const data = await apiFetch<{ user: UserProfile }>(
    `/api/db/users/${encodeURIComponent(user.id)}`,
    {
      method: "PUT",
      tokenMode: "any",
      body: JSON.stringify({
        name: user.name,
        email: user.email,
        phone: user.phone,
        avatarUrl: user.avatarUrl,
        savedAddresses: user.savedAddresses,
        bankDetails: user.bankDetails,
        wishlistProductIds: user.wishlistProductIds,
      }),
    }
  );
  void notifyUserListeners();
  return data.user;
}

export async function updateUserWishlist(
  userId: string,
  wishlistProductIds: string[]
): Promise<string[]> {
  if (!hasCustomerToken() && !hasAdminToken()) {
    return wishlistProductIds;
  }
  const data = await apiFetch<{ wishlistProductIds: string[] }>(
    `/api/db/users/${encodeURIComponent(userId)}/wishlist`,
    {
      method: "PATCH",
      tokenMode: "any",
      body: JSON.stringify({ wishlistProductIds }),
    }
  );
  return Array.isArray(data.wishlistProductIds) ? data.wishlistProductIds : wishlistProductIds;
}

export async function purgeAllCustomerAccounts(): Promise<number> {
  const data = await apiFetch<{ deletedCount: number }>("/api/db/users", {
    method: "DELETE",
    tokenMode: "admin",
  });
  void notifyUserListeners();
  return Number(data.deletedCount || 0);
}

export function subscribeUsers(onUpdate: (users: UserProfile[]) => void): () => void {
  userListeners.add(onUpdate);
  if (hasAdminToken()) {
    void notifyUserListeners();
  }
  const timer = window.setInterval(() => {
    if (document.visibilityState === "visible" && hasAdminToken() && pgConfiguredStatus !== false) {
      void notifyUserListeners();
    }
  }, 20_000);

  return () => {
    userListeners.delete(onUpdate);
    window.clearInterval(timer);
  };
}

// ============================================================================
// 3. MERCHANT ADMIN AUTHENTICATION
// ============================================================================
export async function getAdminAuthStatus(): Promise<{
  configured: boolean;
  configuredByEnv: boolean;
  claimed: boolean;
}> {
  try {
    return await apiFetch<{
      configured: boolean;
      configuredByEnv: boolean;
      claimed: boolean;
    }>("/api/db/admin/status");
  } catch (err) {
    if (err instanceof DbUnconfiguredError) {
      return { configured: false, configuredByEnv: false, claimed: false };
    }
    throw err;
  }
}

export async function claimAdminAccount(
  username: string,
  password: string
): Promise<{ ok: boolean; error?: string }> {
  try {
    const data = await apiFetch<{ ok: boolean; token: string }>("/api/db/admin/claim", {
      method: "POST",
      body: JSON.stringify({ username: username.trim(), password }),
    });
    adminAuthToken = data.token;
    hasRestoredAdminSession = true;
    void notifyOrderListeners();
    void notifyUserListeners();
    return { ok: true };
  } catch (err: any) {
    return {
      ok: false,
      error: err?.message || "Failed to initialize admin credentials.",
    };
  }
}

export async function verifyAdminCredentials(
  username: string,
  password: string
): Promise<{ ok: boolean; needsSetup?: boolean; error?: string }> {
  try {
    const data = await apiFetch<{ ok: boolean; token: string }>("/api/db/admin/login", {
      method: "POST",
      body: JSON.stringify({ username: username.trim(), password }),
    });
    adminAuthToken = data.token;
    hasRestoredAdminSession = true;
    void notifyOrderListeners();
    void notifyUserListeners();
    return { ok: true };
  } catch (err: any) {
    return {
      ok: false,
      needsSetup: Boolean(err?.needsSetup),
      error: err?.message || "Unable to verify admin credentials.",
    };
  }
}

// ============================================================================
// 4. PRODUCTS CATALOG DATABASE
// ============================================================================
export async function seedProductsIfEmpty(defaultProducts: Product[]): Promise<void> {
  if (!defaultProducts || defaultProducts.length === 0) return;
  try {
    const data = await apiFetch<{ seeded: boolean }>("/api/db/products/seed", {
      method: "POST",
      body: JSON.stringify({ products: defaultProducts }),
    });
    if (data.seeded) {
      void notifyProductListeners();
    }
  } catch (err) {
    if (!(err instanceof DbUnconfiguredError)) {
      console.warn("Product seeding skipped:", err);
    }
  }
}

export async function saveProductDoc(
  product: Product,
  options?: { syncStock?: boolean }
): Promise<Product> {
  const payload = options?.syncStock ? { ...product, syncStock: true } : product;
  const data = await apiFetch<{ product: Product }>(
    `/api/db/products/${encodeURIComponent(product.id)}`,
    {
      method: "PUT",
      tokenMode: "admin",
      body: JSON.stringify(payload),
    }
  );
  void notifyProductListeners();
  return data.product;
}

export async function deleteProductDoc(productId: string): Promise<void> {
  await apiFetch(`/api/db/products/${encodeURIComponent(productId)}`, {
    method: "DELETE",
    tokenMode: "admin",
  });
  void notifyProductListeners();
}

export async function updateProductStockDoc(
  productId: string,
  stockCount: number
): Promise<Product> {
  if (!Number.isFinite(stockCount) || !Number.isInteger(stockCount) || stockCount < 0) {
    throw new Error("Stock quantity cannot be negative and must be a whole number.");
  }
  const data = await apiFetch<{ product: Product }>(
    `/api/db/products/${encodeURIComponent(productId)}/stock`,
    {
      method: "PATCH",
      tokenMode: "admin",
      body: JSON.stringify({ stockCount }),
    }
  );
  void notifyProductListeners();
  return data.product;
}

export function subscribeProducts(onUpdate: (products: Product[]) => void): () => void {
  productListeners.add(onUpdate);
  void notifyProductListeners();
  const timer = window.setInterval(() => {
    if (document.visibilityState === "visible" && pgConfiguredStatus !== false) {
      void notifyProductListeners();
    }
  }, 25_000);

  return () => {
    productListeners.delete(onUpdate);
    window.clearInterval(timer);
  };
}

// ============================================================================
// 5. ORDERS DATABASE
// ============================================================================
export async function saveOrderDoc(
  order: Order,
  options?: { idempotencyKey?: string }
): Promise<Order> {
  if (!hasAdminToken() && !hasCustomerToken()) {
    throw new Error("Customer or administrator authentication is required.");
  }
  const data = await apiFetch<{ order: Order; duplicate?: boolean }>("/api/db/orders", {
    method: "POST",
    tokenMode: "any",
    body: JSON.stringify({
      ...order,
      ...(options?.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
    }),
  });
  void notifyOrderListeners();
  void notifyProductListeners();
  return data.order;
}

export async function saveGuestOrderDoc(
  order: Order,
  options: { idempotencyKey: string }
): Promise<Order> {
  const data = await apiFetch<{
    order: Order;
    duplicate?: boolean;
  }>("/api/db/guest-orders", {
    method: "POST",
    tokenMode: "none",
    body: JSON.stringify({
      ...order,
      idempotencyKey: options.idempotencyKey,
    }),
  });
  void notifyProductListeners();
  if (hasAdminToken()) {
    void notifyOrderListeners();
  }
  return data.order;
}

export async function fetchGuestOrder(orderId: string): Promise<Order> {
  const data = await apiFetch<{ order: Order }>(
    `/api/db/guest-orders/${encodeURIComponent(orderId)}`,
    {
      method: "GET",
      tokenMode: "none",
    }
  );
  return data.order;
}

export async function restoreGuestOrderSession(): Promise<Order[]> {
  try {
    const data = await apiFetch<{ orders?: Order[] }>("/api/db/guest-orders/session", {
      method: "GET",
      tokenMode: "none",
    });
    return Array.isArray(data.orders) ? data.orders : [];
  } catch {
    return [];
  }
}

export interface GuestOtpRequestResult {
  otpRequested: boolean;
  expiresInSeconds: number;
  cooldownSeconds: number;
  message: string;
}

export async function requestGuestOrderRecoveryOtp(payload: {
  orderId?: string;
  idempotencyKey?: string;
  email: string;
  phone: string;
}): Promise<GuestOtpRequestResult> {
  return apiFetch<GuestOtpRequestResult>(
    "/api/db/guest-orders/recover/request-otp",
    {
      method: "POST",
      tokenMode: "none",
      body: JSON.stringify(payload),
    }
  );
}

export async function recoverGuestOrder(payload: {
  orderId?: string;
  idempotencyKey?: string;
  email: string;
  phone: string;
  otp: string;
}): Promise<Order> {
  const data = await apiFetch<{ order: Order; recovered?: boolean }>(
    "/api/db/guest-orders/recover/verify-otp",
    {
      method: "POST",
      tokenMode: "none",
      body: JSON.stringify(payload),
    }
  );
  return data.order;
}

export async function revokeGuestOrderAccess(orderId: string): Promise<void> {
  await apiFetch<{ revoked: boolean }>(
    `/api/db/guest-orders/${encodeURIComponent(orderId)}/revoke`,
    {
      method: "POST",
      tokenMode: "none",
    }
  );
}

export async function updateOrderDoc(
  orderId: string,
  patch: Partial<Pick<Order, "status" | "dispatchStatus" | "trackingNumber" | "carrier" | "estimatedDelivery">>
): Promise<Order | null> {
  if (!hasAdminToken() && !hasCustomerToken()) return null;
  const data = await apiFetch<{ order: Order }>(
    `/api/db/orders/${encodeURIComponent(orderId)}`,
    {
      method: "PATCH",
      tokenMode: "any",
      body: JSON.stringify(patch),
    }
  );
  void notifyOrderListeners();
  if (patch.status === "cancelled") {
    void notifyProductListeners();
  }
  return data.order;
}

export async function verifyOrderPaymentAdmin(
  orderId: string,
  transactionReference?: string
): Promise<Order> {
  const data = await apiFetch<{ order: Order }>(
    `/api/db/admin/orders/${encodeURIComponent(orderId)}/verify-payment`,
    {
      method: "POST",
      tokenMode: "admin",
      body: JSON.stringify({
        transactionReference: transactionReference?.trim() || undefined,
      }),
    }
  );
  void notifyOrderListeners();
  return data.order;
}

export function subscribeOrders(onUpdate: (orders: Order[]) => void): () => void {
  orderListeners.add(onUpdate);
  if (hasAdminToken() || hasCustomerToken()) {
    void notifyOrderListeners();
  }
  const timer = window.setInterval(() => {
    if (
      document.visibilityState === "visible" &&
      (hasAdminToken() || hasCustomerToken()) &&
      pgConfiguredStatus !== false
    ) {
      void notifyOrderListeners();
    }
  }, 15_000);

  return () => {
    orderListeners.delete(onUpdate);
    window.clearInterval(timer);
  };
}

// ============================================================================
// 6. CUSTOMER REVIEWS DATABASE
// ============================================================================
export function subscribeReviews(onUpdate: (reviews: CustomerReview[]) => void): () => void {
  reviewListeners.add(onUpdate);
  void notifyReviewListeners();
  const timer = window.setInterval(() => {
    if (document.visibilityState === "visible" && pgConfiguredStatus !== false) {
      void notifyReviewListeners();
    }
  }, 30_000);

  return () => {
    reviewListeners.delete(onUpdate);
    window.clearInterval(timer);
  };
}

export async function saveReviewDoc(review: CustomerReview): Promise<void> {
  await apiFetch("/api/db/reviews", {
    method: "POST",
    tokenMode: "any",
    body: JSON.stringify(review),
  });
  void notifyReviewListeners();
}

export async function deleteReviewDoc(reviewId: string): Promise<void> {
  await apiFetch(`/api/db/reviews/${encodeURIComponent(reviewId)}`, {
    method: "DELETE",
    tokenMode: "admin",
  });
  void notifyReviewListeners();
}
