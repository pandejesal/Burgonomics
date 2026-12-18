import { describe, it, expect, vi, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/**
 * W8-R6-F1 / W11-R6-F1/F2 (P3) — the ONE-OFF backfill for pre-fix rows must
 * make EXACTLY the writes the live helper
 * (`captureRecovery.retireRefundedCaptureOpsState`) makes, and nothing else.
 *
 * Pre-fix rows carry `captureFulfillmentState: "refunded"` (the producer wrote
 * it itself) together with an open `ump_gate_<payment>` case and/or a
 * `captureStall` counter. The recovery sweep only scans the recoverable lanes,
 * so those rows are never revisited. `scripts/backfill/retireRefundedCaptureOps.ts`
 * performs the same retirement once, with a receipt and a rollback.
 *
 * W11 hardening: the page snapshot is only a candidate list. Both writes are
 * re-decided inside ONE transaction against fresh reads, and the receipt is a
 * journal persisted BEFORE each transaction. The fake datastore below supports
 * `runTransaction`, and the `beforeTransaction` hook plays a concurrent writer
 * committing between the plan and the transaction.
 *
 * The module is imported directly (its CLI is behind `require.main`), with
 * `firebase-admin/firestore` stubbed so nothing touches a project.
 */
vi.mock("firebase-admin/firestore", () => ({
  FieldPath: { documentId: () => "__name__" },
  // The rollback deletes fields that were absent before the apply.
  FieldValue: { delete: () => "__FIELD_DELETE__" },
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

interface FakeOptions {
  /** Runs just BEFORE the transaction callback reads: a concurrent commit. */
  beforeTransaction?: (index: number, docs: Map<string, any>) => void;
  /** Throw instead of running the callback (a crash / aborted transaction). */
  failTransaction?: (index: number) => boolean;
}

/**
 * Minimal Firestore double: paged collection query, doc refs, and
 * `runTransaction` whose reads see the CURRENT map (so a hook can simulate a
 * writer committing between the plan and the transaction).
 */
function makeFakeDb(initial: Array<[string, any]>, options: FakeOptions = {}) {
  const docs = new Map<string, any>(initial.map(([p, d]) => [p, structuredClone(d)]));
  const writes: Array<{ path: string; data: any }> = [];
  let txCount = 0;

  // FieldValue.delete() arrives as a sentinel: remove the key, like Firestore.
  const applyPatch = (target: any, data: any) => {
    const base = { ...(target || {}) };
    for (const [k, v] of Object.entries(data || {})) {
      if (v === "__FIELD_DELETE__") delete base[k];
      else base[k] = v;
    }
    return base;
  };

  const docRef = (collection: string, id: string) => {
    const docPath = `${collection}/${id}`;
    return {
      id,
      path: docPath,
      get: async () => ({
        exists: docs.has(docPath),
        data: () => docs.get(docPath),
      }),
      set: async (data: any) => {
        writes.push({ path: docPath, data });
        docs.set(docPath, applyPatch(docs.get(docPath), data));
      },
    };
  };

  const db: any = {
    collection: (name: string) => {
      const query: any = {
        where: () => query,
        orderBy: () => query,
        limit: () => query,
        startAfter: () => query,
        doc: (id: string) => docRef(name, id),
        get: async () => ({
          docs: [...docs.entries()]
            .filter(([p]) => p.startsWith(`${name}/`))
            .map(([p, data]) => ({ id: p.slice(name.length + 1), data: () => data })),
        }),
      };
      return query;
    },
    runTransaction: async (fn: any) => {
      const index = txCount++;
      options.beforeTransaction?.(index, docs);
      if (options.failTransaction?.(index)) {
        throw new Error(`fake transaction ${index} aborted`);
      }
      const tx = {
        get: async (ref: any) => ref.get(),
        set: (ref: any, data: any) => {
          writes.push({ path: ref.path, data });
          docs.set(ref.path, applyPatch(docs.get(ref.path), data));
        },
      };
      return fn(tx);
    },
  };

  return { db, docs, writes };
}

const tmpDirs: string[] = [];
function tempReceiptPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "capture-ops-backfill-"));
  tmpDirs.push(dir);
  return path.join(dir, "receipt.json");
}
afterEach(() => {
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop() as string, { recursive: true, force: true });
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

describe("retireRefundedCaptureOps backfill — transactional run + journal rollback", () => {
  it("dry-run writes nothing and an apply writes exactly the planned fields", async () => {
    const receiptPath = tempReceiptPath();
    const { db, docs, writes } = makeFakeDb([
      ["orders/ord_1", refundedOrder()],
      ["unmatched_payments/ump_gate_pay_1", openCase()],
    ]);

    const planRun = await runBackfill(db, { apply: false, receiptPath });
    expect(planRun.scanned).toBe(1);
    expect(planRun.receipt).toHaveLength(1);
    // W13-R6-F2: a plan entry is explicitly marked as never written, so a
    // saved plan receipt can never be mistaken for a legacy applied one.
    expect(planRun.receipt[0].status).toBe("skipped");
    expect(planRun.ordersWritten).toBe(0);
    expect(planRun.casesWritten).toBe(0);
    expect(writes).toHaveLength(0);
    // A dry run never creates the rollback source.
    expect(fs.existsSync(receiptPath)).toBe(false);

    const applied = await runBackfill(db, { apply: true, receiptPath });
    expect(applied.ordersWritten).toBe(1);
    expect(applied.casesWritten).toBe(1);
    expect(applied.receipt[0].status).toBe("applied");
    expect(writes.map((w) => w.path).sort()).toEqual([
      "orders/ord_1",
      "unmatched_payments/ump_gate_pay_1",
    ]);
    // Never a money/lifecycle field.
    expect(Object.keys(writes.find((w) => w.path === "orders/ord_1")?.data || {})).toEqual([
      "captureStall",
    ]);
    expect(docs.get("orders/ord_1").captureStall).toBeNull();
    expect(docs.get("unmatched_payments/ump_gate_pay_1").status).toBe("refunded_externally");

    // The persisted journal is the rollback source.
    const journal = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
    expect(journal.receipt).toHaveLength(1);
    expect(journal.receipt[0].status).toBe("applied");

    // Rollback restores ONLY what the receipt recorded.
    const reverted = await rollbackBackfill(db, journal.receipt);
    expect(reverted).toBe(1);
    expect(docs.get("orders/ord_1").captureStall).toMatchObject({ failedAttempts: 2 });
    expect(docs.get("unmatched_payments/ump_gate_pay_1").status).toBe("needs_review");
  });

  it("preserves a DELIVERED alert when applying", async () => {
    const delivered = { state: "delivered", deliveredAtMs: 42, attempts: 3 };
    const { db, docs } = makeFakeDb([
      ["orders/ord_1", refundedOrder()],
      ["unmatched_payments/ump_gate_pay_1", openCase({ alertDelivery: delivered })],
    ]);
    const result = await runBackfill(db, { apply: true, receiptPath: tempReceiptPath() });

    expect(result.casesWritten).toBe(1);
    expect(docs.get("unmatched_payments/ump_gate_pay_1").status).toBe("refunded_externally");
    expect(docs.get("unmatched_payments/ump_gate_pay_1").alertDelivery).toEqual(delivered);
  });

  it("writes the journal entry BEFORE the transaction runs", async () => {
    const receiptPath = tempReceiptPath();
    let journalAtTx: any = null;
    const { db } = makeFakeDb(
      [
        ["orders/ord_1", refundedOrder()],
        ["unmatched_payments/ump_gate_pay_1", openCase()],
      ],
      {
        beforeTransaction: () => {
          journalAtTx = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
        },
      }
    );

    await runBackfill(db, { apply: true, receiptPath });

    expect(journalAtTx.receipt).toHaveLength(1);
    expect(journalAtTx.receipt[0].status).toBe("pending");
    expect(journalAtTx.receipt[0].orderBefore.captureStall).toMatchObject({ failedAttempts: 2 });
  });

  it("a case settled between plan and transaction is never overwritten", async () => {
    const { db, docs, writes } = makeFakeDb(
      [
        ["orders/ord_1", refundedOrder()],
        ["unmatched_payments/ump_gate_pay_1", openCase()],
      ],
      {
        beforeTransaction: (_index, current) => {
          current.set("unmatched_payments/ump_gate_pay_1", {
            ...current.get("unmatched_payments/ump_gate_pay_1"),
            status: "resolved",
            staffAction: "refunded_by_staff",
          });
        },
      }
    );

    const result = await runBackfill(db, { apply: true, receiptPath: tempReceiptPath() });

    expect(writes).toHaveLength(0);
    expect(result.ordersWritten).toBe(0);
    expect(result.casesWritten).toBe(0);
    expect(result.skipped.changed_midflight).toBe(1);
    expect(result.receipt[0].status).toBe("skipped");
    expect(docs.get("unmatched_payments/ump_gate_pay_1").status).toBe("resolved");

    // A skipped entry is not "restored" over the staff verdict.
    const reverted = await rollbackBackfill(db, result.receipt);
    expect(reverted).toBe(0);
    expect(docs.get("unmatched_payments/ump_gate_pay_1").status).toBe("resolved");
  });

  it("a newer captureStall dropped mid-flight survives", async () => {
    const newerStall = {
      paymentId: "pay_1",
      failedAttempts: 5,
      firstFailureAtMs: 99,
      lastFailureAtMs: 100,
    };
    const { db, docs, writes } = makeFakeDb(
      [
        ["orders/ord_1", refundedOrder()],
        ["unmatched_payments/ump_gate_pay_1", openCase()],
      ],
      {
        beforeTransaction: (_index, current) => {
          current.set("orders/ord_1", {
            ...current.get("orders/ord_1"),
            captureStall: newerStall,
          });
        },
      }
    );

    const result = await runBackfill(db, { apply: true, receiptPath: tempReceiptPath() });

    expect(writes).toHaveLength(0);
    expect(result.skipped.changed_midflight).toBe(1);
    expect(docs.get("orders/ord_1").captureStall).toEqual(newerStall);
    expect(docs.get("unmatched_payments/ump_gate_pay_1").status).toBe("needs_review");
  });

  it("a gate that moved on mid-flight is skipped untouched", async () => {
    const { db, docs, writes } = makeFakeDb(
      [
        ["orders/ord_1", refundedOrder()],
        ["unmatched_payments/ump_gate_pay_1", openCase()],
      ],
      {
        beforeTransaction: (_index, current) => {
          current.set("orders/ord_1", {
            ...current.get("orders/ord_1"),
            captureFulfillment: { state: "refund_pending", paymentId: "pay_1" },
          });
        },
      }
    );

    const result = await runBackfill(db, { apply: true, receiptPath: tempReceiptPath() });

    expect(writes).toHaveLength(0);
    expect(result.skipped.changed_midflight).toBe(1);
    expect(docs.get("orders/ord_1").captureStall).toMatchObject({ failedAttempts: 2 });
  });

  it("a crash after the first commit leaves every entry rollback-able", async () => {
    const receiptPath = tempReceiptPath();
    const { db, docs } = makeFakeDb(
      [
        ["orders/ord_1", refundedOrder()],
        ["unmatched_payments/ump_gate_pay_1", openCase()],
        [
          "orders/ord_2",
          refundedOrder({
            id: "ord_2",
            captureFulfillment: { state: "refunded", paymentId: "pay_2" },
            captureStall: { paymentId: "pay_2", failedAttempts: 3, firstFailureAtMs: 7 },
          }),
        ],
        [
          "unmatched_payments/ump_gate_pay_2",
          openCase({ orderId: "ord_2", razorpayPaymentId: "pay_2" }),
        ],
      ],
      { failTransaction: (index) => index === 1 }
    );

    const result = await runBackfill(db, { apply: true, receiptPath });

    expect(result.ordersWritten).toBe(1);
    expect(result.casesWritten).toBe(1);
    expect(result.skipped.transaction_failed).toBe(1);

    // The second entry was journalled BEFORE its transaction crashed.
    const journal = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
    expect(journal.receipt.map((e: any) => [e.orderId, e.status])).toEqual([
      ["ord_1", "applied"],
      ["ord_2", "pending"],
    ]);
    // First commit landed, the crashed one did not.
    expect(docs.get("orders/ord_1").captureStall).toBeNull();
    expect(docs.get("orders/ord_2").captureStall).toMatchObject({ failedAttempts: 3 });

    // Rollback restores the applied entry; the pending one is checked against
    // the live docs (its transaction never committed, so there is nothing to
    // undo) instead of being blindly re-applied.
    const reverted = await rollbackBackfill(db, journal.receipt);
    expect(reverted).toBe(1);
    expect(docs.get("orders/ord_1").captureStall).toMatchObject({ failedAttempts: 2 });
    expect(docs.get("unmatched_payments/ump_gate_pay_1").status).toBe("needs_review");
  });

  it("refuses an apply without a receipt path (no unreceiptable writes)", async () => {
    const { db, writes } = makeFakeDb([
      ["orders/ord_1", refundedOrder()],
      ["unmatched_payments/ump_gate_pay_1", openCase()],
    ]);
    await expect(runBackfill(db, { apply: true })).rejects.toThrow(/receiptPath/);
    expect(writes).toHaveLength(0);
  });

  it("rolls back only the halves the run actually wrote", async () => {
    // The stall is already gone: only the case half is planned and written.
    const { db, docs, writes } = makeFakeDb([
      ["orders/ord_1", refundedOrder({ captureStall: null })],
      ["unmatched_payments/ump_gate_pay_1", openCase()],
    ]);
    const applied = await runBackfill(db, { apply: true, receiptPath: tempReceiptPath() });
    expect(applied.ordersWritten).toBe(0);
    expect(applied.casesWritten).toBe(1);
    expect(applied.receipt[0].orderWritten).toBe(false);

    // A stall dropped AFTER the run belongs to its writer, not to our rollback.
    const newerStall = { paymentId: "pay_1", failedAttempts: 9, firstFailureAtMs: 50 };
    docs.set("orders/ord_1", { ...docs.get("orders/ord_1"), captureStall: newerStall });
    writes.length = 0;

    await rollbackBackfill(db, applied.receipt);
    expect(writes.map((w) => w.path)).toEqual(["unmatched_payments/ump_gate_pay_1"]);
    expect(docs.get("orders/ord_1").captureStall).toEqual(newerStall);
    expect(docs.get("unmatched_payments/ump_gate_pay_1").status).toBe("needs_review");
  });

  it("a newer captureStall written after the apply survives rollback", async () => {
    const { db, docs } = makeFakeDb([
      ["orders/ord_1", refundedOrder()],
      ["unmatched_payments/ump_gate_pay_1", openCase()],
    ]);
    const applied = await runBackfill(db, { apply: true, receiptPath: tempReceiptPath() });

    const newerStall = { paymentId: "pay_1", failedAttempts: 9, firstFailureAtMs: 50 };
    docs.set("orders/ord_1", { ...docs.get("orders/ord_1"), captureStall: newerStall });

    // Only the untouched case half is restored.
    const reverted = await rollbackBackfill(db, applied.receipt);
    expect(reverted).toBe(1);
    expect(docs.get("orders/ord_1").captureStall).toEqual(newerStall);
    expect(docs.get("unmatched_payments/ump_gate_pay_1").status).toBe("needs_review");
  });

  it("a case a human settled after the apply survives rollback", async () => {
    const { db, docs } = makeFakeDb([
      ["orders/ord_1", refundedOrder()],
      ["unmatched_payments/ump_gate_pay_1", openCase()],
    ]);
    const applied = await runBackfill(db, { apply: true, receiptPath: tempReceiptPath() });

    docs.set("unmatched_payments/ump_gate_pay_1", {
      ...docs.get("unmatched_payments/ump_gate_pay_1"),
      status: "resolved",
      staffAction: "refunded_by_staff",
    });

    // The staff verdict is not ours: only the order half is restored.
    const reverted = await rollbackBackfill(db, applied.receipt);
    expect(reverted).toBe(1);
    expect(docs.get("unmatched_payments/ump_gate_pay_1").status).toBe("resolved");
    expect(docs.get("unmatched_payments/ump_gate_pay_1").staffAction).toBe("refunded_by_staff");
    expect(docs.get("orders/ord_1").captureStall).toMatchObject({ failedAttempts: 2 });
  });

  it("a case deleted after the apply is not recreated by rollback", async () => {
    const { db, docs } = makeFakeDb([
      ["orders/ord_1", refundedOrder()],
      ["unmatched_payments/ump_gate_pay_1", openCase()],
    ]);
    const applied = await runBackfill(db, { apply: true, receiptPath: tempReceiptPath() });

    docs.delete("unmatched_payments/ump_gate_pay_1");

    const reverted = await rollbackBackfill(db, applied.receipt);
    expect(reverted).toBe(1);
    expect(docs.has("unmatched_payments/ump_gate_pay_1")).toBe(false);
    expect(docs.get("orders/ord_1").captureStall).toMatchObject({ failedAttempts: 2 });
  });

  it("a legacy receipt (no status or after values) still rolls an untouched pair back", async () => {
    const beforeStall = { paymentId: "pay_1", failedAttempts: 2, firstFailureAtMs: 1 };
    const beforeCase = {
      status: "needs_review",
      refundedExternallyAtMs: null,
      staffAction: null,
      alertDelivery: { state: "pending", attempts: 1 },
    };
    const { db, docs } = makeFakeDb([
      ["orders/ord_1", refundedOrder({ captureStall: null })],
      [
        "unmatched_payments/ump_gate_pay_1",
        openCase({
          status: "refunded_externally",
          staffAction: "refund_already_issued_do_not_confirm",
          refundedExternallyAtMs: 123,
          alertDelivery: { state: "superseded", lastError: "refunded_externally", attempts: 1 },
        }),
      ],
    ]);

    const reverted = await rollbackBackfill(db, [
      {
        orderId: "ord_1",
        paymentId: "pay_1",
        caseId: "ump_gate_pay_1",
        orderBefore: { captureStall: beforeStall },
        caseBefore: beforeCase,
      },
    ]);

    expect(reverted).toBe(1);
    expect(docs.get("orders/ord_1").captureStall).toEqual(beforeStall);
    const caseDoc = docs.get("unmatched_payments/ump_gate_pay_1");
    expect(caseDoc.status).toBe("needs_review");
    expect(caseDoc.alertDelivery).toEqual({ state: "pending", attempts: 1 });
    // Fields that were absent before are deleted, not written as null.
    expect("refundedExternallyAtMs" in caseDoc).toBe(false);
    expect("staffAction" in caseDoc).toBe(false);
  });

  it("a saved PLAN receipt rolls back with zero writes (never stale before-values)", async () => {
    const { db, docs, writes } = makeFakeDb([
      ["orders/ord_1", refundedOrder()],
      ["unmatched_payments/ump_gate_pay_1", openCase()],
    ]);
    const planRun = await runBackfill(db, { apply: false });
    expect(planRun.receipt).toHaveLength(1);
    expect(planRun.receipt[0].status).toBe("skipped");
    expect(writes).toHaveLength(0);

    // A later writer cleared the stall after the plan was saved: the plan's
    // BEFORE value is stale and must never be resurrected.
    docs.set("orders/ord_1", { ...docs.get("orders/ord_1"), captureStall: null });

    const reverted = await rollbackBackfill(db, planRun.receipt);

    expect(reverted).toBe(0);
    expect(writes).toHaveLength(0);
    expect(docs.get("orders/ord_1").captureStall).toBeNull();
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
