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
 * TARGET: `orders` where `captureFulfillmentState == "refunded"`. For each row
 * whose NESTED `captureFulfillment.state` is also `refunded` (the fresh-read
 * guard the live helper applies):
 *   - an OPEN (`needs_review`) gate case becomes `refunded_externally`; a
 *     DELIVERED alert is preserved, an undelivered one is superseded; a case a
 *     human already settled (`resolved`/`ignored`/...) is never rewritten;
 *   - a non-null `captureStall` is cleared.
 * Anything else is skipped with a reason.
 *
 * Dry-run is the default (`BACKFILL_MODE=plan`); `--apply` performs the writes
 * and requires a receipt path. Rollback restores ONLY the fields this tool
 * changed, from the values saved in the receipt.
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

  const casePatch: Patch = {};
  const status = caseDoc && typeof caseDoc.status === "string" ? caseDoc.status : "";
  if (caseDoc && status === "needs_review") {
    const delivery =
      caseDoc.alertDelivery && typeof caseDoc.alertDelivery === "object"
        ? (caseDoc.alertDelivery as Record<string, any>)
        : {};
    casePatch.status = "refunded_externally";
    casePatch.refundedExternallyAtMs = Date.now();
    casePatch.staffAction = "refund_already_issued_do_not_confirm";
    // A delivered alert is evidence staff already hold; a pending/absent one is
    // superseded exactly like the live helper.
    if (delivery.state !== "delivered") {
      casePatch.alertDelivery = {
        ...delivery,
        state: "superseded",
        lastError: "refunded_externally",
      };
    }
  }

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

export interface CaptureOpsReceiptEntry {
  orderId: string;
  caseId: string | null;
  orderBefore: Record<string, unknown>;
  caseBefore: Record<string, unknown> | null;
}

export interface CaptureOpsResult {
  scanned: number;
  ordersWritten: number;
  casesWritten: number;
  skipped: Record<string, number>;
  receipt: CaptureOpsReceiptEntry[];
}

export async function runBackfill(
  db: any,
  options: { apply: boolean; receiptPath?: string }
): Promise<CaptureOpsResult> {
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
      const order = ((typeof doc.data === "function" ? doc.data() : {}) || {}) as Record<
        string,
        any
      >;
      const gate = gateOf(order);
      if (!gate || gate.state !== "refunded") {
        bumpSkip(!gate ? "no_capture_gate" : "gate_not_refunded");
        continue;
      }
      const caseId = caseDocId(gate.paymentId);
      let caseSnap: any = null;
      try {
        caseSnap = await db.collection(CASE_COLLECTION).doc(caseId).get();
      } catch (err: any) {
        // An unreadable case is NOT proof it is absent: skip and report, never
        // overwrite blind (the live helper fails soft the same way).
        bumpSkip("case_unreadable");
        console.warn(`[capture-ops backfill] could not read ${CASE_COLLECTION}/${caseId}:`, err?.message || err);
        continue;
      }
      const caseDoc = caseSnap?.exists ? (caseSnap.data() || {}) : null;
      const plan = planOpsRetirement(order, caseDoc);
      if (plan.skip) {
        bumpSkip(plan.skip);
        continue;
      }

      const receiptEntry: CaptureOpsReceiptEntry = {
        orderId: String(doc.id || ""),
        caseId: plan.caseDocId || null,
        orderBefore: snapshotFields(order, ORDER_TOUCHED_FIELDS),
        caseBefore: plan.caseDocId ? snapshotFields(caseDoc, CASE_TOUCHED_FIELDS) : null,
      };
      result.receipt.push(receiptEntry);

      if (options.apply) {
        if (Object.keys(plan.orderPatch).length) {
          await doc.ref.set(plan.orderPatch, { merge: true });
          result.ordersWritten += 1;
        }
        if (plan.caseDocId && Object.keys(plan.casePatch).length) {
          await db.collection(CASE_COLLECTION).doc(plan.caseDocId).set(plan.casePatch, {
            merge: true,
          });
          result.casesWritten += 1;
        }
      }
    }
    cursor = docs[docs.length - 1];
    if (docs.length < PAGE_SIZE) break;
  }

  if (options.apply && options.receiptPath) {
    fs.writeFileSync(options.receiptPath, JSON.stringify(result, null, 2));
  }
  return result;
}

/** Restores ONLY the fields this tool changed, from the receipt. */
export async function rollbackBackfill(db: any, receipt: CaptureOpsReceiptEntry[]): Promise<number> {
  let reverted = 0;
  for (const entry of receipt) {
    if (entry.orderBefore && "captureStall" in entry.orderBefore) {
      await db
        .collection(ORDER_COLLECTION)
        .doc(entry.orderId)
        .set({ captureStall: entry.orderBefore.captureStall }, { merge: true });
    }
    if (entry.caseId && entry.caseBefore) {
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
