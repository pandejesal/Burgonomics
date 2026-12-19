/**
 * Cryptographically secure utilities.
 *
 * Fail-closed by design: values are derived only from the Web Crypto API
 * (`crypto.getRandomValues`). There is deliberately no pseudo-random
 * fallback — a predictable identifier/token is worse than an explicit error.
 */

/** Thrown when secure randomness is requested but Web Crypto is unavailable. */
export class SecureRandomUnavailableError extends Error {
  constructor() {
    super(
      "generateSecureId requires the Web Crypto API (crypto.getRandomValues); " +
        "refusing to generate a predictable identifier",
    );
    this.name = "SecureRandomUnavailableError";
  }
}

/**
 * Generates a cryptographically secure random alphanumeric string of the specified length.
 *
 * @throws {SecureRandomUnavailableError} when `crypto.getRandomValues` is unavailable.
 */
export function generateSecureId(length = 12): string {
  const charset = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const cryptoObj =
    typeof globalThis !== "undefined" ? globalThis.crypto : undefined;

  if (!cryptoObj || typeof cryptoObj.getRandomValues !== "function") {
    throw new SecureRandomUnavailableError();
  }

  const randomArray = new Uint32Array(length);
  cryptoObj.getRandomValues(randomArray);
  let result = "";
  for (let i = 0; i < length; i++) {
    result += charset[randomArray[i] % charset.length];
  }
  return result;
}
