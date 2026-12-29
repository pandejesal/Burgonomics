/**
 * ONE-OFF, REVIEWED migration: move legacy private fields out of the
 * world-readable `admin_stores/{storeId}` documents into the brand-only
 * `admin_stores_private/{storeId}` and delete them from `admin_stores`.
 *
 * Background (firestore.rules F17): `admin_stores` is anonymously readable
 * for guest store discovery, so it may only carry the public projection
 * (`adminStorePublicKeys()`). Legacy documents can still carry the kitchen
 * roster, staff/manager contacts, compliance documents, webhook/queue
 * metadata and financial analytics on that public document. The brand-only
 * home already exists (`admin_stores_private`, `isBrandOwner()` only); this
 * script performs the data move for documents that predate the split. It is
 * NOT run by this change: the release lane plans, reviews, then applies it.
 *
 *   PLAN (read-only, the default):
 *     BACKFIRE_PROJECT=burgonomics-7faa8 STAGING_BACKFILL_CONFIRM=yes \
 *       BACKFILL_MODE=plan npx ts-node scripts/backfill/adminStoresPrivatePiiMigration.ts
 *
 *   APPLY (writes; refuses without an explicit receipt path):
 *     BACKFIRE_PROJECT=burgonomics-7faa8 STAGING_BACKFILL_CONFIRM=yes \
 *       BACKFILL_MODE=apply BACKFILL_RECEIPT_PATH=./admin-stores-pii-receipt.json \
 *       npx ts-node scripts/backfill/adminStoresPrivatePiiMigration.ts
 *
 *   PRODUCTION (a separate opt-in, required for every mode):
 *     BACKFIRE_PROJECT=burgonomics-prod BACKFILL_PROD_CONFIRM=yes \
 *       BACKFILL_MODE=plan npx ts-node scripts/backfill/adminStoresPrivatePiiMigration.ts
 *
 *   ROLLBACK (restores the removed values into `admin_stores_private` only):
 *     ... BACKFILL_MODE=rollback BACKFILL_ROLLBACK=./admin-stores-pii-receipt.json
 *
 * Safety rules:
 *  - Only the enumerated PRIVATE_FIELDS move. Every public storefront key
 *    and the server-owned staff-close markers (`storeStatus*`) stay put, so
 *    anonymous reads of `admin_stores` are unchanged in shape and content.
 *  - Unknown non-public keys are REPORTED (names only) and left alone: a
 *    reviewed migration must not silently destroy data it does not name.
 *  - Plan/CLI output contains document ids and field NAMES only — never a
 *    moved value. The receipt file DOES contain the removed values (it is
 *    the rollback source) and must be stored as a secret.
 *  - Apply writes the receipt BEFORE the first write, then runs the private
 *    copy + public strip for each document inside ONE Firestore transaction.
 *    That transaction re-reads the public document and refuses to strip any
 *    field that changed since Phase 1 (`concurrentEdit: true`, counted in
 *    `skippedConcurrentEdit`), so a newer edit is never deleted while only a
 *    stale Phase-1 value sits in `admin_stores_private`.
 *  - Rollback never re-publishes values onto the world-readable document;
 *    it restores them into `admin_stores_private` only.
 *
 * After the target guard passes, the CLI initialises a named Admin app
 * `admin-stores-pii-backfill-<projectId>` with `{ projectId }` and reads via
 * `getFirestore(app)`; the default app is never used. A mismatched ambient
 * `GCLOUD_PROJECT`/`GOOGLE_CLOUD_PROJECT` is refused before app creation.
 */
import { getApps, initializeApp, type App } from "firebase-admin/app";
import { FieldPath, FieldValue, getFirestore } from "firebase-admin/firestore";
import * as fs from "fs";
import * as path from "path";
import { isDeepStrictEqual } from "util";

/**
 * Exactly the private keys of the partner split
 * (`adminStoresService.ts: PRIVATE_STORE_KEYS` / `toPrivateStoreDoc`):
 * staff roster and contacts, compliance documents, webhook/queue metadata
 * and private analytics/settings. Values are copied verbatim; the private
 * readers already sanitise on read.
 */
export const PRIVATE_FIELDS = [
  "email",
  "managerName",
  "managerPhone",
  "webhookUrl",
  "webhookStatus",
  "circuitBreaker",
  "lastSyncTime",
  "menuVersion",
  "webhookFailures",
  "retryCount",
  "queueOrdersWaiting",
  "queueOrdersActive",
  "queueFailedJobs",
  "queueDeadLetters",
  "queueWorkerStatus",
  "todayRevenue",
  "todayOrders",
  "avgOrderValue",
  "popularItem",
  "peakHour",
  "customerCount",
  "repeatCustomerPercentage",
  "weeklyRevenueTrend",
  "monthlyRevenueTrend",
  "autoAcceptOrders",
  "kitchenDisplayEnabled",
  "onlinePaymentEnabled",
  "cashOnDeliveryEnabled",
  "staff",
  "documents",
  "deliveryMinOrder",
  "deliveryMaxDistance",
  "deliveryPolygonCoords",
  "media",
  "richHours",
  "legacyMetadata",
] as const;

/** Server-owned staff-close markers on `admin_stores`: never moved or deleted. */
export const PRESERVED_SERVER_KEYS = [
  "storeStatusOverride",
  "storeStatusSource",
  "storeStatusUpdatedAt",
] as const;

export const SOURCE_COLLECTION = "admin_stores";
export const PRIVATE_COLLECTION = "admin_stores_private";

export const STAGING_PROJECT = "burgonomics-7faa8";
export const PRODUCTION_PROJECT = "burgonomics-prod";
export type BackfillTarget = "staging" | "production";
export type BackfillMode = "plan" | "apply" | "rollback";

/** Named app, never the default: an ambient default app must not silently
 * redirect this backfill to another project. */
export function backfillAppName(projectId: string): string {
  return `admin-stores-pii-backfill-${projectId}`;
}

export function assertNoAmbientProjectMismatch(
  projectId: string,
  env: NodeJS.ProcessEnv = process.env
): void {
  if (!projectId || !projectId.trim()) {
    throw new Error("Refusing: target projectId must be a non-empty string");
  }
  for (const key of ["GCLOUD_PROJECT", "GOOGLE_CLOUD_PROJECT"] as const) {
    const ambient = String(env[key] || "").trim();
    if (ambient && ambient !== projectId) {
      throw new Error(`Refusing: ${key}=${ambient} conflicts with target project ${projectId}`);
    }
  }
}

export function initialiseBackfillApp(
  target: BackfillTarget,
  env: NodeJS.ProcessEnv = process.env
): App {
  const projectId = target === "staging" ? STAGING_PROJECT : PRODUCTION_PROJECT;
  assertNoAmbientProjectMismatch(projectId, env);
  const name = backfillAppName(projectId);
  const existing = getApps().find((app) => app.name === name);
  if (existing) {
    if (!existing.options?.projectId || existing.options.projectId !== projectId) {
      throw new Error(`Refusing: named app ${name} does not match ${projectId}`);
    }
    return existing;
  }
  return initializeApp({ projectId }, name);
}

export interface AdminStorePiiPlan {
  storeId: string;
  /** "move" writes the private copy + strips the public doc; "skip" is a no-op. */
  action: "move" | "skip";
  /** Private field NAMES present on the source doc, in PRIVATE_FIELDS order. */
  fields: string[];
  /**
   * Values picked for the private copy (internal apply input only — the CLI
   * never prints it; `publicPlan` is the printable shape).
   */
  privateDoc: Record<string, unknown>;
  /** Non-public, non-private key NAMES present: reported, never touched. */
  unknownFields: string[];
}

export interface AdminStorePiiReceiptEntry {
  storeId: string;
  /** Exactly the private fields removed, with their VALUES, for rollback. */
  removed: Record<string, unknown>;
  /**
   * Fields actually copied into `admin_stores_private/{storeId}` (keys not
   * already present there). Optional so legacy receipts still roll back.
   */
  copiedFields?: string[];
  unknownFields: string[];
  /** Set once the public fields were deleted. */
  applied?: boolean;
  /** Set when a concurrent edit since Phase 1 aborted the strip (nothing written). */
  concurrentEdit?: boolean;
}

export interface AdminStorePiiResult {
  mode: BackfillMode;
  scanned: number;
  planned: number;
  written: number;
  skipped: number;
  skippedConcurrentEdit: number;
  entries: AdminStorePiiPlan[];
  receipt: AdminStorePiiReceiptEntry[];
}

const PRIVATE_SET: ReadonlySet<string> = new Set(PRIVATE_FIELDS);
const PRESERVED_SET: ReadonlySet<string> = new Set(PRESERVED_SERVER_KEYS);

// The 34 discovery keys of `firestore.rules: adminStorePublicKeys()` - the
// anonymous storefront projection. (The rules allowlist additionally names the
// server-owned staff-close marker/source, which are in PRESERVED_SERVER_KEYS
// below and must survive untouched.) Anything in this set is discovery data
// and must survive the migration untouched.
const PUBLIC_SET: ReadonlySet<string> = new Set([
  "title", "branchId", "name", "address", "city", "area", "state",
  "pincode", "country", "lat", "lng", "latitude", "longitude", "phone",
  "imageUrl", "hours", "supports", "pricing", "isOpen", "isBusy",
  "isRecentlyOpened", "isActive", "status", "etaMinutes",
  "pickupEtaMinutes", "minPrepMinutes", "deliveryFee", "petpoojaRestId",
  "partnerBranchId", "deliveryRadiusKm", "turnOnAt", "distanceKm",
  "createdAt", "updatedAt",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Firestore value equality (Timestamp/GeoPoint `isEqual` + deep strict). */
function sameValue(a: unknown, b: unknown): boolean {
  if (a && b && typeof (a as any).isEqual === "function") {
    try {
      return !!(a as any).isEqual(b);
    } catch {
      return false;
    }
  }
  return isDeepStrictEqual(a, b);
}

/** Uses `db.runTransaction` in production; simple ref shims in unit doubles. */
function runInTransaction<T>(db: any, fn: (tx: any) => Promise<T>): Promise<T> {
  if (db && typeof db.runTransaction === "function") return db.runTransaction(fn);
  return fn({
    get: (ref: any) => ref.get(),
    set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
    update: (ref: any, data: any) => ref.update(data),
  });
}

/**
 * Pure: decides what would move for one `admin_stores` document. No I/O.
 * A key present with any value (including null — "no contact on file" is
 * meaningful for manager contacts) moves; public keys and the staff-close
 * markers never do.
 */
export function planAdminStorePiiMigration(
  storeId: string,
  data: unknown
): AdminStorePiiPlan {
  const doc: Record<string, unknown> = isRecord(data) ? data : {};
  const fields: string[] = [];
  const privateDoc: Record<string, unknown> = {};
  for (const field of PRIVATE_FIELDS) {
    if (field in doc && doc[field] !== undefined) {
      fields.push(field);
      privateDoc[field] = doc[field];
    }
  }
  const unknownFields = Object.keys(doc).filter(
    (key) => !PRIVATE_SET.has(key) && !PUBLIC_SET.has(key) && !PRESERVED_SET.has(key)
  );
  return {
    storeId,
    action: fields.length > 0 ? "move" : "skip",
    fields,
    privateDoc,
    unknownFields,
  };
}

/** Printable plan shape: ids and field NAMES only — never a moved value. */
export function publicPlan(plan: AdminStorePiiPlan): Record<string, unknown> {
  return {
    storeId: plan.storeId,
    action: plan.action,
    fields: plan.fields,
    unknownFields: plan.unknownFields,
  };
}

/** Reads every `admin_stores` doc and returns the plans. NEVER writes. */
export async function planAdminStoresPrivatePiiMigration(
  db: any,
  pageSize = 300
): Promise<AdminStorePiiResult> {
  const result: AdminStorePiiResult = {
    mode: "plan", scanned: 0, planned: 0, written: 0, skipped: 0, skippedConcurrentEdit: 0, entries: [], receipt: [],
  };
  let cursor: any = null;
  for (;;) {
    let query: any = db.collection(SOURCE_COLLECTION).orderBy(FieldPath.documentId()).limit(pageSize);
    if (cursor) query = query.startAfter(cursor);
    const snap = await query.get();
    const docs = snap?.docs ?? [];
    if (docs.length === 0) break;
    for (const doc of docs) {
      result.scanned += 1;
      const plan = planAdminStorePiiMigration(String(doc.id), doc.data?.() ?? {});
      if (plan.action === "skip") {
        result.skipped += 1;
        continue;
      }
      result.planned += 1;
      result.entries.push(plan);
    }
    if (docs.length < pageSize) break;
    cursor = docs[docs.length - 1];
  }
  return result;
}

/** Persists the receipt atomically (tmp + rename, owner-only perms). */
export function writeReceipt(receiptPath: string, receipt: AdminStorePiiReceiptEntry[]): void {
  const dir = path.dirname(receiptPath);
  if (dir && dir !== ".") fs.mkdirSync(dir, { recursive: true });
  const target = `${receiptPath}.tmp`;
  fs.writeFileSync(
    target,
    JSON.stringify(
      {
        createdAt: new Date().toISOString(),
        project: String(process.env.BACKFIRE_PROJECT || ""),
        sourceCollection: SOURCE_COLLECTION,
        privateCollection: PRIVATE_COLLECTION,
        privateFields: PRIVATE_FIELDS,
        receipt,
      },
      null,
      2
    ),
    { mode: 0o600 }
  );
  fs.renameSync(target, receiptPath);
}

/**
 * Applies the plans. Order is strict for EVERY document:
 *   1. Phase 1: receipt file with the removed VALUES (written before any write),
 *   2. Phase 2: ONE transaction per document that re-reads `admin_stores/{id}`
 *      and verifies every field to strip still equals the Phase-1 snapshot;
 *      only then does it merge missing keys into `admin_stores_private` and
 *      `FieldValue.delete()` the private fields on `admin_stores`.
 * A field edited (or newly added where absent) since Phase 1 is NEVER deleted:
 * the strip aborts cleanly for that doc (`concurrentEdit: true`,
 * `skippedConcurrentEdit` count) and a clean operator re-run migrates the newer value.
 */
export async function applyAdminStoresPrivatePiiMigration(
  db: any,
  plans: AdminStorePiiPlan[],
  receiptPath: string
): Promise<AdminStorePiiResult> {
  const result: AdminStorePiiResult = {
    mode: "apply", scanned: plans.length, planned: plans.length, written: 0, skipped: 0, skippedConcurrentEdit: 0,
    entries: plans, receipt: [],
  };
  if (!receiptPath || !receiptPath.trim()) throw new Error("Refusing: apply needs BACKFILL_RECEIPT_PATH=<receipt.json>");

  // Phase 1: snapshot the current private values, persist the rollback source.
  for (const plan of plans) {
    const snap = await db.collection(SOURCE_COLLECTION).doc(plan.storeId).get();
    if (!snap?.exists) {
      result.skipped += 1;
      continue;
    }
    const current = planAdminStorePiiMigration(plan.storeId, snap.data() ?? {});
    if (current.action === "skip") {
      result.skipped += 1;
      continue;
    }
    const privateSnap = await db.collection(PRIVATE_COLLECTION).doc(plan.storeId).get();
    const existingPrivate =
      privateSnap?.exists && isRecord(privateSnap.data?.()) ? privateSnap.data() : {};
    // Preserve any value already stored on `admin_stores_private` (including
    // explicit empty arrays/null — the `in` check, not truthiness, decides).
    const copiedFields = current.fields.filter((field) => !(field in existingPrivate));
    result.receipt.push({
      storeId: plan.storeId,
      removed: { ...current.privateDoc },
      copiedFields,
      unknownFields: current.unknownFields,
    });
  }
  writeReceipt(receiptPath, result.receipt);

  // Phase 2: transactional private copy + preconditioned public strip.
  for (const entry of result.receipt) {
    const fields = PRIVATE_FIELDS.filter((field) => field in entry.removed);
    if (fields.length === 0) {
      result.skipped += 1;
      continue;
    }
    const allowed = Array.isArray(entry.copiedFields)
      ? new Set(entry.copiedFields)
      : null;
    const toCopy: Record<string, unknown> = {};
    for (const field of fields) {
      if (!allowed || allowed.has(field)) toCopy[field] = entry.removed[field];
    }
    const sourceRef = db.collection(SOURCE_COLLECTION).doc(entry.storeId);
    const privateRef = db.collection(PRIVATE_COLLECTION).doc(entry.storeId);

    const outcome = await runInTransaction(db, async (tx: any) => {
      // Firestore requires ALL reads before the first write in a transaction.
      const freshSnap = await tx.get(sourceRef);
      if (!freshSnap || !freshSnap.exists) return { status: "missing" as const };
      const fresh = freshSnap.data?.() || {};
      for (const field of fields) {
        // Changed or vanished since Phase 1: never delete the newer value.
        if (!(field in fresh) || fresh[field] === undefined || !sameValue(fresh[field], entry.removed[field])) {
          return { status: "concurrentEdit" as const };
        }
      }
      if (Object.keys(toCopy).length > 0) {
        await tx.set(
          privateRef,
          {
            ...toCopy,
            migratedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      }
      const strip: Record<string, unknown> = {};
      for (const field of fields) strip[field] = FieldValue.delete();
      if (typeof tx.update === "function") await tx.update(sourceRef, strip);
      else await tx.set(sourceRef, strip, { merge: true });
      return { status: "applied" as const };
    });

    if (outcome.status === "applied") {
      entry.applied = true;
      result.written += 1;
    } else if (outcome.status === "concurrentEdit") {
      entry.concurrentEdit = true;
      // Nothing was written for this doc, so rollback must restore nothing.
      entry.copiedFields = [];
      result.skipped += 1;
      result.skippedConcurrentEdit += 1;
    } else {
      result.skipped += 1;
    }
    writeReceipt(receiptPath, result.receipt);
  }
  return result;
}

/**
 * Restores the removed values into `admin_stores_private` ONLY. Unlike the
 * outlet-id rollback, values are never written back to `admin_stores`:
 * that document is anonymously readable, so restoring there would undo the
 * privacy fix this migration exists to make. The private copies merge over
 * whatever a later writer stored, which is the state brand readers serve.
 */
export async function rollbackAdminStoresPrivatePiiMigration(
  db: any,
  receipt: { receipt?: AdminStorePiiReceiptEntry[] } | AdminStorePiiReceiptEntry[]
): Promise<number> {
  const entries = Array.isArray(receipt) ? receipt : receipt.receipt ?? [];
  let reverted = 0;
  for (const entry of entries) {
    const allowed = Array.isArray(entry.copiedFields)
      ? new Set(entry.copiedFields)
      : null;
    const restore: Record<string, unknown> = {};
    for (const field of PRIVATE_FIELDS) {
      if (field in (entry.removed || {}) && (!allowed || allowed.has(field))) {
        restore[field] = entry.removed[field];
      }
    }
    if (Object.keys(restore).length === 0) continue;
    await db.collection(PRIVATE_COLLECTION).doc(entry.storeId).set(
      {
        ...restore,
        restoredAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    reverted += 1;
  }
  return reverted;
}

/**
 * Two independent opt-ins: staging keeps its original confirmation; production
 * needs the extra `BACKFILL_PROD_CONFIRM=yes`. Any other project id is refused
 * before a Firestore client is created, in every mode (plan included).
 */
export function assertMigrationTarget(env: NodeJS.ProcessEnv = process.env): BackfillTarget {
  const project = String(env.BACKFIRE_PROJECT || "");
  if (project === STAGING_PROJECT) {
    if (env.STAGING_BACKFILL_CONFIRM !== "yes") {
      throw new Error(
        `Refusing: set STAGING_BACKFILL_CONFIRM=yes and BACKFIRE_PROJECT=${STAGING_PROJECT}`
      );
    }
    return "staging";
  }
  if (project === PRODUCTION_PROJECT) {
    if (env.BACKFILL_PROD_CONFIRM !== "yes") {
      throw new Error(
        `Refusing: production needs BACKFIRE_PROJECT=${PRODUCTION_PROJECT} and BACKFILL_PROD_CONFIRM=yes`
      );
    }
    return "production";
  }
  throw new Error(
    `Refusing: BACKFIRE_PROJECT must be ${STAGING_PROJECT} or ${PRODUCTION_PROJECT}`
  );
}

export function mode(env: NodeJS.ProcessEnv = process.env): BackfillMode {
  const raw = String(env.BACKFILL_MODE || "plan").toLowerCase();
  if (raw === "plan" || raw === "apply" || raw === "rollback") return raw;
  throw new Error(`Refusing: unknown BACKFILL_MODE ${raw} (plan | apply | rollback)`);
}

function errorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(code) ? code : "UNKNOWN";
}

export async function cli(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  // Validate the target BEFORE touching Firebase: a refused project must not
  // create an app or a Firestore client, let alone read a collection.
  const target = assertMigrationTarget(env);
  const app = initialiseBackfillApp(target, env);
  const db = getFirestore(app);
  const selected = mode(env);

  if (selected === "rollback") {
    const rollbackPath = env.BACKFILL_ROLLBACK;
    if (!rollbackPath) throw new Error("Refusing: rollback needs BACKFILL_ROLLBACK=<receipt.json>");
    const receipt = JSON.parse(fs.readFileSync(rollbackPath, "utf8"));
    console.log(
      JSON.stringify({
        mode: "rollback",
        reverted: await rollbackAdminStoresPrivatePiiMigration(db, receipt),
      })
    );
    return;
  }

  const planned = await planAdminStoresPrivatePiiMigration(db);
  if (selected === "plan") {
    console.log(
      JSON.stringify({
        mode: "plan",
        scanned: planned.scanned,
        planned: planned.planned,
        skipped: planned.skipped,
        writes: 0,
        entries: planned.entries.map(publicPlan),
      })
    );
    return;
  }

  const receiptPath = env.BACKFILL_RECEIPT_PATH;
  if (!receiptPath) throw new Error("Refusing: apply needs BACKFILL_RECEIPT_PATH=<receipt.json>");
  const applied = await applyAdminStoresPrivatePiiMigration(db, planned.entries, receiptPath);
  console.log(
    JSON.stringify({
      mode: "apply",
      scanned: applied.scanned,
      planned: applied.planned,
      written: applied.written,
      skipped: applied.skipped,
      skippedConcurrentEdit: applied.skippedConcurrentEdit,
      receiptPath,
    })
  );
}

if (require.main === module) {
  void cli().catch((err) => {
    // Firestore error messages can echo the document: only the CODE is safe.
    console.error(`[adminStoresPrivatePiiMigration] failed code=${errorCode(err)}`);
    process.exitCode = 1;
  });
}
