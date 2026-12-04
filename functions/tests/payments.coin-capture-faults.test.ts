import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { state } = vi.hoisted(() => ({
  state: {
    reserveError: null as any,
    snapshots: [] as any[],
  },
}));

vi.mock("../src/core/errors", () => ({
  captureErrorSnapshot: vi.fn(async (snap: any) => {
    state.snapshots.push(snap);
    return "snap_coin_capture";
  }),
}));

vi.mock("../src/core/firebase", () => ({
  db: {
    collection: (col: string) => ({
      doc: (id: string) => ({ id, path: `${col}/${id}` }),
    }),
    runTransaction: async (fn: any) =>
      fn({
        get: async () => ({ exists: false, data: () => undefined }),
        set: () => undefined,
      }),
  },
}));

vi.mock("../src/modules/customers/customerCoins", () => ({
  debitRedeemedCoinsInTx: vi.fn(),
}));

vi.mock("../src/modules/payments/razorpay.service", () => ({
  resolveIntentRedemption: vi.fn(async () => ({
    customerId: "cust_1",
    coins: 50,
  })),
}));

vi.mock("../src/modules/payments/coinReservations", () => ({
  coinReservationId: (rzpId: string) => `coinres_${rzpId}`,
  isLiveReservation: () => false,
  reservationDoc: () => null,
  consumeReservedCoinsInTx: vi.fn(),
  releaseAccountEntryInTx: vi.fn(),
  reserveRedeemedCoins: vi.fn(async () => {
    if (state.reserveError) throw state.reserveError;
    return { customerId: "cust_1", coins: 50 };
  }),
}));

import { captureErrorSnapshot } from "../src/core/errors";
import { ensureRedeemedCoinsFunded } from "../src/modules/payments/coinCapture";

describe("coinCapture reserveRedeemedCoins fault visibility", () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    state.reserveError = null;
    state.snapshots.length = 0;
    vi.mocked(captureErrorSnapshot).mockClear();
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    errorSpy.mockRestore();
  });

  it("rejects with permanent code 7 -> unfunded outcome carries code 7, error logged, and high snapshot written", async () => {
    state.reserveError = Object.assign(new Error("PERMISSION_DENIED"), { code: 7 });

    const res: any = await ensureRedeemedCoinsFunded({
      razorpayOrderId: "order_rzp_7",
      orderId: "ord_coin_7",
    });

    expect(res).toEqual({
      outcome: "unfunded",
      coins: 50,
      code: 7,
    });

    const errorLogs = errorSpy.mock.calls.map((args) => args.map(String).join(" ")).join("\n");
    expect(errorLogs).toMatch(/\(code 7\)/);

    expect(captureErrorSnapshot).toHaveBeenCalledTimes(1);
    expect(vi.mocked(captureErrorSnapshot).mock.calls[0][0]).toMatchObject({
      severity: "high",
      orderId: "ord_coin_7",
    });
  });

  it("rejects with transient code 14 -> unfunded outcome carries code 14, error logged, no high snapshot", async () => {
    state.reserveError = Object.assign(new Error("UNAVAILABLE"), { code: 14 });

    const res: any = await ensureRedeemedCoinsFunded({
      razorpayOrderId: "order_rzp_14",
      orderId: "ord_coin_14",
    });

    expect(res).toEqual({
      outcome: "unfunded",
      coins: 50,
      code: 14,
    });

    const errorLogs = errorSpy.mock.calls.map((args) => args.map(String).join(" ")).join("\n");
    expect(errorLogs).toMatch(/\(code 14\)/);
    expect(captureErrorSnapshot).not.toHaveBeenCalled();
  });
});
