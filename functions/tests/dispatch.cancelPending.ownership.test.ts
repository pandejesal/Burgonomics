import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Regression tests for two pending-cancel ownership defects in
 * `dispatch.cancelPending`:
 *
 * 1. STALE RECORD: `pendingCancelBlocking` blocked on record state alone, so
 *    an unconfirmed record for booking A kept blocking an order that is
 *    already live on booking B (rebooked through any lane that did not
 *    rewrite the record). Ownership is per-booking: once the order's current
 *    binding provably names a different booking, the old record is stale.
 *    A truly released order (binding retired to null) must still block.
 *
 * 2. FALSE PROVIDER CONFIRMATION: `confirmPendingCancelFromProvider`
 *    confirmed the record when the EXPECTED id matched even though the
 *    booking the provider actually reported cancelled was a different one.
 *    The caller's expectation is not provider evidence.
 */

const { mockDb, store } = vi.hoisted(() => {
  const store: Record<string, any> = {};
  const mockDb: any = {
    collection: (_colName: string) => ({
      doc: (docId: string) => ({
        id: docId,
        get: async () => ({
          exists: !!store[docId],
          id: docId,
          data: () => store[docId],
        }),
        set: async (data: any) => {
          store[docId] = { ...(store[docId] || {}), ...data };
        },
      }),
    }),
    runTransaction: async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any) => ref.set(data),
      }),
  };
  return { mockDb, store };
});

vi.mock("firebase-admin/firestore", () => ({
  FieldValue: { serverTimestamp: () => "MOCK_TIMESTAMP" },
}));

vi.mock("../src/core/firebase", () => ({ db: mockDb }));

import {
  pendingCancelBlocking,
  confirmPendingCancelFromProvider,
  buildPendingCancelWrite,
} from "../src/modules/dispatch/dispatch.cancelPending";

const blockingRecord = (overrides: Record<string, any> = {}) => ({
  ...buildPendingCancelWrite({
    provider: "borzo",
    providerOrderId: "BZ-OLD",
    reason: "staff_cancelled",
    requestedBy: "Ops Asha",
  }),
  ...overrides,
});

beforeEach(() => {
  for (const k of Object.keys(store)) delete store[k];
});

describe("pendingCancelBlocking: stale records must not block a rebooked order", () => {
  it("still blocks a released order (binding retired, record unconfirmed)", () => {
    const order = {
      dispatchProvider: null,
      dispatchOrderId: null,
      porterOrderId: null,
      borzoOrderId: null,
      shadowfaxOrderId: null,
      dispatchPendingCancel: blockingRecord(),
    };
    expect(pendingCancelBlocking(order)).toMatchObject({
      provider: "borzo",
      providerOrderId: "BZ-OLD",
      state: "manual_required",
    });
  });

  it("does not block when the order is live on a different booking (stale record)", () => {
    const order = {
      dispatchProvider: "borzo",
      dispatchOrderId: "BZ-NEW",
      borzoOrderId: "BZ-NEW",
      dispatchPendingCancel: blockingRecord(),
    };
    expect(pendingCancelBlocking(order)).toBeNull();
  });

  it("does not block when only a per-provider alias names the new booking", () => {
    const order = {
      dispatchProvider: null,
      dispatchOrderId: null,
      shadowfaxOrderId: "SF-NEW",
      dispatchPendingCancel: blockingRecord(),
    };
    expect(pendingCancelBlocking(order)).toBeNull();
  });

  it("still blocks while the current binding IS the recorded booking", () => {
    const order = {
      dispatchProvider: "borzo",
      dispatchOrderId: "BZ-OLD",
      borzoOrderId: "BZ-OLD",
      dispatchPendingCancel: blockingRecord(),
    };
    expect(pendingCancelBlocking(order)).toMatchObject({ providerOrderId: "BZ-OLD" });
  });

  it("normalized ids (0012 vs 12) still count as the recorded booking", () => {
    const order = {
      dispatchProvider: "borzo",
      dispatchOrderId: "0012",
      dispatchPendingCancel: blockingRecord({ providerOrderId: "12" }),
    };
    expect(pendingCancelBlocking(order)).not.toBeNull();
  });

  it("confirmed records never block, stale or not", () => {
    const order = {
      dispatchProvider: "borzo",
      dispatchOrderId: "BZ-OLD",
      dispatchPendingCancel: blockingRecord({ state: "confirmed" }),
    };
    expect(pendingCancelBlocking(order)).toBeNull();
  });
});

describe("confirmPendingCancelFromProvider: only provider evidence confirms", () => {
  const seed = (record: Record<string, any>, extra: Record<string, any> = {}) => {
    store["ord_1"] = { dispatchProvider: null, dispatchOrderId: null, ...extra, dispatchPendingCancel: record };
  };

  it("confirms on an exact provider match and stamps the confirmation", async () => {
    seed(blockingRecord());
    const ok = await confirmPendingCancelFromProvider("ord_1", "borzo", "BZ-OLD", "provider_webhook");
    expect(ok).toBe(true);
    expect(store["ord_1"].dispatchPendingCancel).toMatchObject({
      state: "confirmed",
      confirmedBy: "provider_webhook",
      confirmedAt: "MOCK_TIMESTAMP",
      staffActionRequired: null,
    });
  });

  it("REGRESSION: refuses when the provider reported a DIFFERENT booking, even if the expected id matches the record", async () => {
    seed(blockingRecord());
    const ok = await confirmPendingCancelFromProvider(
      "ord_1",
      "borzo",
      "BZ-SOMEONE-ELSE",
      "provider_webhook",
      "BZ-OLD"
    );
    expect(ok).toBe(false);
    expect(store["ord_1"].dispatchPendingCancel.state).toBe("manual_required");
  });

  it("refuses when evidence matches but a supplied expected id does not", async () => {
    seed(blockingRecord());
    const ok = await confirmPendingCancelFromProvider(
      "ord_1",
      "borzo",
      "BZ-OLD",
      "provider_webhook",
      "BZ-OTHER"
    );
    expect(ok).toBe(false);
    expect(store["ord_1"].dispatchPendingCancel.state).toBe("manual_required");
  });

  it("refuses a different provider's cancellation for the same id", async () => {
    seed(blockingRecord());
    const ok = await confirmPendingCancelFromProvider("ord_1", "porter", "BZ-OLD", "provider_webhook");
    expect(ok).toBe(false);
    expect(store["ord_1"].dispatchPendingCancel.state).toBe("manual_required");
  });

  it("is idempotent: a replayed confirmation does not rewrite a confirmed record", async () => {
    seed(blockingRecord());
    expect(await confirmPendingCancelFromProvider("ord_1", "borzo", "BZ-OLD", "provider_webhook")).toBe(true);
    const first = { ...store["ord_1"].dispatchPendingCancel };
    expect(await confirmPendingCancelFromProvider("ord_1", "borzo", "BZ-OLD", "provider_webhook")).toBe(false);
    expect(store["ord_1"].dispatchPendingCancel).toEqual(first);
  });

  it("missing order resolves false instead of throwing", async () => {
    const ok = await confirmPendingCancelFromProvider("ord_missing", "borzo", "BZ-OLD", "provider_webhook");
    expect(ok).toBe(false);
  });
});
