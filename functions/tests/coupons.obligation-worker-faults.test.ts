import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COUPON_OBLIGATION_HOLD_MS } from "../src/modules/coupons/couponAuthority";

const h = vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  const docs = new Map<string, any>();
  const failReads = new Map<string, any>();
  const failWrites = new Map<string, any>();
  const readCounts = new Map<string, number>();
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
        readCounts.set(path, (readCounts.get(path) ?? 0) + 1);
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
              .map(([p, d]) => {
                const id = p.slice(name.length + 1);
                return { id, ref: ref(name, id), data: () => copy(d) };
              }),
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
  return { docs, failReads, failWrites, readCounts, db, DEL };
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
import {
  COUPON_EXCEPTION_FAULT_CAP,
  COUPON_RELEASE_FAULT_FLAG_THRESHOLD,
  drainCouponObligations,
  nextExceptionFaultState,
} from "../src/modules/coupons/couponObligationWorker";

const NOW = Date.UTC(2026, 10, 23);

describe("couponObligationWorker COUPON_REDEMPTION_READ_FAILED terminal flagging", () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    h.docs.clear();
    h.failReads.clear();
    h.failWrites.clear();
    h.readCounts.clear();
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
    expect(first.left).toBe(1);
    expect(first.flagged).toBe(0);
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

  it("FIX 1: transient read fault (code 14) on a captured order leaves obligation pending with coupon_commit_unreadable note, then tick 2 commits and settles", async () => {
    const gateway = "rzp_trans_read_14";
    const liveExpiry = Math.max(NOW, Date.now()) + 3_600_000;
    h.docs.set("coupons/SAVE20", {
      code: "SAVE20",
      active: true,
      discountType: "flat",
      value: 20,
      minOrder: 0,
      totalCap: 10,
      perCustomerLimit: 5,
      branchScope: "all",
      customerScope: null,
    });
    h.docs.set("coupon_stats/SAVE20", {
      code: "SAVE20",
      committed: 0,
      reservations: { ord_trans_read_14: { expiresAtMs: liveExpiry } },
    });
    h.docs.set("coupon_customer_usage/SAVE20__cust_1", {
      code: "SAVE20",
      customerId: "cust_1",
      committed: 0,
      reservations: { ord_trans_read_14: { expiresAtMs: liveExpiry } },
    });
    h.docs.set("coupon_obligations/ord_trans_read_14", {
      orderId: "ord_trans_read_14",
      gatewayOrderId: gateway,
      slotId: "ord_trans_read_14",
      version: 1,
      code: "SAVE20",
      customerId: "cust_1",
      status: "pending",
      createdAtMs: NOW - 60_000,
    });
    h.docs.set("coupon_redemptions/ord_trans_read_14", {
      code: "SAVE20",
      orderId: "ord_trans_read_14",
      customerId: "cust_1",
      status: "reserved",
      gatewayOrderId: gateway,
      version: 1,
      reservedAtMs: NOW - 120_000,
      expiresAtMs: liveExpiry,
    });
    h.docs.set(`coupon_gateway_bindings/${gateway}`, {
      orderId: "ord_trans_read_14",
      slotId: "ord_trans_read_14",
      gatewayOrderId: gateway,
      version: 1,
      code: "SAVE20",
      customerId: "cust_1",
    });
    h.docs.set("orders/ord_trans_read_14", {
      paymentChannel: "razorpay",
      paymentStatus: "completed",
      payment: { status: "completed", razorpayOrderId: gateway },
      status: { code: "CONFIRMED" },
    });

    // Transient Firestore read fault (code 14 UNAVAILABLE) on the redemption doc.
    h.failReads.set(
      "coupon_redemptions/ord_trans_read_14",
      Object.assign(new Error("UNAVAILABLE"), { code: 14 })
    );

    const tick1 = await drainCouponObligations(10, { nowMs: NOW });
    expect(tick1.committed).toBe(0);
    expect(tick1.flagged).toBe(0);
    expect(tick1.left).toBe(1);
    expect(h.docs.get("coupon_obligations/ord_trans_read_14").status).toBe("pending");
    expect(h.docs.get("coupon_conflicts/ord_trans_read_14")).toMatchObject({
      reason: "coupon_commit_unreadable",
      readErrorCode: 14,
      state: "review",
    });
    expect(captureErrorSnapshot).not.toHaveBeenCalled();

    // Clear the transient read fault -> tick 2 retries, commits, and settles.
    h.failReads.delete("coupon_redemptions/ord_trans_read_14");
    const tick2 = await drainCouponObligations(10, { nowMs: NOW });
    expect(tick2.committed).toBe(1);
    expect(tick2.flagged).toBe(0);
    expect(h.docs.get("coupon_obligations/ord_trans_read_14").status).toBe("settled");
    expect(h.docs.get("coupon_redemptions/ord_trans_read_14").status).toBe("committed");
  });

  it("FIX 2 (worker): release.failed (code 9) writes obligation_release_failed note, increments left (not flagged), keeps pending, and emits one high snapshot", async () => {
    h.docs.set("coupon_obligations/ord_rel_fail_9", {
      orderId: "ord_rel_fail_9",
      code: "SAVE20",
      customerId: "cust_1",
      status: "pending",
      createdAtMs: NOW - 60_000,
    });
    h.docs.set("coupon_redemptions/ord_rel_fail_9", {
      code: "SAVE20",
      orderId: "ord_rel_fail_9",
      customerId: "cust_1",
      status: "reserved",
      reservedAtMs: NOW - 120_000,
      expiresAtMs: NOW + 60_000,
    });
    h.docs.set("orders/ord_rel_fail_9", {
      paymentStatus: "cancelled",
      status: { code: "CANCELLED" },
    });
    h.failReads.set(
      "coupon_redemptions/ord_rel_fail_9",
      Object.assign(new Error("FAILED_PRECONDITION"), { code: 9 })
    );

    const tick1 = await drainCouponObligations(10, { nowMs: NOW });
    expect(tick1.left).toBe(1);
    expect(tick1.flagged).toBe(0);
    expect(tick1.released).toBe(0);
    // LOW 5: release-failed note uses the already-known error without re-reading coupon_redemptions.
    expect(h.readCounts.get("coupon_redemptions/ord_rel_fail_9")).toBe(1);
    expect(h.docs.get("coupon_obligations/ord_rel_fail_9").status).toBe("pending");
    expect(h.docs.get("coupon_conflicts/ord_rel_fail_9")).toMatchObject({
      reason: "obligation_release_failed",
      code: "SAVE20",
      customerId: "cust_1",
      firestoreCode: 9,
      readErrorCode: 9,
      state: "review",
      releaseAlertedAtMs: NOW,
    });
    expect(captureErrorSnapshot).toHaveBeenCalledTimes(1);
    expect(vi.mocked(captureErrorSnapshot).mock.calls[0][0]).toMatchObject({
      severity: "high",
      orderId: "ord_rel_fail_9",
    });
    expect(JSON.stringify(vi.mocked(captureErrorSnapshot).mock.calls[0][0])).toContain("9");

    // Clear fault -> tick 2 releases cleanly without emitting a new snapshot.
    h.failReads.delete("coupon_redemptions/ord_rel_fail_9");
    vi.mocked(captureErrorSnapshot).mockClear();
    const tick2 = await drainCouponObligations(10, { nowMs: NOW });
    expect(tick2.released).toBe(1);
    expect(tick2.flagged).toBe(0);
    expect(h.docs.get("coupon_obligations/ord_rel_fail_9").status).toBe("released");
    expect(captureErrorSnapshot).not.toHaveBeenCalled();
  });

  it("releases (never commits) a coupon on a captured-then-refunded gateway order", async () => {
    // `paymentChannel: "razorpay"` is stamped at confirmation and never cleared
    // on refund. `isCaptured` used to treat that marker alone as a sale, so the
    // terminal/refund release branch was unreachable for every gateway order and
    // the drainer BURNED a coupon on a refunded sale.
    h.docs.set("coupon_obligations/ord_refund_coupon", {
      orderId: "ord_refund_coupon",
      code: "SAVE20",
      customerId: "cust_1",
      status: "pending",
      createdAtMs: NOW - 60_000,
    });
    h.docs.set("coupon_redemptions/ord_refund_coupon", {
      code: "SAVE20",
      orderId: "ord_refund_coupon",
      customerId: "cust_1",
      status: "reserved",
      reservedAtMs: NOW - 120_000,
      expiresAtMs: NOW + 60_000,
    });
    h.docs.set("orders/ord_refund_coupon", {
      paymentChannel: "razorpay",
      paymentStatus: "completed",
      status: { code: "REFUNDED", terminal: true },
      refundStatus: "refunded",
    });

    const tick = await drainCouponObligations(10, { nowMs: NOW });
    expect(tick.committed).toBe(0);
    expect(tick.released).toBe(1);
    expect(h.docs.get("coupon_obligations/ord_refund_coupon").status).toBe("released");
    expect(h.docs.get("coupon_redemptions/ord_refund_coupon").status).toBe("released");
  });

  it("flags a release fault that repeats on every sweep instead of holding the lane head for ever", async () => {
    h.docs.set("coupon_obligations/ord_rel_streak_9", {
      orderId: "ord_rel_streak_9",
      code: "SAVE20",
      customerId: "cust_streak",
      status: "pending",
      createdAtMs: NOW - 60_000,
    });
    h.docs.set("coupon_redemptions/ord_rel_streak_9", {
      code: "SAVE20",
      orderId: "ord_rel_streak_9",
      customerId: "cust_streak",
      status: "reserved",
      reservedAtMs: NOW - 120_000,
      expiresAtMs: NOW + 60_000,
    });
    h.docs.set("orders/ord_rel_streak_9", {
      paymentStatus: "cancelled",
      status: { code: "CANCELLED" },
    });
    h.failReads.set(
      "coupon_redemptions/ord_rel_streak_9",
      Object.assign(new Error("FAILED_PRECONDITION"), { code: 9 })
    );

    let last: any = null;
    for (let tick = 0; tick < COUPON_RELEASE_FAULT_FLAG_THRESHOLD; tick += 1) {
      last = await drainCouponObligations(10, { nowMs: NOW + tick * 60_000 });
    }
    expect(last.flagged).toBe(1);
    expect(h.docs.get("coupon_obligations/ord_rel_streak_9").status).toBe("flagged");
    expect(h.docs.get("coupon_conflicts/ord_rel_streak_9")).toMatchObject({
      reason: "obligation_release_fault_repeated",
    });
    // The flagged row no longer matches `status == "pending"`, so the next
    // sweep's page reaches the rows behind it.
    const after = await drainCouponObligations(10, { nowMs: NOW + 10 * 60_000 });
    expect(after.left).toBe(0);
  });

  it("cursor stops BEFORE the first unsettled row instead of parking it behind the page", async () => {
    // A full page used to advance the cursor to its last id no matter what.
    // A row that failed to settle therefore stayed `pending` BEHIND the cursor
    // while the lane kept filling - it could never be retried. The cursor now
    // stops at its predecessor (null when it is the head of the page).
    const seed = (orderId: string) => {
      h.docs.set(`coupon_obligations/${orderId}`, {
        orderId,
        code: "SAVE20",
        customerId: "cust_cursor",
        status: "pending",
        createdAtMs: NOW - 60_000,
      });
      h.docs.set(`coupon_redemptions/${orderId}`, {
        code: "SAVE20",
        orderId,
        customerId: "cust_cursor",
        status: "reserved",
        reservedAtMs: NOW - 120_000,
        expiresAtMs: NOW + 60_000,
      });
      h.docs.set(`orders/${orderId}`, {
        paymentStatus: "cancelled",
        status: { code: "CANCELLED" },
      });
    };
    seed("ord_a_ok");
    seed("ord_b_fail");
    seed("ord_c_ok");
    h.failReads.set(
      "coupon_redemptions/ord_b_fail",
      Object.assign(new Error("FAILED_PRECONDITION"), { code: 9 })
    );

    const tick1 = await drainCouponObligations(3, { nowMs: NOW });
    expect(tick1.released).toBe(2);
    expect(tick1.left).toBe(1);
    expect(h.docs.get("scheduler_cursors/coupon_obligations_v1")).toEqual({
      after: "ord_a_ok",
    });

    // Next tick resumes AT the failed row (the predecessor is the cursor).
    h.failReads.delete("coupon_redemptions/ord_b_fail");
    const tick2 = await drainCouponObligations(3, { nowMs: NOW });
    expect(tick2.released + tick2.flagged).toBeGreaterThanOrEqual(1);
    expect(h.docs.get("coupon_obligations/ord_b_fail").status).not.toBe("pending");
  });

  it("FIX 5: correlated read (code 7) + obligation-write fault reports stranded without re-reading failed doc and skips re-alerting on tick 2", async () => {
    const gateway = "rzp_corr_7";
    h.docs.set("coupon_obligations/ord_corr_7", {
      orderId: "ord_corr_7",
      gatewayOrderId: gateway,
      slotId: "ord_corr_7",
      version: 1,
      code: "SAVE20",
      customerId: "cust_1",
      status: "pending",
      createdAtMs: NOW - 60_000,
    });
    h.docs.set("orders/ord_corr_7", {
      paymentChannel: "razorpay",
      paymentStatus: "completed",
      payment: { status: "completed", razorpayOrderId: gateway },
      status: { code: "CONFIRMED" },
    });
    h.failReads.set(
      "coupon_redemptions/ord_corr_7",
      Object.assign(new Error("PERMISSION_DENIED"), { code: 7 })
    );
    h.failWrites.set(
      "coupon_obligations/ord_corr_7",
      Object.assign(new Error("PERMISSION_DENIED"), { code: 7 })
    );

    const tick1 = await drainCouponObligations(10, { nowMs: NOW });
    expect(tick1.stranded).toBe(1);
    expect(tick1.flagged).toBe(0);
    expect(tick1.committed).toBe(0);
    // Permanent-fault path did NOT do a 3rd read of the failed coupon_redemptions doc
    // (1 in commitCouponRedemption + 1 in readCouponRedemptionSafely = 2).
    expect(h.readCounts.get("coupon_redemptions/ord_corr_7")).toBe(2);
    expect(captureErrorSnapshot).toHaveBeenCalledTimes(1);
    expect(h.docs.get("coupon_conflicts/ord_corr_7")).toMatchObject({
      reason: "obligation_coupon_unreadable",
      firestoreCode: 7,
      stranded: true,
    });

    // Tick 2: obligation doc is still pending due to write fault, but conflict doc
    // marks it stranded -> worker skips re-alerting (no 2nd captureErrorSnapshot call!).
    const tick2 = await drainCouponObligations(10, { nowMs: NOW });
    expect(tick2.committed).toBe(0);
    expect(tick2.flagged).toBe(0);
    expect(tick2.stranded).toBe(1);
    expect(captureErrorSnapshot).toHaveBeenCalledTimes(1);
    expect(h.readCounts.get("coupon_redemptions/ord_corr_7")).toBe(2);
  });

  it("HIGH 1: persistent release fault across TWO ticks emits ONE captureErrorSnapshot, refreshes note, keeps pending with left >= 1", async () => {
    h.docs.set("coupon_obligations/ord_rel_persist_9", {
      orderId: "ord_rel_persist_9",
      code: "SAVE20",
      customerId: "cust_1",
      status: "pending",
      createdAtMs: NOW - 60_000,
    });
    h.docs.set("coupon_redemptions/ord_rel_persist_9", {
      code: "SAVE20",
      orderId: "ord_rel_persist_9",
      customerId: "cust_1",
      status: "reserved",
      reservedAtMs: NOW - 120_000,
      expiresAtMs: NOW + 60_000,
    });
    h.docs.set("orders/ord_rel_persist_9", {
      paymentStatus: "cancelled",
      status: { code: "CANCELLED" },
    });
    h.failReads.set(
      "coupon_redemptions/ord_rel_persist_9",
      Object.assign(new Error("FAILED_PRECONDITION"), { code: 9 })
    );

    const tick1 = await drainCouponObligations(10, { nowMs: NOW });
    expect(tick1.left).toBe(1);
    expect(tick1.flagged).toBe(0);
    expect(captureErrorSnapshot).toHaveBeenCalledTimes(1);
    expect(h.docs.get("coupon_obligations/ord_rel_persist_9").status).toBe("pending");
    expect(h.docs.get("coupon_conflicts/ord_rel_persist_9")).toMatchObject({
      reason: "obligation_release_failed",
      code: "SAVE20",
      customerId: "cust_1",
      firestoreCode: 9,
      state: "review",
      releaseAlertedAtMs: NOW,
    });

    // Fault STILL set across tick 2: no second captureErrorSnapshot call, note refreshed, row stays pending.
    const tick2 = await drainCouponObligations(10, { nowMs: NOW + 300_000 });
    expect(tick2.left).toBeGreaterThanOrEqual(1);
    expect(tick2.flagged).toBe(0);
    expect(h.docs.get("coupon_obligations/ord_rel_persist_9").status).toBe("pending");
    expect(h.docs.get("coupon_conflicts/ord_rel_persist_9")).toMatchObject({
      reason: "obligation_release_failed",
      code: "SAVE20",
      customerId: "cust_1",
      firestoreCode: 9,
      detectedAtMs: expect.any(Number),
      releaseAlertedAtMs: NOW,
    });
    expect(captureErrorSnapshot).toHaveBeenCalledTimes(1);
  });

  it("MEDIUM 3: permanent commit fault with both coupon_redemptions and coupon_conflicts reads failing dispatches ONE alert within TTL, keeps deterministic snapshotId, and re-alerts after 10m TTL", async () => {
    const gateway = "rzp_dual_read_fail";
    h.docs.set("coupon_obligations/ord_dual_fail", {
      orderId: "ord_dual_fail",
      gatewayOrderId: gateway,
      slotId: "ord_dual_fail",
      version: 1,
      code: "SAVE20",
      customerId: "cust_1",
      status: "pending",
      createdAtMs: NOW - 60_000,
    });
    h.docs.set("orders/ord_dual_fail", {
      paymentChannel: "razorpay",
      paymentStatus: "completed",
      payment: { status: "completed", razorpayOrderId: gateway },
      status: { code: "CONFIRMED" },
    });
    h.failReads.set(
      "coupon_redemptions/ord_dual_fail",
      Object.assign(new Error("PERMISSION_DENIED"), { code: 7 })
    );
    h.failReads.set(
      "coupon_conflicts/ord_dual_fail",
      Object.assign(new Error("UNAVAILABLE"), { code: 14 })
    );
    h.failWrites.set(
      "coupon_obligations/ord_dual_fail",
      Object.assign(new Error("PERMISSION_DENIED"), { code: 7 })
    );

    await drainCouponObligations(10, { nowMs: NOW });
    await drainCouponObligations(10, { nowMs: NOW + 60_000 });

    const calls = vi.mocked(captureErrorSnapshot).mock.calls;
    const dispatchedAlerts = calls.filter(([, opts]) => !opts?.suppressAlert);
    expect(dispatchedAlerts).toHaveLength(1);
    for (const [, opts] of calls) {
      expect(opts?.snapshotId).toBe("err_coupon_commit_perm_ord_dual_fail");
    }

    // After 10-minute suppression TTL elapses, a fresh alert is allowed.
    await drainCouponObligations(10, { nowMs: NOW + 10 * 60 * 1000 + 1 });
    const afterTtlDispatched = vi
      .mocked(captureErrorSnapshot)
      .mock.calls.filter(([, opts]) => !opts?.suppressAlert);
    expect(afterTtlDispatched).toHaveLength(2);
  });

  it("LOW 4: retryable holds (unreadable order, verifier error, capturable hold, uncertain, outer catch) increment left with flagged === 0", async () => {
    // 1. Unreadable order
    h.docs.set("coupon_obligations/ord_l4_order_err", {
      orderId: "ord_l4_order_err",
      code: "SAVE20",
      status: "pending",
      createdAtMs: NOW - 60_000,
    });
    h.failReads.set("orders/ord_l4_order_err", Object.assign(new Error("UNAVAILABLE"), { code: 14 }));
    const rOrder = await drainCouponObligations(10, { nowMs: NOW });
    expect(rOrder.left).toBe(1);
    expect(rOrder.flagged).toBe(0);
    expect(h.docs.get("coupon_conflicts/ord_l4_order_err")?.reason).toBe("obligation_order_unreadable");
    h.docs.clear();
    h.failReads.clear();

    // 2. Verifier error
    const oldCreated = NOW - COUPON_OBLIGATION_HOLD_MS - 7_200_000;
    const seedBound = (id: string, gw: string) => {
      h.docs.set(`coupon_obligations/${id}`, {
        orderId: id,
        gatewayOrderId: gw,
        slotId: id,
        version: 1,
        code: "SAVE20",
        status: "pending",
        createdAtMs: oldCreated,
      });
      h.docs.set(`orders/${id}`, { paymentStatus: "pending", status: { code: "PLACED" } });
    };
    seedBound("ord_l4_verr", "gw_verr");
    const rVerr = await drainCouponObligations(10, {
      nowMs: NOW,
      gatewayVerifier: async () => {
        throw new Error("gateway timeout");
      },
    });
    expect(rVerr.left).toBe(1);
    expect(rVerr.flagged).toBe(0);
    expect(h.docs.get("coupon_conflicts/ord_l4_verr")?.reason).toBe("obligation_verifier_error");
    h.docs.clear();

    // 3. Capturable hold
    seedBound("ord_l4_cap", "gw_cap");
    const rCap = await drainCouponObligations(10, {
      nowMs: NOW,
      gatewayVerifier: async (g) => ({ state: "capturable", gatewayOrderId: g, checkedAtMs: NOW }),
    });
    expect(rCap.left).toBe(1);
    expect(rCap.flagged).toBe(0);
    h.docs.clear();

    // 4. Uncertain hold
    seedBound("ord_l4_unc", "gw_unc");
    const rUnc = await drainCouponObligations(10, {
      nowMs: NOW,
      gatewayVerifier: async (g) => ({ state: "uncertain", gatewayOrderId: g, checkedAtMs: NOW, reason: "empty" }),
    });
    expect(rUnc.left).toBe(1);
    expect(rUnc.flagged).toBe(0);
    expect(h.docs.get("coupon_conflicts/ord_l4_unc")?.reason).toBe("obligation_gateway_uncertain");
    h.docs.clear();

    // 5. Outer catch (e.g. settleCouponObligation rejects on already-committed slot)
    h.docs.set("coupon_obligations/ord_l4_outer", {
      orderId: "ord_l4_outer",
      gatewayOrderId: "gw_outer",
      slotId: "ord_l4_outer",
      version: 1,
      code: "SAVE20",
      status: "pending",
      createdAtMs: NOW - 60_000,
    });
    h.docs.set("coupon_redemptions/ord_l4_outer", {
      code: "SAVE20",
      orderId: "ord_l4_outer",
      customerId: "cust_1",
      status: "committed",
      gatewayOrderId: "gw_outer",
      version: 1,
    });
    h.docs.set("coupon_gateway_bindings/gw_outer", {
      orderId: "ord_l4_outer",
      slotId: "ord_l4_outer",
      gatewayOrderId: "gw_outer",
      version: 1,
      code: "SAVE20",
      customerId: "cust_1",
    });
    h.docs.set("orders/ord_l4_outer", {
      paymentChannel: "razorpay",
      paymentStatus: "completed",
      payment: { status: "completed", razorpayOrderId: "gw_outer" },
      status: { code: "CONFIRMED" },
    });
    h.failWrites.set("coupon_obligations/ord_l4_outer", Object.assign(new Error("UNAVAILABLE"), { code: 14 }));
    const rOuter = await drainCouponObligations(10, { nowMs: NOW });
    expect(rOuter.left).toBe(1);
    expect(rOuter.flagged).toBe(0);
  });
});

describe("thrown-row exception cap (cursor starvation guard)", () => {
  it("caps after five thrown sweeps so a permanently failing row cannot pin the cursor", () => {
    // The row that throws on every sweep previously kept `firstUnsettledId` at
    // the head for ever. The cap turns it into an operator-visible flag and lets
    // the cursor move past it (asserted through the decision helper; the write
    // itself is the same merge-set the release-fault cap uses).
    expect(nextExceptionFaultState({ exceptionFaultCount: 0 })).toEqual({ attempts: 1, capped: false });
    expect(nextExceptionFaultState({ exceptionFaultCount: 3 })).toEqual({ attempts: 4, capped: false });
    expect(nextExceptionFaultState({ exceptionFaultCount: 4 })).toEqual({ attempts: 5, capped: true });
    expect(nextExceptionFaultState({})).toEqual({ attempts: 1, capped: false });
    expect(nextExceptionFaultState(null)).toEqual({ attempts: 1, capped: false });
    expect(COUPON_EXCEPTION_FAULT_CAP).toBe(5);
  });
});
