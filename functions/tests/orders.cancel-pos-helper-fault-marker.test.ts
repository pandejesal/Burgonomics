import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * recordPosCancelHelperFaultMarker must be transactional: it writes only when
 * the order (read inside the transaction) is non-terminal AND its POS cancel
 * lease is absent/expired — never stealing a live lease or overwriting a
 * terminal status another instance just reached.
 */
const h = vi.hoisted(() => {
  const savedDocs = new Map<string, any>();
  const state = {
    txCalls: 0,
    txSetCalls: 0,
    posMode: "throw" as "throw" | "throw_after_terminal" | "throw_after_live_lease",
  };
  const docRef = (col: string, id: string): any => {
    const path = `${col}/${id}`;
    return {
      id,
      get: async () => ({
        id,
        exists: savedDocs.has(path),
        data: () => (savedDocs.has(path) ? { ...savedDocs.get(path) } : undefined),
      }),
      set: async (data: any, opts?: any) => {
        savedDocs.set(
          path,
          opts?.merge && savedDocs.has(path) ? { ...savedDocs.get(path), ...data } : { ...data }
        );
      },
    };
  };
  const mockDb: any = {
    collection: (col: string) => ({ doc: (id: string) => docRef(col, id) }),
    runTransaction: async (fn: any) => {
      state.txCalls++;
      return fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => {
          state.txSetCalls++;
          return ref.set(data, opts);
        },
      });
    },
  };
  return { savedDocs, state, mockDb };
});
const { savedDocs, state } = h;

vi.mock("../src/core/errors", () => ({
  captureErrorSnapshot: vi.fn(async (_snap: any, opts?: { snapshotId?: string }) => {
    return opts?.snapshotId || "err_random";
  }),
}));

vi.mock("../src/core/firebase", () => ({ db: h.mockDb }));

vi.mock("../src/modules/dispatch/shadowfax.reconcile", () => ({
  recordAndAttemptProviderCancel: vi.fn(async () => ({ state: "cancelled" })),
}));

vi.mock("../src/modules/petpooja/orderCancel", () => ({
  requestPetpoojaOrderCancel: vi.fn(async (input: any) => {
    const path = `orders/${input.orderId}`;
    // Simulate another instance finishing / claiming between the POS call
    // starting and the marker transaction reading the order.
    if (state.posMode === "throw_after_terminal" && savedDocs.has(path)) {
      savedDocs.set(path, { ...savedDocs.get(path), petpoojaCancelStatus: "cancelled", petpoojaCancelClaimedAt: null });
    }
    if (state.posMode === "throw_after_live_lease" && savedDocs.has(path)) {
      savedDocs.set(path, { ...savedDocs.get(path), petpoojaCancelStatus: "processing", petpoojaCancelClaimedAt: Date.now() });
    }
    throw new Error("pos helper unavailable");
  }),
}));

vi.mock("../src/modules/customers/customerCoins", () => ({
  restoreRedeemedCoins: vi.fn(async () => ({ alreadyDone: true })),
}));

vi.mock("../src/modules/coupons/couponAuthority", () => ({
  couponRedemptionId: (orderId: string) => {
    const raw = String(orderId ?? "");
    if (!raw) return "";
    if (/^[A-Za-z0-9_-]+$/.test(raw)) return raw;
    return `~${Buffer.from(raw, "utf8").toString("base64url")}`;
  },
  releaseCouponRedemption: vi.fn(async () => ({ released: false })),
}));

import { applyCancelSideEffects } from "../src/modules/orders/cancelSideEffects";

const KEY = "orders/ord_marker";

function seed(patch: Record<string, any>): Record<string, any> {
  const doc = {
    status: { code: "CANCELLED", kind: "cancelled" },
    petpoojaCancelStatus: "pending",
    petpoojaCancelAttemptCount: 0,
    petpoojaCancelClaimedAt: null,
    ...patch,
  };
  savedDocs.set(KEY, doc);
  return { ...doc };
}

async function run() {
  return applyCancelSideEffects({
    orderId: "ord_marker",
    requestedBy: "customer:c1",
    reason: "order_cancelled",
  });
}

beforeEach(() => {
  savedDocs.clear();
  state.txCalls = 0;
  state.txSetCalls = 0;
  state.posMode = "throw";
});

describe("POS cancel helper-fault marker (transactional lease guard)", () => {
  it("writes pending_retry via a transaction when non-terminal and lease absent", async () => {
    seed({ petpoojaCancelAttemptCount: 2 });

    const result = await run();

    expect(result.posCancel).toBe("helper_fault");
    expect(state.txCalls).toBeGreaterThanOrEqual(1);
    expect(state.txSetCalls).toBe(1);
    const order = savedDocs.get(KEY);
    expect(order.petpoojaCancelStatus).toBe("pending_retry");
    expect(order.petpoojaCancelAttemptCount).toBe(3);
    expect(order.lastPetpoojaCancelError).toContain("pos helper unavailable");
    expect(order.petpoojaCancelLastAttemptAtMs).toBeGreaterThan(0);
    // prevAttempts=2 → 5 * 2^2 = 20 minutes.
    expect(order.petpoojaCancelNextRetryAtMs - order.petpoojaCancelLastAttemptAtMs).toBe(20 * 60_000);
    expect(order.petpoojaCancelClaimedAt).toBeNull();
  });

  it("does not steal a live lease (processing, claimed just now)", async () => {
    const before = seed({
      petpoojaCancelStatus: "processing",
      petpoojaCancelClaimedAt: Date.now(),
      petpoojaCancelAttemptCount: 1,
    });

    const result = await run();

    expect(result.posCancel).toBe("helper_fault");
    expect(state.txSetCalls).toBe(0);
    expect(savedDocs.get(KEY)).toEqual(before);
  });

  it("does not overwrite a terminal status (cancelled)", async () => {
    const before = seed({
      petpoojaCancelStatus: "cancelled",
      petpoojaCancelAttemptCount: 4,
      petpoojaCancelNextRetryAtMs: null,
    });

    const result = await run();

    expect(result.posCancel).toBe("helper_fault");
    expect(state.txSetCalls).toBe(0);
    expect(savedDocs.get(KEY)).toEqual(before);
  });

  it("takes over an expired lease (processing, claimed 11 minutes ago)", async () => {
    seed({
      petpoojaCancelStatus: "processing",
      petpoojaCancelClaimedAt: Date.now() - 11 * 60_000,
      petpoojaCancelAttemptCount: 0,
    });

    const result = await run();

    expect(result.posCancel).toBe("helper_fault");
    expect(state.txSetCalls).toBe(1);
    const order = savedDocs.get(KEY);
    expect(order.petpoojaCancelStatus).toBe("pending_retry");
    expect(order.petpoojaCancelAttemptCount).toBe(1);
    expect(order.petpoojaCancelClaimedAt).toBeNull();
  });

  it("race: another instance reaching cancelled during the POS call is not overwritten", async () => {
    state.posMode = "throw_after_terminal";
    seed({ petpoojaCancelAttemptCount: 2 });

    const result = await run();

    expect(result.posCancel).toBe("helper_fault");
    expect(state.txSetCalls).toBe(0);
    const order = savedDocs.get(KEY);
    expect(order.petpoojaCancelStatus).toBe("cancelled");
    expect(order.petpoojaCancelAttemptCount).toBe(2);
  });

  it("race: another instance claiming the lease during the POS call is not stolen", async () => {
    state.posMode = "throw_after_live_lease";
    seed({ petpoojaCancelAttemptCount: 2 });

    const result = await run();

    expect(result.posCancel).toBe("helper_fault");
    expect(state.txSetCalls).toBe(0);
    const order = savedDocs.get(KEY);
    expect(order.petpoojaCancelStatus).toBe("processing");
    expect(order.petpoojaCancelAttemptCount).toBe(2);
    expect(order.petpoojaCancelClaimedAt).toBeGreaterThan(0);
  });
});
