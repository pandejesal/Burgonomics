import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * P3 — a POS-originated cancellation runs the SHARED cancel side effects once
 * (coupon release + courier cleanup) and NEVER calls the vendor's cancel back.
 */
const h = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const calls = {
    posCancel: 0,
    couponRelease: 0,
    courierCleanup: 0,
    coinsRestore: 0,
    posMode: "cancelled" as "cancelled" | "throw" | "pending_retry",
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
      where: (field: string, op: string, val: any) => ({
        limit: (n: number) => ({
          get: async () => ({
            docs: Object.keys(savedDocs)
              .filter((k) => k.startsWith(`${col}/`) && savedDocs[k]?.[field] === val)
              .slice(0, n)
              .map((k) => {
                const id = k.slice(col.length + 1);
                return { id, exists: true, data: () => ({ ...savedDocs[k] }), ref: docRef(col, id) };
              }),
            empty: false,
          }),
        }),
      }),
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
vi.mock("../src/core/errors", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, captureErrorSnapshot: vi.fn(async () => "err") };
});
vi.mock("../src/modules/petpooja/orderCancel", () => ({
  requestPetpoojaOrderCancel: vi.fn(async () => {
    calls.posCancel++;
    if (calls.posMode === "throw") throw new Error("pos helper unavailable");
    if (calls.posMode === "pending_retry") return "pending_retry";
    return "cancelled";
  }),
}));
vi.mock("../src/modules/dispatch/shadowfax.reconcile", () => ({
  recordAndAttemptProviderCancel: vi.fn(async () => {
    calls.courierCleanup++;
  }),
}));
vi.mock("../src/modules/customers/customerCoins", () => ({
  restoreRedeemedCoins: vi.fn(async () => {
    calls.coinsRestore++;
    return { alreadyDone: false };
  }),
}));
vi.mock("../src/modules/coupons/couponAuthority", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/modules/coupons/couponAuthority")>();
  return {
    ...actual,
    releaseCouponRedemption: vi.fn(async () => {
      calls.couponRelease++;
      return { released: true };
    }),
  };
});

import { applyCancelSideEffects } from "../src/modules/orders/cancelSideEffects";
import {
  enqueuePosCancelSideEffects,
  posSideEffectFailures,
  processPosCancelSideEffectObligation,
  processPendingPosCancelSideEffects,
  POS_CANCEL_SIDE_EFFECT_COLLECTION,
} from "../src/modules/petpooja/cancelSideEffectsObligation";

beforeEach(() => {
  for (const k of Object.keys(savedDocs)) delete savedDocs[k];
  calls.posCancel = 0;
  calls.couponRelease = 0;
  calls.courierCleanup = 0;
  calls.coinsRestore = 0;
  calls.posMode = "cancelled";
  savedDocs["orders/ord_pos"] = {
    id: "ord_pos",
    status: { code: "CANCELLED", kind: "cancelled" },
    dispatchProvider: "borzo",
    dispatchOrderId: "borzo_1",
    deliveryStatus: "pending",
  };
});

describe("P3 — skip the outbound POS cancel, keep the shared cleanup", () => {
  it("runs coupon release + courier cleanup but never calls the POS cancel", async () => {
    const result = await applyCancelSideEffects({
      orderId: "ord_pos",
      requestedBy: "petpooja",
      reason: "order_cancelled",
      skipPosCancel: true,
    });

    expect(result.posCancel).toBe("skipped_pos_originated");
    expect(calls.posCancel).toBe(0);
    expect(calls.couponRelease).toBe(1);
    expect(calls.courierCleanup).toBe(1);
  });

  it("a normal cancellation still calls the POS cancel", async () => {
    await applyCancelSideEffects({
      orderId: "ord_pos",
      requestedBy: "customer:c1",
      reason: "order_cancelled",
    });
    expect(calls.posCancel).toBe(1);
  });
});

describe("P3 — durable POS cancellation obligation", () => {
  it("drains the obligation once; a replay writes no second cleanup", async () => {
    await enqueuePosCancelSideEffects("ord_pos", "b1");
    expect(savedDocs[`${POS_CANCEL_SIDE_EFFECT_COLLECTION}/pcs_ord_pos`].status).toBe("pending");

    expect(await processPosCancelSideEffectObligation("ord_pos")).toBe("ran");
    expect(savedDocs[`${POS_CANCEL_SIDE_EFFECT_COLLECTION}/pcs_ord_pos`].status).toBe("done");
    expect(calls.couponRelease).toBe(1);

    expect(await processPosCancelSideEffectObligation("ord_pos")).toBe("skipped");
    expect(calls.couponRelease).toBe(1);
    expect(calls.posCancel).toBe(0);
  });

  it("re-enqueue after completion does not reopen a finished obligation", async () => {
    await enqueuePosCancelSideEffects("ord_pos", "b1");
    await processPosCancelSideEffectObligation("ord_pos");
    await enqueuePosCancelSideEffects("ord_pos", "b1");
    expect(savedDocs[`${POS_CANCEL_SIDE_EFFECT_COLLECTION}/pcs_ord_pos`].status).toBe("done");
    expect((await processPendingPosCancelSideEffects()).ran).toBe(0);
  });
});

describe("failed POS cancel — durable retry marker, never complete", () => {
  const base = {
    providerCancelAttempted: false,
    coinsRestored: "noop" as const,
    couponReleased: "noop" as const,
  };

  it("classifies every retryable POS outcome as an obligation failure", () => {
    for (const posCancel of ["helper_fault", "pending_retry", "busy", "deferred", "unsupported", "failed"]) {
      expect(posSideEffectFailures({ ...base, posCancel })).toContain("pos_side_effect");
    }
    for (const posCancel of ["cancelled", "already_cancelled", "not_pushed", "skipped_pos_originated", "disabled", "manual_required", "blocked_configuration"]) {
      expect(posSideEffectFailures({ ...base, posCancel })).not.toContain("pos_side_effect");
    }
  });

  it("a swallowed POS helper fault writes a durable pending_retry marker on the order and does not throw", async () => {
    calls.posMode = "throw";
    const result = await applyCancelSideEffects({
      orderId: "ord_pos",
      requestedBy: "customer:c1",
      reason: "order_cancelled",
    });
    expect(result.posCancel).toBe("helper_fault");
    const order = savedDocs["orders/ord_pos"];
    expect(order.petpoojaCancelStatus).toBe("pending_retry");
    expect(order.petpoojaCancelAttemptCount).toBe(1);
    expect(order.lastPetpoojaCancelError).toContain("pos helper unavailable");
    expect(order.petpoojaCancelLastAttemptAtMs).toBeGreaterThan(0);
    expect(order.petpoojaCancelNextRetryAtMs).toBeGreaterThan(0);
    // The rest of the funnel still ran — the fault must not strand the coupon.
    expect(calls.couponRelease).toBe(1);

    // A second attempt increments the durable attempt count instead of
    // silently completing.
    await applyCancelSideEffects({
      orderId: "ord_pos",
      requestedBy: "customer:c1",
      reason: "order_cancelled",
    });
    expect(savedDocs["orders/ord_pos"].petpoojaCancelAttemptCount).toBe(2);
    expect(posSideEffectFailures(result)).toContain("pos_side_effect");
  });
});
