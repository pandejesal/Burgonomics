/**
 * cryptoUtils contract pins (W19-R5-F1).
 *
 * Run:  node --test shared/tests/cryptoUtils.test.mjs
 *   or  npm test --prefix shared
 *
 * Node 24 strips the TypeScript annotations, so this exercises the REAL
 * shared/src/utils/cryptoUtils.ts rather than a copied reimplementation.
 *
 * Pinned semantics:
 *   - fail-closed: without Web Crypto, generateSecureId throws a typed error
 *     instead of returning a Math.random()-derived identifier;
 *   - with Web Crypto, every character comes from getRandomValues output;
 *   - uniform selection by rejection sampling (W20-R5-F1): words in the biased
 *     tail [limit, 2**32) are discarded and redrawn, never reduced modulo the
 *     charset;
 *   - the source keeps no Math.random fallback.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import {
  generateSecureId,
  SecureRandomUnavailableError,
} from "../src/utils/cryptoUtils.ts";

const CHARSET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const cryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto");

/** Runs `run` with globalThis.crypto replaced, then restores the real one. */
function withCrypto(value, run) {
  Object.defineProperty(globalThis, "crypto", {
    value,
    configurable: true,
    writable: true,
  });
  try {
    return run();
  } finally {
    if (cryptoDescriptor) {
      Object.defineProperty(globalThis, "crypto", cryptoDescriptor);
    } else {
      delete globalThis.crypto;
    }
  }
}

test("throws a typed error when Web Crypto is unavailable (never a Math.random id)", () => {
  for (const unavailable of [
    undefined,
    {},
    { getRandomValues: "not a function" },
  ]) {
    withCrypto(unavailable, () => {
      assert.throws(
        () => generateSecureId(),
        (error) => {
          assert.ok(error instanceof SecureRandomUnavailableError);
          assert.equal(error.name, "SecureRandomUnavailableError");
          assert.ok(error instanceof Error);
          assert.match(error.message, /getRandomValues/);
          return true;
        },
      );
    });
  }
});

test("with Web Crypto present every character comes from getRandomValues", () => {
  const calls = [];
  const stub = {
    getRandomValues(array) {
      calls.push(array.length);
      assert.ok(array instanceof Uint32Array);
      // Word i maps deterministically to charset[i % charset.length].
      for (let i = 0; i < array.length; i++) array[i] = i;
      return array;
    },
  };

  const id = withCrypto(stub, () => generateSecureId(5));

  const expected = Array.from(
    { length: 5 },
    (_, i) => CHARSET[i % CHARSET.length],
  ).join("");
  assert.equal(id, expected);
  assert.deepEqual(calls, [5]);
});

// Largest multiple of the charset inside the 32-bit range: 62 * 69273666.
const REJECTION_LIMIT = Math.floor(2 ** 32 / CHARSET.length) * CHARSET.length;

/**
 * Stub whose getRandomValues calls are served from a queue of word arrays.
 * Each queued segment must match the requested array length exactly (the
 * implementation asks for the still-missing character count), and running out
 * of segments throws instead of looping forever.
 */
function stubWithDraws(segments) {
  let call = 0;
  return {
    callCount: () => call,
    getRandomValues(array) {
      assert.ok(array instanceof Uint32Array);
      assert.ok(
        call < segments.length,
        `unexpected extra getRandomValues call #${call + 1}`,
      );
      const segment = segments[call++];
      assert.equal(array.length, segment.length);
      for (let i = 0; i < array.length; i++) array[i] = segment[i];
      return array;
    },
  };
}

test("rejection boundary: limit-1 is accepted, limit and above are redrawn (W20-R5-F1)", () => {
  // 2**32 mod 62 = 4: exactly four words are biased and must be rejected.
  assert.equal(REJECTION_LIMIT, 4294967292);
  assert.equal(2 ** 32 % CHARSET.length, 4);
  assert.equal(REJECTION_LIMIT % CHARSET.length, 0);

  const accepted = stubWithDraws([[REJECTION_LIMIT - 1]]);
  assert.equal(
    withCrypto(accepted, () => generateSecureId(1)),
    CHARSET[(REJECTION_LIMIT - 1) % CHARSET.length],
  );
  assert.equal(accepted.callCount(), 1);

  // Every biased word is discarded and the NEXT draw is used.
  const redrawn = stubWithDraws([
    [REJECTION_LIMIT],
    [REJECTION_LIMIT + 1],
    [2 ** 32 - 1],
    [7],
  ]);
  assert.equal(withCrypto(redrawn, () => generateSecureId(1)), CHARSET[7]);
  assert.equal(redrawn.callCount(), 4);
});

test("rejection sampling keeps partial draws: accepted words in a rejected batch are kept", () => {
  // First draw of 3 words: one usable, two rejected -> only 2 characters remain
  // and the next draw asks for exactly 2.
  const stub = stubWithDraws([
    [REJECTION_LIMIT - 1, REJECTION_LIMIT, REJECTION_LIMIT + 1],
    [0, 1],
  ]);
  const id = withCrypto(stub, () => generateSecureId(3));
  assert.equal(
    id,
    CHARSET[(REJECTION_LIMIT - 1) % CHARSET.length] + CHARSET[0] + CHARSET[1],
  );
  assert.equal(stub.callCount(), 2);
});

test("uniform contract: every accepted residue maps to one charset character", () => {
  // Within [0, limit) each residue class has the same number of preimages, so
  // words congruent modulo the charset must select the same character.
  for (let residue = 0; residue < CHARSET.length; residue++) {
    for (const word of [
      residue,
      residue + CHARSET.length,
      residue + CHARSET.length * 12345,
    ]) {
      assert.ok(word < REJECTION_LIMIT);
      const stub = stubWithDraws([[word]]);
      assert.equal(withCrypto(stub, () => generateSecureId(1)), CHARSET[residue]);
    }
  }
});

test("real Web Crypto: default length 12, alphanumeric, unique", () => {
  assert.equal(generateSecureId().length, 12);
  assert.equal(generateSecureId(24).length, 24);

  const ids = new Set(Array.from({ length: 200 }, () => generateSecureId(24)));
  assert.equal(ids.size, 200, "200 random ids must not collide");
  for (const id of ids) assert.match(id, /^[A-Za-z0-9]{24}$/);
});

test("cryptoUtils source keeps no Math.random fallback", () => {
  const source = readFileSync(
    join(
      dirname(fileURLToPath(import.meta.url)),
      "..",
      "src",
      "utils",
      "cryptoUtils.ts",
    ),
    "utf8",
  );
  assert.doesNotMatch(source, /Math\.random/);
  assert.match(source, /getRandomValues/);
});
