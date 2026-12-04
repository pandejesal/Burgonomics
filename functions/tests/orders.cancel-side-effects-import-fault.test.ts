import { describe, it, expect, vi } from "vitest";

const { savedDocs, snapshotDocs } = vi.hoisted(() => ({
  savedDocs: new Map<string, any>(),
  snapshotDocs: new Map<string, any>(),
}));

vi.mock("../src/core/errors", () => ({
  captureErrorSnapshot: vi.fn(async (snap: any, opts?: { snapshotId?: string }) => {
    const id = opts?.snapshotId || `err_random_${snapshotDocs.size + 1}`;
    snapshotDocs.set(`dev_error_snapshots/${id}`, snap);
    return id;
  }),
}));

vi.mock("../src/core/firebase", () => ({
  db: {
    collection: (col: string) => ({
      doc: (id: string) => ({
        get: async () => {
          const path = `${col}/${id}`;
          return { exists: savedDocs.has(path), data: () => savedDocs.get(path) };
        },
      }),
    }),
  },
}));

vi.mock("../src/modules/dispatch/shadowfax.reconcile", () => ({
  recordAndAttemptProviderCancel: vi.fn(async () => ({ state: "cancelled" })),
}));
vi.mock("../src/modules/petpooja/orderCancel", () => ({
  requestPetpoojaOrderCancel: vi.fn(async () => "not_applicable"),
}));
vi.mock("../src/modules/customers/customerCoins", () => ({
  restoreRedeemedCoins: vi.fn(async () => ({ restored: 0, alreadyDone: true })),
}));

// Baseline module is importable when cancelSideEffects is first loaded, so its
// static `couponRedemptionId` binding resolves. The test then swaps in a
// throwing factory and resets the module cache: only the late DYNAMIC import in
// the release obligation observes the outage.
vi.mock("../src/modules/coupons/couponAuthority", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/modules/coupons/couponAuthority")>();
  return { ...actual, releaseCouponRedemption: vi.fn(async () => ({ released: false })) };
});

import { captureErrorSnapshot } from "../src/core/errors";
import { couponRedemptionId } from "../src/modules/coupons/couponAuthority";
import { applyCancelSideEffects } from "../src/modules/orders/cancelSideEffects";

describe("applyCancelSideEffects coupon-authority import outage", () => {
  it("keeps a deterministic err_coupon_release_~ id when the dynamic coupon import throws (orderId contains '/')", async () => {
    const orderId = "ord/with/slash_1";
    const expectedId = couponRedemptionId(orderId);
    expect(expectedId).toMatch(/^~/);
    expect(expectedId).not.toContain("/");
    vi.mocked(captureErrorSnapshot).mockClear();

    vi.resetModules();
    vi.doMock("../src/modules/coupons/couponAuthority", () => {
      throw new Error("coupon authority module unavailable");
    });

    const result = await applyCancelSideEffects({
      orderId,
      requestedBy: "staff_1",
      reason: "staff_cancelled",
    });

    expect(result.couponReleased).toBe("failed");
    const couponCalls = vi
      .mocked(captureErrorSnapshot)
      .mock.calls.filter(([snap]) => snap?.message?.startsWith("Coupon redemption release failed"));
    expect(couponCalls).toHaveLength(1);
    expect(couponCalls[0]?.[1]).toEqual({ snapshotId: `err_coupon_release_${expectedId}` });
    expect(snapshotDocs.has(`dev_error_snapshots/err_coupon_release_${expectedId}`)).toBe(true);
    expect([...snapshotDocs.keys()].some((key) => key.includes("err_random_"))).toBe(false);
  });
});
