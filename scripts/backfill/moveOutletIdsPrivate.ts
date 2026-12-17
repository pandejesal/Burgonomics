/**
 * ONE-OFF migration: move the two outlet ids off the anonymously-readable
 * store documents into the private copies.
 *
 *   PLAN (default, READ ONLY — nothing is written):
 *     BACKFIRE_PROJECT=burgonomics-7faa8 STAGING_BACKFILL_CONFIRM=yes \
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
 *   PRODUCTION (a separate opt-in, required in EVERY mode):
 *     BACKFIRE_PROJECT=burgonomics-prod BACKFILL_PROD_CONFIRM=yes \
 *       node scripts/backfill/dist/moveOutletIdsPrivate.js
 *
 * The plan/apply output contains document ids and field NAMES only — never a
 * restId or a branchId value. The receipt file DOES contain the full before
 * document (it is the rollback source) and must be stored as a secret.
 *
 * The target guard runs BEFORE any Firebase app or Firestore client exists;
 * an unknown project is refused in plan, apply and rollback alike. Once it
 * passes, the CLI uses the NAMED Admin app `outlet-ids-backfill-<project>` —
 * never an ambient default app — and reads through `getFirestore(app)`.
 *
 * Apply refuses to write without a receipt path. It writes the receipt file
 * with every full document BEFORE the first private write, refreshes it after
 * each document, and only deletes a public field after both private copies
 * have been committed. Every document is re-read at apply time: a source
 * whose moved fields changed since the snapshot, a storeId carried with
 * divergent values by `stores` and `admin_stores`, a restId another branch
 * already carries (in either outlet field), or a branch secret carrying a
 * foreign binding is skipped and censused instead of being overwritten.
 * The receipt also carries the pre-apply `branch_secrets` before-image so a
 * rollback can restore or clear both outlet fields exactly.
 */
import { getApps, initializeApp, type App } from "firebase-admin/app";
import { FieldValue, FieldPath, getFirestore } from "firebase-admin/firestore";
import * as fs from "fs";
import * as path from "path";

export const MOVED_FIELDS = ["petpoojaRestId", "partnerBranchId"] as const;
export const SOURCE_COLLECTIONS = ["stores", "admin_stores"] as const;
export const PRIVATE_COLLECTION = "admin_stores_private";
export const BRANCH_SECRETS_COLLECTION = "branch_secrets";
/** Both outlet fields written onto `branch_secrets` (one canonical binding). */
export const BRANCH_SECRET_OUTLET_FIELDS = ["petpoojaRestId", "petpoojaStoreId"] as const;

export const STAGING_PROJECT = "burgonomics-7faa8";
export const PRODUCTION_PROJECT = "burgonomics-prod";
export type OutletIdsTarget = "staging" | "production";

/** Named app, never the default: an ambient default app must not silently
 * redirect this backfill to another project. */
export function outletIdsAppName(projectId: string): string {
  return `outlet-ids-backfill-${projectId}`;
}

export type SourceCollection = (typeof SOURCE_COLLECTIONS)[number];
export type BackfillMode = "plan" | "apply" | "rollback";

export interface OutletIdPlan {
  collection: SourceCollection;
  storeId: string;
  /** Field NAMES carried by the source doc; no values, ever. */
  fields: string[];
}

export type OutletIdSkipReason =
  | "missing_source"
  | "stale_source"
  | "divergent_store_id"
  | "cross_branch_rest_duplicate"
  | "branch_secret_uniqueness_conflict"
  | "branch_secret_foreign_binding"
  | "no_present_fields";

export interface OutletIdReceiptEntry {
  collection: SourceCollection;
  storeId: string;
  /** The FULL source document, for rollback. Treat this file as a secret. */
  before: Record<string, unknown>;
  /** Target `branch_secrets` document id, when both outlet ids were present. */
  branchSecretId?: string;
  /**
   * The existing `branch_secrets/{branchSecretId}` document captured BEFORE
   * any write of this run (null when it did not exist), so rollback can
   * restore/clear both outlet fields exactly. Undefined only on legacy
   * receipts written before this field existed.
   */
  branchSecretBefore?: Record<string, unknown> | null;
  /** Set once the public fields were deleted. */
  applied?: boolean;
  /** Set when this entry was deliberately skipped (no writes were made). */
  skippedReason?: OutletIdSkipReason;
}

export interface OutletIdConflict {
  collection: SourceCollection;
  storeId: string;
  reason: OutletIdSkipReason;
}

export interface OutletIdResult {
  mode: BackfillMode;
  scanned: number;
  planned: number;
  written: number;
  skipped: number;
  entries: OutletIdPlan[];
  receipt: OutletIdReceiptEntry[];
  /** Skip counts by reason (no identifier values, ever). */
  census: Record<string, number>;
  conflicts: OutletIdConflict[];
}

/**
 * One normalisation rule for every path in this script (plan, snapshot,
 * apply-time re-read, guards, writes): a finite number stringifies (ops have
 * stored numeric restaurant/branch ids), a string trims, anything else —
 * including non-finite numbers — is absent. Mirrors the runtime
 * `normalizeOutletBindingValue`.
 */
export function normalizeOutletIdValue(value: unknown): string | undefined {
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

function isPresent(value: unknown): boolean {
  return normalizeOutletIdValue(value) !== undefined;
}

/** True when the two moved fields disagree (normalised) between two docs. */
function movedFieldsDiffer(
  a: Record<string, unknown>,
  b: Record<string, unknown>
): boolean {
  return MOVED_FIELDS.some(
    (field) => normalizeOutletIdValue(a[field]) !== normalizeOutletIdValue(b[field])
  );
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
    // Only a usable id is a move (finite numbers stringify — see
    // normalizeOutletIdValue). An empty/non-numeric key is left alone: apply
    // would neither copy nor need to delete it, so planning it would invent
    // a write and a misleading receipt entry.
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
    census: {}, conflicts: [],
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

async function readDocData(
  db: any,
  collection: string,
  id: string
): Promise<Record<string, unknown> | null> {
  const snap = await db.collection(collection).doc(id).get();
  if (!snap?.exists) return null;
  return clone(snap.data());
}

/**
 * Live map of outlet value -> branch ids carrying it in EITHER branch-secret
 * outlet field. This is the same cross-field shape the runtime uniqueness
 * guard queries (`assertPetpoojaStoreIdAvailableForBranch`): an outlet code
 * found under `petpoojaRestId` on one branch and `petpoojaStoreId` on another
 * is the same ambiguous binding. Re-read per entry so bindings written
 * earlier in this run (or by an external writer mid-run) are seen.
 */
async function scanBranchSecretBindings(
  db: any,
  pageSize = 300
): Promise<Map<string, Set<string>>> {
  const bindings = new Map<string, Set<string>>();
  let cursor: any = null;
  for (;;) {
    let query: any = db
      .collection(BRANCH_SECRETS_COLLECTION)
      .orderBy(FieldPath.documentId())
      .limit(pageSize);
    if (cursor) query = query.startAfter(cursor);
    const snap = await query.get();
    const docs = snap?.docs ?? [];
    if (docs.length === 0) break;
    for (const doc of docs) {
      const branchId = String(doc.id);
      const data = doc.data?.() ?? {};
      for (const field of BRANCH_SECRET_OUTLET_FIELDS) {
        const value = normalizeOutletIdValue(data[field]);
        if (!value) continue;
        if (!bindings.has(value)) bindings.set(value, new Set<string>());
        bindings.get(value)!.add(branchId);
      }
    }
    if (docs.length < pageSize) break;
    cursor = docs[docs.length - 1];
  }
  return bindings;
}

/**
 * Applies the plan. Order is strict for EVERY document:
 *   1. full before-document (plus the existing `branch_secrets` before-image)
 *      in the receipt file,
 *   2. `admin_stores_private/{id}` merge,
 *   3. `branch_secrets/{branchId}` merge (only when both ids exist),
 *   4. FieldValue.delete() of the two public fields.
 *
 * Nothing is written from the snapshot alone. Before a storeId group's first
 * write every source document in the group is re-read and compared with its
 * snapshot (a rotation in between skips the whole group); a storeId carried
 * with divergent values by `stores`/`admin_stores` is skipped rather than
 * last-wins; a restId claimed for two branches in this batch, already held
 * by another branch in either outlet field, or sitting next to a foreign
 * same-branch binding the store did not previously carry is refused (the
 * guards mirror `mirrorStoreOutletIds`). Skips are censused by reason and
 * recorded on the receipt entry; no identifier value is printed.
 */
export async function applyMoveOutletIdsPrivate(
  db: any,
  plans: OutletIdPlan[],
  receiptPath: string
): Promise<OutletIdResult> {
  const result: OutletIdResult = {
    mode: "apply", scanned: plans.length, planned: plans.length, written: 0, skipped: 0,
    entries: plans, receipt: [], census: {}, conflicts: [],
  };
  if (!receiptPath) throw new Error("Refusing: apply needs --receipt <file>");

  const markSkipped = (entry: OutletIdReceiptEntry, reason: OutletIdSkipReason): void => {
    if (entry.skippedReason) return;
    entry.skippedReason = reason;
    result.skipped += 1;
    result.census[reason] = (result.census[reason] ?? 0) + 1;
    result.conflicts.push({ collection: entry.collection, storeId: entry.storeId, reason });
  };

  // Read the full documents BEFORE writing anything, then persist the rollback
  // source. A crash after this point is recoverable with --rollback. The
  // branch-secret before-image is captured here too, for every entry, so it
  // always describes the pre-run state even when an earlier entry of this run
  // has since written the same branch secret.
  for (const plan of plans) {
    const snap = await db.collection(plan.collection).doc(plan.storeId).get();
    if (!snap?.exists) {
      result.skipped += 1;
      result.census.missing_source = (result.census.missing_source ?? 0) + 1;
      result.conflicts.push({
        collection: plan.collection, storeId: plan.storeId, reason: "missing_source",
      });
      continue;
    }
    const entry: OutletIdReceiptEntry = {
      collection: plan.collection,
      storeId: plan.storeId,
      before: clone(snap.data()),
    };
    const restNorm = normalizeOutletIdValue(entry.before.petpoojaRestId);
    const branchNorm = normalizeOutletIdValue(entry.before.partnerBranchId);
    if (restNorm && branchNorm) {
      entry.branchSecretId = branchNorm;
      entry.branchSecretBefore = await readDocData(
        db, BRANCH_SECRETS_COLLECTION, branchNorm
      );
    }
    result.receipt.push(entry);
  }
  writeReceipt(receiptPath, result.receipt);

  // --- Group pre-checks (still no writes). ---
  const groups = new Map<string, OutletIdReceiptEntry[]>();
  for (const entry of result.receipt) {
    if (!groups.has(entry.storeId)) groups.set(entry.storeId, []);
    groups.get(entry.storeId)!.push(entry);
  }
  const mergedByStore = new Map<string, { restId?: string; branchId?: string }>();
  for (const [storeId, groupEntries] of groups) {
    const restValues = new Set<string>();
    const branchValues = new Set<string>();
    for (const groupEntry of groupEntries) {
      const rest = normalizeOutletIdValue(groupEntry.before.petpoojaRestId);
      if (rest) restValues.add(rest);
      const branch = normalizeOutletIdValue(groupEntry.before.partnerBranchId);
      if (branch) branchValues.add(branch);
    }
    // One merged identity per storeId: identical copies in both collections
    // (or complementary halves) keep a single value per field; divergent
    // values mean the two collections disagree about this outlet, and
    // picking the later entry silently would repoint it.
    mergedByStore.set(storeId, {
      restId: restValues.size === 1 ? [...restValues][0] : undefined,
      branchId: branchValues.size === 1 ? [...branchValues][0] : undefined,
    });
    if (restValues.size > 1 || branchValues.size > 1) {
      for (const groupEntry of groupEntries) {
        markSkipped(groupEntry, "divergent_store_id");
      }
    }
  }
  // Intra-batch cross-branch duplicate: the same restId claimed for two
  // different branches anywhere in this run. Refuse every claimant before
  // any write, instead of letting the first write make the second ambiguous.
  const branchesByRest = new Map<string, Set<string>>();
  for (const entry of result.receipt) {
    if (entry.skippedReason) continue;
    const merged = mergedByStore.get(entry.storeId) ?? {};
    if (!merged.restId || !merged.branchId) continue;
    if (!branchesByRest.has(merged.restId)) branchesByRest.set(merged.restId, new Set<string>());
    branchesByRest.get(merged.restId)!.add(merged.branchId);
  }
  for (const entry of result.receipt) {
    const merged = mergedByStore.get(entry.storeId) ?? {};
    if (
      merged.restId && merged.branchId &&
      (branchesByRest.get(merged.restId)?.size ?? 0) > 1
    ) {
      markSkipped(entry, "cross_branch_rest_duplicate");
    }
  }
  if (result.conflicts.length > 0) writeReceipt(receiptPath, result.receipt);

  // --- Per-storeId processing. ---
  const validatedGroups = new Set<string>();
  for (const entry of result.receipt) {
    if (entry.skippedReason) continue;
    const group = groups.get(entry.storeId) ?? [entry];

    // Apply-time staleness: re-read EVERY source doc of this storeId group
    // before the group's first write. A moved field that changed (or a doc
    // that vanished) since the snapshot skips the whole group — writing the
    // snapshot's values would resurrect a rotated-away credential.
    if (!validatedGroups.has(entry.storeId)) {
      validatedGroups.add(entry.storeId);
      let stale = false;
      for (const sibling of group) {
        if (sibling.skippedReason) continue;
        const current = await readDocData(db, sibling.collection, sibling.storeId);
        if (!current || movedFieldsDiffer(current, sibling.before)) {
          stale = true;
          break;
        }
      }
      if (stale) {
        for (const sibling of group) markSkipped(sibling, "stale_source");
        writeReceipt(receiptPath, result.receipt);
        continue;
      }
    }

    const before = entry.before;
    const present = MOVED_FIELDS.filter((field) => field in before && isPresent(before[field]));
    if (present.length === 0) {
      markSkipped(entry, "no_present_fields");
      continue;
    }
    const merged = mergedByStore.get(entry.storeId) ?? {};
    const restId = merged.restId;
    const branchId = merged.branchId;

    if (restId && branchId) {
      // Cross-branch uniqueness, re-verified against the live collection at
      // apply time (sees pre-existing bindings and earlier writes of this
      // run): another branch carrying this outlet code in EITHER field
      // refuses the write.
      const bindings = await scanBranchSecretBindings(db);
      const holders = bindings.get(restId);
      const otherBranch = holders ? [...holders].find((held) => held !== branchId) : undefined;
      if (otherBranch) {
        markSkipped(entry, "branch_secret_uniqueness_conflict");
        writeReceipt(receiptPath, result.receipt);
        continue;
      }
      // Same-branch foreign-binding guard (mirrors the runtime mirror): an
      // existing outlet value on the target branch that this store did not
      // previously carry (per its private copy) belongs to another outlet —
      // overwriting it would silently repoint the branch.
      const previousPrivate = await readDocData(db, PRIVATE_COLLECTION, entry.storeId);
      const previousBranchId = normalizeOutletIdValue(previousPrivate?.partnerBranchId);
      const previousRestId = normalizeOutletIdValue(previousPrivate?.petpoojaRestId);
      const existingSecret = await readDocData(db, BRANCH_SECRETS_COLLECTION, branchId);
      const existingValues = BRANCH_SECRET_OUTLET_FIELDS
        .map((field) => normalizeOutletIdValue(existingSecret?.[field]))
        .filter((value): value is string => Boolean(value));
      const foreign = existingValues.filter(
        (value) =>
          value !== restId &&
          !(previousBranchId === branchId && value === previousRestId)
      );
      if (foreign.length > 0) {
        markSkipped(entry, "branch_secret_foreign_binding");
        writeReceipt(receiptPath, result.receipt);
        continue;
      }
    }

    const privatePatch: Record<string, unknown> = {};
    for (const field of present) {
      privatePatch[field] = normalizeOutletIdValue(before[field]);
    }
    if (Object.keys(privatePatch).length > 0) {
      await db.collection(PRIVATE_COLLECTION).doc(entry.storeId).set(privatePatch, { merge: true });
    }
    if (restId && branchId) {
      // Both outlet fields, same value: outbound readers require
      // `petpoojaStoreId` while inbound/reverse readers also match
      // `petpoojaRestId` — writing only one leaves a store-linked outlet
      // resolving inbound but failing outbound (#4a canonicalisation).
      await db
        .collection(BRANCH_SECRETS_COLLECTION)
        .doc(branchId)
        .set({ petpoojaRestId: restId, petpoojaStoreId: restId }, { merge: true });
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
 *
 * The `branch_secrets` outlet fields are restored from the captured
 * before-image: a field that existed before the run is put back, a field the
 * run created is deleted — so a lost pre-existing binding is recovered and a
 * binding the run invented does not survive the rollback. Entries this run
 * deliberately skipped made no writes and are not rolled back (restoring
 * their snapshot would clobber the newer value that caused the skip), and
 * legacy receipts without a before-image keep the historical behaviour of
 * leaving `branch_secrets` untouched.
 */
export async function rollbackMoveOutletIdsPrivate(
  db: any,
  receipt: { receipt?: OutletIdReceiptEntry[] } | OutletIdReceiptEntry[]
): Promise<number> {
  const entries = Array.isArray(receipt) ? receipt : receipt.receipt ?? [];
  let reverted = 0;
  for (const entry of entries) {
    if (entry.skippedReason) continue;
    const restore: Record<string, unknown> = {};
    for (const field of MOVED_FIELDS) {
      if (field in (entry.before || {})) restore[field] = entry.before[field];
    }
    if (Object.keys(restore).length === 0) continue;
    await db.collection(entry.collection).doc(entry.storeId).set(restore, { merge: true });
    reverted += 1;

    if (entry.branchSecretId && entry.branchSecretBefore !== undefined) {
      const secretBefore = entry.branchSecretBefore;
      const secretRestore: Record<string, unknown> = {};
      for (const field of BRANCH_SECRET_OUTLET_FIELDS) {
        secretRestore[field] =
          secretBefore && field in secretBefore
            ? secretBefore[field]
            : FieldValue.delete();
      }
      await db
        .collection(BRANCH_SECRETS_COLLECTION)
        .doc(entry.branchSecretId)
        .set(secretRestore, { merge: true });
    }
  }
  return reverted;
}

interface CliArgs {
  mode: BackfillMode;
  receiptPath?: string;
  rollbackPath?: string;
}

export function parseCliArgs(argv: readonly string[]): CliArgs {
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

/**
 * Two independent opt-ins: staging keeps its original confirmation, production
 * needs the extra `BACKFILL_PROD_CONFIRM=yes`. Any other project id is refused
 * before a Firebase app or Firestore client is created, in EVERY mode.
 */
export function assertOutletIdsTarget(env: NodeJS.ProcessEnv = process.env): OutletIdsTarget {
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

/** Reuse only an explicitly matching named app; never fall back to the default
 * app or to ambient credentials whose target cannot be proven. */
export function initialiseOutletIdsApp(target: OutletIdsTarget): App {
  const projectId = target === "staging" ? STAGING_PROJECT : PRODUCTION_PROJECT;
  const name = outletIdsAppName(projectId);
  const existing = getApps().find((app) => app.name === name);
  if (existing) {
    if (!existing.options?.projectId || existing.options.projectId !== projectId) {
      throw new Error(`Refusing: named app ${name} does not match ${projectId}`);
    }
    return existing;
  }
  return initializeApp({ projectId }, name);
}

/** Printed output is counts + field NAMES only — no moved value, ever. */
function publicPlan(plan: OutletIdPlan): Record<string, unknown> {
  return { collection: plan.collection, storeId: plan.storeId, fields: plan.fields };
}

export async function cli(
  argv: readonly string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  const { mode, receiptPath, rollbackPath } = parseCliArgs(argv);
  // Validate the target BEFORE touching Firebase: a refused project must not
  // create an app or a Firestore client, let alone read a collection.
  const target = assertOutletIdsTarget(env);
  const db = getFirestore(initialiseOutletIdsApp(target));

  if (mode === "rollback") {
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

  const applied = await applyMoveOutletIdsPrivate(db, planned.entries, receiptPath || "");
  console.log(
    JSON.stringify({
      mode: "apply",
      scanned: applied.scanned,
      planned: applied.planned,
      written: applied.written,
      skipped: applied.skipped,
      census: applied.census,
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
