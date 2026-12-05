import assert from "node:assert/strict";
import { ApiRequestError, DbUnconfiguredError } from "../src/dbClient";
import {
  CUSTOMER_AUTH_MESSAGES,
  getCustomerAuthErrorMessage,
} from "../src/utils/customerAuthFeedback";

function run() {
  assert.equal(CUSTOMER_AUTH_MESSAGES.loginLoading, "Signing you in...");
  assert.equal(CUSTOMER_AUTH_MESSAGES.signupLoading, "Creating your account...");
  assert.equal(
    CUSTOMER_AUTH_MESSAGES.loginSuccess,
    "Welcome back! You're signed in."
  );
  assert.equal(
    CUSTOMER_AUTH_MESSAGES.signupSuccess,
    "Welcome to Thread Den! Your account is ready."
  );
  assert.equal(
    CUSTOMER_AUTH_MESSAGES.networkOrServerFailure,
    "We couldn't complete your request. Please try again."
  );

  // 1. Never leak PostgreSQL / DB configuration details to customers
  const dbUnconfigured = new DbUnconfiguredError(
    "PostgreSQL database is not configured yet. Add DATABASE_URL or PGHOST in Settings → Secrets."
  );
  assert.equal(
    getCustomerAuthErrorMessage(dbUnconfigured, "signin", "email"),
    "We couldn't complete your request. Please try again."
  );
  assert.equal(
    getCustomerAuthErrorMessage(dbUnconfigured, "signup"),
    "We couldn't complete your request. Please try again."
  );

  // 2. Sanitize 5xx, SQL, network, and non-JSON proxy errors
  assert.equal(
    getCustomerAuthErrorMessage(
      new ApiRequestError("relation \"users\" does not exist (PostgreSQL)", 500),
      "signin",
      "email"
    ),
    "We couldn't complete your request. Please try again."
  );
  assert.equal(
    getCustomerAuthErrorMessage(
      new ApiRequestError("Unexpected non-JSON response (502) from /api/db/auth/login.", 502),
      "signin",
      "email"
    ),
    "We couldn't complete your request. Please try again."
  );
  assert.equal(
    getCustomerAuthErrorMessage(new TypeError("Failed to fetch"), "signup"),
    "We couldn't complete your request. Please try again."
  );
  assert.equal(
    getCustomerAuthErrorMessage(
      new ApiRequestError("SESSION_SECRET missing in environment", 400),
      "signin",
      "email"
    ),
    "We couldn't complete your request. Please try again."
  );

  // 3. Invalid credentials on customer login
  assert.equal(
    getCustomerAuthErrorMessage(
      new ApiRequestError("Incorrect password.", 401),
      "signin",
      "email"
    ),
    "Email or password is incorrect."
  );
  assert.equal(
    getCustomerAuthErrorMessage(
      new ApiRequestError("No customer account found.", 404),
      "signin",
      "email"
    ),
    "Email or password is incorrect."
  );
  assert.equal(
    getCustomerAuthErrorMessage(
      new ApiRequestError("Incorrect password.", 401),
      "signin",
      "phone"
    ),
    "Phone number or password is incorrect."
  );

  // 4. User-friendly registration errors pass through cleanly
  assert.equal(
    getCustomerAuthErrorMessage(
      new ApiRequestError(
        "An account with this email ID already exists. Please login instead.",
        409
      ),
      "signup"
    ),
    "An account with this email ID already exists. Please login instead."
  );
  assert.equal(
    getCustomerAuthErrorMessage(
      new ApiRequestError(
        "Please enter a valid phone number (at least 8 digits).",
        400
      ),
      "signup"
    ),
    "Please enter a valid phone number (at least 8 digits)."
  );

  console.log("CUSTOMER AUTH FEEDBACK TESTS PASSED!");
}

run();
