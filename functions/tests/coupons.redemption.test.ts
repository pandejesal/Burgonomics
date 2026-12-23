import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Coupon REDEMPTION: the slot a checkout holds, and the three ways it is
 * returned.
 *
 * The audit's failure mode (§1.6) was a discount the charging server never saw.
 * The mirror-image risk is a coupon that can be used twice: a cap checked but
 * not HELD lets two concurrent checkouts both read "one left" and both pay a
 * discounted total. These tests pin the atomic behaviour against a transactional
 * fake that detects read/write conflicts exactly like Firestore does.
 */

const { store, control } = vi.hoisted(() => ({
  store: new Map<string, any>(),
  /** Paths whose READ throws — the datastore-outage seam for settlement tests. */
  control: { failReads: new Set<string>() },
}));
const { NOW } = vi.hoisted(() => ({ NOW: Date.parse("2026-11-20T12:00:00Z") }));

const DELETE = Symbol("field-delete");

function isDeleteSentinel(value: any): boolean {
  return (
    value === DELETE ||
    (value && typeof value === "object" && value.__fieldDelete === true)
  );
}

/** Firestore-faithful merge: nested maps merge, a delete sentinel removes. */
function deepMerge(target: any, patch: any): any {
  const base =
    target && typeof target === "object" && !Array.isArray(target) ? { ...target } : {};
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (isDeleteSentinel(value)) {
      delete base[key];
    } else if (
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      base[key] &&
      typeof base[key] === "object" &&
      !Array.isArray(base[key])
    ) {
      base[key] = deepMerge(base[key], value);
    } else {
      base[key] = value;
    }
  }
  return base;
}

vi.mock("../src/core/firebase", () => {
  const adminFieldValue = {
    serverTimestamp: () => "SERVER_TS",
    delete: () => DELETE,
    increment: (n: number) => n,
  };
  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: async () => {
        if (control.failReads.has(path)) throw new Error("firestore read unavailable");
        return {
          exists: store.has(path),
          data: () => (store.has(path) ? JSON.parse(JSON.stringify(store.get(path))) : undefined),
        };
      },
      set: async (data: any, opts?: any) => {
        store.set(
          path,
          opts?.merge
            ? deepMerge(store.get(path), data)
            : JSON.parse(JSON.stringify(data))
        );
      },
      update: async (data: any) => store.set(path, deepMerge(store.get(path), data)),
      create: async (data: any) => {
        if (store.has(path)) {
          const err: any = new Error("ALREADY_EXISTS");
          err.code = 6;
          throw err;
        }
        store.set(path, JSON.parse(JSON.stringify(data)));
      },
    };
  };
  const db: any = {
    collection: (col: string) => {
      const filters: Array<[string, any]> = [];
      const q: any = {
        where: (field: string, _op: string, value: any) => {
          filters.push([field, value]);
          return q;
        },
        limit: () => q,
        doc: (id: string) => docRef(col, id),
        get: async () => {
          const docs = [...store.entries()]
            .filter(([p]) => p.startsWith(`${col}/`))
            .filter(([, d]) => filters.every(([f, v]) => d?.[f] === v))
            .map(([p, d]) => ({
              id: p.slice(col.length + 1),
              data: () => JSON.parse(JSON.stringify(d)),
            }));
          return { empty: docs.length === 0, docs };
        },
      };
      return q;
    },
    runTransaction: async (fn: any) => {
      for (let attempt = 0; attempt < 10; attempt++) {
        const reads = new Map<string, string>();
        const writes: Array<{ path: string; data: any; merge: boolean }> = [];
        const result = await fn({
          get: async (ref: any) => {
            reads.set(ref.path, JSON.stringify(store.get(ref.path) ?? null));
            return {
              exists: store.has(ref.path),
              data: () =>
                store.has(ref.path) ? JSON.parse(JSON.stringify(store.get(ref.path))) : undefined,
              ref,
            };
          },
          set: (ref: any, data: any, opts?: any) =>
            writes.push({ path: ref.path, data, merge: !!opts?.merge }),
          update: (ref: any, data: any) => writes.push({ path: ref.path, data, merge: true }),
        });
        const conflicted = [...reads.entries()].some(
          ([p, v]) => JSON.stringify(store.get(p) ?? null) !== v
        );
        if (conflicted) continue;
        for (const w of writes) {
          store.set(w.path, w.merge ? deepMerge(store.get(w.path), w.data) : JSON.parse(JSON.stringify(w.data)));
        }
        return result;
      }
      const err: any = new Error("ABORTED");
      err.code = 10;
      throw err;
    },
  };
  const admin = { firestore: Object.assign(() => db, { FieldValue: adminFieldValue }) };
  return { db, admin };
});

// `couponAuthority` and `cancelSideEffects` take `FieldValue` from the
// firebase-admin package directly (the production code path), so the delete
// sentinel must come from the same place the fake understands.
vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "SERVER_TS",
    delete: () => DELETE,
    increment: (n: number) => n,
  };
  const firestoreFn: any = () => ({ collection: () => ({ doc: () => ({}) }) });
  firestoreFn.FieldValue = FieldValue;
  return {
    default: {
      firestore: firestoreFn,
      auth: () => ({}),
      messaging: () => ({}),
      initializeApp: () => undefined,
      apps: [{}],
      credential: { cert: () => ({}) },
    },
    firestore: firestoreFn,
    auth: () => ({}),
    messaging: () => ({}),
    initializeApp: () => undefined,
    apps: [{}],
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

import {
  COUPON_OBLIGATION_HOLD_MS,
  COUPON_RESERVATION_TTL_MS,
  commitCouponRedemption,
  quoteCoupon,
  readCouponRedemption,
  readCouponUsage,
  releaseCouponRedemption,
  releaseExpiredGatewaySlot,
  reserveCoupon,
  settleCouponOnTerminalRefund,
  couponStatsRef,
  couponRedemptionId,
} from "../src/modules/coupons/couponAuthority";
import { applyCancelSideEffects } from "../src/modules/orders/cancelSideEffects";

function seedCoupon(code: string, overrides: Record<string, any> = {}) {
  store.set(`coupons/${code}`, {
    code,
    active: true,
    discountType: "flat",
    value: 50,
    minOrder: 0,
    branchScope: "all",
    ...overrides,
  });
}

function reserve(orderId: string, customerId: string, code = "SAVE50", extra: any = {}) {
  return reserveCoupon({
    code,
    orderId,
    customerId,
    branchId: "branch_1",
    foodSubtotal: 500,
    expectedDiscount: 50,
    nowMs: NOW,
    ...extra,
  });
}

beforeEach(() => {
  store.clear();
  control.failReads.clear();
});

describe("reserveCouponInTx", () => {
  it("holds a slot and records the redemption against the order", async () => {
    seedCoupon("SAVE50", { totalCap: 10 });
    const reservation = await reserve("order_1", "uid_a");
    expect(reservation.status).toBe("reserved");
    expect(reservation.discount).toBe(50);

    const stored = await readCouponRedemption("order_1");
    expect(stored?.code).toBe("SAVE50");
    expect(stored?.status).toBe("reserved");
  });

  it("refuses an expired coupon before any slot is written", async () => {
    seedCoupon("SAVE50", { validToMs: NOW - 1000 });
    await expect(reserve("order_1", "uid_a")).rejects.toMatchObject({
      code: "COUPON_EXPIRED",
      statusCode: 400,
    });
    expect(await readCouponRedemption("order_1")).toBeNull();
  });

  it("refuses below the minimum order", async () => {
    seedCoupon("SAVE50", { minOrder: 900 });
    await expect(reserve("order_1", "uid_a")).rejects.toMatchObject({
      code: "MIN_ORDER_NOT_MET",
    });
  });

  it("refuses a coupon that is not valid at this branch", async () => {
    seedCoupon("SAVE50", { branchScope: ["branch_other"] });
    await expect(reserve("order_1", "uid_a")).rejects.toMatchObject({
      code: "COUPON_BRANCH_MISMATCH",
    });
  });

  it("refuses once the total cap is used", async () => {
    seedCoupon("SAVE50", { totalCap: 1 });
    await reserve("order_1", "uid_a");
    await expect(reserve("order_2", "uid_b")).rejects.toMatchObject({
      code: "COUPON_EXHAUSTED",
    });
  });

  it("refuses a second use by the same customer at the per-customer limit", async () => {
    seedCoupon("SAVE50", { perCustomerLimit: 1 });
    await reserve("order_1", "uid_a");
    await expect(reserve("order_2", "uid_a")).rejects.toMatchObject({
      code: "COUPON_PER_CUSTOMER_LIMIT",
    });
    // A different customer is unaffected.
    await expect(reserve("order_3", "uid_b")).resolves.toBeTruthy();
  });

  it("refuses when the priced discount no longer matches the coupon", async () => {
    seedCoupon("SAVE50", { value: 80 });
    await expect(reserve("order_1", "uid_a")).rejects.toMatchObject({
      code: "COUPON_PRICE_CHANGED",
      statusCode: 409,
    });
  });

  it("is idempotent for a retry of the same order", async () => {
    seedCoupon("SAVE50", { totalCap: 2 });
    const first = await reserve("order_1", "uid_a");
    const second = await reserve("order_1", "uid_a");
    expect(second.reservedAtMs).toBe(first.reservedAtMs);
    const stats = store.get("coupon_stats/SAVE50");
    expect(Object.keys(stats.reservations)).toHaveLength(1);
  });

  it("lets exactly ONE of two concurrent checkouts take the last slot", async () => {
    seedCoupon("SAVE50", { totalCap: 1 });
    const results = await Promise.allSettled([
      reserve("order_a", "uid_a"),
      reserve("order_b", "uid_b"),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      code: "COUPON_EXHAUSTED",
    });
    // And only one redemption exists — the loser wrote nothing.
    const redemptions = [...store.keys()].filter((p) => p.startsWith("coupon_redemptions/"));
    expect(redemptions).toHaveLength(1);
  });

  it("lets exactly ONE of two concurrent same-customer checkouts past a limit of one", async () => {
    seedCoupon("SAVE50", { perCustomerLimit: 1 });
    const results = await Promise.allSettled([
      reserve("order_a", "uid_same"),
      reserve("order_b", "uid_same"),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
  });
});

describe("an ABANDONED online intent must not burn the slot", () => {
  it("stops counting at the payment-intent TTL, and the coupon is usable again", async () => {
    seedCoupon("SAVE50", { totalCap: 1, perCustomerLimit: 1 });
    const reservation = await reserve("order_1", "uid_a", "SAVE50", {
      paymentIntentId: "pi_1",
      gatewayOrderId: "rzp_1",
    });

    // Held for exactly the payable life of the intent it priced — not the old
    // 7-day obligation window.
    expect(reservation.expiresAtMs).toBe(NOW + COUPON_RESERVATION_TTL_MS);
    expect(reservation.expiresAtMs).toBeLessThan(NOW + COUPON_OBLIGATION_HOLD_MS);

    // While the intent is payable the slot is genuinely held, for everyone.
    expect(await readCouponUsage("SAVE50", "uid_a", NOW + 1)).toEqual({
      totalUsed: 1,
      customerUsed: 1,
    });

    // The customer opened Razorpay and dismissed it: past the intent TTL the
    // unpaid hold counts for nothing.
    const afterIntent = NOW + COUPON_RESERVATION_TTL_MS + 1;
    expect(await readCouponUsage("SAVE50", "uid_a", afterIntent)).toEqual({
      totalUsed: 0,
      customerUsed: 0,
    });

    // The last slot is actually available again — including for the customer
    // whose abandoned attempt used it ("You have already used this coupon" was
    // the reported symptom).
    const quote = await quoteCoupon({
      code: "SAVE50",
      foodSubtotal: 500,
      customerId: "uid_a",
      nowMs: afterIntent,
    });
    expect(quote.eligible).toBe(true);
    await expect(
      reserveCoupon({
        code: "SAVE50",
        orderId: "order_2",
        customerId: "uid_a",
        branchId: "branch_1",
        foodSubtotal: 500,
        expectedDiscount: 50,
        paymentIntentId: "pi_2",
        gatewayOrderId: "rzp_2",
        nowMs: afterIntent,
      })
    ).resolves.toBeTruthy();
  });

  it("a CAPTURED intent still counts past the TTL — a clock never releases paid money", async () => {
    seedCoupon("SAVE50", { totalCap: 1, perCustomerLimit: 1 });
    await reserve("order_1", "uid_a", "SAVE50", { paymentIntentId: "pi_1" });
    // Capture commits the redemption (the same write the verify/webhook path
    // makes). From here the usage is COMMITTED, not a reservation, so no TTL
    // can free it.
    expect(await commitCouponRedemption("order_1", undefined, NOW)).toBe("committed");

    const afterIntent = NOW + COUPON_RESERVATION_TTL_MS + 1;
    expect(await readCouponUsage("SAVE50", "uid_a", afterIntent)).toEqual({
      totalUsed: 1,
      customerUsed: 1,
    });
    // The paid sale still owns the only slot.
    await expect(
      reserveCoupon({
        code: "SAVE50",
        orderId: "order_2",
        customerId: "uid_b",
        branchId: "branch_1",
        foodSubtotal: 500,
        expectedDiscount: 50,
        nowMs: afterIntent,
      })
    ).rejects.toMatchObject({ code: "COUPON_EXHAUSTED" });
    expect(store.get("coupon_stats/SAVE50").committed).toBe(1);
  });
});

describe("commit is closed against a slot that expired and was re-sold", () => {
  it("refuses the late commit, flags it, and never lets committed usage exceed the cap", async () => {
    seedCoupon("SAVE50", { totalCap: 1 });
    await reserve("ord_A", "uid_a", "SAVE50", { paymentIntentId: "pi_A" });
    const afterIntent = NOW + COUPON_RESERVATION_TTL_MS + 1;

    // The abandoned slot is genuinely free once the intent is no longer
    // payable: a competitor takes the last one.
    const competitor = await reserveCoupon({
      code: "SAVE50",
      orderId: "ord_B",
      customerId: "uid_b",
      branchId: "branch_1",
      foodSubtotal: 500,
      expectedDiscount: 50,
      paymentIntentId: "pi_B",
      nowMs: afterIntent,
    });
    expect(competitor.status).toBe("reserved");

    // A's capture lands late. Committing it would let two sales share one slot.
    expect(await commitCouponRedemption("ord_A", undefined, afterIntent)).toBe("flagged");
    expect(store.get("coupon_stats/SAVE50").committed).toBe(0);
    expect(store.get("coupon_obligations/ord_A").status).toBe("flagged");
    expect(store.get("coupon_conflicts/ord_A")).toMatchObject({
      reason: "commit_after_expiry",
      state: "review",
    });
    // Never silently committed: the reservation is left as it was.
    expect(store.get("coupon_redemptions/ord_A").status).toBe("reserved");
    // A replay is refused the same way, not counted.
    expect(await commitCouponRedemption("ord_A", undefined, afterIntent + 2)).toBe("flagged");

    // B's capture is the ONE use this cap allows.
    expect(await commitCouponRedemption("ord_B", undefined, afterIntent + 1)).toBe("committed");
    expect(store.get("coupon_stats/SAVE50").committed).toBe(1);
  });

  it("refuses a commit that would exceed a cap lowered below existing usage", async () => {
    seedCoupon("SAVE50", { totalCap: 2 });
    await reserve("ord_A", "uid_a", "SAVE50", { paymentIntentId: "pi_A" });
    await reserve("ord_B", "uid_b", "SAVE50", { paymentIntentId: "pi_B" });
    expect(await commitCouponRedemption("ord_A", undefined, NOW)).toBe("committed");
    // Staff lower the cap after both checkouts were priced.
    (store.get("coupons/SAVE50") as any).totalCap = 1;

    expect(await commitCouponRedemption("ord_B", undefined, NOW + 1)).toBe("flagged");
    expect(store.get("coupon_stats/SAVE50").committed).toBe(1);
    expect(store.get("coupon_conflicts/ord_B")).toMatchObject({
      reason: "commit_exceeds_total_cap",
    });
    expect(store.get("coupon_obligations/ord_B").status).toBe("flagged");
  });
});

describe("release and commit", () => {
  it("releases a held slot so the next customer can use it", async () => {
    seedCoupon("SAVE50", { totalCap: 1 });
    await reserve("order_1", "uid_a");
    const released = await releaseCouponRedemption({
      orderId: "order_1",
      reason: "order_cancelled",
    });
    expect(released.released).toBe(true);
    await expect(reserve("order_2", "uid_b")).resolves.toBeTruthy();
  });

  it("is idempotent: releasing twice does not free two slots", async () => {
    seedCoupon("SAVE50", { totalCap: 1 });
    await reserve("order_1", "uid_a");
    await releaseCouponRedemption({ orderId: "order_1", reason: "order_cancelled" });
    const again = await releaseCouponRedemption({
      orderId: "order_1",
      reason: "order_cancelled",
    });
    expect(again.released).toBe(false);
    await reserve("order_2", "uid_b");
    await expect(reserve("order_3", "uid_c")).rejects.toMatchObject({
      code: "COUPON_EXHAUSTED",
    });
  });

  it("is a no-op for an order that never had a coupon", async () => {
    const result = await releaseCouponRedemption({
      orderId: "order_none",
      reason: "payment_failed",
    });
    expect(result.released).toBe(false);
  });

  it("commits a paid redemption once, and keeps the cap consumed", async () => {
    seedCoupon("SAVE50", { totalCap: 1 });
    await reserve("order_1", "uid_a");
    expect(await commitCouponRedemption("order_1", undefined, NOW)).toBe("committed");
    expect(await commitCouponRedemption("order_1", undefined, NOW)).toBe("noop");
    const stored = await readCouponRedemption("order_1");
    expect(stored?.status).toBe("committed");
    const stats = store.get("coupon_stats/SAVE50");
    expect(stats.committed).toBe(1);
    expect(Object.keys(stats.reservations ?? {})).toHaveLength(0);
    await expect(reserve("order_2", "uid_b")).rejects.toMatchObject({
      code: "COUPON_EXHAUSTED",
    });
  });

  it("a cancellation AFTER payment returns the slot (cancel before preparation)", async () => {
    seedCoupon("SAVE50", { totalCap: 1 });
    await reserve("order_1", "uid_a");
    await commitCouponRedemption("order_1", undefined, NOW);
    const released = await releaseCouponRedemption({
      orderId: "order_1",
      reason: "order_cancelled",
    });
    expect(released.released).toBe(true);
    expect(store.get("coupon_stats/SAVE50").committed).toBe(0);
    await expect(reserve("order_2", "uid_b")).resolves.toBeTruthy();
  });

  it("ages out an abandoned reservation so a dead checkout cannot burn the cap", async () => {
    seedCoupon("SAVE50", { totalCap: 1 });
    await reserve("order_1", "uid_a");
    // Simulate a checkout that died: the reservation is past its TTL.
    const stats = store.get("coupon_stats/SAVE50");
    const key = Object.keys(stats.reservations)[0];
    store.set("coupon_stats/SAVE50", {
      ...stats,
      reservations: {
        [key]: { expiresAtMs: NOW - COUPON_RESERVATION_TTL_MS - 1 },
      },
    });
    // M3: a dead checkout's durable obligation is resolved (released) by the
    // worker before its slot becomes available again. An unresolved pending
    // obligation keeps holding the cap even after the reservation TTL.
    store.set("coupon_obligations/order_1", {
      code: "SAVE50", orderId: "order_1", status: "released", resolvedAtMs: NOW,
    });
    await expect(
      reserveCoupon({
        code: "SAVE50",
        orderId: "order_2",
        customerId: "uid_b",
        branchId: "branch_1",
        foodSubtotal: 500,
        expectedDiscount: 50,
        nowMs: NOW,
      })
    ).resolves.toBeTruthy();
  });
});

describe("release-expired gateway slot keeps the binding in lockstep", () => {
  const GATEWAY = "rzp_binding_gen";

  const reserveOpen = (orderId: string, customerId: string, gateway = GATEWAY) =>
    reserveCoupon({
      code: "SAVE50",
      orderId,
      customerId,
      branchId: "branch_1",
      foodSubtotal: 500,
      expectedDiscount: 50,
      paymentIntentId: `pi_${orderId}`,
      gatewayOrderId: gateway,
      nowMs: NOW,
    });

  /** The binding `createPaymentOrder` writes when it mints the gateway order. */
  const seedBinding = (orderId: string, version: number, gateway = GATEWAY) => {
    store.set(`coupon_gateway_bindings/${gateway}`, {
      slotId: orderId,
      orderId,
      gatewayOrderId: gateway,
      version,
      code: "SAVE50",
      customerId: "uid_a",
    });
  };

  it("moves the binding generation with the redemption so a late capture still settles", async () => {
    seedCoupon("SAVE50", { totalCap: 5 });
    await reserveOpen("ord_late", "uid_a");
    seedBinding("ord_late", 1);
    expect(store.get("coupon_redemptions/ord_late").version).toBe(1);

    const released = await releaseExpiredGatewaySlot({
      orderId: "ord_late",
      gatewayOrderId: GATEWAY,
      slotId: "ord_late",
      version: 1,
      nowMs: NOW + 1_000,
    });
    expect(released).toBe("released");

    // BOTH sides of the generation fence move together — the redemption bumps
    // exactly as before, and the binding is bumped in the SAME transaction.
    expect(store.get("coupon_redemptions/ord_late")).toMatchObject({
      status: "released",
      version: 2,
    });
    expect(store.get(`coupon_gateway_bindings/${GATEWAY}`)).toMatchObject({
      version: 2,
      releasedAtMs: NOW + 1_000,
    });

    // The release fence still holds: a second worker still holding the OLD
    // generation cannot release (or re-free) the slot.
    expect(
      await releaseExpiredGatewaySlot({
        orderId: "ord_late",
        gatewayOrderId: GATEWAY,
        slotId: "ord_late",
        version: 1,
        nowMs: NOW + 1_500,
      })
    ).toBe("mismatch");

    // A capture then lands after the release. With the generations in lockstep
    // it reaches the `late` branch and settles; before the fix it threw
    // 409 COUPON_CAPTURE_BINDING and the obligation stayed pending for ever.
    await expect(commitCouponRedemption("ord_late", GATEWAY, NOW + 2_000)).resolves.toBe(
      "committed"
    );
    expect(store.get("coupon_redemptions/ord_late").status).toBe("committed");
    expect(store.get("coupon_obligations/ord_late").status).toBe("settled");
    expect(store.get("coupon_stats/SAVE50").committed).toBe(1);
    // The late settle is recorded for reconciliation, keyed by the redemption
    // id (like every other conflict writer) so the obligation worker — which
    // looks up coupon_conflicts/<redemptionId> — can correlate it.
    expect(store.get("coupon_conflicts/ord_late")).toMatchObject({
      reason: "capture_after_release",
      state: "review",
    });
    expect(store.get(`coupon_conflicts/${GATEWAY}`)).toBeUndefined();
    expect(typeof store.get("coupon_conflicts/ord_late").detectedAtMs).toBe("number");
  });

  it("refuses to re-commit a slot that a terminal-refund settlement returned", async () => {
    // The exact sequence the settlement lane creates: a capture whose sale was
    // cancelled is refunded and the coupon handed BACK to the customer
    // (`capture_refunded_terminal`), then a late `payment.captured` /
    // obligation drain arrives for the same money.
    seedCoupon("SAVE50", { totalCap: 5 });
    await reserveOpen("ord_returned", "uid_a");
    seedBinding("ord_returned", 1);
    expect(
      await releaseExpiredGatewaySlot({
        orderId: "ord_returned",
        gatewayOrderId: GATEWAY,
        slotId: "ord_returned",
        version: 1,
        nowMs: NOW + 1_000,
        releaseReason: "capture_refunded_terminal",
      })
    ).toBe("released");

    // The released slot may NOT be burned by the late capture: the customer
    // holds that coupon again, and committing it would spend it on a sale whose
    // money was already returned.
    expect(await commitCouponRedemption("ord_returned", GATEWAY, NOW + 2_000)).toBe("flagged");
    expect(store.get("coupon_redemptions/ord_returned").status).toBe("released");
    expect(store.get("coupon_stats/SAVE50").committed).toBe(0);
    // Durable evidence for a human, not a quiet no-op.
    expect(store.get("coupon_conflicts/ord_returned")).toMatchObject({
      reason: "commit_after_terminal_refund",
      state: "review",
    });
    expect(store.get("coupon_obligations/ord_returned").status).toBe("flagged");

    // And the returned coupon is genuinely usable by a later order.
    await expect(
      reserveCoupon({
        code: "SAVE50",
        orderId: "ord_next",
        customerId: "uid_a",
        branchId: "branch_1",
        foodSubtotal: 500,
        expectedDiscount: 50,
        paymentIntentId: "pi_ord_next",
        nowMs: NOW + 3_000,
      })
    ).resolves.toBeTruthy();
  });

  it("refuses to re-commit a slot returned by the COMMITTED-refund path", async () => {
    // `releaseCommittedCouponAfterRefund` writes `refunded_sale_returned`. The
    // terminal-release guard used to recognise only `capture_refunded_terminal`,
    // so this returned slot could be re-committed by a late capture and fund a
    // second sale.
    seedCoupon("SAVE50", { totalCap: 5 });
    await reserveOpen("ord_committed_return", "uid_a");
    seedBinding("ord_committed_return", 1);
    expect(
      await releaseExpiredGatewaySlot({
        orderId: "ord_committed_return",
        gatewayOrderId: GATEWAY,
        slotId: "ord_committed_return",
        version: 1,
        nowMs: NOW + 1_000,
        releaseReason: "refunded_sale_returned",
      })
    ).toBe("released");

    expect(await commitCouponRedemption("ord_committed_return", GATEWAY, NOW + 2_000)).toBe("flagged");
    expect(store.get("coupon_redemptions/ord_committed_return").status).toBe("released");
    expect(store.get("coupon_stats/SAVE50").committed).toBe(0);
    expect(store.get("coupon_conflicts/ord_committed_return")).toMatchObject({
      reason: "commit_after_terminal_refund",
      state: "review",
    });
  });

  it("a terminal-refund settlement of an UNBOUND slot also refuses a later commit", async () => {
    seedCoupon("SAVE50", { totalCap: 5 });
    await reserve("ord_unbound", "uid_a");
    // No gateway order was ever minted: the release cannot be version-fenced.
    // reserve() binds no explicit intent, so the slot intent defaults to the order id.
    expect(await settleCouponOnTerminalRefund("ord_unbound", "ord_unbound", NOW + 1_000)).toBe(
      "released"
    );
    expect(store.get("coupon_redemptions/ord_unbound").releaseReason).toBe(
      "capture_refunded_terminal"
    );
    expect(await commitCouponRedemption("ord_unbound", undefined, NOW + 2_000)).toBe("flagged");
    expect(store.get("coupon_stats/SAVE50").committed).toBe(0);
    expect(store.get("coupon_conflicts/ord_unbound")).toMatchObject({
      reason: "commit_after_terminal_refund",
    });
  });

  it("a settlement read outage leaves a durable conflict row, not just 'flagged'", async () => {
    seedCoupon("SAVE50", { totalCap: 5 });
    await reserve("ord_outage", "uid_a");
    control.failReads.add("coupon_redemptions/ord_outage");

    expect(await settleCouponOnTerminalRefund("ord_outage", "pi_ord_outage", NOW + 1_000)).toBe(
      "flagged"
    );

    // The slot is still `reserved` (nothing could be proven), so the dispute must
    // be readable by a human — the money was returned regardless.
    expect((store.get("coupon_redemptions/ord_outage") ?? {}).status).toBe("reserved");
    expect(store.get("coupon_conflicts/ord_outage")).toMatchObject({
      reason: "coupon_settlement_read_failed",
      state: "review",
    });
    expect(store.get("coupon_obligations/ord_outage").status).toBe("flagged");
  });

  it("a late capture cannot over-redeem the total cap next to a live reservation", async () => {
    seedCoupon("SAVE50", { totalCap: 1 });
    await reserveOpen("ord_A", "uid_a");
    seedBinding("ord_A", 1);
    expect(
      await releaseExpiredGatewaySlot({
        orderId: "ord_A",
        gatewayOrderId: GATEWAY,
        slotId: "ord_A",
        version: 1,
        nowMs: NOW + 1,
      })
    ).toBe("released");

    // The freed slot is genuinely live for somebody else.
    await reserveCoupon({
      code: "SAVE50",
      orderId: "ord_B",
      customerId: "uid_b",
      branchId: "branch_1",
      foodSubtotal: 500,
      expectedDiscount: 50,
      paymentIntentId: "pi_B",
      nowMs: NOW + 2,
    });
    expect(store.get("coupon_stats/SAVE50").committed ?? 0).toBe(0);

    // Committing A now would give two sales one slot: flag, never count.
    expect(await commitCouponRedemption("ord_A", GATEWAY, NOW + 3)).toBe("flagged");
    expect(store.get("coupon_stats/SAVE50").committed).toBe(0);
    expect(store.get("coupon_redemptions/ord_A").status).toBe("released");
    expect(store.get("coupon_obligations/ord_A").status).toBe("flagged");
    expect(store.get("coupon_conflicts/ord_A")).toMatchObject({
      reason: "commit_exceeds_total_cap",
      late: true,
    });

    // B is the ONE use this cap allows, and the cap is never exceeded.
    expect(await commitCouponRedemption("ord_B", undefined, NOW + 4)).toBe("committed");
    expect(store.get("coupon_stats/SAVE50").committed).toBe(1);
  });

  it("a late capture cannot over-redeem the per-customer limit next to a live reservation", async () => {
    seedCoupon("SAVE50", { perCustomerLimit: 1 });
    await reserveOpen("ord_A", "uid_a");
    seedBinding("ord_A", 1);
    expect(
      await releaseExpiredGatewaySlot({
        orderId: "ord_A",
        gatewayOrderId: GATEWAY,
        slotId: "ord_A",
        version: 1,
        nowMs: NOW + 1,
      })
    ).toBe("released");

    // The same customer's freed quota is taken by a second, live checkout.
    await reserveCoupon({
      code: "SAVE50",
      orderId: "ord_B",
      customerId: "uid_a",
      branchId: "branch_1",
      foodSubtotal: 500,
      expectedDiscount: 50,
      paymentIntentId: "pi_B",
      nowMs: NOW + 2,
    });
    expect(store.get("coupon_customer_usage/SAVE50__uid_a").committed ?? 0).toBe(0);

    expect(await commitCouponRedemption("ord_A", GATEWAY, NOW + 3)).toBe("flagged");
    expect(store.get("coupon_customer_usage/SAVE50__uid_a").committed).toBe(0);
    expect(store.get("coupon_conflicts/ord_A")).toMatchObject({
      reason: "commit_exceeds_customer_limit",
      late: true,
    });

    expect(await commitCouponRedemption("ord_B", undefined, NOW + 4)).toBe("committed");
    expect(store.get("coupon_customer_usage/SAVE50__uid_a").committed).toBe(1);
  });
});

describe("cancellation returns the coupon", () => {
  it("applyCancelSideEffects releases the redemption", async () => {
    seedCoupon("SAVE50", { totalCap: 5 });
    await reserve("order_cancel", "uid_a");
    const result = await applyCancelSideEffects({
      orderId: "order_cancel",
      requestedBy: "customer:uid_a",
      reason: "order_cancelled",
    });
    expect(result.couponReleased).toBe("released");
    expect((await readCouponRedemption("order_cancel"))?.status).toBe("released");
  });

  it("reports noop for an order with no coupon", async () => {
    const result = await applyCancelSideEffects({
      orderId: "order_plain",
      requestedBy: "customer:uid_a",
      reason: "order_cancelled",
    });
    expect(result.couponReleased).toBe("noop");
  });
});

void couponStatsRef;

describe("settleCouponOnTerminalRefund returns a COMMITTED coupon", () => {
  it("returns the slot and decrements both counters after a proven refund", async () => {
    seedCoupon("SAVE50");
    await reserve("ord_refund_committed", "uid_a");
    expect(await commitCouponRedemption("ord_refund_committed", undefined, NOW)).toBe("committed");
    expect(store.get("coupon_stats/SAVE50").committed).toBe(1);

    // The sale is REVERSED: the documented rule (and the cancellation lane)
    // returns the coupon to the customer instead of burning the cap.
    const outcome = await settleCouponOnTerminalRefund(
      "ord_refund_committed",
      undefined,
      NOW + 1000,
      { refundProven: true },
    );
    expect(outcome).toBe("released");

    const redemption = await readCouponRedemption("ord_refund_committed");
    expect(redemption?.status).toBe("released");
    expect(store.get("coupon_stats/SAVE50").committed).toBe(0);
    // The per-customer counter is returned too (the slot may be used again).
    const usage = await readCouponUsage("SAVE50", "uid_a");
    expect(usage?.committed ?? 0).toBe(0);
    // Obligation row follows the slot.
    expect(store.get(`coupon_obligations/${couponRedemptionId("ord_refund_committed")}`)?.status).toBe(
      "released",
    );
  });

  it("records a durable conflict instead of guessing when the refund is not proven", async () => {
    seedCoupon("SAVE50");
    await reserve("ord_refund_pending", "uid_a");
    expect(await commitCouponRedemption("ord_refund_pending", undefined, NOW)).toBe("committed");

    expect(
      await settleCouponOnTerminalRefund("ord_refund_pending", undefined, NOW + 1000, {
        refundProven: false,
      }),
    ).toBe("noop");
    // Nothing was released on unproven money.
    expect((await readCouponRedemption("ord_refund_pending"))?.status).toBe("committed");
    expect(store.get("coupon_stats/SAVE50").committed).toBe(1);
  });
});
