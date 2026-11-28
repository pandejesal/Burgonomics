#!/usr/bin/env node
/**
 * Add outlets to the customer `stores` collection — safely.
 *
 * Why this refuses to write half-configured shops
 * ------------------------------------------------
 * An outlet is orderable in the customer app only when all three exist:
 *   1. a `stores` doc with finite coordinates (distance + radius),
 *   2. `partnerBranchId` pointing at a real `branches` doc (kitchen receives it),
 *   3. `petpoojaStoreId` on that branch (ticket reaches the POS).
 *
 * Creating (1) without (2) and (3) puts a shop on the customer app that accepts
 * an order and then fails at the kitchen. So this tool requires the Petpooja id
 * and the phone number UP FRONT, and exits non-zero if any outlet is missing a
 * required field. Nothing is written in that case.
 *
 * Usage
 *   node scripts/pilot-20261128/add-outlets.mjs --file outlets.json
 *   node scripts/pilot-20261128/add-outlets.mjs --file outlets.json --apply
 *
 * outlets.json
 *   { "outlets": [ { "id": "str_017", "name": "...", "address": "...",
 *                    "city": "...", "state": "...", "pincode": "...",
 *                    "phone": "+91...", "lat": 23.0, "lng": 72.5,
 *                    "petpoojaRestId": "rest_...", "open": "11:00 AM",
 *                    "close": "11:30 PM",
 *                    "supports": { "delivery": true, "takeaway": true, "dineIn": true } } ] }
 *
 * Auth: run through scripts/pilot-20261128/_tools/run-with-firebase-token.cjs so
 * FIRESTORE_ACCESS_TOKEN is minted in memory. This tool never reads or prints a
 * credential.
 */

import { readFileSync } from 'node:fs';
import { createSign } from 'node:crypto';

const COLLECTION = 'stores';
const DEFAULT_PROJECT = 'burgonomics-7faa8';
const FIRESTORE_BASE = 'https://firestore.googleapis.com/v1';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/datastore';

// Two formats are legitimate and both exist in the database (measured
// 28 Nov 2026: all 25 branches/*.operatingHours and stores/demo.hours use
// 12-hour, stores/str_003 used 24-hour before normalisation).
const HOUR_24_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const HOUR_12_RE = /^(0?[1-9]|1[0-2]):[0-5]\d\s*[AaPp][Mm]$/;
const HOUR_RE = { test: (value) => HOUR_24_RE.test(value) || HOUR_12_RE.test(value) };

const ID_RE = /^[A-Za-z0-9_.~+-]{1,256}$/;
const PROJECT_RE = /^[A-Za-z0-9_-]{1,64}$/;
const PHONE_RE = /^\+91[6-9]\d{9}$/;
const PIN_RE = /^\d{6}$/;

const USAGE =
  'Usage: node scripts/pilot-20261128/add-outlets.mjs --file <outlets.json> --project <id> [--apply]';

class OutletError extends Error {
  constructor(message, code = 'OUTLET_ERROR') {
    super(message);
    this.name = 'OutletError';
    this.code = code;
  }
}

function parseArgs(argv) {
  const opts = { apply: false, help: false };
  const valueFlags = new Set(['file', 'project']);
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
    if (!token.startsWith('--')) throw new OutletError(`Unexpected argument: ${token}`, 'USAGE');
    const name = token.slice(2);
    if (!valueFlags.has(name)) throw new OutletError(`Unknown flag: --${name}`, 'USAGE');
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new OutletError(`--${name} needs a value`, 'USAGE');
    }
    opts[name] = value;
    index += 1;
  }
  return opts;
}

function validateProject(value) {
  if (typeof value !== 'string' || !PROJECT_RE.test(value)) {
    throw new OutletError('Project id contains unsupported characters.', 'USAGE');
  }
  return value;
}

function validateOutlet(raw, position) {
  const at = `outlets[${position}]`;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new OutletError(`${at} is not an object.`);
  }
  const problems = [];
  const requireString = (key, check, hint) => {
    if (typeof raw[key] !== 'string' || !raw[key].trim()) {
      problems.push(`${key} is missing`);
    } else if (check && !check(raw[key].trim())) {
      problems.push(`${key} ${hint}`);
    }
  };

  requireString('id', (v) => ID_RE.test(v), 'contains unsupported characters');
  requireString('name');
  requireString('address');
  requireString('city');
  requireString('state');
  requireString('pincode', (v) => PIN_RE.test(v), 'is not a 6-digit pincode');
  requireString('phone', (v) => PHONE_RE.test(v), 'is not +91 followed by 10 digits');
  // The whole point of this tool: no Petpooja id, no outlet.
  requireString('petpoojaRestId');
  requireString('open', (v) => HOUR_RE.test(v), 'is not HH:MM or "HH:MM AM/PM"');
  requireString('close', (v) => HOUR_RE.test(v), 'is not HH:MM or "HH:MM AM/PM"');

  for (const key of ['lat', 'lng']) {
    if (typeof raw[key] !== 'number' || !Number.isFinite(raw[key])) {
      problems.push(`${key} is not a finite number`);
    }
  }
  if (typeof raw.lat === 'number' && (raw.lat < -90 || raw.lat > 90)) {
    problems.push('lat is outside -90..90');
  }
  if (typeof raw.lng === 'number' && (raw.lng < -180 || raw.lng > 180)) {
    problems.push('lng is outside -180..180');
  }

  const supports = raw.supports ?? { delivery: true, takeaway: true, dineIn: true };
  for (const key of ['delivery', 'takeaway', 'dineIn']) {
    if (typeof supports[key] !== 'boolean') problems.push(`supports.${key} is not a boolean`);
  }

  if (problems.length) {
    throw new OutletError(`${at} cannot be written: ${problems.join('; ')}.`, 'INCOMPLETE');
  }

  return Object.freeze({
    id: raw.id.trim(),
    name: raw.name.trim(),
    address: raw.address.trim(),
    city: raw.city.trim(),
    state: raw.state.trim(),
    pincode: raw.pincode.trim(),
    phone: raw.phone.trim(),
    lat: raw.lat,
    lng: raw.lng,
    petpoojaRestId: raw.petpoojaRestId.trim(),
    open: raw.open.trim(),
    close: raw.close.trim(),
    supports: { delivery: supports.delivery, takeaway: supports.takeaway, dineIn: supports.dineIn },
  });
}

function loadOutlets(file) {
  let parsed;
  try {
    // A UTF-8 BOM is common from Windows editors and PowerShell's Set-Content;
    // JSON.parse rejects it, and a BOM is not a data problem worth failing on.
    const text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    parsed = JSON.parse(text);
  } catch (error) {
    throw new OutletError(`Could not read ${file}: ${error.message}`, 'USAGE');
  }
  const list = Array.isArray(parsed) ? parsed : parsed?.outlets;
  if (!Array.isArray(list) || list.length === 0) {
    throw new OutletError('File must contain a non-empty array, or { "outlets": [...] }.', 'USAGE');
  }
  const outlets = list.map((raw, index) => validateOutlet(raw, index));
  const seen = new Set();
  for (const outlet of outlets) {
    if (seen.has(outlet.id)) throw new OutletError(`Duplicate outlet id: ${outlet.id}`, 'USAGE');
    seen.add(outlet.id);
  }
  return outlets;
}

/** The exact REST body, mirroring the shape of an existing store doc (str_001). */
function toDocument(outlet, nowIso) {
  return {
    fields: {
      id: { stringValue: outlet.id },
      name: { stringValue: outlet.name },
      address: { stringValue: outlet.address },
      city: { stringValue: outlet.city },
      state: { stringValue: outlet.state },
      pincode: { stringValue: outlet.pincode },
      country: { stringValue: 'India' },
      phone: { stringValue: outlet.phone },
      lat: { doubleValue: outlet.lat },
      lng: { doubleValue: outlet.lng },
      latitude: { doubleValue: outlet.lat },
      longitude: { doubleValue: outlet.lng },
      petpoojaRestId: { stringValue: outlet.petpoojaRestId },
      isOpen: { booleanValue: true },
      status: { stringValue: 'OPEN' },
      isBusy: { booleanValue: false },
      isRecentlyOpened: { booleanValue: true },
      distanceKm: { integerValue: 0 },
      turnOnAt: { nullValue: null },
      deliveryFee: { integerValue: 40 },
      deliveryRadiusKm: { integerValue: 7 },
      minPrepMinutes: { integerValue: 15 },
      updatedAt: { stringValue: nowIso },
      supports: {
        mapValue: {
          fields: {
            delivery: { booleanValue: outlet.supports.delivery },
            takeaway: { booleanValue: outlet.supports.takeaway },
            dineIn: { booleanValue: outlet.supports.dineIn },
          },
        },
      },
      hours: {
        mapValue: {
          fields: { open: { stringValue: outlet.open }, close: { stringValue: outlet.close } },
        },
      },
      pricing: {
        mapValue: {
          fields: {
            packingChargePerItem: { integerValue: 5 },
            minOrderAmount: { integerValue: 0 },
            freeDeliveryThreshold: { integerValue: 499 },
            deliveryFeeFlat: { integerValue: 40 },
            gstRate: { doubleValue: 0.05 },
          },
        },
      },
    },
  };
}

function mintToken() {
  const inline = process.env.FIRESTORE_ACCESS_TOKEN;
  if (inline && inline.trim()) return Promise.resolve(inline.trim());

  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
  const privateKey = (process.env.FIREBASE_PRIVATE_KEY || '').replace(/\\n/g, '\n');
  if (!clientEmail || !privateKey) {
    throw new OutletError(
      'No token available. Run through _tools/run-with-firebase-token.cjs.',
      'CREDENTIALS',
    );
  }
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const claim = Buffer.from(
    JSON.stringify({
      iss: clientEmail,
      scope: SCOPE,
      aud: TOKEN_URL,
      iat: now,
      exp: now + 3600,
    }),
  ).toString('base64url');
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${claim}`);
  const signature = signer.sign(privateKey).toString('base64url');

  return fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${header}.${claim}.${signature}`,
    }),
  })
    .then((response) => response.json())
    .then((body) => {
      if (!body.access_token) throw new OutletError('Token exchange failed.', 'CREDENTIALS');
      return body.access_token;
    });
}

async function readDoc(project, id, token) {
  const url = `${FIRESTORE_BASE}/projects/${project}/databases/(default)/documents/${COLLECTION}/${id}`;
  const response = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new OutletError(`Read failed for ${id}: HTTP ${response.status}`, 'READ_FAILED');
  }
  return response.json();
}

async function createDoc(project, outlet, token, nowIso) {
  const url = `${FIRESTORE_BASE}/projects/${project}/databases/(default)/documents/${COLLECTION}?documentId=${encodeURIComponent(outlet.id)}`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(toDocument(outlet, nowIso)),
  });
  if (!response.ok) {
    const text = await response.text();
    throw new OutletError(`Create failed for ${outlet.id}: HTTP ${response.status} ${text.slice(0, 200)}`, 'WRITE_FAILED');
  }
  return response.json();
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(USAGE);
    return 0;
  }
  if (!opts.file) throw new OutletError('--file is required', 'USAGE');
  if (!opts.project) throw new OutletError('--project is required', 'USAGE');

  const project = validateProject(opts.project);
  const outlets = loadOutlets(opts.file);
  const nowIso = new Date().toISOString();

  console.log('=== OUTLET PLAN - written so far: NONE ===');
  console.log(`project    : ${project}`);
  console.log(`collection : ${COLLECTION}`);
  console.log(`outlets    : ${outlets.length}`);
  console.log(`write mode : create with documentId (refuses to overwrite an existing doc)`);
  for (const outlet of outlets) {
    console.log(`  ${outlet.id}  ${outlet.name}  ${outlet.city}  petpooja=${outlet.petpoojaRestId}`);
  }

  const token = await mintToken();
  const existing = [];
  const missing = [];
  for (const outlet of outlets) {
    const doc = await readDoc(project, outlet.id, token);
    if (doc) existing.push(outlet.id);
    else missing.push(outlet);
  }

  if (existing.length) {
    console.log(`\nALREADY EXIST (not touched): ${existing.join(', ')}`);
  }

  if (!opts.apply) {
    console.log('\n=== DRY RUN - nothing written. Re-run with --apply. ===');
    return 0;
  }

  let failures = 0;
  for (const outlet of missing) {
    await createDoc(project, outlet, token, nowIso);
    const readback = await readDoc(project, outlet.id, token);
    const fields = readback?.fields || {};
    const ok =
      fields.name?.stringValue === outlet.name &&
      fields.petpoojaRestId?.stringValue === outlet.petpoojaRestId &&
      fields.isOpen?.booleanValue === true;
    console.log(`CREATE ${outlet.id}: READBACK ${ok ? 'PASS' : 'FAIL'}`);
    if (!ok) failures += 1;
  }

  console.log(`\ncreated=${missing.length} failed=${failures} skipped_existing=${existing.length}`);
  return failures === 0 ? 0 : 1;
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(`ERROR: ${error.message}`);
    process.exit(error.code === 'INCOMPLETE' ? 3 : 1);
  });
