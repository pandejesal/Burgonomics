#!/usr/bin/env node
/**
 * HL Road real-branch launch readiness (read-only).
 *
 * Usage from the repository root:
 *   node scripts/release/hl-road-readiness.mjs --live
 *
 * Without --live this checks only local production-profile files (the same
 * gates as production-rollout.mjs plus Petpooja/Borzo/Shadowfax profile truth).
 * With --live it also reads production Firestore (via FIRESTORE_ACCESS_TOKEN /
 * FIRESTORE_TOKEN, or the active gcloud account) and the public production API.
 *
 * It is deliberately read-only: GET requests and Firestore runQuery/read calls
 * only. It never deploys, never writes Firestore, never calls a provider's
 * booking/order endpoint, and never prints a credential value.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  auditProductionRollout,
  parseEnvText,
  PRODUCTION_PROJECT,
} from "./production-rollout.mjs";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const HL_BRANCH_ID = "hl-road";
export const HL_STORE_ID = "str_001";
export const HL_PETPOOJA_STORE_ID = "dzk8i3gy";
export const HL_PETPOOJA_ALIAS = "135148";
export const HL_LEGACY_REST_ID = "rest_navrangpura";
export const HL_FREE_DELIVERY_THRESHOLD_RUPEES = 300;
export const HL_EXPECTED_GST_RATE = 0.05;
export const PRODUCTION_API = "https://asia-south1-burgonomics-prod.cloudfunctions.net/api";
export const PRODUCTION_HOSTING = "https://burgonomics.web.app";
export const BORZO_LIVE_HOST = "robot-in.borzodelivery.com";
export const SHADOWFAX_LIVE_HOST = "api.shadowfax.in";
export const SHADOWFAX_STAGING_HOST = "hlbackend.staging.shadowfax.in";
export const BORZO_TEST_HOST = "robotapitest-in.borzodelivery.com";
/** The vendor's documented production gateway (client-handover HL_ROAD_LAUNCH_RUNBOOK.md). */
export const PETPOOJA_LIVE_HOST = "pponlineordercb.petpooja.com";

const MOCKLIKE = /mock|example|placeholder|changeme|xxxx/i;

export function makeCheck(id, area, status, detail) {
  return { id, area, status, detail };
}

function readEnvFile(file) {
  return existsSync(file) ? parseEnvText(readFileSync(file, "utf8")) : {};
}

function nonEmpty(value) {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * One stored-binding normalisation rule, mirroring
 * functions/src/modules/branches/branchSecrets.ts normalizeOutletBindingValue:
 * a finite number stringifies (ops have stored numeric restaurant ids), a
 * string trims, anything else is empty. Comparing the raw values instead
 * flagged a numeric-stored alias as a mismatch.
 */
function normalizeBindingValue(value) {
  if (typeof value === "number") return Number.isFinite(value) ? String(value).trim() : "";
  if (typeof value === "string") return value.trim();
  return "";
}

/**
 * PETPOOJA_ENABLED runtime semantics (functions/src/config/env.ts
 * parsePetpoojaEnabled): trimmed and lower-cased, `true|1|yes|on` enable the
 * bridge. Keep the launch profile explicit: an unset value is enabled at
 * runtime but must not pass a production readiness check silently.
 */
function petpoojaEnabledValue(raw) {
  const normalized = String(raw ?? "").trim().toLowerCase();
  return normalized === "true" || normalized === "1" || normalized === "yes" || normalized === "on";
}

/** Providers are enabled unless explicitly `false` (env.ts `!== "false"`). */
function courierExplicitlyDisabled(env, prefix) {
  return String(env[`${prefix}_ENABLED`] ?? "").trim().toLowerCase() === "false";
}

function validHttpsHost(raw) {
  try {
    const url = new URL(String(raw || "").trim());
    if (url.protocol !== "https:") return null;
    if (url.username || url.password) return null;
    if (url.search || url.hash || /[?#]/.test(String(raw || "").trim())) return null;
    return url.hostname.toLowerCase();
  } catch {
    return null;
  }
}

function validCourierBase(raw, { allowBorzoPath = false } = {}) {
  const value = String(raw || "").trim();
  try {
    const url = new URL(value);
    const rawPath = url.pathname.replace(/\/+$/, "");
    if (
      url.protocol !== "https:" ||
      !url.hostname ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      /[?#]/.test(value)
    ) {
      return null;
    }
    if (allowBorzoPath) {
      if (rawPath !== "" && !/^\/api\/business\/[\d.]+$/.test(rawPath)) return null;
    } else if (rawPath !== "") {
      return null;
    }
    return url.hostname.toLowerCase();
  } catch {
    return null;
  }
}

function parseClockMinutes(raw) {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  const m24 = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (m24) return Number(m24[1]) * 60 + Number(m24[2]);
  const m12 = /^(0?[1-9]|1[0-2]):([0-5]\d)\s*([AaPp][Mm])$/.exec(value);
  if (!m12) return null;
  let hour = Number(m12[1]);
  const minute = Number(m12[2]);
  if (m12[3].toLowerCase() === "pm" && hour < 12) hour += 12;
  if (m12[3].toLowerCase() === "am" && hour === 12) hour = 0;
  return hour * 60 + minute;
}

/**
 * The customer app's numeric coercion (storesService toFiniteNumber): absent
 * values are null, numeric strings parse, everything else must be finite.
 */
function toFiniteNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = typeof value === "string" ? Number(value.trim()) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

/**
 * stores/{id} pin exactly as the customer app's mapStoreDoc reads it:
 * `lat ?? latitude` / `lng ?? longitude` through toFiniteNumber. `??` matters:
 * an empty-string lat is NOT nullish, so it blocks instead of falling through
 * to a valid latitude. mapStoreDoc itself accepts 0; this gate is deliberately
 * stricter (a 0 coordinate is the Gulf of Guinea, never the HL Road outlet), so
 * zero also counts as an unusable pin.
 */
function storefrontPin(store) {
  const lat = toFiniteNumber(store?.lat ?? store?.latitude);
  const lng = toFiniteNumber(store?.lng ?? store?.longitude);
  if (lat === null || lng === null || lat === 0 || lng === 0) return null;
  return { lat, lng };
}

/**
 * The same shape test as the customer app's storesService mapHours: only a
 * `{open: string, close: string}` object is a mapped window; anything else is
 * null and triggers the admin_stores fallback read.
 */
function mapHoursShape(raw) {
  if (!raw || typeof raw !== "object") return null;
  const { open, close } = raw;
  return typeof open === "string" && typeof close === "string" ? { open, close } : null;
}

/**
 * Parsed store/admin_stores hours window. `problem` is set when the customer
 * app could not use it: open/close missing or unparseable, or a zero-length
 * window (open == close).
 */
function hoursWindow(hours) {
  const open = parseClockMinutes(hours?.open);
  const close = parseClockMinutes(hours?.close);
  if (open === null || close === null) return { open, close, problem: "open/close missing or unparseable" };
  if (open === close) return { open, close, problem: "open equals close (zero-length window)" };
  return { open, close, problem: null };
}

export function haversineKm(a, b) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  const km = 6371 * 2 * Math.atan2(Math.sqrt(Math.min(1, Math.max(0, s))), Math.sqrt(1 - Math.min(1, Math.max(0, s))));
  return Number.isFinite(km) ? Math.round(km * 100) / 100 : null;
}

/**
 * Pure production-env evaluator for the two automated couriers. Values are
 * only inspected for presence/format; nothing is returned raw.
 *
 * Couriers are OPTIONAL providers: an explicitly disabled provider
 * (`*_ENABLED=false`) is a WARN/SKIP, never a BLOCK. Only an enabled (or
 * unset, which env.ts treats as enabled) but incomplete provider blocks.
 */
export function evaluateCourierEnv(env) {
  const borzo = { provider: "borzo", ready: false, disabled: false, reasons: [], host: BORZO_LIVE_HOST };
  if (courierExplicitlyDisabled(env, "BORZO")) {
    borzo.disabled = true;
  } else {
    if (!nonEmpty(env.BORZO_API_KEY) || MOCKLIKE.test(env.BORZO_API_KEY)) {
      borzo.reasons.push("BORZO_API_KEY missing or placeholder");
    }
    if (!nonEmpty(env.BORZO_WEBHOOK_SECRET) || MOCKLIKE.test(env.BORZO_WEBHOOK_SECRET)) {
      borzo.reasons.push("BORZO_WEBHOOK_SECRET missing or placeholder");
    }
    if (nonEmpty(env.BORZO_BASE_URL)) {
      const host = validCourierBase(env.BORZO_BASE_URL, { allowBorzoPath: true });
      if (!host) {
        borzo.reasons.push("BORZO_BASE_URL is not a clean https Borzo base");
      } else if (host === BORZO_TEST_HOST || host.includes("robotapitest")) {
        borzo.reasons.push("BORZO_BASE_URL points at the TEST host");
      } else if (host !== BORZO_LIVE_HOST) {
        borzo.reasons.push(`BORZO_BASE_URL host is not ${BORZO_LIVE_HOST}`);
      } else {
        borzo.host = host;
      }
    }
    borzo.ready = borzo.reasons.length === 0;
  }

  const shadowfax = { provider: "shadowfax", ready: false, disabled: false, reasons: [], host: SHADOWFAX_LIVE_HOST };
  if (courierExplicitlyDisabled(env, "SHADOWFAX")) {
    shadowfax.disabled = true;
  } else {
    if (!nonEmpty(env.SHADOWFAX_API_KEY) || MOCKLIKE.test(env.SHADOWFAX_API_KEY)) {
      shadowfax.reasons.push("SHADOWFAX_API_KEY missing or placeholder");
    }
    if (!nonEmpty(env.SHADOWFAX_CLIENT_CODE) || MOCKLIKE.test(env.SHADOWFAX_CLIENT_CODE)) {
      shadowfax.reasons.push("SHADOWFAX_CLIENT_CODE missing or placeholder");
    }
    if (!nonEmpty(env.SHADOWFAX_WEBHOOK_SECRET) || MOCKLIKE.test(env.SHADOWFAX_WEBHOOK_SECRET)) {
      shadowfax.reasons.push("SHADOWFAX_WEBHOOK_SECRET missing or placeholder");
    }
    if ((env.SHADOWFAX_CONTRACT_VERIFIED ?? "").trim() !== "true") {
      shadowfax.reasons.push("SHADOWFAX_CONTRACT_VERIFIED is not true");
    }
    if (nonEmpty(env.SHADOWFAX_BASE_URL)) {
      const host = validCourierBase(env.SHADOWFAX_BASE_URL);
      if (!host) {
        shadowfax.reasons.push("SHADOWFAX_BASE_URL is not a clean https root");
      } else if (host === SHADOWFAX_STAGING_HOST || host.includes("staging")) {
        shadowfax.reasons.push("SHADOWFAX_BASE_URL points at the staging host");
      } else if (host !== SHADOWFAX_LIVE_HOST) {
        shadowfax.reasons.push(`SHADOWFAX_BASE_URL host is not ${SHADOWFAX_LIVE_HOST}`);
      } else {
        shadowfax.host = host;
      }
    }
    shadowfax.ready = shadowfax.reasons.length === 0;
  }
  return { borzo, shadowfax };
}

export function evaluateLocalReadiness(root = REPO_ROOT, options = {}) {
  const checks = [];
  const rollout = auditProductionRollout(root, options);
  if (rollout.ok) {
    checks.push(makeCheck("rollout.preflight", "production profile", "PASS", "all local full-rollout gates pass"));
  } else {
    for (const [index, problem] of rollout.problems.entries()) {
      checks.push(makeCheck(`rollout.preflight.${index + 1}`, "production profile", "BLOCK", problem));
    }
  }
  // Owner-accepted legal risks are warnings in the rollout audit. Surface them
  // (never as blockers) so the accepted FSSAI risk is visible in
  // `hl-road-readiness --json`; the `::warning::` workflow prefix is not part
  // of the message here.
  for (const [index, warning] of (rollout.warnings ?? []).entries()) {
    checks.push(
      makeCheck(`rollout.warning.${index + 1}`, "production profile", "WARN", String(warning).replace(/^::warning::/, "")),
    );
  }

  const serverEnv = readEnvFile(path.join(root, "functions/.env.burgonomics-prod"));
  const customerEnv = readEnvFile(path.join(root, "burgonomics-foundation-core/.env.production.local"));
  const partnerEnv = readEnvFile(path.join(root, "burgonomics-partner/.env.production.local"));

  const petpoojaProblems = [];
  if (!petpoojaEnabledValue(serverEnv.PETPOOJA_ENABLED)) {
    petpoojaProblems.push("PETPOOJA_ENABLED is not enabled (accepts true/1/yes/on, case-insensitive)");
  }
  for (const name of ["PETPOOJA_APP_KEY", "PETPOOJA_APP_SECRET", "PETPOOJA_ACCESS_TOKEN", "PETPOOJA_WEBHOOK_SECRET"]) {
    const value = String(serverEnv[name] ?? "").trim();
    if (!value) petpoojaProblems.push(`${name} missing`);
    else if (MOCKLIKE.test(value)) petpoojaProblems.push(`${name} looks like a placeholder`);
  }
  for (const name of ["PETPOOJA_MENU_URL", "PETPOOJA_ORDER_URL", "PETPOOJA_CANCEL_URL"]) {
    const host = validHttpsHost(serverEnv[name]);
    if (!host) petpoojaProblems.push(`${name} is not a clean https URL`);
    else if (host.includes("execute-api") || host.includes("amazonaws.com")) {
      petpoojaProblems.push(`${name} points at a staging/sandbox host`);
    } else if (host !== PETPOOJA_LIVE_HOST) {
      petpoojaProblems.push(`${name} host ${host} is not the documented live host ${PETPOOJA_LIVE_HOST}`);
    }
  }
  if (petpoojaProblems.length === 0) {
    checks.push(makeCheck("petpooja.live_profile", "Petpooja", "PASS", "live outbound keys + production endpoints configured in functions/.env.burgonomics-prod"));
  } else {
    checks.push(makeCheck("petpooja.live_profile", "Petpooja", "BLOCK", petpoojaProblems.join("; ")));
  }

  const customerFlag = (customerEnv.VITE_PETPOOJA_ENABLED ?? "").trim();
  const partnerFlag = (partnerEnv.VITE_PETPOOJA_ENABLED ?? "").trim();
  if (customerFlag === "true" && partnerFlag === "true") {
    checks.push(makeCheck("petpooja.client_flag", "Petpooja", "PASS", "VITE_PETPOOJA_ENABLED=true in both production env files (keep only after save_order persistence confirmation)"));
  } else {
    checks.push(
      makeCheck(
        "petpooja.client_flag",
        "Petpooja",
        "WARN",
        `VITE_PETPOOJA_ENABLED customer=${customerFlag || "unset"} partner=${partnerFlag || "unset"} - fail-closed standby for the Partner Petpooja Operations surface until save_order persistence is confirmed; server KOT/menu sync is independent`,
      ),
    );
  }

  // functions/src/config/env.ts reads this with an EXACT string match
  // (`=== "true"`, no trim, no case folding): "TRUE"/"1"/" true" leave the push
  // disabled at runtime, so readiness must not demand a URL for them.
  if (serverEnv.PETPOOJA_STOCK_PUSH_ENABLED !== "true") {
    checks.push(
      makeCheck(
        "petpooja.stock_push",
        "Petpooja",
        "WARN",
        "PETPOOJA_STOCK_PUSH_ENABLED is not the exact string 'true' - inbound POS->app 86ing works, but staff app->POS stock push is disabled by configuration",
      ),
    );
  } else {
    const stockHost = validHttpsHost(serverEnv.PETPOOJA_STOCK_URL);
    if (!stockHost) {
      checks.push(makeCheck("petpooja.stock_push", "Petpooja", "BLOCK", "stock push enabled without a clean https PETPOOJA_STOCK_URL"));
    } else if (stockHost.includes("execute-api") || stockHost.includes("amazonaws.com") || stockHost.includes("staging")) {
      checks.push(makeCheck("petpooja.stock_push", "Petpooja", "BLOCK", `PETPOOJA_STOCK_URL points at a staging/sandbox host (${stockHost})`));
    } else {
      checks.push(makeCheck("petpooja.stock_push", "Petpooja", "PASS", `live stock push configured at ${stockHost}`));
    }
  }

  const couriers = evaluateCourierEnv(serverEnv);
  checks.push(
    couriers.borzo.ready
      ? makeCheck("borzo.live_ready", "Borzo", "PASS", `Borzo configured for ${couriers.borzo.host}: API key + webhook secret present (configuration only, not a verified live credential)`)
      : couriers.borzo.disabled
        ? makeCheck("borzo.live_ready", "Borzo", "WARN", "BORZO_ENABLED=false - optional courier disabled; skipped live credential checks")
        : makeCheck("borzo.live_ready", "Borzo", "BLOCK", couriers.borzo.reasons.join("; ")),
  );
  checks.push(
    couriers.shadowfax.ready
      ? makeCheck("shadowfax.live_ready", "Shadowfax", "PASS", `live host ${couriers.shadowfax.host}; key + client code + webhook secret + contract flag configured`)
      : couriers.shadowfax.disabled
        ? makeCheck("shadowfax.live_ready", "Shadowfax", "WARN", "SHADOWFAX_ENABLED=false - optional courier disabled; skipped live credential checks")
        : makeCheck("shadowfax.live_ready", "Shadowfax", "BLOCK", couriers.shadowfax.reasons.join("; ")),
  );
  if (couriers.borzo.ready || couriers.shadowfax.ready) {
    const ready = [couriers.borzo.ready ? "Borzo" : null, couriers.shadowfax.ready ? "Shadowfax" : null].filter(Boolean);
    checks.push(makeCheck("courier.live_path", "Delivery", "PASS", `at least one automated courier is live-ready: ${ready.join(", ")}`));
  } else {
    checks.push(
      makeCheck(
        "courier.live_path",
        "Delivery",
        "BLOCK",
        "no automated courier is live-ready; delivery checkout requires a serviceable provider quote and will fail closed",
      ),
    );
  }

  const blockers = checks.filter((c) => c.status === "BLOCK").length;
  const warnings = checks.filter((c) => c.status === "WARN").length;
  return { checks, blockers, warnings, ok: blockers === 0 };
}

/**
 * An admin is a usable owner only when the SAME uid has an active user
 * profile: admins/{uid} carries the role, users/{uid} carries the profile
 * state. Counting unrelated active users let a role row with no profile (or a
 * deactivated one) pass.
 */
function activeBrandOwnerCount(admins, users) {
  const usersById = new Map();
  for (const user of users || []) {
    if (user?.id !== undefined && user?.id !== null) usersById.set(String(user.id), user);
  }
  return (admins || []).filter((admin) => {
    const data = admin?.data || {};
    if (data.active === false) return false;
    if (data.role !== "brand_owner" && data.role !== "developer") return false;
    const profile = admin?.id !== undefined && admin?.id !== null ? usersById.get(String(admin.id)) : undefined;
    return profile?.data?.active === true;
  }).length;
}

/**
 * Newest REAL sync row for hl-road out of whatever the reader returned.
 * Other stores' rows and simulated (`simulated: true`) rows are ignored, so an
 * interleaved global collection (or a mock-mode row) can never become
 * "latest". The live reader below already scopes the query; this is the pure
 * safety net for the evaluator.
 */
function latestSyncLog(syncLogs) {
  const rows = Array.isArray(syncLogs) ? syncLogs : [];
  const eligible = rows.filter((row) => {
    const data = row?.data || {};
    if (String(data.storeId ?? "") !== HL_BRANCH_ID) return false;
    if (data.simulated === true) return false;
    return true;
  });
  const sorted = [...eligible].sort((a, b) => String(b?.data?.createdAt || "").localeCompare(String(a?.data?.createdAt || "")));
  return { row: sorted[0] || null, ignored: rows.length - eligible.length };
}

/**
 * Pure Firestore-snapshot evaluator. `snapshot` is the decoded shape returned
 * by readProductionSnapshot (see below); tests build it directly.
 */
export function evaluateFirestoreReadiness(snapshot) {
  const s = snapshot || {};
  const checks = [];
  const branch = s.branch;
  const store = s.store;
  const adminStore = s.adminStore;
  const adminPrivate = s.adminPrivate;
  const secret = s.branchSecrets;
  const appPricing = s.appSettings?.pricing;

  // Branch
  const branchProblems = [];
  if (!branch) branchProblems.push("branches/hl-road missing");
  else {
    if (branch.active !== true) branchProblems.push("branch is not active");
    if (branch.status !== "active") branchProblems.push(`branch status is ${String(branch.status)}`);
    const phone = String(branch.phone || "").replace(/[^\d]/g, "");
    if (!/^91[6-9]\d{9}$/.test(phone)) branchProblems.push("branch.phone missing/invalid for courier pickup");
    const coords = branch.coordinates || {};
    if (!(Number.isFinite(coords.lat) && Number.isFinite(coords.lng) && coords.lat !== 0 && coords.lng !== 0)) {
      branchProblems.push("branch.coordinates missing/invalid");
    }
  }
  checks.push(
    branchProblems.length === 0
      ? makeCheck("firestore.branch", "HL Road data", "PASS", `active branch; phone + coordinates present (${branch.coordinates.lat}, ${branch.coordinates.lng})`)
      : makeCheck("firestore.branch", "HL Road data", "BLOCK", branchProblems.join("; ")),
  );

  const hours = branch?.operatingHours;
  // A zero-length window (open == close) is not a schedule the customer gate
  // accepts, so it blocks exactly like an unparseable one.
  const branchHours = hoursWindow(hours);
  const openMin = branchHours.open;
  const closeMin = branchHours.close;
  checks.push(
    branchHours.problem
      ? makeCheck("firestore.branch_hours", "HL Road data", "BLOCK", `branch.operatingHours ${branchHours.problem}`)
      : makeCheck("firestore.branch_hours", "HL Road data", "PASS", `operating hours ${hours.open}-${hours.close}`),
  );

  const taxes = Array.isArray(branch?.petpoojaTaxes) ? branch.petpoojaTaxes : [];
  const taxTotal = taxes.reduce((sum, row) => sum + (Number.isFinite(Number(row?.rate)) ? Number(row.rate) : 0), 0);
  checks.push(
    taxes.length >= 1 && Math.abs(taxTotal - 5) < 0.001
      ? makeCheck("firestore.branch_taxes", "HL Road data", "PASS", `Petpooja taxes total ${taxTotal}% (${taxes.map((t) => `${t.name || "tax"} ${t.rate}%`).join(", ")})`)
      : makeCheck("firestore.branch_taxes", "HL Road data", "BLOCK", `expected 5% total Petpooja tax rows, found ${taxes.length} row(s) totaling ${taxTotal}%`),
  );

  // Storefront link + private mirror
  const linkProblems = [];
  if (!store) linkProblems.push("stores/str_001 missing");
  else {
    if (store.isOpen !== true) linkProblems.push("store is not open");
    // A staff close beats any hours in the customer gate. A marker stamped by
    // Petpooja is POS-owned, not a staff close, so only other sources block.
    if (store.storeStatusOverride === true && store.storeStatusSource !== "petpooja") {
      linkProblems.push(
        `store is closed by staff (storeStatusOverride=true, source ${store.storeStatusSource || "unset"})`,
      );
    }
    if (store.supports?.delivery !== true) linkProblems.push("store.supports.delivery is not true");
    if (store.partnerBranchId !== HL_BRANCH_ID) linkProblems.push("public store partnerBranchId is not hl-road");
    if (store.petpoojaRestId !== HL_PETPOOJA_STORE_ID) linkProblems.push("public store petpoojaRestId is not dzk8i3gy");
  }
  if (!adminPrivate) linkProblems.push("admin_stores_private/str_001 missing");
  else {
    if (adminPrivate.partnerBranchId !== HL_BRANCH_ID) linkProblems.push("private outlet partnerBranchId is not hl-road");
    if (adminPrivate.petpoojaRestId !== HL_PETPOOJA_STORE_ID) linkProblems.push("private outlet petpoojaRestId is not dzk8i3gy");
  }
  const mirrorWarnings = [];
  if (!adminStore) mirrorWarnings.push("admin_stores/str_001 missing");
  else {
    if (adminStore.partnerBranchId !== HL_BRANCH_ID) mirrorWarnings.push("admin_stores partnerBranchId mismatch");
    if (adminStore.petpoojaRestId !== HL_PETPOOJA_STORE_ID) mirrorWarnings.push("admin_stores petpoojaRestId mismatch");
    const adminHours = hoursWindow(adminStore.hours);
    if (!adminStore.hours) mirrorWarnings.push("admin_stores/str_001.hours missing (customer checkout fallback)");
    else if (adminHours.problem) mirrorWarnings.push(`admin_stores/str_001.hours ${adminHours.problem}`);
    if (!storefrontPin(adminStore)) mirrorWarnings.push("admin_stores/str_001 coordinates missing/invalid");
  }
  checks.push(
    linkProblems.length === 0
      ? makeCheck("firestore.storefront_link", "HL Road data", "PASS", "stores/str_001 + admin_stores_private/str_001 link hl-road -> dzk8i3gy and storefront is open for delivery")
      : makeCheck("firestore.storefront_link", "HL Road data", "BLOCK", linkProblems.join("; ")),
  );
  if (mirrorWarnings.length > 0) {
    checks.push(makeCheck("firestore.admin_mirror", "HL Road data", "WARN", mirrorWarnings.join("; ")));
  }

  // Storefront hours: the customer checkout hook reads stores/str_001.hours
  // and falls back to admin_stores/str_001.hours ONLY when storesService's
  // mapHours returned null (hours absent or not a {open, close} string pair).
  // A present-but-malformed storefront window never triggers that fallback, so
  // it blocks with hoursInvalid; a missing one is rescued by a valid mirror.
  // The hook does NOT read branches.operatingHours. A zero-length window is
  // equally unusable everywhere.
  const storeHoursShape = mapHoursShape(store?.hours);
  const adminHoursShape = mapHoursShape(adminStore?.hours);
  const storeHours = hoursWindow(storeHoursShape);
  const adminStoreHours = hoursWindow(adminHoursShape);
  let hoursStatus = "PASS";
  let hoursDetail = "";
  if (storeHoursShape) {
    if (storeHours.problem) {
      hoursStatus = "BLOCK";
      hoursDetail = `stores/str_001.hours hoursInvalid: ${storeHours.problem}; storesService does not read the admin_stores mirror for a present-but-malformed storefront window, so customer checkout fails closed`;
    } else if (openMin !== null && closeMin !== null && (storeHours.open !== openMin || storeHours.close !== closeMin)) {
      hoursStatus = "WARN";
      hoursDetail = `storefront hours ${storeHoursShape.open}-${storeHoursShape.close} differ from branch.operatingHours ${hours.open}-${hours.close}`;
    } else {
      hoursDetail = `storefront hours ${storeHoursShape.open}-${storeHoursShape.close}`;
    }
  } else if (adminHoursShape && !adminStoreHours.problem) {
    hoursStatus = "WARN";
    hoursDetail = `stores/str_001.hours missing; customer checkout falls back to a valid admin_stores/str_001.hours ${adminHoursShape.open}-${adminHoursShape.close}, so ordering still works - backfill the storefront hours`;
  } else {
    hoursStatus = "BLOCK";
    hoursDetail = `stores/str_001.hours missing and admin_stores/str_001.hours ${adminHoursShape ? adminStoreHours.problem : "missing or invalid shape"} - customer checkout fails closed with 'Outlet hours are not configured yet'`;
  }
  checks.push(makeCheck("firestore.storefront_hours", "HL Road data", hoursStatus, hoursDetail));

  // Storefront pin: mapStoreDoc drops a store without finite lat/lng (or
  // latitude/longitude), silently removing the outlet from the customer app.
  const storePin = storefrontPin(store);
  checks.push(
    storePin
      ? makeCheck("firestore.storefront_coordinates", "HL Road data", "PASS", `storefront pin ${storePin.lat}, ${storePin.lng}`)
      : makeCheck(
          "firestore.storefront_coordinates",
          "HL Road data",
          "BLOCK",
          "stores/str_001 lat/lng (or latitude/longitude) missing, non-finite or zero - the customer app drops the store",
        ),
  );

  // Pricing / threshold. A missing/non-numeric gstRate is NaN, and every
  // `Math.abs(NaN) > x` comparison is false - so it must be rejected with an
  // explicit Number.isFinite check, not just a delta comparison.
  const pricingProblems = [];
  const pricing = store?.pricing;
  if (!pricing) pricingProblems.push("stores/str_001.pricing missing");
  else {
    const storeGst = Number(pricing.gstRate);
    if (!Number.isFinite(storeGst) || Math.abs(storeGst - HL_EXPECTED_GST_RATE) > 0.0001) {
      pricingProblems.push(`store gstRate is ${String(pricing.gstRate)}, expected ${HL_EXPECTED_GST_RATE}`);
    }
    if (Number(pricing.freeDeliveryThreshold) !== HL_FREE_DELIVERY_THRESHOLD_RUPEES) {
      pricingProblems.push(`store freeDeliveryThreshold is ${pricing.freeDeliveryThreshold}, expected ${HL_FREE_DELIVERY_THRESHOLD_RUPEES}`);
    }
  }
  if (Number(appPricing?.freeDeliveryThreshold) !== HL_FREE_DELIVERY_THRESHOLD_RUPEES) {
    pricingProblems.push(`app_settings/pricing freeDeliveryThreshold is ${appPricing?.freeDeliveryThreshold}, expected ${HL_FREE_DELIVERY_THRESHOLD_RUPEES}`);
  }
  const appGst = Number(appPricing?.gstRate);
  if (!Number.isFinite(appGst) || Math.abs(appGst - HL_EXPECTED_GST_RATE) > 0.0001) {
    pricingProblems.push(`app_settings/pricing gstRate is ${String(appPricing?.gstRate)}, expected ${HL_EXPECTED_GST_RATE}`);
  }
  checks.push(
    pricingProblems.length === 0
      ? makeCheck("firestore.storefront_pricing", "HL Road data", "PASS", `5% GST + Rs.${HL_FREE_DELIVERY_THRESHOLD_RUPEES} free-delivery threshold aligned`)
      : makeCheck("firestore.storefront_pricing", "HL Road data", "BLOCK", pricingProblems.join("; ")),
  );

  // Branch secret binding. Stored ids may be numbers (ops wrote numeric
  // restaurant ids), so compare the same normalised form every runtime reader
  // uses (normalizeOutletBindingValue) instead of the raw value.
  const secretStoreId = normalizeBindingValue(secret?.petpoojaStoreId);
  const secretRestId = normalizeBindingValue(secret?.petpoojaRestId);
  if (!secret) {
    checks.push(makeCheck("firestore.branch_secret", "HL Road data", "BLOCK", "branch_secrets/hl-road missing"));
  } else if (secretStoreId !== HL_PETPOOJA_STORE_ID) {
    checks.push(
      makeCheck(
        "firestore.branch_secret",
        "HL Road data",
        "BLOCK",
        `branch_secrets.petpoojaStoreId is ${secretStoreId || "(empty)"}, expected ${HL_PETPOOJA_STORE_ID} (outbound KOT/menu source)`,
      ),
    );
  } else if (secretRestId !== HL_PETPOOJA_ALIAS) {
    checks.push(
      makeCheck(
        "firestore.branch_secret",
        "HL Road data",
        "WARN",
        `petpoojaStoreId=${HL_PETPOOJA_STORE_ID} is correct; numeric alias petpoojaRestId is ${secretRestId || "(empty)"}, expected ${HL_PETPOOJA_ALIAS} for reverse lookups`,
      ),
    );
  } else {
    checks.push(
      makeCheck(
        "firestore.branch_secret",
        "HL Road data",
        "PASS",
        `outbound store id ${HL_PETPOOJA_STORE_ID}; numeric reverse-lookup alias ${HL_PETPOOJA_ALIAS}`,
      ),
    );
  }

  // POS-mapped products (storefront menu scope)
  const posProducts = Array.isArray(s.posProducts) ? s.posProducts : [];
  const productProblems = [];
  if (posProducts.length === 0) productProblems.push("no products resolve under restId dzk8i3gy");
  const missingItemId = posProducts.filter((p) => !nonEmpty(p?.petpoojaItemId)).length;
  if (missingItemId > 0) productProblems.push(`${missingItemId} product(s) lack petpoojaItemId`);
  // createOnlineDraft/createCashOrder refuse an item whose branchId differs
  // from the branch resolved for the store: a POS product mapped elsewhere is
  // unsellable even though the menu resolves.
  const wrongBranch = posProducts.filter((p) => String(p?.branchId ?? "") !== HL_BRANCH_ID).length;
  if (wrongBranch > 0) productProblems.push(`${wrongBranch} product(s) have a missing/other branchId (expected ${HL_BRANCH_ID})`);
  const notExclusive = posProducts.filter((p) => p?.petpoojaTaxInclusive !== false).length;
  if (notExclusive > 0) productProblems.push(`${notExclusive} product(s) are not flagged petpoojaTaxInclusive=false`);
  // branch.petpoojaItemCount is a monotonic high-water mark maintained by the
  // POS sync, not a live count: it is deliberately NOT compared with the
  // products that currently resolve (deleted/merged items keep the mark high).
  if (Number(s.numericRestProductCount || 0) > 0) {
    productProblems.push(`${s.numericRestProductCount} product(s) still carry stale restId ${HL_PETPOOJA_ALIAS}`);
  }
  const inStock = posProducts.filter((p) => p?.inStock === true).length;
  if (posProducts.length > 0 && inStock === 0) productProblems.push("all POS products are currently out of stock");
  checks.push(
    productProblems.length === 0
      ? makeCheck(
          "firestore.pos_products",
          "HL Road data",
          "PASS",
          `${posProducts.length} POS-mapped tax-exclusive products under ${HL_PETPOOJA_STORE_ID}; ${inStock} in stock; ${Number(s.legacyRestProductCount || 0)} legacy ${HL_LEGACY_REST_ID} products excluded from storefront scope`,
        )
      : makeCheck("firestore.pos_products", "HL Road data", "BLOCK", productProblems.join("; ")),
  );

  // Latest menu sync log (scoped to hl-road by the live reader; the pure
  // selector ignores other stores' and simulated rows).
  const { row: sync, ignored: ignoredSyncRows } = latestSyncLog(s.syncLogs);
  const syncProblems = [];
  if (!sync) {
    syncProblems.push(
      ignoredSyncRows > 0
        ? `no real hl-road petpooja_sync_logs row found (ignored ${ignoredSyncRows} row(s) from other stores or simulated)`
        : "no petpooja_sync_logs row found for hl-road",
    );
  } else {
    const d = sync.data || {};
    if (d.status !== "COMPLETED") syncProblems.push(`latest sync status is ${String(d.status)}`);
    if (d.error) syncProblems.push("latest sync carries an error");
    if (Number(d.deleted || 0) !== 0) syncProblems.push(`latest sync deleted ${d.deleted} product(s)`);
    if (d.catalogueReady !== true) syncProblems.push("latest sync catalogueReady is not true");
  }
  checks.push(
    syncProblems.length === 0
      ? makeCheck(
          "firestore.menu_sync",
          "HL Road data",
          "PASS",
          `latest sync ${sync.data.createdAt}: created ${sync.data.created ?? 0}, updated ${sync.data.updated ?? 0}, deleted ${sync.data.deleted ?? 0}, catalogueReady=true`,
        )
      : makeCheck("firestore.menu_sync", "HL Road data", "BLOCK", syncProblems.join("; ")),
  );

  // Vendor callback evidence (advisory)
  const audits = Array.isArray(s.auditRows) ? s.auditRows : [];
  const vendorOk = audits.filter((a) => {
    const d = a?.data || a || {};
    return (d.source === "petpooja" || String(d.endpoint || "").startsWith("/petpooja/")) && d.outcome === "ok";
  }).length;
  checks.push(
    vendorOk > 0
      ? makeCheck("firestore.vendor_callbacks", "HL Road data", "PASS", `${vendorOk} successful Petpooja callback audit row(s) observed`)
      : makeCheck("firestore.vendor_callbacks", "HL Road data", "WARN", "no successful Petpooja callback audit rows observed yet; confirm vendor webhook registration"),
  );

  // Staff access: admins/{uid} role rows joined to users/{uid} profiles.
  const owners = activeBrandOwnerCount(s.admins, s.users);
  checks.push(
    owners > 0
      ? makeCheck("firestore.staff_access", "HL Road data", "PASS", `${owners} active brand owner/developer(s) with an active users/{uid} profile`)
      : makeCheck(
          "firestore.staff_access",
          "HL Road data",
          "BLOCK",
          "expected at least one active brand_owner/developer admin whose users/{uid}.active is true; none found",
        ),
  );

  // Pickup pin consistency (advisory)
  const bCoords = branch?.coordinates;
  if (bCoords && Number.isFinite(bCoords.lat) && Number.isFinite(bCoords.lng) && storePin) {
    const delta = haversineKm({ lat: bCoords.lat, lng: bCoords.lng }, storePin);
    if (delta !== null && delta > 0.25) {
      checks.push(
        makeCheck(
          "firestore.pickup_pin",
          "HL Road data",
          "WARN",
          `storefront pin differs from courier pickup pin by ~${delta} km; confirm the real shop GPS on the branch record before live dispatch`,
        ),
      );
    } else if (delta !== null) {
      checks.push(makeCheck("firestore.pickup_pin", "HL Road data", "PASS", `storefront/courier pins agree within ${delta} km`));
    }
  }

  const blockers = checks.filter((c) => c.status === "BLOCK").length;
  const warnings = checks.filter((c) => c.status === "WARN").length;
  return { checks, blockers, warnings, ok: blockers === 0 };
}

const STALE_LEGAL_MARKERS = [
  /1072X{6,}/i,
  /\[TO BE SUPPLIED/i,
  /privacy@burgonomics\.com/i,
  /nodal@burgonomics\.com/i,
  /Data Protection Officer/i,
];

export function evaluateEndpointSnapshot(snapshot) {
  const checks = [];
  const health = snapshot?.health;
  const healthOk = health?.status === 200 && health?.body?.status === "healthy";
  checks.push(
    healthOk
      ? makeCheck("live.health", "Production API", "PASS", `HTTP 200 healthy at ${health.body.timestamp || "now"}`)
      : makeCheck("live.health", "Production API", "BLOCK", `health check failed (HTTP ${health?.status ?? "error"})`),
  );

  const scope = snapshot?.menuScope;
  const scopeOk = scope?.status === 200 && scope?.body?.restId === HL_PETPOOJA_STORE_ID;
  checks.push(
    scopeOk
      ? makeCheck("live.menu_scope", "Production API", "PASS", `str_001 -> restId ${scope.body.restId}`)
      : makeCheck(
          "live.menu_scope",
          "Production API",
          "BLOCK",
          `GET /stores/str_001/menu-scope expected 200 restId ${HL_PETPOOJA_STORE_ID}, got HTTP ${scope?.status ?? "error"}${scope?.status === 503 ? " (PETPOOJA_ONLY gate is active until the full rollout)" : ""}`,
        ),
  );

  const cfg = snapshot?.checkoutConfig;
  const cfgProblems = [];
  if (cfg?.status !== 200) cfgProblems.push(`HTTP ${cfg?.status ?? "error"}`);
  else {
    if (cfg.body?.branchId !== HL_BRANCH_ID) cfgProblems.push(`branchId is ${String(cfg.body?.branchId)}`);
    if (cfg.body?.acceptsOnline !== true) cfgProblems.push("acceptsOnline is not true");
    if (Number(cfg.body?.pricing?.freeDeliveryThreshold) !== HL_FREE_DELIVERY_THRESHOLD_RUPEES) {
      cfgProblems.push(`freeDeliveryThreshold is ${cfg.body?.pricing?.freeDeliveryThreshold}`);
    }
  }
  checks.push(
    cfgProblems.length === 0
      ? makeCheck("live.checkout_config", "Production API", "PASS", "checkout-config returns branchId hl-road, acceptsOnline=true, threshold 300")
      : makeCheck("live.checkout_config", "Production API", "BLOCK", `GET /stores/str_001/checkout-config invalid: ${cfgProblems.join("; ")}`),
  );

  // Same facts scripts/verify-live-hosting.mjs asserts on the real terms page:
  // a non-empty body that states prices EXCLUDE GST and that GST is added at
  // checkout, with no stale markers. An HTTP 200 with an empty body is not
  // "fresh" - it proves nothing.
  const legal = snapshot?.legalTerms;
  const legalText = String(legal?.text ?? legal?.body ?? "").trim();
  const stale = STALE_LEGAL_MARKERS.filter((re) => re.test(legalText));
  const statesGstExclusive = /exclude[sd]?\s+GST/i.test(legalText);
  const statesAddedAtCheckout = /added\s+at\s+checkout/i.test(legalText);
  if (legal?.status !== 200) {
    checks.push(makeCheck("live.hosting_legal", "Production Hosting", "BLOCK", `GET /legal/terms failed (HTTP ${legal?.status ?? "error"})`));
  } else if (!legalText) {
    checks.push(makeCheck("live.hosting_legal", "Production Hosting", "BLOCK", "GET /legal/terms returned HTTP 200 with an empty body"));
  } else if (stale.length > 0) {
    checks.push(
      makeCheck(
        "live.hosting_legal",
        "Production Hosting",
        "BLOCK",
        "live /legal/terms still serves stale legal content; production hosting redeploy is pending owner APPLE_TEAM_ID + live Customer Razorpay/deploy credentials",
      ),
    );
  } else if (!statesGstExclusive || !statesAddedAtCheckout) {
    const missing = [
      statesGstExclusive ? null : "prices exclude GST",
      statesAddedAtCheckout ? null : "GST is added at checkout",
    ].filter(Boolean);
    checks.push(
      makeCheck(
        "live.hosting_legal",
        "Production Hosting",
        "BLOCK",
        `live /legal/terms does not state: ${missing.join(" and ")} (GST-exclusive pricing at checkout is required)`,
      ),
    );
  } else {
    checks.push(makeCheck("live.hosting_legal", "Production Hosting", "PASS", "live /legal/terms has no stale legal markers and states GST-exclusive pricing added at checkout"));
  }

  const blockers = checks.filter((c) => c.status === "BLOCK").length;
  const warnings = checks.filter((c) => c.status === "WARN").length;
  return { checks, blockers, warnings, ok: blockers === 0 };
}

// ---------------------------------------------------------------------------
// Live read-only readers (--live only)
// ---------------------------------------------------------------------------

function firestoreDecode(value) {
  if (!value || typeof value !== "object") return undefined;
  if ("stringValue" in value) return value.stringValue;
  if ("booleanValue" in value) return value.booleanValue;
  if ("integerValue" in value) {
    // Firestore integers are int64 strings: a value beyond Number.MAX_SAFE_INTEGER
    // would silently lose precision, so keep the exact string then.
    const raw = String(value.integerValue);
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) ? parsed : raw;
  }
  if ("doubleValue" in value) return Number(value.doubleValue);
  if ("timestampValue" in value) return value.timestampValue;
  if ("nullValue" in value) return null;
  if ("referenceValue" in value) return value.referenceValue;
  if ("bytesValue" in value) return value.bytesValue;
  if ("geoPointValue" in value) return { lat: value.geoPointValue.latitude, lng: value.geoPointValue.longitude };
  if ("mapValue" in value) return firestoreDecodeFields(value.mapValue?.fields || {});
  if ("arrayValue" in value) return (value.arrayValue.values || []).map(firestoreDecode);
  return undefined;
}

function firestoreDecodeFields(fields) {
  const out = {};
  for (const [key, value] of Object.entries(fields || {})) out[key] = firestoreDecode(value);
  return out;
}

function accessTokenFromEnvironment() {
  const direct = String(process.env.FIRESTORE_ACCESS_TOKEN || process.env.FIRESTORE_TOKEN || "").trim();
  if (direct) return direct;
  const result =
    process.platform === "win32"
      ? spawnSync("gcloud auth print-access-token", { encoding: "utf8", shell: true, timeout: 20000 })
      : spawnSync("gcloud", ["auth", "print-access-token"], { encoding: "utf8", timeout: 20000 });
  if (result.status === 0 && String(result.stdout || "").trim()) return String(result.stdout).trim();
  throw new Error("No Firestore read token: set FIRESTORE_ACCESS_TOKEN or authenticate gcloud");
}

function firestoreBase(project) {
  return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(project)}/databases/(default)/documents`;
}

async function firestoreGet(base, token, docPath) {
  const response = await fetch(`${base}/${docPath}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(20000),
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Firestore GET ${docPath} failed (HTTP ${response.status})`);
  const json = await response.json();
  return firestoreDecodeFields(json.fields || {});
}

async function firestoreList(base, token, collection, pageSize = 100) {
  const out = [];
  let pageToken = "";
  do {
    const params = new URLSearchParams({ pageSize: String(pageSize) });
    if (pageToken) params.set("pageToken", pageToken);
    const response = await fetch(`${base}/${collection}?${params}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(20000),
    });
    if (response.status === 404) return out;
    if (!response.ok) throw new Error(`Firestore list ${collection} failed (HTTP ${response.status})`);
    const json = await response.json();
    for (const doc of json.documents || []) {
      out.push({ id: doc.name.split("/").pop(), data: firestoreDecodeFields(doc.fields || {}) });
    }
    pageToken = json.nextPageToken || "";
  } while (pageToken && out.length < 5000);
  return out;
}

async function firestoreQuery(base, token, structuredQuery) {
  const response = await fetch(`${base}:runQuery`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ structuredQuery }),
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new Error(`Firestore query failed (HTTP ${response.status})`);
  const json = await response.json();
  return json
    .filter((row) => row.document)
    .map((row) => ({
      id: row.document.name.split("/").pop(),
      data: firestoreDecodeFields(row.document.fields || {}),
    }));
}

async function readRestProducts(base, token, restId) {
  const rows = await firestoreQuery(base, token, {
    from: [{ collectionId: "products" }],
    where: {
      fieldFilter: {
        field: { fieldPath: "restId" },
        op: "EQUAL",
        value: { stringValue: restId },
      },
    },
    limit: 300,
  });
  return rows.map((row) => row.data);
}

/**
 * Newest sync log FOR THIS BRANCH only: the collection is global (every store
 * writes to petpooja_sync_logs), so listing it and sorting in memory let a
 * busier store's newer row shadow hl-road's real latest. Server-side where +
 * orderBy + limit(1) mirrors functions/src/modules/petpooja/status.ts.
 */
async function readLatestSyncLog(base, token) {
  return firestoreQuery(base, token, {
    from: [{ collectionId: "petpooja_sync_logs" }],
    where: {
      fieldFilter: {
        field: { fieldPath: "storeId" },
        op: "EQUAL",
        value: { stringValue: HL_BRANCH_ID },
      },
    },
    orderBy: [{ field: { fieldPath: "createdAt" }, direction: "DESCENDING" }],
    limit: 1,
  });
}

export async function readProductionSnapshot() {
  const token = accessTokenFromEnvironment();
  const base = firestoreBase(PRODUCTION_PROJECT);
  const [branch, store, adminStore, adminPrivate, branchSecrets, appPricingDoc] = await Promise.all([
    firestoreGet(base, token, `branches/${HL_BRANCH_ID}`),
    firestoreGet(base, token, `stores/${HL_STORE_ID}`),
    firestoreGet(base, token, `admin_stores/${HL_STORE_ID}`),
    firestoreGet(base, token, `admin_stores_private/${HL_STORE_ID}`),
    firestoreGet(base, token, `branch_secrets/${HL_BRANCH_ID}`),
    firestoreGet(base, token, "app_settings/pricing"),
  ]);
  const appSettings = appPricingDoc ? { pricing: appPricingDoc } : null;
  const [posProducts, numericProducts, legacyProducts, syncLogs, auditRows, admins, users] = await Promise.all([
    readRestProducts(base, token, HL_PETPOOJA_STORE_ID),
    readRestProducts(base, token, HL_PETPOOJA_ALIAS),
    readRestProducts(base, token, HL_LEGACY_REST_ID),
    readLatestSyncLog(base, token),
    firestoreList(base, token, "pos_webhook_audits", 100),
    firestoreList(base, token, "admins", 100),
    firestoreList(base, token, "users", 100),
  ]);
  return {
    branch,
    store,
    adminStore,
    adminPrivate,
    branchSecrets,
    appSettings,
    posProducts,
    numericRestProductCount: numericProducts.length,
    legacyRestProductCount: legacyProducts.length,
    syncLogs,
    auditRows,
    admins,
    users,
  };
}

async function fetchPublic(url, timeoutMs = 20000) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    const text = await response.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    return { status: response.status, body, text };
  } catch (error) {
    return { status: null, body: null, text: "", error: error?.message || String(error) };
  }
}

export async function readEndpointSnapshot(api = PRODUCTION_API, hosting = PRODUCTION_HOSTING) {
  const [health, menuScope, checkoutConfig, legalTerms] = await Promise.all([
    fetchPublic(`${api}/health`),
    fetchPublic(`${api}/stores/${HL_STORE_ID}/menu-scope`),
    fetchPublic(`${api}/stores/${HL_STORE_ID}/checkout-config`),
    fetchPublic(`${hosting}/legal/terms`),
  ]);
  return { health, menuScope, checkoutConfig, legalTerms };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function printChecks(checks) {
  for (const check of checks) {
    console.log(`[${check.status.padEnd(5)}] ${check.area}: ${check.detail}`);
  }
}

async function main() {
  const args = process.argv.slice(2);
  const unknown = args.filter((arg) => arg !== "--live" && arg !== "--json");
  if (unknown.length > 0) {
    console.error("Usage: node scripts/release/hl-road-readiness.mjs [--live] [--json]");
    process.exitCode = 2;
    return;
  }
  const live = args.includes("--live");
  const json = args.includes("--json");

  const local = evaluateLocalReadiness(REPO_ROOT);
  let firestore = null;
  let endpoints = null;
  let liveError = null;

  if (live) {
    try {
      const snapshot = await readProductionSnapshot();
      firestore = evaluateFirestoreReadiness(snapshot);
    } catch (error) {
      liveError = `Firestore readiness read failed: ${error?.message || String(error)}`;
    }
    try {
      const snapshot = await readEndpointSnapshot();
      endpoints = evaluateEndpointSnapshot(snapshot);
    } catch (error) {
      liveError = liveError
        ? `${liveError}; public endpoint check failed: ${error?.message || String(error)}`
        : `Public endpoint check failed: ${error?.message || String(error)}`;
    }
  }

  if (json) {
    console.log(JSON.stringify({ local, firestore, endpoints, liveError }, null, 2));
  } else {
    console.log("HL Road real-branch launch readiness (read-only)");
    console.log("\nLocal production profile:");
    printChecks(local.checks);
    if (live) {
      console.log("\nProduction Firestore (read-only):");
      if (firestore) printChecks(firestore.checks);
      console.log("\nProduction public endpoints (read-only):");
      if (endpoints) printChecks(endpoints.checks);
      if (liveError) console.log(`[BLOCK] live.read: ${liveError}`);
    } else {
      console.log("\nLive Firestore + production API checks skipped (pass --live).");
    }
    const all = [local, firestore, endpoints].filter(Boolean).flatMap((part) => part.checks);
    const blockChecks = all.filter((c) => c.status === "BLOCK").length;
    const warnings = all.filter((c) => c.status === "WARN").length;
    // One counter for the summary and the exit code: a live read error is an
    // extra blocker that has no check object of its own.
    const blockers = blockChecks + (liveError ? 1 : 0);
    console.log(`\nSummary: ${all.length - blockChecks - warnings} passed, ${warnings} warning(s), ${blockers} blocker(s) - ${blockers === 0 ? "READY" : "NOT READY"}`);
  }

  const blockers = local.blockers + (firestore?.blockers || 0) + (endpoints?.blockers || 0) + (liveError ? 1 : 0);
  // Set the code and return instead of process.exit(): an exit can truncate
  // buffered stdout (the --json document) on some platforms.
  process.exitCode = blockers === 0 ? 0 : 1;
}

// Same main-module guard shape as release/check-release-secrets.mjs: comparing
// the resolved paths broke under symlinks/case differences on Windows.
const isMain = process.argv[1]?.endsWith("hl-road-readiness.mjs") ?? false;
if (isMain) {
  main().catch((error) => {
    console.error(`::error:: HL Road readiness failed: ${error?.message || String(error)}`);
    process.exitCode = 2;
  });
}
