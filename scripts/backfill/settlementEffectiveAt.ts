/**
 * ONE-OFF, REVIEWED, STAGING-ONLY backfill for the canonical settlement key.
 *
 * Never run against production. The only entry point is the CLI at the bottom;
 * importing this module is side-effect free (no Firestore client, no writes).
 *
 * WHY THIS IS STILL REQUIRED. The settlement service reads ONE key,
 * `settlementEffectiveAtMs`, and no longer guesses a month from `createdAt`/
 * `placedAt`. A row without the key is therefore invisible to the month query.
 * `settlementService.readLegacyUnstampedOrderCount` counts exactly those rows
 * per (branch, month) and forces the statement `complete: false` with a note, so
 * an un-backfilled month is BLOCKED, never quietly under-reported. Running this
 * backfill is what makes such a month payable; until then, the probe keeps
 * failing closed.
 *
 * Rules (mirrors the live writers exactly):
 *  - online (paymentChannel === "razorpay"): the numeric key is stamped ONLY
 *    from a provider-confirmed capture instant (payment.captured_at or
 *    payment.capturedAtMs). No capture -> no key, state "unknown",
 *    unresolved true (rationpay.service.ts verify/recovery and
 *    webhookHandler.ts payment.captured write exactly this).
 *  - cash and every other non-online row: the recorded HAND-OVER instant wins
 *    (`cashCompletedAtMs`, else `cashCollectedAtMs` — cashCompletion.ts:41-51
 *    moves the month exactly there), so a sale handed over after IST midnight
 *    is stamped in the month it was actually collected. A terminal-completed
 *    cash row with NO readable hand-over instant is stamped nothing: it is
 *    left unresolved (state "unknown", unresolved true) instead of guessing
 *    `createdAt`, which would book the money in the placement month.
 *  - a non-online row that is not terminal-completed (a still-pending COD sale)
 *    keeps the placement fallback (`createdAt`, else `placedAt`), exactly as
 *    createCashOrder.ts writes it: no money has been handed over yet.
 *  - counter-UPI rows keep the placement fallback even when completed: their
 *    live writer (`createWalkIn`) stamps placement and `counterUpiCompletion`
 *    deliberately never moves the month.
 *  - cancelled razorpay rows are EXCLUDED: on an update that changes only
 *    settlement fields, onOrderStatusChangedNotificationTrigger reaches the
 *    refund reconcile BEFORE its status-delta gate, and
 *    ensureCancelledPaidRefundObligation can create a refund review row (and
 *    alert claim). A backfill must never trigger a refund or a provider call.
 *
 *   DRY RUN (default; zero Firestore writes):
 *     STAGING_BACKFILL_CONFIRM=yes BACKFIRE_PROJECT=burgonomics-7faa8 \
 *       npx ts-node scripts/backfill/settlementEffectiveAt.ts
 *
 *   APPLY (writes; requires explicit --apply or BACKFILL_MODE=apply AND a receipt):
 *     STAGING_BACKFILL_CONFIRM=yes BACKFIRE_PROJECT=burgonomics-7faa8 \
 *       BACKFILL_MODE=apply BACKFILL_RECEIPT_PATH=./receipt.json \
 *       npx ts-node scripts/backfill/settlementEffectiveAt.ts
 *
 * Rollback: set BACKFILL_ROLLBACK=receipt.json with the same confirm/project.
 *
 * The CLI binds a NAMED Admin app initialised with the validated BACKFIRE_PROJECT
 * (`getFirestore(app)`), never an ambient default project, and refuses when
 * `GCLOUD_PROJECT`/`GOOGLE_CLOUD_PROJECT` points at a different project.
 */
import { getApps, initializeApp, type App } from "firebase-admin/app";
import { FieldPath, FieldValue, getFirestore } from "firebase-admin/firestore";
import * as fs from "fs";
import { isDeepStrictEqual } from "util";

export const STAGING_PROJECT = "burgonomics-7faa8";

/** Named app per target project so repeated runs never collide or redirect. */
export function backfillAppName(projectId: string): string {
  return `settlement-effective-at-backfill-${projectId}`;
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
  projectId: string,
  env: NodeJS.ProcessEnv = process.env
): App {
  const targetProject = String(projectId || "").trim();
  assertNoAmbientProjectMismatch(targetProject, env);
  const name = backfillAppName(targetProject);
  const existing = getApps().find((app) => app.name === name);
  if (existing) {
    if (existing.options?.projectId !== targetProject) {
      throw new Error(`Refusing: named app ${name} does not match ${targetProject}`);
    }
    return existing;
  }
  return initializeApp({ projectId: targetProject }, name);
}

export const SETTLEMENT_FIELDS = [
  "settlementEffectiveAtMs",
  "settlementCaptureState",
  "settlementCaptureUnresolved",
] as const;

type Patch = Record<string, unknown>;

function ms(source: any): number | undefined {
  if (typeof source === "number" && Number.isFinite(source) && source > 0) return Math.round(source);
  if (source && typeof source.toMillis === "function") {
    const v = Number(source.toMillis());
    return Number.isFinite(v) && v > 0 ? Math.round(v) : undefined;
  }
  if (typeof source === "string") {
    const v = Date.parse(source);
    return Number.isFinite(v) && v > 0 ? v : undefined;
  }
  return undefined;
}

/** Provider-confirmed capture time ONLY: seconds -> ms, or already ms. */
/**
 * A Firestore-only backfill has NO signed payment.captured event. Razorpay docs
 * /my/webhooks/payments.mdx contain no `captured_at` field at all, so no
 * stored document can prove a capture instant. Returning undefined keeps the
 * online row unresolved (never a guessed month).
 */
export function providerCapturedAtMs(_order: any): number | undefined {
  return undefined;
}

/**
 * Statuses where a cash order's money is really in the branch's hands. Mirrors
 * `CASH_COMPLETED_STATUSES` in settlementMath (kept as a local copy because the
 * backfill must not import the settlement service or Firestore-adjacent code).
 */
const CASH_COMPLETED_STATUSES = new Set([
  "delivered",
  "completed",
  "complete",
  "picked_up",
  "pickedup",
  "handed_over",
  "closed",
]);

function statusCodeOf(order: any): string {
  const raw = order?.status;
  const code = typeof raw === "string" ? raw : raw?.code;
  return String(code || "").trim().toUpperCase();
}

/**
 * The recorded cash hand-over instant, when the row carries a readable one.
 * `cashCompletedAtMs` is written by both completion lanes; `cashCollectedAtMs`
 * is the counter/COD hand-over stamp. Numbers, Firestore Timestamps and ISO
 * strings are all read by the shared `ms()` normaliser.
 */
export function recordedCashHandoverMs(order: any): number | undefined {
  return ms(order?.cashCompletedAtMs) ?? ms(order?.cashCollectedAtMs);
}

/**
 * Counter-UPI ticked at the till: its live writer stamps the entry (placement)
 * instant and the completion path never moves the month, so the placement
 * fallback below IS its live semantics — not a completed-cash hand-over.
 */
function isCounterUpiRow(order: any): boolean {
  if (ms(order?.counterUpiCompletedAtMs) !== undefined) return true;
  const raw = order?.counterUpiCollectedPaise;
  if (typeof raw === "number" && Number.isFinite(raw)) return true;
  return typeof raw === "string" && raw.trim() !== "" && Number.isFinite(Number(raw));
}

export function planSettlementPatch(order: any): { skip?: string; patch: Patch } {
  if (typeof order?.settlementEffectiveAtMs === "number") {
    return { skip: "already_backfilled", patch: {} };
  }
  const status = String(
    typeof order?.status === "object" ? order?.status?.code : order?.status
  ).toUpperCase();
  const online = order?.paymentChannel === "razorpay";
  if (online && status === "CANCELLED") {
    return { skip: "cancelled_razorpay_refund_reconcile", patch: {} };
  }
  let patch: Patch;
  if (online) {
    const captured = providerCapturedAtMs(order);
    patch = captured
      ? {
          settlementEffectiveAtMs: captured,
          settlementCaptureState: "confirmed",
          settlementCaptureUnresolved: false,
        }
      : { settlementCaptureState: "unknown", settlementCaptureUnresolved: true };
  } else {
    // W3-R5-F2: a cash sale is earned at HAND-OVER, not at placement. The
    // recorded hand-over instant therefore decides the month; `createdAt` is
    // only the fallback for a row that has not completed yet (and for the
    // counter-UPI lane, whose live writer stamps placement on purpose).
    const handover = recordedCashHandoverMs(order);
    const completed = CASH_COMPLETED_STATUSES.has(statusCodeOf(order).toLowerCase());
    const placed = ms(order?.createdAt) ?? ms(order?.placedAt);
    const stamped = handover ?? (completed && !isCounterUpiRow(order) ? undefined : placed);
    patch = stamped
      ? {
          settlementEffectiveAtMs: stamped,
          settlementCaptureState: "confirmed",
          settlementCaptureUnresolved: false,
        }
      : { settlementCaptureState: "unknown", settlementCaptureUnresolved: true };
  }
  const unchanged = SETTLEMENT_FIELDS.every((f) => !(f in patch) || order?.[f] === patch[f]);
  return unchanged ? { skip: "already_current", patch: {} } : { patch };
}

function snapshot(order: any): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of SETTLEMENT_FIELDS) out[f] = order?.[f] === undefined ? null : order[f];
  return out;
}

/** Absent and null are the same stored state for these scalar fields. */
function sameValue(a: unknown, b: unknown): boolean {
  return isDeepStrictEqual(a === undefined ? null : a, b === undefined ? null : b);
}

/**
 * Runs `fn` in a Firestore transaction when the handle has one. Production
 * always does; the shim keeps simple in-memory doubles usable, at the cost of
 * the fresh-read fence (documented, not silently pretended).
 */
function runInTransaction<T>(db: any, fn: (tx: any) => Promise<T>): Promise<T> {
  if (db && typeof db.runTransaction === "function") return db.runTransaction(fn);
  return fn({
    get: (ref: any) => ref.get(),
    set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
  });
}

export type SettlementReceiptStatus = "pending" | "applied" | "skipped";

export interface BackfillReceiptEntry {
  id: string;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  /**
   * Journal marker (W13-R6-F1). `pending` is on disk BEFORE the transaction
   * runs, so it can mean "not committed" or "committed, then crashed before
   * the status update" — rollback restores it only while the live values still
   * equal `after`. `skipped` is written only when the transaction completed
   * WITHOUT a write, so rollback never restores it. Absent (legacy receipts)
   * means applied.
   */
  status?: SettlementReceiptStatus;
}

export interface BackfillResult {
  mode: "plan" | "apply";
  scanned: number;
  /** Planned rows in dry-run; equals `written` in apply. */
  planned: number;
  written: number;
  unresolved: number;
  excluded: string[];
  receipt: BackfillReceiptEntry[];
}

export interface SettlementBackfillOptions {
  /** Explicit opt-in: dry-run is the default even when a receipt path is given. */
  apply?: boolean;
  receiptPath?: string;
}

/**
 * Durable journal write: full JSON document to a sibling temp file, then an
 * atomic rename. Rollback and the CLI read the same shape they always did.
 */
function persistReceipt(receiptPath: string, result: BackfillResult): void {
  const tmp = `${receiptPath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(result, null, 2));
  fs.renameSync(tmp, receiptPath);
}

export async function runBackfill(
  db: any,
  optionsOrReceiptPath: SettlementBackfillOptions | string = {}
): Promise<BackfillResult> {
  const options: SettlementBackfillOptions =
    typeof optionsOrReceiptPath === "string"
      ? { receiptPath: optionsOrReceiptPath }
      : optionsOrReceiptPath || {};
  // Dry-run is the default in EVERY call form; a receipt path alone never implies apply.
  const apply = options.apply === true;
  const receiptPath = String(options.receiptPath || "").trim() || undefined;
  if (apply && !receiptPath) {
    throw new Error(
      "Refusing: apply needs a non-empty receiptPath (BACKFILL_RECEIPT_PATH) so every write is rollback-able"
    );
  }
  const result: BackfillResult = {
    mode: apply ? "apply" : "plan",
    scanned: 0,
    planned: 0,
    written: 0,
    unresolved: 0,
    excluded: [],
    receipt: [],
  };
  // The receipt is the rollback source: in apply every entry is journaled
  // BEFORE its transaction and updated after it, so a crash mid-apply never
  // loses a write. Dry-run never writes a receipt file.
  const persist = () => {
    if (apply && receiptPath) persistReceipt(receiptPath, result);
  };
  let cursor: any = null;
  for (;;) {
    let q: any = db.collection("orders").orderBy(FieldPath.documentId()).limit(400);
    if (cursor) q = q.startAfter(cursor);
    const snap = await q.get();
    const docs = snap?.docs ?? [];
    if (!docs.length) break;
    for (const doc of docs) {
      result.scanned += 1;
      if (!apply) {
        // Read-only plan: compute what an apply would do from the page read,
        // record it as `skipped` (never applied, so rollback leaves it alone),
        // and touch NO document and NO receipt file.
        const data = doc.data?.() || {};
        const plan = planSettlementPatch(data);
        if (plan.skip) {
          if (plan.skip === "cancelled_razorpay_refund_reconcile") {
            result.excluded.push(doc.path || `orders/${doc.id}`);
          }
          continue;
        }
        const before = snapshot(data);
        const after: Record<string, unknown> = { ...before };
        for (const [field, value] of Object.entries(plan.patch)) after[field] = value;
        result.planned += 1;
        if (plan.patch.settlementCaptureUnresolved === true) result.unresolved += 1;
        result.receipt.push({ id: doc.id, before, after, status: "skipped" });
        continue;
      }
      const ref = doc.ref || db.collection("orders").doc(doc.id);
      // Journal BEFORE the transaction: the entry (with the planned BEFORE
      // values) must be durable before the write it describes. The
      // transaction below still re-reads and re-plans, so a concurrent
      // settlement write is refused exactly as before; its outcome then
      // updates this entry. Skipped rows are never restored by rollback.
      let journaled: BackfillReceiptEntry | undefined;
      if (receiptPath) {
        const preSnap = await ref.get();
        if (!preSnap || !preSnap.exists) continue;
        const preData = preSnap.data?.() || {};
        const prePlan = planSettlementPatch(preData);
        if (prePlan.skip) {
          if (prePlan.skip === "cancelled_razorpay_refund_reconcile") {
            result.excluded.push(doc.path || `orders/${doc.id}`);
          }
          continue;
        }
        const before = snapshot(preData);
        const after: Record<string, unknown> = { ...before };
        for (const [field, value] of Object.entries(prePlan.patch)) after[field] = value;
        journaled = { id: doc.id, before, after, status: "pending" };
        result.receipt.push(journaled);
        persist();
      }
      // Read the document FRESH inside the transaction and plan from that read
      // (W12-R6-F4): a settlement write that lands between the page snapshot
      // and our write is seen by the plan, and Firestore's transaction retry
      // covers a write racing the transaction itself. A plain read-then-set
      // could clobber a concurrent settlement stamp.
      const outcome = await runInTransaction(db, async (tx: any) => {
        const freshSnap = await tx.get(ref);
        // A row deleted since the page read must stay deleted: a merge-set on
        // the absent ref would silently recreate it.
        if (!freshSnap || !freshSnap.exists) return { skip: "deleted_midflight" };
        const fresh = freshSnap.data?.() || {};
        const plan = planSettlementPatch(fresh);
        if (plan.skip) return { skip: plan.skip };
        const before = snapshot(fresh);
        const after: Record<string, unknown> = { ...before };
        for (const [field, value] of Object.entries(plan.patch)) after[field] = value;
        await tx.set(ref, plan.patch, { merge: true });
        return {
          before,
          after,
          unresolved: plan.patch.settlementCaptureUnresolved === true,
        };
      });
      if (outcome.skip) {
        if (outcome.skip === "cancelled_razorpay_refund_reconcile") {
          result.excluded.push(doc.path || `orders/${doc.id}`);
        }
        if (journaled) {
          journaled.status = "skipped";
          persist();
        }
        continue;
      }
      if (journaled) {
        // The transaction re-planned from a fresh read; journal what it
        // actually wrote so rollback compares against the real after-values.
        journaled.status = "applied";
        journaled.before = outcome.before!;
        journaled.after = outcome.after!;
      } else {
        result.receipt.push({ id: doc.id, before: outcome.before!, after: outcome.after! });
      }
      result.written += 1;
      result.planned += 1;
      if (outcome.unresolved) result.unresolved += 1;
      if (journaled) persist();
    }
    cursor = docs[docs.length - 1];
  }
  persist();
  return result;
}

/**
 * Restores exactly what the receipt recorded (W12-R6-F4): a field that existed
 * before gets its value back, a field that was absent is deleted again. Each
 * document is re-read in a transaction and restored only while every field
 * this run changed still holds the value it wrote - a later settlement write is
 * never clobbered, and a deleted order is never recreated.
 */
export async function rollbackBackfill(db: any, receipt: BackfillReceiptEntry[]): Promise<number> {
  let reverted = 0;
  for (const entry of receipt) {
    // `skipped` is the only status the run itself proved wrote nothing: the
    // transaction completed without a write, so there is nothing to restore.
    // `pending` IS considered: a crash between commit and the status update
    // leaves it pending although the write may have landed (W13-R6-F1) - the
    // live after-value check below decides, not the status.
    if (entry.status === "skipped") continue;
    const restored = await runInTransaction(db, async (tx: any) => {
      const ref = db.collection("orders").doc(entry.id);
      const snap = await tx.get(ref);
      if (!snap || !snap.exists) return false; // a deleted order stays deleted
      const fresh = snap.data?.() || {};
      const patch: Patch = {};
      // Fields this run actually changed (before != after).
      const changed = SETTLEMENT_FIELDS.filter(
        (field) => !sameValue(entry.before?.[field] ?? null, entry.after?.[field] ?? null)
      );
      // If ANY of them moved since the run, the document belongs to a later
      // writer: restore nothing (a partial restore could leave a mixed state).
      for (const field of changed) {
        if (!sameValue(fresh[field], entry.after?.[field] ?? null)) return false;
      }
      for (const field of changed) {
        const before = entry.before?.[field] ?? null;
        if (sameValue(fresh[field], before)) continue;
        patch[field] = before === null ? FieldValue.delete() : before;
      }
      if (!Object.keys(patch).length) return false;
      await tx.set(ref, patch, { merge: true });
      return true;
    });
    if (restored) reverted += 1;
  }
  return reverted;
}

export function assertStaging(env: NodeJS.ProcessEnv = process.env): void {
  const confirm = env.STAGING_BACKFILL_CONFIRM === "yes";
  const project = String(env.BACKFIRE_PROJECT || "");
  if (!confirm || project !== STAGING_PROJECT) {
    throw new Error("Refusing: set STAGING_BACKFILL_CONFIRM=yes and BACKFIRE_PROJECT=burgonomics-7faa8");
  }
}

/** Same staging target assertion contract as the sibling backfills. */
export function assertionForTarget(env: NodeJS.ProcessEnv = process.env): "staging" {
  assertStaging(env);
  return "staging";
}

export function resolveCliMode(
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv.slice(2)
): "plan" | "apply" | "rollback" {
  if (String(env.BACKFILL_ROLLBACK || "").trim()) return "rollback";
  const flag = argv.includes("--apply") ? "apply" : argv.includes("--rollback") ? "rollback" : "";
  const rawEnv = String(env.BACKFILL_MODE || "").trim().toLowerCase();
  const selected = flag || rawEnv || "plan";
  if (selected === "plan" || selected === "apply" || selected === "rollback") return selected;
  throw new Error(`Refusing: unknown BACKFILL_MODE ${JSON.stringify(rawEnv)} (plan | apply | rollback)`);
}

export async function cli(
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv.slice(2)
): Promise<void> {
  const target = assertionForTarget(env);
  const mode = resolveCliMode(env, argv);
  const receiptPath = String(env.BACKFILL_RECEIPT_PATH || "").trim();
  // Validate receipt requirements BEFORE creating any Firebase app or client.
  if (mode === "apply" && !receiptPath) {
    throw new Error("Refusing: apply needs BACKFILL_RECEIPT_PATH=<receipt.json> so every write is rollback-able");
  }
  if (mode === "rollback" && !String(env.BACKFILL_ROLLBACK || "").trim()) {
    throw new Error("Refusing: rollback needs BACKFILL_ROLLBACK=<receipt.json>");
  }
  assertNoAmbientProjectMismatch(STAGING_PROJECT, env);
  const projectId = STAGING_PROJECT;
  const app = initialiseBackfillApp(projectId, env);
  const db = getFirestore(app);
  if (mode === "rollback") {
    const rollback = String(env.BACKFILL_ROLLBACK);
    const receipt = JSON.parse(fs.readFileSync(rollback, "utf8"));
    console.log(
      JSON.stringify({
        mode: "rollback",
        projectId,
        reverted: await rollbackBackfill(db, receipt.receipt ?? receipt),
      })
    );
    return;
  }
  const result = await runBackfill(db, { apply: mode === "apply", receiptPath: receiptPath || undefined });
  console.log(JSON.stringify({
    target,
    projectId,
    mode: result.mode,
    scanned: result.scanned,
    planned: result.planned,
    written: result.written,
    unresolved: result.unresolved,
    excluded: result.excluded,
    receipt: result.receipt,
  }));
}

if (typeof require !== "undefined" && require.main === module) {
  void cli().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
