#!/usr/bin/env node
/**
 * Read-only staff-access preflight for the rules in firestore.rules.
 *
 * Mirrors hasRole() (role must be an EXACT member of the staff list in an
 * admins/{uid} doc) and staffActive() (users/{uid} must exist with
 * active === true). The token claims are read only to detect drift: the
 * deployed registry-only rules ignore claims, so a stale claim alone cannot
 * grant or deny Firestore access.
 *
 * GET requests only. No writes, no deploys, no token refresh, and nothing
 * that can identify a person is printed: no email, phone, display name or
 * raw uid, only sha256(uid) truncated to 8 hex chars.
 *
 * Usage:
 *   node scripts/audit-staff-rule-access.mjs --project burgonomics-prod
 *   node scripts/audit-staff-rule-access.mjs --project=burgonomics-7faa8
 *   node scripts/audit-staff-rule-access.mjs --help
 *
 * Exit codes: 0 no rule denials, 1 one or more accounts would be denied,
 * 2 usage error or a failed read. `--project` is mandatory; there is no
 * default project and .firebaserc is deliberately not consulted.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

/** Keep in sync with staffRoles()/brandRoles() in firestore.rules. */
export const STAFF_ROLES = Object.freeze([
  "brand_owner",
  "developer",
  "support",
  "regional_manager",
  "branch_owner",
  "branch_staff",
]);

export const CLASSIFICATIONS = Object.freeze([
  "OK",
  "MISSING_ADMINS",
  "ROLE_MISMATCH",
  "INACTIVE_OR_MISSING_USERS",
  "ADMIN_DOC_NO_STAFF_CLAIM",
  "ORPHAN",
  "CASE_VARIANT_ROLE",
]);

/** Denials under the deployed hasRole()/staffActive() conjunction. */
const DENIED_BY_RULES = new Set([
  "MISSING_ADMINS",
  "ROLE_MISMATCH",
  "INACTIVE_OR_MISSING_USERS",
  "ORPHAN",
  "CASE_VARIANT_ROLE",
]);

const USAGE =
  "usage: node scripts/audit-staff-rule-access.mjs --project <firebase-project-id>\n" +
  "  --project <id>  required; the exact Firebase project to audit (no default)\n" +
  "  --help          show this message\n" +
  "  read-only: GET only, credentials from gcloud application-default credentials (ADC)";

const PROJECT_RE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;

export class AuditInputError extends Error {
  constructor(message) {
    super(message);
    this.name = "AuditInputError";
  }
}

export function parseArgs(argv) {
  let project = null;
  let help = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--project") {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) throw new AuditInputError("--project needs a value");
      project = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("--project=")) {
      project = arg.slice("--project=".length);
      continue;
    }
    throw new AuditInputError(`unknown argument: ${arg}`);
  }
  if (!help && !project) throw new AuditInputError("--project is required (refusing to guess a project)");
  if (project !== null && !PROJECT_RE.test(project)) {
    throw new AuditInputError("--project is not a valid Firebase project id");
  }
  return { project, help };
}

export function shortUidHash(uid) {
  return createHash("sha256").update(String(uid), "utf8").digest("hex").slice(0, 8);
}

export function parseClaims(raw) {
  if (!raw) return {};
  let value = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

/** Claim strings are drift signals only; they never authorise anything here. */
function hasStaffClaim(claims) {
  if (claims.isStaff === true || claims.isBrandAdmin === true) return true;
  const roles = Array.isArray(claims.roles) ? claims.roles : [claims.role];
  return roles.some((role) => {
    if (typeof role !== "string") return false;
    const normalised = role.trim().toLowerCase();
    return STAFF_ROLES.includes(normalised);
  });
}

/**
 * Pure classification. `hasAdminDoc` is existence (separate from a missing
 * role field), `active` is users/{uid}.active === true, null if that doc is
 * absent. Undefined/non-string roles are ROLE_MISMATCH: hasRole() fails closed.
 */
export function classify({ hasAuthUser, disabled, claims, hasAdminDoc, adminRole, active }) {
  if (!hasAuthUser) return "ORPHAN";
  const staffClaim = hasStaffClaim(claims);
  if (!hasAdminDoc) return staffClaim ? "MISSING_ADMINS" : "OK";
  if (typeof adminRole !== "string" || adminRole.trim() === "") return "ROLE_MISMATCH";
  if (!STAFF_ROLES.includes(adminRole)) {
    if (STAFF_ROLES.includes(adminRole.trim().toLowerCase())) return "CASE_VARIANT_ROLE";
    return "ROLE_MISMATCH";
  }
  if (active !== true || disabled === true) return "INACTIVE_OR_MISSING_USERS";
  return staffClaim ? "OK" : "ADMIN_DOC_NO_STAFF_CLAIM";
}

/** Aggregate-only report: counts, hashed uids and classifications. */
export function buildReport(records) {
  const counts = Object.fromEntries(CLASSIFICATIONS.map((name) => [name, 0]));
  for (const record of records) counts[record.classification] += 1;
  const denied = records.filter((record) => DENIED_BY_RULES.has(record.classification)).length;
  const lines = [
    "classification counts:",
    ...CLASSIFICATIONS.map((name) => `  ${name}: ${counts[name]}`),
    "sha256(uid)[:8]  classification",
    ...records.map((record) => `  ${record.hash}  ${record.classification}`),
    `rule denials: ${denied}`,
  ];
  return { lines, denied, counts };
}

/** True when argv[1] names this script, regardless of symlink/case spelling. */
export function isMainEntry(argv1) {
  return typeof argv1 === "string" && argv1.toLowerCase().endsWith("audit-staff-rule-access.mjs");
}

/**
 * Classify ADC credentials without invoking the network: GOOGLE_APPLICATION_CREDENTIALS
 * pointing at a service_account JSON (GitHub deploy lanes) does not need a user
 * project header; local gcloud user ADC does. Unknown/malformed files fail
 * closed to service_account so no extra quota-project permission is demanded.
 */
export function adcCredentialKind(env = process.env, read = readFileSync) {
  const file = env.GOOGLE_APPLICATION_CREDENTIALS;
  if (!file) return "authorized_user";
  try {
    const parsed = JSON.parse(read(file, "utf8"));
    return parsed?.type === "service_account" ? "service_account" : "authorized_user";
  } catch {
    return "service_account";
  }
}

/**
 * Request headers for the GET calls. `x-goog-user-project` is only for user
 * ADC; sending it with a service-account token requires serviceusage.services.use
 * on the project and gets identitytoolkit calls denied with USER_PROJECT_DENIED.
 */
export function authHeaders(token, project, adcKind = "authorized_user") {
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
  };
  if (adcKind !== "service_account") headers["x-goog-user-project"] = project;
  return headers;
}

/** Command that prints an ADC access token without a shell where possible. */
export function adcTokenInvocation(platform = process.platform, env = process.env) {
  if (platform === "win32") {
    return {
      command: env.ComSpec || "cmd.exe",
      args: ["/d", "/s", "/c", "gcloud auth application-default print-access-token"],
    };
  }
  // POSIX (GitHub ubuntu runners, macOS): invoke gcloud directly; cmd.exe does
  // not exist there and the Windows-only ComSpec fallback would fail closed.
  return { command: "gcloud", args: ["auth", "application-default", "print-access-token"] };
}

/** ADC token via the installed gcloud CLI; the token itself is never printed. */
export function adcToken(exec = execFileSync, platform = process.platform, env = process.env) {
  try {
    const { command, args } = adcTokenInvocation(platform, env);
    const output = exec(command, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const token = output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).pop();
    if (!token || /\s/.test(token)) throw new Error("unexpected ADC output");
    return token;
  } catch {
    throw new AuditInputError("could not obtain an ADC token (gcloud auth application-default login?)");
  }
}

/**
 * GET only. `label` replaces the URL in errors so a raw uid never reaches
 * output. A 404 is a missing document ONLY when the caller allows it (the
 * single-document users/{uid} active read) AND the body is a Firestore JSON
 * NOT_FOUND error. An HTML 404 from a proxy or a wrong path is a hard failure,
 * and list calls (auth accounts / admins collection) never allow a 404: a
 * nonexistent or misnamed project must fail the audit instead of returning
 * empty lists and a false PASS.
 */
async function getJson(url, token, label, project, adcKind, { allowNotFound = false } = {}) {
  let response;
  try {
    response = await fetch(url, {
      method: "GET",
      headers: authHeaders(token, project, adcKind),
      redirect: "error",
    });
  } catch {
    throw new Error(`read failed: ${label}`);
  }
  const text = await response.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`unexpected non-JSON response: ${label} (HTTP ${response.status})`);
  }
  if (response.status === 404) {
    if (allowNotFound && json?.error?.status === "NOT_FOUND") return null;
    throw new Error(`read failed: ${label} (HTTP 404)`);
  }
  if (!response.ok) {
    throw new Error(`read failed: ${label} (HTTP ${response.status} ${json?.error?.status ?? ""})`.trim());
  }
  return json;
}

async function listAuthUsers(project, token, adcKind) {
  const users = [];
  let pageToken;
  do {
    const params = new URLSearchParams({ maxResults: "1000" });
    if (pageToken) params.set("pageToken", pageToken);
    const data = await getJson(
      `https://identitytoolkit.googleapis.com/v1/projects/${encodeURIComponent(project)}/accounts:batchGet?${params}`,
      token,
      "auth accounts:batchGet",
      project,
      adcKind,
    );
    for (const user of data?.users ?? []) {
      if (typeof user?.localId === "string") {
        users.push({
          uid: user.localId,
          claims: parseClaims(user.customAttributes),
          disabled: user.disabled === true,
        });
      }
    }
    pageToken = data?.nextPageToken;
  } while (pageToken);
  return users;
}

async function listAdmins(project, token, adcKind) {
  const admins = new Map();
  const base = firestoreBase(project);
  let pageToken;
  do {
    // A collection is listed by GET on the collection path; `collectionId`
    // is a path segment here, not a query parameter.
    const params = new URLSearchParams({ pageSize: "1000" });
    if (pageToken) params.set("pageToken", pageToken);
    const data = await getJson(
      `${base}/admins?${params}`,
      token,
      "firestore admins list",
      project,
      adcKind,
    );
    for (const doc of data?.documents ?? []) {
      const uid = typeof doc.name === "string" ? doc.name.split("/").pop() : null;
      if (uid) admins.set(uid, doc.fields?.role?.stringValue ?? null);
    }
    pageToken = data?.nextPageToken;
  } while (pageToken);
  return admins;
}

const firestoreBase = (project) =>
  `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(project)}/databases/(default)/documents`;

async function readActive(project, token, uid, cache, adcKind) {
  if (cache.has(uid)) return cache.get(uid);
  const data = await getJson(
    `${firestoreBase(project)}/users/${encodeURIComponent(uid)}?mask.fieldPaths=active`,
    token,
    "firestore users/{uid} active",
    project,
    adcKind,
    { allowNotFound: true },
  );
  const active = data === null ? null : data.fields?.active?.booleanValue === true;
  cache.set(uid, active);
  return active;
}

export async function audit(project, token, adcKind = adcCredentialKind()) {
  const [users, admins] = await Promise.all([
    listAuthUsers(project, token, adcKind),
    listAdmins(project, token, adcKind),
  ]);
  const usersById = new Map(users.map((user) => [user.uid, user]));
  const activeCache = new Map();
  const records = [];
  let profilesChecked = 0;

  for (const uid of new Set([...usersById.keys(), ...admins.keys()])) {
    const user = usersById.get(uid);
    const hasAdminDoc = admins.has(uid);
    const adminRole = hasAdminDoc ? admins.get(uid) : null;
    const claims = user?.claims ?? {};
    const needsProfile = hasAdminDoc || hasStaffClaim(claims);
    const classification = classify({
      hasAuthUser: Boolean(user),
      disabled: user?.disabled === true,
      claims,
      hasAdminDoc,
      adminRole,
      active: needsProfile
        ? await readActive(project, token, uid, activeCache, adcKind)
        : null,
    });
    if (needsProfile) profilesChecked += 1;
    records.push({ hash: shortUidHash(uid), classification });
  }
  records.sort((left, right) => left.hash.localeCompare(right.hash));
  const report = buildReport(records);
  return {
    totals: { authUsers: users.length, adminsDocs: admins.size, profilesChecked },
    ...report,
  };
}

export async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(error.message);
    console.error(USAGE);
    return 2;
  }
  if (options.help) {
    console.log(USAGE);
    return 0;
  }

  let result;
  try {
    const token = adcToken();
    result = await audit(options.project, token);
  } catch (error) {
    console.error(`ERROR: ${error.message}`);
    return 2;
  }

  console.log(`project: ${options.project} (read-only, ADC, GET only)`);
  console.log(`auth users: ${result.totals.authUsers}`);
  console.log(`admins docs: ${result.totals.adminsDocs}`);
  console.log(`users/{uid} active reads: ${result.totals.profilesChecked}`);
  for (const line of result.lines) console.log(line);
  console.log(result.denied === 0 ? "result: PASS" : "result: FAIL (deploy these rules only after remediation)");
  return result.denied === 0 ? 0 : 1;
}

if (isMainEntry(process.argv[1])) {
  process.exitCode = await main();
}
