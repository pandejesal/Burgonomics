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
 *     silent pass).
 *
 * The deploy swaps functions/.env for functions/.env.burgonomics-prod for the
 * duration of the firebase command and restores the previous file in finally.
 * It never deploys hosting or sends vendor email.
 */
import { accessSync, constants as fsConstants, copyFileSync, existsSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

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

export function parseEnvText(text) {
  const values = {};
  for (const rawLine of String(text ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    let value = match[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    values[match[1]] = value;
  }
  return values;
}

function readText(file) {
  return existsSync(file) ? readFileSync(file, "utf8") : "";
}

function checkServerEnv(problems, env) {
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
  if (otpSecret.length < 32 || MOCKLIKE.test(otpSecret)) {
    problems.push("functions/.env.burgonomics-prod OTP_HMAC_SECRET is missing or too short");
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

  if ((env.PETPOOJA_ENABLED ?? "").trim().toLowerCase() !== "true") {
    problems.push("functions/.env.burgonomics-prod PETPOOJA_ENABLED must be true for the live bridge");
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

function checkClientBase(problems, label, env) {
  if (env.VITE_APP_ENV !== "production") {
    problems.push(`${label} VITE_APP_ENV must be production`);
  }
  if (env.VITE_FIREBASE_PROJECT_ID !== PRODUCTION_PROJECT) {
    problems.push(`${label} VITE_FIREBASE_PROJECT_ID must be ${PRODUCTION_PROJECT}`);
  }
}

/** True when `value` is an https URL on the production Cloud Functions host. */
function isProductionApiBase(value) {
  const trimmed = (value ?? "").trim();
  if (!trimmed) return false;
  try {
    const url = new URL(trimmed);
    return url.protocol === "https:" && url.hostname === new URL(PRODUCTION_API).hostname;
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
    problems.push(`${label} VITE_API_BASE must be an https ${PRODUCTION_PROJECT} Cloud Functions URL (got a non-production value)`);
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

export function auditProductionRollout(root = REPO_ROOT) {
  const problems = [];
  const serverEnvPath = path.join(root, "functions/.env.burgonomics-prod");
  const customerEnvPath = path.join(root, "burgonomics-foundation-core/.env.production.local");
  const partnerEnvPath = path.join(root, "burgonomics-partner/.env.production.local");

  if (!existsSync(serverEnvPath)) {
    problems.push("functions/.env.burgonomics-prod is missing");
    return { ok: false, problems };
  }
  const serverEnv = parseEnvText(readText(serverEnvPath));
  checkServerEnv(problems, serverEnv);

  const customerEnv = parseEnvText(readText(customerEnvPath));
  if (!existsSync(customerEnvPath)) problems.push("burgonomics-foundation-core/.env.production.local is missing");
  checkCustomerEnv(problems, "Customer .env.production.local", customerEnv);
  if (customerEnv.VITE_RAZORPAY_KEY_ID && serverEnv.RAZORPAY_KEY_ID && customerEnv.VITE_RAZORPAY_KEY_ID.trim() !== serverEnv.RAZORPAY_KEY_ID.trim()) {
    problems.push("Customer VITE_RAZORPAY_KEY_ID does not match functions RAZORPAY_KEY_ID");
  }

  const partnerEnv = parseEnvText(readText(partnerEnvPath));
  if (!existsSync(partnerEnvPath)) problems.push("burgonomics-partner/.env.production.local is missing");
  checkPartnerEnv(problems, "Partner .env.production.local", partnerEnv);
  checkNativeConfigs(problems, root);

  const legalFactsPath = path.join(root, "burgonomics-foundation-core/LEGAL-FACTS-NEEDED.md");
  if (!existsSync(legalFactsPath)) {
    problems.push(
      "burgonomics-foundation-core/LEGAL-FACTS-NEEDED.md is missing — the FSSAI/legal gate cannot be proven, so the rollout is blocked until the generated file exists",
    );
  } else {
    const legalFacts = readText(legalFactsPath);
    // The generator prints exactly one status line:
    //   Status today: N facts missing, M facts unverified (K release-blocking).
    // Matching free text ("1 release-blocking") passed a file that said 2
    // blocking facts, and the "BLOCKS store submission" sentence only ever
    // existed in a test fixture, so the gate was vacuous on real output. Parse
    // both counters and require them to be zero; an unparseable file fails
    // closed instead of silently passing.
    const status = /Status today:\s*(\d+)\s+facts? missing,\s*(\d+)\s+facts? unverified\s*\((\d+)\s+release-blocking\)/i.exec(
      legalFacts,
    );
    if (!status) {
      problems.push(
        "burgonomics-foundation-core/LEGAL-FACTS-NEEDED.md has no 'Status today: N facts missing, M facts unverified (K release-blocking)' line — the FSSAI/legal gate cannot be proven, so the rollout is blocked",
      );
    } else {
      const missing = Number(status[1]);
      const blocking = Number(status[3]);
      if (missing > 0) {
        problems.push(
          `Legal facts still report ${missing} missing fact(s); every fact must be supplied before the full rollout`,
        );
      }
      if (blocking > 0) {
        problems.push(
          `Legal facts still report ${blocking} release-blocking fact(s) (currently the per-outlet FSSAI licence); supply and verify it before the full rollout`,
        );
      }
    }
  }

  return { ok: problems.length === 0, problems };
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
 * ADC presence check. An explicitly configured GOOGLE_APPLICATION_CREDENTIALS
 * is authoritative: when it points at a missing, non-file or unreadable path we
 * report that exact path and stop. Silently falling back to the default gcloud
 * ADC could deploy as a different account than the operator intended. Only an
 * unset (or empty) variable consults the well-known ADC paths. The file is
 * never read into this process, so no credential content can reach a log.
 * `env` is injectable for tests.
 */
export function requireAdc(problems, env = process.env) {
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
  const home = env.USERPROFILE || env.HOME || "";
  const defaultAdc = path.join(home, ".config", "gcloud", "application_default_credentials.json");
  const winAdc = path.join(env.APPDATA || "", "gcloud", "application_default_credentials.json");
  if (!existsSync(defaultAdc) && !existsSync(winAdc)) {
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

async function main() {
  const args = process.argv.slice(2);
  const checkOnly = args.includes("--check");
  const confirmIndex = args.indexOf("--confirm");
  const confirm = confirmIndex >= 0 ? args[confirmIndex + 1] : "";

  if (!checkOnly && confirm !== PRODUCTION_PROJECT) {
    console.error("Usage: node scripts/release/production-rollout.mjs --check");
    console.error("   or: node scripts/release/production-rollout.mjs --confirm burgonomics-prod");
    process.exit(2);
  }

  const audit = auditProductionRollout(REPO_ROOT);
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
  console.log("production rollout complete: functions + firestore deployed and /health is healthy");
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  main().catch((error) => {
    console.error(`::error::ROLLOUT FAILED: ${error?.message ?? String(error)}`);
    process.exit(1);
  });
}
