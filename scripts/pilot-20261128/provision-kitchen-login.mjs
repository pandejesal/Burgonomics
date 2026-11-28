#!/usr/bin/env node
/**
 * Provision one kitchen (KDS) login for a single outlet.
 *
 * What it creates, and why both documents are needed
 * --------------------------------------------------
 * 1. A Firebase Auth user (email + generated password).
 * 2. `admins/{uid}` — the partner console reads its session from here
 *    (burgonomics-partner/src/stores/authStore.ts:106). Role must be one of
 *    VALID_OPERATOR_ROLES.
 * 3. `users/{uid}` with `active: true` — firestore.rules calls `staffActive()`,
 *    which reads `users/{uid}.active` and fails closed if it is missing. Every
 *    admin doc in this project is missing that field today, which is why a
 *    freshly created admin can sign in and then read nothing.
 *
 * Why `regional_manager`
 * ----------------------
 * The orders read rule allows `support` (all branches - too wide),
 * `regionalOrderRead()` (role `regional_manager` + `branchIds` contains the
 * order's branchId + active), the customer themselves, or `ownsBranch()`.
 * And the console menu requires `admin.orders.view` / `admin.dashboard.view`,
 * which `permissionsForRole` grants to brand_owner, developer and
 * regional_manager only — branch_owner gets an EMPTY menu. So regional_manager
 * with a one-element branchIds is the narrowest role that can actually see the
 * board.
 *
 * Password handling: generated in memory, written only to the --out file, never
 * printed. The script proves the credential works by signing in against the
 * Identity Toolkit REST endpoint and reporting PASS/FAIL only.
 *
 * Usage
 *   node scripts/pilot-20261128/provision-kitchen-login.mjs \
 *     --project burgonomics-7faa8 --branch mansi-circle \
 *     --email mansi.kitchen@burgonomics.test --name "Mansi Circle Kitchen" \
 *     --out C:\path\to\PILOT-KITCHEN-LOGIN.md [--apply]
 *
 * Auth: run through scripts/pilot-20261128/_tools/run-with-firebase-token.cjs
 */

import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const PROJECT_RE = /^[A-Za-z0-9_-]{1,64}$/;
const BRANCH_RE = /^[A-Za-z0-9_.~+-]{1,256}$/;
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const USAGE =
  'Usage: node scripts/pilot-20261128/provision-kitchen-login.mjs --project <id> --branch <id> --email <addr> --name "<name>" --out <file> [--apply]';

class ProvisionError extends Error {
  constructor(message, code = 'PROVISION_ERROR') {
    super(message);
    this.name = 'ProvisionError';
    this.code = code;
  }
}

function parseArgs(argv) {
  const opts = { apply: false, help: false };
  const valueFlags = new Set(['project', 'branch', 'email', 'name', 'out', 'role']);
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
    if (!token.startsWith('--')) throw new ProvisionError(`Unexpected argument: ${token}`, 'USAGE');
    const name = token.slice(2);
    if (!valueFlags.has(name)) throw new ProvisionError(`Unknown flag: --${name}`, 'USAGE');
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new ProvisionError(`--${name} needs a value`, 'USAGE');
    }
    opts[name] = value;
    index += 1;
  }
  return opts;
}

function token() {
  const inline = process.env.FIRESTORE_ACCESS_TOKEN;
  if (!inline || !inline.trim()) {
    throw new ProvisionError('No token. Run through _tools/run-with-firebase-token.cjs.', 'CREDENTIALS');
  }
  return inline.trim();
}

/** Reads the public web API key that Firebase Hosting serves for its own project. */
async function webApiKey() {
  if (process.env.FIREBASE_WEB_API_KEY) return process.env.FIREBASE_WEB_API_KEY.trim();
  // Firebase Hosting reserves this path and answers with the project's public
  // web config. It is the same key the browser bundle ships, so it is not a
  // secret - but it is the project's, which is why it must come from HERE and
  // not from a copied constant.
  for (const origin of ['https://burgonomics-partner.web.app', 'https://burgonomics-7faa8.web.app']) {
    try {
      const response = await fetch(`${origin}/__/firebase/init.json`);
      if (!response.ok) continue;
      const body = await response.json();
      if (typeof body.apiKey === 'string' && body.apiKey.startsWith('AIza')) return body.apiKey;
    } catch {
      // try the next origin
    }
  }
  return null;
}

async function createAuthUser(project, bearer, email, password, displayName) {
  const response = await fetch(`https://identitytoolkit.googleapis.com/v1/projects/${project}/accounts`, {
    method: 'POST',
    headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      email,
      password,
      displayName,
      emailVerified: true,
    }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = body?.error?.message || `HTTP ${response.status}`;
    throw new ProvisionError(`Auth user create failed: ${message}`, 'AUTH_FAILED');
  }
  return body.localId;
}

async function signIn(apiKey, email, password) {
  const response = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    },
  );
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.idToken) {
    return { ok: false, reason: body?.error?.message || `HTTP ${response.status}` };
  }
  return { ok: true, localId: body.localId };
}

async function writeDoc(project, collection, id, fields, bearer) {
  const body = { fields: {} };
  const enc = (value) => {
    if (value === null || value === undefined) return { nullValue: null };
    if (typeof value === 'boolean') return { booleanValue: value };
    if (typeof value === 'number') return { integerValue: String(value) };
    if (Array.isArray(value)) return { arrayValue: { values: value.map(enc) } };
    return { stringValue: String(value) };
  };
  for (const [key, value] of Object.entries(fields)) body.fields[key] = enc(value);
  const mask = Object.keys(fields)
    .map((key) => `updateMask.fieldPaths=${encodeURIComponent(key)}`)
    .join('&');
  const response = await fetch(
    `https://firestore.googleapis.com/v1/projects/${project}/databases/(default)/documents/${collection}/${encodeURIComponent(id)}?${mask}`,
    {
      method: 'PATCH',
      headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    },
  );
  if (!response.ok) {
    throw new ProvisionError(
      `Write failed for ${collection}/${id}: HTTP ${response.status} ${(await response.text()).slice(0, 200)}`,
      'WRITE_FAILED',
    );
  }
}

async function readDoc(project, collection, id, bearer) {
  const response = await fetch(
    `https://firestore.googleapis.com/v1/projects/${project}/databases/(default)/documents/${collection}/${encodeURIComponent(id)}`,
    { headers: { authorization: `Bearer ${bearer}` } },
  );
  if (!response.ok) return null;
  const body = await response.json();
  const decode = (value) => {
    if (!value) return null;
    if ('stringValue' in value) return value.stringValue;
    if ('booleanValue' in value) return value.booleanValue;
    if ('integerValue' in value) return Number(value.integerValue);
    if ('doubleValue' in value) return value.doubleValue;
    if ('nullValue' in value) return null;
    if ('arrayValue' in value) return (value.arrayValue.values || []).map(decode);
    return null;
  };
  const out = {};
  for (const [key, value] of Object.entries(body.fields || {})) out[key] = decode(value);
  return out;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(USAGE);
    return 0;
  }
  for (const required of ['project', 'branch', 'email', 'name', 'out']) {
    if (!opts[required]) throw new ProvisionError(`--${required} is required`, 'USAGE');
  }
  if (!PROJECT_RE.test(opts.project)) throw new ProvisionError('--project is invalid', 'USAGE');
  // Fail closed on production: staging tooling must never hold a production
  // project id, and the web API key this script fetches belongs to staging.
  if (/^burgonomics-prod$/.test(opts.project)) {
    throw new ProvisionError('Refusing to provision in burgonomics-prod: this tool is staging-only.', 'PRODUCTION');
  }
  if (!BRANCH_RE.test(opts.branch)) throw new ProvisionError('--branch is invalid', 'USAGE');
  if (!EMAIL_RE.test(opts.email)) throw new ProvisionError('--email is invalid', 'USAGE');
  const role = opts.role || 'regional_manager';
  if (role !== 'regional_manager') {
    throw new ProvisionError(
      'Only regional_manager is supported: it is the narrowest role with orders view that the rules accept.',
      'USAGE',
    );
  }

  const bearer = token();
  const password = `${randomBytes(15).toString('base64url')}aA1`;

  console.log('=== PROVISION PLAN - written so far: NONE ===');
  console.log(`project : ${opts.project}`);
  console.log(`branch  : ${opts.branch}`);
  console.log(`email   : ${opts.email}`);
  console.log(`role    : ${role}`);
  console.log(`docs    : admins/{uid} + users/{uid} (active: true)`);
  console.log('password: generated, not printed');

  if (!opts.apply) {
    console.log('\n=== DRY RUN - nothing written. Re-run with --apply. ===');
    return 0;
  }

  const apiKey = await webApiKey();
  if (!apiKey) throw new ProvisionError('Could not read the public web API key.', 'CREDENTIALS');

  const uid = await createAuthUser(opts.project, bearer, opts.email, password, opts.name);
  console.log(`AUTH CREATE: PASS (uid ${uid.slice(0, 8)}…)`);

  await writeDoc(
    opts.project,
    'admins',
    uid,
    {
      role,
      branchIds: [opts.branch],
      fullName: opts.name,
      email: opts.email,
      active: true,
      cityIds: [],
      createdAt: new Date().toISOString(),
    },
    bearer,
  );
  await writeDoc(
    opts.project,
    'users',
    uid,
    {
      role,
      branchIds: [opts.branch],
      name: opts.name,
      email: opts.email,
      active: true,
      createdAt: new Date().toISOString(),
    },
    bearer,
  );

  const admin = await readDoc(opts.project, 'admins', uid, bearer);
  const staff = await readDoc(opts.project, 'users', uid, bearer);
  const docsOk =
    admin?.role === role &&
    admin?.active === true &&
    Array.isArray(admin?.branchIds) &&
    admin.branchIds.includes(opts.branch) &&
    staff?.active === true;
  console.log(`DOCS: ${docsOk ? 'PASS' : 'FAIL'} (admins.role=${admin?.role}, branchIds=${JSON.stringify(admin?.branchIds)}, users.active=${staff?.active})`);

  const auth = await signIn(apiKey, opts.email, password);
  console.log(`SIGN-IN: ${auth.ok ? 'PASS' : 'FAIL'}${auth.ok ? '' : ` (${auth.reason})`}`);

  if (auth.ok) {
    writeFileSync(
      opts.out,
      [
        '# Pilot kitchen login',
        '',
        'Staging only. This account can see orders for one outlet and nothing else.',
        '',
        '| | |',
        '|---|---|',
        `| Console | https://burgonomics-partner.web.app/ |`,
        `| Email | ${opts.email} |`,
        `| Password | ${password} |`,
        `| Outlet | ${opts.branch} |`,
        `| Role | ${role} |`,
        `| Created | ${new Date().toISOString()} |`,
        '',
        'Sign in at the console with the email and password above. You will land on the',
        'orders board for that outlet.',
        '',
        'Treat it like a door key: change the password after the first sign-in, and do not',
        'forward it in a group chat. To revoke, disable the account in Firebase Authentication.',
        '',
      ].join('\n'),
      'utf8',
    );
    console.log(`WROTE credentials file: ${opts.out}`);
  } else {
    writeFileSync(
      opts.out,
      `# Pilot kitchen login\n\nProvisioning ran but sign-in verification FAILED: ${auth.reason}\n\nEmail: ${opts.email}\nAccount created, password withheld because it could not be verified.\n`,
      'utf8',
    );
    console.log(`WROTE failure note: ${opts.out}`);
  }

  return auth.ok && docsOk ? 0 : 1;
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(`ERROR: ${error.message}`);
    process.exit(1);
  });
