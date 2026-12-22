/**
 * Delivered-COD cash hand-back (POST /refunds/recordCashReturn).
 *
 * A COD order has no gateway payment, so the branch's cash hand-back is
 * recorded server-side exactly like the counter-UPI till return records its
 * shared receipt fields (`refundedTotalPaise` cumulative,
 * `refundLedger[refundId]` accumulating). Settlement then deducts the return
 * from the COD commission base with the same kept-ratio accounting online
 * refunds already use — commission is never charged on cash already handed
 * back. Online refunds and counter-UPI returns are untouched (pinned here
 * and by their own suites).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const h = vi.hoisted(() => {
  const orders = new Map<string, any>();
  const refunds = new Map<string, any>();
  const settlements = new Map<string, any>();
  const audits: any[] = [];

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
      const store = ref.kind === "orders" ? orders : ref.kind === "refunds" ? refunds : settlements;
      const value = store.get(ref.id);
      return { exists: value !== undefined, data: () => value };
    },
    set(ref: any, data: any, opts?: any) {
      const store = ref.kind === "orders" ? orders : ref.kind === "refunds" ? refunds : settlements;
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
    return { doc: (id: string) => ({ kind: name, id }) };
  };

  const db: any = {
    collection,
    runTransaction: async (fn: any) => fn(tx),
  };
  return { orders, refunds, settlements, audits, db };
});

vi.mock("../src/core/firebase", () => ({ db: h.db, auth: {}, messaging: {} }));
vi.mock("../src/core/errors", () => ({
  captureErrorSnapshot: vi.fn(async () => "err_test"),
  serviceError: (code: string, message: string, statusCode: number) =>
    Object.assign(new Error(message), { code, statusCode }),
}));

import {
  recordCodCashReturn,
  codCashReturnId,
  cashReturnStateFromHeader,
} from "../src/modules/payments/codCashReturn";
import {
  buildSettlementStatement,
  settlementMonthBounds,
  summarizeSettlementOrders,
} from "../src/modules/settlements/settlementMath";
import { recordCashReturnSchema } from "../src/core/validation";

const ORDER_ID = "ord_cod_1";
const NOV = settlementMonthBounds("2026-11");
const scope = { branchId: "b1", startMs: NOV.startMs, endMs: NOV.endMs };
const staff = { uid: "staff_1", email: "staff@outlet", role: "branch_staff", branchIds: ["b1"] };

/** Delivered COD: server cash marker + collection stamp, Rs.200.00 bill. */
function seedCod(overrides: Record<string, any> = {}) {
  h.orders.set(ORDER_ID, {
    branchId: "b1",
    customerId: "cust_1",
    status: { code: "DELIVERED" },
    paymentChannel: "cash",
    paymentMethod: "cod",
    payment: { method: "cod", status: "completed" },
    cashCollectedPaise: 20_000,
    settlementEffectiveAtMs: NOV.startMs + 120_000,
    pricing: {
      foodSubtotal: 200,
      discount: 0,
      loyaltyDiscount: 0,
      packagingFee: 0,
      deliveryFee: 0,
      grandTotal: 200,
      split: { courierFeePaise: 0, deliverySubsidyPaise: 0 },
    },
    ...overrides,
  });
}

function statementOf(summary: ReturnType<typeof summarizeSettlementOrders>) {
  return buildSettlementStatement({
    branchId: "b1",
    branchName: "B1",
    monthKey: "2026-11",
    month: NOV,
    version: 1,
    summary,
    fee: { feePaise: 0, source: "commission", invalid: false },
    feeApplicable: { applicable: true, reason: "branch-active" },
    generatedAtMs: NOV.endMs + 1,
    generatedBy: "test",
    source: "on_demand",
    monthClosed: true,
    now: NOV.endMs + 1,
  });
}

beforeEach(() => {
  h.orders.clear();
  h.refunds.clear();
  h.settlements.clear();
  h.audits.length = 0;
});

describe("recordCodCashReturn — service contract", () => {
  it("records a partial cash hand-back on a delivered COD order", async () => {
    seedCod();
    const note = "customer returned wrong burger";
    const result = await recordCodCashReturn({
      orderId: ORDER_ID,
      returnedPaise: 5_000,
      reason: "wrong_item",
      note,
      caller: staff,
    });

    const expectedId = codCashReturnId(ORDER_ID, 20_000, 5_000);
    expect(result).toEqual({
      success: true,
      refundId: expectedId,
      orderId: ORDER_ID,
      returnedPaise: 5_000,
      reason: "wrong_item",
      outstandingBeforePaise: 20_000,
      outstandingPaise: 15_000,
      fullyReturned: false,
    });
    expect(h.refunds.get(expectedId)).toMatchObject({
      id: expectedId,
      orderId: ORDER_ID,
      branchId: "b1",
      status: "COMPLETED",
      source: "cod_cash_return",
      amountPaise: 5_000,
      returnedPaise: 5_000,
      collectedPaise: 20_000,
      alreadyRefundedPaise: 0,
      outstandingBeforePaise: 20_000,
      outstandingPaise: 15_000,
      fullyReturned: false,
      reason: "wrong_item",
      noteLength: note.length,
      note,
      processedBy: "staff_1",
      gatewayStatus: "cash_returned",
      cashReturns: { "20000:5000": { returnedPaise: 5_000, outstandingPaise: 15_000, fullyReturned: false } },
    });
    // No gateway identity can ever unlock a payout from this row.
    const row = h.refunds.get(expectedId);
    expect(row).not.toHaveProperty("paymentId");
    expect(row).not.toHaveProperty("razorpayPaymentId");
    expect(row).not.toHaveProperty("gatewayPaymentId");
    // Shared receipt fields, exactly like the counter-UPI return writes.
    expect(h.orders.get(ORDER_ID)).toMatchObject({
      refundedTotalPaise: 5_000,
      refundLedger: { [expectedId]: 5_000 },
    });
    // A closed settlement month must regenerate from the reduced receipt.
    const marker = h.settlements.get("b1_2026-11");
    expect(marker?.pending && Object.keys(marker.pending)).toHaveLength(1);
    expect([...h.settlements.keys()].some((key) => key.startsWith("refund-"))).toBe(true);
    expect(h.audits).toHaveLength(1);
    expect(h.audits[0]).toMatchObject({
      action: "cod_cash_return_completed",
      targetType: "refund",
      targetId: expectedId,
      actorUid: "staff_1",
      metadata: {
        orderId: ORDER_ID,
        branchId: "b1",
        returnedPaise: 5_000,
        outstandingBeforePaise: 20_000,
        outstandingPaise: 15_000,
        fullyReturned: false,
        reason: "wrong_item",
        noteLength: note.length,
      },
    });
    // Free-text note never enters the audit collection.
    expect(h.audits[0].metadata).not.toHaveProperty("note");
    expect(JSON.stringify(h.audits[0])).not.toContain(note);
  });

  it("reduces the regenerated statement's COD commission base by the returned amount", async () => {
    seedCod();
    const before = summarizeSettlementOrders([h.orders.get(ORDER_ID)], scope);
    expect(before.cashCommissionBasePaise).toBe(19_048);
    expect(before.cashCommissionTotalPaise).toBe(1_123);

    await recordCodCashReturn({
      orderId: ORDER_ID,
      returnedPaise: 5_000,
      reason: "wrong_item",
      caller: staff,
    });

    // The stored order (scalar + ledger, no processed-refund map) is what the
    // statement reads: base 19,047.619… × 0.75 kept = 14,286 after one rounding.
    const after = summarizeSettlementOrders([h.orders.get(ORDER_ID)], scope);
    expect(after.cashCollectedPaise).toBe(20_000); // gross sale unchanged
    expect(after.cashCommissionBasePaise).toBe(14_286);
    expect(after.cashCommissionPaise).toBe(714);
    expect(after.cashCommissionGstPaise).toBe(129);
    expect(after.cashCommissionTotalPaise).toBe(843);
    const statement = statementOf(after);
    expect(statement.cashCommissionBasePaise).toBe(14_286);
    expect(statement.cashCommissionTotalPaise).toBe(843);
    expect(statement.netPayablePaise).toBe(-843);
  });

  it("the existing scalar fallback already deducts a legacy cash return (no writer needed)", () => {
    // Proves the Fix-2 fallback: settlementMath.refundedPaiseOf reads the
    // cumulative scalar when no processed-refund map exists, so an order
    // carrying only `refundedTotalPaise` deducts with no parallel accounting.
    seedCod({ refundedTotalPaise: 5_000 });
    const summary = summarizeSettlementOrders([h.orders.get(ORDER_ID)], scope);
    expect(summary.cashCommissionBasePaise).toBe(14_286);
    expect(summary.cashCommissionTotalPaise).toBe(843);
  });

  it("pro-rates the recovered cash courier fee and zeroes everything on a full return", () => {
    seedCod({
      cashCollectedPaise: 23_500,
      refundedTotalPaise: 4_700,
      pricing: {
        foodSubtotal: 200,
        discount: 0,
        loyaltyDiscount: 0,
        packagingFee: 0,
        deliveryFee: 35,
        grandTotal: 235,
        split: { courierFeePaise: 3_500, deliverySubsidyPaise: 0 },
      },
    });
    const partial = summarizeSettlementOrders([h.orders.get(ORDER_ID)], scope);
    // 20% handed back: courier recovery 3,500 × 0.8, base × 0.8.
    expect(partial.cashCourierFeePaise).toBe(2_800);
    expect(partial.cashCommissionBasePaise).toBe(15_238);

    h.orders.get(ORDER_ID).refundedTotalPaise = 23_500;
    const full = summarizeSettlementOrders([h.orders.get(ORDER_ID)], scope);
    expect(full.cashCourierFeePaise).toBe(0);
    expect(full.cashCommissionBasePaise).toBe(0);
    expect(full.cashCommissionTotalPaise).toBe(0);
  });

  it("refuses an over-amount return and writes nothing", async () => {
    seedCod();
    await expect(
      recordCodCashReturn({ orderId: ORDER_ID, returnedPaise: 20_001, reason: "wrong_item", caller: staff })
    ).rejects.toMatchObject({ code: "COD_CASH_RETURN_EXCEEDS_OUTSTANDING", statusCode: 422 });
    expect(h.refunds.size).toBe(0);
    expect(h.orders.get(ORDER_ID).refundedTotalPaise).toBeUndefined();
    expect(h.audits).toHaveLength(0);

    // After a partial, the cap is the REMAINING outstanding, not the gross.
    await recordCodCashReturn({ orderId: ORDER_ID, returnedPaise: 5_000, reason: "wrong_item", caller: staff });
    await expect(
      recordCodCashReturn({ orderId: ORDER_ID, returnedPaise: 15_001, reason: "wrong_item", caller: staff })
    ).rejects.toMatchObject({ code: "COD_CASH_RETURN_EXCEEDS_OUTSTANDING", statusCode: 422 });
    expect(h.orders.get(ORDER_ID).refundedTotalPaise).toBe(5_000);
    expect(h.audits).toHaveLength(1);
  });

  it("refuses a non-cash (online Razorpay) order", async () => {
    seedCod({
      paymentChannel: "razorpay",
      paymentMethod: "online",
      payment: { method: "upi", status: "completed", capturedAmountPaise: 20_000 },
      cashCollectedPaise: undefined,
    });
    await expect(
      recordCodCashReturn({ orderId: ORDER_ID, returnedPaise: 100, reason: "wrong_item", caller: staff })
    ).rejects.toMatchObject({ code: "COD_CASH_RETURN_NOT_CASH_ORDER", statusCode: 409 });
    expect(h.refunds.size).toBe(0);
    expect(h.audits).toHaveLength(0);
  });

  it("refuses a counter-UPI walk-in order (that tender has its own return path)", async () => {
    seedCod({
      customerId: "cust_walkin",
      paymentChannel: undefined,
      paymentMethod: "upi",
      payment: { method: "upi", status: "completed" },
      cashCollectedPaise: undefined,
      counterUpiCollectedPaise: 20_000,
      receiptEvidence: { kind: "counter_upi", paise: 20_000, stampedAtMs: NOV.startMs, by: "server" },
    });
    await expect(
      recordCodCashReturn({ orderId: ORDER_ID, returnedPaise: 100, reason: "wrong_item", caller: staff })
    ).rejects.toMatchObject({ code: "COD_CASH_RETURN_NOT_CASH_ORDER", statusCode: 409 });
    expect(h.refunds.size).toBe(0);
  });

  it("refuses a cash order that has not been delivered yet", async () => {
    seedCod({ status: { code: "PREPARING" } });
    await expect(
      recordCodCashReturn({ orderId: ORDER_ID, returnedPaise: 100, reason: "wrong_item", caller: staff })
    ).rejects.toMatchObject({ code: "COD_CASH_RETURN_NOT_DELIVERED", statusCode: 409 });

    seedCod({ status: { code: "CANCELLED" } });
    await expect(
      recordCodCashReturn({ orderId: ORDER_ID, returnedPaise: 100, reason: "wrong_item", caller: staff })
    ).rejects.toMatchObject({ code: "COD_CASH_RETURN_NOT_DELIVERED", statusCode: 409 });
    expect(h.refunds.size).toBe(0);
    expect(h.audits).toHaveLength(0);
  });

  it("refuses when no readable cash amount exists", async () => {
    seedCod({ pricing: undefined, cashCollectedPaise: undefined, total: undefined });
    await expect(
      recordCodCashReturn({ orderId: ORDER_ID, returnedPaise: 100, reason: "wrong_item", caller: staff })
    ).rejects.toMatchObject({ code: "COD_CASH_RETURN_AMOUNT_UNAVAILABLE", statusCode: 422 });
    expect(h.refunds.size).toBe(0);
  });

  it("enforces branch scope on the order", async () => {
    seedCod();
    await expect(
      recordCodCashReturn({
        orderId: ORDER_ID,
        returnedPaise: 100,
        reason: "wrong_item",
        caller: { ...staff, branchIds: ["b2"] },
      })
    ).rejects.toThrow(/Forbidden/);
    expect(h.refunds.size).toBe(0);
    expect(h.audits).toHaveLength(0);
  });

  it("404s a missing order and 400s shapeless direct calls", async () => {
    await expect(
      recordCodCashReturn({ orderId: "ord_missing", returnedPaise: 100, reason: "wrong_item", caller: staff })
    ).rejects.toMatchObject({ code: "COD_CASH_RETURN_ORDER_NOT_FOUND", statusCode: 404 });

    seedCod();
    await expect(
      recordCodCashReturn({ orderId: ORDER_ID, returnedPaise: 0, reason: "wrong_item", caller: staff })
    ).rejects.toMatchObject({ code: "COD_CASH_RETURN_AMOUNT_INVALID", statusCode: 400 });
    await expect(
      recordCodCashReturn({ orderId: ORDER_ID, returnedPaise: 100.5, reason: "wrong_item", caller: staff })
    ).rejects.toMatchObject({ code: "COD_CASH_RETURN_AMOUNT_INVALID", statusCode: 400 });
    await expect(
      recordCodCashReturn({ orderId: ORDER_ID, returnedPaise: 100, reason: "", caller: staff })
    ).rejects.toMatchObject({ code: "COD_CASH_RETURN_REASON_INVALID", statusCode: 400 });
    await expect(
      recordCodCashReturn({ orderId: ORDER_ID, returnedPaise: 100, reason: "x".repeat(65), caller: staff })
    ).rejects.toMatchObject({ code: "COD_CASH_RETURN_REASON_INVALID", statusCode: 400 });
    await expect(
      recordCodCashReturn({ orderId: "bad/id", returnedPaise: 100, reason: "wrong_item", caller: staff })
    ).rejects.toMatchObject({ code: "COD_CASH_RETURN_ORDER_ID_INVALID", statusCode: 400 });
    await expect(
      recordCodCashReturn({
        orderId: ORDER_ID,
        refundId: "bad/id",
        returnedPaise: 100,
        reason: "wrong_item",
        caller: staff,
      })
    ).rejects.toMatchObject({ code: "COD_CASH_RETURN_REFUND_ID_INVALID", statusCode: 400 });
    expect(h.refunds.size).toBe(0);
    expect(h.audits).toHaveLength(0);
  });

  it("an exact state-keyed replay writes nothing and returns the same result (derived id)", async () => {
    seedCod();
    const first = await recordCodCashReturn({
      orderId: ORDER_ID,
      returnedPaise: 5_000,
      reason: "wrong_item",
      caller: staff,
    });
    const refundBefore = structuredClone(h.refunds.get(first.refundId));
    const orderBefore = structuredClone(h.orders.get(ORDER_ID));

    // The retry carries the state from the first response (or the header form
    // of the deterministic id) — amount alone must never dedupe.
    expect(cashReturnStateFromHeader(ORDER_ID, first.refundId)).toBe(20_000);
    const replay = await recordCodCashReturn({
      orderId: ORDER_ID,
      returnedPaise: 5_000,
      reason: "wrong_item",
      expectedOutstandingPaise: first.outstandingBeforePaise,
      caller: staff,
    });
    expect(replay).toEqual(first);
    expect(h.refunds.get(first.refundId)).toEqual(refundBefore);
    expect(h.orders.get(ORDER_ID)).toEqual(orderBefore);
    expect(h.audits).toHaveLength(1);
  });

  it("an exact replay under a supplied refundId also writes nothing", async () => {
    seedCod();
    const input = {
      orderId: ORDER_ID,
      refundId: "cash_return_staff_1",
      returnedPaise: 5_000,
      reason: "wrong_item",
      caller: staff,
    };
    const first = await recordCodCashReturn(input);
    const orderBefore = structuredClone(h.orders.get(ORDER_ID));

    const replay = await recordCodCashReturn({
      ...input,
      outstandingBeforePaise: first.outstandingBeforePaise,
    });
    expect(replay).toEqual(first);
    expect(h.orders.get(ORDER_ID)).toEqual(orderBefore);
    expect(h.audits).toHaveLength(1);
  });

  it("derives outstandingPaise on a replay of a legacy entry that never stored it (W2-R5-F3)", async () => {
    seedCod();
    const first = await recordCodCashReturn({
      orderId: ORDER_ID,
      returnedPaise: 5_000,
      reason: "wrong_item",
      caller: staff,
    });
    // A row written before `outstandingPaise` existed: only the amount and the
    // state key survive. `Number(undefined)` used to leak NaN to the client.
    delete h.refunds.get(first.refundId).cashReturns["20000:5000"].outstandingPaise;

    const replay = await recordCodCashReturn({
      orderId: ORDER_ID,
      returnedPaise: 5_000,
      reason: "wrong_item",
      expectedOutstandingPaise: first.outstandingBeforePaise,
      caller: staff,
    });
    expect(Number.isFinite(replay.outstandingPaise)).toBe(true);
    // Derived from the same evidence the forward path uses: 20,000 - 5,000.
    expect(replay.outstandingPaise).toBe(15_000);
    expect(replay.fullyReturned).toBe(false);
  });

  it("refuses a stale explicit state that has no recorded return", async () => {
    seedCod();
    await recordCodCashReturn({ orderId: ORDER_ID, returnedPaise: 5_000, reason: "wrong_item", caller: staff });
    await expect(
      recordCodCashReturn({
        orderId: ORDER_ID,
        returnedPaise: 100,
        reason: "wrong_item",
        expectedOutstandingPaise: 9_999,
        caller: staff,
      })
    ).rejects.toMatchObject({ code: "COD_CASH_RETURN_STATE_MISMATCH", statusCode: 409 });
    expect(h.orders.get(ORDER_ID).refundedTotalPaise).toBe(5_000);
    expect(h.audits).toHaveLength(1);
  });

  it("refuses a stateless retry of the same amount instead of double-applying (supplied id)", async () => {
    seedCod();
    const input = {
      orderId: ORDER_ID,
      refundId: "cash_return_staff_1",
      returnedPaise: 5_000,
      reason: "wrong_item",
      caller: staff,
    };
    await recordCodCashReturn(input);

    // The first response is lost to a timeout and the identical body is
    // resent with no state: indistinguishable from a second equal partial,
    // so it must fail closed — never mint a second return.
    await expect(recordCodCashReturn(input)).rejects.toMatchObject({
      code: "COD_CASH_RETURN_STATE_REQUIRED",
      statusCode: 409,
    });
    expect(h.orders.get(ORDER_ID).refundedTotalPaise).toBe(5_000);
    expect([...h.refunds.keys()]).toEqual(["cash_return_staff_1"]);
    expect(h.audits).toHaveLength(1);
  });

  it("refuses a stateless retry of the same amount under a derived id too", async () => {
    seedCod();
    const input = {
      orderId: ORDER_ID,
      returnedPaise: 5_000,
      reason: "wrong_item",
      caller: staff,
    };
    await recordCodCashReturn(input);

    await expect(recordCodCashReturn(input)).rejects.toMatchObject({
      code: "COD_CASH_RETURN_STATE_REQUIRED",
      statusCode: 409,
    });
    expect(h.orders.get(ORDER_ID).refundedTotalPaise).toBe(5_000);
    expect(h.refunds.size).toBe(1);
    expect(h.audits).toHaveLength(1);
  });

  it("applies the next partial when resent WITH the current state", async () => {
    seedCod();
    await recordCodCashReturn({
      orderId: ORDER_ID,
      refundId: "cash_return_staff_1",
      returnedPaise: 5_000,
      reason: "wrong_item",
      caller: staff,
    });

    const next = await recordCodCashReturn({
      orderId: ORDER_ID,
      refundId: "cash_return_staff_1",
      returnedPaise: 10_000,
      reason: "wrong_item",
      expectedOutstandingPaise: 15_000,
      caller: staff,
    });
    expect(next).toMatchObject({
      outstandingBeforePaise: 15_000,
      outstandingPaise: 5_000,
      fullyReturned: false,
    });
    expect(h.orders.get(ORDER_ID)).toMatchObject({
      refundedTotalPaise: 15_000,
      refundLedger: { cash_return_staff_1: 15_000 },
    });
    expect(h.audits).toHaveLength(2);
  });

  it("refuses a stateless call on a pre-deploy order with no order-level history map", async () => {
    // Predates the deploy: a return is recorded (scalar + a legacy row with
    // cashReturns) but `codCashReturnHistory` was never written, so a
    // derived-id retry would read no row and see no history. Fail closed.
    const legacyId = codCashReturnId(ORDER_ID, 20_000, 5_000);
    seedCod({
      refundedTotalPaise: 5_000,
      refundLedger: { [legacyId]: 5_000 },
    });
    h.refunds.set(legacyId, {
      id: legacyId,
      orderId: ORDER_ID,
      status: "COMPLETED",
      source: "cod_cash_return",
      amountPaise: 5_000,
      cashReturns: { "20000:5000": { returnedPaise: 5_000, outstandingPaise: 15_000, fullyReturned: false } },
    });
    const orderBefore = structuredClone(h.orders.get(ORDER_ID));
    const refundKeysBefore = [...h.refunds.keys()].sort();

    await expect(
      recordCodCashReturn({ orderId: ORDER_ID, returnedPaise: 5_000, reason: "wrong_item", caller: staff })
    ).rejects.toMatchObject({ code: "COD_CASH_RETURN_STATE_REQUIRED", statusCode: 409 });
    expect(h.orders.get(ORDER_ID)).toMatchObject({
      refundedTotalPaise: 5_000,
      refundLedger: { [legacyId]: 5_000 },
    });
    expect(h.orders.get(ORDER_ID).codCashReturnHistory).toBeUndefined();
    expect([...h.refunds.keys()].sort()).toEqual(refundKeysBefore);
    expect(h.orders.get(ORDER_ID)).toEqual(orderBefore);
    expect(h.audits).toHaveLength(0);

    // The same amount WITH the correct state is a legitimate second partial.
    const applied = await recordCodCashReturn({
      orderId: ORDER_ID,
      returnedPaise: 5_000,
      reason: "wrong_item",
      expectedOutstandingPaise: 15_000,
      caller: staff,
    });
    expect(applied).toMatchObject({
      refundId: codCashReturnId(ORDER_ID, 15_000, 5_000),
      outstandingBeforePaise: 15_000,
      outstandingPaise: 10_000,
      fullyReturned: false,
    });
    expect(h.orders.get(ORDER_ID)).toMatchObject({
      refundedTotalPaise: 10_000,
      refundLedger: { [legacyId]: 5_000, [codCashReturnId(ORDER_ID, 15_000, 5_000)]: 5_000 },
    });
    expect(h.orders.get(ORDER_ID).codCashReturnHistory).toBeDefined();
    expect(h.audits).toHaveLength(1);
  });

  it("pins the pre-deploy boundary: stateless calls need state there, fresh orders do not", async () => {
    // Without the map there is no enumerable same-amount history, so the
    // fail-closed arm refuses ANY stateless call once the order shows a
    // prior return — different amount included. A truly fresh order (no
    // prior return) still takes its first stateless return normally.
    const legacyId = codCashReturnId(ORDER_ID, 20_000, 5_000);
    seedCod({ refundedTotalPaise: 5_000, refundLedger: { [legacyId]: 5_000 } });
    await expect(
      recordCodCashReturn({ orderId: ORDER_ID, returnedPaise: 4_000, reason: "wrong_item", caller: staff })
    ).rejects.toMatchObject({ code: "COD_CASH_RETURN_STATE_REQUIRED", statusCode: 409 });
    expect(h.orders.get(ORDER_ID).refundedTotalPaise).toBe(5_000);
    expect(h.audits).toHaveLength(0);

    seedCod();
    const first = await recordCodCashReturn({
      orderId: ORDER_ID,
      returnedPaise: 5_000,
      reason: "wrong_item",
      caller: staff,
    });
    expect(first).toMatchObject({ outstandingBeforePaise: 20_000, outstandingPaise: 15_000 });
    expect(h.audits).toHaveLength(1);
  });

  it("a second partial return accumulates the scalar and the ledger entry (supplied id)", async () => {
    seedCod();
    const first = await recordCodCashReturn({
      orderId: ORDER_ID,
      refundId: "cash_return_staff_1",
      returnedPaise: 5_000,
      reason: "wrong_item",
      caller: staff,
    });
    expect(first).toMatchObject({ outstandingBeforePaise: 20_000, outstandingPaise: 15_000 });

    const second = await recordCodCashReturn({
      orderId: ORDER_ID,
      refundId: "cash_return_staff_1",
      returnedPaise: 5_000,
      reason: "quality_issue",
      // Same amount from a NEW state: the state is what makes this a second
      // legitimate partial rather than an ambiguous stateless retry.
      expectedOutstandingPaise: 15_000,
      caller: { ...staff, uid: "staff_2" },
    });
    expect(second).toMatchObject({
      outstandingBeforePaise: 15_000,
      outstandingPaise: 10_000,
      fullyReturned: false,
    });
    // One row, one ledger entry — both ACCUMULATE, never overwrite.
    expect([...h.refunds.keys()]).toEqual(["cash_return_staff_1"]);
    expect(h.orders.get(ORDER_ID)).toMatchObject({
      refundedTotalPaise: 10_000,
      refundLedger: { cash_return_staff_1: 10_000 },
    });
    expect(h.refunds.get("cash_return_staff_1")).toMatchObject({
      amountPaise: 5_000, // latest segment, like the counter-UPI row
      alreadyRefundedPaise: 5_000,
      processedBy: "staff_2",
      cashReturns: {
        "20000:5000": { returnedPaise: 5_000, outstandingPaise: 15_000 },
        "15000:5000": { returnedPaise: 5_000, outstandingPaise: 10_000 },
      },
    });
    expect(h.audits).toHaveLength(2);
  });

  it("two equal derived-id partials from different states both apply", async () => {
    seedCod();
    const first = await recordCodCashReturn({
      orderId: ORDER_ID,
      returnedPaise: 5_000,
      reason: "wrong_item",
      caller: staff,
    });
    const second = await recordCodCashReturn({
      orderId: ORDER_ID,
      returnedPaise: 5_000,
      reason: "wrong_item",
      expectedOutstandingPaise: 15_000,
      caller: staff,
    });
    expect(second.refundId).toBe(codCashReturnId(ORDER_ID, 15_000, 5_000));
    expect(second.refundId).not.toBe(first.refundId);
    expect(h.orders.get(ORDER_ID)).toMatchObject({
      refundedTotalPaise: 10_000,
      refundLedger: { [first.refundId]: 5_000, [second.refundId]: 5_000 },
    });
    expect(h.audits).toHaveLength(2);
  });

  it("a full hand-back completes the order receipt and closes outstanding to zero", async () => {
    seedCod();
    const result = await recordCodCashReturn({
      orderId: ORDER_ID,
      returnedPaise: 20_000,
      reason: "duplicate_charge",
      caller: staff,
    });
    expect(result).toMatchObject({ outstandingPaise: 0, fullyReturned: true });
    expect(h.orders.get(ORDER_ID)).toMatchObject({
      refundedTotalPaise: 20_000,
      payment: { refundStatus: "REFUNDED" },
    });
    // Nothing outstanding remains for a further hand-back.
    await expect(
      recordCodCashReturn({ orderId: ORDER_ID, returnedPaise: 1, reason: "wrong_item", caller: staff })
    ).rejects.toMatchObject({ code: "COD_CASH_RETURN_EXCEEDS_OUTSTANDING", statusCode: 422 });
    // And the full return zeroes the statement base.
    const summary = summarizeSettlementOrders([h.orders.get(ORDER_ID)], scope);
    expect(summary.cashCommissionBasePaise).toBe(0);
    expect(summary.cashCommissionTotalPaise).toBe(0);
  });

  it("accepts a legacy cod-tender order proven by its collection stamp alone", async () => {
    // No paymentChannel marker (pre-marker row), but tender cod + server stamp.
    seedCod({ paymentChannel: undefined });
    const result = await recordCodCashReturn({
      orderId: ORDER_ID,
      returnedPaise: 5_000,
      reason: "wrong_item",
      caller: staff,
    });
    expect(result).toMatchObject({ outstandingPaise: 15_000 });
  });
});

describe("online maths unchanged; counter-UPI returns pro-rate like cash", () => {
  it("an online processed refund still scales commission/courier exactly as before", () => {
    const online = {
      id: "ord_online_1",
      branchId: "b1",
      status: { code: "DELIVERED" },
      paymentChannel: "razorpay",
      settlementEffectiveAtMs: NOV.startMs + 60_000,
      payment: { capturedAmountPaise: 25_000 },
      settlementProcessedRefunds: { rf_1: 5_000 },
      refundedTotalPaise: 5_000,
      pricing: {
        foodSubtotal: 200,
        discount: 0,
        loyaltyDiscount: 0,
        packagingFee: 15,
        deliveryFee: 35,
        grandTotal: 250,
        split: { courierFeePaise: 3_500, deliverySubsidyPaise: 0 },
      },
    };
    const summary = summarizeSettlementOrders([online], scope);
    // 20% refunded: net 20,000, courier 3,500×0.8, base 19,047.619…×0.8.
    expect(summary.onlineCollectedPaise).toBe(25_000);
    expect(summary.onlineRefundedPaise).toBe(5_000);
    expect(summary.onlineNetPaise).toBe(20_000);
    expect(summary.courierFeeCollectedPaise).toBe(2_800);
    expect(summary.brandCommissionPaise).toBe(762);
    expect(summary.brandCommissionGstPaise).toBe(137);
    expect(summary.gatewayFeePaise).toBe(472);
  });

  it("a completed branch-UPI counter sale returned at the till pro-rates its base like cash", () => {
    seedCod({
      paymentChannel: undefined,
      paymentMethod: "upi",
      customerId: "cust_walkin",
      payment: { method: "upi", status: "completed" },
      cashCollectedPaise: undefined,
      counterUpiCollectedPaise: 20_000,
      receiptEvidence: { kind: "counter_upi", paise: 20_000, stampedAtMs: NOV.startMs, by: "server" },
      refundedTotalPaise: 5_000,
    });
    const summary = summarizeSettlementOrders([h.orders.get(ORDER_ID)], scope);
    expect(summary.branchUpiOrders).toBe(1);
    expect(summary.branchUpiCollectedPaise).toBe(20_000);
    // 25% returned: the same kept-ratio (0.75) as COD cash scales the
    // pre-GST base, so returned counter-UPI money is never commissioned.
    expect(summary.cashCommissionBasePaise).toBe(14_286);
    expect(summary.cashCommissionTotalPaise).toBe(843);
  });
});

describe("POST /refunds/recordCashReturn — route + schema wiring", () => {
  const src = readFileSync(resolve(__dirname, "../src/index.ts"), "utf8").replace(/\r\n/g, "\n");

  it("uses the dispose role stack, validated body and the cash-return service", () => {
    const start = src.indexOf('app.post(\n  "/refunds/recordCashReturn"');
    expect(start).toBeGreaterThan(-1);
    const block = src.slice(start, start + 1200);
    expect(block).toContain("requireAuth");
    expect(block).toContain(
      'requireRole(["brand_owner", "developer", "support", "branch_owner", "branch_staff"])'
    );
    expect(block).toContain("validateBody(recordCashReturnSchema)");
    expect(block).toContain("recordCodCashReturn");
    expect(block).toContain("X-Idempotency-Key");
    expect(block).toContain("[404, 409, 422]");
  });

  it("stays OUT of App Check enrollment until a client ships (documented next to the list)", () => {
    const start = src.indexOf("app.use(\n  [");
    const end = src.indexOf("requireAppCheck", start);
    expect(src.slice(start, end)).not.toContain("/refunds/recordCashReturn");
    expect(src).toContain("/refunds/recordCashReturn` (delivered-COD cash hand-back) stays OUT");
  });

  it("validates integer positive paise, bounded reason and note, optional refundId", () => {
    const base = { orderId: ORDER_ID, returnedPaise: 1, reason: "wrong_item" };
    expect(recordCashReturnSchema.safeParse(base).success).toBe(true);
    expect(recordCashReturnSchema.safeParse({ ...base, refundId: "cash_return_staff_1" }).success).toBe(true);
    expect(recordCashReturnSchema.safeParse({ ...base, returnedPaise: 0 }).success).toBe(false);
    expect(recordCashReturnSchema.safeParse({ ...base, returnedPaise: 1.5 }).success).toBe(false);
    expect(recordCashReturnSchema.safeParse({ ...base, returnedPaise: -5 }).success).toBe(false);
    expect(recordCashReturnSchema.safeParse({ ...base, reason: "" }).success).toBe(false);
    expect(recordCashReturnSchema.safeParse({ ...base, reason: "   " }).success).toBe(false);
    expect(recordCashReturnSchema.safeParse({ ...base, reason: "x".repeat(65) }).success).toBe(false);
    expect(recordCashReturnSchema.safeParse({ ...base, note: "x".repeat(200) }).success).toBe(true);
    expect(recordCashReturnSchema.safeParse({ ...base, note: "x".repeat(201) }).success).toBe(false);
    expect(recordCashReturnSchema.safeParse({ ...base, refundId: "bad/id" }).success).toBe(false);
    expect(recordCashReturnSchema.safeParse({ ...base, refundId: "" }).success).toBe(false);
    // No gateway identity is accepted on this endpoint, however it is spelled.
    expect(recordCashReturnSchema.safeParse({ ...base, razorpayPaymentId: "pay_1" }).success).toBe(true);
    const parsed = recordCashReturnSchema.safeParse({ ...base, razorpayPaymentId: "pay_1" });
    if (parsed.success) expect(parsed.data).not.toHaveProperty("razorpayPaymentId");
  });

  it("accepts canonical state and the alias, rejecting conflicts", () => {
    const base = { orderId: ORDER_ID, returnedPaise: 100, reason: "wrong_item" };
    expect(recordCashReturnSchema.safeParse({ ...base, expectedOutstandingPaise: 20_000 }).success).toBe(true);
    expect(recordCashReturnSchema.safeParse({ ...base, outstandingBeforePaise: 20_000 }).success).toBe(true);
    expect(
      recordCashReturnSchema.safeParse({
        ...base,
        expectedOutstandingPaise: 20_000,
        outstandingBeforePaise: 20_000,
      }).success
    ).toBe(true);
    expect(
      recordCashReturnSchema.safeParse({
        ...base,
        expectedOutstandingPaise: 20_000,
        outstandingBeforePaise: 15_000,
      }).success
    ).toBe(false);
  });

  it("reads outstanding-before state from a state-shaped idempotency key", () => {
    expect(cashReturnStateFromHeader(ORDER_ID, codCashReturnId(ORDER_ID, 20_000, 5_000))).toBe(20_000);
    expect(cashReturnStateFromHeader(ORDER_ID, undefined)).toBeUndefined();
    expect(cashReturnStateFromHeader(ORDER_ID, "cash_return_other_20000_5000")).toBeUndefined();
    expect(cashReturnStateFromHeader(ORDER_ID, `cash_return_${ORDER_ID}_5000`)).toBeUndefined();
  });
});
