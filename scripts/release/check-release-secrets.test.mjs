/**
 * Contract for the signed-Android release gate (`check-release-secrets.mjs`).
 *
 * `Buffer.from(value, "base64")` never throws — undecodable characters are
 * skipped — so the old "decodedBytes === 0" check passed for any base64-ish
 * string of any shape, including a plain-text secret that is not a keystore at
 * all. These cases pin the binary-shape check that replaced it. Values are
 * synthetic; nothing here reads a real keystore or prints a secret.
 *
 *   node --test scripts/release/check-release-secrets.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { validateReleaseSecrets } from "./check-release-secrets.mjs";

/** A PKCS#12-shaped blob: DER SEQUENCE (0x30) followed by filler bytes. */
const PKCS12_BYTES = Buffer.from([0x30, 0x82, 0x02, 0x00, 0x02, 0x01, 0x03, ...Array(600).fill(0x00)]);
/** Legacy JKS magic. */
const JKS_BYTES = Buffer.from([0xfe, 0xed, 0xfe, 0xed, 0x00, 0x00, 0x00, 0x02, ...Array(600).fill(0x00)]);

const BASE_ENV = {
  RELEASE_STORE_PASSWORD: "store-password-placeholder",
  RELEASE_KEY_PASSWORD: "key-password-placeholder",
  RELEASE_KEY_ALIAS: "release",
};

test("a PKCS#12-shaped keystore passes alongside the other required secrets", () => {
  const problems = validateReleaseSecrets({
    ...BASE_ENV,
    RELEASE_KEYSTORE_BASE64: PKCS12_BYTES.toString("base64"),
  });
  assert.deepEqual(problems, []);
});

test("a JKS-shaped keystore is accepted too", () => {
  const problems = validateReleaseSecrets({
    ...BASE_ENV,
    RELEASE_KEYSTORE_BASE64: JKS_BYTES.toString("base64"),
  });
  assert.deepEqual(problems, []);
});

test("REGRESSION: a valid-length value that is not a keystore fails (decode alone is not proof)", () => {
  // Plain text base64-encodes to a long, decodable value whose first byte is
  // "t" (0x74) — the old length check passed it.
  const notAKeystore = Buffer.from(
    "this is not a keystore, just a plain text secret that decodes to bytes",
  ).toString("base64");
  const problems = validateReleaseSecrets({
    ...BASE_ENV,
    RELEASE_KEYSTORE_BASE64: notAKeystore,
  });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /does not start like a keystore/);
  assert.match(problems[0], /PKCS#12/);
  // Never echo the value itself.
  assert.ok(!problems[0].includes(notAKeystore));
});

test("an undecodable/empty keystore still fails closed", () => {
  const problems = validateReleaseSecrets({ ...BASE_ENV, RELEASE_KEYSTORE_BASE64: "!!!!" });
  assert.ok(problems.some((p) => /does not decode to any bytes/.test(p)), problems.join("\n"));
});

test("every absent secret is named (names only, no values)", () => {
  const problems = validateReleaseSecrets({});
  for (const name of [
    "RELEASE_KEYSTORE_BASE64",
    "RELEASE_STORE_PASSWORD",
    "RELEASE_KEY_PASSWORD",
    "RELEASE_KEY_ALIAS",
  ]) {
    assert.ok(problems.some((p) => p.startsWith(`${name} is absent`)), `missing ${name}`);
  }
});
