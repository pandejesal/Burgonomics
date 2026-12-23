#!/usr/bin/env node
/**
 * Guarded local production rollout for the full Burgonomics launch.
 *
 * WHY THIS EXISTS
 * ---------------
 * Production currently runs the old Petpooja-only API. The 2026-12-16 release
 * adds exclusive GST at checkout and Petpooja KOT/KOT-tax behavior that must
 * ship together with the updated Customer app. Deploying the new API over an
 * old installed Customer app would show one total and charge another, so this
 * exact rollout waits for every release input and refuses half-ready deploys.
 *
 * Usage (from the repository root):
 *   node scripts/release/production-rollout.mjs --check
 *   node scripts/release/production-rollout.mjs --confirm burgonomics-prod
 *
 * --check validates only; it reads local env/native config and never deploys.
 * --confirm burgonomics-prod actually deploys functions + firestore to prod.
 *
 * Before deploying it requires:
 *   - functions/.env.burgonomics-prod: full production profile (PETPOOJA_ONLY
 *     is not true), live Razorpay keys, OTP_HMAC_SECRET, live Petpooja bridge.
 *   - Customer .env.production.local: production Firebase +
 *     VITE_API_BASE_URL/VITE_PAYMENTS_API_BASE_URL + live Razorpay publishable
 *     key equal to the server RAZORPAY_KEY_ID.
 *   - Partner .env.production.local: production Firebase +
 *     VITE_FUNCTIONS_API_URL/VITE_API_BASE (the Partner app reads those two,
 *     NOT the Customer's VITE_API_BASE_URL/VITE_PAYMENTS_API_BASE_URL — see
 *     burgonomics-partner/src/core/config/env.ts and partnerFunctionsApi.ts).
 *   - Production native Firebase config for both Android and iOS apps.
 *   - Generated legal facts no longer report a release-blocking FSSAI item
 *     (the status line must read 0 facts missing and 0 release-blocking; a
 *     missing or unparseable LEGAL-FACTS-NEEDED.md is a failure, never a
 *     silent pass), UNLESS the release-blocking Part 2 token id is
 *     `fssai-per-outlet` and it is covered by an explicit owner risk
 *     acceptance in _config/owner-risk-acceptances.json that is at most 30
 *     days old, still valid through its Asia/Kolkata calendar day, scoped to
 *     functions-full-rollout and excluding store-submission. No other legal
 *     fact is waivable. Missing facts are never accepted, the accepted fact
 *     stays unverified, and the legal pages are not changed.
 *
 * The deploy swaps functions/.env for functions/.env.burgonomics-prod for the
 * duration of the firebase command and restores the previous file in finally.
 * It never deploys hosting or sends vendor email.
 */
import { accessSync, constants as fsConstants, copyFileSync, existsSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { isMainModule } from "./is-main.mjs";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const PRODUCTION_PROJECT = "burgonomics-prod";
export const PRODUCTION_API = "https://asia-south1-burgonomics-prod.cloudfunctions.net/api";
export const PRODUCTION_HEALTH = `${PRODUCTION_API}/health`;
const MOCKLIKE = /mock|example|placeholder|changeme|xxxx/i;
const MOCK_FLAGS = [
  "MOCK_PAYMENT_GATEWAY",
  "MOCK_PORTER_DISPATCH",
  "MOCK_PETPOOJA_POS",
  "MOCK_BORZO_DISPATCH",
  "MOCK_SHADOWFAX_DISPATCH",
];

/**
 * Owner risk acceptance for legal facts.
 *
 * A generated LEGAL-FACTS-NEEDED.md can print a release-blocking fact that is
 * still unverified (today: the per-outlet FSSAI licence). The owner may accept
 * that specific risk in writing for a limited time and scope, but only for the
 * full functions rollout: store submission must stay blocked and nothing here
 * may rewrite the legal facts or the legal pages. The record is a tracked file
 * so an acceptance is reviewable in git instead of living in chat.
 *
 * Only facts on OWNER_ACCEPTANCE_ALLOWED_FACT_IDS may be waived. Dates are
 * calendar dates compared on the Asia/Kolkata clock: an acceptance is valid
 * through the whole of its expiresAt IST day, must be at most
 * OWNER_ACCEPTANCE_MAX_AGE_DAYS old, and may span at most
 * OWNER_ACCEPTANCE_MAX_WINDOW_DAYS days.
 */
export const OWNER_RISK_ACCEPTANCES_PATH = "_config/owner-risk-acceptances.json";
export const OWNER_ACCEPTANCE_SCHEMA_VERSION = 1;
export const OWNER_ACCEPTANCE_SCOPE = "functions-full-rollout";
export const OWNER_ACCEPTANCE_EXCLUDED_SCOPE = "store-submission";
export const OWNER_ACCEPTANCE_MAX_AGE_DAYS = 30;
export const OWNER_ACCEPTANCE_MAX_WINDOW_DAYS = 90;
/**
 * The ONLY legal facts the owner may waive. Everything else must be supplied
 * and verified: a generic "accept any blocking fact" door would let an
 * acceptance silently cover a fact nobody actually assessed.
 */
export const OWNER_ACCEPTANCE_ALLOWED_FACT_IDS = Object.freeze(["fssai-per-outlet"]);
/** Calendar dates in the acceptance and the legal facts are IST dates. */
export const OWNER_ACCEPTANCE_TIME_ZONE = "Asia/Kolkata";
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Env prefixes firebase-tools (15.34.2) reserves for the Functions runtime.
 * An env file that assigns one of these is refused at deploy time, so the
 * preflight must reject it before an operator ever reaches the CLI.
 */
export const RESERVED_ENV_PREFIXES = Object.freeze(["X_GOOGLE_", "FIREBASE_", "EXT_", "KIT_"]);

/** The reserved prefix `key` starts with, or "" when it is a normal key. */
export function reservedEnvKeyPrefix(key) {
  return RESERVED_ENV_PREFIXES.find((prefix) => String(key).startsWith(prefix)) ?? "";
}

/** Problems for every reserved-prefix assignment in a parsed env object. */
export function reservedEnvKeyProblems(label, env) {
  const problems = [];
  for (const key of Object.keys(env ?? {})) {
    const prefix = reservedEnvKeyPrefix(key);
    if (!prefix) continue;
    problems.push(
      `${label} sets ${key}; firebase-tools reserves the ${prefix}* prefix and refuses to deploy an env file containing it (the Functions runtime supplies GCLOUD_PROJECT / FUNCTION_REGION itself)`,
    );
  }
  return problems;
}

/** Index of the first `quote` not escaped by a backslash, or -1. */
function closingQuoteIndex(text, quote) {
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== quote) continue;
    let backslashes = 0;
    for (let cursor = index - 1; cursor >= 0 && text[cursor] === "\\"; cursor -= 1) backslashes += 1;
    if (backslashes % 2 === 0) return index;
  }
  return -1;
}

/**
 * Parse a dotenv file the way firebase-tools/dotenv reads functions/.env:
 * `export KEY=value` is accepted, an unquoted value stops at the first `#`,
 * a quoted value keeps its `#` and may span lines, and blank/comment lines are
 * skipped. Unlike dotenv's permissive scan, a non-comment line that is not an
 * assignment is NOT silently ignored: when a `problems` array is supplied it
 * receives one entry per malformed line. The entry names only the line number
 * and the reason, never the line text (it may hold a secret).
 */
export function parseEnvText(text, problems = null) {
  const values = {};
  const lines = String(text ?? "").split(/\r?\n/);
  const report = (lineNumber, message) => {
    if (Array.isArray(problems)) problems.push(`line ${lineNumber}: ${message}`);
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (!line || line.startsWith("#")) continue;
    const assignment = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!assignment) {
      report(index + 1, "not a KEY=value assignment (dotenv would silently ignore it)");
      continue;
    }
    const key = assignment[1];
    const rawValue = assignment[2];
    const quote = rawValue[0];
    if (quote === "'" || quote === '"' || quote === "`") {
      const startLine = index + 1;
      let collected = rawValue.slice(1);
      let closing = closingQuoteIndex(collected, quote);
      while (closing === -1 && index + 1 < lines.length) {
        index += 1;
        collected += `\n${lines[index]}`;
        closing = closingQuoteIndex(collected, quote);
      }
      if (closing === -1) {
        report(startLine, `unterminated ${quote} value for ${key}`);
        continue;
      }
      const trailing = collected.slice(closing + 1).trim();
      if (trailing && !trailing.startsWith("#")) {
        report(startLine, `unexpected text after the closing quote of ${key}`);
      }
      let value = collected.slice(0, closing);
      // dotenv only expands escapes in double-quoted values.
      if (quote === '"') value = value.replace(/\\n/g, "\n").replace(/\\r/g, "\r");
      values[key] = value;
    } else {
      values[key] = rawValue.split("#")[0].trim();
    }
  }
  return values;
}

/**
 * Live courier hosts (functions/src/config/env.ts): a production profile that
 * names a vendor test/staging host would quote or book against the wrong
 * environment. The path is free-form (documented API version prefixes), so
 * only the hostname is pinned.
 */
export const LIVE_PROVIDER_HOSTS = Object.freeze({
  BORZO_BASE_URL: "robot-in.borzodelivery.com",
  SHADOWFAX_BASE_URL: "api.shadowfax.in",
});

/** Problems for courier base URLs that are not the production host. */
export function providerBaseUrlProblems(label, env) {
  const problems = [];
  for (const [name, liveHost] of Object.entries(LIVE_PROVIDER_HOSTS)) {
    const raw = String(env?.[name] ?? "").trim();
    if (!raw) continue;
    let url;
    try {
      url = new URL(raw);
    } catch {
      problems.push(`${label} ${name} must be a valid https URL`);
      continue;
    }
    if (url.protocol !== "https:") {
      problems.push(`${label} ${name} must use https (got ${url.protocol.replace(":", "")})`);
    } else if (url.hostname !== liveHost) {
      problems.push(
        `${label} ${name} points at ${url.hostname}; production must use the live courier host ${liveHost} (test/staging hosts book test or wrong riders)`,
      );
    } else {
      // Runtime base-URL guards refuse credentials, query/fragment markers
      // (including bare ?/#) and non-root paths (Borzo allows only its
      // /api/business/<version> prefix). Mirror them here so a misconfigured
      // base fails the preflight instead of 503ing every provider call later.
      const path = url.pathname.replace(/\/+$/, "");
      const borzoPathOk = path === "" || /^\/api\/business\/[\d.]+$/.test(path);
      if (url.username || url.password) {
        problems.push(`${label} ${name} must not contain userinfo`);
      } else if (url.search || url.hash || /[?#]/.test(raw)) {
        problems.push(`${label} ${name} must not contain a query string or fragment`);
      } else if (name === "SHADOWFAX_BASE_URL" && path !== "") {
        problems.push(`${label} ${name} must be the bare https origin (no path)`);
      } else if (name === "BORZO_BASE_URL" && !borzoPathOk) {
        problems.push(`${label} ${name} path must be empty or /api/business/<version>`);
      }
    }
  }
  return problems;
}

/** Minimum length for OTP_HMAC_SECRET (an HMAC-SHA256 key, e.g. 32 random bytes). */
export const OTP_HMAC_MIN_LENGTH = 32;

/** Problems for a non-empty OTP secret; an absent value is gated by the caller. */
export function otpSecretProblems(label, value) {
  const raw = String(value ?? "");
  if (/[\r\n]/.test(raw)) {
    return [`${label} must not contain newline or carriage-return characters`];
  }
  const secret = raw.trim();
  // Absent ("") is gated by the caller; a PRESENT value that is only
  // whitespace is not absent: the shell -z check passes, the runtime HMAC
  // helper then throws on every OTP.
  if (!secret) {
    return raw.length > 0
      ? [`${label} is whitespace-only; provide a real secret or leave it unset`]
      : [];
  }
  const problems = [];
  if (secret.length < OTP_HMAC_MIN_LENGTH) {
    problems.push(
      `${label} is too short (${secret.length} chars; need at least ${OTP_HMAC_MIN_LENGTH})`,
    );
  }
  if (MOCKLIKE.test(secret)) {
    problems.push(`${label} looks like a placeholder (mock/example/placeholder/changeme/xxxx)`);
  }
  return problems;
}

/**
 * The truthy spellings functions/src/config/env.ts parsePetpoojaEnabled accepts
 * (trimmed + lowercased), so the preflight and the deploy writer agree with the
 * runtime instead of rejecting "1"/"yes"/"on".
 */
export const TRUTHY_ENV_VALUES = Object.freeze(["true", "1", "yes", "on"]);

export function isTruthyEnv(value) {
  return TRUTHY_ENV_VALUES.includes(String(value ?? "").trim().toLowerCase());
}

function readText(file) {
  return existsSync(file) ? readFileSync(file, "utf8") : "";
}

/**
 * Validate PETPOOJA_WEBHOOK_TOKENS the way functions/src/config/env.ts does:
 * a non-empty JSON object of unique (after trim) restID -> non-empty string
 * tokens. Any failure makes the backend deny every callback with 401.
 */
function petpoojaWebhookTokenMapProblem(rawValue) {
  const tokens = (rawValue ?? "").trim();
  if (!tokens) return null;
  try {
    const parsed = JSON.parse(tokens);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "shape";
    const seen = new Set();
    for (const [restId, token] of Object.entries(parsed)) {
      const normalized = restId.trim();
      if (!normalized || typeof token !== "string" || !token.trim()) return "shape";
      if (seen.has(normalized)) return "duplicate";
      seen.add(normalized);
    }
  } catch {
    return "shape";
  }
  return null;
}

function checkServerEnv(problems, env) {
  problems.push(...reservedEnvKeyProblems("functions/.env.burgonomics-prod", env));
  if (!env.BURGONOMICS_ENV) {
    problems.push("functions/.env.burgonomics-prod is missing BURGONOMICS_ENV=production");
  } else if (env.BURGONOMICS_ENV !== "production") {
    problems.push(`functions/.env.burgonomics-prod BURGONOMICS_ENV must be production (got ${env.BURGONOMICS_ENV})`);
  }
  if ((env.PETPOOJA_ONLY ?? "").trim() === "true") {
    problems.push(
      "functions/.env.burgonomics-prod has PETPOOJA_ONLY=true; the full Customer/payments rollout requires PETPOOJA_ONLY=false or unset",
    );
  }
  for (const flag of MOCK_FLAGS) {
    if ((env[flag] ?? "").trim() === "true") {
      problems.push(`functions/.env.burgonomics-prod enables ${flag}=true in production`);
    }
  }
  if (isTruthyEnv(env.ALLOW_LEGACY_CLAIM_ADMIN)) {
    problems.push(
      "functions/.env.burgonomics-prod enables ALLOW_LEGACY_CLAIM_ADMIN; the one-time claim-only admin bootstrap must be unset in steady-state production (admins/{uid} is the sole role authority)",
    );
  }

  const keyId = (env.RAZORPAY_KEY_ID ?? "").trim();
  const keySecret = (env.RAZORPAY_KEY_SECRET ?? "").trim();
  const webhookSecret = (env.RAZORPAY_WEBHOOK_SECRET ?? "").trim();
  if (!/^rzp_live_[A-Za-z0-9]+$/.test(keyId) || MOCKLIKE.test(keyId)) {
    problems.push("functions/.env.burgonomics-prod RAZORPAY_KEY_ID must be a live rzp_live_* key");
  }
  if (keySecret.length < 8 || MOCKLIKE.test(keySecret)) {
    problems.push("functions/.env.burgonomics-prod RAZORPAY_KEY_SECRET is missing or looks like a placeholder");
  }
  if (webhookSecret.length < 8 || MOCKLIKE.test(webhookSecret)) {
    problems.push("functions/.env.burgonomics-prod RAZORPAY_WEBHOOK_SECRET is missing or looks like a placeholder");
  }
  const otpSecret = (env.OTP_HMAC_SECRET ?? "").trim();
  if (!otpSecret) {
    problems.push("functions/.env.burgonomics-prod OTP_HMAC_SECRET is missing or too short");
  } else {
    problems.push(...otpSecretProblems("functions/.env.burgonomics-prod OTP_HMAC_SECRET", otpSecret));
  }

  // Boot-fatal runtime contract (functions/src/config/runtimeGuard.ts): in
  // production a process without BRANCH_SECRETS_STRICT refuses to boot, because
  // a Petpooja outlet must never be bound from the legacy, formerly
  // staff-writable branches.petpoojaStoreId document. The CI deploy workflow
  // writes the flag unconditionally; a hand-built profile must carry it too.
  // runtimeGuard accepts the trimmed/lowercased spellings true|1.
  const branchSecretsStrict = (env.BRANCH_SECRETS_STRICT ?? "").trim().toLowerCase();
  if (branchSecretsStrict !== "true" && branchSecretsStrict !== "1") {
    problems.push(
      "functions/.env.burgonomics-prod BRANCH_SECRETS_STRICT must be true (or 1) in production; runtimeGuard refuses to boot otherwise. Run the branch-secrets backfill, confirm zero planned, then set it",
    );
  }

  if (!isTruthyEnv(env.PETPOOJA_ENABLED)) {
    problems.push(
      "functions/.env.burgonomics-prod PETPOOJA_ENABLED must be true for the live bridge (accepted: true/1/yes/on)",
    );
  }
  for (const name of ["PETPOOJA_APP_KEY", "PETPOOJA_APP_SECRET", "PETPOOJA_ACCESS_TOKEN", "PETPOOJA_WEBHOOK_SECRET"]) {
    if (!(env[name] ?? "").trim()) {
      problems.push(`functions/.env.burgonomics-prod ${name} is missing`);
    }
  }
  for (const name of ["PETPOOJA_MENU_URL", "PETPOOJA_ORDER_URL", "PETPOOJA_CANCEL_URL"]) {
    const value = (env[name] ?? "").trim();
    let host = "";
    try {
      const url = new URL(value);
      host = url.hostname;
      if (url.protocol !== "https:") problems.push(`functions/.env.burgonomics-prod ${name} must use https`);
    } catch {
      problems.push(`functions/.env.burgonomics-prod ${name} must be a valid live URL`);
    }
    if (host.includes("execute-api") || host.includes("amazonaws.com")) {
      problems.push(`functions/.env.burgonomics-prod ${name} still points at a staging/sandbox host`);
    }
  }

  problems.push(...providerBaseUrlProblems("functions/.env.burgonomics-prod", env));

  // Provider callback contracts (functions/src/config/env.ts
  // DISPATCH_WEBHOOK_SECRETS + shadowfaxAdapter.isEligible): an enabled,
  // keyed provider must carry its webhook secret or the deployed revision
  // refuses boot; Shadowfax additionally needs the merchant client code plus
  // the contract + production HMAC confirmations (static shared-header
  // callbacks are refused in declared production).
  const borzoEnabled = env.BORZO_ENABLED !== "false";
  if (borzoEnabled && (env.BORZO_API_KEY ?? "").trim()) {
    if (!(env.BORZO_WEBHOOK_SECRET ?? "").trim()) {
      problems.push(
        "functions/.env.burgonomics-prod BORZO_ENABLED is on with BORZO_API_KEY set but BORZO_WEBHOOK_SECRET is missing (keyed provider boot refuses without its callback secret)",
      );
    }
  }
  const shadowfaxEnabled = env.SHADOWFAX_ENABLED !== "false";
  if (shadowfaxEnabled && (env.SHADOWFAX_API_KEY ?? "").trim()) {
    for (const [name, label] of [
      ["SHADOWFAX_WEBHOOK_SECRET", "callback secret is missing (keyed provider boot refuses without it)"],
      ["SHADOWFAX_CLIENT_CODE", "merchant client code is missing"],
    ]) {
      if (!(env[name] ?? "").trim()) {
        problems.push(`functions/.env.burgonomics-prod ${name} is missing: ${label}`);
      }
    }
    if ((env.SHADOWFAX_CONTRACT_VERIFIED ?? "") !== "true") {
      problems.push(
        "functions/.env.burgonomics-prod SHADOWFAX_CONTRACT_VERIFIED must be true before enabling keyed Shadowfax",
      );
    }
    if ((env.SHADOWFAX_HMAC_CONFIRMED ?? "") !== "true") {
      problems.push(
        "functions/.env.burgonomics-prod SHADOWFAX_HMAC_CONFIRMED must be true before enabling Shadowfax in production: the static shared-header callback fallback is refused in production, so raw-body HMAC-SHA256 must be confirmed",
      );
    }
  }

  // env.ts parsePetpoojaWebhookTokens: a malformed or duplicate map makes the
  // auth gate deny every Petpooja callback (401) instead of falling back to the
  // global token. Validate the shape here without ever printing values.
  const rawWebhookTokens = (env.PETPOOJA_WEBHOOK_TOKENS ?? "").trim();
  if (rawWebhookTokens) {
    const tokenMapProblem = petpoojaWebhookTokenMapProblem(rawWebhookTokens);
    if (tokenMapProblem) {
      problems.push(
        "functions/.env.burgonomics-prod PETPOOJA_WEBHOOK_TOKENS is not a valid JSON object of non-empty unique restID -> token entries (malformed/duplicate map denies every callback)",
      );
    }
  }

  // PETPOOJA_CALLBACK_URL, when set, must be the production webhook itself;
  // a stale staging/wrong path makes Petpooja deliver callbacks elsewhere.
  const callbackUrl = (env.PETPOOJA_CALLBACK_URL ?? "").trim();
  if (callbackUrl) {
    let callbackOk = false;
    try {
      const parsed = new URL(callbackUrl);
      callbackOk =
        parsed.protocol === "https:" &&
        parsed.hostname === "asia-south1-burgonomics-prod.cloudfunctions.net" &&
        parsed.pathname === "/api/petpooja/webhook" &&
        !parsed.username &&
        !parsed.password &&
        !parsed.search &&
        !parsed.hash &&
        !/[?#]/.test(callbackUrl);
    } catch {
      callbackOk = false;
    }
    if (!callbackOk) {
      problems.push(
        "functions/.env.burgonomics-prod PETPOOJA_CALLBACK_URL must be https://asia-south1-burgonomics-prod.cloudfunctions.net/api/petpooja/webhook",
      );
    }
  }

  // functions/src/config/env.ts enables the outbound stock push only on the
  // EXACT string "true" (`process.env.PETPOOJA_STOCK_PUSH_ENABLED === "true"`,
  // no trim and no case folding): "1"/"TRUE" leave the push DISABLED at
  // runtime, so the preflight must not demand a URL for them either. Unlike
  // BRANCH_SECRETS_STRICT above, runtimeGuard does not accept 1 here.
  // By default the push is vendor-managed and an empty PETPOOJA_STOCK_URL is a
  // valid configuration. An enabled push must carry a live https URL under the
  // same dev-host checks as the other Petpooja endpoints, or the deployed
  // function refuses its boot instead of failing per toggle.
  const stockPush = env.PETPOOJA_STOCK_PUSH_ENABLED ?? "";
  if (stockPush === "true") {
    const stockUrl = (env.PETPOOJA_STOCK_URL ?? "").trim();
    if (!stockUrl) {
      problems.push(
        "functions/.env.burgonomics-prod PETPOOJA_STOCK_PUSH_ENABLED is enabled but PETPOOJA_STOCK_URL is missing",
      );
    } else {
      let stockHost = "";
      try {
        const url = new URL(stockUrl);
        stockHost = url.hostname;
        if (url.protocol !== "https:") {
          problems.push("functions/.env.burgonomics-prod PETPOOJA_STOCK_URL must use https");
        }
      } catch {
        problems.push("functions/.env.burgonomics-prod PETPOOJA_STOCK_URL must be a valid live URL");
      }
      if (stockHost.includes("execute-api") || stockHost.includes("amazonaws.com")) {
        problems.push("functions/.env.burgonomics-prod PETPOOJA_STOCK_URL still points at a staging/sandbox host");
      }
    }
  }
}

/**
 * CI deploy-env gate for the Petpooja secrets the production writer is about
 * to place in functions/.env. The workflow previously proved presence only; a
 * typo'd host, wrong callback path, truncated JSON map (an unquoted `#` makes
 * dotenv drop everything after it), or non-https value would ship a "successful"
 * deploy whose callbacks 401 / go to the wrong host. Values are never printed.
 */
export function petpoojaEnvGateProblems(env, label = "deploy env", options = {}) {
  const allowNonProdHosts = options.allowNonProdHosts === true;
  const problems = [];
  const checkUrl = (name, { required }) => {
    const value = (env[name] ?? "").trim();
    if (!value) {
      if (required) problems.push(`${label} ${name} is missing (Petpooja is enabled)`);
      return;
    }
    if (/[\r\n#]/.test(value)) {
      problems.push(`${label} ${name} contains a newline or # that would truncate the dotenv value`);
      return;
    }
    let parsed;
    try {
      parsed = new URL(value);
    } catch {
      problems.push(`${label} ${name} must be a valid URL`);
      return;
    }
    if (parsed.protocol !== "https:") problems.push(`${label} ${name} must use https`);
    if (parsed.username || parsed.password) {
      problems.push(`${label} ${name} must not contain URL credentials`);
    }
    if (
      !allowNonProdHosts &&
      (parsed.hostname.includes("execute-api") ||
        parsed.hostname.includes("amazonaws.com"))
    ) {
      problems.push(`${label} ${name} still points at a staging/sandbox host`);
    }
  };
  for (const name of ["PETPOOJA_MENU_URL", "PETPOOJA_ORDER_URL", "PETPOOJA_CANCEL_URL"]) {
    checkUrl(name, { required: true });
  }
  const stockPush = (env.PETPOOJA_STOCK_PUSH_ENABLED ?? "").trim().toLowerCase();
  const stockPushEnabled = ["true", "1", "yes", "on"].includes(stockPush);
  checkUrl("PETPOOJA_STOCK_URL", { required: stockPushEnabled });

  const callback = (env.PETPOOJA_CALLBACK_URL ?? "").trim();
  const expectedCallbackHost = allowNonProdHosts
    ? "asia-south1-burgonomics-7faa8.cloudfunctions.net"
    : "asia-south1-burgonomics-prod.cloudfunctions.net";
  if (callback) {
    let ok = false;
    try {
      const parsed = new URL(callback);
      ok =
        parsed.protocol === "https:" &&
        parsed.hostname === expectedCallbackHost &&
        parsed.pathname === "/api/petpooja/webhook" &&
        !parsed.username &&
        !parsed.password &&
        !parsed.search &&
        !parsed.hash &&
        !/[?#]/.test(callback);
    } catch {
      ok = false;
    }
    if (!ok) {
      problems.push(
        `${label} PETPOOJA_CALLBACK_URL must be https://${expectedCallbackHost}/api/petpooja/webhook`,
      );
    }
  }

  const tokens = (env.PETPOOJA_WEBHOOK_TOKENS ?? "").trim();
  if (tokens) {
    if (/[\r\n#]/.test(tokens)) {
      problems.push(
        `${label} PETPOOJA_WEBHOOK_TOKENS contains a newline or # that would truncate the dotenv value`,
      );
    } else if (petpoojaWebhookTokenMapProblem(tokens)) {
      problems.push(
        `${label} PETPOOJA_WEBHOOK_TOKENS is not a valid JSON object of non-empty unique restID -> token entries`,
      );
    }
  }
  return problems;
}

function checkClientBase(problems, label, env) {
  if (env.VITE_APP_ENV !== "production") {
    problems.push(`${label} VITE_APP_ENV must be production`);
  }
  if (env.VITE_FIREBASE_PROJECT_ID !== PRODUCTION_PROJECT) {
    problems.push(`${label} VITE_FIREBASE_PROJECT_ID must be ${PRODUCTION_PROJECT}`);
  }
  // The Firebase web values are required in production and must belong to the
  // production project (a staging authDomain/storageBucket/sender/App ID under
  // the right project id silently directs auth/uploads/FCM at the wrong
  // project; missing values fail the app's own config validation at boot).
  const expectedFirebase = {
    VITE_FIREBASE_AUTH_DOMAIN: [
      `${PRODUCTION_PROJECT}.firebaseapp.com`,
      `${PRODUCTION_PROJECT}.web.app`,
    ],
    VITE_FIREBASE_STORAGE_BUCKET: [
      `${PRODUCTION_PROJECT}.firebasestorage.app`,
      `${PRODUCTION_PROJECT}.appspot.com`,
    ],
  };
  for (const [key, allowed] of Object.entries(expectedFirebase)) {
    const value = String(env[key] ?? "").trim();
    if (!value || !allowed.includes(value)) {
      problems.push(`${label} ${key} must be ${allowed.join(" or ")}`);
    }
  }
  const expectedSender = "411634422858";
  const sender = String(env.VITE_FIREBASE_MESSAGING_SENDER_ID ?? "").trim();
  if (sender !== expectedSender) {
    problems.push(
      `${label} VITE_FIREBASE_MESSAGING_SENDER_ID must be ${expectedSender} (the production project number)`,
    );
  }
  const appId = String(env.VITE_FIREBASE_APP_ID ?? "").trim();
  if (!new RegExp(`^1:${expectedSender}:web:[0-9a-fA-F]+$`).test(appId)) {
    problems.push(
      `${label} VITE_FIREBASE_APP_ID must match 1:${expectedSender}:web:<hex> (the production web app)`,
    );
  }
  const apiKey = String(env.VITE_FIREBASE_API_KEY ?? "").trim();
  if (!/^AIza[0-9A-Za-z_-]{35}$/.test(apiKey) || MOCKLIKE.test(apiKey)) {
    problems.push(
      `${label} VITE_FIREBASE_API_KEY must be a real Firebase web API key (AIza...), not missing/empty/a placeholder`,
    );
  }
}

/**
 * True when `value` is an https URL on the production Cloud Functions host
 * whose path ends at the API root. Callers append their own paths
 * (`adminRatingsService` builds `${baseUrl}/admin/ratings`), so a base that
 * already carries a path would silently request `/api/admin/admin/ratings`.
 */
function isProductionApiBase(value) {
  const trimmed = (value ?? "").trim();
  if (!trimmed) return false;
  try {
    const url = new URL(trimmed);
    const path = url.pathname.replace(/\/+$/, "");
    return url.protocol === "https:" && url.hostname === new URL(PRODUCTION_API).hostname && path === "/api";
  } catch {
    return false;
  }
}

/**
 * Customer app contract (burgonomics-foundation-core/src/core/config/env.ts):
 * reads VITE_API_BASE_URL (canonical) with VITE_API_URL as a legacy alias, plus
 * VITE_PAYMENTS_API_BASE_URL for the payments surface.
 */
function checkCustomerEnv(problems, label, env) {
  checkClientBase(problems, label, env);
  if ((env.VITE_API_BASE_URL ?? "").trim() !== PRODUCTION_API) {
    problems.push(`${label} VITE_API_BASE_URL must be ${PRODUCTION_API}`);
  }
  if ((env.VITE_PAYMENTS_API_BASE_URL ?? "").trim() !== `${PRODUCTION_API}/payments`) {
    problems.push(`${label} VITE_PAYMENTS_API_BASE_URL must be ${PRODUCTION_API}/payments`);
  }
  // The legacy alias still works at runtime, so a stale one silently wins over
  // nothing while the canonical var looks correct. Reject a divergent alias.
  const staleAlias = (env.VITE_API_URL ?? "").trim();
  if (staleAlias && staleAlias !== PRODUCTION_API) {
    problems.push(
      `${label} VITE_API_URL (legacy alias) must be unset or ${PRODUCTION_API} when present (got a divergent value)`,
    );
  }
  const keyId = (env.VITE_RAZORPAY_KEY_ID ?? "").trim();
  if (!/^rzp_live_[A-Za-z0-9]+$/.test(keyId) || MOCKLIKE.test(keyId)) {
    problems.push(`${label} VITE_RAZORPAY_KEY_ID must be a live rzp_live_* publishable key`);
  }
}

/**
 * Partner app contract (burgonomics-partner/src/core/config/env.ts:97/121 uses
 * VITE_API_BASE; src/services/partnerFunctionsApi.ts:525 uses
 * VITE_FUNCTIONS_API_URL). Checking the Customer variables here was a false
 * gate: a partner env could name a staging backend in the variables the app
 * actually reads and still pass. VITE_API_BASE is mandatory because
 * requireConfiguredEnv throws in a production build when it is missing.
 */
function checkPartnerEnv(problems, label, env) {
  checkClientBase(problems, label, env);
  if ((env.VITE_FUNCTIONS_API_URL ?? "").trim() !== PRODUCTION_API) {
    problems.push(`${label} VITE_FUNCTIONS_API_URL must be ${PRODUCTION_API}`);
  }
  const apiBase = (env.VITE_API_BASE ?? "").trim();
  if (!apiBase) {
    problems.push(
      `${label} VITE_API_BASE is missing (Partner production builds fail closed without it; expected ${PRODUCTION_API})`,
    );
  } else if (!isProductionApiBase(apiBase)) {
    problems.push(
      `${label} VITE_API_BASE must be the https ${PRODUCTION_PROJECT} Cloud Functions API root (${PRODUCTION_API}) with no extra path — Partner code appends paths like /admin/ratings to it`,
    );
  }
}


function checkNativeConfigs(problems, root) {
  const apps = [
    {
      label: "Customer Android",
      file: path.join(root, "burgonomics-foundation-core/android/app/google-services.json"),
      packageName: "com.burgonomics",
    },
    {
      label: "Partner Android",
      file: path.join(root, "burgonomics-partner/android/app/google-services.json"),
      packageName: "com.burgonomics.partner",
    },
  ];
  for (const app of apps) {
    if (!existsSync(app.file)) {
      problems.push(`${app.label} native Firebase config missing: ${path.relative(root, app.file)}`);
      continue;
    }
    try {
      const parsed = JSON.parse(readFileSync(app.file, "utf8"));
      if (parsed?.project_info?.project_id !== PRODUCTION_PROJECT) {
        problems.push(
          `${app.label} google-services.json points at ${parsed?.project_info?.project_id ?? "(unknown)"}, not ${PRODUCTION_PROJECT}`,
        );
      }
      if (!Array.isArray(parsed?.client) || !parsed.client.some((c) => c?.client_info?.android_client_info?.package_name === app.packageName)) {
        problems.push(`${app.label} google-services.json has no client for ${app.packageName}`);
      }
    } catch {
      problems.push(`${app.label} google-services.json is not valid JSON`);
    }
  }

  const plists = [
    {
      label: "Customer iOS",
      file: path.join(root, "burgonomics-foundation-core/ios/App/App/GoogleService-Info.plist"),
      bundleId: "com.burgonomics",
    },
    {
      label: "Partner iOS",
      file: path.join(root, "burgonomics-partner/ios/App/App/GoogleService-Info.plist"),
      bundleId: "com.burgonomics.partner",
    },
  ];
  for (const app of plists) {
    if (!existsSync(app.file)) {
      problems.push(`${app.label} native Firebase config missing: ${path.relative(root, app.file)}`);
      continue;
    }
    const plist = readFileSync(app.file, "utf8");
    const bundle = plist.match(/<key>BUNDLE_ID<\/key>\s*<string>([^<]+)<\/string>/)?.[1];
    const project = plist.match(/<key>PROJECT_ID<\/key>\s*<string>([^<]+)<\/string>/)?.[1];
    if (bundle !== app.bundleId) {
      problems.push(`${app.label} plist bundle id is ${bundle ?? "(missing)"}, expected ${app.bundleId}`);
    }
    if (project !== PRODUCTION_PROJECT) {
      problems.push(`${app.label} plist project id is ${project ?? "(missing)"}, expected ${PRODUCTION_PROJECT}`);
    }
  }
}

/**
 * Strict ISO calendar date (YYYY-MM-DD) at UTC midnight, or null. The
 * round-trip check rejects shapes like 2026-02-30 that Date would roll over.
 */
function parseIsoDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 10) === value ? date : null;
}

/**
 * The Asia/Kolkata calendar date of `now`, returned as a UTC-midnight Date so
 * it can be compared with parseIsoDate values by day.
 *
 * The acceptance record carries calendar dates, not instants. Comparing them
 * with the UTC date made an acceptance dated today look expired (or
 * future-dated) around midnight IST, when UTC is still on the previous day.
 * IST has no DST, so the fixed +05:30 fallback is exact; Intl is used when the
 * runtime has a timezone database.
 */
export function istCalendarDate(now = new Date()) {
  const instant = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: OWNER_ACCEPTANCE_TIME_ZONE,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(instant);
    const part = (type) => Number(parts.find((entry) => entry.type === type)?.value);
    const [year, month, day] = [part("year"), part("month"), part("day")];
    if (Number.isInteger(year) && Number.isInteger(month) && Number.isInteger(day)) {
      return new Date(Date.UTC(year, month - 1, day));
    }
  } catch {
    // Fall through to the fixed IST offset.
  }
  const shifted = new Date(instant.getTime() + (5 * 60 + 30) * 60 * 1000);
  return new Date(Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()));
}

/**
 * Part 2 sections of the generated legal-facts file: each `### C…` block with
 * its Token id and Release impact. Free-text matching was how a file with two
 * blocking facts passed a gate that only looked for "1", so the gate reads the
 * same structured lines the generator writes.
 */
export function parseLegalFactSections(legalFacts) {
  const part2 = String(legalFacts ?? "").split(/^## Part 2\b.*$/m)[1] ?? "";
  const sections = [];
  for (const block of part2.split(/^### /m).slice(1)) {
    const heading = block.split(/\r?\n/, 1)[0].trim();
    const tokenId = /\*\*Token id:\*\*\s*`([^`]+)`/.exec(block)?.[1]?.trim() ?? "";
    const impact = /\*\*Release impact:\*\*\s*([^\r\n]+)/.exec(block)?.[1]?.trim() ?? "";
    sections.push({ heading, tokenId, impact });
  }
  return sections;
}

/**
 * Part 1 sections of the generated legal-facts file: each `### M{n}.` block is
 * one fact with no printed value. The status line's "N facts missing" counter
 * must equal this count, or the owner-facing counter and the actual list have
 * drifted and the gate cannot be trusted.
 */
export function parseLegalFactMissingSections(legalFacts) {
  const part1 = String(legalFacts ?? "").split(/^## Part 1\b.*$/m)[1] ?? "";
  // Stop at the next `## ` heading (Part 2 / the worker notes).
  const body = part1.split(/^## /m)[0];
  return [...body.matchAll(/^### (M\d+)\b/gm)].map((match) => match[1]);
}

/** True only for a Release impact that blocks; operational notes do not. */
export function isBlockingImpact(impact) {
  const text = String(impact ?? "").replace(/\*/g, "");
  if (/not\s+(?:a\s+)?release[\s-]?blocker/i.test(text)) return false;
  return /\bblocks?\b/i.test(text) || /release[\s-]blocking/i.test(text);
}

function acceptanceLabel(acceptance) {
  const factId = typeof acceptance?.factId === "string" && acceptance.factId.trim() ? acceptance.factId.trim() : "(unknown fact)";
  return `owner risk acceptance for ${factId}`;
}

/**
 * Validate one acceptance against the blocking token ids of Part 2 and `now`.
 * Any problem makes the acceptance unusable; a clean one yields exactly one
 * warning that names the accepted risk. A fact that is no longer blocking
 * makes its acceptance stale: it must be removed, not silently retained.
 */
export function validateOwnerAcceptance(acceptance, { now = new Date(), blockingIds = null } = {}) {
  const problems = [];
  const warnings = [];
  if (!acceptance || typeof acceptance !== "object" || Array.isArray(acceptance)) {
    return { problems: ["owner risk acceptance entry is not an object"], warnings };
  }
  const label = acceptanceLabel(acceptance);
  const factId = typeof acceptance.factId === "string" ? acceptance.factId.trim() : "";
  if (!factId) {
    problems.push(`${label}: factId is missing`);
  } else {
    if (!OWNER_ACCEPTANCE_ALLOWED_FACT_IDS.includes(factId)) {
      problems.push(
        `${label}: "${factId}" is not an owner-waivable fact; only ${OWNER_ACCEPTANCE_ALLOWED_FACT_IDS.map((id) => `"${id}"`).join(", ")} may be accepted, every other fact must be supplied and verified`,
      );
    }
    // blockingIds is null when the generated legal facts are not available
    // (a CI checkout without the app repo): staleness cannot be judged then,
    // so it is skipped rather than guessed.
    if (Array.isArray(blockingIds) && !blockingIds.includes(factId)) {
      problems.push(
        `${label} is stale: "${factId}" is not a current release-blocking fact in LEGAL-FACTS-NEEDED.md Part 2; remove it from ${OWNER_RISK_ACCEPTANCES_PATH} or re-justify it when the fact blocks again`,
      );
    }
  }

  const acceptedBy = typeof acceptance.acceptedBy === "string" ? acceptance.acceptedBy.trim() : "";
  if (!acceptedBy) problems.push(`${label}: acceptedBy is missing (it must name the owner who accepted the risk)`);
  const ownerInstruction = typeof acceptance.ownerInstruction === "string" ? acceptance.ownerInstruction.trim() : "";
  if (!ownerInstruction) {
    problems.push(`${label}: ownerInstruction is missing (quote the owner's instruction and its date)`);
  }
  const reason = typeof acceptance.reason === "string" ? acceptance.reason.trim() : "";
  if (!reason) {
    problems.push(`${label}: reason is missing (record why the owner accepted this risk)`);
  }
  const consequences = acceptance.acknowledgedConsequences;
  if (!Array.isArray(consequences) || consequences.length === 0) {
    problems.push(`${label}: acknowledgedConsequences must be a non-empty array of strings`);
  } else if (consequences.some((entry) => typeof entry !== "string" || !entry.trim())) {
    problems.push(`${label}: acknowledgedConsequences must contain only non-empty strings`);
  }

  const acceptedAt = parseIsoDate(acceptance.acceptedAt);
  const expiresAt = parseIsoDate(acceptance.expiresAt);
  if (!acceptedAt) problems.push(`${label}: acceptedAt must be a valid ISO date (YYYY-MM-DD)`);
  if (!expiresAt) problems.push(`${label}: expiresAt must be a valid ISO date (YYYY-MM-DD)`);
  if (acceptedAt && expiresAt) {
    if (expiresAt.getTime() <= acceptedAt.getTime()) {
      problems.push(`${label}: expiresAt must be after acceptedAt`);
    } else if (expiresAt.getTime() - acceptedAt.getTime() > OWNER_ACCEPTANCE_MAX_WINDOW_DAYS * DAY_MS) {
      problems.push(
        `${label}: the acceptance window exceeds ${OWNER_ACCEPTANCE_MAX_WINDOW_DAYS} days (${acceptance.acceptedAt} to ${acceptance.expiresAt})`,
      );
    }
  }
  // The record carries calendar dates, so compare on the Asia/Kolkata
  // calendar: an acceptance dated today is not "in the future" just because
  // UTC is still on yesterday, and expiresAt stays valid through its whole IST
  // day. acceptedAt exactly MAX_AGE days old is still accepted; one day older
  // is not.
  const today = istCalendarDate(now);
  if (acceptedAt) {
    if (acceptedAt.getTime() > today.getTime()) {
      problems.push(`${label}: acceptedAt ${acceptance.acceptedAt} is in the future (Asia/Kolkata)`);
    } else if (today.getTime() - acceptedAt.getTime() > OWNER_ACCEPTANCE_MAX_AGE_DAYS * DAY_MS) {
      problems.push(
        `${label}: acceptedAt ${acceptance.acceptedAt} is older than ${OWNER_ACCEPTANCE_MAX_AGE_DAYS} days; re-confirm it with the owner`,
      );
    }
  }
  if (expiresAt && expiresAt.getTime() < today.getTime()) {
    problems.push(`${label}: expired on ${acceptance.expiresAt} (the last valid IST day); the risk is no longer accepted`);
  }

  const scope = Array.isArray(acceptance.scope) ? acceptance.scope : [];
  if (!scope.includes(OWNER_ACCEPTANCE_SCOPE)) {
    problems.push(`${label}: scope must include "${OWNER_ACCEPTANCE_SCOPE}"`);
  }
  const excludedScopes = Array.isArray(acceptance.excludedScopes) ? acceptance.excludedScopes : [];
  if (!excludedScopes.includes(OWNER_ACCEPTANCE_EXCLUDED_SCOPE)) {
    problems.push(`${label}: excludedScopes must include "${OWNER_ACCEPTANCE_EXCLUDED_SCOPE}" (store submission stays blocked)`);
  }
  // An acceptance that both includes and excludes the same scope is
  // self-contradictory: the exclusion would silently mean nothing.
  const contradictory = [...new Set(scope.filter((entry) => excludedScopes.includes(entry)))];
  if (contradictory.length > 0) {
    problems.push(
      `${label}: scope and excludedScopes both contain ${contradictory.map((entry) => `"${entry}"`).join(", ")}; an acceptance cannot include a scope it excludes`,
    );
  }

  if (problems.length === 0) {
    warnings.push(
      `::warning::OWNER-ACCEPTED LEGAL RISK: ${factId} is release-blocking but accepted by ${acceptedBy} for ${scope.join(", ")} through ${acceptance.expiresAt} (Asia/Kolkata); excluded: ${excludedScopes.join(", ")}. The fact remains unverified and the legal pages are unchanged.`,
    );
  }
  return { problems, warnings };
}

/**
 * The legal-facts gate. Missing facts are always fatal. A release-blocking
 * fact is fatal unless every blocking token id in Part 2 has a valid owner
 * acceptance. The acceptances file must parse when it exists, and an
 * acceptance for a fact that stopped blocking fails the gate until removed.
 */
function checkLegalFacts(problems, warnings, root, legalFacts, now) {
  // The generator prints exactly one status line:
  //   Status today: N facts missing, M facts unverified (K release-blocking).
  // Both counters are parsed; an unparseable file fails closed.
  const status = /Status today:\s*(\d+)\s+facts? missing,\s*(\d+)\s+facts? unverified\s*\((\d+)\s+release-blocking\)/i.exec(
    legalFacts,
  );
  if (!status) {
    problems.push(
      "burgonomics-foundation-core/LEGAL-FACTS-NEEDED.md has no 'Status today: N facts missing, M facts unverified (K release-blocking)' line — the FSSAI/legal gate cannot be proven, so the rollout is blocked",
    );
    return;
  }
  const missing = Number(status[1]);
  const blocking = Number(status[3]);
  if (missing > 0) {
    // Never waivable: a missing fact has no printed value at all.
    problems.push(
      `Legal facts still report ${missing} missing fact(s); every fact must be supplied before the full rollout`,
    );
  }
  // The status counter is not trusted on its own: cross-check it against the
  // actual Part 1 `### M…` sections the generator wrote.
  const missingSections = parseLegalFactMissingSections(legalFacts);
  if (missingSections.length !== missing) {
    problems.push(
      `Legal facts report ${missing} missing fact(s) but Part 1 lists ${missingSections.length} ### M… section(s); the counter and the list disagree, so the legal gate cannot be trusted`,
    );
  }

  const sections = parseLegalFactSections(legalFacts);
  const blockingSections = sections.filter((section) => isBlockingImpact(section.impact));
  for (const section of blockingSections) {
    if (!section.tokenId) {
      problems.push(
        `Legal facts Part 2 lists a release-blocking fact ("${section.heading || "untitled"}") without a Token id; an owner acceptance cannot be matched to it`,
      );
    }
  }
  // Count the raw token ids, not a unique Set: two blocking sections that
  // repeat one id must not look like one fact. The unique list is kept only
  // for matching acceptances.
  const blockingTokenIds = blockingSections.map((section) => section.tokenId).filter(Boolean);
  const blockingIds = [...new Set(blockingTokenIds)];
  if (blockingTokenIds.length !== blocking) {
    problems.push(
      `Legal facts report ${blocking} release-blocking fact(s) but Part 2 lists ${blockingTokenIds.length} blocking token id(s) (${blockingIds.length} distinct); the owner risk acceptance cannot be matched to every blocking fact`,
    );
  }
  const duplicateBlockingIds = [...new Set(blockingTokenIds.filter((id, index) => blockingTokenIds.indexOf(id) !== index))];
  if (duplicateBlockingIds.length > 0) {
    problems.push(
      `Legal facts Part 2 lists duplicate release-blocking token id(s): ${duplicateBlockingIds.join(", ")}; each blocking fact must have a distinct token id before an owner acceptance can be matched`,
    );
  }

  const acceptancesPath = path.join(root, OWNER_RISK_ACCEPTANCES_PATH);
  if (!existsSync(acceptancesPath)) {
    if (blocking > 0 || blockingIds.length > 0) {
      problems.push(
        `${OWNER_RISK_ACCEPTANCES_PATH} is missing; every release-blocking legal fact needs an explicit owner risk acceptance (none is assumed)`,
      );
    }
    return;
  }

  let record;
  try {
    record = JSON.parse(readText(acceptancesPath));
  } catch {
    problems.push(`${OWNER_RISK_ACCEPTANCES_PATH} is not valid JSON; the owner risk acceptance file must parse or the rollout stays blocked`);
    return;
  }
  if (record?.schemaVersion !== OWNER_ACCEPTANCE_SCHEMA_VERSION) {
    problems.push(`${OWNER_RISK_ACCEPTANCES_PATH} schemaVersion must be ${OWNER_ACCEPTANCE_SCHEMA_VERSION}`);
  }
  if (!Array.isArray(record?.acceptances)) {
    problems.push(`${OWNER_RISK_ACCEPTANCES_PATH} must contain an acceptances array`);
    return;
  }

  const acceptedIds = new Set();
  for (const acceptance of record.acceptances) {
    const result = validateOwnerAcceptance(acceptance, { now, blockingIds });
    problems.push(...result.problems);
    warnings.push(...result.warnings);
    if (result.problems.length === 0) acceptedIds.add(acceptance.factId.trim());
  }
  for (const factId of blockingIds) {
    if (!acceptedIds.has(factId)) {
      problems.push(
        `Legal fact "${factId}" is release-blocking and has no valid owner risk acceptance in ${OWNER_RISK_ACCEPTANCES_PATH} (supply and verify the fact, or record an explicit, scoped, unexpired acceptance)`,
      );
    }
  }
}

/**
 * Owner risk acceptance check for CI (`--check-legal`): validates the tracked
 * acceptance record without needing the local production profile files. When
 * the generated legal facts are checked out, each acceptance is also matched
 * against the release-blocking token ids it reports; in a CI checkout without
 * the app repo, staleness cannot be judged and is skipped, but an expired,
 * future-dated, over-age, malformed or out-of-scope acceptance still fails.
 */
export function auditOwnerAcceptances(root = REPO_ROOT, options = {}) {
  const now = options.now instanceof Date && !Number.isNaN(options.now.getTime()) ? options.now : new Date();
  const problems = [];
  const warnings = [];
  const acceptancesPath = path.join(root, OWNER_RISK_ACCEPTANCES_PATH);
  if (!existsSync(acceptancesPath)) {
    problems.push(
      `${OWNER_RISK_ACCEPTANCES_PATH} is missing; an owner risk acceptance cannot be proven current (restore it, or retire --check-legal deliberately)`,
    );
    return { ok: false, problems, warnings };
  }
  let record;
  try {
    record = JSON.parse(readText(acceptancesPath));
  } catch {
    problems.push(`${OWNER_RISK_ACCEPTANCES_PATH} is not valid JSON; the owner risk acceptance file must parse`);
    return { ok: false, problems, warnings };
  }
  if (record?.schemaVersion !== OWNER_ACCEPTANCE_SCHEMA_VERSION) {
    problems.push(`${OWNER_RISK_ACCEPTANCES_PATH} schemaVersion must be ${OWNER_ACCEPTANCE_SCHEMA_VERSION}`);
  }
  if (!Array.isArray(record?.acceptances)) {
    problems.push(`${OWNER_RISK_ACCEPTANCES_PATH} must contain an acceptances array`);
    return { ok: false, problems, warnings };
  }
  const legalFactsPath = path.join(root, "burgonomics-foundation-core/LEGAL-FACTS-NEEDED.md");
  let blockingIds = null;
  if (existsSync(legalFactsPath)) {
    blockingIds = [
      ...new Set(
        parseLegalFactSections(readText(legalFactsPath))
          .filter((section) => isBlockingImpact(section.impact))
          .map((section) => section.tokenId)
          .filter(Boolean),
      ),
    ];
  }
  const acceptedIds = new Set();
  for (const acceptance of record.acceptances) {
    const result = validateOwnerAcceptance(acceptance, { now, blockingIds });
    problems.push(...result.problems);
    warnings.push(...result.warnings);
    if (result.problems.length === 0 && typeof acceptance?.factId === "string") {
      acceptedIds.add(acceptance.factId.trim());
    }
  }
  // A blocking fact with no acceptance at all is the "blocking missing" case:
  // only judgeable when the legal facts are present.
  if (Array.isArray(blockingIds)) {
    for (const factId of blockingIds) {
      if (!acceptedIds.has(factId)) {
        problems.push(
          `Legal fact "${factId}" is release-blocking and has no valid owner risk acceptance in ${OWNER_RISK_ACCEPTANCES_PATH} (supply and verify the fact, or record an explicit, scoped, unexpired acceptance)`,
        );
      }
    }
  }
  return { ok: problems.length === 0, problems, warnings };
}

/**
 * Read one env file, turning every dotenv parse problem into a labelled
 * preflight problem. A missing file yields {} (the caller decides whether that
 * is fatal).
 */
function readEnvFile(problems, label, file) {
  if (!existsSync(file)) return {};
  const parseProblems = [];
  const values = parseEnvText(readText(file), parseProblems);
  for (const problem of parseProblems) problems.push(`${label}: ${problem}`);
  return values;
}

export function auditProductionRollout(root = REPO_ROOT, options = {}) {
  const now = options.now instanceof Date && !Number.isNaN(options.now.getTime()) ? options.now : new Date();
  const problems = [];
  const warnings = [];
  const serverEnvPath = path.join(root, "functions/.env.burgonomics-prod");
  const customerEnvPath = path.join(root, "burgonomics-foundation-core/.env.production.local");
  const partnerEnvPath = path.join(root, "burgonomics-partner/.env.production.local");

  if (!existsSync(serverEnvPath)) {
    problems.push("functions/.env.burgonomics-prod is missing");
    return { ok: false, problems, warnings };
  }
  const serverEnv = readEnvFile(problems, "functions/.env.burgonomics-prod", serverEnvPath);
  checkServerEnv(problems, serverEnv);

  const customerEnv = readEnvFile(problems, "Customer .env.production.local", customerEnvPath);
  if (!existsSync(customerEnvPath)) problems.push("burgonomics-foundation-core/.env.production.local is missing");
  checkCustomerEnv(problems, "Customer .env.production.local", customerEnv);
  if (customerEnv.VITE_RAZORPAY_KEY_ID && serverEnv.RAZORPAY_KEY_ID && customerEnv.VITE_RAZORPAY_KEY_ID.trim() !== serverEnv.RAZORPAY_KEY_ID.trim()) {
    problems.push("Customer VITE_RAZORPAY_KEY_ID does not match functions RAZORPAY_KEY_ID");
  }

  const partnerEnv = readEnvFile(problems, "Partner .env.production.local", partnerEnvPath);
  if (!existsSync(partnerEnvPath)) problems.push("burgonomics-partner/.env.production.local is missing");
  checkPartnerEnv(problems, "Partner .env.production.local", partnerEnv);
  checkNativeConfigs(problems, root);

  const legalFactsPath = path.join(root, "burgonomics-foundation-core/LEGAL-FACTS-NEEDED.md");
  if (!existsSync(legalFactsPath)) {
    problems.push(
      "burgonomics-foundation-core/LEGAL-FACTS-NEEDED.md is missing — the FSSAI/legal gate cannot be proven, so the rollout is blocked until the generated file exists",
    );
  } else {
    checkLegalFacts(problems, warnings, root, readText(legalFactsPath), now);
  }

  return { ok: problems.length === 0, problems, warnings };
}

/**
 * Pre-swap safety: an interrupted rollout renames functions/.env to
 * functions/.env.rollout-backup and copies the production profile in. If the
 * backup is still there, the previous file was never restored; deleting it (as
 * this script used to do) would destroy the only copy of a developer's .env.
 */
export function auditEnvSwapState(root = REPO_ROOT) {
  const problems = [];
  const functionsEnv = path.join(root, "functions/.env");
  const backupEnv = path.join(root, "functions/.env.rollout-backup");
  const productionEnv = path.join(root, "functions/.env.burgonomics-prod");

  if (!existsSync(productionEnv)) {
    problems.push("functions/.env.burgonomics-prod is missing; nothing to swap in");
  }
  if (existsSync(backupEnv)) {
    problems.push(
      "functions/.env.rollout-backup exists from an interrupted rollout — the previous functions/.env was renamed there and never restored. " +
        `Recover first: move functions/.env.rollout-backup back to functions/.env (only if functions/.env is absent or holds the production profile), or delete it after confirming functions/.env is the real local file. Not overwriting it.`,
    );
  }
  if (existsSync(functionsEnv) && existsSync(backupEnv)) {
    problems.push("both functions/.env and functions/.env.rollout-backup exist — inspect them by name before continuing");
  }
  return { ok: problems.length === 0, problems };
}


function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? REPO_ROOT,
    stdio: "inherit",
    env: { ...process.env, ...(options.env ?? {}) },
    shell: process.platform === "win32",
  });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed with exit ${result.status ?? "signal"}`);
  }
}

/**
 * Absolute well-known ADC paths for `env`, in the order gcloud itself uses.
 *
 * The Windows APPDATA location is only consulted on Windows and only when
 * APPDATA is non-empty: `path.join("", "gcloud", ...)` yields a RELATIVE path
 * that existsSync resolves against the current directory, which could silently
 * accept an unrelated file. USERPROFILE/HOME is likewise skipped when empty.
 */
export function adcCandidatePaths(env = process.env, platform = process.platform) {
  const candidates = [];
  const home = (env.USERPROFILE || env.HOME || "").trim();
  if (home) candidates.push(path.join(home, ".config", "gcloud", "application_default_credentials.json"));
  const appData = platform === "win32" ? (env.APPDATA || "").trim() : "";
  if (appData) candidates.push(path.join(appData, "gcloud", "application_default_credentials.json"));
  return candidates;
}

/**
 * ADC presence check. An explicitly configured GOOGLE_APPLICATION_CREDENTIALS
 * is authoritative: when it points at a missing, non-file or unreadable path we
 * report that exact path and stop. Silently falling back to the default gcloud
 * ADC could deploy as a different account than the operator intended. Only an
 * unset (or empty) variable consults the well-known ADC paths. The file is
 * never read into this process, so no credential content can reach a log.
 * `env` is injectable for tests.
 */
export function requireAdc(problems, env = process.env, platform = process.platform) {
  const explicit = env.GOOGLE_APPLICATION_CREDENTIALS?.trim();
  if (explicit) {
    let usable = false;
    try {
      usable = statSync(explicit).isFile();
      if (usable) accessSync(explicit, fsConstants.R_OK);
    } catch {
      usable = false;
    }
    if (!usable) {
      problems.push(
        `GOOGLE_APPLICATION_CREDENTIALS points at ${explicit}, which is missing, not a file, or unreadable; fix or unset it (the default gcloud ADC is not used while it is set)`,
      );
    }
    return;
  }
  if (!adcCandidatePaths(env, platform).some((candidate) => existsSync(candidate))) {
    problems.push("Application Default Credentials are missing; run gcloud auth application-default login before the live rollout");
  }
}

async function verifyHealth(attempts = 6) {
  let last = "";
  for (let i = 0; i < attempts; i += 1) {
    try {
      const response = await fetch(PRODUCTION_HEALTH, { signal: AbortSignal.timeout(15000) });
      const body = await response.json();
      if (response.ok && body?.status === "healthy") return true;
      last = `HTTP ${response.status} ${JSON.stringify(body)}`;
    } catch (error) {
      last = error?.message ?? String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
  throw new Error(`production health check failed: ${last}`);
}

/** One anonymous store route used as post-deploy evidence of the full API. */
const STORE_SURFACE_PROBES = Object.freeze([
  {
    name: "menu-scope",
    path: "/stores/str_001/menu-scope",
    expectation: "a non-empty restId",
    valid: (body) => typeof body?.restId === "string" && body.restId.trim() !== "",
  },
  {
    name: "checkout-config",
    path: "/stores/str_001/checkout-config",
    expectation: "a non-empty branchId and a boolean acceptsOnline",
    valid: (body) =>
      typeof body?.branchId === "string" &&
      body.branchId.trim() !== "" &&
      typeof body?.acceptsOnline === "boolean",
  },
]);

async function readProbe(fetchImpl, url) {
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(15000) });
  const text = typeof response.text === "function" ? await response.text() : "";
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return { response, body, text };
}

/**
 * Post-deploy store-surface probe: `/health` proves the process is up, but a
 * PETPOOJA_ONLY boot still answers `/health`. These two anonymous store routes
 * are the evidence that the FULL API is serving: menu-scope must return the
 * outlet restId and checkout-config the branch link + acceptsOnline. A 503
 * (the PETPOOJA_ONLY refusal) or a malformed payload fails the rollout.
 *
 * `fetchImpl`/`attempts`/`delayMs` are injectable so tests never touch the
 * network.
 */
export async function verifyStoreSurface({
  fetchImpl = globalThis.fetch,
  apiBase = PRODUCTION_API,
  attempts = 6,
  delayMs = 5000,
} = {}) {
  let last = "";
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      for (const probe of STORE_SURFACE_PROBES) {
        const url = `${apiBase}${probe.path}`;
        const { response, body, text } = await readProbe(fetchImpl, url);
        if (body?.code === "PETPOOJA_ONLY") {
          throw new Error(
            `${url} still answers PETPOOJA_ONLY (HTTP ${response.status}): the deployment is the POS-only profile, not the full API`,
          );
        }
        if (response.status === 503) {
          throw new Error(
            `${url} answered HTTP 503${body?.code ? ` (${body.code})` : ""}: the API is not serving the store surface`,
          );
        }
        if (!response.ok) throw new Error(`${url} answered HTTP ${response.status}: ${text.slice(0, 200)}`);
        if (!probe.valid(body)) throw new Error(`${url} did not return ${probe.expectation}: ${text.slice(0, 200)}`);
      }
      return true;
    } catch (error) {
      last = error?.message ?? String(error);
    }
    if (attempt + 1 < attempts) await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  throw new Error(`production store surface verification failed: ${last}`);
}

async function main() {
  const args = process.argv.slice(2);
  const checkOnly = args.includes("--check");
  const checkLegalOnly = args.includes("--check-legal");
  const checkOtp = args.includes("--check-otp");
  const checkProviderHosts = args.includes("--check-provider-hosts");
  const checkPetpoojaEnv = args.includes("--check-petpooja-env");
  const checkPetpoojaShapes = args.includes("--check-petpooja-shapes");
  const verifySurfaceOnly = args.includes("--verify-store-surface");
  const confirmIndex = args.indexOf("--confirm");
  const confirm = confirmIndex >= 0 ? args[confirmIndex + 1] : "";

  // Cheap CI gates: validate the values the deploy workflow is about to write
  // into functions/.env without needing the local production profile files.
  if (checkOtp || checkProviderHosts || checkPetpoojaEnv || checkPetpoojaShapes) {
    const gateProblems = [];
    if (checkOtp) gateProblems.push(...otpSecretProblems("OTP_HMAC_SECRET", process.env.OTP_HMAC_SECRET));
    if (checkProviderHosts) gateProblems.push(...providerBaseUrlProblems("deploy env", process.env));
    if (checkPetpoojaEnv) gateProblems.push(...petpoojaEnvGateProblems(process.env, "deploy env"));
    if (checkPetpoojaShapes) {
      gateProblems.push(
        ...petpoojaEnvGateProblems(process.env, "deploy env", { allowNonProdHosts: true }),
      );
    }
    if (gateProblems.length > 0) {
      for (const problem of gateProblems) console.error(`::error::ROLLOUT PREFLIGHT: ${problem}`);
      process.exit(1);
    }
    console.log(
      `environment gate OK:${checkOtp ? " OTP_HMAC_SECRET" : ""}${checkProviderHosts ? " courier base hosts" : ""}${checkPetpoojaEnv ? " Petpooja env shapes" : ""}${checkPetpoojaShapes ? " Petpooja staging shapes" : ""} (values not printed)`,
    );
    return;
  }

  // CI legal gate: the tracked owner risk acceptance must still be current.
  // Reads no local production env file, so it is safe in a clean checkout.
  if (checkLegalOnly) {
    const legal = auditOwnerAcceptances(REPO_ROOT);
    for (const warning of legal.warnings) console.warn(warning);
    if (!legal.ok) {
      for (const problem of legal.problems) console.error(`::error::ROLLOUT PREFLIGHT: ${problem}`);
      process.exit(1);
    }
    console.log("owner risk acceptance check OK (no expired or malformed acceptance)");
    return;
  }

  // Post-deploy CI probe: prove the full API store surface is live (not the
  // Petpooja-only profile whose /health would still answer 200). Read-only.
  if (verifySurfaceOnly) {
    await verifyStoreSurface();
    console.log("production store surface OK (menu-scope restId + checkout-config branchId/acceptsOnline)");
    return;
  }

  if (!checkOnly && confirm !== PRODUCTION_PROJECT) {
    console.error("Usage: node scripts/release/production-rollout.mjs --check");
    console.error("   or: node scripts/release/production-rollout.mjs --confirm burgonomics-prod");
    console.error("   CI gates: --check-legal | --check-otp | --check-provider-hosts | --check-petpooja-env | --check-petpooja-shapes | --verify-store-surface");
    process.exit(2);
  }

  const audit = auditProductionRollout(REPO_ROOT);
  // Owner-accepted risks are warnings, never problems: they are printed even
  // when another, unrelated blocker still stops the rollout.
  for (const warning of audit.warnings) console.warn(warning);
  if (!audit.ok) {
    for (const problem of audit.problems) console.error(`::error::ROLLOUT PREFLIGHT: ${problem}`);
    console.error("No production deploy was performed.");
    process.exit(1);
  }
  if (checkOnly) {
    console.log("production rollout preflight OK");
    return;
  }

  const deployProblems = [];
  requireAdc(deployProblems);
  // Refuse an interrupted swap BEFORE the long pre-deploy steps: the backup is
  // the only copy of the previous functions/.env and must never be deleted.
  const swap = auditEnvSwapState(REPO_ROOT);
  deployProblems.push(...swap.problems);
  if (deployProblems.length) {
    for (const problem of deployProblems) console.error(`::error::ROLLOUT PREFLIGHT: ${problem}`);
    console.error("No production deploy was performed.");
    process.exit(1);
  }

  run("node", ["--test", "scripts/firebase-deploy-config.test.mjs"]);
  run("node", ["scripts/audit-staff-rule-access.mjs", "--project", PRODUCTION_PROJECT]);
  run("node", ["scripts/verify-firestore-indexes.mjs", "--project", PRODUCTION_PROJECT]);
  run("npm", ["--prefix", "functions", "run", "build"]);

  const functionsEnv = path.join(REPO_ROOT, "functions/.env");
  const productionEnv = path.join(REPO_ROOT, "functions/.env.burgonomics-prod");
  const backupEnv = path.join(REPO_ROOT, "functions/.env.rollout-backup");
  const hadEnv = existsSync(functionsEnv);
  if (hadEnv) renameSync(functionsEnv, backupEnv);

  try {
    copyFileSync(productionEnv, functionsEnv);
    run(
      "firebase",
      ["deploy", "--config", "firebase.json", "--project", PRODUCTION_PROJECT, "--only", "functions,firestore", "--non-interactive"],
      { env: { FUNCTIONS_DISCOVERY_TIMEOUT: "120" } },
    );
  } finally {
    if (existsSync(functionsEnv)) rmSync(functionsEnv, { force: true });
    if (hadEnv && existsSync(backupEnv)) renameSync(backupEnv, functionsEnv);
  }

  await verifyHealth();
  await verifyStoreSurface();
  console.log(
    "production rollout complete: functions + firestore deployed, /health is healthy, and the store surface (menu-scope restId, checkout-config branchId/acceptsOnline) is serving the full API",
  );
}

// Same main-module guard shape as release/hl-road-readiness.mjs: comparing
// resolved paths breaks under symlinks/case differences on Windows, which
// would silently skip main() and exit 0 without checking anything.
const isMain = isMainModule(process.argv[1], "production-rollout.mjs");
if (isMain) {
  main().catch((error) => {
    console.error(`::error::ROLLOUT FAILED: ${error?.message ?? String(error)}`);
    process.exit(1);
  });
}
