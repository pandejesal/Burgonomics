import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * P1/P2 review fixes for cancelSideEffects:
 *  1. Provider derivation from per-provider aliases must only happen when
 *     dispatchOrderId is ABSENT. Previously the alias loop kept a foreign
 *     dispatchOrderId (`??=`) while deriving a different provider from the
 *     first alias found — pairing e.g. Shadowfax with a Borzo booking id
 *     and cancelling the wrong rider. Unknown carrier ⇒ fail closed.
 *  2. 'failed' is a terminal POS-cancel status (retry budget spent,
 *     dead-lettered with a staff alert). It must not also be a retryable
 *     outcome, or the side-effect obligation re-runs a dead cancel forever.
 */
const h = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const calls = { courier: [] as any[] };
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
  releaseCouponRedemption: vi.fn(async () => ({ released: true, code: "C1" })),
}));

import {
  applyCancelSideEffects,
  isRetryablePosCancelOutcome,
  POS_CANCEL_RETRYABLE_OUTCOMES,
} from "../src/modules/orders/cancelSideEffects";

beforeEach(() => {
  for (const k of Object.keys(savedDocs)) delete savedDocs[k];
  calls.courier = [];
  savedDocs["orders/ord1"] = {
    id: "ord1",
    status: { code: "CANCELLED", kind: "cancelled" },
    deliveryStatus: "dispatched",
  };
});

describe("provider derivation — never pair a derived provider with a foreign dispatchOrderId", () => {
  it("no dispatchProvider + Borzo dispatchOrderId + stale Shadowfax alias: cancels nobody", async () => {
    savedDocs["orders/ord1"] = {
      ...savedDocs["orders/ord1"],
      dispatchOrderId: "borzo-123",
      borzoOrderId: "borzo-123",
      shadowfaxOrderId: "s_old",
    };
    const result = await applyCancelSideEffects({ orderId: "ord1", requestedBy: "customer:c1" });
    expect(calls.courier).toHaveLength(0);
    expect(result.providerCancelAttempted).toBe(false);
    expect(result.providerCancelSkipped).toBe("no_live_booking");
  });

  it("unusable dispatchProvider + present dispatchOrderId: still fails closed", async () => {
    savedDocs["orders/ord1"] = {
      ...savedDocs["orders/ord1"],
      dispatchProvider: "dhl",
      dispatchOrderId: "b-1",
      shadowfaxOrderId: "s_old",
    };
    const result = await applyCancelSideEffects({ orderId: "ord1", requestedBy: "customer:c1" });
    expect(calls.courier).toHaveLength(0);
    expect(result.providerCancelSkipped).toBe("no_live_booking");
  });

  it("dispatchOrderId absent: provider still derived from the alias (unchanged)", async () => {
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

  it("valid provider + absent dispatchOrderId uses only that provider's alias", async () => {
    savedDocs["orders/ord1"] = {
      ...savedDocs["orders/ord1"],
      dispatchProvider: "borzo",
      borzoOrderId: "b9",
      shadowfaxOrderId: "s_old",
    };
    await applyCancelSideEffects({ orderId: "ord1", requestedBy: "customer:c1" });
    expect(calls.courier).toHaveLength(1);
    expect(calls.courier[0].provider).toBe("borzo");
    expect(calls.courier[0].providerOrderId).toBe("b9");
  });
});

describe("POS cancel outcomes — 'failed' is terminal, not retryable", () => {
  it("'failed' is not a retryable outcome", () => {
    expect(POS_CANCEL_RETRYABLE_OUTCOMES.has("failed")).toBe(false);
    expect(isRetryablePosCancelOutcome("failed")).toBe(false);
  });

  it("genuinely retryable outcomes remain retryable", () => {
    expect(isRetryablePosCancelOutcome("pending_retry")).toBe(true);
    expect(isRetryablePosCancelOutcome("helper_fault")).toBe(true);
    expect(isRetryablePosCancelOutcome("busy")).toBe(true);
    expect(isRetryablePosCancelOutcome(undefined)).toBe(false);
  });
});
