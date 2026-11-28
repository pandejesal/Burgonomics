#!/usr/bin/env node
/**
 * Correct an already-provisioned kitchen login to the minimum role, then prove
 * it against the real rules.
 *
 * Why `branch_staff` and not `regional_manager`
 * ---------------------------------------------
 * `regional_manager` can enter the admin Control Room and carries a broad
 * permission set. `branch_staff` is the narrowest operator role: routePolicy
 * sends it to `/kds`, `/orders`, `/dashboard`, `/menu`, `/delivery-queue` only,
 * and `/admin` bounces it. That is the kitchen.
 *
 * Why the singular `branchId`
 * ---------------------------
 * firestore.rules `ownsBranch()` compares against `getAdminDoc().data.branchId`
 * (singular) while the app reads `branchIds[]`. Writing only the array yields a
 * login that succeeds and then gets permission-denied on every order.
 *
 * Usage
 *   node scripts/pilot-20261128/fix-kitchen-login-role.mjs \
 *     --project <id> --uid <uid> --branch <id> --out <credentials.md> [--apply]
 */

import { readFileSync, writeFileSync } from 'node:fs';

const PROJECT_RE = /^[A-Za-z0-9_-]{1,64}$/;
const BRANCH_RE = /^[A-Za-z0-9_.~+-]{1,256}$/;
const USAGE =
  'Usage: node scripts/pilot-20261128/fix-kitchen-login-role.mjs --project <id> --uid <uid> --branch <id> --out <file> [--apply]';

function parseArgs(argv) {
  const opts = { apply: false, help: false };
  const flags = new Set(['project', 'uid', 'branch', 'out']);
  for (let i = 0; i < argv.length; i += 1) {
    const t = argv[i];
    if (t === '--apply') { opts.apply = true; continue; }
    if (t === '--help' || t === '-h') { opts.help = true; continue; }
    if (!t.startsWith('--')) throw new Error(`Unexpected argument: ${t}`);
    const name = t.slice(2);
    if (!flags.has(name)) throw new Error(`Unknown flag: --${name}`);
    opts[name] = argv[i + 1];
    i += 1;
  }
  return opts;
}

function token() {
  const v = process.env.FIRESTORE_ACCESS_TOKEN;
  if (!v || !v.trim()) throw new Error('No token. Run through _tools/run-with-firebase-token.cjs.');
  return v.trim();
}

async function patch(project, collection, id, fields, bearer) {
  const enc = (v) => {
    if (v === null || v === undefined) return { nullValue: null };
    if (typeof v === 'boolean') return { booleanValue: v };
    if (typeof v === 'number') return { integerValue: String(v) };
    if (Array.isArray(v)) return { arrayValue: { values: v.map(enc) } };
    return { stringValue: String(v) };
  };
  const body = { fields: {} };
  for (const [k, v] of Object.entries(fields)) body.fields[k] = enc(v);
  const mask = Object.keys(fields).map((k) => `updateMask.fieldPaths=${encodeURIComponent(k)}`).join('&');
  const r = await fetch(
    `https://firestore.googleapis.com/v1/projects/${project}/databases/(default)/documents/${collection}/${encodeURIComponent(id)}?${mask}`,
    { method: 'PATCH', headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' }, body: JSON.stringify(body) },
  );
  if (!r.ok) throw new Error(`PATCH ${collection}/${id} failed: HTTP ${r.status} ${(await r.text()).slice(0, 160)}`);
}

function readCreds(file) {
  const text = readFileSync(file, 'utf8');
  const email = (text.match(/\|\s*Email\s*\|\s*([^|\s]+)\s*\|/) || [])[1];
  const password = (text.match(/\|\s*Password\s*\|\s*([^|\s]+)\s*\|/) || [])[1];
  if (!email || !password) throw new Error('Could not read email/password from the credentials file.');
  return { email, password };
}

async function apiKey() {
  const r = await fetch('https://burgonomics-partner.web.app/__/firebase/init.json');
  const j = await r.json();
  return j.apiKey;
}

async function signIn(key, email, password) {
  const r = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(key)}`,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password, returnSecureToken: true }) },
  );
  const j = await r.json();
  if (!j.idToken) throw new Error(`Sign-in failed: ${j?.error?.message || r.status}`);
  return j.idToken;
}

/** Runs a branch-scoped orders query AS THE KITCHEN ACCOUNT. 200 = allowed, 403 = denied. */
async function queryOrders(project, idToken, branchId) {
  const body = {
    structuredQuery: {
      from: [{ collectionId: 'orders' }],
      where: { fieldFilter: { field: { fieldPath: 'branchId' }, op: 'EQUAL', value: { stringValue: branchId } } },
      limit: 1,
    },
  };
  const r = await fetch(
    `https://firestore.googleapis.com/v1/projects/${project}/databases/(default)/documents:runQuery`,
    { method: 'POST', headers: { authorization: `Bearer ${idToken}`, 'content-type': 'application/json' }, body: JSON.stringify(body) },
  );
  return { status: r.status };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { console.log(USAGE); return 0; }
  for (const k of ['project', 'uid', 'branch', 'out']) if (!opts[k]) throw new Error(`--${k} required`);
  if (!PROJECT_RE.test(opts.project)) throw new Error('bad project');
  if (!BRANCH_RE.test(opts.branch)) throw new Error('bad branch');

  const bearer = token();
  const before = readCreds(opts.out);

  console.log('=== ROLE CORRECTION - written so far: NONE ===');
  console.log(`project : ${opts.project}`);
  console.log(`uid     : ${opts.uid.slice(0, 8)}…`);
  console.log(`branch  : ${opts.branch}`);
  console.log('new role: branch_staff (+ singular branchId for the rules)');

  if (!opts.apply) { console.log('\n=== DRY RUN - nothing written. ==='); return 0; }

  await patch(opts.project, 'admins', opts.uid, {
    role: 'branch_staff',
    branchIds: [opts.branch],
    branchId: opts.branch,
    active: true,
  }, bearer);
  await patch(opts.project, 'users', opts.uid, {
    role: 'branch_staff',
    branchIds: [opts.branch],
    active: true,
  }, bearer);
  console.log('DOCS: PASS (role=branch_staff, branchId set, users.active=true)');

  const key = await apiKey();
  const idToken = await signIn(key, before.email, before.password);
  console.log('SIGN-IN: PASS');

  const own = await queryOrders(opts.project, idToken, opts.branch);
  const other = await queryOrders(opts.project, idToken, 'demo');
  console.log(`RULES own branch (${opts.branch}): HTTP ${own.status} -> ${own.status === 200 ? 'ALLOWED' : 'DENIED'}`);
  console.log(`RULES other branch (demo): HTTP ${other.status} -> ${other.status === 403 ? 'DENIED (correct)' : 'ALLOWED (WRONG)'}`);

  // Keep the credentials file truthful about the final role.
  const text = readFileSync(opts.out, 'utf8')
    .replace(/\|\s*Role\s*\|\s*[^|]+\|/, `| Role | branch_staff (single outlet) |`)
    .replace(/# Pilot kitchen login/, '# Pilot kitchen login\n\nFinal role: **branch_staff** — signs in to the Kitchen screen (`/kds`) for one outlet only.');
  writeFileSync(opts.out, text, 'utf8');

  return own.status === 200 && other.status === 403 ? 0 : 1;
}

main().then((c) => process.exit(c)).catch((e) => { console.error(`ERROR: ${e.message}`); process.exit(1); });
