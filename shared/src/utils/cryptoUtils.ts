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
 * Uses rejection sampling so every character is uniformly distributed: a raw
 * `word % charset.length` would be biased because 2**32 is not a multiple of the
 * 62-character charset (the first `2**32 % 62` = 4 characters would each have
 * one extra preimage).
 *
 * @throws {SecureRandomUnavailableError} when `crypto.getRandomValues` is unavailable.
 */
export function generateSecureId(length = 12): string {
  const charset = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const charsetLength = charset.length;
  const cryptoObj =
    typeof globalThis !== "undefined" ? globalThis.crypto : undefined;

  if (!cryptoObj || typeof cryptoObj.getRandomValues !== "function") {
    throw new SecureRandomUnavailableError();
  }

  // Largest multiple of the charset inside the 32-bit range. Words at or above
  // it belong to the biased tail and are discarded and redrawn; every accepted
  // residue then has exactly Math.floor(2**32 / 62) preimages.
  const rejectionLimit =
    Math.floor(0x100000000 / charsetLength) * charsetLength;
  let result = "";
  while (result.length < length) {
    const randomArray = new Uint32Array(length - result.length);
    cryptoObj.getRandomValues(randomArray);
    for (let i = 0; i < randomArray.length; i++) {
      const word = randomArray[i];
      if (word >= rejectionLimit) continue;
      result += charset[word % charsetLength];
    }
  }
  return result;
}
