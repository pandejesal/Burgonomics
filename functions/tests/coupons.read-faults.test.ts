import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { store, control } = vi.hoisted(() => ({
  store: new Map<string, any>(),
  control: {
    failReads: new Map<string, any>(),
  },
}));

vi.mock("../src/core/errors", () => ({
  captureErrorSnapshot: vi.fn(async () => "snap_coupon_read_fault"),
}));

vi.mock("../src/core/firebase", () => {
  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: async () => {
        if (control.failReads.has(path)) {
          throw control.failReads.get(path);
        }
        return {
          exists: store.has(path),
          data: () => (store.has(path) ? JSON.parse(JSON.stringify(store.get(path))) : undefined),
        };
      },
      set: async (data: any, opts?: any) => {
        const prev = store.get(path);
        store.set(
          path,
          opts?.merge && prev ? { ...prev, ...JSON.parse(JSON.stringify(data)) } : JSON.parse(JSON.stringify(data))
        );
      },
    };
  };

  const db: any = {
    collection: (col: string) => ({
      doc: (id: string) => docRef(col, id),
    }),
    runTransaction: async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
      }),
  };
  return { db };
});

import { captureErrorSnapshot } from "../src/core/errors";
import {
  commitCouponForFulfilledCapture,
  flagCouponConflict,
  noteCouponConflict,
  releaseCouponRedemption,
  settleCouponOnTerminalRefund,
} from "../src/modules/coupons/couponAuthority";

function fsError(code: number, message: string) {
  return Object.assign(new Error(message), { code });
}

describe("couponAuthority readCouponRedemption fault visibility", () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    store.clear();
    control.failReads.clear();
    vi.mocked(captureErrorSnapshot).mockClear();
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    errorSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it("commitCouponForFulfilledCapture logs code 9, writes high snapshot, avoids null conflict row, and surfaces typed failure", async () => {
    control.failReads.set("coupon_redemptions/ord_c9", fsError(9, "FAILED_PRECONDITION: missing index"));

    const err: any = await commitCouponForFulfilledCapture("ord_c9").then(
      (v) => ({ unexpectedSuccess: v }),
      (e) => e
    );

    expect(err.unexpectedSuccess).toBeUndefined();
    expect(err.code).toBe("COUPON_REDEMPTION_READ_FAILED");
    expect(err.firestoreCode).toBe(9);

    const errorLogs = errorSpy.mock.calls.map((args) => args.map(String).join(" ")).join("\n");
    expect(errorLogs).toMatch(/\(code 9\)/);

    expect(captureErrorSnapshot).toHaveBeenCalledTimes(1);
    expect(vi.mocked(captureErrorSnapshot).mock.calls[0][0]).toMatchObject({
      severity: "high",
      orderId: "ord_c9",
    });
    expect(store.get("coupon_conflicts/ord_c9")).toBeUndefined();
  });

  it("commitCouponForFulfilledCapture logs code 7, writes high snapshot, avoids null conflict row, and surfaces typed failure", async () => {
    control.failReads.set("coupon_redemptions/ord_c7", fsError(7, "PERMISSION_DENIED: rules blocked"));

    const err: any = await commitCouponForFulfilledCapture("ord_c7").then(
      (v) => ({ unexpectedSuccess: v }),
      (e) => e
    );

    expect(err.unexpectedSuccess).toBeUndefined();
    expect(err.code).toBe("COUPON_REDEMPTION_READ_FAILED");
    expect(err.firestoreCode).toBe(7);

    const errorLogs = errorSpy.mock.calls.map((args) => args.map(String).join(" ")).join("\n");
    expect(errorLogs).toMatch(/\(code 7\)/);

    expect(captureErrorSnapshot).toHaveBeenCalledTimes(1);
    expect(vi.mocked(captureErrorSnapshot).mock.calls[0][0]).toMatchObject({
      severity: "high",
      orderId: "ord_c7",
    });
    expect(store.get("coupon_conflicts/ord_c7")).toBeUndefined();
  });

  it("flagCouponConflict logs error with code and records error code in conflict evidence", async () => {
    control.failReads.set("coupon_redemptions/ord_flag9", fsError(9, "FAILED_PRECONDITION"));

    await expect(flagCouponConflict("ord_flag9", "test_flag_reason")).resolves.toBeUndefined();

    const errorLogs = errorSpy.mock.calls.map((args) => args.map(String).join(" ")).join("\n");
    expect(errorLogs).toMatch(/\(code 9\)/);
    expect(store.get("coupon_conflicts/ord_flag9")).toMatchObject({
      reason: "test_flag_reason",
      readErrorCode: 9,
    });
  });

  it("noteCouponConflict logs error with code and records error code in conflict evidence", async () => {
    control.failReads.set("coupon_redemptions/ord_note7", fsError(7, "PERMISSION_DENIED"));

    await expect(noteCouponConflict("ord_note7", "test_note_reason")).resolves.toBeUndefined();

    const errorLogs = errorSpy.mock.calls.map((args) => args.map(String).join(" ")).join("\n");
    expect(errorLogs).toMatch(/\(code 7\)/);
    expect(store.get("coupon_conflicts/ord_note7")).toMatchObject({
      reason: "test_note_reason",
      readErrorCode: 7,
    });
  });

  it("settleCouponOnTerminalRefund logs at error level with code and records error code", async () => {
    control.failReads.set("coupon_redemptions/ord_term9", fsError(9, "FAILED_PRECONDITION"));

    const outcome = await settleCouponOnTerminalRefund("ord_term9", "pi_term9");
    expect(outcome).toBe("flagged");

    const errorLogs = errorSpy.mock.calls.map((args) => args.map(String).join(" ")).join("\n");
    expect(errorLogs).toMatch(/\(code 9\)/);
    expect(store.get("coupon_conflicts/ord_term9")).toMatchObject({
      reason: "coupon_settlement_read_failed",
      readErrorCode: 9,
    });
  });

  it("FIX 2: releaseCouponRedemption logs code 9 at error level, raises one high snapshot naming code and order, and keeps resolved failed shape; success path emits no snapshot", async () => {
    control.failReads.set("coupon_redemptions/ord_rel9", fsError(9, "FAILED_PRECONDITION: index missing"));

    const res = await releaseCouponRedemption({ orderId: "ord_rel9", reason: "order_cancelled" });
    expect(res).toMatchObject({ released: false, failed: true, code: null });

    const errorLogs = errorSpy.mock.calls.map((args) => args.map(String).join(" ")).join("\n");
    expect(errorLogs).toMatch(/9/);
    expect(errorLogs).toContain("ord_rel9");

    expect(captureErrorSnapshot).toHaveBeenCalledTimes(1);
    const snap = vi.mocked(captureErrorSnapshot).mock.calls[0][0];
    expect(snap).toMatchObject({
      severity: "high",
      orderId: "ord_rel9",
    });
    expect(JSON.stringify(snap)).toContain("9");

    // Success path unchanged: { released: true } emits NO snapshot.
    vi.mocked(captureErrorSnapshot).mockClear();
    errorSpy.mockClear();
    store.set("coupon_redemptions/ord_rel_ok", {
      code: "SAVE20",
      orderId: "ord_rel_ok",
      customerId: "cust_1",
      status: "reserved",
    });
    store.set("coupon_stats/SAVE20", { code: "SAVE20", committed: 0, reservations: {} });
    store.set("coupon_customer_usage/SAVE20__cust_1", { code: "SAVE20", customerId: "cust_1", committed: 0, reservations: {} });

    const ok = await releaseCouponRedemption({ orderId: "ord_rel_ok", reason: "order_cancelled" });
    expect(ok).toEqual({ released: true, code: "SAVE20" });
    expect(captureErrorSnapshot).not.toHaveBeenCalled();
  });

  it("HIGH 1: releaseCouponRedemption with { suppressAlert: true } still logs at error and returns failed shape, skipping captureErrorSnapshot", async () => {
    control.failReads.set("coupon_redemptions/ord_rel_sup9", fsError(9, "FAILED_PRECONDITION: index missing"));

    const res = await releaseCouponRedemption(
      { orderId: "ord_rel_sup9", reason: "intent_expired" },
      { suppressAlert: true }
    );
    expect(res).toMatchObject({ released: false, failed: true, code: null, firestoreCode: 9 });

    const errorLogs = errorSpy.mock.calls.map((args) => args.map(String).join(" ")).join("\n");
    expect(errorLogs).toMatch(/9/);
    expect(errorLogs).toContain("ord_rel_sup9");
    expect(captureErrorSnapshot).not.toHaveBeenCalled();
  });
});
