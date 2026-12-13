import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Regression pin for two late-capture refund defects:
 *
 * 1. ELIGIBILITY — a STAFF cancellation whose free-text reason happens to be
 *    "order_cancelled" was classified as customer-initiated: the reason
 *    fallback overrode a present, non-customer server marker
 *    (`petpoojaCancelRequestedBy: "staff@…"`), so a staff cancel recorded
 *    from at/before CONFIRMED became auto-refundable as if the customer had
 *    cancelled it. The marker is the server proof; the reason string is only
 *    the fallback for documents written before the marker existed.
 *
 * 2. ATTEMPT BUDGET — a gateway-ACCEPTED `pending` refund replayed under the
 *    same identity (`reused: true`, no gateway POST) was charged as a fresh
 *    attempt on every webhook redelivery. Three redeliveries burned the
 *    whole budget and exhausted the lane (`refund_exhausted`) while the
 *    refund was still pending at the gateway — before the bank had even
 *    answered. Replays charge nothing, and a `refund_pending` lane is never
 *    "exhausted" merely for sitting at the bound.
 */
const { mockDb, savedDocs, snapshots } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const snapshots: any[] = [];

  const deepMerge = (base: any, patch: any): any => {
    const out = { ...(base || {}) };
    for (const [k, v] of Object.entries(patch)) {
      out[k] = v && typeof v === "object" && !Array.isArray(v) ? deepMerge(out[k], v) : v;
    }
    return out;
  };
  const mergeSet = (path: string, data: any) => {
    savedDocs[path] = deepMerge(savedDocs[path] || {}, data);
  };

  const makeRef = (colName: string, docId: string) => {
    const path = `${colName}/${docId}`;
    const ref: any = {
      id: docId,
      path,
      get: async () => ({
        exists: Boolean(savedDocs[path]),
        data: () => (savedDocs[path] ? JSON.parse(JSON.stringify(savedDocs[path])) : undefined),
        ref,
      }),
      set: async (data: any, opts?: any) => {
        if (opts?.merge) mergeSet(path, data);
        else savedDocs[path] = { ...data };
      },
      update: async (data: any) => {
        if (!savedDocs[path]) throw new Error(`No document to update: ${path}`);
        mergeSet(path, data);
      },
      create: async (data: any) => {
        if (savedDocs[path]) {
          const err: any = new Error("ALREADY_EXISTS: Document already exists");
          err.code = 6;
          throw err;
        }
        savedDocs[path] = { ...data };
      },
    };
    return ref;
  };

  const queryFor = (colName: string, field: string, op: string, value: any) => {
    const query: any = {
      orderBy: () => query,
      startAfter: () => query,
      limit: () => ({
        get: async () => {
          const docs = Object.entries(savedDocs)
            .filter(([path]) => path.startsWith(`${colName}/`))
            .filter(([, data]) => {
              const nested = field.split(".").reduce((acc: any, key) => acc?.[key], data);
              return op === "in" ? Array.isArray(value) && value.includes(nested) : nested === value;
            })
            .map(([path, data]) => ({
              id: path.split("/")[1],
              ref: makeRef(colName, path.split("/")[1]),
              data: () => JSON.parse(JSON.stringify(data)),
            }));
          return { empty: docs.length === 0, docs };
        },
      }),
    };
    return query;
  };

  const mockDb: any = {
    collection: (colName: string) => ({
      doc: (docId: string) => makeRef(colName, docId),
      where: (field: string, op: string, value: any) => queryFor(colName, field, op, value),
    }),
    runTransaction: vi.fn(async (fn: any) => {
      const writes: Array<{ path: string; data: any; merge: boolean }> = [];
      const result = await fn({
        get: async (ref: any) => ({
          exists: Boolean(savedDocs[ref.path]),
          data: () => JSON.parse(JSON.stringify(savedDocs[ref.path] || {})),
          ref,
        }),
        set: (ref: any, data: any, opts?: any) =>
          writes.push({ path: ref.path, data, merge: !!opts?.merge }),
        update: (ref: any, data: any) => writes.push({ path: ref.path, data, merge: true }),
      });
      for (const w of writes) {
        if (w.merge) mergeSet(w.path, w.data);
        else savedDocs[w.path] = { ...w.data };
      }
      return result;
    }),
  };

  return { mockDb, savedDocs, snapshots };
});

vi.mock("../src/core/firebase", () => ({ db: mockDb }));

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TS",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
    delete: () => "MOCK_DELETE",
  };
  const firestoreFn: any = vi.fn(() => mockDb);
  firestoreFn.FieldValue = FieldValue;
  firestoreFn.FieldPath = { documentId: () => "__name__" };
  return {
    default: {
      firestore: firestoreFn,
      auth: vi.fn(() => ({})),
      messaging: vi.fn(() => ({})),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore: firestoreFn,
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

vi.mock("../src/core/errors", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    captureErrorSnapshot: vi.fn(async (snapshot: any) => {
      snapshots.push(snapshot);
      return "snap_1";
    }),
  };
});

import {
  planLateCaptureRefund,
  refundLateCaptureOnCancelledOrder,
} from "../src/modules/payments/lateCaptureRefund";
import { __setRefundPostForTests } from "../src/modules/payments/razorpay.service";
import { config } from "../src/config/env";

const CANCELLED = (id: string, over: Record<string, any> = {}) => ({
  id,
  customerId: "cust_1",
  userId: "cust_1",
  branchId: "branch_a",
  fulfillment: "takeaway",
  pricing: { grandTotal: 250 },
  status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
  payment: { method: "online", label: "Pay Online", status: "pending" },
  ...over,
});

describe("eligibility: a staff marker beats the order_cancelled reason string", () => {
  it("does not auto-refund a staff cancel that carries the customer reason text", () => {
    // Staff bumpStatus accepts cancellationReason verbatim and stamps the
    // canceller's name/email as `petpoojaCancelRequestedBy`. With the reason
    // fallback overriding that marker, this shape was eligible as a
    // "customer cancel before acceptance".
    const staffCancelled = CANCELLED("ord_staff_reason", {
      cancellationReason: "order_cancelled",
      cancelledFromStatus: "CONFIRMED",
      petpoojaCancelRequestedBy: "staff@burgonomics.in",
    });
    expect(planLateCaptureRefund(staffCancelled)).toEqual({
      eligible: false,
      reason: "not_an_expiry_cancellation",
    });
  });

  it("keeps the pre-marker fallback and the customer marker eligible", () => {
    // Legacy document: no marker field at all, reason is the only evidence.
    expect(
      planLateCaptureRefund(
        CANCELLED("ord_legacy_marker", {
          cancellationReason: "order_cancelled",
          cancelledFromStatus: "PLACED",
        })
      )
    ).toEqual({ eligible: true, kind: "customer_cancelled_before_acceptance" });
    // Server-stamped customer cancel still qualifies on the marker alone,
    // whatever free text the customer typed as the reason.
    expect(
      planLateCaptureRefund(
        CANCELLED("ord_customer_marker", {
          cancellationReason: "changed my mind",
          cancelledFromStatus: "PLACED",
          petpoojaCancelRequestedBy: "customer:cust_1",
        })
      )
    ).toEqual({ eligible: true, kind: "customer_cancelled_before_acceptance" });
  });
});

describe("attempt budget: pending replays are not attempts", () => {
  const prevMock = config.mock.paymentGateway;

  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    snapshots.length = 0;
    config.mock.paymentGateway = false;
  });

  const restore = () => {
    config.mock.paymentGateway = prevMock;
    __setRefundPostForTests(null);
  };

  it("repeated redelivery of a gateway-pending refund spends no budget and never exhausts the lane", async () => {
    savedDocs["orders/ord_pending_replay"] = CANCELLED("ord_pending_replay", {
      cancellationReason: "order_cancelled",
      cancelledFromStatus: "PLACED",
      petpoojaCancelStatus: "pending",
      petpoojaCancelRequestedBy: "customer:cust_1",
    });
    let posts = 0;
    __setRefundPostForTests(async (paymentId: string, body: any) => {
      posts += 1;
      return {
        id: `rfnd_${paymentId}`,
        payment_id: paymentId,
        amount: body.amount ?? 25000,
        status: "pending",
      };
    });
    const call = () =>
      refundLateCaptureOnCancelledOrder({
        orderId: "ord_pending_replay",
        razorpayPaymentId: "pay_pending_replay",
        razorpayOrderId: "rzp_pending_replay",
        capturedAmountPaise: 25000,
        source: "webhook_capture_after_cancellation",
      });
    try {
      const first = await call();
      expect(first).toMatchObject({ refunded: false, refundAttempts: 1 });
      expect(posts).toBe(1);

      // Redeliveries replay the stored pending receipt locally (no POST).
      // Before the fix each one charged an attempt; by the fourth call the
      // lane was flipped to refund_exhausted while the bank was still
      // holding the pending refund.
      for (let i = 0; i < 4; i += 1) {
        const replay = await call();
        expect(replay).toMatchObject({ refunded: false, refundAttempts: 1 });
        expect(replay).not.toHaveProperty("refundRetryExhausted");
        expect(replay.parkReason).toBe("late_capture_refund_pending");
      }
      expect(posts).toBe(1);

      const order = savedDocs["orders/ord_pending_replay"];
      expect(order.captureFulfillmentState).toBe("refund_pending");
      expect(order.captureFulfillment).toMatchObject({
        state: "refund_pending",
        paymentId: "pay_pending_replay",
        attempts: 3,
        refundId: "rfnd_pay_pending_replay",
      });
      expect(order.lateCaptureRefundRetry).toMatchObject({
        razorpayPaymentId: "pay_pending_replay",
        attempts: 1,
        state: "refund_pending",
        pendingRefundId: "rfnd_pay_pending_replay",
      });
    } finally {
      restore();
    }
  });
});
