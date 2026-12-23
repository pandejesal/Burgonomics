import { isMainModule } from "./is-main.mjs";

// Signed-Android release gate. FAIL LOUD (exit 1) when any existing keystore
// secret is absent. Secret names are the long-standing ones both app repos'
// gradle configs read (STORE_SUBMISSION_GUIDE.md §5 Step 1): RELEASE_KEYSTORE_BASE64,
// RELEASE_STORE_PASSWORD, RELEASE_KEY_PASSWORD, RELEASE_KEY_ALIAS, plus
// RELEASE_CERT_SHA256 — the upload-certificate pin both `bundleRelease` and
// `scripts/verify-release-cert.sh` verify against. The pin is gated HERE as well
// so a missing/malformed pin fails before a 60-minute build, not after it.
// Values are never printed — only missing variable NAMEs are reported.
const REQUIRED = [
  "RELEASE_KEYSTORE_BASE64",
  "RELEASE_STORE_PASSWORD",
  "RELEASE_KEY_PASSWORD",
  "RELEASE_KEY_ALIAS",
  "RELEASE_CERT_SHA256",
];

/** The pin is a SHA-256 digest: exactly 32 bytes = 64 hex chars. */
const CERT_SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * `verify-release-cert.sh` normalises the pin before comparing it (strip every
 * non-hex character, lower-case), so `AB:CD:…` and `abcd…` are the same pin.
 * Judge the pin the same way here; anything else is a pin that can never match.
 */
export function normaliseCertPin(raw) {
  return String(raw ?? "")
    .replace(/[^0-9a-fA-F]/g, "")
    .toLowerCase();
}

/**
 * A keystore is a binary container, not arbitrary bytes:
 *   - PKCS#12 (.p12/.keystore): a DER SEQUENCE (0x30) with a valid DER length
 *     covering the payload and the PFX version INTEGER 3 (02 01 03) first.
 *   - JKS (legacy .jks): the 4-byte magic 0xFEEDFEED followed by a big-endian
 *     version 1 or 2.
 * A single 0x30 byte (`MA==`) or arbitrary text whose first byte happens to be
 * 0x30 is not a container, so the gate also requires a plausible minimum size.
 */
const MIN_KEYSTORE_BYTES = 256;
const JKS_MAGIC = [0xfe, 0xed, 0xfe, 0xed];

function pkcs12SequenceShape(bytes) {
  if (bytes.length < 2 || bytes[0] !== 0x30) return null;
  const firstLengthByte = bytes[1];
  let headerLength;
  let contentLength;
  if (firstLengthByte < 0x80) {
    contentLength = firstLengthByte;
    headerLength = 2;
  } else if (firstLengthByte >= 0x81 && firstLengthByte <= 0x84) {
    const lengthOctets = firstLengthByte - 0x80;
    headerLength = 2 + lengthOctets;
    if (bytes.length < headerLength) return null;
    if (lengthOctets > 1 && bytes[2] === 0) return null;
    contentLength = 0;
    for (let index = 0; index < lengthOctets; index += 1) {
      contentLength = contentLength * 256 + bytes[2 + index];
    }
    if (!Number.isSafeInteger(contentLength) || contentLength < 0x80) return null;
  } else {
    return null;
  }
  return { headerLength, contentLength };
}

function looksLikePkcs12Keystore(bytes) {
  if (bytes.length < MIN_KEYSTORE_BYTES) return false;
  const shape = pkcs12SequenceShape(bytes);
  if (!shape) return false;
  // The DER length must cover a plausible keystore payload (no truncated
  // container and no tiny sequence with trailing garbage).
  if (shape.headerLength + shape.contentLength < MIN_KEYSTORE_BYTES) return false;
  if (bytes.length < shape.headerLength + shape.contentLength) return false;
  const header = shape.headerLength;
  // RFC 7292 PFX starts with version INTEGER 3 (DER 02 01 03).
  return (
    bytes.length >= header + 3 &&
    bytes[header] === 0x02 &&
    bytes[header + 1] === 0x01 &&
    bytes[header + 2] === 0x03
  );
}

function looksLikeJksKeystore(bytes) {
  if (bytes.length < MIN_KEYSTORE_BYTES) return false;
  if (!JKS_MAGIC.every((byte, index) => bytes[index] === byte)) return false;
  const version =
    ((bytes[4] << 24) | (bytes[5] << 16) | (bytes[6] << 8) | bytes[7]) >>> 0;
  return version === 1 || version === 2;
}

function looksLikeKeystore(bytes) {
  return looksLikePkcs12Keystore(bytes) || looksLikeJksKeystore(bytes);
}

export function validateReleaseSecrets(env = process.env) {
  const problems = [];
  for (const name of REQUIRED) {
    if (!(env[name] ?? "").trim()) {
      problems.push(`${name} is absent`);
    }
  }
  const keystoreBase64 = (env.RELEASE_KEYSTORE_BASE64 ?? "").trim();
  if (keystoreBase64) {
    // Buffer.from(base64) never throws: undecodable characters are skipped, so
    // a non-base64 string can silently decode to zero or garbage bytes.
    const bytes = Buffer.from(keystoreBase64, "base64");
    if (bytes.length === 0) {
      problems.push("RELEASE_KEYSTORE_BASE64 does not decode to any bytes (corrupt or empty keystore)");
    } else if (!looksLikeKeystore(bytes)) {
      problems.push(
        "RELEASE_KEYSTORE_BASE64 does not start like a keystore (expected a plausible PKCS#12 ASN.1 SEQUENCE 0x30 or JKS magic FEEDFEED version 1/2, at least 256 bytes) — re-encode the real .p12/.jks file",
      );
    }
  }
  // A non-empty raw pin that normalises to "" (`zz`, `::::`) is NOT "no pin":
  // the operator supplied a value, and it can never match the certificate.
  const rawCertPin = String(env.RELEASE_CERT_SHA256 ?? "").trim();
  const certPin = normaliseCertPin(rawCertPin);
  if (rawCertPin && !CERT_SHA256_HEX.test(certPin)) {
    problems.push(
      `RELEASE_CERT_SHA256 is not a 64-hex SHA-256 pin (${certPin.length} hex chars after stripping separators) — it can never match the upload certificate, so verify-release-cert.sh would fail after the build`,
    );
  }
  return problems;
}


const isMain = isMainModule(process.argv[1], "check-release-secrets.mjs");
if (isMain) {
  const appLabel = process.argv[2] ?? "app";
  const problems = validateReleaseSecrets();
  if (problems.length > 0) {
    for (const problem of problems) console.error(`::error::RELEASE-SECRETS GATE FAILED (${appLabel}): ${problem}`);
    console.error(`::error::Signed AAB build aborted for ${appLabel}: provision the RELEASE_* secrets in its android-release environment and re-run. No unsigned/debug fallback.`);
    process.exit(1);
  }
  console.log(`release-secrets gate OK (${appLabel}): keystore + passwords + alias + cert pin present (values not printed)`);
}
