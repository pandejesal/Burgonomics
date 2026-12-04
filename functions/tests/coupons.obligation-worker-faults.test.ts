import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COUPON_OBLIGATION_HOLD_MS } from "../src/modules/coupons/couponAuthority";

const h = vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  const docs = new Map<string, any>();
  const failReads = new Map<string, any>();
  const failWrites = new Map<string, any>();
  const DEL = "__DEL__";
  const copy = (v: any) => (v === undefined ? undefined : structuredClone(v));
  const apply = (path: string, data: any, merge?: boolean) => {
    if (failWrites.has(path)) {
      const err = failWrites.get(path);
      if (typeof err === "function") throw err();
      throw err;
    }
    const next: any = merge ? { ...(docs.get(path) ?? {}), ...copy(data) } : copy(data);
    if (next && typeof next === "object" && !Array.isArray(next)) {
      for (const [k, v] of Object.entries(next)) if (v === DEL) delete next[k];
    }
    docs.set(path, next);
  };
  const ref = (collection: string, id: string) => {
    const path = `${collection}/${id}`;
    return {
      id,
      path,
      get: async () => {
        if (failReads.has(path)) throw failReads.get(path);
        return { exists: docs.has(path), id, data: () => copy(docs.get(path)) };
      },
      set: async (data: any, o?: { merge?: boolean }) => apply(path, data, o?.merge),
      update: async (data: any) => apply(path, data, true),
    };
  };
  const query = (name: string) => {
    const q: any = {
      value: undefined as any,
      after: "",
      where(_f: string, _o: string, v: any) {
        q.value = v;
        return q;
      },
      orderBy() {
        return q;
      },
      startAfter(a: string) {
        q.after = a;
        return q;
      },
      limit(n: number) {
        return {
          get: async () => ({
            docs: [...docs.entries()]
              .filter(([p, d]) => p.startsWith(`${name}/`) && (q.value === undefined || d?.status === q.value))
              .filter(([p]) => p.slice(name.length + 1) > q.after)
              .sort(([a], [b]) => a.localeCompare(b))
              .slice(0, n)
              .map(([p, d]) => ({ id: p.slice(name.length + 1), data: () => copy(d) })),
          }),
        };
      },
    };
    return q;
  };
  const db: any = {
    collection: (name: string) => ({
      doc: (id: string) => ref(name, id),
      where: (f: string, o: string, v: any) => query(name).where(f, o, v),
    }),
    runTransaction: async (cb: any) => {
      const pending: Array<() => void> = [];
      let wrote = false;
      const tx = {
        get: async (r: any) => {
          if (wrote) throw new Error("READ_AFTER_WRITE");
          return r.get();
        },
        set: (r: any, d: any, o?: any) => {
          wrote = true;
          pending.push(() => apply(r.path, d, o?.merge));
        },
        update: (r: any, d: any) => {
          wrote = true;
          pending.push(() => apply(r.path, d, true));
        },
      };
      const out = await cb(tx);
      for (const w of pending) w();
      return out;
    },
  };
  return { docs, failReads, failWrites, db, DEL };
});

vi.mock("../src/core/errors", () => ({
  captureErrorSnapshot: vi.fn(async () => "snap_obligation_fault"),
}));

vi.mock("../src/core/firebase", () => ({ db: h.db }));

vi.mock("firebase-admin", () => {
  const firestore: any = vi.fn(() => h.db);
  firestore.FieldValue = {
    serverTimestamp: () => "TS",
    delete: () => h.DEL,
    increment: (n: number) => n,
  };
  return {
    default: {
      firestore: vi.fn(() => h.db),
      auth: vi.fn(() => ({})),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore,
    auth: vi.fn(() => ({})),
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

import { captureErrorSnapshot } from "../src/core/errors";
import { drainCouponObligations } from "../src/modules/coupons/couponObligationWorker";

const NOW = Date.UTC(2026, 10, 23);

describe("couponObligationWorker COUPON_REDEMPTION_READ_FAILED terminal flagging", () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    h.docs.clear();
    h.failReads.clear();
    h.failWrites.clear();
    vi.mocked(captureErrorSnapshot).mockClear();
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    errorSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it("writes ONE terminal flag on permanent COUPON_REDEMPTION_READ_FAILED and does not re-alert on subsequent ticks", async () => {
    const gateway = "rzp_perm_read_9";
    h.docs.set("coupon_obligations/ord_perm_9", {
      orderId: "ord_perm_9",
      gatewayOrderId: gateway,
      slotId: "ord_perm_9",
      version: 1,
      code: "SAVE20",
      customerId: "cust_1",
      status: "pending",
      createdAtMs: NOW - 60_000,
    });
    h.docs.set("orders/ord_perm_9", {
      paymentChannel: "razorpay",
      paymentStatus: "completed",
      payment: { status: "completed", razorpayOrderId: gateway },
      status: { code: "CONFIRMED" },
    });
    h.failReads.set(
      "coupon_redemptions/ord_perm_9",
      Object.assign(new Error("FAILED_PRECONDITION"), { code: 9 })
    );

    // No flag before first tick.
    expect(h.docs.get("coupon_conflicts/ord_perm_9")).toBeUndefined();
    expect(h.docs.get("coupon_obligations/ord_perm_9").status).toBe("pending");

    // First tick: 1 high snapshot, 1 terminal flag carrying firestoreCode, counted once.
    const first = await drainCouponObligations(10, { nowMs: NOW });
    expect(first.flagged).toBe(1);
    expect(first.committed).toBe(0);
    expect(captureErrorSnapshot).toHaveBeenCalledTimes(1);
    expect(h.docs.get("coupon_obligations/ord_perm_9")).toMatchObject({
      status: "flagged",
      reason: "obligation_coupon_unreadable",
    });
    const conflictAfterFirst = h.docs.get("coupon_conflicts/ord_perm_9");
    expect(conflictAfterFirst).toMatchObject({
      reason: "obligation_coupon_unreadable",
      state: "review",
      firestoreCode: 9,
      obligationId: "ord_perm_9",
    });

    // Second tick: still one flag, counted 0 times, and NO second snapshot/alert.
    const second = await drainCouponObligations(10, { nowMs: NOW });
    expect(second.flagged).toBe(0);
    expect(second.committed).toBe(0);
    expect(captureErrorSnapshot).toHaveBeenCalledTimes(1);
    expect(h.docs.get("coupon_conflicts/ord_perm_9")).toEqual(conflictAfterFirst);
  });

  it("keeps transient (code 14) errors retryable without writing a terminal flag", async () => {
    const gateway = "rzp_transient_14";
    h.docs.set("coupon_obligations/ord_trans_14", {
      orderId: "ord_trans_14",
      gatewayOrderId: gateway,
      slotId: "ord_trans_14",
      version: 1,
      code: "SAVE20",
      customerId: "cust_1",
      status: "pending",
      createdAtMs: NOW - COUPON_OBLIGATION_HOLD_MS,
    });
    h.docs.set("coupon_redemptions/ord_trans_14", {
      code: "SAVE20",
      orderId: "ord_trans_14",
      customerId: "cust_1",
      status: "committed",
      gatewayOrderId: gateway,
      version: 1,
      reservedAtMs: NOW - 120_000,
      expiresAtMs: NOW + 60_000,
    });
    h.docs.set("coupon_gateway_bindings/" + gateway, {
      orderId: "ord_trans_14",
      slotId: "ord_trans_14",
      gatewayOrderId: gateway,
      version: 1,
      code: "SAVE20",
      customerId: "cust_1",
    });
    h.docs.set("orders/ord_trans_14", {
      paymentChannel: "razorpay",
      paymentStatus: "completed",
      payment: { status: "completed", razorpayOrderId: gateway },
      status: { code: "CONFIRMED" },
    });

    // Transient Firestore error (code 14) when settling the obligation on tick 1.
    h.failWrites.set(
      "coupon_obligations/ord_trans_14",
      Object.assign(new Error("UNAVAILABLE"), { code: 14 })
    );

    const first = await drainCouponObligations(10, { nowMs: NOW });
    expect(first.flagged).toBe(1);
    expect(first.committed).toBe(0);
    expect(h.docs.get("coupon_obligations/ord_trans_14").status).toBe("pending");
    expect(h.docs.get("coupon_conflicts/ord_trans_14")).toBeUndefined();
    expect(captureErrorSnapshot).not.toHaveBeenCalled();

    // Clear transient fault: second tick retries and settles cleanly.
    h.failWrites.delete("coupon_obligations/ord_trans_14");
    const second = await drainCouponObligations(10, { nowMs: NOW });
    expect(second.committed).toBe(1);
    expect(second.flagged).toBe(0);
    expect(h.docs.get("coupon_obligations/ord_trans_14").status).toBe("settled");
    expect(h.docs.get("coupon_conflicts/ord_trans_14")).toBeUndefined();
  });
});
