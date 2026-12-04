import { describe, it, expect, vi, beforeEach } from "vitest";

const { savedDocs } = vi.hoisted(() => ({
  savedDocs: new Map<string, any>(),
}));

vi.mock("../src/core/errors", () => ({
  captureErrorSnapshot: vi.fn(async () => "snap_cancel_helper"),
}));

vi.mock("../src/core/firebase", () => ({
  db: {
    collection: (col: string) => ({
      doc: (id: string) => ({
        get: async () => {
          const path = `${col}/${id}`;
          return {
            exists: savedDocs.has(path),
            data: () => savedDocs.get(path),
          };
        },
      }),
    }),
  },
}));

vi.mock("../src/modules/dispatch/shadowfax.reconcile", () => ({
  recordAndAttemptProviderCancel: vi.fn(async () => {
    throw Object.assign(new Error("dispatch helper crashed"), { code: "E_HELPER_9" });
  }),
}));

vi.mock("../src/modules/petpooja/orderCancel", () => ({
  requestPetpoojaOrderCancel: vi.fn(async () => "not_applicable"),
}));

vi.mock("../src/modules/customers/customerCoins", () => ({
  restoreRedeemedCoins: vi.fn(async () => ({ restored: 0, alreadyDone: true })),
}));

vi.mock("../src/modules/coupons/couponAuthority", () => ({
  releaseCouponRedemption: vi.fn(async () => ({ released: false, code: null })),
}));

import { captureErrorSnapshot } from "../src/core/errors";
import { releaseCouponRedemption } from "../src/modules/coupons/couponAuthority";
import { applyCancelSideEffects } from "../src/modules/orders/cancelSideEffects";

describe("applyCancelSideEffects provider-cancel helper fault visibility", () => {
  beforeEach(() => {
    savedDocs.clear();
    vi.mocked(captureErrorSnapshot).mockClear();
  });

  it("writes high-severity snapshot with err.code, keeps helper_fault flag, and does not throw", async () => {
    savedDocs.set("orders/ord_helper_fault", {
      dispatchProvider: "shadowfax",
      dispatchOrderId: "sfx_123",
      deliveryStatus: "dispatched",
    });

    const result = await applyCancelSideEffects({
      orderId: "ord_helper_fault",
      requestedBy: "staff_1",
      reason: "staff_cancelled",
    });

    expect(result.providerCancelSkipped).toBe("helper_fault");
    expect(result.providerCancelAttempted).toBe(false);
    expect(captureErrorSnapshot).toHaveBeenCalledTimes(1);
    const snap = vi.mocked(captureErrorSnapshot).mock.calls[0][0];
    expect(snap).toMatchObject({
      severity: "high",
      orderId: "ord_helper_fault",
    });
    expect(JSON.stringify(snap)).toContain("E_HELPER_9");
  });

  it("surfaces couponReleased='failed' when releaseCouponRedemption resolves {released:false, failed:true, code:9} (no snapshot emitted on resolved failed branch)", async () => {
    vi.mocked(releaseCouponRedemption).mockResolvedValueOnce({
      released: false,
      failed: true,
      code: 9 as unknown as string,
    });

    const result = await applyCancelSideEffects({
      orderId: "ord_coupon_release_failed",
      requestedBy: "staff_1",
      reason: "staff_cancelled",
    });

    expect(result.couponReleased).toBe("failed");
    // Gap observed in cancelSideEffects.ts: captureErrorSnapshot is only called
    // inside the catch block when releaseCouponRedemption throws, not when it
    // resolves { released: false, failed: true }.
    expect(captureErrorSnapshot).not.toHaveBeenCalled();
  });
});
