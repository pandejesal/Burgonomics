#!/usr/bin/env node
/**
 * Pilot storefront -> kitchen branch link tool (2026-11-28).
 *
 * Purpose: set ONLY `stores/{storeId}.partnerBranchId`, and only when the
 * mapping is PROVEN from data already in the database. Default is DRY RUN.
 *
 * Why this field, and why a script at all
 * ---------------------------------------
 * Order creation resolves a delivery store to a branch through
 * `stores/{id}.partnerBranchId` and then re-checks that every ordered product
 * belongs to that same branch:
 *   - functions/src/modules/payments/branchResolver.ts:32-38
 *       non-empty string or STORE_NOT_LINKED (409)
 *   - functions/src/modules/orders/createCashOrder.ts:239-277
 *       the link must exist, branches/{id} must exist (else BRANCH_UNAVAILABLE
 *       / 503), and `product.branchId !== branchId` is rejected
 * Nothing in the product code writes `partnerBranchId` today, so the pilot is
 * blocked until a human sets it once, deliberately.
 *
 * DELIBERATE SILENCE about `createOnlineDraft.ts`
 * ----------------------------------------------
 * The originating brief cited `functions/src/modules/orders/createOnlineDraft.ts:
 * 272-296`. No such file exists in this checkout (verified by glob + repo grep).
 * The same three invariants are enforced in createCashOrder.ts and
 * branchResolver.ts above, so this tool encodes the INVARIANTS, not a filename.
 *
 * The mapping must be proven, never inferred
 * -----------------------------------------
 * The only trustworthy value is the `branchId` already stamped on that store's
 * own menu rows, because order creation compares exactly that field. There is
 * no master list a client can read, so this tool refuses unless the menu rows
 * agree unanimously. Store name, city, id similarity and substring matches are
 * never used as evidence.
 *
 * Petpooja identity ("is this even the same outlet?")
 * --------------------------------------------------
 * Checked from up to four sources, strongest first; a MISMATCH from any of them
 * refuses, and the verdict names the source that produced it so a reader can
 * tell "proven by Petpooja identity" from "proven only by menu rows":
 *   1. branch_secrets/{branch}.petpoojaStoreId   (read if the collection exists)
 *   2. branch_secrets/{branch}.restIDs           (membership, if a list)
 *   3. branches/{branch}.petpoojaStoreId         (live in THIS checkout:
 *      orderPush.ts:2295, menuSyncWebhook.ts:327 fail closed on it)
 *   4. branches/{branch}.restIDs                 (firestore.rules:502-521, SEC-06)
 * A brief amendment asserted `branch_secrets` is where this lives. That
 * collection does not exist anywhere in this repository, so sources 1-2 are
 * attempted and simply ignored when absent; sources 3-4 are the ones this
 * codebase actually enforces. Absence of ALL four is a WARNING only.
 *
 * Scope and hard limits
 * ---------------------
 *   - Exactly one write is possible: PATCH stores/{storeId} with
 *     updateMask.fieldPaths=partnerBranchId. No DELETE. No PUT.
 *   - admin_stores is deliberately NOT touched. Linking is a `stores` concern
 *     and rewriting the directory mirror is a separate, reviewed action.
 *   - branch_secrets is only ever READ (writes are out of scope).
 *   - No network calls except Firestore REST and the Google OAuth token
 *     exchange. No new dependencies: firebase-admin is not resolvable from
 *     this module path, so plain fetch is used.
 *   - Never prints a token, a credential path, a client_email, or an unmasked
 *     Petpooja outlet code (fingerprint + length only).
 *
 * Exit codes
 * ----------
 *   0  linked and read back clean / dry-run plan printed / already linked (no-op)
 *   1  REFUSED for a business reason (existing different link, missing branch,
 *      unproven mapping, Petpooja mismatch, failed readback)
 *   2  usage, credential, transport or missing-storefront error
 */
import { readFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { createSign, createHash } from 'node:crypto';

const FIRESTORE_BASE = 'https://firestore.googleapis.com/v1';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/datastore';
const ID_RE = /^[A-Za-z0-9_.~+-]{1,256}$/;
const PROJECT_RE = /^[A-Za-z0-9_-]{1,64}$/;
const USAGE = 'Usage: node scripts/pilot-20261128/link-pilot-store.mjs --project <id> --store <id> --branch <branchId> [--apply]';

const EXIT_OK = 0;
const EXIT_REFUSED = 1;
const EXIT_ERROR = 2;

// A partial menu read must refuse, never "prove" a mapping from half the rows.
const MENU_PAGE_SIZE = 300;
const MENU_MAX_PAGES = 20;

// Fields re-read after the write to prove nothing else moved.
const PRESERVED_STORE_FIELDS = Object.freeze(['name', 'isOpen', 'hours', 'petpoojaRestId', 'pricing']);

// Distinct markers so an absent field can never be confused with a null one.
const FIELD_ABSENT = '<field absent>';
const EMPTY_STRING = '<empty string>';

class PilotLinkError extends Error {
  constructor(message, code = 'PILOT_LINK_ERROR') {
    super(message);
    this.name = 'PilotLinkError';
    this.code = code;
  }
}

function parseArgs(argv) {
  const opts = { apply: false, help: false };
  const valueFlags = new Set(['project', 'store', 'branch']);
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) throw new PilotLinkError(`Unexpected positional argument: ${token}`);
    const body = token.slice(2);
    const equalsAt = body.indexOf('=');
    const key = equalsAt === -1 ? body : body.slice(0, equalsAt);
    const inlineValue = equalsAt === -1 ? undefined : body.slice(equalsAt + 1);

    if (valueFlags.has(key)) {
      let value = inlineValue;
      if (value === undefined) {
        value = argv[++index];
        if (value === undefined || value === '' || value.startsWith('--')) {
          throw new PilotLinkError(`Missing value for --${key}.`);
        }
      }
      if (!value) throw new PilotLinkError(`Missing value for --${key}.`);
      opts[key] = value;
    } else if (key === 'apply' || key === 'help') {
      if (inlineValue !== undefined) throw new PilotLinkError(`--${key} does not take a value.`);
      opts[key] = true;
    } else {
      throw new PilotLinkError(`Unknown flag --${key}.`);
    }
  }
  return opts;
}

function assertProject(project) {
  if (typeof project !== 'string' || !project.trim()) throw new PilotLinkError('Project id is required.');
  if (!PROJECT_RE.test(project)) throw new PilotLinkError('Project id contains unsupported characters.');
  if (project.toLowerCase().includes('prod')) {
    throw new PilotLinkError('Refusing a project id containing "prod": this pilot tool is restricted to non-production projects until production admission is approved.');
  }
  return project;
}

function assertDocId(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new PilotLinkError(`${label} is required.`);
  if (!ID_RE.test(value)) throw new PilotLinkError(`${label} contains unsupported characters.`);
  return value;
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

function hasField(fields, key) {
  return Boolean(fields) && Object.prototype.hasOwnProperty.call(fields, key);
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value : null;
}

/**
 * Deterministic serialisation: object keys are sorted at every depth.
 *
 * Firestore's REST API returns map fields in a different key order on each
 * read of the SAME unchanged document (measured 28 Nov 2026: 8 identical reads
 * of `stores/str_003.pricing` produced 8 distinct JSON serialisations and 1
 * distinct value). A plain JSON.stringify comparison therefore reports a
 * difference that does not exist.
 */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Wire-level snapshot of a field subset. Comparing the serialised wire form
 * (not the decoded form) is what makes "byte-identical" a real claim: a type
 * change (stringValue -> integerValue) would survive a loose decoded compare.
 * Key order is normalised so that response ordering noise cannot fake a change.
 */
function pickWire(fields, keys) {
  const picked = {};
  for (const key of keys) {
    picked[key] = hasField(fields, key) ? fields[key] : { absent: true };
  }
  return canonicalJson(picked);
}

/** Outlet codes are vendor identifiers: report them by shape, never verbatim. */
function describeOutletCode(value) {
  if (value === null) return 'MISSING';
  return `present (len=${value.length}, fp=${createHash('sha256').update(value).digest('hex').slice(0, 8)})`;
}

function docUrl(project, collection, docId) {
  return `${FIRESTORE_BASE}/projects/${encodeURIComponent(project)}/databases/(default)/documents/${encodeURIComponent(collection)}/${encodeURIComponent(docId)}`;
}

function runQueryUrl(project) {
  return `${FIRESTORE_BASE}/projects/${encodeURIComponent(project)}/databases/(default)/documents:runQuery`;
}

async function getAccessToken() {
  const direct = process.env.FIRESTORE_ACCESS_TOKEN;
  if (direct && direct.trim()) return direct.trim();

  const credentialPath = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  if (!credentialPath) {
    throw new PilotLinkError('No credentials available (set FIRESTORE_ACCESS_TOKEN or GOOGLE_APPLICATION_CREDENTIALS).');
  }
  let credentials;
  try {
    credentials = JSON.parse(readFileSync(resolvePath(credentialPath), 'utf8'));
  } catch {
    throw new PilotLinkError('Credentials file could not be read or parsed.');
  }
  if (typeof credentials.client_email !== 'string' || typeof credentials.private_key !== 'string') {
    throw new PilotLinkError('Credentials file is not a service account.');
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
    throw new PilotLinkError('Could not sign the service-account assertion.');
  }

  let response;
  try {
    // Authentication handshake only: no document is created, updated or deleted.
    response = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: `${unsigned}.${signature}`,
      }).toString(),
    });
  } catch {
    throw new PilotLinkError('Token request failed (network error).');
  }
  if (!response.ok) throw new PilotLinkError(`Token request failed (HTTP ${response.status}).`);
  let tokenResponse;
  try {
    tokenResponse = await response.json();
  } catch {
    throw new PilotLinkError('Token response could not be parsed.');
  }
  if (typeof tokenResponse.access_token !== 'string' || !tokenResponse.access_token) {
    throw new PilotLinkError('Token response contained no access token.');
  }
  return tokenResponse.access_token;
}

async function firestoreGet(url, token) {
  let response;
  try {
    response = await fetch(url, { method: 'GET', headers: { authorization: `Bearer ${token}` } });
  } catch {
    throw new PilotLinkError('Firestore read failed (network error).');
  }
  if (response.status === 404) return { status: 404, fields: null };
  if (!response.ok) throw new PilotLinkError(`Firestore read failed (HTTP ${response.status}).`);
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new PilotLinkError('Firestore response could not be parsed.');
  }
  return { status: response.status, fields: payload?.fields ?? {} };
}

/**
 * The single permitted write: one field, named by updateMask, on one document.
 * The mask is built here and nowhere else so no other field can be included.
 */
async function firestorePatchBranchLink(project, storeId, branchId, token) {
  // currentDocument.exists=true: Firestore PATCH would otherwise UPSERT. If the storefront
  // vanished between the read and this write, refuse (404) instead of recreating a
  // one-field document (verifier finding, 28 Nov 2026).
  const url = `${docUrl(project, 'stores', storeId)}?updateMask.fieldPaths=partnerBranchId&currentDocument.exists=true`;
  let response;
  try {
    response = await fetch(url, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ fields: { partnerBranchId: { stringValue: branchId } } }),
    });
  } catch {
    throw new PilotLinkError('Firestore write failed (network error).');
  }
  if (response.status === 404) return { status: 404, fields: null };
  if (!response.ok) throw new PilotLinkError(`Firestore write failed (HTTP ${response.status}).`);
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new PilotLinkError('Firestore write response could not be parsed.');
  }
  return { status: response.status, fields: payload?.fields ?? {} };
}

async function firestoreRunQuery(project, token, structuredQuery) {
  let response;
  try {
    response = await fetch(runQueryUrl(project), {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ structuredQuery }),
    });
  } catch {
    throw new PilotLinkError('Firestore query failed (network error).');
  }
  if (!response.ok) throw new PilotLinkError(`Firestore query failed (HTTP ${response.status}).`);
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new PilotLinkError('Firestore query response could not be parsed.');
  }
  if (!Array.isArray(payload)) throw new PilotLinkError('Firestore query returned an unexpected shape.');
  return payload;
}

/**
 * Reads every menu row for one outlet code. Paging is explicit and bounded: a
 * truncated read is reported as incomplete so the caller can refuse, because
 * "I saw the first 300 rows and they agree" is not proof.
 */
async function queryProductsByField(project, token, field, value) {
  const documents = [];
  for (let page = 0; page < MENU_MAX_PAGES; page += 1) {
    const payload = await firestoreRunQuery(project, token, {
      from: [{ collectionId: 'products' }],
      where: {
        fieldFilter: {
          field: { fieldPath: field },
          op: 'EQUAL',
          value: { stringValue: value },
        },
      },
      select: { fields: [{ fieldPath: 'branchId' }] },
      offset: page * MENU_PAGE_SIZE,
      limit: MENU_PAGE_SIZE,
    });
    const batch = payload
      .filter((entry) => entry && entry.document)
      .map((entry) => entry.document);
    documents.push(...batch);
    if (batch.length < MENU_PAGE_SIZE) return { documents, complete: true };
  }
  return { documents, complete: false };
}

function branchToken(fields) {
  if (!hasField(fields, 'branchId')) return FIELD_ABSENT;
  const decoded = decodeValue(fields.branchId);
  if (decoded === undefined) return FIELD_ABSENT;
  if (decoded === null) return 'null';
  if (typeof decoded === 'string') return decoded === '' ? EMPTY_STRING : decoded;
  return `${typeof decoded}:${JSON.stringify(decoded)}`;
}

function listMembership(value, target) {
  if (!Array.isArray(value)) return null;
  return value.some((entry) => typeof entry === 'string' && entry === target);
}

/**
 * Ranks the Petpooja identity sources. Returns the first source that can give
 * a verdict, plus every line to print. A mismatch anywhere refuses upstream.
 */
function evaluateOutletIdentity(branchFields, secretFields, secretDocExists, storeRestId) {
  const lines = [];
  const observations = [];

  const record = (label, verdict, detail) => {
    observations.push({ label, verdict, detail });
    lines.push(`  ${label.padEnd(38)}: ${verdict}${detail ? `  ${detail}` : ''}`);
  };

  const considerScalar = (label, value) => {
    const candidate = nonEmptyString(value);
    if (!candidate) {
      record(label, 'not recorded');
      return;
    }
    record(label, candidate === storeRestId ? 'MATCH' : 'MISMATCH', describeOutletCode(candidate));
  };

  const considerList = (label, value) => {
    if (value === undefined) {
      record(label, 'not recorded');
      return;
    }
    const contained = listMembership(value, storeRestId);
    if (contained === null) {
      record(label, 'UNUSABLE', `present but not a string list (got ${Array.isArray(value) ? 'array' : typeof value})`);
      return;
    }
    record(label, contained ? 'MATCH' : 'MISMATCH', `store outlet code ${contained ? 'is' : 'is NOT'} in the list`);
  };

  lines.push(`  ${'branch_secrets/<branch>'.padEnd(38)}: ${secretDocExists ? 'present' : 'absent in this project (ignored)'}`);
  if (secretDocExists) {
    considerScalar('branch_secrets.petpoojaStoreId', secretFields?.petpoojaStoreId);
    considerList('branch_secrets.restIDs', secretFields?.restIDs);
  }
  lines.push(`  ${'branches/<branch>'.padEnd(38)}: ${branchFields ? 'present' : 'absent'}`);
  considerScalar('branches.petpoojaStoreId', branchFields?.petpoojaStoreId);
  considerList('branches.restIDs', branchFields?.restIDs);

  const mismatch = observations.find((entry) => entry.verdict === 'MISMATCH');
  const match = observations.find((entry) => entry.verdict === 'MATCH');
  if (mismatch) return { verdict: 'MISMATCH', source: mismatch.label, lines, observations };
  if (match) return { verdict: 'MATCH', source: match.label, lines, observations };
  return { verdict: 'NONE', source: null, lines, observations };
}

function printUsage(stream) {
  stream(USAGE);
  stream('  --project <id>    non-production Firebase project id (refuses ids containing "prod")');
  stream('  --store <id>      existing stores/{id} storefront document to link');
  stream('  --branch <id>     candidate branches/{id} kitchen branch id');
  stream('  --apply           perform the single-field PATCH (default is DRY RUN, no write)');
  stream('Reads stores/{id}, branches/{id}, branch_secrets/{id} and products/*; the only write is');
  stream('stores/{id}.partnerBranchId via updateMask. admin_stores is never touched.');
  stream('Exit: 0 linked/no-op/dry-run, 1 refused, 2 usage/credential/transport/missing storefront.');
}

function nextStepCommand(project, storeId, branchId, label) {
  return `NEXT (${label}): node scripts/pilot-20261128/preflight-store.mjs --project ${project} --store ${storeId} --branch ${branchId}`;
}

function printNextStep(project, storeId, branchId, label) {
  console.log(nextStepCommand(project, storeId, branchId, label));
}

function refuse(title, lines = [], nextStep = null) {
  console.error(`REFUSED: ${title}`);
  for (const line of lines) console.error(`  ${line}`);
  if (nextStep) console.error(nextStep);
  return EXIT_REFUSED;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printUsage((line) => console.log(line));
    return EXIT_OK;
  }
  if (!opts.project || !opts.store || !opts.branch) {
    printUsage((line) => console.error(line));
    console.error(`ERROR: --project, --store and --branch are all required.`);
    return EXIT_ERROR;
  }

  const project = assertProject(opts.project);
  const storeId = assertDocId(opts.store, 'Store id');
  const branchId = assertDocId(opts.branch, 'Branch id');

  console.log(`=== PILOT STOREFRONT -> BRANCH LINK (${opts.apply ? 'APPLY' : 'DRY RUN'}) ===`);
  console.log(`project      : ${project}`);
  console.log(`storefront   : stores/${storeId}`);
  console.log(`branch       : branches/${branchId}`);
  console.log('transport    : Firestore REST reads; the only write is PATCH stores/<id> with updateMask=partnerBranchId');
  console.log('redaction    : no token, credential path, client_email or verbatim Petpooja outlet code is printed');

  const token = await getAccessToken();

  // ---- 1. the storefront must already exist: this tool never creates one ----
  const storeRead = await firestoreGet(docUrl(project, 'stores', storeId), token);
  if (storeRead.status === 404) {
    console.error(`ERROR: stores/${storeId} does not exist in project ${project}.`);
    console.error('This tool only links an EXISTING storefront; it will not create one.');
    return EXIT_ERROR;
  }
  const store = decodeFields(storeRead.fields);
  const currentLink = nonEmptyString(store.partnerBranchId);

  // ---- 2. an existing link is a business fact, not something to overwrite ----
  if (currentLink) {
    if (currentLink === branchId) {
      console.log(`NO-OP: stores/${storeId}.partnerBranchId is already "${branchId}".`);
      console.log('Nothing was written. The mapping was NOT re-validated, because no write was proposed.');
      printNextStep(project, storeId, branchId, 'verify the existing link');
      return EXIT_OK;
    }
    return refuse(
      `stores/${storeId} is already linked to a DIFFERENT branch; relinking is a business decision, never a script accident.`,
      [
        `current  partnerBranchId : "${currentLink}"`,
        `proposed partnerBranchId : "${branchId}"`,
        'No write attempted. To change an existing link, get an explicit owner decision and a reviewed migration step.',
      ],
      nextStepCommand(project, storeId, branchId, 'inspect the conflict before deciding anything'),
    );
  }
  console.log(`current partnerBranchId : (none or empty)`);

  // ---- 3. the branch must exist, or order time fails with BRANCH_UNAVAILABLE ----
  const branchRead = await firestoreGet(docUrl(project, 'branches', branchId), token);
  if (branchRead.status === 404) {
    return refuse(
      `branches/${branchId} does not exist in project ${project}.`,
      [
        'Linking to a missing branch would produce BRANCH_UNAVAILABLE (503) at order time,',
        'which is worse than leaving the storefront unlinked (STORE_NOT_LINKED, 409).',
        `This is distinct from a missing storefront: stores/${storeId} does exist.`,
      ],
      nextStepCommand(project, storeId, branchId, 'confirm the intended branch id'),
    );
  }
  const branch = decodeFields(branchRead.fields);

  // branch_secrets is optional: it is read when present and ignored when absent.
  const secretRead = await firestoreGet(docUrl(project, 'branch_secrets', branchId), token);
  const secretDocExists = secretRead.status !== 404;
  const secret = secretDocExists ? decodeFields(secretRead.fields) : {};

  // ---- 4. the mapping is proven from the store's own menu rows, or refused ----
  const storeRestId = nonEmptyString(store.petpoojaRestId);
  console.log(`store name              : ${nonEmptyString(store.name) ?? '(absent)'}`);
  console.log(`store petpoojaRestId    : ${describeOutletCode(storeRestId)}`);
  if (!storeRestId) {
    return refuse(
      `stores/${storeId}.petpoojaRestId is missing or empty, so the store's menu rows cannot be identified.`,
      [
        'Without the outlet code there is no way to prove which menu belongs to this storefront,',
        'and an unprovable link is exactly the accident this tool exists to prevent.',
        'Record petpoojaRestId on the storefront (from the Petpooja console) and re-run.',
      ],
      nextStepCommand(project, storeId, branchId, 'record the outlet code first'),
    );
  }

  // Products carry `restId` (menu-sync field, menuSyncWebhook.ts:793-809) and
  // older rows may carry `petpoojaRestId`. Query both and union by document
  // name: any contamination only ADDS rows, and step 4 below refuses on those,
  // so the union can never make a bad mapping look proven.
  const byRestId = await queryProductsByField(project, token, 'restId', storeRestId);
  const byPetpoojaRestId = await queryProductsByField(project, token, 'petpoojaRestId', storeRestId);

  if (!byRestId.complete || !byPetpoojaRestId.complete) {
    return refuse(
      'the menu query did not return completely within the page ceiling, so the mapping cannot be proven.',
      [
        'A partial read is not evidence. Refusing rather than asserting a mapping from part of the menu.',
        `page ceiling: ${MENU_PAGE_SIZE} rows x ${MENU_MAX_PAGES} pages`,
      ],
      nextStepCommand(project, storeId, branchId, 'retry once the menu is readable'),
    );
  }

  const menuRows = new Map();
  for (const document of [...byRestId.documents, ...byPetpoojaRestId.documents]) {
    if (document?.name) menuRows.set(document.name, document);
  }

  const counts = new Map();
  for (const document of menuRows.values()) {
    const tokenLabel = branchToken(document.fields);
    counts.set(tokenLabel, (counts.get(tokenLabel) ?? 0) + 1);
  }
  const sortedCounts = [...counts.entries()].sort((left, right) => right[1] - left[1]);

  // Strict: a row proves the mapping only when its branchId IS the target string.
  const everyRowMatches = [...menuRows.values()].every(
    (document) => decodeValue(document.fields?.branchId) === branchId,
  );
  const distinctCount = counts.size;
  const mappingProven = menuRows.size > 0 && everyRowMatches && distinctCount === 1;

  // ---- 5. written-out plan ----
  const identity = evaluateOutletIdentity(branch, secret, secretDocExists, storeRestId);

  console.log('');
  console.log('--- EVIDENCE ---');
  console.log(`branch document         : branches/${branchId} exists`);
  console.log('outlet identity checks (strongest first):');
  for (const line of identity.lines) console.log(line);
  console.log(`menu rows matched       : ${menuRows.size} distinct product document(s)`);
  console.log(`  filter restId         : ${byRestId.documents.length} rows`);
  console.log(`  filter petpoojaRestId : ${byPetpoojaRestId.documents.length} rows`);
  if (sortedCounts.length === 0) {
    console.log('  distinct branchId     : none (no rows matched)');
  } else {
    for (const [label, count] of sortedCounts) {
      console.log(`  branchId ${label.padEnd(28)} : ${count} row(s)`);
    }
  }

  console.log('');
  console.log('--- PROPOSED CHANGE ---');
  console.log(`document                : stores/${storeId}`);
  console.log('current partnerBranchId : (none or empty)');
  console.log(`proposed partnerBranchId: "${branchId}"`);
  console.log('write shape             : PATCH ?updateMask.fieldPaths=partnerBranchId  { partnerBranchId: stringValue }');
  console.log('admin_stores mirror     : deliberately NOT touched — linking is a `stores` concern, and');
  console.log('                          rewriting the directory mirror is a separate reviewed action.');
  console.log('branch_secrets          : read-only here; writes are out of scope.');

  // ---- 6. verdict: refusals are checked before anything is written ----
  console.log('');
  console.log('--- VERDICT ---');
  if (menuRows.size === 0) {
    console.log('mapping      : REFUSE — the store has no menu rows, so the link would be unverifiable');
  } else if (!mappingProven) {
    console.log('mapping      : REFUSE — the menu rows do not agree unanimously on the target branch');
  } else {
    console.log(`mapping      : PROVEN — all ${menuRows.size} menu rows carry branchId "${branchId}"`);
  }

  if (identity.verdict === 'MISMATCH') {
    console.log(`outlet identity: REFUSE — ${identity.source} disagrees with the store's petpoojaRestId`);
    console.log('               this is the strongest evidence of a mis-link: the branch is a different POS outlet');
  } else if (identity.verdict === 'MATCH') {
    console.log(`outlet identity: MATCH — proven by ${identity.source}`);
  } else {
    console.log('outlet identity: WARNING — no Petpooja identity is recorded for this branch');
    console.log('               (checked branch_secrets.petpoojaStoreId/restIDs and branches.petpoojaStoreId/restIDs).');
    console.log("               The branch's Petpooja identity is not recorded, so this link rests on the menu rows alone;");
    console.log('               confirm in Petpooja before going live.');
  }

  if (menuRows.size === 0) {
    return refuse(
      'the store has no menu, so the link would be unverifiable.',
      [
        `No products matched the outlet code of stores/${storeId} (by restId or petpoojaRestId).`,
        'Order creation compares product.branchId against partnerBranchId, so an empty menu proves nothing.',
        'Sync the menu first, then re-run this tool.',
      ],
      nextStepCommand(project, storeId, branchId, 'inspect the storefront and menu'),
    );
  }
  if (!mappingProven) {
    const found = sortedCounts.map(([label, count]) => `${label} (${count})`).join(', ');
    return refuse(
      `the menu rows do not all point at "${branchId}", so the mapping is not proven.`,
      [
        `requested branchId: "${branchId}"`,
        `menu rows say     : ${found}`,
        'Values above are reported exactly as stored; null and absent are distinct markers.',
        'No substring matching, no store-name inference, no guessing. Reconcile the menu first.',
      ],
      nextStepCommand(project, storeId, branchId, 'inspect the mismatched menu before deciding'),
    );
  }
  if (identity.verdict === 'MISMATCH') {
    return refuse(
      `${identity.source} disagrees with stores/${storeId}.petpoojaRestId.`,
      [
        "The menu agrees with the requested branch, but the branch's Petpooja identity points elsewhere.",
        'That combination means the branch is configured for a different POS outlet; linking would push KOT',
        'to the wrong kitchen. Fix the branch identity first — do not link around it.',
      ],
      nextStepCommand(project, storeId, branchId, 'reconcile the Petpooja outlet mapping'),
    );
  }

  if (!opts.apply) {
    console.log('');
    console.log('DRY RUN — nothing was written.');
    printNextStep(project, storeId, branchId, 'verify after a real link');
    console.log(`To link for real: node scripts/pilot-20261128/link-pilot-store.mjs --project ${project} --store ${storeId} --branch ${branchId} --apply`);
    return EXIT_OK;
  }

  // ---- 7. the single write, then a readback that proves nothing else moved ----
  const beforeWire = pickWire(storeRead.fields, PRESERVED_STORE_FIELDS);
  const patch = await firestorePatchBranchLink(project, storeId, branchId, token);
  if (patch.status === 404) {
    console.error(`ERROR: stores/${storeId} disappeared between the read and the write.`);
    console.error('It may have been deleted concurrently; the document may be in an unexpected state.');
    return EXIT_ERROR;
  }
  console.log('APPLIED: PATCH sent with updateMask.fieldPaths=partnerBranchId only.');

  const afterRead = await firestoreGet(docUrl(project, 'stores', storeId), token);
  if (afterRead.status === 404) {
    console.error(`FAIL: stores/${storeId} is missing on readback.`);
    console.error('The document may be in an unexpected state; investigate before writing anything else.');
    return EXIT_REFUSED;
  }
  const after = decodeFields(afterRead.fields);
  const linkOk = after.partnerBranchId === branchId;
  const afterWire = pickWire(afterRead.fields, PRESERVED_STORE_FIELDS);
  const preservedOk = beforeWire === afterWire;

  console.log('');
  console.log('--- READBACK ---');
  console.log(`partnerBranchId         : ${linkOk ? 'PASS' : 'FAIL'}  ${JSON.stringify(after.partnerBranchId ?? null)} (expected ${JSON.stringify(branchId)})`);
  console.log(`untouched fields        : ${preservedOk ? 'PASS' : 'FAIL'}  ${PRESERVED_STORE_FIELDS.join(', ')} identical to the pre-write values (key order normalised)`);
  if (!preservedOk) {
    const changed = PRESERVED_STORE_FIELDS.filter((key) => {
      const before = canonicalJson(hasField(storeRead.fields, key) ? storeRead.fields[key] : { absent: true });
      const now = canonicalJson(hasField(afterRead.fields, key) ? afterRead.fields[key] : { absent: true });
      return before !== now;
    });
    console.log(`changed field(s)        : ${changed.join(', ') || '(none identified)'}`);
  }

  printNextStep(project, storeId, branchId, 'verify the link');
  if (!linkOk || !preservedOk) {
    console.log('READBACK VERDICT: FAIL');
    console.log('The document may be in an unexpected state. Do not retry blindly: inspect it first.');
    return EXIT_REFUSED;
  }
  console.log('READBACK VERDICT: PASS');
  return EXIT_OK;
}

main().then(
  (code) => { process.exitCode = code; },
  (error) => {
    const message = error instanceof PilotLinkError ? error.message : 'Unexpected failure (details withheld).';
    console.error(`ERROR: ${message}`);
    process.exitCode = EXIT_ERROR;
  },
);
