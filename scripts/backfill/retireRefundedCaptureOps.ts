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
 * ambiguous) entry on disk. Rollback restores ONLY the fields this tool
 * changed, from the values saved in the receipt, for every entry the run did
 * not itself mark `skipped`.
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
import { FieldPath, getFirestore } from "firebase-admin/firestore";
import * as fs from "fs";
import { isDeepStrictEqual } from "util";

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
   * status update" — the rollback restores it either way. `skipped` is only
   * written after a transaction completed WITHOUT a write, so rollback can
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
    if (orderWritten) tx.set(orderRef, decision.orderPatch, { merge: true });
    if (caseWritten) tx.set(caseRef, decision.casePatch, { merge: true });
    return { orderWritten, caseWritten };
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
        ...(apply ? { status: "pending" as const } : {}),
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

/** Restores ONLY the fields this tool changed, from the receipt. */
export async function rollbackBackfill(db: any, receipt: CaptureOpsReceiptEntry[]): Promise<number> {
  let reverted = 0;
  for (const entry of receipt) {
    // `skipped` is the only status the run itself proved wrote nothing.
    // `pending` IS restored: a crash between commit and the status update
    // leaves it pending although the write may have landed (W11-R6-F2).
    if (entry.status === "skipped") continue;
    // A half the transaction did not write is not ours to restore. Absent
    // (pending / legacy receipt) means unknown, so restore it.
    if (entry.orderWritten !== false && entry.orderBefore && "captureStall" in entry.orderBefore) {
      await db
        .collection(ORDER_COLLECTION)
        .doc(entry.orderId)
        .set({ captureStall: entry.orderBefore.captureStall }, { merge: true });
    }
    if (entry.caseWritten !== false && entry.caseId && entry.caseBefore) {
      const patch: Patch = {};
      for (const field of CASE_TOUCHED_FIELDS) {
        if (field in entry.caseBefore) patch[field] = entry.caseBefore[field];
      }
      if (Object.keys(patch).length) {
        await db.collection(CASE_COLLECTION).doc(entry.caseId).set(patch, { merge: true });
      }
    }
    reverted += 1;
  }
  return reverted;
}

function assertStaging(): void {
  const confirm = process.env.STAGING_BACKFILL_CONFIRM === "yes";
  const project = String(process.env.BACKFIRE_PROJECT || "");
  if (!confirm || project !== "burgonomics-7faa8") {
    throw new Error(
      "Refusing: set STAGING_BACKFILL_CONFIRM=yes and BACKFIRE_PROJECT=burgonomics-7faa8"
    );
  }
}

export function resolveMode(argv: string[]): "plan" | "apply" | "rollback" {
  const flag = argv.includes("--apply") ? "apply" : argv.includes("--rollback") ? "rollback" : "";
  const env = String(process.env.BACKFILL_MODE || "").trim().toLowerCase();
  const mode = flag || env || "plan";
  if (mode === "apply" || mode === "rollback" || mode === "plan") return mode;
  throw new Error(`Unknown BACKFILL_MODE "${mode}" — use plan | apply | rollback`);
}

async function cli(): Promise<void> {
  assertStaging();
  const mode = resolveMode(process.argv.slice(2));
  const db = getFirestore();
  if (mode === "rollback") {
    const path = process.env.BACKFILL_ROLLBACK;
    if (!path) throw new Error("BACKFILL_ROLLBACK=<receipt.json> is required for rollback");
    const receipt = JSON.parse(fs.readFileSync(path, "utf8"));
    const reverted = await rollbackBackfill(db, receipt.receipt ?? receipt);
    console.log(JSON.stringify({ mode, reverted }));
    return;
  }
  const apply = mode === "apply";
  const receiptPath = process.env.BACKFILL_RECEIPT_PATH;
  if (apply && !receiptPath) {
    throw new Error("BACKFILL_RECEIPT_PATH=<file> is required for an apply run");
  }
  const result = await runBackfill(db, { apply, receiptPath });
  console.log(
    JSON.stringify({
      mode,
      scanned: result.scanned,
      ordersWritten: result.ordersWritten,
      casesWritten: result.casesWritten,
      skipped: result.skipped,
      receipt: result.receipt,
    })
  );
}

if (require.main === module) {
  void cli().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
