import { describe, it, expect, vi } from "vitest";

/**
 * W8-R6-F1 (P3) — the ONE-OFF backfill for pre-fix rows must make EXACTLY the
 * writes the live helper (`captureRecovery.retireRefundedCaptureOpsState`)
 * makes, and nothing else.
 *
 * Pre-fix rows carry `captureFulfillmentState: "refunded"` (the producer wrote
 * it itself) together with an open `ump_gate_<payment>` case and/or a
 * `captureStall` counter. The recovery sweep only scans the recoverable lanes,
 * so those rows are never revisited. `scripts/backfill/retireRefundedCaptureOps.ts`
 * performs the same retirement once, with a receipt and a rollback.
 *
 * The module is imported directly (its CLI is behind `require.main`), with
 * `firebase-admin/firestore` stubbed so nothing touches a project.
 */
vi.mock("firebase-admin/firestore", () => ({
  FieldPath: { documentId: () => "__name__" },
  getFirestore: () => ({}),
}));

import {
  planOpsRetirement,
  rollbackBackfill,
  runBackfill,
  resolveMode,
} from "../../scripts/backfill/retireRefundedCaptureOps";

const refundedOrder = (over: Record<string, any> = {}) => ({
  id: "ord_1",
  captureFulfillmentState: "refunded",
  captureFulfillment: { state: "refunded", paymentId: "pay_1", atMs: 1, attempts: 2 },
  captureStall: { paymentId: "pay_1", failedAttempts: 2, firstFailureAtMs: 1 },
  ...over,
});

const openCase = (over: Record<string, any> = {}) => ({
  orderId: "ord_1",
  razorpayPaymentId: "pay_1",
  status: "needs_review",
  alertDelivery: { state: "pending", attempts: 2, alertKind: "stuck_decision" },
  ...over,
});

describe("retireRefundedCaptureOps backfill — plan", () => {
  it("settles an open case, supersedes an undelivered alert and clears the stall", () => {
    const plan = planOpsRetirement(refundedOrder(), openCase());

    expect(plan.skip).toBeUndefined();
    expect(plan.caseDocId).toBe("ump_gate_pay_1");
    expect(plan.orderPatch).toEqual({ captureStall: null });
    expect(plan.casePatch).toMatchObject({
      status: "refunded_externally",
      staffAction: "refund_already_issued_do_not_confirm",
      alertDelivery: { state: "superseded", lastError: "refunded_externally", attempts: 2 },
    });
    expect(typeof plan.casePatch.refundedExternallyAtMs).toBe("number");
  });

  it("never rewrites a DELIVERED alert or a case a human already settled", () => {
    const delivered = planOpsRetirement(
      refundedOrder(),
      openCase({ alertDelivery: { state: "delivered", deliveredAtMs: 42 } })
    );
    expect(delivered.casePatch.status).toBe("refunded_externally");
    expect(delivered.casePatch.alertDelivery).toBeUndefined();

    const settled = planOpsRetirement(
      refundedOrder(),
      openCase({ status: "resolved", staffAction: "refunded_by_staff" })
    );
    expect(settled.casePatch).toEqual({});
    // The stall still clears: the refund is terminal either way.
    expect(settled.orderPatch).toEqual({ captureStall: null });
    expect(settled.caseDocId).toBeUndefined();
  });

  it("skips a gate that is not (yet) refunded — a concurrent transition owns its marker", () => {
    const plan = planOpsRetirement(
      refundedOrder({ captureFulfillment: { state: "refund_pending", paymentId: "pay_1" } }),
      openCase()
    );
    expect(plan.skip).toBe("gate_not_refunded");
    expect(plan.orderPatch).toEqual({});
    expect(plan.casePatch).toEqual({});
  });

  it("is a no-op on an already-retired row", () => {
    const plan = planOpsRetirement(
      refundedOrder({ captureStall: null }),
      openCase({ status: "refunded_externally", staffAction: "refund_already_issued_do_not_confirm" })
    );
    expect(plan.skip).toBe("already_retired");
  });
});

describe("retireRefundedCaptureOps backfill — run + rollback", () => {
  it("dry-run writes nothing and an apply writes exactly the planned fields", async () => {
    const docs = new Map<string, any>([
      [
        "orders/ord_1",
        refundedOrder({ captureFulfillmentState: "refunded" }),
      ],
      ["unmatched_payments/ump_gate_pay_1", openCase()],
    ]);
    const writes: Array<{ path: string; data: any }> = [];
    const db: any = {
      collection: (name: string) => {
        const docsFor = () => [...docs.entries()].filter(([path]) => path.startsWith(`${name}/`));
        const query: any = {
          where: () => query,
          orderBy: () => query,
          limit: () => query,
          startAfter: () => query,
          doc: (id: string) => ({
            id,
            get: async () => ({
              exists: docs.has(`${name}/${id}`),
              data: () => docs.get(`${name}/${id}`),
            }),
            set: async (data: any) => {
              writes.push({ path: `${name}/${id}`, data });
              docs.set(`${name}/${id}`, { ...(docs.get(`${name}/${id}`) || {}), ...data });
            },
          }),
          get: async () => ({
            docs: docsFor().map(([path, data]) => ({
              id: path.slice(name.length + 1),
              ref: {
                id: path.slice(name.length + 1),
                set: async (patch: any) => {
                  writes.push({ path, data: patch });
                  docs.set(path, { ...(docs.get(path) || {}), ...patch });
                },
              },
              data: () => data,
            })),
          }),
        };
        return query;
      },
    };

    const planRun = await runBackfill(db, { apply: false });
    expect(planRun.scanned).toBe(1);
    expect(planRun.receipt).toHaveLength(1);
    expect(writes).toHaveLength(0);

    const applied = await runBackfill(db, { apply: true });
    expect(applied.ordersWritten).toBe(1);
    expect(applied.casesWritten).toBe(1);
    expect(writes.map((w) => w.path).sort()).toEqual([
      "orders/ord_1",
      "unmatched_payments/ump_gate_pay_1",
    ]);
    // Never a money/lifecycle field.
    expect(Object.keys(writes.find((w) => w.path === "orders/ord_1")?.data || {})).toEqual([
      "captureStall",
    ]);

    // Rollback restores ONLY what the receipt recorded.
    writes.length = 0;
    const reverted = await rollbackBackfill(db, applied.receipt);
    expect(reverted).toBe(1);
    expect(docs.get("orders/ord_1").captureStall).toMatchObject({ failedAttempts: 2 });
    expect(docs.get("unmatched_payments/ump_gate_pay_1").status).toBe("needs_review");
  });

  it("resolves the mode from flags before env and defaults to plan", () => {
    expect(resolveMode([])).toBe("plan");
    expect(resolveMode(["--apply"])).toBe("apply");
    const previous = process.env.BACKFILL_MODE;
    process.env.BACKFILL_MODE = "rollback";
    try {
      expect(resolveMode([])).toBe("rollback");
      expect(resolveMode(["--apply"])).toBe("apply");
    } finally {
      if (previous === undefined) delete process.env.BACKFILL_MODE;
      else process.env.BACKFILL_MODE = previous;
    }
  });
});
