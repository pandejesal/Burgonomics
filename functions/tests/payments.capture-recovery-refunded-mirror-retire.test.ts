import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * W6-R6-F1 (P3) — a row whose NESTED gate says `refunded` must also have its
 * top-level scan mirror retired.
 *
 * The sweep's refunded branch settled the coupon and `continue`d. The mirror
 * that got the row scanned (`refund_pending` / `refund_failed` /
 * `refund_exhausted` / `checking` / `fulfillable`) was left behind, and nothing
 * else ever rewrites it: the money decision is terminal, so no channel ran
 * again and the row was re-read and re-settled on EVERY tick for ever.
 *
 * The fix persists the truthful terminal mirror (`captureFulfillmentState:
 * "refunded"`, idempotent merge, `updatedAt` beside it) so the NEXT sweep's
 * equality scan no longer returns the row. Money behavior is unchanged: the
 * terminal branch still wins before any attempt-budget reasoning.
 */
const { mockDb, docs, writeLog, control, snapshots, couponCalls } = vi.hoisted(() => {
  process.env.OTP_HMAC_SECRET = "test_otp_refunded_mirror";

  const docs = new Map<string, any>();
  const writeLog: Array<{ path: string; data: any; merge?: boolean }> = [];
  const snapshots: any[] = [];
  const couponCalls: any[] = [];
  const control: any = {
    /** Simulate a runtime without `db.runTransaction`. */
    withoutTransaction: false,
  };

  const clone = (v: any) => JSON.parse(JSON.stringify(v));
  const mergeMaps = (base: any, patch: any): any => {
    const out = { ...base };
    for (const [k, v] of Object.entries(patch)) {
      out[k] =
        v && typeof v === "object" && !Array.isArray(v)
          ? mergeMaps(base?.[k] || {}, v)
          : v;
    }
    return out;
  };
  const applyWrite = (path: string, data: any, merge?: boolean) => {
    docs.set(path, clone(merge ? mergeMaps(docs.get(path) || {}, data) : data));
    writeLog.push({ path, data: clone(data), merge: !!merge });
  };

  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: async () => ({
        exists: docs.has(path),
        data: () => (docs.has(path) ? clone(docs.get(path)) : undefined),
        ref: docRef(col, id),
      }),
      set: async (data: any, opts?: any) => applyWrite(path, data, !!opts?.merge),
      update: async (data: any) => applyWrite(path, data, true),
      delete: async () => void docs.delete(path),
    };
  };

  const getByPath = (obj: any, path: string) =>
    obj != null && Object.prototype.hasOwnProperty.call(obj, path)
      ? obj[path]
      : path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), obj);

  const collectionMock = (colName: string) => {
    const filters: Array<{ field: string; value: any }> = [];
    let limitN: number | null = null;
    let afterId: string | null = null;
    const q: any = {
      where: (field: string, _op: string, value: any) => {
        filters.push({ field, value });
        return q;
      },
      orderBy: (field: any) => {
        const name = typeof field === "string" ? field : "__name__";
        if (name !== "__name__") throw new Error(`Unsupported fake order: ${name}`);
        return q;
      },
      startAfter: (cursor: any) => {
        afterId = String(typeof cursor === "string" ? cursor : cursor?.id ?? "");
        return q;
      },
      limit: (n: number) => {
        limitN = typeof n === "number" && Number.isFinite(n) ? Math.max(0, Math.floor(n)) : null;
        return q;
      },
      get: async () => {
        const all = [...docs.entries()]
          .filter(([p]) => p.startsWith(`${colName}/`))
          .filter(([, d]) => filters.every((f) => getByPath(d, f.field) === f.value))
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([p, d]) => {
            const id = p.slice(colName.length + 1);
            return { id, ref: docRef(colName, id), data: () => clone(d) };
          });
        const after = afterId === null ? all : all.filter((d) => d.id > afterId!);
        const found = limitN === null ? after : after.slice(0, limitN);
        return { empty: found.length === 0, size: found.length, docs: found };
      },
      doc: (docId?: string) =>
        docRef(colName, docId || `auto_${Math.random().toString(36).slice(2, 8)}`),
    };
    return q;
  };

  const runTransaction = async (fn: (tx: any) => any): Promise<any> => {
    for (let tries = 0; tries <= 8; tries++) {
      const reads = new Map<string, string>();
      const writes: Array<{ path: string; data: any; merge?: boolean }> = [];
      const tx = {
        get: async (ref: any) => {
          reads.set(ref.path, JSON.stringify(docs.get(ref.path) ?? null));
          const data = docs.get(ref.path);
          return {
            exists: data !== undefined,
            data: () => (data === undefined ? undefined : clone(data)),
            ref,
          };
        },
        set: (ref: any, data: any, opts?: any) =>
          void writes.push({ path: ref.path, data, merge: !!opts?.merge }),
        update: (ref: any, data: any) => void writes.push({ path: ref.path, data, merge: true }),
      };
      const result = await fn(tx);
      if ([...reads.entries()].some(([p, v]) => JSON.stringify(docs.get(p) ?? null) !== v)) continue;
      for (const w of writes) applyWrite(w.path, w.data, w.merge);
      return result;
    }
    const err: any = new Error("ABORTED");
    err.code = 10;
    throw err;
  };

  const mockDb: any = {
    collection: collectionMock,
    get runTransaction() {
      return control.withoutTransaction ? undefined : runTransaction;
    },
  };

  return { mockDb, docs, writeLog, control, snapshots, couponCalls };
});

vi.mock("../src/core/firebase", () => ({ db: mockDb }));

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TS",
    increment: (n: number) => n,
    arrayUnion: (i: any) => [i],
    delete: () => "MOCK_DELETE",
  };
  const f: any = vi.fn(() => mockDb);
  f.FieldValue = FieldValue;
  f.FieldPath = { documentId: () => "__name__" };
  return {
    default: {
      firestore: f,
      auth: vi.fn(() => ({})),
      messaging: vi.fn(() => ({})),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore: f,
    auth: vi.fn(() => ({})),
    messaging: vi.fn(() => ({})),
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

// Coupon settlement is the money-side action of the very branch under test, so
// it is recorded instead of being inert: the fix must NOT change how often the
// slot is settled while the row is still scanned.
vi.mock("../src/modules/coupons/couponAuthority", () => ({
  commitCouponForFulfilledCapture: vi.fn(async () => "none"),
  settleCouponOnTerminalRefund: vi.fn(async (orderId: string, intent: any, at: any, opts: any) => {
    couponCalls.push({ orderId, intent, at, opts });
    return "none";
  }),
  flagCouponConflict: vi.fn(async () => "none"),
}));

vi.mock("../src/modules/payments/razorpay.service", () => ({
  pushConfirmedOrderToPos: vi.fn(async () => undefined),
}));

vi.mock("../src/core/errors", async (io) => {
  const actual = await io<any>();
  return {
    ...actual,
    captureErrorSnapshot: vi.fn(async (snapshot: any, opts?: any) => {
      snapshots.push({ ...snapshot, __snapshotId: opts?.snapshotId ?? null });
      return "snap_1";
    }),
  };
});

import { recoverStuckCaptureFulfilments } from "../src/modules/payments/captureRecovery";
import {
  CAPTURE_GATE_MAX_ATTEMPTS,
  CAPTURE_RECOVERY_AFTER_MS,
} from "../src/modules/payments/captureFulfillment";

const BRANCH = "branch_refunded_mirror";
const ITEMS = [{ id: "p1", productId: "p1", name: "Burger", price: 100, quantity: 1 }];

const orderPath = (id: string) => `orders/${id}`;
const orderOf = (id: string) => docs.get(orderPath(id));
const orderWritesOf = (id: string) =>
  writeLog.filter((w) => w.path === orderPath(id));
const mirrorWriteOf = (id: string) =>
  orderWritesOf(id).filter((w) => w.data?.captureFulfillmentState === "refunded").at(-1);

/**
 * A paid order whose NESTED gate already recorded the terminal refund, while
 * the top-level mirror still names a recovery lane — the row the sweep keeps
 * re-scanning. `attempts` is at the budget on purpose: the terminal branch must
 * still win over the budget reasoning (the `refunded` write preserves the
 * attempts that preceded it).
 */
function seedRefundedRowInLane(
  orderId: string,
  lane: "refund_failed" | "refund_pending" | "refund_exhausted" | "checking" | "fulfillable",
  over: Record<string, any> = {}
) {
  const paymentId = `pay_${orderId}`;
  docs.set(orderPath(orderId), {
    id: orderId,
    customerId: "cust_refunded",
    userId: "cust_refunded",
    branchId: BRANCH,
    orderType: "delivery",
    items: ITEMS,
    couponIntentId: `ci_${orderId}`,
    payment: {
      method: "online",
      status: "completed",
      razorpayPaymentId: paymentId,
      razorpayOrderId: `rzp_${orderId}`,
      capturedAmountPaise: 10000,
    },
    pricing: { grandTotal: 100, split: { branchTransferPaise: 10000 } },
    paymentStatus: "completed",
    status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
    captureFulfillment: {
      state: "refunded",
      paymentId,
      atMs: Date.now() - CAPTURE_RECOVERY_AFTER_MS - 60_000,
      attempts: CAPTURE_GATE_MAX_ATTEMPTS,
      refundId: `rfnd_${orderId}`,
    },
    captureFulfillmentState: lane,
    ...over,
  });
  return paymentId;
}

beforeEach(() => {
  for (const key of [...docs.keys()]) docs.delete(key);
  writeLog.length = 0;
  snapshots.length = 0;
  couponCalls.length = 0;
  control.withoutTransaction = false;
  docs.set(`branches/${BRANCH}`, { id: BRANCH, isOpen: true, packagingFee: 0, monthlyFee: 0 });
  docs.set("products/p1", { id: "p1", name: "Burger", price: 100, inStock: true });
});

afterEach(() => {
  control.withoutTransaction = false;
});

describe("capture recovery — refunded rows leave the scan lane", () => {
  it("persists the refunded mirror after settling the coupon (budget does not override terminal)", async () => {
    const paymentId = seedRefundedRowInLane("ord_refunded_lane", "refund_pending");
    // The row must be in the lane the buggy code kept re-scanning.
    expect(orderOf("ord_refunded_lane").captureFulfillmentState).toBe("refund_pending");

    const stats = await recoverStuckCaptureFulfilments();

    expect(stats.scanned).toBe(1);
    expect(stats.refunded).toBe(1);
    expect(stats.completed).toBe(1);
    expect(stats.failed).toBe(0);

    // The coupon slot is still settled as proven-refunded — money behavior is
    // unchanged by the retirement.
    expect(couponCalls).toHaveLength(1);
    expect(couponCalls[0].orderId).toBe("ord_refunded_lane");
    expect(couponCalls[0].intent).toBe("ci_ord_refunded_lane");
    expect(couponCalls[0].opts).toEqual({ refundProven: true });

    // The truthful terminal mirror lands…
    const order = orderOf("ord_refunded_lane");
    expect(order.captureFulfillmentState).toBe("refunded");
    const mirrorWrite = mirrorWriteOf("ord_refunded_lane");
    expect(mirrorWrite).toBeTruthy();
    expect(mirrorWrite?.merge).toBe(true);
    expect(mirrorWrite?.data).toMatchObject({
      captureFulfillmentState: "refunded",
      updatedAt: "MOCK_TS",
    });
    // …the nested record is untouched (still the authority)…
    expect(order.captureFulfillment).toMatchObject({
      state: "refunded",
      paymentId,
      attempts: CAPTURE_GATE_MAX_ATTEMPTS,
    });
    // …and the spent budget did NOT relabel the terminal success as exhausted.
    expect(
      orderWritesOf("ord_refunded_lane").some(
        (w) => w.data?.captureFulfillmentState === "refund_exhausted"
      )
    ).toBe(false);
  });

  it("is replay-idempotent: the next sweep scans 0 and writes nothing for that row", async () => {
    seedRefundedRowInLane("ord_refunded_replay", "refund_failed");

    const first = await recoverStuckCaptureFulfilments();
    expect(first.scanned).toBe(1);
    const writesAfterFirst = orderWritesOf("ord_refunded_replay").length;
    const couponCallsAfterFirst = couponCalls.length;
    expect(writesAfterFirst).toBe(1);

    const second = await recoverStuckCaptureFulfilments();

    // The lane is empty now: the mirror excludes the row from every scan.
    expect(second.scanned).toBe(0);
    expect(second.refunded).toBe(0);
    expect(orderWritesOf("ord_refunded_replay")).toHaveLength(writesAfterFirst);
    expect(couponCalls).toHaveLength(couponCallsAfterFirst);
    expect(orderOf("ord_refunded_replay").captureFulfillmentState).toBe("refunded");
  });

  it("retires a stale `checking` lane row whose nested gate is already refunded", async () => {
    seedRefundedRowInLane("ord_refunded_checking", "checking");

    const stats = await recoverStuckCaptureFulfilments();

    expect(stats.refunded).toBe(1);
    expect(orderOf("ord_refunded_checking").captureFulfillmentState).toBe("refunded");
  });

  it("still retires the mirror without runTransaction (marker only, no queue stamp)", async () => {
    control.withoutTransaction = true;
    seedRefundedRowInLane("ord_refunded_no_tx", "refund_pending");

    const stats = await recoverStuckCaptureFulfilments();

    expect(stats.refunded).toBe(1);
    const order = orderOf("ord_refunded_no_tx");
    expect(order.captureFulfillmentState).toBe("refunded");
    // Nothing may be inferred about the POS lane from a refunded capture.
    expect(order.petpoojaStatus).toBeUndefined();
    expect(order.petpoojaSyncStatus).toBeUndefined();
  });
});

/**
 * W7-R6-F3 (P3) — the refunded branch must ALSO stand the OPS side down.
 *
 * A late capture refund (or an externally settled capture) left a permanent
 * `captureStall` counter on the order and an open `needs_review` case in
 * `unmatched_payments` with a live escalation alert — for money that had
 * already been returned. The sweep now retires the case through
 * `markCaseRefundedExternally` (superseding an undelivered alert) and nulls the
 * stall counter in a fresh-read transaction.
 */
describe("capture recovery — refunded rows stand the ops case down", () => {
  const casePath = (paymentId: string) => `unmatched_payments/ump_gate_${paymentId}`;
  const caseOf = (paymentId: string) => docs.get(casePath(paymentId));

  const STALL = {
    sinceMs: 1,
    lastState: "refund_pending",
    count: 3,
    escalatedAtMs: 0,
  };

  it("settles an open ops case and clears captureStall for an already-refunded row", async () => {
    const paymentId = seedRefundedRowInLane("ord_refunded_case", "refund_pending", {
      captureStall: { ...STALL },
    });
    docs.set(casePath(paymentId), {
      orderId: "ord_refunded_case",
      razorpayPaymentId: paymentId,
      status: "needs_review",
      alertDelivery: {
        state: "pending",
        attempts: 2,
        alertKind: "stuck_decision",
        leaseUntilMs: 0,
        nextAttemptAtMs: 0,
      },
    });

    const stats = await recoverStuckCaptureFulfilments();

    expect(stats.refunded).toBe(1);
    expect(stats.completed).toBe(1);
    expect(stats.failed).toBe(0);

    // The scan lane is retired AND the stall counter is gone: nothing pages
    // staff about a decision that no longer exists.
    const order = orderOf("ord_refunded_case");
    expect(order.captureFulfillmentState).toBe("refunded");
    expect(order.captureStall).toBeNull();

    const caseDoc = caseOf(paymentId);
    expect(caseDoc?.status).toBe("refunded_externally");
    expect(caseDoc?.staffAction).toBe("refund_already_issued_do_not_confirm");
    expect(caseDoc?.alertDelivery?.state).toBe("superseded");
    expect(caseDoc?.alertDelivery?.lastError).toBe("refunded_externally");
    // Money behavior is unchanged: the coupon slot is still settled as proven.
    expect(couponCalls).toHaveLength(1);
    expect(couponCalls[0].opts).toEqual({ refundProven: true });
  });

  it("leaves a DELIVERED alert untouched (staff may already hold the page)", async () => {
    const paymentId = seedRefundedRowInLane("ord_refunded_delivered", "refund_failed", {
      captureStall: { ...STALL },
    });
    docs.set(casePath(paymentId), {
      orderId: "ord_refunded_delivered",
      razorpayPaymentId: paymentId,
      status: "needs_review",
      alertDelivery: {
        state: "delivered",
        attempts: 1,
        alertKind: "stuck_decision",
        deliveredAtMs: 12345,
      },
    });

    await recoverStuckCaptureFulfilments();

    const caseDoc = caseOf(paymentId);
    expect(caseDoc?.status).toBe("refunded_externally");
    expect(caseDoc?.alertDelivery?.state).toBe("delivered");
    expect(caseDoc?.alertDelivery?.deliveredAtMs).toBe(12345);
    expect(orderOf("ord_refunded_delivered").captureStall).toBeNull();
  });

  it("never rewrites a case staff already settled", async () => {
    const paymentId = seedRefundedRowInLane("ord_refunded_resolved", "refund_pending", {
      captureStall: { ...STALL },
    });
    docs.set(casePath(paymentId), {
      orderId: "ord_refunded_resolved",
      razorpayPaymentId: paymentId,
      status: "resolved",
      staffAction: "refunded_by_staff",
    });

    await recoverStuckCaptureFulfilments();

    const caseDoc = caseOf(paymentId);
    expect(caseDoc?.status).toBe("resolved");
    expect(caseDoc?.staffAction).toBe("refunded_by_staff");
    // The stall counter still clears: the refund is terminal either way.
    expect(orderOf("ord_refunded_resolved").captureStall).toBeNull();
  });

  it("is replay-idempotent: a second sweep writes nothing new", async () => {
    const paymentId = seedRefundedRowInLane("ord_refunded_case_replay", "refund_pending", {
      captureStall: { ...STALL },
    });
    docs.set(casePath(paymentId), {
      orderId: "ord_refunded_case_replay",
      razorpayPaymentId: paymentId,
      status: "needs_review",
      alertDelivery: { state: "pending", attempts: 1, alertKind: "stuck_decision" },
    });

    const first = await recoverStuckCaptureFulfilments();
    expect(first.refunded).toBe(1);
    // Scope to the money/ops documents: the sweep also touches its cursor lock
    // doc on every tick, which is not this row's state.
    const rowWrites = () =>
      writeLog.filter(
        (w) => w.path === orderPath("ord_refunded_case_replay") || w.path === casePath(paymentId)
      );
    const caseAfterFirst = JSON.parse(JSON.stringify(caseOf(paymentId)));
    const writesAfterFirst = rowWrites().length;
    expect(writesAfterFirst).toBeGreaterThan(0);
    const couponCallsAfterFirst = couponCalls.length;

    const second = await recoverStuckCaptureFulfilments();

    // The retired mirror keeps the row out of every scan lane.
    expect(second.scanned).toBe(0);
    expect(second.refunded).toBe(0);
    expect(rowWrites()).toHaveLength(writesAfterFirst);
    expect(couponCalls).toHaveLength(couponCallsAfterFirst);
    expect(caseOf(paymentId)).toEqual(caseAfterFirst);
    expect(orderOf("ord_refunded_case_replay").captureFulfillmentState).toBe("refunded");
  });
});
