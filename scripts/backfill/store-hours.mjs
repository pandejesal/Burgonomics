#!/usr/bin/env node
/**
 * ONE-OFF resumable backfill: derive `hours` for storefront docs that have
 * none, from the linked branch's `operatingHours` — only when that branch is
 * explicitly active and both time strings parse. Stores with no trustworthy
 * source are SKIPPED with a reason; hours are never invented.
 *
 * Collections scanned: `stores`, `admin_stores` (both are storefront docs;
 * the customer app falls back from one to the other). Branch link:
 * `partnerBranchId` then `branchId` on the storefront, then the private copy
 * in `admin_stores_private/{storeId}` (ids were moved off the public docs).
 *
 * Mode: BACKFILL_MODE=plan (default, read-only) | apply. `--plan`/`--apply`
 * flags override the env. `--project <id>` is required for any run and is
 * allowlisted: staging `burgonomics-7faa8` only, unless ALLOW_PRODUCTION=1
 * also permits `burgonomics-prod`. Any other project is refused before any
 * network call.
 *
 * Apply is resumable: `--receipt <file>` is required, is written (tmp +
 * rename) before the first write and refreshed after every store. Re-running
 * with the same receipt skips entries already `"applied"`, and every write
 * re-reads the doc and re-checks it still has no hours, so a re-run over a
 * finished storefront is a no-op. Receipts hold the derived hours (not
 * secret, but keep them with the run record).
 *
 * Backend: Firestore REST (same auth approach as
 * scripts/pilot-20261128/seed-outlet-hours.mjs — firebase-admin is not
 * resolvable from scripts/). Writes use PATCH with
 * updateMask.fieldPaths=hours + currentDocument.exists=true: never creates a
 * document, never touches another field.
 *
 * Usage:
 *   BACKFILL_MODE=plan  node scripts/backfill/store-hours.mjs --project burgonomics-7faa8
 *   BACKFILL_MODE=apply node scripts/backfill/store-hours.mjs --project burgonomics-7faa8 --receipt ./store-hours-receipt.json
 */
import { readFileSync, mkdirSync, renameSync, writeFileSync, existsSync } from 'node:fs';
import { resolve as resolvePath, dirname } from 'node:path';
import { createSign } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const STOREFRONT_COLLECTIONS = Object.freeze(['stores', 'admin_stores']);
export const BRANCH_COLLECTION = 'branches';
export const PRIVATE_COLLECTION = 'admin_stores_private';
export const STAGING_PROJECT = 'burgonomics-7faa8';
export const PRODUCTION_PROJECT = 'burgonomics-prod';

const FIRESTORE_BASE = 'https://firestore.googleapis.com/v1';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/datastore';

export class StoreHoursError extends Error {
  constructor(message, code = 'STORE_HOURS_ERROR') {
    super(message);
    this.name = 'StoreHoursError';
    this.code = code;
  }
}

/**
 * Mirrors the app parser (core/constants/operatingHours.ts parseHourMinute):
 * "11:00 AM", "08:00", "8" all parse; "13:00 PM", "24:00", junk do not.
 * Returns minutes past midnight, or null.
 */
export function parseTimeMinutes(value) {
  if (typeof value !== 'string') return null;
  const match = /^\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*$/i.exec(value);
  if (!match) return null;
  const rawHour = Number(match[1]);
  const minute = Number(match[2] ?? '0');
  if (!Number.isInteger(rawHour) || !Number.isInteger(minute) || minute < 0 || minute > 59) return null;
  const meridiem = match[3]?.toLowerCase();
  let hour = rawHour;
  if (meridiem) {
    if (rawHour < 1 || rawHour > 12) return null;
    hour = (rawHour % 12) + (meridiem === 'pm' ? 12 : 0);
  } else if (rawHour > 23) {
    return null;
  }
  return hour * 60 + minute;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

/** Both times parse and differ (an open==close window is unusable). */
export function parseHoursPair(candidate) {
  if (!isPlainObject(candidate)) return null;
  const open = nonEmptyString(candidate.open);
  const close = nonEmptyString(candidate.close);
  if (!open || !close) return null;
  const openMinutes = parseTimeMinutes(open);
  const closeMinutes = parseTimeMinutes(close);
  if (openMinutes === null || closeMinutes === null || openMinutes === closeMinutes) return null;
  // Preserve the branch's own strings verbatim (trimmed): both 12-hour and
  // 24-hour forms are already stored across storefronts and the app parses both.
  return Object.freeze({ open, close });
}

/**
 * An existing `hours` value counts as "has hours" unless it is absent/null,
 * an empty object, or an object whose open/close are both blank — those are
 * the only shapes this backfill may fill. Anything else present (valid or
 * not) is never overwritten.
 */
function existingHoursState(storeData) {
  const hours = storeData?.hours;
  if (hours === undefined || hours === null) return 'missing';
  if (isPlainObject(hours) && !nonEmptyString(hours.open) && !nonEmptyString(hours.close)) return 'missing';
  return parseHoursPair(hours) ? 'valid' : 'invalid';
}

function linkedBranchId(storeData) {
  return nonEmptyString(storeData?.partnerBranchId) ?? nonEmptyString(storeData?.branchId);
}

/**
 * Explicit evidence only. A branch contradicting itself (active:true but
 * status:"closed") is treated as inactive — fail toward skipping.
 */
function branchActiveState(branchData) {
  const status = typeof branchData?.status === 'string' ? branchData.status.trim().toLowerCase() : '';
  const explicitlyInactive =
    branchData?.active === false ||
    status === 'inactive' || status === 'closed' || status === 'paused';
  if (explicitlyInactive) return 'inactive';
  if (branchData?.active === true || status === 'active' || status === 'open') return 'active';
  return 'unproven';
}

/**
 * Pure mapping: (storefront data, linked branch data | null) -> decision.
 * Returns { action: 'apply', branchId, hours } or
 * { action: 'skip', branchId: string|null, reason }.
 * `branchData === null` means the linked branch doc does not exist.
 */
export function deriveStoreHours(storeData, branchData) {
  const store = isPlainObject(storeData) ? storeData : {};
  const existing = existingHoursState(store);
  if (existing === 'valid') return { action: 'skip', branchId: linkedBranchId(store), reason: 'already_has_hours' };
  if (existing === 'invalid') return { action: 'skip', branchId: linkedBranchId(store), reason: 'existing_hours_invalid_never_overwrite' };

  const branchId = linkedBranchId(store);
  if (!branchId) return { action: 'skip', branchId: null, reason: 'no_linked_branch' };
  if (branchData === null || branchData === undefined) return { action: 'skip', branchId, reason: 'linked_branch_not_found' };

  const activeState = branchActiveState(branchData);
  if (activeState === 'inactive') return { action: 'skip', branchId, reason: 'branch_not_active' };
  if (activeState === 'unproven') return { action: 'skip', branchId, reason: 'branch_activity_unproven' };

  if (!isPlainObject(branchData.operatingHours)) return { action: 'skip', branchId, reason: 'branch_has_no_operating_hours' };
  const hours = parseHoursPair(branchData.operatingHours);
  if (!hours) return { action: 'skip', branchId, reason: 'branch_operating_hours_unparseable' };
  return { action: 'apply', branchId, hours };
}

/** Allowlist gate. Runs before any credential or network use. */
export function assertProjectAllowed(project, env = process.env) {
  if (typeof project !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(project)) {
    throw new StoreHoursError('--project <id> is required and must be a plain project id.');
  }
  if (project === STAGING_PROJECT) return 'staging';
  if (project === PRODUCTION_PROJECT) {
    if (env.ALLOW_PRODUCTION === '1') return 'production';
    throw new StoreHoursError(`Refusing production project ${PRODUCTION_PROJECT}: set ALLOW_PRODUCTION=1 to opt in.`);
  }
  throw new StoreHoursError(`Refusing non-allowlisted project "${project}". Only ${STAGING_PROJECT} is allowed (production needs ALLOW_PRODUCTION=1).`);
}

export function resolveMode(argv, env = process.env) {
  const fromEnv = env.BACKFILL_MODE;
  if (fromEnv !== undefined && fromEnv !== 'plan' && fromEnv !== 'apply') {
    throw new StoreHoursError(`BACKFILL_MODE must be "plan" or "apply", got ${JSON.stringify(fromEnv)}.`);
  }
  let mode = fromEnv ?? 'plan';
  for (const arg of argv) {
    if (arg === '--apply') mode = 'apply';
    else if (arg === '--plan') mode = 'plan';
  }
  return mode;
}

function parseArgs(argv) {
  const opts = { project: undefined, receipt: undefined };
  const valueFlags = new Set(['project', 'receipt']);
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--apply' || token === '--plan' || token === '--help') {
      opts[token.slice(2)] = true;
      continue;
    }
    if (!token.startsWith('--')) throw new StoreHoursError(`Unexpected argument ${JSON.stringify(token)}.`);
    const body = token.slice(2);
    const eq = body.indexOf('=');
    const key = eq === -1 ? body : body.slice(0, eq);
    if (!valueFlags.has(key)) throw new StoreHoursError(`Unknown flag --${key}.`);
    let value = eq === -1 ? undefined : body.slice(eq + 1);
    if (value === undefined) value = argv[++i];
    if (!value || value.startsWith('--')) throw new StoreHoursError(`Missing value for --${key}.`);
    opts[key] = value;
  }
  return opts;
}

// --- Firestore REST (duplicated minimal helpers: the pilot script runs its
// main() on import, so it cannot be imported from here) ---

function decodeValue(value) {
  if (!value || typeof value !== 'object') return undefined;
  if ('stringValue' in value) return value.stringValue;
  if ('booleanValue' in value) return value.booleanValue;
  if ('integerValue' in value) return Number(value.integerValue);
  if ('doubleValue' in value) return Number(value.doubleValue);
  if ('nullValue' in value) return null;
  if ('timestampValue' in value) return value.timestampValue;
  if ('mapValue' in value) return decodeFields(value.mapValue?.fields ?? {});
  if ('arrayValue' in value) return (value.arrayValue.values ?? []).map(decodeValue);
  return undefined;
}

function decodeFields(fields) {
  const result = {};
  for (const [key, value] of Object.entries(fields ?? {})) {
    const decoded = decodeValue(value);
    if (decoded !== undefined) result[key] = decoded;
  }
  return result;
}

async function getAccessToken() {
  const direct = process.env.FIRESTORE_ACCESS_TOKEN;
  if (direct && direct.trim()) return direct.trim();
  const credentialPath = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  if (!credentialPath) throw new StoreHoursError('No credentials available (set FIRESTORE_ACCESS_TOKEN or GOOGLE_APPLICATION_CREDENTIALS).');
  let credentials;
  try {
    credentials = JSON.parse(readFileSync(resolvePath(credentialPath), 'utf8'));
  } catch {
    throw new StoreHoursError('Credentials file could not be read or parsed.');
  }
  if (typeof credentials.client_email !== 'string' || typeof credentials.private_key !== 'string') {
    throw new StoreHoursError('Credentials file is not a service account.');
  }
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ iss: credentials.client_email, scope: SCOPE, aud: TOKEN_URL, iat: now, exp: now + 3600 })).toString('base64url');
  const unsigned = `${header}.${payload}`;
  let signature;
  try {
    const signer = createSign('RSA-SHA256');
    signer.update(unsigned);
    signature = signer.sign(credentials.private_key, 'base64url');
  } catch {
    throw new StoreHoursError('Could not sign the service-account assertion.');
  }
  let response;
  try {
    response = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${signature}` }).toString(),
    });
  } catch {
    throw new StoreHoursError('Token request failed (network error).');
  }
  if (!response.ok) throw new StoreHoursError(`Token request failed (HTTP ${response.status}).`);
  const tokenResponse = await response.json().catch(() => null);
  if (typeof tokenResponse?.access_token !== 'string' || !tokenResponse.access_token) {
    throw new StoreHoursError('Token response contained no access token.');
  }
  return tokenResponse.access_token;
}

function docUrl(project, collection, docId) {
  return `${FIRESTORE_BASE}/projects/${encodeURIComponent(project)}/databases/(default)/documents/${encodeURIComponent(collection)}/${encodeURIComponent(docId)}`;
}

function collectionUrl(project, collection) {
  return `${FIRESTORE_BASE}/projects/${encodeURIComponent(project)}/databases/(default)/documents/${encodeURIComponent(collection)}`;
}

async function firestoreRequest(url, token, method, body) {
  let response;
  try {
    response = await fetch(url, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  } catch {
    throw new StoreHoursError('Firestore request failed (network error).');
  }
  if (response.status === 404) return { status: 404, body: null };
  if (!response.ok) throw new StoreHoursError(`Firestore request failed (HTTP ${response.status}).`);
  return { status: response.status, body: await response.json().catch(() => ({})) };
}

async function getDoc(project, token, collection, docId) {
  const { status, body } = await firestoreRequest(docUrl(project, collection, docId), token, 'GET');
  if (status === 404) return null;
  return decodeFields(body?.fields ?? {});
}

async function listCollection(project, token, collection) {
  const docs = [];
  let pageToken;
  for (;;) {
    const query = new URLSearchParams({ pageSize: '300' });
    if (pageToken) query.set('pageToken', pageToken);
    const { body } = await firestoreRequest(`${collectionUrl(project, collection)}?${query}`, token, 'GET');
    for (const doc of body?.documents ?? []) {
      const name = typeof doc.name === 'string' ? doc.name : '';
      const id = name.split('/').pop();
      if (id) docs.push({ id, data: decodeFields(doc.fields ?? {}) });
    }
    pageToken = body?.nextPageToken;
    if (!pageToken) break;
  }
  return docs;
}

function hoursToFirestore(hours) {
  return {
    fields: {
      hours: {
        mapValue: {
          fields: {
            open: { stringValue: hours.open },
            close: { stringValue: hours.close },
          },
        },
      },
    },
  };
}

function loadReceipt(receiptPath, project) {
  if (!existsSync(receiptPath)) return { createdAt: new Date().toISOString(), project, mode: 'apply', entries: [] };
  const parsed = JSON.parse(readFileSync(receiptPath, 'utf8'));
  if (parsed?.project !== project) throw new StoreHoursError('Receipt belongs to a different project; refusing to resume from it.');
  if (!Array.isArray(parsed.entries)) throw new StoreHoursError('Receipt is malformed (no entries array).');
  parsed.mode = 'apply';
  return parsed;
}

function writeReceipt(receiptPath, receipt) {
  const dir = dirname(receiptPath);
  if (dir && dir !== '.') mkdirSync(dir, { recursive: true });
  const target = `${receiptPath}.tmp`;
  writeFileSync(target, JSON.stringify(receipt, null, 2), 'utf8');
  renameSync(target, receiptPath);
}

function printHelp() {
  console.log('Usage: BACKFILL_MODE=plan|apply node scripts/backfill/store-hours.mjs --project <id> [--receipt <file>] [--apply|--plan]');
  console.log('  Default mode is plan (dry-run, zero writes). Apply requires --receipt for resumability.');
  console.log(`  Projects: ${STAGING_PROJECT} only, unless ALLOW_PRODUCTION=1 permits ${PRODUCTION_PROJECT}.`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { printHelp(); return 0; }
  const mode = resolveMode(process.argv.slice(2));
  const target = assertProjectAllowed(opts.project); // before any credential/network use
  if (mode === 'apply' && !opts.receipt) throw new StoreHoursError('Apply mode requires --receipt <file> (resumable per-store record).');

  const token = await getAccessToken();
  const receipt = mode === 'apply' ? loadReceipt(resolvePath(opts.receipt), opts.project) : null;
  const done = new Set((receipt?.entries ?? []).filter((e) => e.appliedAt).map((e) => `${e.collection}/${e.storeId}`));

  const summary = { mode, target, project: opts.project, scanned: 0, planned: 0, applied: 0, skipped: 0, alreadyDone: 0, entries: [] };
  const record = (entry) => {
    summary.entries.push(entry);
    if (entry.action === 'apply') summary.planned += 1;
    else if (entry.action === 'applied') summary.applied += 1;
    else summary.skipped += 1;
    if (receipt) {
      const at = receipt.entries.findIndex((e) => e.collection === entry.collection && e.storeId === entry.storeId);
      const stored = { ...entry, updatedAt: new Date().toISOString() };
      if (at === -1) receipt.entries.push(stored);
      else receipt.entries[at] = stored;
      writeReceipt(resolvePath(opts.receipt), receipt);
    }
  };

  for (const collection of STOREFRONT_COLLECTIONS) {
    for (const storefront of await listCollection(opts.project, token, collection)) {
      summary.scanned += 1;
      const key = `${collection}/${storefront.id}`;
      if (done.has(key)) { summary.alreadyDone += 1; continue; }

      // Private-first link fallback: partnerBranchId/branchId may have been
      // moved to admin_stores_private/{storeId}.
      let storeData = storefront.data;
      if (!linkedBranchId(storeData)) {
        const priv = await getDoc(opts.project, token, PRIVATE_COLLECTION, storefront.id);
        if (priv) storeData = { ...storeData, partnerBranchId: priv.partnerBranchId ?? priv.branchId ?? storeData.partnerBranchId };
      }
      const probe = deriveStoreHours(storeData, null); // link/existing-hours checks only
      const branchId = probe.branchId;
      const branchData = branchId ? await getDoc(opts.project, token, BRANCH_COLLECTION, branchId) : null;
      const decision = deriveStoreHours(storeData, branchData);

      if (decision.action === 'skip') {
        record({ collection, storeId: storefront.id, branchId: decision.branchId, action: 'skipped', reason: decision.reason });
        continue;
      }
      if (mode === 'plan') {
        record({ collection, storeId: storefront.id, branchId: decision.branchId, action: 'apply', reason: 'would_derive_from_branch', hours: decision.hours });
        continue;
      }
      // Apply: re-read immediately before writing so a concurrent edit that
      // added hours wins; the decision is re-derived from both fresh docs.
      const freshStore = await getDoc(opts.project, token, collection, storefront.id);
      if (!freshStore) {
        record({ collection, storeId: storefront.id, branchId: decision.branchId, action: 'skipped', reason: 'storefront_vanished' });
        continue;
      }
      const freshBranch = await getDoc(opts.project, token, BRANCH_COLLECTION, decision.branchId);
      const fresh = deriveStoreHours(freshStore, freshBranch);
      if (fresh.action !== 'apply') {
        record({ collection, storeId: storefront.id, branchId: decision.branchId, action: 'skipped', reason: `recheck_${fresh.reason}` });
        continue;
      }
      const url = `${docUrl(opts.project, collection, storefront.id)}?updateMask.fieldPaths=hours&currentDocument.exists=true`;
      const { status } = await firestoreRequest(url, token, 'PATCH', hoursToFirestore(fresh.hours));
      if (status === 404) {
        record({ collection, storeId: storefront.id, branchId: decision.branchId, action: 'skipped', reason: 'storefront_vanished' });
        continue;
      }
      record({ collection, storeId: storefront.id, branchId: decision.branchId, action: 'applied', reason: 'derived_from_branch_operating_hours', hours: fresh.hours, appliedAt: new Date().toISOString() });
    }
  }

  console.log(JSON.stringify({ ...summary, entries: summary.entries }));
  return 0;
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(resolvePath(process.argv[1])).href;
if (invokedDirectly) {
  main().then(
    (code) => { process.exitCode = code; },
    (error) => {
      console.error(`[store-hours] failed: ${error instanceof StoreHoursError ? error.message : 'unexpected error (details withheld)'}`);
      process.exitCode = 2;
    },
  );
}
