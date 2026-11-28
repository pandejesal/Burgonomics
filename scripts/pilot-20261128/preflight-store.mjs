#!/usr/bin/env node
// Read-only tool. The only POST is the OAuth token exchange with Google Identity; every Firestore request is GET. This tool cannot create, update or delete a document.
import { readFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { createSign } from 'node:crypto';

const FIRESTORE_BASE = 'https://firestore.googleapis.com/v1';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/datastore';
// BOTH formats are legitimate and both exist in the database (measured 28 Nov
// 2026: all 25 branches/*.operatingHours and stores/demo.hours use 12-hour,
// stores/str_003.hours used 24-hour). The customer app's parser
// (core/constants/operatingHours.ts:101) accepts either, so a preflight that
// only accepted 24-hour reported a real, working document as FAIL.
const HOUR_24_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const HOUR_12_RE = /^(0?[1-9]|1[0-2]):[0-5]\d\s*[AaPp][Mm]$/;
const HOUR_RE = { test: (value) => HOUR_24_RE.test(value) || HOUR_12_RE.test(value) };
const ID_RE = /^[A-Za-z0-9_.~+-]{1,256}$/;
const PROJECT_RE = /^[A-Za-z0-9_-]{1,64}$/;
const USAGE = 'Usage: node scripts/pilot-20261128/preflight-store.mjs --project <id> --store <id> [--branch <id>]';
const PRICING_KEYS = ['gstRate', 'packingChargePerItem', 'deliveryFeeFlat', 'freeDeliveryThreshold', 'minOrderAmount'];

class PreflightError extends Error {
  constructor(message, code = 'PREFLIGHT_ERROR') {
    super(message);
    this.name = 'PreflightError';
    this.code = code;
  }
}

function parseArgs(argv) {
  const opts = { help: false };
  const valueFlags = new Set(['project', 'store', 'branch']);
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) throw new PreflightError('Unexpected positional argument.');
    const body = token.slice(2);
    const equalsAt = body.indexOf('=');
    const key = equalsAt === -1 ? body : body.slice(0, equalsAt);
    const inlineValue = equalsAt === -1 ? undefined : body.slice(equalsAt + 1);
    if (valueFlags.has(key)) {
      let value = inlineValue;
      if (value === undefined) {
        value = argv[++index];
        if (value === undefined || value === '' || value.startsWith('--')) {
          throw new PreflightError(`Missing value for --${key}.`);
        }
      }
      if (!value) throw new PreflightError(`Missing value for --${key}.`);
      opts[key] = value;
    } else if (key === 'help' && inlineValue === undefined) {
      opts.help = true;
    } else {
      throw new PreflightError(`Unknown flag --${key}.`);
    }
  }
  return opts;
}

function assertProject(project) {
  if (typeof project !== 'string' || !project.trim()) throw new PreflightError('Project id is required.');
  if (!PROJECT_RE.test(project)) throw new PreflightError('Project id contains unsupported characters.');
  if (project.toLowerCase().includes('prod')) {
    throw new PreflightError('Refusing a project id containing "prod": this pilot tool is restricted to non-production projects until production admission is approved.');
  }
  return project;
}

function assertId(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new PreflightError(`${label} is required.`);
  if (!ID_RE.test(value)) throw new PreflightError(`${label} contains unsupported characters.`);
  return value;
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value : null;
}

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

function docUrl(project, collection, docId) {
  return `${FIRESTORE_BASE}/projects/${encodeURIComponent(project)}/databases/(default)/documents/${encodeURIComponent(collection)}/${encodeURIComponent(docId)}`;
}

async function getAccessToken() {
  const direct = process.env.FIRESTORE_ACCESS_TOKEN;
  if (direct && direct.trim()) return direct.trim();

  const credentialPath = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  if (!credentialPath) {
    throw new PreflightError('No credentials available (set FIRESTORE_ACCESS_TOKEN or GOOGLE_APPLICATION_CREDENTIALS).');
  }
  let credentials;
  try {
    credentials = JSON.parse(readFileSync(resolvePath(credentialPath), 'utf8'));
  } catch {
    throw new PreflightError('Credentials file could not be read or parsed.');
  }
  if (typeof credentials.client_email !== 'string' || typeof credentials.private_key !== 'string') {
    throw new PreflightError('Credentials file is not a service account.');
  }

  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    iss: credentials.client_email,
    scope: SCOPE,
    aud: TOKEN_URL,
    iat: now,
    exp: now + 3600,
  })).toString('base64url');
  const unsigned = `${header}.${payload}`;
  let signature;
  try {
    const signer = createSign('RSA-SHA256');
    signer.update(unsigned);
    signature = signer.sign(credentials.private_key, 'base64url');
  } catch {
    throw new PreflightError('Could not sign the service-account assertion.');
  }

  let response;
  try {
    // Authentication handshake only: no document is created, updated or deleted and no project state changes.
    response = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: `${unsigned}.${signature}`,
      }).toString(),
    });
  } catch {
    throw new PreflightError('Token request failed (network error).');
  }
  if (!response.ok) throw new PreflightError(`Token request failed (HTTP ${response.status}).`);
  let tokenResponse;
  try {
    tokenResponse = await response.json();
  } catch {
    throw new PreflightError('Token response could not be parsed.');
  }
  if (typeof tokenResponse.access_token !== 'string' || !tokenResponse.access_token) {
    throw new PreflightError('Token response contained no access token.');
  }
  return tokenResponse.access_token;
}

async function firestoreGet(url, token) {
  let response;
  try {
    response = await fetch(url, { method: 'GET', headers: { authorization: `Bearer ${token}` } });
  } catch {
    throw new PreflightError('Firestore read failed (network error).');
  }
  if (response.status === 404) return { status: 404, fields: null };
  if (!response.ok) throw new PreflightError(`Firestore read failed (HTTP ${response.status}).`);
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new PreflightError('Firestore response could not be parsed.');
  }
  return { status: response.status, fields: payload?.fields ?? {} };
}

function checkNonEmptyString(value, note) {
  if (typeof value !== 'string' || !value.trim()) {
    return { ok: false, reason: `missing or not a non-empty string${note ? ` (${note})` : ''}` };
  }
  return { ok: true, reason: `present: ${JSON.stringify(value)}` };
}

function checkPresenceOnly(value) {
  return typeof value === 'string' && value.trim()
    ? { ok: true, reason: 'present (value withheld)' }
    : { ok: false, reason: 'missing or empty (value withheld)' };
}

function checkHours(value) {
  if (!isObject(value)) return { ok: false, reason: 'missing (expected {open,close} HH:MM or "HH:MM AM/PM" strings)' };
  const problems = [];
  if (typeof value.open !== 'string' || !HOUR_RE.test(value.open)) problems.push('open is not HH:MM or "HH:MM AM/PM"');
  if (typeof value.close !== 'string' || !HOUR_RE.test(value.close)) problems.push('close is not HH:MM or "HH:MM AM/PM"');
  if (problems.length) return { ok: false, reason: problems.join('; ') };
  return { ok: true, reason: `parsed hours (${value.open}-${value.close})` };
}

function checkBoolean(value) {
  if (typeof value !== 'boolean') {
    return { ok: false, reason: `missing or not boolean (got ${value === undefined ? 'undefined' : typeof value})` };
  }
  return { ok: true, reason: `boolean ${value}` };
}

function checkFiniteNumber(value, positive) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return { ok: false, reason: 'missing or not a finite number' };
  }
  if (positive && value <= 0) return { ok: false, reason: `finite number but not > 0 (${value})` };
  if (!positive && value < 0) return { ok: false, reason: `finite number but negative (${value})` };
  return { ok: true, reason: `finite number ${value}${positive ? ' (> 0)' : ' (>= 0)'}` };
}

function getPath(data, path) {
  let current = data;
  for (const part of path) {
    if (!isObject(current)) return undefined;
    current = current[part];
  }
  return current;
}

const FIELDS = [
  // GROUP 1 - BACKEND ORDERING: read by the deployed backend (d7ecb84) on the
  // order path. Absence here blocks or corrupts a real order.
  //   partnerBranchId  branchResolver.ts:32-40, createCashOrder.ts, createOnlineDraft.ts
  //   isOpen           outletStatus.ts:244-246 (gate for fees, mint, cash order)
  //   petpoojaRestId   storeStatus.ts, menuSyncWebhook.ts (POS identity lookup)
  { label: 'partnerBranchId', path: ['partnerBranchId'], check: (value) => checkNonEmptyString(value) },
  { label: 'isOpen', path: ['isOpen'], check: (value) => checkBoolean(value) },
  { label: 'petpoojaRestId', path: ['petpoojaRestId'], check: (value) => checkPresenceOnly(value) },

  // GROUP 2 - CUSTOMER CONTRACT: the customer app reads these on the storefront,
  // so absence produces a visibly wrong storefront (wrong modes offered, no
  // radius, wrong minimum) even though the backend would still accept the order.
  //   supports.*        FulfillmentSheet.tsx:70-119, storeStore.ts:88
  //   deliveryRadiusKm  AddressSelector.tsx:54-57, PaymentRepository.ts:141
  //   hours             useKitchenHours.ts / operatingHours.ts
  //   pricing.*         storesService.ts mapping + pricingEngine storeOverride
  { label: 'hours', path: ['hours'], check: (value) => checkHours(value) },
  { label: 'supports.delivery', path: ['supports', 'delivery'], check: (value) => checkBoolean(value) },
  { label: 'supports.takeaway', path: ['supports', 'takeaway'], check: (value) => checkBoolean(value) },
  { label: 'supports.dineIn', path: ['supports', 'dineIn'], check: (value) => checkBoolean(value) },
  { label: 'deliveryRadiusKm', path: ['deliveryRadiusKm'], check: (value) => checkFiniteNumber(value, true) },
  ...PRICING_KEYS.map((key) => ({
    label: `pricing.${key}`,
    path: ['pricing', key],
    check: (value) => checkFiniteNumber(value, false),
  })),

  // GROUP 3 - INFORMATIONAL: not read on the ordering path, so absence is NOT a
  // gap. Reported so the record is complete, never scored.
  {
    label: 'branchId',
    path: ['branchId'],
    severity: 'info',
    check: (value) => checkNonEmptyString(value),
    note: 'the link field is partnerBranchId (branchResolver.ts:32-40); stores.branchId is not read by the backend',
  },
  {
    label: 'storeStatusOverride',
    path: ['storeStatusOverride'],
    severity: 'info',
    check: (value) => checkBoolean(value),
    note: 'absent means "no staff close on record", the documented allowed default (outletStatus.ts:244-246)',
  },
  {
    label: 'acceptingOrdersStatus',
    path: ['acceptingOrdersStatus'],
    severity: 'info',
    check: (value) => checkNonEmptyString(value, 'expected open|closed'),
    note: 'operator flag only; no ordering path consults it (storeStatus.ts:10-11); the branch document carries "open"',
  },
];

const REQUIRED_LABELS = FIELDS.filter((field) => field.severity !== 'info').map((field) => field.label);
const BACKEND_LABELS = ['partnerBranchId', 'isOpen', 'petpoojaRestId'];

function reportDocument(collection, storeId, read) {
  console.log(`=== DOCUMENT ${collection}/${storeId} ===`);
  if (read.status === 404) {
    console.log('  document               : MISSING (HTTP 404)');
    for (const field of FIELDS) {
      console.log(`  ${field.label.padEnd(23)} : FAIL  document missing (HTTP 404)`);
    }
    return { collection, exists: false, data: {}, checks: {} };
  }
  const data = decodeFields(read.fields);
  console.log('  document               : exists');
  const checks = {};
  for (const field of FIELDS) {
    const parent = field.path.length > 1 ? field.path[0] : null;
    const result = parent && !isObject(data[parent])
      ? { ok: false, reason: `${parent} object missing (expected ${field.label})` }
      : field.check(getPath(data, field.path));
    checks[field.label] = result.ok;
    if (field.severity === 'info') {
      // Informational: reported for the record, never scored as a gap.
      console.log(`  ${field.label.padEnd(23)} : INFO  ${result.ok ? 'present' : 'absent — '}${result.ok ? '' : field.note ?? ''}`);
    } else {
      console.log(`  ${field.label.padEnd(23)} : ${result.ok ? 'PASS' : 'FAIL'}  ${result.reason}`);
    }
  }
  return { collection, exists: true, data, checks };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(USAGE);
    console.log('  --project <id>   non-production Firebase project id (refuses ids containing "prod")');
    console.log('  --store <id>     required store id; reads stores/{id} and admin_stores/{id}');
    console.log('  --branch <id>    optional consistency check against partnerBranchId/branchId');
    console.log('Read-only: no document is created, updated or deleted. No credentials are printed.');
    return 0;
  }
  if (opts.project === undefined || opts.store === undefined) throw new PreflightError(USAGE);

  const project = assertProject(opts.project);
  const storeId = assertId(opts.store, 'Store id');
  const branchFlag = opts.branch === undefined ? null : assertId(opts.branch, 'Branch id');

  console.log('=== PREFLIGHT (read-only) ===');
  console.log(`project      : ${project}`);
  console.log(`store        : ${storeId}`);
  console.log(`branch flag  : ${branchFlag ?? 'not supplied'}`);
  console.log('transport    : Firestore REST GET only; the sole POST is the Google Identity OAuth token exchange (no document write).');
  console.log('redaction    : no token, credential path, client_email or petpoojaRestId value is printed.');
  console.log('branch note  : branches/* is not customer-readable (firestore.rules:502-508); the branch document below is read with an Admin token, not as a client branch-hours check.');
  if (branchFlag) {
    console.log('branch note  : --branch is a consistency check only; resolveBranchId() returns an explicit branchId without reading stores, so a branch-only run is a different code path.');
  }

  const token = await getAccessToken();
  const [storesRead, adminRead] = await Promise.all([
    firestoreGet(docUrl(project, 'stores', storeId), token),
    firestoreGet(docUrl(project, 'admin_stores', storeId), token),
  ]);
  const storesDoc = reportDocument('stores', storeId, storesRead);
  const adminDoc = reportDocument('admin_stores', storeId, adminRead);

  if (branchFlag) {
    for (const doc of [storesDoc, adminDoc]) {
      if (!doc.exists) continue;
      for (const key of ['partnerBranchId', 'branchId']) {
        const linked = nonEmptyString(doc.data[key]);
        if (linked && linked !== branchFlag) {
          console.log(`FAIL-style WARNING: ${doc.collection}/${storeId}.${key} disagrees with --branch (${branchFlag}); a mismatched explicit branchId is refused by order creation.`);
        }
      }
    }
  }

  const resolvedDoc = storesDoc.exists ? storesDoc : adminDoc.exists ? adminDoc : null;
  let branchId = resolvedDoc ? nonEmptyString(resolvedDoc.data.partnerBranchId) : null;
  let branchExists = null;
  if (!branchId && branchFlag) branchId = branchFlag;
  if (branchId) {
    const branchRead = await firestoreGet(docUrl(project, 'branches', branchId), token);
    branchExists = branchRead.status !== 404;
    console.log(`=== BRANCH ADMIN READ branches/${branchId} ===`);
    console.log(`  document       : ${branchExists ? 'exists' : 'MISSING (HTTP 404)'}`);
    console.log('  scope          : existence only; no client branch-hours check is inferred.');
  }

  console.log('=== RESOLUTION ===');
  if (storesDoc.exists && !nonEmptyString(storesDoc.data.partnerBranchId)) {
    console.log('RESOLUTION: BLOCKED: stores doc exists without partnerBranchId');
    console.log(`  resolveBranchId() reads only stores/${storeId} and throws STORE_NOT_LINKED (409); admin_stores is never consulted for the link, even when complete.`);
  } else if (storesDoc.exists) {
    console.log(`RESOLUTION: stores/${storeId} resolves the storefront (stores wins when both exist); admin_stores/${storeId} is informational only.`);
  } else if (adminDoc.exists) {
    console.log(`RESOLUTION: admin_stores/${storeId} will be used (customer directory fallback; stores/${storeId} does not exist).`);
  } else {
    console.log(`RESOLUTION: BLOCKED: neither stores/${storeId} nor admin_stores/${storeId} exists; no storefront document resolves.`);
  }
  console.log(`  required-field exit status is evaluated on ${resolvedDoc ? `${resolvedDoc.collection}/${storeId}` : 'no resolved document'}.`);

  let exitCode = 0;
  const missingRequired = resolvedDoc ? REQUIRED_LABELS.filter((label) => resolvedDoc.checks[label] !== true) : REQUIRED_LABELS;
  const missingBackend = resolvedDoc ? BACKEND_LABELS.filter((label) => resolvedDoc.checks[label] !== true) : BACKEND_LABELS;
  const requiredPass = resolvedDoc !== null && missingRequired.length === 0;
  if (requiredPass) {
    console.log(`REQUIRED FIELDS: PASS — all ${REQUIRED_LABELS.length} required fields present on ${resolvedDoc.collection}/${storeId}.`);
    console.log(`  of those, the backend ordering path needs ${BACKEND_LABELS.length}: ${BACKEND_LABELS.join(', ')} — all present.`);
    console.log('  the rest are the customer-visible contract (modes, radius, hours, pricing); absent values would show a wrong storefront, not a refused order.');
  } else {
    console.log(`REQUIRED FIELDS: FAIL — ${missingRequired.join(', ')} (see the FAIL lines above).`);
    exitCode = 1;
  }
  if (missingBackend.length) {
    console.log(`  WARNING: of these, the backend ordering path is missing ${missingBackend.join(', ')} — a real order would be refused or misrouted.`);
  }

  console.log('=== ORDER-CREATION VERDICT ===');
  const failures = [];
  if (!resolvedDoc) {
    failures.push(`STORE_NOT_LINKED (409): no storefront document resolves for ${storeId}.`);
  } else if (!branchId || !nonEmptyString(resolvedDoc.data.partnerBranchId)) {
    failures.push(`STORE_NOT_LINKED (409): ${resolvedDoc.collection}/${storeId} has no non-empty partnerBranchId.`);
  }
  if (branchId && branchExists === false) {
    failures.push(`BRANCH_UNAVAILABLE (503): branches/${branchId} does not exist (Admin-token read); this is distinct from STORE_NOT_LINKED.`);
  }
  if (failures.length) {
    for (const failure of failures) console.log(`ORDER-CREATION VERDICT: FAIL — ${failure}`);
    exitCode = 1;
  } else {
    console.log(`ORDER-CREATION VERDICT: PASS — ${resolvedDoc.collection}/${storeId} resolves with partnerBranchId ${branchId} and branches/${branchId} exists (Admin-token read).`);
  }
  console.log(`EXIT: ${exitCode} (0 = all required fields pass, 1 = a real gap or ORDER-CREATION refusal, 2 = usage or credential error)`);
  return exitCode;
}

main().then(
  (code) => { process.exitCode = code; },
  (error) => {
    const message = error instanceof PreflightError ? error.message : 'Unexpected failure (details withheld).';
    console.error(`ERROR: ${message}`);
    process.exitCode = 2;
  },
);
