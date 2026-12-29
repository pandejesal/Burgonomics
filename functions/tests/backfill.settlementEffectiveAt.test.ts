import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/** Staging backfill plan: no guessed months, receipts, rollback, safe exclusions. */
const { savedDocs, mockDb, deleteSentinel, txState } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const deleteSentinel = "FIELD_DELETED";
  // Lets a test commit a concurrent settlement write between the page read and
  // the backfill transaction's fresh read, or abort a transaction (a crash).
  const txState: {
    beforeTx?: () => void;
    failTransaction?: (index: number) => boolean;
    txCount?: number;
  } = {};
  const FieldValue = {
    serverTimestamp: () => "TS",
    increment: (n: number) => ({ __inc: n }),
    delete: () => deleteSentinel,
  };
  const docRef = (col: string, id: string): any => ({
    id,
    path: `${col}/${id}`,
    get: async () => ({
      id,
      exists: Object.prototype.hasOwnProperty.call(savedDocs, `${col}/${id}`),
      data: () => savedDocs[`${col}/${id}`],
      ref: docRef(col, id),
    }),
    set: async (data: any, opts?: any) => {
      const p = `${col}/${id}`;
      const base = opts?.merge && savedDocs[p] ? { ...savedDocs[p] } : {};
      for (const [k, v] of Object.entries(data || {})) {
        if (v === deleteSentinel) delete base[k];
        else base[k] = v;
      }
      savedDocs[p] = base;
    },
  });
  const query = (col: string, filters: any[] = [], limit = Infinity, after?: string): any => ({
    where: (f: string, op: string, v: any) => query(col, [...filters, { f, op, v }], limit, after),
    orderBy: () => query(col, filters, limit, after),
    limit: (n: number) => query(col, filters, n, after),
    startAfter: (d: any) => query(col, filters, limit, String(d?.id ?? d)),
    get: async () => {
      let ids = Object.keys(savedDocs)
        .filter((p) => p.startsWith(`${col}/`))
        .map((p) => p.slice(col.length + 1))
        .filter((id) => !after || id > after)
        .sort();
      const docs = ids.slice(0, limit === Infinity ? undefined : limit).map((id) => ({
        id,
        ref: docRef(col, id),
        data: () => savedDocs[`${col}/${id}`],
      }));
      return { empty: docs.length === 0, docs };
    },
  });
  const mockDb: any = {
    collection: (col: string) => ({ ...query(col), doc: (id: string) => docRef(col, id) }),
    runTransaction: async (fn: any) => {
      const index = txState.txCount ?? 0;
      txState.txCount = index + 1;
      txState.beforeTx?.();
      if (txState.failTransaction?.(index)) {
        throw new Error(`fake transaction ${index} aborted`);
      }
      return fn({ get: (r: any) => r.get(), set: (r: any, d: any, o?: any) => r.set(d, o) });
    },
  };
  return { savedDocs, mockDb, deleteSentinel, FieldValue, txState };
});

vi.mock("firebase-admin", () => {
  const fn: any = vi.fn(() => mockDb);
  fn.FieldValue = { serverTimestamp: () => "TS", increment: (n: number) => ({ __inc: n }), delete: () => deleteSentinel };
  fn.FieldPath = { documentId: () => "__name__" };
  return {
    default: {
      firestore: fn,
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
      auth: vi.fn(() => ({})),
      messaging: vi.fn(() => ({})),
    },
    firestore: fn,
    initializeApp: vi.fn(),
    apps: [{ name: "mock" }],
    auth: vi.fn(() => ({})),
    messaging: vi.fn(() => ({})),
  };
});

// The source now imports the modular subpath entrypoints, so project the
// legacy root-namespace double above onto each of them.
// See tests/helpers/firebaseAdminMock.ts for the pass-through rules.
async function __adminModules() {
  const { moduleMocks } = await import("./helpers/firebaseAdminMock");
  return moduleMocks(await import("firebase-admin"));
}
vi.mock("firebase-admin/app", async () => (await __adminModules()).app);
vi.mock("firebase-admin/firestore", async () => (await __adminModules()).firestore);
vi.mock("firebase-admin/auth", async () => (await __adminModules()).auth);
vi.mock("firebase-admin/messaging", async () => (await __adminModules()).messaging);
vi.mock("firebase-admin/storage", async () => (await __adminModules()).storage);
vi.mock("firebase-admin/app-check", async () => (await __adminModules()).appCheck);

beforeEach(() => {
  for (const k of Object.keys(savedDocs)) delete savedDocs[k];
  txState.beforeTx = undefined;
  txState.failTransaction = undefined;
  txState.txCount = 0;
});

const tmpDirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "settlement-backfill-"));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop() as string, { recursive: true, force: true });
});

async function mod() {
  return await import("../../scripts/backfill/settlementEffectiveAt");
}

/**
 * Operational-safety update: dry-run is now the default for `runBackfill` (even
 * when a receipt path is supplied), and apply refuses without a receipt path.
 * Tests that exercise the write/rollback path therefore pass `{ apply: true, receiptPath }`
 * explicitly; tests for the default/receipt guard live below and in
 * `backfill.operational-safety.test.ts`.
 */
function applyRun(receiptPath = path.join(tempDir(), "receipt.json")) {
  return { apply: true as const, receiptPath };
}

describe("settlementEffectiveAt backfill", () => {
  it("online with no capture gets no numeric key and is unresolved", async () => {
    const m = await mod();
    const plan = m.planSettlementPatch({
      paymentChannel: "razorpay",
      payment: { capturedAmountPaise: 50000 },
      createdAt: "2026-11-20T10:00:00.000Z",
    });
    expect(plan.skip).toBeUndefined();
    expect(plan.patch.settlementEffectiveAtMs).toBeUndefined();
    expect(plan.patch.settlementCaptureState).toBe("unknown");
    expect(plan.patch.settlementCaptureUnresolved).toBe(true);
  });

  it("an online legacy row never gets a guessed backfill month", async () => {
    const m = await mod();
    // Razorpay never sends captured_at; no signed event is available to a
    // Firestore-only backfill, so no numeric key may be invented.
    const plan = m.planSettlementPatch({
      paymentChannel: "razorpay",
      payment: { capturedAmountPaise: 50000, gatewayCreatedAtMs: 1763642400000 },
      createdAt: "2026-11-20T10:00:00.000Z",
    });
    expect(plan.patch.settlementEffectiveAtMs).toBeUndefined();
    expect(plan.patch.settlementCaptureState).toBe("unknown");
    expect(plan.patch.settlementCaptureUnresolved).toBe(true);
  });

  it("cash uses the live cash-collection semantics, never unresolved", async () => {
    const m = await mod();
    const plan = m.planSettlementPatch({
      paymentChannel: "cash",
      createdAt: "2026-11-20T10:00:00.000Z",
    });
    expect(plan.patch.settlementEffectiveAtMs).toBe(Date.parse("2026-11-20T10:00:00.000Z"));
    expect(plan.patch.settlementCaptureState).toBe("confirmed");
    expect(plan.patch.settlementCaptureUnresolved).toBe(false);
  });

  it("stamps completed cash at the recorded HAND-OVER instant, not placement (W3-R5-F2)", async () => {
    const m = await mod();
    // Placed 30 Nov, handed over 1 Dec: the money belongs to December.
    const handoverMs = Date.parse("2026-12-01T02:00:00.000Z");
    const plan = m.planSettlementPatch({
      paymentChannel: "cash",
      status: { code: "DELIVERED" },
      createdAt: "2026-11-30T20:00:00.000Z",
      cashCollectedAtMs: handoverMs,
    });
    expect(plan.patch.settlementEffectiveAtMs).toBe(handoverMs);
    expect(plan.patch.settlementCaptureState).toBe("confirmed");
    expect(plan.patch.settlementCaptureUnresolved).toBe(false);
  });

  it("prefers a Firestore-Timestamp cashCompletedAtMs over createdAt", async () => {
    const m = await mod();
    const handoverMs = Date.parse("2026-12-02T05:30:00.000Z");
    const plan = m.planSettlementPatch({
      paymentChannel: "cash",
      status: { code: "COMPLETED" },
      createdAt: "2026-11-29T10:00:00.000Z",
      cashCompletedAtMs: { toMillis: () => handoverMs },
    });
    expect(plan.patch.settlementEffectiveAtMs).toBe(handoverMs);
    expect(plan.patch.settlementCaptureUnresolved).toBe(false);
  });

  it("leaves a completed cash row with no readable hand-over instant unresolved", async () => {
    const m = await mod();
    const plan = m.planSettlementPatch({
      paymentChannel: "cash",
      status: { code: "COMPLETED" },
      createdAt: "2026-11-30T20:00:00.000Z",
    });
    // Guessing the placement month here is exactly the bug: never stamp it.
    expect(plan.patch.settlementEffectiveAtMs).toBeUndefined();
    expect(plan.patch.settlementCaptureState).toBe("unknown");
    expect(plan.patch.settlementCaptureUnresolved).toBe(true);
  });

  it("re-running writes zero documents", async () => {
    const m = await mod();
    savedDocs["orders/a"] = { paymentChannel: "cash", createdAt: "2026-11-20T10:00:00.000Z" };
    const first = await m.runBackfill(mockDb, applyRun());
    expect(first.written).toBe(1);
    const second = await m.runBackfill(mockDb, applyRun());
    expect(second.written).toBe(0);
  });

  it("rollback removes exactly the written settlement fields", async () => {
    const m = await mod();
    savedDocs["orders/b"] = { paymentChannel: "razorpay", payment: { capturedAmountPaise: 50000 } };
    const result = await m.runBackfill(mockDb, applyRun());
    expect(result.written).toBe(1);
    expect(savedDocs["orders/b"].settlementCaptureUnresolved).toBe(true);
    await m.rollbackBackfill(mockDb, result.receipt);
    expect(savedDocs["orders/b"].settlementCaptureUnresolved).toBeUndefined();
    expect(savedDocs["orders/b"].settlementCaptureState).toBeUndefined();
    expect(savedDocs["orders/b"].settlementEffectiveAtMs).toBeUndefined();
    expect(savedDocs["orders/b"].payment.capturedAmountPaise).toBe(50000);
  });

  it("rollback restores pre-existing settlement values and deletes only what was absent", async () => {
    const m = await mod();
    savedDocs["orders/d"] = {
      paymentChannel: "razorpay",
      payment: { capturedAmountPaise: 50000 },
      settlementCaptureState: "legacy_confirmed",
    };
    const result = await m.runBackfill(mockDb, applyRun());
    expect(result.written).toBe(1);
    expect(savedDocs["orders/d"].settlementCaptureState).toBe("unknown");
    expect(savedDocs["orders/d"].settlementCaptureUnresolved).toBe(true);

    await m.rollbackBackfill(mockDb, result.receipt);

    expect(savedDocs["orders/d"].settlementCaptureState).toBe("legacy_confirmed");
    expect("settlementEffectiveAtMs" in savedDocs["orders/d"]).toBe(false);
    expect("settlementCaptureUnresolved" in savedDocs["orders/d"]).toBe(false);
  });

  it("a concurrent settlement write between the page read and the transaction is not clobbered", async () => {
    const m = await mod();
    savedDocs["orders/e"] = {
      paymentChannel: "cash",
      createdAt: "2026-11-20T10:00:00.000Z",
    };
    txState.beforeTx = () => {
      savedDocs["orders/e"] = {
        ...savedDocs["orders/e"],
        settlementEffectiveAtMs: 1_760_000_000_000,
        settlementCaptureState: "confirmed",
        settlementCaptureUnresolved: false,
      };
    };

    const result = await m.runBackfill(mockDb, applyRun());

    expect(result.written).toBe(0);
    // With a receipt path (now mandatory for apply), the pre-transaction journal
    // entry exists but is marked `skipped` because the fresh tx read saw the
    // concurrent settlement stamp — rollback therefore restores nothing.
    expect(result.receipt.every((entry) => entry.status === "skipped")).toBe(true);
    expect(result.receipt.filter((entry) => entry.status !== "skipped")).toHaveLength(0);
    expect(savedDocs["orders/e"].settlementEffectiveAtMs).toBe(1_760_000_000_000);
    expect(savedDocs["orders/e"].settlementCaptureState).toBe("confirmed");
    expect(savedDocs["orders/e"].settlementCaptureUnresolved).toBe(false);
  });

  it("rollback leaves a document a later settlement write touched", async () => {
    const m = await mod();
    savedDocs["orders/f"] = {
      paymentChannel: "cash",
      createdAt: "2026-11-20T10:00:00.000Z",
    };
    const result = await m.runBackfill(mockDb, applyRun());
    expect(result.written).toBe(1);

    savedDocs["orders/f"] = {
      ...savedDocs["orders/f"],
      settlementEffectiveAtMs: 1_760_000_111_000,
      settlementCaptureState: "confirmed",
      settlementCaptureUnresolved: false,
    };

    const reverted = await m.rollbackBackfill(mockDb, result.receipt);

    expect(reverted).toBe(0);
    expect(savedDocs["orders/f"].settlementEffectiveAtMs).toBe(1_760_000_111_000);
    expect(savedDocs["orders/f"].settlementCaptureState).toBe("confirmed");
  });

  it("a row deleted between the page read and the transaction is not recreated", async () => {
    const m = await mod();
    savedDocs["orders/h"] = {
      paymentChannel: "cash",
      createdAt: "2026-11-20T10:00:00.000Z",
    };
    txState.beforeTx = () => {
      delete savedDocs["orders/h"];
    };

    const result = await m.runBackfill(mockDb, applyRun());

    expect(result.written).toBe(0);
    expect(savedDocs["orders/h"]).toBeUndefined();
  });

  it("rollback never recreates a deleted order", async () => {
    const m = await mod();
    savedDocs["orders/g"] = {
      paymentChannel: "cash",
      createdAt: "2026-11-20T10:00:00.000Z",
    };
    const result = await m.runBackfill(mockDb, applyRun());
    delete savedDocs["orders/g"];

    const reverted = await m.rollbackBackfill(mockDb, result.receipt);

    expect(reverted).toBe(0);
    expect(savedDocs["orders/g"]).toBeUndefined();
  });

  it("journals each entry before its transaction so a crash mid-apply stays rollback-able", async () => {
    const m = await mod();
    const dir = tempDir();
    const receiptPath = path.join(dir, "receipt.json");
    savedDocs["orders/j1"] = {
      paymentChannel: "cash",
      createdAt: "2026-11-20T10:00:00.000Z",
    };
    savedDocs["orders/j2"] = {
      paymentChannel: "cash",
      createdAt: "2026-11-21T10:00:00.000Z",
    };
    // The first transaction commits, the second one crashes the run.
    txState.failTransaction = (index) => index === 1;

    await expect(m.runBackfill(mockDb, { apply: true, receiptPath })).rejects.toThrow(/fake transaction 1 aborted/);

    // The receipt is on disk BEFORE the crash outcome is known: the committed
    // first write is already recorded, and the crashed second attempt is
    // pending (it may or may not have committed).
    const journal = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
    expect(journal.receipt.map((e: any) => [e.id, e.status])).toEqual([
      ["j1", "applied"],
      ["j2", "pending"],
    ]);
    expect(savedDocs["orders/j1"].settlementEffectiveAtMs).toBe(
      Date.parse("2026-11-20T10:00:00.000Z")
    );

    txState.failTransaction = undefined;
    const reverted = await m.rollbackBackfill(mockDb, journal.receipt);

    // Only the committed entry is restored; the pending one never committed,
    // so its live values do not match the planned after-values.
    expect(reverted).toBe(1);
    expect(savedDocs["orders/j1"].settlementEffectiveAtMs).toBeUndefined();
    expect(savedDocs["orders/j1"].settlementCaptureState).toBeUndefined();
    expect(savedDocs["orders/j2"].settlementEffectiveAtMs).toBeUndefined();
  });

  it("defaults to a read-only plan (zero writes, no receipt file) and refuses an unreceipted apply", async () => {
    const m = await mod();
    const dir = tempDir();
    savedDocs["orders/p1"] = {
      paymentChannel: "cash",
      createdAt: "2026-11-20T10:00:00.000Z",
    };

    // Default runBackfill(db) is now a dry run (previously it wrote immediately).
    const result = await m.runBackfill(mockDb);
    expect(result.mode).toBe("plan");
    expect(result.written).toBe(0);
    expect(result.planned).toBe(1);
    expect(result.receipt).toHaveLength(1);
    // Plan entries are marked `skipped` so they can never be rolled back as writes.
    expect(result.receipt[0].status).toBe("skipped");
    expect(savedDocs["orders/p1"].settlementEffectiveAtMs).toBeUndefined();
    expect(fs.readdirSync(dir)).toEqual([]);

    // Even passing a receipt path alone never implies apply.
    const receiptPath = path.join(dir, "receipt.json");
    const pathOnly = await m.runBackfill(mockDb, receiptPath);
    expect(pathOnly.written).toBe(0);
    expect(savedDocs["orders/p1"].settlementEffectiveAtMs).toBeUndefined();
    expect(fs.existsSync(receiptPath)).toBe(false);

    // Apply without a receipt path (or with a blank one) is refused with 0 writes.
    await expect(m.runBackfill(mockDb, { apply: true })).rejects.toThrow(/receiptPath/);
    await expect(m.runBackfill(mockDb, { apply: true, receiptPath: "   " })).rejects.toThrow(/receiptPath/);
    expect(savedDocs["orders/p1"].settlementEffectiveAtMs).toBeUndefined();

    // Clean apply with a receipt path writes and records applied journal entries.
    const applied = await m.runBackfill(mockDb, { apply: true, receiptPath });
    expect(applied.mode).toBe("apply");
    expect(applied.written).toBe(1);
    expect(fs.existsSync(receiptPath)).toBe(true);
    expect(savedDocs["orders/p1"].settlementEffectiveAtMs).toBe(Date.parse("2026-11-20T10:00:00.000Z"));
  });

  it("cancelled razorpay rows are excluded because refund reconcile can act on them", async () => {
    const m = await mod();
    const order = {
      paymentChannel: "razorpay",
      status: { code: "CANCELLED" },
      payment: { razorpayPaymentId: "pay_x", capturedAmountPaise: 50000 },
      createdAt: "2026-11-20T10:00:00.000Z",
    };
    savedDocs["orders/c"] = { ...order };
    const result = await m.runBackfill(mockDb);
    expect(result.written).toBe(0);
    expect(result.excluded).toContain("orders/c");
    expect(savedDocs["orders/c"].settlementEffectiveAtMs).toBeUndefined();

    // Prove the exclusion is required: a settlement-only update still reaches
    // the cancelled-paid refund obligation, which creates a refund review row.
    const { ensureCancelledPaidRefundObligation } = await import(
      "../../src/modules/orders/cancelRefundObligation"
    );
    const after = { ...order, settlementCaptureState: "confirmed" };
    const outcome = await ensureCancelledPaidRefundObligation({ orderId: "c", after, db: mockDb });
    expect(outcome.reason).not.toBe("not_cancelled");
    expect(savedDocs["refunds/refund_cancel_c"]).toBeTruthy();
  });
});
