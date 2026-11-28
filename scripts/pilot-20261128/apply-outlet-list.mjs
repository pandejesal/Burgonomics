#!/usr/bin/env node
/**
 * Apply an outlet-list change to the `branches` collection — reversibly.
 *
 * Why a plan file and a backup
 * ----------------------------
 * Aditya's list mixes three different operations (open an existing outlet, create
 * new ones, delete two). Doing that by hand is how registries drift. This tool
 * takes a declarative plan, prints exactly what it will do, writes a full backup
 * of every document it touches BEFORE it touches it, and verifies each write by
 * reading it back.
 *
 * It refuses to create an outlet without finite coordinates. A wrong pin is worse
 * than a missing outlet: the delivery radius and the rider both depend on it.
 *
 * Usage
 *   node scripts/pilot-20261128/apply-outlet-list.mjs --plan plan.json --project <id> [--apply]
 *
 * Plan shape
 *   {
 *     "operations": [
 *       { "op": "update", "id": "vallabh-vidhyanagar", "set": { "status": "active", ... } },
 *       { "op": "create", "id": "ghatlodiya", "doc": { ...full fields... } },
 *       { "op": "delete", "id": "patan" }
 *     ]
 *   }
 *
 * Rollback
 *   Two files are written before anything changes:
 *   - `<backup>.json` holds `rawFields` (the exact Firestore value objects) and
 *     `decoded` (readable values). `rawFields` is the authoritative copy.
 *   - `<backup>.restore.json` is a plan this tool can consume to put the
 *     logical values back. It is best-effort: a Firestore `timestamp` returns as
 *     a string, so for a byte-exact restore use `rawFields` against the REST API.
 *
 * Auth: run through scripts/pilot-20261128/_tools/run-with-firebase-token.cjs
 * so FIRESTORE_ACCESS_TOKEN is minted in memory. No credential is read or printed.
 */

import { readFileSync, writeFileSync } from 'node:fs';

const FIRESTORE_BASE = 'https://firestore.googleapis.com/v1';
const PROJECT_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ID_RE = /^[A-Za-z0-9_.~+-]{1,256}$/;
const USAGE =
  'Usage: node scripts/pilot-20261128/apply-outlet-list.mjs --plan <plan.json> --project <id> [--apply]';

class PlanError extends Error {
  constructor(message, code = 'PLAN_ERROR') {
    super(message);
    this.name = 'PlanError';
    this.code = code;
  }
}

function parseArgs(argv) {
  const opts = { apply: false, help: false };
  const valueFlags = new Set(['plan', 'project', 'backup']);
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--apply') {
      opts.apply = true;
      continue;
    }
    if (token === '--help' || token === '-h') {
      opts.help = true;
      continue;
    }
    if (!token.startsWith('--')) throw new PlanError(`Unexpected argument: ${token}`, 'USAGE');
    const name = token.slice(2);
    if (!valueFlags.has(name)) throw new PlanError(`Unknown flag: --${name}`, 'USAGE');
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new PlanError(`--${name} needs a value`, 'USAGE');
    }
    opts[name] = value;
    index += 1;
  }
  return opts;
}

/* ------------------------------------------------------------------ *
 * Firestore value encoding
 * ------------------------------------------------------------------ */

function encode(value) {
  if (value === null || value === undefined) return { nullValue: null };
  if (typeof value === 'boolean') return { booleanValue: value };
  if (typeof value === 'number') {
    return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
  }
  if (typeof value === 'string') return { stringValue: value };
  if (Array.isArray(value)) return { arrayValue: { values: value.map(encode) } };
  if (typeof value === 'object') {
    const fields = {};
    for (const [key, nested] of Object.entries(value)) fields[key] = encode(nested);
    return { mapValue: { fields } };
  }
  throw new PlanError(`Cannot encode value of type ${typeof value}`);
}

function decode(value) {
  if (!value) return null;
  if ('nullValue' in value) return null;
  if ('booleanValue' in value) return value.booleanValue;
  if ('integerValue' in value) return Number(value.integerValue);
  if ('doubleValue' in value) return value.doubleValue;
  if ('stringValue' in value) return value.stringValue;
  if ('timestampValue' in value) return value.timestampValue;
  if ('arrayValue' in value) return (value.arrayValue.values || []).map(decode);
  if ('mapValue' in value) {
    const out = {};
    for (const [key, nested] of Object.entries(value.mapValue.fields || {})) out[key] = decode(nested);
    return out;
  }
  return null;
}

function decodeDoc(doc) {
  const out = {};
  for (const [key, value] of Object.entries(doc.fields || {})) out[key] = decode(value);
  return out;
}

/* ------------------------------------------------------------------ *
 * REST
 * ------------------------------------------------------------------ */

function token() {
  const inline = process.env.FIRESTORE_ACCESS_TOKEN;
  if (!inline || !inline.trim()) {
    throw new PlanError('No token. Run through _tools/run-with-firebase-token.cjs.', 'CREDENTIALS');
  }
  return inline.trim();
}

function docUrl(project, collection, id) {
  return `${FIRESTORE_BASE}/projects/${project}/databases/(default)/documents/${collection}/${encodeURIComponent(id)}`;
}

async function readDoc(project, collection, id, bearer) {
  const response = await fetch(docUrl(project, collection, id), {
    headers: { authorization: `Bearer ${bearer}` },
  });
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new PlanError(`Read failed for ${collection}/${id}: HTTP ${response.status}`, 'READ_FAILED');
  }
  return response.json();
}

async function patchDoc(project, collection, id, fields, bearer) {
  const mask = Object.keys(fields)
    .map((key) => `updateMask.fieldPaths=${encodeURIComponent(key)}`)
    .join('&');
  const body = { fields: {} };
  for (const [key, value] of Object.entries(fields)) body.fields[key] = encode(value);
  // currentDocument.exists=true: an update must never CREATE a partial document
  // if the record disappears between the precondition read and this write.
  const response = await fetch(`${docUrl(project, collection, id)}?${mask}&currentDocument.exists=true`, {
    method: 'PATCH',
    headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new PlanError(
      `Patch failed for ${collection}/${id}: HTTP ${response.status} ${(await response.text()).slice(0, 200)}`,
      'WRITE_FAILED',
    );
  }
  return response.json();
}

async function createDoc(project, collection, id, fields, bearer) {
  const body = { fields: {} };
  for (const [key, value] of Object.entries(fields)) body.fields[key] = encode(value);
  const response = await fetch(
    `${FIRESTORE_BASE}/projects/${project}/databases/(default)/documents/${collection}?documentId=${encodeURIComponent(id)}`,
    {
      method: 'POST',
      headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    },
  );
  if (!response.ok) {
    throw new PlanError(
      `Create failed for ${collection}/${id}: HTTP ${response.status} ${(await response.text()).slice(0, 200)}`,
      'WRITE_FAILED',
    );
  }
  return response.json();
}

async function deleteDoc(project, collection, id, bearer) {
  const response = await fetch(docUrl(project, collection, id), {
    method: 'DELETE',
    headers: { authorization: `Bearer ${bearer}` },
  });
  if (!response.ok && response.status !== 404) {
    throw new PlanError(
      `Delete failed for ${collection}/${id}: HTTP ${response.status}`,
      'WRITE_FAILED',
    );
  }
}

/* ------------------------------------------------------------------ *
 * Plan validation
 * ------------------------------------------------------------------ */

function validatePlan(raw) {
  const ops = Array.isArray(raw) ? raw : raw?.operations;
  if (!Array.isArray(ops) || ops.length === 0) {
    throw new PlanError('Plan must contain a non-empty "operations" array.', 'USAGE');
  }
  const seen = new Set();
  return ops.map((op, index) => {
    const at = `operations[${index}]`;
    if (!op || typeof op !== 'object') throw new PlanError(`${at} is not an object.`);
    if (!['create', 'update', 'delete'].includes(op.op)) {
      throw new PlanError(`${at}.op must be create, update or delete.`);
    }
    if (typeof op.id !== 'string' || !ID_RE.test(op.id)) {
      throw new PlanError(`${at}.id is missing or contains unsupported characters.`);
    }
    const key = `${op.op}:${op.id}`;
    if (seen.has(key)) throw new PlanError(`${at} duplicates ${key}.`);
    seen.add(key);

    if (op.op === 'create') {
      if (!op.doc || typeof op.doc !== 'object') throw new PlanError(`${at}.doc is required.`);
      for (const field of ['name', 'city', 'status', 'active']) {
        if (op.doc[field] === undefined) throw new PlanError(`${at}.doc.${field} is required.`);
      }
      const lat = op.doc.coordinates?.lat ?? op.doc.lat;
      const lng = op.doc.coordinates?.lng ?? op.doc.lng;
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        throw new PlanError(`${at} has no finite coordinates — refusing to guess a pin.`);
      }
      if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
        throw new PlanError(`${at} coordinates are outside the valid range.`);
      }
    }
    if (op.op === 'update') {
      if (!op.set || typeof op.set !== 'object' || Object.keys(op.set).length === 0) {
        throw new PlanError(`${at}.set must contain at least one field.`);
      }
      // A nested object would be written as updateMask=<key>, which REPLACES the
      // whole map and silently drops its siblings (Hydrogen, 28 Nov 2026).
      // Refuse it rather than corrupt a document: flatten at the call site.
      for (const [key, value] of Object.entries(op.set)) {
        if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
          throw new PlanError(
            `${at}.set.${key} is a nested object. Write the full map explicitly, or patch a scalar; ` +
              'a top-level mask entry would replace the entire map.',
          );
        }
      }
    }
    return op;
  });
}

/* ------------------------------------------------------------------ *
 * Main
 * ------------------------------------------------------------------ */

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(USAGE);
    return 0;
  }
  if (!opts.plan) throw new PlanError('--plan is required', 'USAGE');
  if (!opts.project || !PROJECT_RE.test(opts.project)) {
    throw new PlanError('--project is required and must be a valid project id', 'USAGE');
  }
  // Fail closed on production. Staging tooling has no business holding a
  // production project id, and every previous incident here started with
  // "someone pointed the tool at the wrong project".
  if (/^burgonomics-prod$/.test(opts.project)) {
    throw new PlanError('Refusing to write to burgonomics-prod: this tool is staging-only.', 'PRODUCTION');
  }

  const planText = readFileSync(opts.plan, 'utf8').replace(/^\uFEFF/, '');
  const plan = validatePlan(JSON.parse(planText));
  const collection = 'branches';
  const bearer = token();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');

  console.log('=== OUTLET PLAN - written so far: NONE ===');
  console.log(`project    : ${opts.project}`);
  console.log(`collection : ${collection}`);
  console.log(`operations : ${plan.length}`);
  for (const op of plan) console.log(`  ${op.op.padEnd(7)} ${op.id}`);

  // Read the current state of everything the plan touches, before any write.
  const before = {};
  for (const op of plan) {
    before[op.id] = await readDoc(opts.project, collection, op.id, bearer);
  }

  const problems = [];
  for (const op of plan) {
    if (op.op === 'create' && before[op.id]) problems.push(`create ${op.id}: already exists`);
    if ((op.op === 'update' || op.op === 'delete') && !before[op.id]) {
      problems.push(`${op.op} ${op.id}: document not found`);
    }
  }
  if (problems.length) {
    throw new PlanError(`Plan cannot run:\n  - ${problems.join('\n  - ')}`, 'PRECONDITION');
  }

  if (!opts.apply) {
    console.log('\n=== DRY RUN - nothing written. Re-run with --apply. ===');
    return 0;
  }

  // Backup first. Anything that goes wrong after this point is recoverable.
  //
  // `rawFields` is the exact Firestore JSON value object returned by the API and
  // is the ONLY form that round-trips every type (timestamp, geopoint,
  // reference, bytes, 64-bit integer, whole-number double). `decoded` exists for
  // humans and for building a restore plan; it is not type-exact, so never treat
  // it as the authoritative copy.
  const backup = {
    at: new Date().toISOString(),
    project: opts.project,
    collection,
    documents: {},
  };
  for (const op of plan) {
    backup.documents[op.id] = before[op.id]
      ? { rawFields: before[op.id].fields || {}, decoded: decodeDoc(before[op.id]) }
      : null;
  }
  const backupPath = opts.backup || `outlet-backup-${stamp}.json`;
  writeFileSync(backupPath, JSON.stringify(backup, null, 2), 'utf8');

  // A best-effort restore plan in the same shape this tool consumes. It restores
  // the logical values; where a field was a Firestore timestamp it comes back as
  // a string, so `rawFields` above remains the exact copy.
  const restorePlan = { operations: [] };
  for (const op of plan) {
    const doc = backup.documents[op.id];
    if (!doc) continue;
    if (op.op === 'delete') restorePlan.operations.push({ op: 'create', id: op.id, doc: doc.decoded });
    if (op.op === 'update') {
      const set = {};
      for (const key of Object.keys(op.set)) set[key] = doc.decoded[key] ?? null;
      restorePlan.operations.push({ op: 'update', id: op.id, set });
    }
  }
  const restorePath = backupPath.replace(/\.json$/i, '') + '.restore.json';
  writeFileSync(restorePath, JSON.stringify(restorePlan, null, 2), 'utf8');
  console.log(`\nBACKUP written: ${backupPath}`);
  console.log(`RESTORE PLAN : ${restorePath} (logical values; rawFields is the exact copy)`);

  let failures = 0;
  for (const op of plan) {
    if (op.op === 'update') {
      await patchDoc(opts.project, collection, op.id, op.set, bearer);
      const after = await readDoc(opts.project, collection, op.id, bearer);
      const fields = decodeDoc(after);
      const ok = Object.entries(op.set).every(([key, value]) => {
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          return Object.entries(value).every(([k2, v2]) => fields[key]?.[k2] === v2);
        }
        return fields[key] === value;
      });
      console.log(`UPDATE ${op.id}: READBACK ${ok ? 'PASS' : 'FAIL'}`);
      if (!ok) failures += 1;
    } else if (op.op === 'create') {
      await createDoc(opts.project, collection, op.id, op.doc, bearer);
      const after = await readDoc(opts.project, collection, op.id, bearer);
      const fields = decodeDoc(after);
      const ok =
        fields.name === op.doc.name &&
        fields.status === op.doc.status &&
        fields.active === op.doc.active;
      console.log(`CREATE ${op.id}: READBACK ${ok ? 'PASS' : 'FAIL'}`);
      if (!ok) failures += 1;
    } else {
      await deleteDoc(opts.project, collection, op.id, bearer);
      const after = await readDoc(opts.project, collection, op.id, bearer);
      console.log(`DELETE ${op.id}: READBACK ${after ? 'FAIL (still present)' : 'PASS'}`);
      if (after) failures += 1;
    }
  }

  console.log(`\napplied=${plan.length} failed=${failures}`);
  return failures === 0 ? 0 : 1;
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(`ERROR: ${error.message}`);
    process.exit(error.code === 'PLAN_ERROR' ? 1 : 1);
  });
