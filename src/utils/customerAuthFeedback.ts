import { ApiRequestError, DbUnconfiguredError } from "../dbClient";

export const CUSTOMER_AUTH_MESSAGES = {
  loginLoading: "Signing you in...",
  signupLoading: "Creating your account...",
  loginSuccess: "Welcome back! You're signed in.",
  signupSuccess: "Welcome to Thread Den! Your account is ready.",
  invalidEmailCredentials: "Email or password is incorrect.",
  invalidPhoneCredentials: "Phone number or password is incorrect.",
  networkOrServerFailure: "We couldn't complete your request. Please try again.",
} as const;

const TECHNICAL_ERROR_PATTERN =
  /\b(?:postgresql|postgres|pg_?(?:host|port|database|user|password|sql)?|database_url|session_secret|econnrefused|econnreset|enotfound|etimedout|eai_again|sql|database)\b|unexpected non-json|failed to fetch|networkerror|load failed|syntax error|internal server|settings\s*→\s*secrets/i;

export function getCustomerAuthErrorMessage(
  err: unknown,
  mode: "signin" | "signup",
  loginMethod: "phone" | "email" = "email"
): string {
  if (err instanceof DbUnconfiguredError) {
    return CUSTOMER_AUTH_MESSAGES.networkOrServerFailure;
  }

  if (err instanceof ApiRequestError) {
    if (err.status >= 500) {
      return CUSTOMER_AUTH_MESSAGES.networkOrServerFailure;
    }

    if (mode === "signin" && (err.status === 401 || err.status === 404)) {
      return loginMethod === "phone"
        ? CUSTOMER_AUTH_MESSAGES.invalidPhoneCredentials
        : CUSTOMER_AUTH_MESSAGES.invalidEmailCredentials;
    }

    const msg = (err.message || "").trim();
    if (msg && !TECHNICAL_ERROR_PATTERN.test(msg)) {
      return msg;
    }

    return CUSTOMER_AUTH_MESSAGES.networkOrServerFailure;
  }

  if (err instanceof Error) {
    const msg = (err.message || "").trim();
    if (msg && !TECHNICAL_ERROR_PATTERN.test(msg)) {
      return msg;
    }
  }

  return CUSTOMER_AUTH_MESSAGES.networkOrServerFailure;
}
