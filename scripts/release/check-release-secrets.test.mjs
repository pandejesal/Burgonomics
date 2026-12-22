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
/** Real JKS magic: FEEDFEED. */
const JKS_BYTES = Buffer.from([0xfe, 0xed, 0xfe, 0xed, 0x00, 0x00, 0x00, 0x02, ...Array(600).fill(0x00)]);
/** The old wrong magic (FEEDFACE, a Mach-O fat-binary magic) is not a JKS file. */
const WRONG_JKS_MAGIC_BYTES = Buffer.from([0xfe, 0xed, 0xfa, 0xce, 0x00, 0x00, 0x00, 0x02, ...Array(600).fill(0x00)]);

const BASE_ENV = {
  RELEASE_STORE_PASSWORD: "store-password-placeholder",
  RELEASE_KEY_PASSWORD: "key-password-placeholder",
  RELEASE_KEY_ALIAS: "release",
  // Synthetic 64-hex pin (never a real certificate digest).
  RELEASE_CERT_SHA256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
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

test("REGRESSION: the JKS magic is FEEDFEED; the old FEEDFACE fixture is rejected", () => {
  // The old magic constant was [0xfe,0xed,0xfa,0xce] (FEEDFACE, a Mach-O
  // fat-binary magic) while a real .jks starts FEEDFEED [0xfe,0xed,0xfe,0xed].
  assert.deepEqual([...JKS_BYTES.subarray(0, 4)], [0xfe, 0xed, 0xfe, 0xed]);
  const problems = validateReleaseSecrets({
    ...BASE_ENV,
    RELEASE_KEYSTORE_BASE64: WRONG_JKS_MAGIC_BYTES.toString("base64"),
  });
  assert.equal(problems.length, 1, problems.join("\n"));
  assert.match(problems[0], /does not start like a keystore/);
  assert.match(problems[0], /FEEDFEED/);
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

test("REGRESSION: a single 0x30 byte (MA==) or tiny/0x30-leading garbage is rejected", () => {
  const tinyPkcs12 = Buffer.from([0x30]).toString("base64");
  assert.equal(tinyPkcs12, "MA==");
  const payloads = [
    tinyPkcs12,
    Buffer.from([0x30, 0x82, 0x02, 0x00, 0x02, 0x01, 0x03]).toString("base64"),
    Buffer.from([0x30, 0x82, 0x02, 0x00, 0x02, 0x01, 0x03, ...Array(300).fill(0x41)]).toString("base64"),
    Buffer.from("0" + "arbitrary text starting with ASCII 0x30 ".repeat(20)).toString("base64"),
    Buffer.concat([Buffer.from([0x30, 0x05, 0x02, 0x01, 0x03]), Buffer.alloc(300)]).toString("base64"),
    PKCS12_BYTES.subarray(0, 300).toString("base64"),
  ];
  for (const payload of payloads) {
    const problems = validateReleaseSecrets({ ...BASE_ENV, RELEASE_KEYSTORE_BASE64: payload });
    assert.equal(problems.length, 1, `${payload.slice(0, 24)}… must be rejected: ${problems.join("\n")}`);
    assert.match(problems[0], /does not start like a keystore/);
  }
});

test("REGRESSION: a JKS container must have a supported version (1 or 2)", () => {
  const wrongVersion = Buffer.from([0xfe, 0xed, 0xfe, 0xed, 0x00, 0x00, 0x00, 0x09, ...Array(600).fill(0x00)]);
  const problems = validateReleaseSecrets({ ...BASE_ENV, RELEASE_KEYSTORE_BASE64: wrongVersion.toString("base64") });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /does not start like a keystore/);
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
    "RELEASE_CERT_SHA256",
  ]) {
    assert.ok(problems.some((p) => p.startsWith(`${name} is absent`)), `missing ${name}`);
  }
});

/**
 * W7-R7-F5: `bundleRelease` and `scripts/verify-release-cert.sh` both require
 * RELEASE_CERT_SHA256, but the pre-build gate never checked it — so a missing
 * pin was discovered only after a 60-minute build (or on the verify step, after
 * signing). The gate owns it now, in the same normalised form the shell script
 * compares: separators stripped, 64 hex chars.
 */
test("the cert pin is required and must be a 64-hex SHA-256", () => {
  const pinned = BASE_ENV.RELEASE_CERT_SHA256;
  // Absent.
  const missing = validateReleaseSecrets({ ...BASE_ENV, RELEASE_CERT_SHA256: "" });
  assert.ok(missing.some((p) => p.startsWith("RELEASE_CERT_SHA256 is absent")), missing.join("\n"));
  // Present but not a digest.
  for (const bad of ["deadbeef", "not-a-digest", pinned.slice(0, 63), `${pinned}00`]) {
    const problems = validateReleaseSecrets({ ...BASE_ENV, RELEASE_CERT_SHA256: bad });
    assert.ok(
      problems.some((p) => /RELEASE_CERT_SHA256 is not a 64-hex SHA-256 pin/.test(p)),
      `expected a pin rejection for ${bad.length} chars: ${problems.join("\n")}`,
    );
    // Never echo the value itself.
    assert.ok(!problems.some((p) => p.includes(bad)), "the pin value must not be printed");
  }
  // Colon/dash-separated and upper-case forms normalise to the same pin.
  const separated = pinned.toUpperCase().match(/.{2}/g).join(":");
  assert.deepEqual(
    validateReleaseSecrets({
      ...BASE_ENV,
      RELEASE_KEYSTORE_BASE64: PKCS12_BYTES.toString("base64"),
      RELEASE_CERT_SHA256: separated,
    }),
    [],
  );
});

/**
 * W23-R7-F02: `normaliseCertPin("zz") === ""`, so the old `if (certPin && …)`
 * check skipped a pin the operator DID supply: REQUIRED saw the raw value as
 * present, the digest check saw "no pin", and verify-release-cert.sh rejected
 * it only after the 60-minute build. A non-empty raw pin must always normalise
 * to 64 hex chars, whatever stripping separators leaves.
 */
test("REGRESSION: a non-empty pin that normalises to nothing is rejected, not skipped", () => {
  for (const bad of ["zz", "::::", "!!!"]) {
    const problems = validateReleaseSecrets({ ...BASE_ENV, RELEASE_CERT_SHA256: bad });
    assert.ok(
      problems.some((p) => /RELEASE_CERT_SHA256 is not a 64-hex SHA-256 pin/.test(p)),
      `${JSON.stringify(bad)} must be rejected: ${problems.join("\n")}`,
    );
    assert.ok(!problems.some((p) => p.includes(bad)), "the pin value must never be printed");
  }
});
