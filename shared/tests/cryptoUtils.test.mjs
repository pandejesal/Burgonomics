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
