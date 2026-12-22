import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Regression tests for cancelSideEffects defects:
 *  1. provider cancel — alias-only bindings (no dispatchProvider) were silently
 *     skipped, and a missing dispatchOrderId fell back to ANOTHER carrier's
 *     stale alias id.
 *  2. coupon release — an explicit non-release (`gateway_still_bound`) was
 *     reported as "noop", marking the obligation complete with the slot held.
 */
const h = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const calls = {
    courier: [] as any[],
    couponMode: "gateway_still_bound" as "gateway_still_bound" | "noop" | "released",
  };
  const docRef = (col: string, id: string): any => {
    const path = `${col}/${id}`;
    return {
      id,
      get: vi.fn(async () => ({
        id,
        exists: savedDocs[path] !== undefined,
        data: () => (savedDocs[path] ? { ...savedDocs[path] } : undefined),
        ref: docRef(col, id),
      })),
      set: vi.fn(async (data: any, opts?: any) => {
        savedDocs[path] = opts?.merge && savedDocs[path] ? { ...savedDocs[path], ...data } : { ...data };
      }),
    };
  };
  const mockDb: any = {
    collection: (col: string) => ({
      doc: (id: string) => docRef(col, id),
      where: () => ({ limit: () => ({ get: async () => ({ docs: [], empty: true }) }) }),
    }),
    runTransaction: async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
      }),
  };
  return { savedDocs, calls, mockDb };
});
const { savedDocs, calls, mockDb } = h;

vi.mock("firebase-admin", () => {
  const FieldValue = { serverTimestamp: () => "MOCK_TS", increment: (n: number) => n, arrayUnion: (i: any) => [i], delete: () => "MOCK_DELETE" };
  const firestoreFn: any = vi.fn(() => h.mockDb);
  firestoreFn.FieldValue = FieldValue;
  firestoreFn.Timestamp = { fromMillis: (ms: number) => ms };
  return {
    default: { firestore: firestoreFn, auth: vi.fn(), messaging: vi.fn(), initializeApp: vi.fn(), apps: [{ name: "mock" }] },
    firestore: firestoreFn,
    auth: vi.fn(),
    messaging: vi.fn(),
    initializeApp: vi.fn(),
    apps: [{ name: "mock" }],
  };
});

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
vi.mock("../src/core/errors", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, captureErrorSnapshot: vi.fn(async () => "err") };
});
vi.mock("../src/modules/petpooja/orderCancel", () => ({
  requestPetpoojaOrderCancel: vi.fn(async () => "cancelled"),
}));
vi.mock("../src/modules/dispatch/shadowfax.reconcile", () => ({
  recordAndAttemptProviderCancel: vi.fn(async (params: any) => {
    h.calls.courier.push(params);
    return { state: "confirmed", attempts: 1, lastError: null };
  }),
}));
vi.mock("../src/modules/customers/customerCoins", () => ({
  restoreRedeemedCoins: vi.fn(async () => ({ restored: 0, balanceAfter: 0, alreadyDone: true })),
}));
vi.mock("../src/modules/coupons/couponAuthority", () => ({
  releaseCouponRedemption: vi.fn(async () => {
    if (h.calls.couponMode === "gateway_still_bound") {
      return { released: false, code: "C1", reason: "gateway_still_bound" };
    }
    if (h.calls.couponMode === "released") return { released: true, code: "C1" };
    return { released: false, code: null };
  }),
}));

import { applyCancelSideEffects } from "../src/modules/orders/cancelSideEffects";

beforeEach(() => {
  for (const k of Object.keys(savedDocs)) delete savedDocs[k];
  calls.courier = [];
  calls.couponMode = "released";
  savedDocs["orders/ord1"] = {
    id: "ord1",
    status: { code: "CANCELLED", kind: "cancelled" },
    deliveryStatus: "dispatched",
  };
});

describe("provider cancel — binding derivation", () => {
  it("alias-only binding (no dispatchProvider) still cancels the rider", async () => {
    savedDocs["orders/ord1"] = {
      ...savedDocs["orders/ord1"],
      shadowfaxOrderId: "12345",
    };
    const result = await applyCancelSideEffects({ orderId: "ord1", requestedBy: "customer:c1" });
    expect(result.providerCancelAttempted).toBe(true);
    expect(calls.courier).toHaveLength(1);
    expect(calls.courier[0].provider).toBe("shadowfax");
    expect(calls.courier[0].providerOrderId).toBe("12345");
  });

  it("missing dispatchOrderId uses only the owning provider's alias, never another carrier's", async () => {
    savedDocs["orders/ord1"] = {
      ...savedDocs["orders/ord1"],
      dispatchProvider: "borzo",
      dispatchOrderId: null,
      borzoOrderId: "b9",
      shadowfaxOrderId: "s_old",
    };
    await applyCancelSideEffects({ orderId: "ord1", requestedBy: "customer:c1" });
    expect(calls.courier).toHaveLength(1);
    expect(calls.courier[0].provider).toBe("borzo");
    expect(calls.courier[0].providerOrderId).toBe("b9");
  });

  it("delivered booking is never cancelled from a late order flip", async () => {
    savedDocs["orders/ord1"] = {
      ...savedDocs["orders/ord1"],
      dispatchProvider: "shadowfax",
      dispatchOrderId: "777",
      deliveryStatus: "delivered",
    };
    const result = await applyCancelSideEffects({ orderId: "ord1", requestedBy: "customer:c1" });
    expect(result.providerCancelSkipped).toBe("no_live_booking");
    expect(calls.courier).toHaveLength(0);
  });

  it("needs_reconciliation with cleared bindings alerts instead of silently skipping", async () => {
    savedDocs["orders/ord1"] = {
      ...savedDocs["orders/ord1"],
      dispatchStatus: "needs_reconciliation",
      dispatchProvider: null,
      dispatchOrderId: null,
      deliveryStatus: "confirmed",
    };
    const result = await applyCancelSideEffects({ orderId: "ord1", requestedBy: "customer:c1" });
    expect(result.providerCancelAttempted).toBe(false);
    expect(result.providerCancelSkipped).not.toBe("no_live_booking");
    expect(result.providerCancelSkipped).toBe("reconciliation_required");
    expect(result.courierCleanup).toBe("failed");
    expect(calls.courier).toHaveLength(0);
  });
});

describe("coupon release — explicit non-release stays retryable", () => {
  it("gateway_still_bound is failed, not noop", async () => {
    calls.couponMode = "gateway_still_bound";
    const result = await applyCancelSideEffects({ orderId: "ord1", requestedBy: "customer:c1" });
    expect(result.couponReleased).toBe("failed");
  });

  it("never-held slot (released:false, no reason) remains noop", async () => {
    calls.couponMode = "noop";
    const result = await applyCancelSideEffects({ orderId: "ord1", requestedBy: "customer:c1" });
    expect(result.couponReleased).toBe("noop");
  });

  it("successful release remains released", async () => {
    calls.couponMode = "released";
    const result = await applyCancelSideEffects({ orderId: "ord1", requestedBy: "customer:c1" });
    expect(result.couponReleased).toBe("released");
  });
});
