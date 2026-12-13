/**
 * Counter-return service-boundary validation (direct callers).
 *
 * The route schema already rejects non-positive-integer paise and malformed
 * outstanding-state values, but the service repeats the method check for
 * direct callers — the amount and the claimed state must be held to the same
 * boundary, because both feed the replay keys and the shared receipt ledger
 * (`refundedTotalPaise` / `refundLedger[refundId]`).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => {
  const orders = new Map<string, any>();
  const refunds = new Map<string, any>();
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
    return { doc: (id: string) => ({ kind: name, id }) };
  };

  const db: any = { collection, runTransaction: async (fn: any) => fn(tx) };
  return { orders, refunds, audits, db };
});

vi.mock("../src/core/firebase", () => ({ db: h.db, auth: {}, messaging: {} }));
vi.mock("../src/core/errors", () => ({
  captureErrorSnapshot: vi.fn(async () => "err_test"),
  serviceError: (code: string, message: string, statusCode: number) =>
    Object.assign(new Error(message), { code, statusCode }),
}));

import { markCounterUpiReturn } from "../src/modules/payments/counterReturn";

const ORDER_ID = "ord_1";
const REFUND_ID = "refund_cancel_ord_1";
const staff = { uid: "staff_1", email: "staff@outlet", role: "branch_staff", branchIds: ["b1"] };

function seed() {
  h.orders.set(ORDER_ID, {
    branchId: "b1",
    counterUpiCollectedPaise: 10_900,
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
  });
}

beforeEach(() => {
  h.orders.clear();
  h.refunds.clear();
  h.audits.length = 0;
});

describe("counter return — returnedPaise boundary (ledger math)", () => {
  it.each([0, -2_500, 1.5, Number.NaN, "2500", undefined])(
    "refuses returnedPaise=%s and writes nothing",
    async (returnedPaise) => {
      seed();
      await expect(
        markCounterUpiReturn({
          refundId: REFUND_ID,
          returnedPaise: returnedPaise as unknown as number,
          method: "upi",
          caller: staff,
        })
      ).rejects.toMatchObject({ code: "COUNTER_RETURN_AMOUNT_INVALID", statusCode: 400 });
      expect(h.refunds.get(REFUND_ID).status).toBe("PENDING");
      expect(h.orders.get(ORDER_ID).refundedTotalPaise).toBeUndefined();
      expect(h.orders.get(ORDER_ID).refundLedger).toBeUndefined();
      expect(h.audits).toHaveLength(0);
    }
  );
});

describe("counter return — claimed outstanding state boundary", () => {
  it.each([8_400.5, -1, "8400", Number.NaN])(
    "refuses a malformed expectedOutstandingPaise=%s instead of downgrading to stateless",
    async (expectedOutstandingPaise) => {
      seed();
      await expect(
        markCounterUpiReturn({
          refundId: REFUND_ID,
          returnedPaise: 2_500,
          method: "upi",
          expectedOutstandingPaise: expectedOutstandingPaise as unknown as number,
          caller: staff,
        })
      ).rejects.toMatchObject({ code: "COUNTER_RETURN_STATE_INVALID", statusCode: 400 });
      expect(h.refunds.get(REFUND_ID).status).toBe("PENDING");
      expect(h.orders.get(ORDER_ID).refundedTotalPaise).toBeUndefined();
      expect(h.audits).toHaveLength(0);
    }
  );

  it("refuses a malformed alias even when the canonical state is usable", async () => {
    seed();
    await expect(
      markCounterUpiReturn({
        refundId: REFUND_ID,
        returnedPaise: 2_500,
        method: "cash",
        expectedOutstandingPaise: 10_900,
        outstandingBeforePaise: "10900" as unknown as number,
        caller: staff,
      })
    ).rejects.toMatchObject({ code: "COUNTER_RETURN_STATE_INVALID", statusCode: 400 });
    expect(h.refunds.get(REFUND_ID).status).toBe("PENDING");
    expect(h.audits).toHaveLength(0);
  });

  it("still applies a return carrying a well-formed explicit state", async () => {
    seed();
    const result = await markCounterUpiReturn({
      refundId: REFUND_ID,
      returnedPaise: 2_500,
      method: "upi",
      expectedOutstandingPaise: 10_900,
      caller: staff,
    });
    expect(result).toMatchObject({ outstandingBeforePaise: 10_900, outstandingPaise: 8_400 });
    expect(h.orders.get(ORDER_ID).refundedTotalPaise).toBe(2_500);
  });
});
