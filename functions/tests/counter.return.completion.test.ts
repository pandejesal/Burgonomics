/**
 * Counter-UPI till-return completion.
 *
 * A staff return closes a PENDING counter review row with NO gateway call/id,
 * records the shared order receipts (`refundedTotalPaise`,
 * `refundLedger[refundId]`) that `refundedPaiseOf` and `completedAccounted`
 * read, and leaves the same deterministic row reopenable for a remainder.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const h = vi.hoisted(() => {
  const orders = new Map<string, any>();
  const refunds = new Map<string, any>();
  const audits: any[] = [];
  const snapshots: any[] = [];

  const isDelete = (v: any) =>
    v && typeof v === "object" && v.constructor && v.constructor.name === "DeleteTransform";
  const isPlain = (v: any) =>
    v !== null && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype;
  const apply = (previous: any, patch: any, merge: boolean): any => {
    const next = merge ? { ...(previous || {}) } : {};
    for (const [key, value] of Object.entries(patch)) {
      if (isDelete(value)) delete next[key];
      else if (isPlain(value)) next[key] = apply(merge ? next[key] : {}, value, merge);
      else next[key] = value;
    }
    return next;
  };

  const tx = {
    async get(ref: any) {
      if (ref?.query) {
        const docs = [...refunds.entries()]
          .filter(([, value]) => value.orderId === ref.value)
          .slice(0, ref.cap ?? 10)
          .map(([id, value]) => ({ id, exists: true, data: () => value }));
        return { empty: docs.length === 0, docs, size: docs.length };
      }
      const store = ref.kind === "orders" ? orders : refunds;
      const value = store.get(ref.id);
      return { exists: value !== undefined, data: () => value };
    },
    set(ref: any, data: any, opts?: any) {
      const store = ref.kind === "orders" ? orders : refunds;
      store.set(ref.id, apply(store.get(ref.id) || {}, data, opts?.merge === true));
    },
  };

  const collection = (name: string) => {
    if (name === "admin_audit_logs") {
      return {
        add: async (data: any) => {
          audits.push(data);
          return { id: `audit_${audits.length}` };
        },
      };
    }
    if (name === "refunds") {
      const buildQuery = (value: string, cap: number) => ({
        collection: "refunds",
        query: true,
        value,
        cap,
        where: () => buildQuery(value, cap),
        limit: (n: number) => buildQuery(value, n),
      });
      return {
        doc: (id: string) => ({ kind: "refunds", id }),
        where: (_field: string, _op: string, value: string) => buildQuery(value, 10),
      };
    }
    return { doc: (id: string) => ({ kind: name, id }) };
  };

  const db: any = {
    collection,
    runTransaction: async (fn: any) => fn(tx),
  };
  return { orders, refunds, audits, snapshots, db };
});

vi.mock("../src/core/firebase", () => ({ db: h.db, auth: {}, messaging: {} }));
vi.mock("../src/core/errors", () => ({
  captureErrorSnapshot: vi.fn(async (snapshot: any) => {
    h.snapshots.push(snapshot);
    return "err_test";
  }),
  serviceError: (code: string, message: string, statusCode: number) =>
    Object.assign(new Error(message), { code, statusCode }),
}));

import {
  markCounterUpiReturn,
  counterReturnStateFromHeader,
} from "../src/modules/payments/counterReturn";
import {
  ensureCancelledPaidRefundObligation,
  planCancelRefundObligation,
} from "../src/modules/orders/cancelRefundObligation";
import { markCounterReturnSchema } from "../src/core/validation";

const ORDER_ID = "ord_1";
const REFUND_ID = "refund_cancel_ord_1";
const staff = { uid: "staff_1", email: "staff@outlet", role: "branch_staff", branchIds: ["b1"] };

function seed(overrides: Record<string, any> = {}) {
  h.orders.set(ORDER_ID, {
    branchId: "b1",
    customerId: "cust_walkin",
    status: { code: "CANCELLED", terminal: true },
    paymentMethod: "upi",
    paymentStatus: "completed",
    payment: { method: "upi", status: "completed", refundStatus: "PENDING_APPROVAL" },
    counterUpiCollectedPaise: 10_900,
    receiptEvidence: {
      kind: "counter_upi",
      paise: 10_900,
      stampedAtMs: 1_700_000_000_000,
      by: "server",
    },
    refundObligation: { status: "QUEUED", refundId: REFUND_ID, amountPaise: 10_900 },
  });
  h.refunds.set(REFUND_ID, {
    id: REFUND_ID,
    orderId: ORDER_ID,
    status: "PENDING",
    ownership: "machine",
    channel: "counter_upi",
    settlementMethod: "counter_upi",
    gatewayStatus: "awaiting_counter_return",
    amountPaise: 10_900,
    capturedPaise: 10_900,
    counterUpiEvidence: {
      kind: "counter_upi",
      paise: 10_900,
      stampedAtMs: 1_700_000_000_000,
      by: "server",
    },
    ...overrides,
  });
}

beforeEach(() => {
  h.orders.clear();
  h.refunds.clear();
  h.audits.length = 0;
  h.snapshots.length = 0;
});

describe("POST /refunds/markCounterReturn — service contract", () => {
  it("completes a partial till return and records the shared receipt fields", async () => {
    seed();
    const result = await markCounterUpiReturn({
      refundId: REFUND_ID,
      returnedPaise: 2_500,
      note: "returned at till",
      caller: staff,
    });

    expect(result).toEqual({
      success: true,
      refundId: REFUND_ID,
      orderId: ORDER_ID,
      returnedPaise: 2_500,
      outstandingBeforePaise: 10_900,
      outstandingPaise: 8_400,
      fullyReturned: false,
    });
    expect(h.refunds.get(REFUND_ID)).toMatchObject({
      status: "COMPLETED",
      amountPaise: 2_500,
      returnedPaise: 2_500,
      processedBy: "staff_1",
      note: "returned at till",
      gatewayStatus: "counter_returned",
    });
    expect(h.orders.get(ORDER_ID)).toMatchObject({
      refundedTotalPaise: 2_500,
      refundLedger: { [REFUND_ID]: 2_500 },
    });
    expect(h.orders.get(ORDER_ID).payment.refundStatus).toBe("PENDING_APPROVAL");
    expect(h.audits).toHaveLength(1);
    expect(h.audits[0]).toMatchObject({
      action: "counter_upi_return_completed",
      targetType: "refund",
      targetId: REFUND_ID,
      actorUid: "staff_1",
      metadata: { orderId: ORDER_ID, returnedPaise: 2_500, outstandingPaise: 8_400 },
    });
    expect(h.audits[0].metadata).not.toHaveProperty("note");
  });

  it("stamps REFUNDED only when the whole till amount is returned", async () => {
    seed();
    const result = await markCounterUpiReturn({
      refundId: REFUND_ID,
      returnedPaise: 10_900,
      caller: staff,
    });
    expect(result).toMatchObject({ outstandingPaise: 0, fullyReturned: true });
    expect(h.orders.get(ORDER_ID).payment.refundStatus).toBe("REFUNDED");
    expect(h.orders.get(ORDER_ID).refundObligation).toMatchObject({
      status: "COMPLETED",
      amountPaise: 0,
    });
    expect(h.refunds.get(REFUND_ID).counterReturn).toMatchObject({ fullyReturned: true });
  });

  it("refuses a return larger than the outstanding amount", async () => {
    seed();
    await expect(
      markCounterUpiReturn({ refundId: REFUND_ID, returnedPaise: 10_901, caller: staff })
    ).rejects.toMatchObject({
      code: "COUNTER_RETURN_EXCEEDS_OUTSTANDING",
      statusCode: 422,
    });
    expect(h.refunds.get(REFUND_ID).status).toBe("PENDING");
    expect(h.orders.get(ORDER_ID).refundedTotalPaise).toBeUndefined();
    expect(h.audits).toHaveLength(0);
  });

  it("refuses a gateway row or a non-PENDING row", async () => {
    seed({ paymentId: "pay_live_1" });
    await expect(
      markCounterUpiReturn({ refundId: REFUND_ID, returnedPaise: 100, caller: staff })
    ).rejects.toMatchObject({ code: "COUNTER_RETURN_NOT_COUNTER_UPI", statusCode: 409 });

    seed({ status: "APPROVED" });
    await expect(
      markCounterUpiReturn({ refundId: REFUND_ID, returnedPaise: 100, caller: staff })
    ).rejects.toMatchObject({ code: "COUNTER_RETURN_NOT_PENDING", statusCode: 409 });
    expect(h.orders.get(ORDER_ID).refundedTotalPaise).toBeUndefined();
  });

  it("dedupes an exact state+amount replay; a different amount is a new return", async () => {
    seed();
    const input = { refundId: REFUND_ID, returnedPaise: 2_500, caller: staff };
    const first = await markCounterUpiReturn(input);
    const replay = await markCounterUpiReturn({
      ...input,
      expectedOutstandingPaise: first.outstandingBeforePaise,
    });
    expect(replay).toEqual(first);
    expect(h.orders.get(ORDER_ID).refundedTotalPaise).toBe(2_500);
    expect(h.orders.get(ORDER_ID).refundLedger).toEqual({ [REFUND_ID]: 2_500 });
    expect(h.audits).toHaveLength(1);

    // Distinct amount from the SAME state is a distinct action, not a replay.
    const extra = await markCounterUpiReturn({ refundId: REFUND_ID, returnedPaise: 100, caller: staff });
    expect(extra).toMatchObject({
      outstandingBeforePaise: 8_400,
      outstandingPaise: 8_300,
      fullyReturned: false,
    });
    expect(h.orders.get(ORDER_ID).refundedTotalPaise).toBe(2_600);
    expect(h.orders.get(ORDER_ID).refundLedger).toEqual({ [REFUND_ID]: 2_600 });
    expect(h.audits).toHaveLength(2);
  });

  it("applies two equal-paise partial returns from different outstanding states", async () => {
    seed({ amountPaise: 35_000, capturedPaise: 35_000 });
    h.orders.get(ORDER_ID).counterUpiCollectedPaise = 35_000;
    h.orders.get(ORDER_ID).receiptEvidence.paise = 35_000;

    const first = await markCounterUpiReturn({
      refundId: REFUND_ID,
      returnedPaise: 12_500,
      note: "first counter hand-back",
      caller: staff,
    });
    expect(first).toEqual({
      success: true,
      refundId: REFUND_ID,
      orderId: ORDER_ID,
      returnedPaise: 12_500,
      outstandingBeforePaise: 35_000,
      outstandingPaise: 22_500,
      fullyReturned: false,
    });
    // A genuine repeat of that state is still a safe no-op.
    expect(
      await markCounterUpiReturn({
        refundId: REFUND_ID,
        returnedPaise: 12_500,
        expectedOutstandingPaise: first.outstandingBeforePaise,
        caller: staff,
      })
    ).toEqual(first);
    expect(h.audits).toHaveLength(1);

    // Same amount, DIFFERENT outstanding: a second legitimate return.
    const second = await markCounterUpiReturn({
      refundId: REFUND_ID,
      returnedPaise: 12_500,
      caller: { ...staff, uid: "staff_2" },
    });
    expect(second).toMatchObject({
      outstandingBeforePaise: 22_500,
      outstandingPaise: 10_000,
      fullyReturned: false,
    });
    expect(h.orders.get(ORDER_ID)).toMatchObject({
      refundedTotalPaise: 25_000,
      refundLedger: { [REFUND_ID]: 25_000 },
    });
    expect(h.audits).toHaveLength(2);
  });

  it("dedupes a hashed-key client retry via the body alias, then applies a new equal return", async () => {
    seed({ amountPaise: 35_000, capturedPaise: 35_000 });
    h.orders.get(ORDER_ID).counterUpiCollectedPaise = 35_000;
    h.orders.get(ORDER_ID).receiptEvidence.paise = 35_000;
    const hashedKey = `counter_return_${"a".repeat(64)}`;
    // The shipped header is a digest; the state arrives in the body alias.
    expect(counterReturnStateFromHeader(REFUND_ID, hashedKey)).toBeUndefined();

    const first = await markCounterUpiReturn({
      refundId: REFUND_ID,
      returnedPaise: 12_500,
      outstandingBeforePaise: 35_000,
      caller: staff,
    });
    expect(first).toMatchObject({ outstandingBeforePaise: 35_000, outstandingPaise: 22_500 });

    const retry = await markCounterUpiReturn({
      refundId: REFUND_ID,
      returnedPaise: 12_500,
      outstandingBeforePaise: 35_000,
      caller: staff,
    });
    expect(retry).toEqual(first);
    expect(h.orders.get(ORDER_ID).refundedTotalPaise).toBe(12_500);
    expect(h.audits).toHaveLength(1);

    const second = await markCounterUpiReturn({
      refundId: REFUND_ID,
      returnedPaise: 12_500,
      outstandingBeforePaise: 22_500,
      caller: { ...staff, uid: "staff_2" },
    });
    expect(second).toMatchObject({ outstandingBeforePaise: 22_500, outstandingPaise: 10_000 });
    expect(h.orders.get(ORDER_ID)).toMatchObject({
      refundedTotalPaise: 25_000,
      refundLedger: { [REFUND_ID]: 25_000 },
    });
    expect(h.audits).toHaveLength(2);
  });

  it("refuses a stale explicit state that has no recorded return", async () => {
    seed();
    await expect(
      markCounterUpiReturn({
        refundId: REFUND_ID,
        returnedPaise: 100,
        expectedOutstandingPaise: 9_999,
        caller: staff,
      })
    ).rejects.toMatchObject({ code: "COUNTER_RETURN_STATE_MISMATCH", statusCode: 409 });
    expect(h.refunds.get(REFUND_ID).status).toBe("PENDING");
    expect(h.audits).toHaveLength(0);
  });

  it("enforces branch scope on the linked order", async () => {
    seed();
    await expect(
      markCounterUpiReturn({
        refundId: REFUND_ID,
        returnedPaise: 100,
        caller: { ...staff, branchIds: ["b2"] },
      })
    ).rejects.toThrow(/Forbidden/);
    expect(h.refunds.get(REFUND_ID).status).toBe("PENDING");
    expect(h.audits).toHaveLength(0);
  });

  it("reopens the SAME row for the remainder and completes it with accumulated receipts", async () => {
    seed();
    await markCounterUpiReturn({
      refundId: REFUND_ID,
      returnedPaise: 2_500,
      note: "first till return",
      caller: staff,
    });

    expect(planCancelRefundObligation(h.orders.get(ORDER_ID))).toMatchObject({
      eligible: true,
      amountPaise: 8_400,
      channel: "counter_upi",
    });
    const outcome = await ensureCancelledPaidRefundObligation({
      orderId: ORDER_ID,
      after: h.orders.get(ORDER_ID),
      db: h.db,
    });
    expect(outcome.created).toBe(false);
    expect(outcome.reason).toBe("already_queued");
    expect(outcome.pendingRefundId).toBe(REFUND_ID);
    // One identity forever: reopened, never minted alongside a second row.
    expect([...h.refunds.keys()]).toEqual([REFUND_ID]);
    expect(h.refunds.get(REFUND_ID)).toMatchObject({
      status: "PENDING",
      amountPaise: 8_400,
      ownership: "machine",
      channel: "counter_upi",
    });
    for (const stale of ["counterReturn", "returnedPaise", "completedAt", "note", "processedBy"]) {
      expect(h.refunds.get(REFUND_ID)).not.toHaveProperty(stale);
    }

    // The remainder is disposed through the SAME endpoint by a different staff
    // member; the ledger entry accumulates instead of overwriting 2 500.
    const second = await markCounterUpiReturn({
      refundId: REFUND_ID,
      returnedPaise: 8_400,
      caller: { ...staff, uid: "staff_2" },
    });
    expect(second).toEqual({
      success: true,
      refundId: REFUND_ID,
      orderId: ORDER_ID,
      returnedPaise: 8_400,
      outstandingBeforePaise: 8_400,
      outstandingPaise: 0,
      fullyReturned: true,
    });
    expect(h.orders.get(ORDER_ID)).toMatchObject({
      refundedTotalPaise: 10_900,
      refundLedger: { [REFUND_ID]: 10_900 },
    });
    expect(h.orders.get(ORDER_ID).payment.refundStatus).toBe("REFUNDED");
    expect(h.refunds.get(REFUND_ID)).toMatchObject({
      status: "COMPLETED",
      amountPaise: 8_400,
      processedBy: "staff_2",
    });
    expect(h.refunds.get(REFUND_ID)).not.toHaveProperty("note");
    expect([...h.refunds.keys()]).toEqual([REFUND_ID]);
  });

  it("never reopens a human COMPLETED row without the partial-till marker", async () => {
    seed({ status: "COMPLETED", amountPaise: 10_900, disposition: { decision: "completed" } });
    const before = h.refunds.get(REFUND_ID);
    const outcome = await ensureCancelledPaidRefundObligation({
      orderId: ORDER_ID,
      after: h.orders.get(ORDER_ID),
      db: h.db,
    });
    expect(outcome.reason).toBe("already_queued");
    expect(h.refunds.get(REFUND_ID)).toEqual(before);
    expect([...h.refunds.keys()]).toEqual([REFUND_ID]);
  });
});

describe("POST /refunds/markCounterReturn — route + schema wiring", () => {
  const src = readFileSync(resolve(__dirname, "../src/index.ts"), "utf8").replace(/\r\n/g, "\n");

  it("uses the dispose role stack, validated body and the counter-return service", () => {
    const start = src.indexOf('app.post(\n  "/refunds/markCounterReturn"');
    expect(start).toBeGreaterThan(-1);
    const block = src.slice(start, start + 1200);
    expect(block).toContain("requireAuth");
    expect(block).toContain(
      'requireRole(["brand_owner", "developer", "support", "branch_owner", "branch_staff"])'
    );
    expect(block).toContain("validateBody(markCounterReturnSchema)");
    expect(block).toContain("markCounterUpiReturn");
    expect(block).toContain("X-Idempotency-Key");
    expect(block).toContain("[404, 409, 422]");
  });

  it("reads outstanding-before state from a state-based idempotency key", () => {
    expect(
      counterReturnStateFromHeader(REFUND_ID, `counter_return_${REFUND_ID}_10900_2500`)
    ).toBe(10_900);
    // The old amount-only key has no state and cannot dedupe a second return.
    expect(counterReturnStateFromHeader(REFUND_ID, `counter_return_${REFUND_ID}_2500`)).toBeUndefined();
    expect(counterReturnStateFromHeader(REFUND_ID, undefined)).toBeUndefined();
    // The shipped client uses a HASHED key: the body alias carries the state.
    expect(counterReturnStateFromHeader(REFUND_ID, `counter_return_${"a".repeat(64)}`)).toBeUndefined();
  });

  it("validates integer positive paise and a bounded optional note", () => {
    expect(markCounterReturnSchema.safeParse({ refundId: REFUND_ID, returnedPaise: 1 }).success).toBe(true);
    expect(
      markCounterReturnSchema.safeParse({
        refundId: REFUND_ID,
        returnedPaise: 1.5,
      }).success
    ).toBe(false);
    expect(markCounterReturnSchema.safeParse({ refundId: REFUND_ID, returnedPaise: 0 }).success).toBe(false);
    expect(
      markCounterReturnSchema.safeParse({
        refundId: REFUND_ID,
        returnedPaise: 1,
        note: "x".repeat(201),
      }).success
    ).toBe(false);
  });

  it("accepts canonical state and the shipped-client alias, rejecting conflicts", () => {
    const canonical = markCounterReturnSchema.safeParse({
      refundId: REFUND_ID,
      returnedPaise: 100,
      expectedOutstandingPaise: 10_900,
    });
    const alias = markCounterReturnSchema.safeParse({
      refundId: REFUND_ID,
      returnedPaise: 100,
      outstandingBeforePaise: 10_900,
    });
    expect(canonical.success).toBe(true);
    expect(alias.success).toBe(true);
    if (alias.success) expect(alias.data.outstandingBeforePaise).toBe(10_900);
    expect(
      markCounterReturnSchema.safeParse({
        refundId: REFUND_ID,
        returnedPaise: 100,
        expectedOutstandingPaise: 10_900,
        outstandingBeforePaise: 10_900,
      }).success
    ).toBe(true);
    // A conflicting pair is a 400 at validateBody, never a guessed state.
    expect(
      markCounterReturnSchema.safeParse({
        refundId: REFUND_ID,
        returnedPaise: 100,
        expectedOutstandingPaise: 10_900,
        outstandingBeforePaise: 8_400,
      }).success
    ).toBe(false);
  });
});
