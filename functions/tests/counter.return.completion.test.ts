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
  // Every other collection (settlement markers / correction jobs), by path.
  const docs = new Map<string, any>();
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
  const isOrderOrRefund = (kind: string) => kind === "orders" || kind === "refunds";

  const tx = {
    async get(ref: any) {
      if (ref?.query) {
        const docs = [...refunds.entries()]
          .filter(([, value]) => value.orderId === ref.value)
          .slice(0, ref.cap ?? 10)
          .map(([id, value]) => ({ id, exists: true, data: () => value }));
        return { empty: docs.length === 0, docs, size: docs.length };
      }
      if (!isOrderOrRefund(ref.kind)) {
        const value = docs.get(`${ref.kind}/${ref.id}`);
        return { exists: value !== undefined, data: () => value };
      }
      const store = ref.kind === "orders" ? orders : refunds;
      const value = store.get(ref.id);
      return { exists: value !== undefined, data: () => value };
    },
    set(ref: any, data: any, opts?: any) {
      if (!isOrderOrRefund(ref.kind)) {
        const path = `${ref.kind}/${ref.id}`;
        docs.set(path, apply(docs.get(path) || {}, data, opts?.merge === true));
        return;
      }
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
  return { orders, refunds, docs, audits, snapshots, db };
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
  h.docs.clear();
  h.audits.length = 0;
  h.snapshots.length = 0;
});

describe("POST /refunds/markCounterReturn — service contract", () => {
  it("completes a partial UPI till return and records the method on the row and the order marker", async () => {
    seed();
    const result = await markCounterUpiReturn({
      refundId: REFUND_ID,
      returnedPaise: 2_500,
      method: "upi",
      note: "returned at till",
      caller: staff,
    });

    expect(result).toEqual({
      success: true,
      refundId: REFUND_ID,
      orderId: ORDER_ID,
      returnedPaise: 2_500,
      returnMethod: "upi",
      outstandingBeforePaise: 10_900,
      outstandingPaise: 8_400,
      fullyReturned: false,
    });
    expect(h.refunds.get(REFUND_ID)).toMatchObject({
      status: "COMPLETED",
      amountPaise: 2_500,
      returnedPaise: 2_500,
      returnMethod: "upi",
      processedBy: "staff_1",
      note: "returned at till",
      gatewayStatus: "counter_returned",
      counterReturn: { returnMethod: "upi" },
      counterReturns: { "10900:2500:upi": { returnedPaise: 2_500, returnMethod: "upi" } },
    });
    expect(h.orders.get(ORDER_ID)).toMatchObject({
      refundedTotalPaise: 2_500,
      refundLedger: { [REFUND_ID]: 2_500 },
      counterUpiReturnMethod: "upi",
    });
    expect(h.orders.get(ORDER_ID).payment.refundStatus).toBe("PENDING_APPROVAL");
    expect(h.audits).toHaveLength(1);
    expect(h.audits[0]).toMatchObject({
      action: "counter_upi_return_completed",
      targetType: "refund",
      targetId: REFUND_ID,
      actorUid: "staff_1",
      metadata: { orderId: ORDER_ID, returnMethod: "upi", returnedPaise: 2_500, outstandingPaise: 8_400 },
    });
    expect(h.audits[0].metadata).not.toHaveProperty("note");
  });

  it("completes a cash till return and records the method the same way", async () => {
    seed();
    const result = await markCounterUpiReturn({
      refundId: REFUND_ID,
      returnedPaise: 2_500,
      method: "cash",
      caller: staff,
    });

    expect(result).toMatchObject({ returnMethod: "cash", outstandingPaise: 8_400 });
    expect(h.refunds.get(REFUND_ID)).toMatchObject({
      status: "COMPLETED",
      returnMethod: "cash",
      counterReturn: { returnMethod: "cash" },
      counterReturns: { "10900:2500:cash": { returnedPaise: 2_500, returnMethod: "cash" } },
    });
    expect(h.orders.get(ORDER_ID)).toMatchObject({
      refundedTotalPaise: 2_500,
      counterUpiReturnMethod: "cash",
    });
    expect(h.audits).toHaveLength(1);
    expect(h.audits[0].metadata).toMatchObject({ returnMethod: "cash" });
    expect(h.audits[0].metadata).not.toHaveProperty("note");
  });

  it("stamps REFUNDED only when the whole till amount is returned", async () => {
    seed();
    const result = await markCounterUpiReturn({
      refundId: REFUND_ID,
      returnedPaise: 10_900,
      method: "upi",
      caller: staff,
    });
    expect(result).toMatchObject({ outstandingPaise: 0, fullyReturned: true, returnMethod: "upi" });
    expect(h.orders.get(ORDER_ID).counterUpiReturnMethod).toBe("upi");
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
      markCounterUpiReturn({ refundId: REFUND_ID, returnedPaise: 10_901, method: "upi", caller: staff })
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
      markCounterUpiReturn({ refundId: REFUND_ID, returnedPaise: 100, method: "cash", caller: staff })
    ).rejects.toMatchObject({ code: "COUNTER_RETURN_NOT_COUNTER_UPI", statusCode: 409 });

    seed({ status: "APPROVED" });
    await expect(
      markCounterUpiReturn({ refundId: REFUND_ID, returnedPaise: 100, method: "cash", caller: staff })
    ).rejects.toMatchObject({ code: "COUNTER_RETURN_NOT_PENDING", statusCode: 409 });
    expect(h.orders.get(ORDER_ID).refundedTotalPaise).toBeUndefined();
  });

  it("dedupes an exact state+amount replay; a different amount is a new return", async () => {
    seed();
    const input = { refundId: REFUND_ID, returnedPaise: 2_500, method: "upi" as const, caller: staff };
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
    const extra = await markCounterUpiReturn({
      refundId: REFUND_ID,
      returnedPaise: 100,
      method: "upi",
      expectedOutstandingPaise: 8_400,
      caller: staff,
    });
    expect(extra).toMatchObject({
      outstandingBeforePaise: 8_400,
      outstandingPaise: 8_300,
      fullyReturned: false,
    });
    expect(h.orders.get(ORDER_ID).refundedTotalPaise).toBe(2_600);
    expect(h.orders.get(ORDER_ID).refundLedger).toEqual({ [REFUND_ID]: 2_600 });
    expect(h.audits).toHaveLength(2);
  });

  it("replaying the same state and method writes nothing at all", async () => {
    seed();
    const first = await markCounterUpiReturn({
      refundId: REFUND_ID,
      returnedPaise: 2_500,
      method: "cash",
      caller: staff,
    });
    const refundBefore = structuredClone(h.refunds.get(REFUND_ID));
    const orderBefore = structuredClone(h.orders.get(ORDER_ID));

    const replay = await markCounterUpiReturn({
      refundId: REFUND_ID,
      returnedPaise: 2_500,
      method: "cash",
      expectedOutstandingPaise: first.outstandingBeforePaise,
      caller: staff,
    });
    expect(replay).toEqual(first);
    expect(h.refunds.get(REFUND_ID)).toEqual(refundBefore);
    expect(h.orders.get(ORDER_ID)).toEqual(orderBefore);
    expect(h.audits).toHaveLength(1);
  });

  it("replaying the same state under a DIFFERENT method is a 409 conflict, not an overwrite", async () => {
    seed();
    const first = await markCounterUpiReturn({
      refundId: REFUND_ID,
      returnedPaise: 2_500,
      method: "upi",
      caller: staff,
    });
    const refundBefore = structuredClone(h.refunds.get(REFUND_ID));
    const orderBefore = structuredClone(h.orders.get(ORDER_ID));

    await expect(
      markCounterUpiReturn({
        refundId: REFUND_ID,
        returnedPaise: 2_500,
        method: "cash",
        expectedOutstandingPaise: first.outstandingBeforePaise,
        caller: staff,
      })
    ).rejects.toMatchObject({ code: "COUNTER_RETURN_METHOD_CONFLICT", statusCode: 409 });
    expect(h.refunds.get(REFUND_ID)).toEqual(refundBefore);
    expect(h.orders.get(ORDER_ID)).toEqual(orderBefore);
    expect(h.refunds.get(REFUND_ID).returnMethod).toBe("upi");
    expect(h.orders.get(ORDER_ID).counterUpiReturnMethod).toBe("upi");
    expect(h.audits).toHaveLength(1);
  });

  it("refuses a method-less or unknown-method direct service call", async () => {
    seed();
    await expect(
      markCounterUpiReturn({
        refundId: REFUND_ID,
        returnedPaise: 100,
        method: undefined as unknown as "upi",
        caller: staff,
      })
    ).rejects.toMatchObject({ code: "COUNTER_RETURN_METHOD_INVALID", statusCode: 400 });
    await expect(
      markCounterUpiReturn({
        refundId: REFUND_ID,
        returnedPaise: 100,
        method: "card" as unknown as "upi",
        caller: staff,
      })
    ).rejects.toMatchObject({ code: "COUNTER_RETURN_METHOD_INVALID", statusCode: 400 });
    expect(h.refunds.get(REFUND_ID).status).toBe("PENDING");
    expect(h.audits).toHaveLength(0);
  });

  it("applies two equal-paise partial returns from different outstanding states", async () => {
    seed({ amountPaise: 35_000, capturedPaise: 35_000 });
    h.orders.get(ORDER_ID).counterUpiCollectedPaise = 35_000;
    h.orders.get(ORDER_ID).receiptEvidence.paise = 35_000;

    const first = await markCounterUpiReturn({
      refundId: REFUND_ID,
      returnedPaise: 12_500,
      method: "upi",
      note: "first counter hand-back",
      caller: staff,
    });
    expect(first).toEqual({
      success: true,
      refundId: REFUND_ID,
      orderId: ORDER_ID,
      returnedPaise: 12_500,
      returnMethod: "upi",
      outstandingBeforePaise: 35_000,
      outstandingPaise: 22_500,
      fullyReturned: false,
    });
    // A genuine repeat of that state is still a safe no-op.
    expect(
      await markCounterUpiReturn({
        refundId: REFUND_ID,
        returnedPaise: 12_500,
        method: "upi",
        expectedOutstandingPaise: first.outstandingBeforePaise,
        caller: staff,
      })
    ).toEqual(first);
    expect(h.audits).toHaveLength(1);

    // Same amount, DIFFERENT outstanding: a second legitimate return — its
    // method is recorded on ITS segment, the first segment keeps "upi".
    const second = await markCounterUpiReturn({
      refundId: REFUND_ID,
      returnedPaise: 12_500,
      method: "cash",
      expectedOutstandingPaise: 22_500,
      caller: { ...staff, uid: "staff_2" },
    });
    expect(second).toMatchObject({ returnMethod: "cash" });
    expect(h.refunds.get(REFUND_ID).counterReturns).toMatchObject({
      "35000:12500:upi": { returnMethod: "upi" },
      "22500:12500:cash": { returnMethod: "cash" },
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
      method: "upi",
      outstandingBeforePaise: 35_000,
      caller: staff,
    });
    expect(first).toMatchObject({ outstandingBeforePaise: 35_000, outstandingPaise: 22_500 });

    const retry = await markCounterUpiReturn({
      refundId: REFUND_ID,
      returnedPaise: 12_500,
      method: "upi",
      outstandingBeforePaise: 35_000,
      caller: staff,
    });
    expect(retry).toEqual(first);
    expect(h.orders.get(ORDER_ID).refundedTotalPaise).toBe(12_500);
    expect(h.audits).toHaveLength(1);

    const second = await markCounterUpiReturn({
      refundId: REFUND_ID,
      returnedPaise: 12_500,
      method: "upi",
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
        method: "upi",
        expectedOutstandingPaise: 9_999,
        caller: staff,
      })
    ).rejects.toMatchObject({ code: "COUNTER_RETURN_STATE_MISMATCH", statusCode: 409 });
    expect(h.refunds.get(REFUND_ID).status).toBe("PENDING");
    expect(h.audits).toHaveLength(0);
  });

  it("dedupes an immediate stateless retry via current outstanding + amount, without double-applying", async () => {
    seed();
    const input = { refundId: REFUND_ID, returnedPaise: 2_500, method: "upi" as const, caller: staff };
    const first = await markCounterUpiReturn(input);
    const refundBefore = structuredClone(h.refunds.get(REFUND_ID));
    const orderBefore = structuredClone(h.orders.get(ORDER_ID));

    // No expected state: outstanding is now 8_400, +2_500 = 10_900, exactly
    // the recorded history key — a replay, not a second 2_500 hand-back.
    const retry = await markCounterUpiReturn(input);
    expect(retry).toEqual(first);
    expect(h.refunds.get(REFUND_ID)).toEqual(refundBefore);
    expect(h.orders.get(ORDER_ID)).toEqual(orderBefore);
    expect(h.orders.get(ORDER_ID).refundedTotalPaise).toBe(2_500);
    expect(h.audits).toHaveLength(1);
  });

  it("requires explicit state (400) for a stateless non-replay after a prior return, then applies with it", async () => {
    seed();
    await markCounterUpiReturn({
      refundId: REFUND_ID,
      returnedPaise: 2_500,
      method: "upi",
      caller: staff,
    });
    const refundBefore = structuredClone(h.refunds.get(REFUND_ID));
    const orderBefore = structuredClone(h.orders.get(ORDER_ID));

    // 8_400 + 100 matches no history entry: indistinguishable from a retry,
    // so refuse (400) rather than risk applying twice.
    await expect(
      markCounterUpiReturn({ refundId: REFUND_ID, returnedPaise: 100, method: "upi", caller: staff })
    ).rejects.toMatchObject({ code: "COUNTER_RETURN_EXPECTED_STATE_REQUIRED", statusCode: 400 });
    expect(h.refunds.get(REFUND_ID)).toEqual(refundBefore);
    expect(h.orders.get(ORDER_ID)).toEqual(orderBefore);
    expect(h.audits).toHaveLength(1);

    const applied = await markCounterUpiReturn({
      refundId: REFUND_ID,
      returnedPaise: 100,
      method: "upi",
      expectedOutstandingPaise: 8_400,
      caller: staff,
    });
    expect(applied).toMatchObject({ outstandingBeforePaise: 8_400, outstandingPaise: 8_300 });
    expect(h.orders.get(ORDER_ID).refundedTotalPaise).toBe(2_600);
    expect(h.audits).toHaveLength(2);
  });

  it("requires explicit state for a delayed stateless retry; the explicit original state then replays", async () => {
    seed();
    const input = { refundId: REFUND_ID, returnedPaise: 2_500, method: "upi" as const, caller: staff };
    const first = await markCounterUpiReturn(input);
    await markCounterUpiReturn({
      refundId: REFUND_ID,
      returnedPaise: 100,
      method: "upi",
      expectedOutstandingPaise: 8_400,
      caller: staff,
    });

    // Candidate is now 8_300 + 2_500 = 10_800 — no exact match for the
    // delayed retry of the first request, so stateless must refuse.
    await expect(markCounterUpiReturn(input)).rejects.toMatchObject({
      code: "COUNTER_RETURN_EXPECTED_STATE_REQUIRED",
      statusCode: 400,
    });
    const replay = await markCounterUpiReturn({
      ...input,
      expectedOutstandingPaise: first.outstandingBeforePaise,
    });
    expect(replay).toEqual(first);
    expect(h.orders.get(ORDER_ID).refundedTotalPaise).toBe(2_600);
    expect(h.audits).toHaveLength(2);
  });

  it("replays a legacy marker at its RECORDED state, stateless and explicit, writing nothing", async () => {
    seed({
      status: "COMPLETED",
      amountPaise: 2_500,
      counterReturn: {
        outstandingBeforePaise: 10_900,
        returnedPaise: 2_500,
        returnMethod: "upi",
        outstandingPaise: 8_400,
        fullyReturned: false,
      },
    });
    h.orders.get(ORDER_ID).refundedTotalPaise = 2_500;
    h.orders.get(ORDER_ID).refundLedger = { [REFUND_ID]: 2_500 };
    const refundBefore = structuredClone(h.refunds.get(REFUND_ID));
    const orderBefore = structuredClone(h.orders.get(ORDER_ID));

    const stateless = await markCounterUpiReturn({
      refundId: REFUND_ID,
      returnedPaise: 2_500,
      method: "upi",
      caller: staff,
    });
    expect(stateless).toMatchObject({
      outstandingBeforePaise: 10_900,
      outstandingPaise: 8_400,
      fullyReturned: false,
    });
    const explicit = await markCounterUpiReturn({
      refundId: REFUND_ID,
      returnedPaise: 2_500,
      method: "upi",
      expectedOutstandingPaise: 10_900,
      caller: staff,
    });
    expect(explicit).toEqual(stateless);
    expect(h.refunds.get(REFUND_ID)).toEqual(refundBefore);
    expect(h.orders.get(ORDER_ID)).toEqual(orderBefore);
    expect(h.audits).toHaveLength(0);
  });

  it("refuses a legacy marker with no recorded state instead of echoing the client-supplied state", async () => {
    seed({
      status: "COMPLETED",
      amountPaise: 2_500,
      counterReturn: {
        // outstandingBeforePaise deliberately absent — only the marker's own
        // recorded value may be reported, never the caller's claim.
        returnedPaise: 2_500,
        returnMethod: "upi",
        outstandingPaise: 8_400,
        fullyReturned: false,
      },
    });
    h.orders.get(ORDER_ID).refundedTotalPaise = 2_500;
    h.orders.get(ORDER_ID).refundLedger = { [REFUND_ID]: 2_500 };
    const refundBefore = structuredClone(h.refunds.get(REFUND_ID));
    const orderBefore = structuredClone(h.orders.get(ORDER_ID));

    await expect(
      markCounterUpiReturn({
        refundId: REFUND_ID,
        returnedPaise: 2_500,
        method: "upi",
        expectedOutstandingPaise: 10_900,
        caller: staff,
      })
    ).rejects.toMatchObject({ code: "COUNTER_RETURN_STATE_MISMATCH", statusCode: 409 });
    await expect(
      markCounterUpiReturn({ refundId: REFUND_ID, returnedPaise: 2_500, method: "upi", caller: staff })
    ).rejects.toMatchObject({ code: "COUNTER_RETURN_STATE_MISMATCH", statusCode: 409 });
    expect(h.refunds.get(REFUND_ID)).toEqual(refundBefore);
    expect(h.orders.get(ORDER_ID)).toEqual(orderBefore);
    expect(h.audits).toHaveLength(0);
  });

  it("reports a finite outstanding when replaying a legacy entry with no recorded outstandingPaise", async () => {
    // R5-F7: rows written before `outstandingPaise` existed used to make
    // `Number(undefined)` -> NaN travel back as the outstanding amount.
    const replayLegacyMarker = async () => {
      seed({
        status: "COMPLETED",
        amountPaise: 2_500,
        counterReturn: {
          outstandingBeforePaise: 10_900,
          returnedPaise: 2_500,
          returnMethod: "upi",
          fullyReturned: false,
        },
      });
      h.orders.get(ORDER_ID).refundedTotalPaise = 2_500;
      h.orders.get(ORDER_ID).refundLedger = { [REFUND_ID]: 2_500 };
      return markCounterUpiReturn({
        refundId: REFUND_ID,
        returnedPaise: 2_500,
        method: "upi",
        caller: staff,
      });
    };

    const fromMarker = await replayLegacyMarker();
    expect(Number.isFinite(fromMarker.outstandingPaise)).toBe(true);
    // 10,900 captured - 2,500 now refunded = 8,400 still outstanding.
    expect(fromMarker.outstandingPaise).toBe(8_400);

    seed({
      status: "COMPLETED",
      amountPaise: 2_500,
      counterReturns: {
        "10900:2500:upi": { returnedPaise: 2_500, returnMethod: "upi" },
      },
    });
    h.orders.get(ORDER_ID).refundedTotalPaise = 2_500;
    h.orders.get(ORDER_ID).refundLedger = { [REFUND_ID]: 2_500 };
    const fromHistory = await markCounterUpiReturn({
      refundId: REFUND_ID,
      returnedPaise: 2_500,
      method: "upi",
      caller: staff,
    });
    expect(Number.isFinite(fromHistory.outstandingPaise)).toBe(true);
    expect(fromHistory.outstandingPaise).toBe(8_400);
  });

  it("enforces branch scope on the linked order", async () => {
    seed();
    await expect(
      markCounterUpiReturn({
        refundId: REFUND_ID,
        returnedPaise: 100,
        method: "upi",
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
      method: "upi",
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
    for (const stale of ["counterReturn", "returnedPaise", "returnMethod", "completedAt", "note", "processedBy"]) {
      expect(h.refunds.get(REFUND_ID)).not.toHaveProperty(stale);
    }
    // …but each recorded segment keeps ITS method in the replay history.
    expect(h.refunds.get(REFUND_ID).counterReturns).toMatchObject({
      "10900:2500:upi": { returnedPaise: 2_500, returnMethod: "upi" },
    });

    // The remainder is disposed through the SAME endpoint by a different staff
    // member; the ledger entry accumulates instead of overwriting 2 500. The
    // customer chose cash for the remainder — a different state, so no
    // conflict, and both segments keep their own method.
    const second = await markCounterUpiReturn({
      refundId: REFUND_ID,
      returnedPaise: 8_400,
      method: "cash",
      expectedOutstandingPaise: 8_400,
      caller: { ...staff, uid: "staff_2" },
    });
    expect(second).toEqual({
      success: true,
      refundId: REFUND_ID,
      orderId: ORDER_ID,
      returnedPaise: 8_400,
      returnMethod: "cash",
      outstandingBeforePaise: 8_400,
      outstandingPaise: 0,
      fullyReturned: true,
    });
    expect(h.orders.get(ORDER_ID)).toMatchObject({
      refundedTotalPaise: 10_900,
      refundLedger: { [REFUND_ID]: 10_900 },
      counterUpiReturnMethod: "cash",
    });
    expect(h.orders.get(ORDER_ID).payment.refundStatus).toBe("REFUNDED");
    expect(h.refunds.get(REFUND_ID)).toMatchObject({
      status: "COMPLETED",
      amountPaise: 8_400,
      returnMethod: "cash",
      counterReturn: { returnMethod: "cash" },
      processedBy: "staff_2",
      counterReturns: {
        "10900:2500:upi": { returnedPaise: 2_500, returnMethod: "upi" },
        "8400:8400:cash": { returnedPaise: 8_400, returnMethod: "cash" },
      },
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

/**
 * F2: a counter-UPI till return never touches the gateway processed-refund
 * map, yet settlement maths pro-rates the counter commission base by the
 * order receipts it writes. When the settlement month's statement was already
 * generated/paid, the return must request the same regeneration a gateway
 * refund does, exactly once per recorded return.
 */
describe("POST /refunds/markCounterReturn — closed-month settlement correction", () => {
  // Sep 2026 (IST): a month that has ended, so the existing correction guard
  // accepts it. NOW is pinned so the test does not depend on the wall clock.
  const CLOSED_MS = Date.UTC(2026, 8, 15, 6, 0);
  const CLOSED_MONTH = "2026-09";
  const NOW_MS = Date.UTC(2026, 9, 20, 12, 0);
  const markerPath = `settlement_capture_regeneration/b1_${CLOSED_MONTH}`;
  const correctionJobs = () =>
    [...h.docs.keys()].filter((path) => path.startsWith("settlement_corrections/")).sort();

  async function withClosedMonth(fn: () => Promise<void>) {
    seed();
    h.orders.get(ORDER_ID).settlementEffectiveAtMs = CLOSED_MS;
    const now = vi.spyOn(Date, "now").mockReturnValue(NOW_MS);
    try {
      await fn();
    } finally {
      now.mockRestore();
    }
  }

  it("queues one refund-kind correction for the settlement month", async () => {
    await withClosedMonth(async () => {
      await markCounterUpiReturn({
        refundId: REFUND_ID,
        returnedPaise: 2_500,
        method: "upi",
        caller: staff,
      });
    });

    const jobs = correctionJobs();
    expect(jobs).toHaveLength(1);
    const jobId = jobs[0].slice("settlement_corrections/".length);
    expect(h.docs.get(jobs[0])).toEqual({
      orderId: ORDER_ID,
      kind: "refund",
      branchId: "b1",
      monthKey: CLOSED_MONTH,
      regenerationPending: true,
      pendingRegeneration: {
        branchId: "b1",
        publicationKey: `settlement-correction:${jobId}`,
        months: [CLOSED_MONTH],
      },
    });
    // The marker blocks mark-paid until the month is regenerated, keyed by
    // the job's own publication identity.
    expect(h.docs.get(markerPath)).toEqual({
      branchId: "b1",
      monthKey: CLOSED_MONTH,
      pending: { [jobId]: `settlement-correction:${jobId}` },
    });
    // The correction derives its amount from the recorded return, not a copy.
    expect(h.orders.get(ORDER_ID)).toMatchObject({
      refundedTotalPaise: 2_500,
      refundLedger: { [REFUND_ID]: 2_500 },
    });
  });

  it("does not queue a second correction for a replayed return", async () => {
    await withClosedMonth(async () => {
      const first = await markCounterUpiReturn({
        refundId: REFUND_ID,
        returnedPaise: 2_500,
        method: "upi",
        caller: staff,
      });
      const markerBefore = structuredClone(h.docs.get(markerPath));
      // Explicit-state replay and an immediate stateless retry both match the
      // recorded state+amount: each writes nothing (nor a job).
      await expect(
        markCounterUpiReturn({
          refundId: REFUND_ID,
          returnedPaise: 2_500,
          method: "upi",
          expectedOutstandingPaise: first.outstandingBeforePaise,
          caller: staff,
        })
      ).resolves.toEqual(first);
      await expect(
        markCounterUpiReturn({ refundId: REFUND_ID, returnedPaise: 2_500, method: "upi", caller: staff })
      ).resolves.toEqual(first);
      expect(h.docs.get(markerPath)).toEqual(markerBefore);
    });

    expect(correctionJobs()).toHaveLength(1);
    expect(Object.keys(h.docs.get(markerPath).pending)).toHaveLength(1);
  });

  it("queues a separate additive correction for a second distinct return", async () => {
    await withClosedMonth(async () => {
      await markCounterUpiReturn({ refundId: REFUND_ID, returnedPaise: 2_500, method: "upi", caller: staff });
      await markCounterUpiReturn({
        refundId: REFUND_ID,
        returnedPaise: 100,
        method: "cash",
        expectedOutstandingPaise: 8_400,
        caller: staff,
      });
    });

    const jobs = correctionJobs();
    expect(jobs).toHaveLength(2);
    // The marker's `pending` map is merged, never replaced: both jobs stay
    // in flight for the one month and either can clear independently.
    expect(Object.keys(h.docs.get(markerPath).pending).sort()).toEqual(
      jobs.map((path) => path.slice("settlement_corrections/".length)).sort()
    );
  });

  it("queues no correction when the order has no settlement effective date", async () => {
    seed();
    await markCounterUpiReturn({ refundId: REFUND_ID, returnedPaise: 2_500, method: "cash", caller: staff });
    expect(correctionJobs()).toHaveLength(0);
    expect(h.docs.size).toBe(0);
  });

  it("queues no correction while the settlement month is still open", async () => {
    seed();
    // Same IST month as NOW_MS (Oct 2026): the month has not ended, so the
    // existing gateway pattern leaves it to the month's own statement run.
    h.orders.get(ORDER_ID).settlementEffectiveAtMs = Date.UTC(2026, 9, 5, 6, 0);
    const now = vi.spyOn(Date, "now").mockReturnValue(NOW_MS);
    try {
      await markCounterUpiReturn({ refundId: REFUND_ID, returnedPaise: 2_500, method: "upi", caller: staff });
    } finally {
      now.mockRestore();
    }
    expect(correctionJobs()).toHaveLength(0);
    expect(h.docs.size).toBe(0);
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
    expect(
      markCounterReturnSchema.safeParse({ refundId: REFUND_ID, returnedPaise: 1, method: "upi" }).success
    ).toBe(true);
    expect(
      markCounterReturnSchema.safeParse({
        refundId: REFUND_ID,
        returnedPaise: 1.5,
        method: "upi",
      }).success
    ).toBe(false);
    expect(
      markCounterReturnSchema.safeParse({ refundId: REFUND_ID, returnedPaise: 0, method: "upi" }).success
    ).toBe(false);
    expect(
      markCounterReturnSchema.safeParse({
        refundId: REFUND_ID,
        returnedPaise: 1,
        method: "upi",
        note: "x".repeat(201),
      }).success
    ).toBe(false);
  });

  it("requires method to be exactly \"upi\" or \"cash\"", () => {
    // Missing method is a 400 at validateBody — HOW the money went back is not optional.
    expect(markCounterReturnSchema.safeParse({ refundId: REFUND_ID, returnedPaise: 1 }).success).toBe(false);
    for (const method of ["card", "UPI", "Cash", "", "upi ", 123, null]) {
      expect(
        markCounterReturnSchema.safeParse({ refundId: REFUND_ID, returnedPaise: 1, method }).success,
        `method=${String(method)}`
      ).toBe(false);
    }
    for (const method of ["upi", "cash"] as const) {
      const parsed = markCounterReturnSchema.safeParse({ refundId: REFUND_ID, returnedPaise: 1, method });
      expect(parsed.success).toBe(true);
      if (parsed.success) expect(parsed.data.method).toBe(method);
    }
  });

  it("accepts canonical state and the shipped-client alias, rejecting conflicts", () => {
    const canonical = markCounterReturnSchema.safeParse({
      refundId: REFUND_ID,
      returnedPaise: 100,
      method: "cash",
      expectedOutstandingPaise: 10_900,
    });
    const alias = markCounterReturnSchema.safeParse({
      refundId: REFUND_ID,
      returnedPaise: 100,
      method: "cash",
      outstandingBeforePaise: 10_900,
    });
    expect(canonical.success).toBe(true);
    expect(alias.success).toBe(true);
    if (alias.success) expect(alias.data.outstandingBeforePaise).toBe(10_900);
    expect(
      markCounterReturnSchema.safeParse({
        refundId: REFUND_ID,
        returnedPaise: 100,
        method: "cash",
        expectedOutstandingPaise: 10_900,
        outstandingBeforePaise: 10_900,
      }).success
    ).toBe(true);
    // A conflicting pair is a 400 at validateBody, never a guessed state.
    expect(
      markCounterReturnSchema.safeParse({
        refundId: REFUND_ID,
        returnedPaise: 100,
        method: "cash",
        expectedOutstandingPaise: 10_900,
        outstandingBeforePaise: 8_400,
      }).success
    ).toBe(false);
  });
});
