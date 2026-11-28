#!/usr/bin/env node
/**
 * Pilot-only outlet-hours seed tool (2026-11-28).
 *
 * Scope: writes ONLY the `hours` field on an existing `stores/{storeId}` document.
 * It never creates a document, never touches product source, and never prints credentials.
 *
 * Backend: plain Firestore REST. `firebase-admin` is NOT resolvable from this
 * script's module path (it exists only under functions/node_modules), and no new
 * dependencies are installed. Auth comes from FIRESTORE_ACCESS_TOKEN or a
 * GOOGLE_APPLICATION_CREDENTIALS service-account file; neither value is ever printed.
 *
 * DEFAULT IS DRY RUN. `--apply` requires --apply + --project + --store + explicit hours,
 * and refuses any project id containing "prod".
 */
import { readFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { createSign } from 'node:crypto';

const COLLECTION = 'stores';
const DEFAULT_PROJECT = 'burgonomics-7faa8';
const DEFAULT_STORE = 'str_001';
const DEFAULT_HOURS = Object.freeze({ open: '11:00', close: '23:00' });
// BOTH formats are accepted, because the database already contains both:
//   stores/demo.hours  = "08:00 AM" / "11:00 PM"   (12-hour)
//   branches/*.operatingHours = "11:00 AM" / "11:30 PM"  (12-hour, 25 of 25)
// The app's own parser (core/constants/operatingHours.ts:94) accepts either.
// The first version of this tool accepted 24-hour ONLY, which let a 24-hour value
// reach a storefront that prints the raw string next to shops showing 12-hour.
const HOUR_24_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const HOUR_12_RE = /^(0?[1-9]|1[0-2]):[0-5]\d\s*([AaPp][Mm])$/;
const HOUR_RE = { test: (value) => HOUR_24_RE.test(value) || HOUR_12_RE.test(value) };
const FIRESTORE_BASE = 'https://firestore.googleapis.com/v1';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/datastore';

class SeedError extends Error {
  constructor(message, code = 'SEED_ERROR') {
    super(message);
    this.name = 'SeedError';
    this.code = code;
  }
}

function parseArgs(argv) {
  const opts = { apply: false, check: false, readback: false, help: false };
  const valueFlags = new Set(['project', 'store', 'collection', 'hours', 'hours-file']);
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) throw new SeedError('Unexpected positional argument.');
    const body = token.slice(2);
    const equalsAt = body.indexOf('=');
    const key = equalsAt === -1 ? body : body.slice(0, equalsAt);
    const inlineValue = equalsAt === -1 ? undefined : body.slice(equalsAt + 1);

    if (valueFlags.has(key)) {
      let value = inlineValue;
      if (value === undefined) {
        value = argv[++index];
        if (value === undefined || value === '' || value.startsWith('--')) {
          throw new SeedError(`Missing value for --${key}.`);
        }
      }
      if (value === '') throw new SeedError(`Missing value for --${key}.`);
      opts[key === 'hours-file' ? 'hoursFile' : key] = value;
    } else if (key === 'apply' || key === 'check' || key === 'readback' || key === 'help') {
      if (inlineValue !== undefined) throw new SeedError(`--${key} does not take a value.`);
      opts[key] = true;
    } else {
      throw new SeedError(`Unknown flag --${key}.`);
    }
  }
  return opts;
}

function assertProject(project) {
  if (typeof project !== 'string' || !project.trim()) throw new SeedError('Project id is required.');
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(project)) throw new SeedError('Project id contains unsupported characters.');
  if (project.toLowerCase().includes('prod')) {
    throw new SeedError('Refusing to target a project id containing "prod".');
  }
  return project;
}

function assertStoreId(storeId) {
  if (typeof storeId !== 'string' || !storeId.trim()) throw new SeedError('Store id is required.');
  if (!/^[A-Za-z0-9_.~+-]{1,256}$/.test(storeId)) throw new SeedError('Store id contains unsupported characters.');
  return storeId;
}

function assertCollection(collection) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(collection)) throw new SeedError('Collection name contains unsupported characters.');
  return collection;
}

function parseHours(value, label) {
  let candidate = value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{')) {
      try {
        candidate = JSON.parse(trimmed);
      } catch {
        throw new SeedError(`${label} is not valid JSON.`);
      }
    } else {
      const match = /^(.+?)\s*-\s*(.+)$/.exec(trimmed);
      if (!match) throw new SeedError(`${label} must be a JSON object or OPEN-CLOSE (e.g. 11:00-23:30 or "11:00 AM-11:30 PM").`);
      candidate = { open: match[1].trim(), close: match[2].trim() };
    }
  }
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    throw new SeedError(`${label} must be an object with open and close.`);
  }
  const { open, close } = candidate;
  if (typeof open !== 'string' || !HOUR_RE.test(open)) {
    throw new SeedError(`${label}.open must be HH:MM (24-hour) or "HH:MM AM/PM".`);
  }
  if (typeof close !== 'string' || !HOUR_RE.test(close)) {
    throw new SeedError(`${label}.close must be HH:MM (24-hour) or "HH:MM AM/PM".`);
  }
  if (open === close) throw new SeedError(`${label}.open and close must differ.`);
  return Object.freeze({ open, close });
}

function selectFromFile(data, storeId) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new SeedError('Hours file must contain a JSON object.');
  }
  if (data.hours !== undefined) return data.hours;
  if (storeId) {
    const entry = data[storeId];
    if (!entry || typeof entry !== 'object' || entry.hours === undefined) {
      throw new SeedError('Hours file has no entry for the requested store.');
    }
    return entry.hours;
  }
  const entries = Object.values(data).filter((entry) => entry && typeof entry === 'object' && entry.hours !== undefined);
  if (entries.length !== 1) throw new SeedError('Hours file must contain exactly one store entry when --store is omitted.');
  return entries[0].hours;
}

function loadHours(opts, storeId) {
  if (opts.hours !== undefined && opts.hoursFile !== undefined) {
    throw new SeedError('Use --hours or --hours-file, not both.');
  }
  if (opts.hours !== undefined) return { hours: parseHours(opts.hours, 'hours'), explicit: true };
  if (opts.hoursFile !== undefined) {
    let data;
    try {
      data = JSON.parse(readFileSync(resolvePath(opts.hoursFile), 'utf8'));
    } catch {
      throw new SeedError('Hours file could not be read or parsed.');
    }
    return { hours: parseHours(selectFromFile(data, storeId), 'hours'), explicit: true };
  }
  // Planning-only default. --apply refuses it so a placeholder can never be written.
  return { hours: parseHours(DEFAULT_HOURS, 'hours'), explicit: false };
}

function docUrl(project, collection, docId) {
  return `${FIRESTORE_BASE}/projects/${encodeURIComponent(project)}/databases/(default)/documents/${encodeURIComponent(collection)}/${encodeURIComponent(docId)}`;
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

/**
 * Deterministic serialisation with sorted keys at every depth, so a comparison
 * cannot be fooled by response ordering (Firestore REST varies map key order
 * between reads of an unchanged document; measured 28 Nov 2026).
 */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

async function getAccessToken() {
  const direct = process.env.FIRESTORE_ACCESS_TOKEN;
  if (direct && direct.trim()) return direct.trim();

  const credentialPath = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  if (!credentialPath) {
    throw new SeedError('No credentials available (set FIRESTORE_ACCESS_TOKEN or GOOGLE_APPLICATION_CREDENTIALS).');
  }
  let credentials;
  try {
    credentials = JSON.parse(readFileSync(resolvePath(credentialPath), 'utf8'));
  } catch {
    throw new SeedError('Credentials file could not be read or parsed.');
  }
  if (typeof credentials.client_email !== 'string' || typeof credentials.private_key !== 'string') {
    throw new SeedError('Credentials file is not a service account.');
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
    throw new SeedError('Could not sign the service-account assertion.');
  }

  let response;
  try {
    response = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: `${unsigned}.${signature}`,
      }).toString(),
    });
  } catch {
    throw new SeedError('Token request failed (network error).');
  }
  if (!response.ok) throw new SeedError(`Token request failed (HTTP ${response.status}).`);
  let tokenResponse;
  try {
    tokenResponse = await response.json();
  } catch {
    throw new SeedError('Token response could not be parsed.');
  }
  if (typeof tokenResponse.access_token !== 'string' || !tokenResponse.access_token) {
    throw new SeedError('Token response contained no access token.');
  }
  return tokenResponse.access_token;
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
    throw new SeedError('Firestore request failed (network error).');
  }
  if (response.status === 404) return { status: 404, fields: null };
  if (!response.ok) throw new SeedError(`Firestore request failed (HTTP ${response.status}).`);
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new SeedError('Firestore response could not be parsed.');
  }
  return { status: response.status, fields: payload?.fields ?? {} };
}

function printPlan(plan, mode) {
  const requestBody = hoursToFirestore(plan.hours);
  console.log(`=== ${mode} - written so far: NONE ===`);
  console.log('backend    : Firestore REST (firebase-admin not resolvable from scripts/pilot-20261128; no new dependencies)');
  console.log(`source     : ${plan.explicitSource ? 'explicit --project / --store flags' : 'planning defaults (no --project / --store flags)'}`);
  console.log(`project    : ${plan.project}`);
  console.log(`collection : ${plan.collection}`);
  console.log(`doc id     : ${plan.docId}`);
  console.log(`target     : projects/${plan.project}/databases/(default)/documents/${plan.collection}/${plan.docId}`);
  console.log(`hours      : ${JSON.stringify(plan.hours)}${plan.explicit ? '' : '  [PLACEHOLDER - owner must confirm]'}`);
  console.log('write mode : PATCH with updateMask.fieldPaths=hours (all other fields untouched; no document creation)');
  console.log('WOULD WRITE (logical JSON):');
  console.log(JSON.stringify({ hours: plan.hours }, null, 2));
  console.log('FULL REST PATCH BODY (exact JSON it would write):');
  console.log(JSON.stringify(requestBody, null, 2));
  if (!plan.explicit) console.log('note       : hours are a planning placeholder; --apply requires explicit --hours or --hours-file');
  if (mode === 'DRY RUN') console.log('No network calls made. Nothing was written. Exiting 0.');
}

function printHelp() {
  console.log('Usage: node scripts/pilot-20261128/seed-outlet-hours.mjs [options]');
  console.log('  (no options)             dry-run plan; zero network calls, zero writes');
  console.log('  --project <id>           target Firebase project (refuses ids containing "prod")');
  console.log('  --store <storeId>        target stores/{storeId} document');
  console.log('  --hours <HH:MM-HH:MM|JSON>   explicit hours');
  console.log('  --hours-file <path>      JSON file of storeId -> {name, hours}');
  console.log('  --check                  read-only: abort unless the target document exists');
  console.log('  --readback               read-only: print hours/isOpen/partnerBranchId/petpoojaRestId + PASS/FAIL');
  console.log('  --apply                  real PATCH; requires --project, --store and explicit hours');
  console.log('Output is redacted: no keys, tokens, or credential paths are printed.');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return 0;
  }
  if (opts.apply && (opts.check || opts.readback)) throw new SeedError('--apply cannot be combined with --check or --readback.');
  if (opts.check && opts.readback) throw new SeedError('--check and --readback are mutually exclusive.');

  const project = assertProject(opts.project ?? DEFAULT_PROJECT);
  const storeId = assertStoreId(opts.store ?? DEFAULT_STORE);
  const collection = assertCollection(opts.collection ?? COLLECTION);
  const { hours, explicit } = loadHours(opts, opts.store);
  const plan = {
    project,
    collection,
    docId: storeId,
    hours,
    explicit,
    explicitSource: opts.project !== undefined && opts.store !== undefined,
  };

  const isNetworkMode = opts.apply || opts.check || opts.readback;
  if (!isNetworkMode) {
    printPlan(plan, 'DRY RUN');
    return 0;
  }

  if (opts.project === undefined || opts.store === undefined) {
    throw new SeedError('--check, --readback and --apply require explicit --project and --store.');
  }
  if (opts.apply && !explicit) {
    throw new SeedError('--apply requires explicit hours via --hours or --hours-file (placeholder refused).');
  }
  if (opts.apply) printPlan(plan, 'APPLY PLAN');

  const token = await getAccessToken();
  const url = docUrl(project, collection, storeId);
  const existing = await firestoreRequest(url, token, 'GET');
  if (existing.status === 404) {
    console.log('FAIL: target document does not exist; aborting without creating it.');
    return 1;
  }
  const current = decodeFields(existing.fields);

  if (opts.check) {
    console.log(`PASS: target document exists (projects/${project}/documents/${collection}/${storeId}).`);
    console.log('Redacted summary: document existence confirmed; hours untouched.');
    return 0;
  }

  if (opts.readback) {
    console.log('=== READBACK (redacted) ===');
    console.log(`project        : ${project}`);
    console.log(`collection     : ${collection}`);
    console.log(`doc id         : ${storeId}`);
    console.log(`hours          : ${current.hours === undefined ? 'MISSING' : JSON.stringify(current.hours)}`);
    console.log(`isOpen         : ${current.isOpen === undefined ? 'MISSING' : JSON.stringify(current.isOpen)}`);
    console.log(`partnerBranchId: ${current.partnerBranchId === undefined ? 'MISSING' : JSON.stringify(current.partnerBranchId)}`);
    console.log(`petpoojaRestId : ${current.petpoojaRestId === undefined ? 'MISSING' : JSON.stringify(current.petpoojaRestId)}`);
    const matches = canonicalJson(current.hours ?? null) === canonicalJson(hours);
    console.log(`hours match expected: ${matches ? 'PASS' : 'FAIL'} (expected ${JSON.stringify(hours)}${explicit ? '' : ' [PLACEHOLDER]'})`);
    console.log('Redacted summary: no keys, tokens, or credential paths printed.');
    return matches ? 0 : 1;
  }

  // currentDocument.exists=true: refuse (instead of upsert) if the document vanished after the
  // existence read above (verifier finding, 28 Nov 2026).
  const patch = await firestoreRequest(`${url}?updateMask.fieldPaths=hours&currentDocument.exists=true`, token, 'PATCH', hoursToFirestore(hours));
  if (patch.status === 404) {
    console.error('FAIL: the document vanished between the existence read and the write.');
    console.error('Nothing was created (currentDocument.exists=true refused the upsert). Investigate before retrying.');
    return 1;
  }
  console.log('APPLIED: wrote only the hours field via updateMask.fieldPaths=hours.');
  console.log(`Redacted summary: project=${project} collection=${collection} docId=${storeId} hours=${JSON.stringify(hours)}`);

  // Prove the write instead of trusting the status code: re-read and compare by value.
  const after = await firestoreRequest(url, token, 'GET');
  if (after.status === 404) {
    console.error('FAIL: the document is missing immediately after the write.');
    return 1;
  }
  const afterHours = decodeFields(after.fields).hours;
  const confirmed = canonicalJson(afterHours ?? null) === canonicalJson(hours);
  console.log(`READBACK: hours ${confirmed ? 'PASS' : 'FAIL'} (read back ${afterHours === undefined ? 'MISSING' : JSON.stringify(afterHours)})`);
  return confirmed ? 0 : 1;
}

main().then(
  (code) => { process.exitCode = code; },
  (error) => {
    const message = error instanceof SeedError ? error.message : 'Unexpected failure (details withheld).';
    console.error(`ERROR: ${message}`);
    process.exitCode = 2;
  },
);
