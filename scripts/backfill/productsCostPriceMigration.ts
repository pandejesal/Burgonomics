/**
 * ONE-OFF, REVIEWED migration: move private product fields (starting with
 * `costPrice`) out of the world-readable `products/{productId}` collection into
 * the brand-only `products_private/{productId}` collection and delete them from
 * `products`.
 *
 * Background (P-57 / firestore.rules): `products` is anonymously readable
 * (`allow read: if true`), so margin fields such as `costPrice` must never live
 * on it. Firestore rules now reject new or modified `costPrice` writes from
 * every client role (including brand owners) on `products`, `menu/{branchId}/items`,
 * and `menu_items`, and grant brand-only access to `products_private/{productId}`.
 * This script performs the data move for pre-existing `products` documents.
 *
 * Note: legacy `menu/{branchId}/items` and `menu_items` documents are blocked
 * by rules from accepting new or modified `costPrice`, but are NOT migrated
 * here to avoid inventing a synthetic cross-collection key scheme inside
 * `products_private`. Inspect those collections separately during rollout.
 *
 *   PLAN (read-only, the default):
 *     BACKFIRE_PROJECT=burgonomics-7faa8 STAGING_BACKFILL_CONFIRM=yes \
 *       BACKFILL_MODE=plan npm --prefix functions run backfill:products-cost-price
 *
 *   APPLY (writes; refuses without an explicit receipt path):
 *     BACKFIRE_PROJECT=burgonomics-7faa8 STAGING_BACKFILL_CONFIRM=yes \
 *       BACKFILL_MODE=apply BACKFILL_RECEIPT_PATH=./products-cost-price-receipt.json \
 *       npm --prefix functions run backfill:products-cost-price
 *
 *   PRODUCTION (separate opt-in, required in every mode):
 *     BACKFIRE_PROJECT=burgonomics-prod BACKFILL_PROD_CONFIRM=yes \
 *       BACKFILL_MODE=plan npm --prefix functions run backfill:products-cost-price
 *
 *   ROLLBACK (restores removed values into `products_private` ONLY — never
 *   back onto the world-readable `products` document):
 *     ... BACKFILL_MODE=rollback BACKFILL_ROLLBACK=./products-cost-price-receipt.json
 *
 * Safety rules:
 *  - Only the enumerated PRIVATE_PRODUCT_FIELDS move. Every public catalog
 *    field stays untouched.
 *  - Plan/CLI output contains document ids and field NAMES only — never a cost
 *    value. The receipt file DOES contain removed values (rollback source) and
 *    is written atomically with mode 0o600; store it as a secret.
 *  - Apply writes the receipt BEFORE the first write, re-reads BOTH the
 *    public doc and `products_private/{id}` at apply time, preserves any field
 *    already present in `products_private` (including explicit `null` — the
 *    `in` check, not truthiness, decides), copies missing fields before
 *    deleting the public field, and refreshes the receipt after each doc.
 *  - Phase 2 (private copy + public strip) runs inside ONE Firestore
 *    transaction that re-reads the public doc first and verifies every field
 *    still equals its Phase-1 receipt snapshot. A concurrent edit aborts the
 *    strip for that doc (`concurrentEdit: true`, `skippedConcurrentEdit` count)
 *    so a newer value is never deleted while only a stale value sits in private.
 *  - Rollback never re-publishes values onto `products`, and only restores
 *    fields this run actually copied into `products_private` (when
 *    `copiedFields` is present), so a newer admin-only value is not clobbered.
 */
import { getApps, initializeApp, type App } from "firebase-admin/app";
import { FieldPath, FieldValue, getFirestore } from "firebase-admin/firestore";
import * as fs from "fs";
import * as path from "path";
import { isDeepStrictEqual } from "util";

export const PRIVATE_PRODUCT_FIELDS = ["costPrice"] as const;

export const SOURCE_COLLECTION = "products";
export const PRIVATE_COLLECTION = "products_private";

export const STAGING_PROJECT = "burgonomics-7faa8";
export const PRODUCTION_PROJECT = "burgonomics-prod";
export type BackfillTarget = "staging" | "production";
export type BackfillMode = "plan" | "apply" | "rollback";

/** Named app, never the default: avoids ambient-project redirection. */
export function backfillAppName(projectId: string): string {
  return `products-cost-price-backfill-${projectId}`;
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

export interface ProductPrivatePlan {
  productId: string;
  action: "move" | "skip";
  /** Private field NAMES present on the source doc. */
  fields: string[];
  /** Internal apply input only — never printed; use `publicPlan` for output. */
  privateDoc: Record<string, unknown>;
}

export interface ProductPrivateReceiptEntry {
  productId: string;
  /** Removed field values from `products/{productId}` (secret rollback data). */
  removed: Record<string, unknown>;
  /** Fields copied into `products_private/{productId}` by this run (not already present). */
  copiedFields: string[];
  /** Set once the public fields were deleted. */
  applied?: boolean;
  /** Set when a concurrent edit since Phase 1 aborted the strip (nothing written). */
  concurrentEdit?: boolean;
}

export interface ProductPrivateResult {
  mode: BackfillMode;
  scanned: number;
  planned: number;
  written: number;
  skipped: number;
  skippedConcurrentEdit: number;
  entries: ProductPrivatePlan[];
  receipt: ProductPrivateReceiptEntry[];
}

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
 * Pure: decides which private fields would move off one `products` document.
 * Presence (including `null` or `0`) counts as present so legacy placeholders
 * are also scrubbed from the public doc.
 */
export function planProductCostPriceMigration(
  productId: string,
  data: unknown
): ProductPrivatePlan {
  const doc: Record<string, unknown> = isRecord(data) ? data : {};
  const fields: string[] = [];
  const privateDoc: Record<string, unknown> = {};
  for (const field of PRIVATE_PRODUCT_FIELDS) {
    if (field in doc && doc[field] !== undefined) {
      fields.push(field);
      privateDoc[field] = doc[field];
    }
  }
  return {
    productId,
    action: fields.length > 0 ? "move" : "skip",
    fields,
    privateDoc,
  };
}

/** Printable plan shape: doc id and field NAMES only — never a cost value. */
export function publicPlan(plan: ProductPrivatePlan): Record<string, unknown> {
  return {
    productId: plan.productId,
    action: plan.action,
    fields: plan.fields,
  };
}

/** Read-only scan of `products`. NEVER writes. */
export async function planProductsCostPriceMigration(
  db: any,
  pageSize = 300
): Promise<ProductPrivateResult> {
  const result: ProductPrivateResult = {
    mode: "plan",
    scanned: 0,
    planned: 0,
    written: 0,
    skipped: 0,
    skippedConcurrentEdit: 0,
    entries: [],
    receipt: [],
  };
  let cursor: any = null;
  for (;;) {
    let query: any = db
      .collection(SOURCE_COLLECTION)
      .orderBy(FieldPath.documentId())
      .limit(pageSize);
    if (cursor) query = query.startAfter(cursor);
    const snap = await query.get();
    const docs = snap?.docs ?? [];
    if (docs.length === 0) break;
    for (const doc of docs) {
      result.scanned += 1;
      const plan = planProductCostPriceMigration(String(doc.id), doc.data?.() ?? {});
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

/** Persists the receipt atomically (tmp + rename, owner-only permissions). */
export function writeReceipt(
  receiptPath: string,
  receipt: ProductPrivateReceiptEntry[]
): void {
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
        privateFields: PRIVATE_PRODUCT_FIELDS,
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
 * Applies the plans in strict safety order:
 *   1. Re-read `products/{id}` and `products_private/{id}`, compute fields
 *      missing on the private doc, and write the receipt BEFORE any write.
 *   2. In ONE transaction per document: re-read `products/{id}` and verify
 *      every field to strip still equals the Phase-1 snapshot; then merge only
 *      the missing private fields into `products_private/{id}` (never overwrite
 *      a newer admin-only value, including explicit `null`) and delete the
 *      public fields atomically.
 *      A concurrent edit since Phase 1 writes NOTHING and marks the receipt
 *      entry `concurrentEdit: true` (+ `skippedConcurrentEdit` in the summary),
 *      so a newer value is never deleted and rollback has nothing to undo.
 *   3. Refresh the receipt after each document.
 */
export async function applyProductsCostPriceMigration(
  db: any,
  plans: ProductPrivatePlan[],
  receiptPath: string
): Promise<ProductPrivateResult> {
  const result: ProductPrivateResult = {
    mode: "apply",
    scanned: plans.length,
    planned: plans.length,
    written: 0,
    skipped: 0,
    skippedConcurrentEdit: 0,
    entries: plans,
    receipt: [],
  };
  if (!receiptPath || !receiptPath.trim()) {
    throw new Error("Refusing: apply needs BACKFILL_RECEIPT_PATH=<receipt.json>");
  }

  for (const plan of plans) {
    const snap = await db.collection(SOURCE_COLLECTION).doc(plan.productId).get();
    if (!snap?.exists) {
      result.skipped += 1;
      continue;
    }
    const current = planProductCostPriceMigration(plan.productId, snap.data() ?? {});
    if (current.action === "skip") {
      result.skipped += 1;
      continue;
    }
    const privateSnap = await db.collection(PRIVATE_COLLECTION).doc(plan.productId).get();
    const existingPrivate =
      privateSnap?.exists && isRecord(privateSnap.data?.()) ? privateSnap.data() : {};
    const copiedFields = current.fields.filter((field) => !(field in existingPrivate));
    result.receipt.push({
      productId: plan.productId,
      removed: { ...current.privateDoc },
      copiedFields,
    });
  }
  writeReceipt(receiptPath, result.receipt);

  for (const entry of result.receipt) {
    const fields = PRIVATE_PRODUCT_FIELDS.filter((field) => field in entry.removed);
    if (fields.length === 0) {
      result.skipped += 1;
      continue;
    }
    const copied = Array.isArray(entry.copiedFields) ? entry.copiedFields : [];
    const toCopy: Record<string, unknown> = {};
    for (const field of copied) {
      if (field in entry.removed) toCopy[field] = entry.removed[field];
    }
    const sourceRef = db.collection(SOURCE_COLLECTION).doc(entry.productId);
    const privateRef = db.collection(PRIVATE_COLLECTION).doc(entry.productId);

    const outcome = await runInTransaction(db, async (tx: any) => {
      // Firestore requires ALL reads before the first write in a transaction.
      const freshSnap = await tx.get(sourceRef);
      if (!freshSnap || !freshSnap.exists) return { status: "missing" as const };
      const fresh = freshSnap.data?.() || {};
      for (const field of fields) {
        // Field vanished or changed since Phase 1: NEVER delete a value that
        // was not the exact value snapshotted/copied to private in Phase 1.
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
      // Phase 2 wrote nothing for this doc, so rollback must restore nothing.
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
 * Restores removed values into `products_private` ONLY — never back onto the
 * world-readable `products` document. When `copiedFields` is recorded on a
 * receipt entry, only those fields are restored so a pre-existing newer
 * admin-only value is never overwritten.
 */
export async function rollbackProductsCostPriceMigration(
  db: any,
  receipt: { receipt?: ProductPrivateReceiptEntry[] } | ProductPrivateReceiptEntry[]
): Promise<number> {
  const entries = Array.isArray(receipt) ? receipt : receipt.receipt ?? [];
  let reverted = 0;
  for (const entry of entries) {
    const allowed = Array.isArray(entry.copiedFields)
      ? new Set(entry.copiedFields)
      : null;
    const restore: Record<string, unknown> = {};
    for (const field of PRIVATE_PRODUCT_FIELDS) {
      if (field in (entry.removed || {}) && (!allowed || allowed.has(field))) {
        restore[field] = entry.removed[field];
      }
    }
    if (Object.keys(restore).length === 0) continue;
    await db.collection(PRIVATE_COLLECTION).doc(entry.productId).set(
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
 * Two independent opt-ins: staging requires `STAGING_BACKFILL_CONFIRM=yes`;
 * production requires `BACKFILL_PROD_CONFIRM=yes`. Any other project id is
 * refused before a Firebase app or Firestore client is created.
 */
export function assertMigrationTarget(
  env: NodeJS.ProcessEnv = process.env
): BackfillTarget {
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
  const target = assertMigrationTarget(env);
  const app = initialiseBackfillApp(target, env);
  const db = getFirestore(app);
  const selected = mode(env);

  if (selected === "rollback") {
    const rollbackPath = env.BACKFILL_ROLLBACK;
    if (!rollbackPath) {
      throw new Error("Refusing: rollback needs BACKFILL_ROLLBACK=<receipt.json>");
    }
    const receipt = JSON.parse(fs.readFileSync(rollbackPath, "utf8"));
    console.log(
      JSON.stringify({
        mode: "rollback",
        reverted: await rollbackProductsCostPriceMigration(db, receipt),
      })
    );
    return;
  }

  const planned = await planProductsCostPriceMigration(db);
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
  if (!receiptPath) {
    throw new Error("Refusing: apply needs BACKFILL_RECEIPT_PATH=<receipt.json>");
  }
  const applied = await applyProductsCostPriceMigration(db, planned.entries, receiptPath);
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
    console.error(`[productsCostPriceMigration] failed code=${errorCode(err)}`);
    process.exitCode = 1;
  });
}
