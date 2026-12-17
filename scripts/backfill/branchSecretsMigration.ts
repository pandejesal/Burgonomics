/**
 * ONE-OFF, REVIEWED migration for SEC-11 (A3 finding 1), targeting staging or
 * an explicitly confirmed production project.
 *
 * `branches/*` is readable by every operator role, so the POS/payment
 * identifiers it used to carry are being moved to `branch_secrets/{branchId}`
 * (brand-only rules). This script performs that move for documents that already
 * exist. It is NOT run by this change: the release lane plans, reviews, then
 * applies it.
 *
 *   PLAN  (read-only, the default):
 *     STAGING_BACKFILL_CONFIRM=yes BACKFIRE_PROJECT=burgonomics-7faa8 \
 *       BACKFILL_MODE=plan npx ts-node scripts/backfill/branchSecretsMigration.ts
 *
 *   APPLY (writes; refuses without an explicit receipt path):
 *     STAGING_BACKFILL_CONFIRM=yes BACKFIRE_PROJECT=burgonomics-7faa8 \
 *       BACKFILL_MODE=apply BACKFILL_RECEIPT_PATH=./branch-secrets-receipt.json \
 *       npx ts-node scripts/backfill/branchSecretsMigration.ts
 *
 *   PRODUCTION (a separate opt-in, required for every mode):
 *     BACKFIRE_PROJECT=burgonomics-prod BACKFILL_PROD_CONFIRM=yes \
 *       BACKFILL_MODE=plan npx ts-node scripts/backfill/branchSecretsMigration.ts
 *
 *   ROLLBACK (restores the moved values into their canonical home):
 *     ... BACKFILL_MODE=rollback BACKFILL_ROLLBACK=./branch-secrets-receipt.json
 *
 * The rules on every write:
 *  - copy `petpooja`, `petpoojaStoreId`, `petpoojaRestId`, `restIDs` into
 *    `branch_secrets`;
 *  - DELETE those four keys from the branch document;
 *  - DELETE `razorpayAccountId` from the branch document and do NOT copy it:
 *    the per-order Route-transfer rail was removed (`src/` has no transfer
 *    writer), so the value is dead weight and a cross-tenant disclosure risk.
 *  - never touch a branch that carries none of these keys.
 *
 * After the target guard passes, the CLI initialises a named Admin app
 * `branch-secrets-backfill-<projectId>`; the default app is never used.
 */
import { getApps, initializeApp, type App } from "firebase-admin/app";
import { FieldPath, FieldValue, getFirestore } from "firebase-admin/firestore";
import * as fs from "fs";
import * as path from "path";

export const MIGRATED_FIELDS = ["petpooja", "petpoojaStoreId", "petpoojaRestId", "restIDs"] as const;
export const DROPPED_FIELDS = ["razorpayAccountId"] as const;

export const STAGING_PROJECT = "burgonomics-7faa8";
export const PRODUCTION_PROJECT = "burgonomics-prod";
export type BackfillTarget = "staging" | "production";

/** Named app, never the default: an ambient default app must not silently
 * redirect this backfill to another project. */
export function backfillAppName(projectId: string): string {
  return `branch-secrets-backfill-${projectId}`;
}

export function initialiseBackfillApp(target: BackfillTarget): App {
  const projectId = target === "staging" ? STAGING_PROJECT : PRODUCTION_PROJECT;
  const name = backfillAppName(projectId);
  const existing = getApps().find((app) => app.name === name);
  if (existing) {
    if (existing.options?.projectId && existing.options.projectId !== projectId) {
      throw new Error(`Refusing: named app ${name} targets a different project`);
    }
    return existing;
  }
  return initializeApp({ projectId }, name);
}

export interface BranchMigrationPlan {
  branchId: string;
  /** "move" writes, "skip" has nothing to do. */
  action: "move" | "skip";
  /** Payload written to `branch_secrets/{branchId}` (never the dropped keys). */
  secret: Record<string, unknown>;
  /** Branch fields the plan removes. */
  removedFields: string[];
  /** Branch fields present but deliberately NOT carried over. */
  droppedFields: string[];
}

export interface BranchMigrationReceiptEntry {
  branchId: string;
  /** Exactly the branch fields removed, with their VALUES, for rollback. */
  removed: Record<string, unknown>;
  /** The secret payload written for this branch, derived from FRESH data. */
  secret: Record<string, unknown>;
  /**
   * The existing `branch_secrets/{branchId}` document captured before this
   * branch was mutated (null when it did not exist). Audit evidence for a
   * mid-loop failure: the entry is flushed to the receipt BEFORE the first
   * write for the branch, so the removed values are recoverable even when a
   * later write in the same iteration throws.
   */
  secretBefore?: Record<string, unknown> | null;
  /** Set once this branch's secret write and strip both completed. */
  applied?: boolean;
}

export interface BranchMigrationResult {
  mode: "plan" | "apply";
  scanned: number;
  planned: number;
  written: number;
  skipped: number;
  entries: BranchMigrationPlan[];
  receipt: BranchMigrationReceiptEntry[];
  /** Skip counts by reason (no identifier values, ever). */
  census: Record<string, number>;
}

/**
 * One numeric-aware normalisation for the outlet binding fields, shared by
 * plan/apply/rollback in this script and matching the runtime
 * `normalizeOutletBindingValue`: a finite number stringifies (ops have
 * stored numeric restaurant ids), a string trims, anything else is absent.
 * Non-id fields (`petpooja`, `restIDs`) are copied verbatim.
 */
export function normalizeBranchBindingValue(value: unknown): string | undefined {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return undefined;
    const text = String(value).trim();
    return text.length > 0 ? text : undefined;
  }
  if (typeof value === "string") {
    const text = value.trim();
    return text.length > 0 ? text : undefined;
  }
  return undefined;
}

const ID_FIELDS: ReadonlySet<string> = new Set(["petpoojaStoreId", "petpoojaRestId"]);

/** The value copied into `branch_secrets`/the receipt for one migrated field. */
function migratedValue(field: string, value: unknown): unknown {
  if (!ID_FIELDS.has(field)) return value;
  return normalizeBranchBindingValue(value) ?? value;
}

function isPresent(value: unknown): boolean {
  if (typeof value === "number") return Number.isFinite(value);
  return value !== undefined && value !== null && value !== "";
}

/** Canonical form for deep comparison: finite numbers stringify, keys sort. */
function canonicalForCompare(value: unknown): unknown {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (Array.isArray(value)) return value.map(canonicalForCompare);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonicalForCompare((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

function valuesEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(canonicalForCompare(a)) === JSON.stringify(canonicalForCompare(b));
}

function cloneDoc(value: unknown): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value ?? {}));
}

/** Pure: decides what a single branch document needs. No I/O. */
export function planBranchMigration(branchId: string, data: any): BranchMigrationPlan {
  const secret: Record<string, unknown> = {};
  const removed: string[] = [];
  const dropped: string[] = [];

  if (!data || typeof data !== "object") {
    return { branchId, action: "skip", secret, removedFields: removed, droppedFields: dropped };
  }

  for (const field of MIGRATED_FIELDS) {
    if (field in data) {
      if (ID_FIELDS.has(field)) {
        // Numeric ids stringify and strings trim (one shared rule); an empty
        // or non-finite binding copies nothing but is still stripped below.
        const normalized = normalizeBranchBindingValue(data[field]);
        if (normalized !== undefined) secret[field] = normalized;
      } else if (isPresent(data[field])) {
        secret[field] = data[field];
      }
      removed.push(field);
    }
  }
  for (const field of DROPPED_FIELDS) {
    if (field in data) {
      dropped.push(field);
      removed.push(field);
    }
  }

  // Nothing to move and nothing to drop: leave the document alone. A branch
  // that already has `petpoojaStoreId` only inside branch_secrets lands here.
  const hasMovedValues = Object.keys(secret).length > 0;
  const hasAnythingToRemove = removed.length > 0;
  if (!hasMovedValues && !hasAnythingToRemove) {
    return { branchId, action: "skip", secret, removedFields: [], droppedFields: [] };
  }

  return {
    branchId,
    action: "move",
    secret: Object.keys(secret).length > 0 ? { ...secret, branchId } : {},
    removedFields: removed,
    droppedFields: dropped,
  };
}

/** Reads every branch and returns the plans. NEVER writes in this function. */
export async function planBranchSecretsMigration(db: any, pageSize = 300): Promise<BranchMigrationResult> {
  const result: BranchMigrationResult = {
    mode: "plan",
    scanned: 0,
    planned: 0,
    written: 0,
    skipped: 0,
    entries: [],
    receipt: [],
    census: {},
  };
  let cursor: any = null;
  for (;;) {
    let query: any = db.collection("branches").orderBy(FieldPath.documentId()).limit(pageSize);
    if (cursor) query = query.startAfter(cursor);
    const snap = await query.get();
    const docs = snap?.docs ?? [];
    if (docs.length === 0) break;
    for (const doc of docs) {
      result.scanned += 1;
      const plan = planBranchMigration(doc.id, doc.data?.() ?? {});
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

/**
 * Persists the receipt atomically (tmp file + rename, mode 0600, like the
 * sibling outlet-ids backfill): a crash mid-write can never leave a torn
 * receipt, and the last fully-flushed version is always the rollback source.
 */
export function writeBranchSecretsReceipt(
  receiptPath: string,
  result: BranchMigrationResult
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
        migratedFields: MIGRATED_FIELDS,
        droppedFields: DROPPED_FIELDS,
        written: result.written,
        census: result.census,
        receipt: result.receipt,
      },
      null,
      2
    ),
    { mode: 0o600 }
  );
  fs.renameSync(target, receiptPath);
}

/**
 * Applies the plans, deriving every write from FRESH data:
 *
 *   1. the receipt file is flushed BEFORE the first mutation of the run;
 *   2. per branch, the branch document is re-read and the secret is derived
 *      from that fresh document (never the plan-time `plan.secret`, which a
 *      rotation between plan and apply would make stale), and only fields
 *      actually present fresh are stripped;
 *   3. the existing `branch_secrets` document is read first — a conflicting
 *      existing field refuses the branch (skip + census, no strip), because
 *      merge-writing over it would silently repoint the branch;
 *   4. the branch's receipt entry (removed VALUES + secret before-image) is
 *      flushed BEFORE that branch's first write, and flushed again once the
 *      branch completes — a mid-loop failure therefore leaves a rollback-
 *      able receipt for every branch already touched.
 */
export async function applyBranchSecretsMigration(
  db: any,
  plans: BranchMigrationPlan[],
  receiptPath?: string
): Promise<BranchMigrationResult> {
  const result: BranchMigrationResult = {
    mode: "apply",
    scanned: plans.length,
    planned: plans.length,
    written: 0,
    skipped: 0,
    entries: plans,
    receipt: [],
    census: {},
  };
  const del = FieldValue.delete();
  const flush = (): void => {
    if (receiptPath) writeBranchSecretsReceipt(receiptPath, result);
  };
  const skip = (reason: string): void => {
    result.skipped += 1;
    result.census[reason] = (result.census[reason] ?? 0) + 1;
    flush();
  };

  // Receipt first: even an empty run leaves a flushed, parseable receipt.
  flush();

  for (const plan of plans) {
    const branchRef = db.collection("branches").doc(plan.branchId);
    const before = await branchRef.get();
    if (!before?.exists) {
      skip("missing_branch");
      continue;
    }
    const current = before.data() ?? {};

    // Fresh derivation: the plan only supplies the branchId. A credential
    // rotated since planning is copied in its NEW form; a field removed
    // since planning is not stripped; a field added since planning is
    // copied and stripped like any other.
    const freshPlan = planBranchMigration(plan.branchId, current);
    if (freshPlan.action === "skip") {
      skip("nothing_to_move");
      continue;
    }
    const removed: Record<string, unknown> = {};
    const stripPatch: Record<string, unknown> = {};
    for (const field of freshPlan.removedFields) {
      if (field in current) {
        removed[field] = migratedValue(field, current[field]);
        stripPatch[field] = del;
      }
    }
    if (Object.keys(removed).length === 0) {
      skip("nothing_to_move");
      continue;
    }

    // Existing-secret conflict check, before any write for this branch.
    const secretSnap = await db.collection("branch_secrets").doc(plan.branchId).get();
    const secretBefore: Record<string, unknown> | null = secretSnap?.exists
      ? cloneDoc(secretSnap.data())
      : null;
    const conflictField = MIGRATED_FIELDS.find(
      (field) =>
        field in freshPlan.secret &&
        secretBefore !== null &&
        field in secretBefore &&
        !valuesEqual(secretBefore[field], freshPlan.secret[field])
    );
    if (conflictField) {
      skip("conflicting_existing_secret");
      continue;
    }

    // Receipt BEFORE this branch's first mutation.
    const entry: BranchMigrationReceiptEntry = {
      branchId: plan.branchId,
      removed,
      secret: freshPlan.secret,
      secretBefore,
    };
    result.receipt.push(entry);
    flush();

    if (Object.keys(freshPlan.secret).length > 0) {
      await db.collection("branch_secrets").doc(plan.branchId).set(
        {
          ...freshPlan.secret,
          migratedAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    }
    await branchRef.update(stripPatch);
    entry.applied = true;
    result.written += 1;
    flush();
  }

  flush();
  return result;
}

/**
 * Undoes a run by putting the moved values back where the backend READS them
 * today: `branch_secrets/{branchId}`, never the branch document.
 *
 * Why not the branch document: `onBranchWrittenSecretsMirror` (SEC-11 safety
 * net) fires on every `branches/{id}` write, copies `petpooja` /
 * `petpoojaStoreId` / `petpoojaRestId` / `restIDs` back into `branch_secrets` and
 * strips them from the branch again. A rollback written to `branches` is therefore undone one
 * trigger hop later — the stale mirrored copy wins, which is worse than a no-op
 * because it looks successful. Restoring into the canonical doc is the same
 * state the APPLY produced, is safe against the trigger (a `branch_secrets`
 * write is not mirrored anywhere), and keeps the branch document free of
 * identifiers `isStaff()` readers must not see.
 *
 * `razorpayAccountId` is never restored: it is retired (`DROPPED_FIELDS`, no
 * reader in `functions/src`) and re-planting it would recreate the disclosure.
 */
export async function rollbackBranchSecretsMigration(
  db: any,
  receipt: { receipt?: BranchMigrationReceiptEntry[] } | BranchMigrationReceiptEntry[]
): Promise<number> {
  const entries = Array.isArray(receipt) ? receipt : receipt.receipt ?? [];
  let reverted = 0;
  for (const entry of entries) {
    const restore: Record<string, unknown> = {};
    for (const field of MIGRATED_FIELDS) {
      if (field in entry.removed) restore[field] = migratedValue(field, entry.removed[field]);
    }
    if (Object.keys(restore).length === 0) continue;
    await db.collection("branch_secrets").doc(entry.branchId).set(
      {
        ...restore,
        branchId: entry.branchId,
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

function mode(env: NodeJS.ProcessEnv): "plan" | "apply" | "rollback" {
  const raw = String(env.BACKFILL_MODE || "plan").toLowerCase();
  if (raw === "plan" || raw === "apply" || raw === "rollback") return raw;
  throw new Error(`Refusing: unknown BACKFILL_MODE ${raw} (plan | apply | rollback)`);
}

export async function cli(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  // Validate the target BEFORE touching Firebase: a refused project must not
  // create an app or a Firestore client, let alone read a collection.
  const target = assertMigrationTarget(env);
  const app = initialiseBackfillApp(target);
  const db = getFirestore(app);
  const selected = mode(env);

  if (selected === "rollback") {
    const path = env.BACKFILL_ROLLBACK;
    if (!path) throw new Error("Refusing: rollback needs BACKFILL_ROLLBACK=<receipt.json>");
    const receipt = JSON.parse(fs.readFileSync(path, "utf8"));
    console.log(JSON.stringify({ reverted: await rollbackBranchSecretsMigration(db, receipt) }));
    return;
  }

  const planned = await planBranchSecretsMigration(db);
  if (selected === "plan") {
    console.log(
      JSON.stringify({
        mode: "plan",
        scanned: planned.scanned,
        planned: planned.planned,
        skipped: planned.skipped,
        entries: planned.entries,
        writes: 0,
      })
    );
    return;
  }

  const receiptPath = env.BACKFILL_RECEIPT_PATH;
  if (!receiptPath) throw new Error("Refusing: apply needs BACKFILL_RECEIPT_PATH=<receipt.json>");
  const applied = await applyBranchSecretsMigration(db, planned.entries, receiptPath);
  console.log(
    JSON.stringify({
      mode: "apply",
      scanned: applied.scanned,
      written: applied.written,
      skipped: applied.skipped,
      census: applied.census,
      receiptPath,
    })
  );
}

if (require.main === module) {
  void cli().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
