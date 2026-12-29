/**
 * ONE-OFF, REVIEWED backfill for captured refunds whose OPS side was never
 * retired (W8-R6-F1).
 *
 * WHY THIS EXISTS. `captureRecovery.retireRefundedCaptureOpsState` now settles
 * the parked `unmatched_payments/ump_gate_<payment>` case (as
 * `refunded_externally`, superseding an undelivered escalation alert) and nulls
 * the order's `captureStall` counter — called by BOTH the recovery sweep and the
 * automatic late-capture refund producer. Rows written BEFORE that fix still
 * carry:
 *   - `captureFulfillmentState: "refunded"` (the terminal mirror the producer
 *     wrote itself), and
 *   - an open `needs_review` case and/or a `captureStall` counter.
 * The sweep never re-reads them (it only scans the recoverable lanes), so they
 * need one pass of this tool. It performs EXACTLY the writes the live helper
 * performs — no money decision, no gateway call, no order lifecycle change.
 *
 * TARGET: `orders` where `captureFulfillmentState == "refunded"`. The page
 * snapshot is only a CANDIDATE list: each row is re-read and its two writes are
 * re-decided inside ONE transaction (W11-R6-F1), so a nested gate that moved
 * on, a case a human settled, or a NEWER `captureStall` committed in between is
 * never overwritten by a stale plan:
 *   - the nested `captureFulfillment.state` must still be `refunded`;
 *   - an OPEN (`needs_review`) gate case becomes `refunded_externally`; a
 *     DELIVERED alert is preserved, an undelivered one is superseded; a case a
 *     human already settled (`resolved`/`ignored`/...) is never rewritten;
 *   - a `captureStall` is cleared only while it is still the exact value the
 *     plan recorded (a newer stall belongs to the writer that dropped it).
 * Anything else is skipped with a reason (`changed_midflight` when a target
 * moved between the plan and the transaction).
 *
 * Dry-run is the default (`BACKFILL_MODE=plan`); `--apply` performs the writes
 * and REQUIRES a receipt path. The receipt is a JOURNAL (W11-R6-F2): it is
 * rewritten before each transaction (entry `pending`) and again after it
 * (`applied`/`skipped`), so a crash mid-apply still leaves every committed (or
 * ambiguous) entry on disk. Rollback (W12-R6-F2) re-reads each entry's
 * documents in a transaction and restores ONLY the fields this tool changed,
 * from the values saved in the receipt, and only while they still equal what
 * the apply wrote: a newer stall, a staff verdict, a delivered alert or a
 * deleted case is left alone.
 *
 *   STAGING_BACKFILL_CONFIRM=yes BACKFIRE_PROJECT=burgonomics-7faa8 \
 *     BACKFILL_MODE=plan \
 *     npm --prefix functions run backfill:capture-ops
 *
 *   STAGING_BACKFILL_CONFIRM=yes BACKFIRE_PROJECT=burgonomics-7faa8 \
 *     BACKFILL_MODE=apply BACKFILL_RECEIPT_PATH=./capture-ops-receipt.json \
 *     npm --prefix functions run backfill:capture-ops -- --apply
 *
 * Rollback:
 *   STAGING_BACKFILL_CONFIRM=yes BACKFIRE_PROJECT=burgonomics-7faa8 \
 *     BACKFILL_MODE=rollback BACKFILL_ROLLBACK=./capture-ops-receipt.json \
 *     npm --prefix functions run backfill:capture-ops
 */
import { getApps, initializeApp, type App } from "firebase-admin/app";
import { FieldPath, FieldValue, getFirestore } from "firebase-admin/firestore";
import * as fs from "fs";
import { isDeepStrictEqual } from "util";

const STAGING_PROJECT = "burgonomics-7faa8";

/** Named app per target project: never uses an ambient default app. */
export function backfillAppName(projectId: string): string {
  return `retire-refunded-capture-ops-backfill-${projectId}`;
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

type Patch = Record<string, unknown>;

const CASE_COLLECTION = "unmatched_payments";
const ORDER_COLLECTION = "orders";
const PAGE_SIZE = 400;

/** The fields this tool may change, so rollback restores exactly them. */
export const ORDER_TOUCHED_FIELDS = ["captureStall"] as const;
export const CASE_TOUCHED_FIELDS = [
  "status",
  "refundedExternallyAtMs",
  "staffAction",
  "alertDelivery",
] as const;

function caseDocId(paymentId: string): string {
  return `ump_gate_${paymentId}`;
}

function gateOf(order: any): { state: string; paymentId: string } | null {
  const raw = order?.captureFulfillment;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const state = typeof raw.state === "string" ? raw.state : "";
  const paymentId = typeof raw.paymentId === "string" ? raw.paymentId : "";
  if (!state || !paymentId) return null;
  return { state, paymentId };
}

function deliveryOf(caseDoc: any): Record<string, any> {
  const raw = caseDoc?.alertDelivery;
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, any>)
    : {};
}

/**
 * The exact case patch the live helper writes for an OPEN case
 * (`captureRecovery.markCaseRefundedExternally`): record the truthful verdict,
 * and supersede a pending/undelivered alert while leaving a DELIVERED one
 * exactly as staff received it.
 */
function openCasePatch(caseDoc: any): Patch {
  const delivery = deliveryOf(caseDoc);
  return {
    status: "refunded_externally",
    refundedExternallyAtMs: Date.now(),
    staffAction: "refund_already_issued_do_not_confirm",
    ...(delivery.state === "delivered"
      ? {}
      : {
          alertDelivery: {
            ...delivery,
            state: "superseded",
            lastError: "refunded_externally",
          },
        }),
  };
}

export interface OpsRetirementPlan {
  /** Why this row was left alone, when it was. */
  skip?: string;
  orderPatch: Patch;
  casePatch: Patch;
  caseDocId?: string;
}

/**
 * Pure decision for ONE order + its gate case (or null). Mirrors
 * `captureRecovery.retireRefundedCaptureOpsState`:
 *  - only a nested `refunded` gate is eligible (a concurrent transition owns
 *    its own marker);
 *  - only an OPEN case is settled — a human verdict stands;
 *  - a delivered alert is never rewritten (staff already hold the page);
 *  - a cleared/absent stall writes nothing (idempotent).
 *
 * Reused on FRESH data inside the apply transaction (`decideOpsRetirementTx`),
 * so the rule cannot drift between the plan and the write.
 */
export function planOpsRetirement(order: any, caseDoc: any): OpsRetirementPlan {
  const gate = gateOf(order);
  if (!gate) return { skip: "no_capture_gate", orderPatch: {}, casePatch: {} };
  if (gate.state !== "refunded") {
    return { skip: "gate_not_refunded", orderPatch: {}, casePatch: {} };
  }
  const caseId = caseDocId(gate.paymentId);

  const orderPatch: Patch = {};
  const stall = order?.captureStall;
  if (stall !== null && stall !== undefined) orderPatch.captureStall = null;

  const status = caseDoc && typeof caseDoc.status === "string" ? caseDoc.status : "";
  const casePatch: Patch = caseDoc && status === "needs_review" ? openCasePatch(caseDoc) : {};

  if (!Object.keys(orderPatch).length && !Object.keys(casePatch).length) {
    return { skip: "already_retired", orderPatch: {}, casePatch: {} };
  }
  return {
    orderPatch,
    casePatch,
    ...(Object.keys(casePatch).length ? { caseDocId: caseId } : {}),
  };
}

function snapshotFields(doc: any, fields: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of fields) out[field] = doc?.[field] === undefined ? null : doc[field];
  return out;
}

/**
 * Equality for the values stored in Firestore documents. `isEqual` covers
 * Timestamp/GeoPoint/DocumentReference-style classes; deep strict equality
 * covers the plain maps this tool snapshots.
 */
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

export type CaptureOpsReceiptStatus = "pending" | "applied" | "skipped";

export interface CaptureOpsReceiptEntry {
  orderId: string;
  /** Nested capture gate the entry was planned from (identity re-check). */
  paymentId?: string;
  caseId: string | null;
  orderBefore: Record<string, unknown>;
  caseBefore: Record<string, unknown> | null;
  /**
   * Journal marker (W11-R6-F2). `pending` is on disk BEFORE the transaction
   * runs, so it can mean "not committed" or "committed, then crashed before the
   * status update" — the rollback restores it either way. `skipped` is written
   * after a transaction completed WITHOUT a write, and on every PLAN entry
   * (W13-R6-F2: a plan receipt never ran a transaction at all), so rollback can
   * safely leave it alone. Absent (legacy receipts) means applied.
   */
  status?: CaptureOpsReceiptStatus;
  /**
   * Which halves the transaction actually wrote. Absent for plan entries and
   * for `pending` ones (crash before the outcome was known): rollback then
   * restores every planned half, because it cannot prove nothing landed.
   */
  orderWritten?: boolean;
  caseWritten?: boolean;
  /**
   * The EXACT values the transaction wrote (W12-R6-F2). Rollback restores a
   * half only while the live document still equals these values, so a newer
   * stall, a staff verdict or a delivered alert written after the apply is
   * never overwritten. Absent on pending/legacy entries.
   */
  orderAfter?: Record<string, unknown>;
  caseAfter?: Record<string, unknown>;
}

export interface CaptureOpsResult {
  scanned: number;
  ordersWritten: number;
  casesWritten: number;
  skipped: Record<string, number>;
  receipt: CaptureOpsReceiptEntry[];
}

export interface OpsRetirementTxDecision {
  skip?: string;
  orderPatch: Patch;
  casePatch: Patch;
  caseDocId?: string;
}

/**
 * The fresh-data guard the apply transaction runs before writing (W11-R6-F1).
 *
 * `pending` is the journal entry persisted BEFORE the transaction: it records
 * the exact BEFORE values the plan was built from. The transaction re-reads
 * both documents and only writes when every target still matches:
 *  - the nested gate is still `refunded` for the SAME payment;
 *  - a planned case is still `needs_review` with byte-identical touched fields
 *    (a staff verdict or an alert delivery since then is not ours to overwrite);
 *  - a planned stall is still the exact stall value (a NEWER stall committed in
 *    between survives: it belongs to the writer that dropped it).
 * A mismatch writes NOTHING and reports `changed_midflight`.
 */
export function decideOpsRetirementTx(args: {
  pending: CaptureOpsReceiptEntry;
  freshOrder: any;
  freshCase: any;
}): OpsRetirementTxDecision {
  const changed = (): OpsRetirementTxDecision => ({
    skip: "changed_midflight",
    orderPatch: {},
    casePatch: {},
  });
  const { pending, freshOrder, freshCase } = args;

  const gate = gateOf(freshOrder);
  if (!gate || gate.state !== "refunded") return changed();
  if (pending.paymentId && gate.paymentId !== pending.paymentId) return changed();

  const plannedCase = pending.caseId !== null && pending.caseBefore !== null;
  if (plannedCase) {
    if (!freshCase || freshCase.status !== "needs_review") return changed();
    if (caseDocId(gate.paymentId) !== pending.caseId) return changed();
    if (
      !sameValue(snapshotFields(freshCase, CASE_TOUCHED_FIELDS), pending.caseBefore)
    ) {
      return changed();
    }
  }

  let orderPatch: Patch = {};
  const plannedStall = pending.orderBefore?.captureStall;
  if (plannedStall !== null && plannedStall !== undefined) {
    const freshStall = freshOrder?.captureStall;
    if (freshStall === null || freshStall === undefined) {
      // Another writer already cleared it: this half is done, not changed.
    } else if (!sameValue(freshStall, plannedStall)) {
      return changed();
    } else {
      orderPatch = { captureStall: null };
    }
  }

  const casePatch = plannedCase ? openCasePatch(freshCase) : {};
  if (!Object.keys(orderPatch).length && !Object.keys(casePatch).length) {
    return { skip: "already_retired", orderPatch: {}, casePatch: {} };
  }
  return {
    orderPatch,
    casePatch,
    ...(plannedCase ? { caseDocId: pending.caseId as string } : {}),
  };
}

interface TxOutcome {
  skip?: string;
  orderWritten: boolean;
  caseWritten: boolean;
  /** The patches actually written, journalled for the conditional rollback. */
  orderPatch?: Patch;
  casePatch?: Patch;
}

/** One transaction per order: both reads first, then both writes (or none). */
async function applyPendingEntryTx(db: any, pending: CaptureOpsReceiptEntry): Promise<TxOutcome> {
  const orderRef = db.collection(ORDER_COLLECTION).doc(pending.orderId);
  const caseRef = pending.caseId ? db.collection(CASE_COLLECTION).doc(pending.caseId) : null;
  return db.runTransaction(async (tx: any) => {
    // Firestore requires EVERY read before the first write.
    const orderSnap = await tx.get(orderRef);
    const caseSnap = caseRef ? await tx.get(caseRef) : null;
    const freshOrder = orderSnap?.exists ? orderSnap.data() || {} : null;
    const freshCase = caseSnap?.exists ? caseSnap.data() || {} : null;
    if (!freshOrder) {
      return { skip: "changed_midflight", orderWritten: false, caseWritten: false };
    }
    const decision = decideOpsRetirementTx({ pending, freshOrder, freshCase });
    if (decision.skip) {
      return { skip: decision.skip, orderWritten: false, caseWritten: false };
    }
    const orderWritten = Object.keys(decision.orderPatch).length > 0;
    const caseWritten = !!caseRef && Object.keys(decision.casePatch).length > 0;
    if (orderWritten) await tx.set(orderRef, decision.orderPatch, { merge: true });
    if (caseWritten) await tx.set(caseRef, decision.casePatch, { merge: true });
    return {
      orderWritten,
      caseWritten,
      ...(orderWritten ? { orderPatch: decision.orderPatch } : {}),
      ...(caseWritten ? { casePatch: decision.casePatch } : {}),
    };
  });
}

/**
 * Durable journal write: full JSON document to a sibling temp file, then an
 * atomic rename. Rollback and the CLI read the same shape ({...result} with a
 * `receipt` array) they always did.
 */
function persistReceipt(receiptPath: string, result: CaptureOpsResult): void {
  const tmp = `${receiptPath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(result, null, 2));
  fs.renameSync(tmp, receiptPath);
}

export async function runBackfill(
  db: any,
  options: { apply: boolean; receiptPath?: string }
): Promise<CaptureOpsResult> {
  const { apply } = options;
  const receiptPath = options.receiptPath;
  // The receipt is the ONLY rollback source: an apply without one is refused
  // here, not just in the CLI, so no caller can write unreceiptable changes.
  if (apply && !receiptPath) {
    throw new Error("receiptPath is required for an apply run (it is the rollback source)");
  }
  if (apply && (!db || typeof db.runTransaction !== "function")) {
    throw new Error("an apply run requires a transactional Firestore handle");
  }

  const result: CaptureOpsResult = {
    scanned: 0,
    ordersWritten: 0,
    casesWritten: 0,
    skipped: {},
    receipt: [],
  };
  const bumpSkip = (reason: string) => {
    result.skipped[reason] = (result.skipped[reason] || 0) + 1;
  };
  // The journal exists before the first write: even a crash on the first
  // transaction leaves a valid (possibly empty) rollback source behind.
  const persist = () => {
    if (apply && receiptPath) persistReceipt(receiptPath, result);
  };
  persist();

  let cursor: any = null;
  for (;;) {
    let query: any = db
      .collection(ORDER_COLLECTION)
      .where("captureFulfillmentState", "==", "refunded")
      .orderBy(FieldPath.documentId())
      .limit(PAGE_SIZE);
    if (cursor) query = query.startAfter(cursor);
    const snap = await query.get();
    const docs = Array.isArray(snap?.docs) ? snap.docs : [];
    if (!docs.length) break;

    for (const doc of docs) {
      result.scanned += 1;
      const orderId = String(doc.id || "");
      const pageOrder = ((typeof doc.data === "function" ? doc.data() : {}) || {}) as Record<
        string,
        any
      >;
      const pageGate = gateOf(pageOrder);
      if (!pageGate) {
        bumpSkip("no_capture_gate");
        continue;
      }
      if (pageGate.state !== "refunded") {
        bumpSkip("gate_not_refunded");
        continue;
      }

      // Fresh pre-read OUTSIDE the transaction: the journal entry must record
      // the exact BEFORE values the transaction will overwrite, and it must be
      // durable before that transaction runs. The transaction re-reads and
      // refuses to write if anything moved since.
      let freshOrder: Record<string, any>;
      try {
        const orderSnap = await db.collection(ORDER_COLLECTION).doc(orderId).get();
        if (!orderSnap?.exists) {
          bumpSkip("changed_midflight");
          continue;
        }
        freshOrder = (orderSnap.data() || {}) as Record<string, any>;
      } catch (err: any) {
        bumpSkip("order_unreadable");
        console.warn(`[capture-ops backfill] could not read ${ORDER_COLLECTION}/${orderId}:`, err?.message || err);
        continue;
      }

      const gate = gateOf(freshOrder);
      if (!gate) {
        bumpSkip("no_capture_gate");
        continue;
      }
      if (gate.state !== "refunded") {
        bumpSkip("gate_not_refunded");
        continue;
      }

      const caseId = caseDocId(gate.paymentId);
      let caseDoc: any = null;
      try {
        const caseSnap = await db.collection(CASE_COLLECTION).doc(caseId).get();
        caseDoc = caseSnap?.exists ? caseSnap.data() || {} : null;
      } catch (err: any) {
        // An unreadable case is NOT proof it is absent: skip and report, never
        // overwrite blind (the live helper fails soft the same way).
        bumpSkip("case_unreadable");
        console.warn(`[capture-ops backfill] could not read ${CASE_COLLECTION}/${caseId}:`, err?.message || err);
        continue;
      }

      const plan = planOpsRetirement(freshOrder, caseDoc);
      if (plan.skip) {
        bumpSkip(plan.skip);
        continue;
      }

      const entry: CaptureOpsReceiptEntry = {
        orderId,
        paymentId: gate.paymentId,
        caseId: plan.caseDocId || null,
        // Snapshot ONLY the fields the plan touches: rollback must never
        // rewrite a field this run did not change.
        orderBefore: Object.keys(plan.orderPatch).length
          ? snapshotFields(freshOrder, ORDER_TOUCHED_FIELDS)
          : {},
        caseBefore: plan.caseDocId
          ? snapshotFields(caseDoc, CASE_TOUCHED_FIELDS)
          : null,
        // W13-R6-F2: a PLAN entry is marked skipped explicitly. It never ran
        // a transaction, so it carries no journalled after-values; treating it
        // as a legacy applied entry would let rollback "restore" stale BEFORE
        // values (e.g. resurrect a stall another writer already cleared).
        status: apply ? ("pending" as const) : ("skipped" as const),
      };
      result.receipt.push(entry);

      if (!apply) continue;

      // Journal BEFORE the write: a crash from here on leaves the entry (and
      // its BEFORE values) on disk, so the write is always rollback-able.
      persist();

      let outcome: TxOutcome;
      try {
        outcome = await applyPendingEntryTx(db, entry);
      } catch (err: any) {
        // AMBIGUOUS: Firestore may have committed before the error surfaced.
        // The entry stays `pending` on purpose (rollback restores it) and the
        // run continues with the next order.
        bumpSkip("transaction_failed");
        console.warn(
          `[capture-ops backfill] transaction failed for ${ORDER_COLLECTION}/${orderId}:`,
          err?.message || err
        );
        persist();
        continue;
      }

      if (outcome.skip) {
        entry.status = "skipped";
        bumpSkip(outcome.skip);
      } else {
        entry.status = "applied";
        entry.orderWritten = outcome.orderWritten;
        entry.caseWritten = outcome.caseWritten;
        // Journal WHAT was written, so rollback can prove the live docs still
        // hold this run's values before restoring anything (W12-R6-F2).
        if (outcome.orderPatch) entry.orderAfter = outcome.orderPatch;
        if (outcome.casePatch) entry.caseAfter = outcome.casePatch;
        // Counted ONLY when the transaction actually wrote them.
        if (outcome.orderWritten) result.ordersWritten += 1;
        if (outcome.caseWritten) result.casesWritten += 1;
      }
      persist();
    }
    cursor = docs[docs.length - 1];
    if (docs.length < PAGE_SIZE) break;
  }

  return result;
}

/**
 * Conditional rollback (W12-R6-F2). A plain merge-set of the BEFORE values
 * clobbers whatever happened after the apply: a newer `captureStall`, a staff
 * verdict, a delivered alert, or a case that was deleted. Every entry is
 * re-read inside a transaction and a half is restored ONLY while the live
 * document still holds exactly what this run wrote. Anything else is left
 * alone; an absent order/case is never recreated.
 */
function rollbackOrderPatch(
  entry: CaptureOpsReceiptEntry,
  freshOrder: Record<string, any> | null
): Patch | null {
  if (entry.orderWritten === false) return null;
  if (!entry.orderBefore || !("captureStall" in entry.orderBefore)) return null;
  if (!freshOrder) return null;
  // Applied entries journal the exact written value; pending/legacy entries
  // can only have written `null` (the plan only clears a non-null stall).
  const expectedAfter =
    entry.orderAfter && "captureStall" in entry.orderAfter ? entry.orderAfter.captureStall : null;
  if (!sameValue(freshOrder.captureStall, expectedAfter)) return null;
  const before = entry.orderBefore.captureStall;
  if (sameValue(freshOrder.captureStall, before)) return null;
  return { captureStall: before === null ? FieldValue.delete() : before };
}

function rollbackCasePatch(
  entry: CaptureOpsReceiptEntry,
  freshCase: Record<string, any> | null
): Patch | null {
  if (entry.caseWritten === false) return null;
  if (!entry.caseId || !entry.caseBefore) return null;
  // A deleted case stays deleted: a merge-set would silently recreate it.
  if (!freshCase) return null;
  const patch: Patch = {};

  if (entry.caseAfter) {
    for (const field of CASE_TOUCHED_FIELDS) {
      if (!(field in entry.caseAfter)) continue;
      // Any moved field means the case is no longer ours: restore nothing.
      if (!sameValue(freshCase[field], entry.caseAfter[field])) return null;
    }
    for (const field of CASE_TOUCHED_FIELDS) {
      if (!(field in entry.caseAfter)) continue;
      const before = field in entry.caseBefore ? entry.caseBefore[field] : null;
      if (sameValue(freshCase[field], before)) continue;
      patch[field] = before === null ? FieldValue.delete() : before;
    }
    return Object.keys(patch).length ? patch : null;
  }

  // Legacy / pending receipt (no journalled after values): only restore a case
  // that still looks exactly like the write this tool makes.
  if (freshCase.status !== "refunded_externally") return null;
  if (freshCase.staffAction !== "refund_already_issued_do_not_confirm") return null;
  for (const field of CASE_TOUCHED_FIELDS) {
    if (!(field in entry.caseBefore)) continue;
    if (field === "alertDelivery") {
      // A delivered alert was preserved by the apply and must never be
      // re-armed; only our superseded marker is ours to undo.
      const delivery = deliveryOf(freshCase);
      if (delivery.state !== "superseded" || delivery.lastError !== "refunded_externally") {
        continue;
      }
    }
    const before = entry.caseBefore[field];
    if (sameValue(freshCase[field], before)) continue;
    patch[field] = before === null ? FieldValue.delete() : before;
  }
  return Object.keys(patch).length ? patch : null;
}

async function rollbackEntry(db: any, entry: CaptureOpsReceiptEntry): Promise<boolean> {
  const orderRef = db.collection(ORDER_COLLECTION).doc(entry.orderId);
  const caseRef = entry.caseId ? db.collection(CASE_COLLECTION).doc(entry.caseId) : null;
  const run = async (tx: any): Promise<boolean> => {
    // Firestore requires EVERY read before the first write.
    const orderSnap = await tx.get(orderRef);
    const caseSnap = caseRef ? await tx.get(caseRef) : null;
    const freshOrder = orderSnap?.exists ? orderSnap.data() || {} : null;
    const freshCase = caseSnap?.exists ? caseSnap.data() || {} : null;
    const orderPatch = rollbackOrderPatch(entry, freshOrder);
    const casePatch = rollbackCasePatch(entry, freshCase);
    if (orderPatch) await tx.set(orderRef, orderPatch, { merge: true });
    if (casePatch && caseRef) await tx.set(caseRef, casePatch, { merge: true });
    return !!orderPatch || !!casePatch;
  };
  if (db && typeof db.runTransaction === "function") return db.runTransaction(run);
  return run({
    get: (ref: any) => ref.get(),
    set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
  });
}

/** Restores ONLY the fields this tool changed, and only while they are still its own. */
export async function rollbackBackfill(db: any, receipt: CaptureOpsReceiptEntry[]): Promise<number> {
  let reverted = 0;
  for (const entry of receipt) {
    // `skipped` is the only status the run itself proved wrote nothing.
    // `pending` IS considered: a crash between commit and the status update
    // leaves it pending although the write may have landed (W11-R6-F2) - the
    // live after-value check decides, not the status. PLAN entries are also
    // `skipped` (W13-R6-F2): no transaction ever ran for them.
    if (entry.status === "skipped") continue;
    if (await rollbackEntry(db, entry)) reverted += 1;
  }
  return reverted;
}

export function assertStaging(env: NodeJS.ProcessEnv = process.env): void {
  const confirm = env.STAGING_BACKFILL_CONFIRM === "yes";
  const project = String(env.BACKFIRE_PROJECT || "");
  if (!confirm || project !== STAGING_PROJECT) {
    throw new Error(
      "Refusing: set STAGING_BACKFILL_CONFIRM=yes and BACKFIRE_PROJECT=burgonomics-7faa8"
    );
  }
}

export function resolveMode(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env
): "plan" | "apply" | "rollback" {
  const flag = argv.includes("--apply") ? "apply" : argv.includes("--rollback") ? "rollback" : "";
  const rawEnv = String(env.BACKFILL_MODE || "").trim().toLowerCase();
  const mode = flag || rawEnv || "plan";
  if (mode === "apply" || mode === "rollback" || mode === "plan") return mode;
  throw new Error(`Unknown BACKFILL_MODE "${mode}" — use plan | apply | rollback`);
}

export async function cli(
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv.slice(2)
): Promise<void> {
  assertStaging(env);
  const mode = resolveMode(argv, env);
  const receiptPath = String(env.BACKFILL_RECEIPT_PATH || "").trim();
  const rollbackPath = String(env.BACKFILL_ROLLBACK || "").trim();
  // Fail before creating an app/client when a write lacks its audit/rollback file.
  if (mode === "apply" && !receiptPath) {
    throw new Error("BACKFILL_RECEIPT_PATH=<file> is required for an apply run");
  }
  if (mode === "rollback" && !rollbackPath) {
    throw new Error("BACKFILL_ROLLBACK=<receipt.json> is required for rollback");
  }
  assertNoAmbientProjectMismatch(STAGING_PROJECT, env);
  const app = initialiseBackfillApp(STAGING_PROJECT, env);
  const db = getFirestore(app);
  if (mode === "rollback") {
    const receipt = JSON.parse(fs.readFileSync(rollbackPath, "utf8"));
    const reverted = await rollbackBackfill(db, receipt.receipt ?? receipt);
    console.log(JSON.stringify({ mode, projectId: STAGING_PROJECT, reverted }));
    return;
  }
  const apply = mode === "apply";
  const result = await runBackfill(db, { apply, receiptPath: receiptPath || undefined });
  console.log(
    JSON.stringify({
      mode,
      projectId: STAGING_PROJECT,
      scanned: result.scanned,
      ordersWritten: result.ordersWritten,
      casesWritten: result.casesWritten,
      skipped: result.skipped,
      receipt: result.receipt,
    })
  );
}

if (typeof require !== "undefined" && require.main === module) {
  void cli().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
