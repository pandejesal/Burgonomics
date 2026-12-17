#!/usr/bin/env node
/**
 * Non-secret build-time env fixture for the web E2E lane.
 *
 * Both web suites build the two apps with `--mode staging`, and both apps fail
 * closed at module load when the Firebase/config env vars are missing. CI has
 * no developer `.env`, so without this fixture the bundles never mount and the
 * suites time out on every public route.
 *
 * This file writes only `.env` and `.env.staging` into the target app directory.
 * Every value is deliberately non-live and points at the reserved `.invalid`
 * TLD: the SDKs get a parseable shape, but nothing here can reach a real
 * Firebase project, Razorpay account or Cloud Functions endpoint. It never
 * reads an existing `.env` and never copies a developer secret into the bundle.
 *
 * Usage: node scripts/prepare-web-ci-env.mjs <app-directory> [--force]
 *
 * REFUSES TO WRITE OUTSIDE CI unless `--force` is passed: the target app dirs
 * are real checkouts on a developer machine, and writing the fixture there
 * silently replaces their `.env` / `.env.staging` (a real, possibly live
 * configuration). The workflow runner sets CI=true, so the lane needs no flag.
 */
import { existsSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

const API_BASE = "https://ci-web.invalid/api";

/** 39 chars starting with `A`: the web/native SDK shape check, but obviously fake. */
const FIREBASE_API_KEY = "AWebCiNotARealApiKey".padEnd(39, "0");

const FIXTURE = {
  VITE_APP_ENV: "staging",
  VITE_FIREBASE_API_KEY: FIREBASE_API_KEY,
  VITE_FIREBASE_AUTH_DOMAIN: "ci-web.invalid",
  VITE_FIREBASE_PROJECT_ID: "ci-web",
  VITE_FIREBASE_STORAGE_BUCKET: "ci-web.invalid",
  VITE_FIREBASE_MESSAGING_SENDER_ID: "1234567890",
  VITE_FIREBASE_APP_ID: "1:1234567890:web:abcdef123456",
  VITE_API_BASE_URL: API_BASE,
  VITE_API_BASE: API_BASE,
  VITE_FUNCTIONS_API_URL: API_BASE,
  VITE_PAYMENTS_API_BASE_URL: API_BASE,
  VITE_RAZORPAY_KEY_ID: "rzp_test_ci_compile_only",
  VITE_PUSH_ENABLED: "false",
  VITE_FCM_ENABLED: "false",
};

/** Fail closed before writing anything if a value starts looking live. */
const FORBIDDEN = [
  { label: "a live Razorpay key", pattern: /rzp_live_/i },
  { label: "a real Firebase project id", pattern: /burgonomics-[a-z0-9]+/i },
  { label: "a real Google API key", pattern: /^AIza/ },
  { label: "a real Cloud Functions endpoint", pattern: /cloudfunctions\.net/i },
  { label: "a real Firebase hosting domain", pattern: /\.firebaseapp\.com|\.firebasestorage\.app/i },
];

/** Only the two known web app dirs may be written — never a developer's tree. */
const ALLOWED_TARGETS = new Set([
  "burgonomics-foundation-core",
  "burgonomics-partner",
]);

/**
 * Reviewed allowlist, deliberately written out separately from FIXTURE.
 * A value that merely "looks fake" is not enough: every emitted value must
 * match this list exactly, so an arbitrary real project id such as
 * `my-prod-123` is rejected too. Changing one side alone is a hard error.
 */
const ALLOWED_FIXTURE = Object.freeze({
  VITE_APP_ENV: "staging",
  VITE_FIREBASE_API_KEY: "AWebCiNotARealApiKey".padEnd(39, "0"),
  VITE_FIREBASE_AUTH_DOMAIN: "ci-web.invalid",
  VITE_FIREBASE_PROJECT_ID: "ci-web",
  VITE_FIREBASE_STORAGE_BUCKET: "ci-web.invalid",
  VITE_FIREBASE_MESSAGING_SENDER_ID: "1234567890",
  VITE_FIREBASE_APP_ID: "1:1234567890:web:abcdef123456",
  VITE_API_BASE_URL: "https://ci-web.invalid/api",
  VITE_API_BASE: "https://ci-web.invalid/api",
  VITE_FUNCTIONS_API_URL: "https://ci-web.invalid/api",
  VITE_PAYMENTS_API_BASE_URL: "https://ci-web.invalid/api",
  VITE_RAZORPAY_KEY_ID: "rzp_test_ci_compile_only",
  VITE_PUSH_ENABLED: "false",
  VITE_FCM_ENABLED: "false",
});

function fixtureText() {
  return `${Object.entries(FIXTURE)
    .map(([key, value]) => `${key}=${value}`)
    .join("\n")}\n`;
}

function main(targetDirectory, { force = false } = {}) {
  if (!targetDirectory) {
    throw new Error("Usage: node scripts/prepare-web-ci-env.mjs <app-directory> [--force]");
  }

  const normalized = path.normalize(targetDirectory).replace(/\\/g, "/");
  if (
    path.isAbsolute(targetDirectory) ||
    normalized.startsWith("/") ||
    targetDirectory.split(/[\\/]/).includes("..") ||
    normalized.split("/").includes("..") ||
    !ALLOWED_TARGETS.has(normalized)
  ) {
    throw new Error(`Refusing unknown target: ${targetDirectory}`);
  }

  for (const [key, value] of Object.entries(FIXTURE)) {
    for (const { label, pattern } of FORBIDDEN) {
      if (pattern.test(value)) {
        throw new Error(`Refusing to write ${key}: it looks like ${label}`);
      }
    }
    if (ALLOWED_FIXTURE[key] !== value) {
      throw new Error(`Refusing to write ${key}: value differs from the reviewed non-live fixture`);
    }
  }

  const directory = path.resolve(process.cwd(), normalized);
  if (!existsSync(directory) || !statSync(directory).isDirectory()) {
    throw new Error(`Target app directory does not exist: ${directory}`);
  }

  // Guard before ANY write: outside CI the target is a developer's checkout and
  // the fixture would replace the real .env files. An explicit --force is the
  // only local opt-in.
  const ciValue = String(process.env.CI ?? "").trim().toLowerCase();
  const inCi = ciValue === "true" || ciValue === "1";
  if (!inCi && !force) {
    throw new Error(
      `Refusing to overwrite ${targetDirectory}/.env and .env.staging outside CI — ` +
        "these are real developer files. Re-run with CI=true (the web-e2e lane sets it) " +
        "or pass --force if you deliberately want the non-live fixture there.",
    );
  }

  const contents = fixtureText();
  for (const name of [".env", ".env.staging"]) {
    const target = path.join(directory, name);
    const existing = existsSync(target);
    writeFileSync(target, contents, "utf8");
    // Names only: the fixture is non-live, but stdout ends up in CI logs.
    console.log(`${existing ? "Overwrote" : "Created"} ${targetDirectory}/${name}`);
  }
  console.log(`Overwritten keys: ${Object.keys(FIXTURE).join(", ")}`);
  console.log(`Prepared non-live staging env fixture in ${targetDirectory}`);
}

try {
  const args = process.argv.slice(2);
  const force = args.includes("--force");
  const target = args.find((arg) => !arg.startsWith("--"));
  main(target, { force });
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
