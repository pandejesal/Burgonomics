/**
 * ONE-OFF migration: move the two outlet ids off the anonymously-readable
 * store documents into the private copies.
 *
 *   PLAN (default, READ ONLY — nothing is written):
 *     npx tsc -p scripts/backfill/tsconfig.json && \
 *       STAGING_BACKFILL_CONFIRM=yes BACKFIRE_PROJECT=<staging project> \
 *       node scripts/backfill/dist/moveOutletIdsPrivate.js
 *
 *   APPLY (private copies FIRST, then delete the public fields):
 *     ... node scripts/backfill/dist/moveOutletIdsPrivate.js \
 *       --apply --receipt ./outlet-ids-rollback.json
 *
 *   ROLLBACK (restore the two public fields from the saved FULL document):
 *     ... node scripts/backfill/dist/moveOutletIdsPrivate.js \
 *       --rollback ./outlet-ids-rollback.json
 *
 * The plan/apply output contains document ids and field NAMES only — never a
 * restId or a branchId value. The receipt file DOES contain the full before
 * document (it is the rollback source) and must be stored as a secret.
 *
 * Apply refuses to write without the same explicit staging confirmation the
 * other backfills use. It writes the receipt file with every full document
 * BEFORE the first private write, refreshes it after each document, and only
 * deletes a public field after both private copies have been committed.
 */
import { FieldValue, FieldPath, getFirestore } from "firebase-admin/firestore";
import * as fs from "fs";
import * as path from "path";

export const MOVED_FIELDS = ["petpoojaRestId", "partnerBranchId"] as const;
export const SOURCE_COLLECTIONS = ["stores", "admin_stores"] as const;
export const PRIVATE_COLLECTION = "admin_stores_private";
export const BRANCH_SECRETS_COLLECTION = "branch_secrets";

export type SourceCollection = (typeof SOURCE_COLLECTIONS)[number];
export type BackfillMode = "plan" | "apply" | "rollback";

export interface OutletIdPlan {
  collection: SourceCollection;
  storeId: string;
  /** Field NAMES carried by the source doc; no values, ever. */
  fields: string[];
}

export interface OutletIdReceiptEntry {
  collection: SourceCollection;
  storeId: string;
  /** The FULL source document, for rollback. Treat this file as a secret. */
  before: Record<string, unknown>;
  /** Set once the public fields were deleted. */
  applied?: boolean;
}

export interface OutletIdResult {
  mode: BackfillMode;
  scanned: number;
  planned: number;
  written: number;
  skipped: number;
  entries: OutletIdPlan[];
  receipt: OutletIdReceiptEntry[];
}

function isPresent(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

function clone(value: unknown): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value ?? {}));
}

function errorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(code) ? code : "UNKNOWN";
}

/** Pure: what would move for one document. Never includes a field value. */
export function planOutletIdMove(
  collection: SourceCollection,
  storeId: string,
  data: unknown
): OutletIdPlan {
  const doc = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
  return {
    collection,
    storeId,
    // Only a usable string is a move. An empty/non-string key is left alone:
    // apply would neither copy nor need to delete it, so planning it would
    // invent a write and a misleading receipt entry.
    fields: MOVED_FIELDS.filter((field) => field in doc && isPresent(doc[field])),
  };
}

/** Read-only scan of both source collections. */
export async function planMoveOutletIdsPrivate(
  db: any,
  pageSize = 300
): Promise<OutletIdResult> {
  const result: OutletIdResult = {
    mode: "plan", scanned: 0, planned: 0, written: 0, skipped: 0, entries: [], receipt: [],
  };
  for (const collection of SOURCE_COLLECTIONS) {
    let cursor: any = null;
    for (;;) {
      let query: any = db.collection(collection).orderBy(FieldPath.documentId()).limit(pageSize);
      if (cursor) query = query.startAfter(cursor);
      const snap = await query.get();
      const docs = snap?.docs ?? [];
      if (docs.length === 0) break;
      for (const doc of docs) {
        result.scanned += 1;
        const plan = planOutletIdMove(collection, String(doc.id), doc.data?.() ?? {});
        if (plan.fields.length === 0) {
          result.skipped += 1;
          continue;
        }
        result.planned += 1;
        result.entries.push(plan);
      }
      if (docs.length < pageSize) break;
      cursor = docs[docs.length - 1];
    }
  }
  return result;
}

/** Persists the receipt before any destructive write. */
export function writeReceipt(receiptPath: string, receipt: OutletIdReceiptEntry[]): void {
  const dir = path.dirname(receiptPath);
  if (dir && dir !== ".") fs.mkdirSync(dir, { recursive: true });
  const target = `${receiptPath}.tmp`;
  fs.writeFileSync(
    target,
    JSON.stringify(
      {
        createdAt: new Date().toISOString(),
        project: String(process.env.BACKFIRE_PROJECT || ""),
        movedFields: MOVED_FIELDS,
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
 * Applies the plan. Order is strict for EVERY document:
 *   1. full before-document in the receipt file,
 *   2. `admin_stores_private/{id}` merge,
 *   3. `branch_secrets/{branchId}` merge (only when both ids exist),
 *   4. FieldValue.delete() of the two public fields.
 */
export async function applyMoveOutletIdsPrivate(
  db: any,
  plans: OutletIdPlan[],
  receiptPath: string
): Promise<OutletIdResult> {
  const result: OutletIdResult = {
    mode: "apply", scanned: plans.length, planned: plans.length, written: 0, skipped: 0,
    entries: plans, receipt: [],
  };
  if (!receiptPath) throw new Error("Refusing: apply needs --receipt <file>");

  // Read the full documents BEFORE writing anything, then persist the rollback
  // source. A crash after this point is recoverable with --rollback.
  for (const plan of plans) {
    const snap = await db.collection(plan.collection).doc(plan.storeId).get();
    if (!snap?.exists) {
      result.skipped += 1;
      continue;
    }
    result.receipt.push({ collection: plan.collection, storeId: plan.storeId, before: clone(snap.data()) });
  }
  writeReceipt(receiptPath, result.receipt);

  for (const entry of result.receipt) {
    const before = entry.before;
    const present = MOVED_FIELDS.filter((field) => field in before && isPresent(before[field]));
    if (present.length === 0) {
      result.skipped += 1;
      continue;
    }
    const restId = before.petpoojaRestId;
    const branchId = before.partnerBranchId;
    const privatePatch: Record<string, unknown> = {};
    if (isPresent(restId)) privatePatch.petpoojaRestId = restId;
    if (isPresent(branchId)) privatePatch.partnerBranchId = branchId;

    if (Object.keys(privatePatch).length > 0) {
      await db.collection(PRIVATE_COLLECTION).doc(entry.storeId).set(privatePatch, { merge: true });
    }
    if (isPresent(restId) && isPresent(branchId)) {
      await db
        .collection(BRANCH_SECRETS_COLLECTION)
        .doc(String(branchId).trim())
        .set({ petpoojaRestId: String(restId).trim() }, { merge: true });
    }

    const strip: Record<string, unknown> = {};
    for (const field of present) strip[field] = FieldValue.delete();
    await db.collection(entry.collection).doc(entry.storeId).update(strip);
    entry.applied = true;
    result.written += 1;
    writeReceipt(receiptPath, result.receipt);
  }
  return result;
}

/**
 * Restores ONLY the two moved fields from the saved full document. Other keys
 * in `before` are audit evidence: replaying them would clobber legitimate
 * status/pricing edits made after the apply. The private copies are left in
 * place — they are additive and private-first readers tolerate both states.
 */
export async function rollbackMoveOutletIdsPrivate(
  db: any,
  receipt: { receipt?: OutletIdReceiptEntry[] } | OutletIdReceiptEntry[]
): Promise<number> {
  const entries = Array.isArray(receipt) ? receipt : receipt.receipt ?? [];
  let reverted = 0;
  for (const entry of entries) {
    const restore: Record<string, unknown> = {};
    for (const field of MOVED_FIELDS) {
      if (field in (entry.before || {})) restore[field] = entry.before[field];
    }
    if (Object.keys(restore).length === 0) continue;
    await db.collection(entry.collection).doc(entry.storeId).set(restore, { merge: true });
    reverted += 1;
  }
  return reverted;
}

interface CliArgs {
  mode: BackfillMode;
  receiptPath?: string;
  rollbackPath?: string;
}

export function parseCliArgs(argv: string[]): CliArgs {
  const args = argv.slice(2);
  let mode: BackfillMode = "plan";
  let receiptPath: string | undefined;
  let rollbackPath: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--apply") mode = "apply";
    else if (arg === "--plan") mode = "plan";
    else if (arg === "--rollback") {
      mode = "rollback";
      const next = args[i + 1];
      if (!next || next.startsWith("--")) throw new Error("Refusing: --rollback needs <file>");
      rollbackPath = next;
      i += 1;
    } else if (arg === "--receipt") {
      const next = args[i + 1];
      if (!next || next.startsWith("--")) throw new Error("Refusing: --receipt needs <file>");
      receiptPath = next;
      i += 1;
    } else {
      throw new Error(`Refusing: unknown option ${JSON.stringify(arg)}`);
    }
  }
  return { mode, receiptPath, rollbackPath };
}

function assertStaging(): void {
  const confirm = process.env.STAGING_BACKFILL_CONFIRM === "yes";
  const project = String(process.env.BACKFIRE_PROJECT || "");
  if (!confirm || !project) {
    throw new Error("Refusing: set STAGING_BACKFILL_CONFIRM=yes and BACKFIRE_PROJECT=<staging project>");
  }
}

/** Printed output is counts + field NAMES only — no moved value, ever. */
function publicPlan(plan: OutletIdPlan): Record<string, unknown> {
  return { collection: plan.collection, storeId: plan.storeId, fields: plan.fields };
}

async function cli(): Promise<void> {
  const { mode, receiptPath, rollbackPath } = parseCliArgs(process.argv);
  const db = getFirestore();

  if (mode === "rollback") {
    assertStaging();
    if (!rollbackPath) throw new Error("Refusing: --rollback needs <file>");
    const receipt = JSON.parse(fs.readFileSync(rollbackPath, "utf8"));
    console.log(JSON.stringify({ mode: "rollback", reverted: await rollbackMoveOutletIdsPrivate(db, receipt) }));
    return;
  }

  const planned = await planMoveOutletIdsPrivate(db);
  if (mode === "plan") {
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

  assertStaging();
  const applied = await applyMoveOutletIdsPrivate(db, planned.entries, receiptPath || "");
  console.log(
    JSON.stringify({
      mode: "apply",
      scanned: applied.scanned,
      planned: applied.planned,
      written: applied.written,
      skipped: applied.skipped,
      receiptPath,
    })
  );
}

if (require.main === module) {
  void cli().catch((err) => {
    // Firestore error messages can echo the document: only the CODE is safe.
    console.error(`[moveOutletIdsPrivate] failed code=${errorCode(err)}`);
    process.exitCode = 1;
  });
}
