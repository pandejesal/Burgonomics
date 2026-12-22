import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * MONEY — a capture that lands AFTER a cancellation must never be "charged and
 * ignored", whatever cancelled the order.
 *
 * The expiry path (P1-C) refunded a capture that raced the unpaid sweep. A
 * CUSTOMER cancellation had the same race and no refund at all: the capture was
 * refused as `not_an_expiry_cancellation` BEFORE it was even stamped on the
 * order, so `payment.capturedAmountPaise` stayed unset, the refund queue saw
 * nothing to refund, and the money was held on an `unmatched_payments` line.
 *
 * The rule pinned here is a CAPABILITY rule, not a reason-string match:
 *  - expiry cancel (provably unpaid) → refund;
 *  - customer cancel recorded from at/before CONFIRMED with no recorded POS
 *    acceptance, KOT relay or POS send claim → refund;
 *  - a cancellation after the kitchen took the ticket, a staff cancellation, or
 *    a legacy cancel whose pre-acceptance state cannot be proven → NOT
 *    refunded automatically; parked for a human, never silently kept.
 *
 * Money movement is real: `autoRefund` runs with only the provider POST stubbed
 * at its seam (`__setRefundPostForTests`), so the ledger, idempotency and audit
 * writes are the production ones.
 */
const { mockDb, savedDocs, control, snapshots } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const snapshots: any[] = [];
  const control = {
    refundPosts: [] as Array<{ paymentId: string; body: any; key: string }>,
    /** Fires after an order document write (used to interleave a POS accept). */
    afterOrderWrite: null as null | (() => void),
    /** Inject a Firestore fault into the shared refund-review queue helper. */
    queueFaultCode: null as number | null,
  };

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
        // Deterministic interleave: a concurrent writer (POS acceptance) lands
        // immediately after this order write.
        if (colName === "orders" && control.afterOrderWrite) {
          const hook = control.afterOrderWrite;
          control.afterOrderWrite = null;
          hook();
        }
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
      // Keyset paging used by the recovery sweep: order/startAfter are no-ops
      // over this in-memory store (docs come back in insertion order).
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

  return { mockDb, savedDocs, control, snapshots };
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
  // The recovery sweep pages with orderBy(FieldPath.documentId()); the mock
  // query ignores the argument, so a stub sentinel is enough.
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
  const actual = await importOriginal<any>();
  return {
    ...actual,
    captureErrorSnapshot: vi.fn(async (snapshot: any) => {
      snapshots.push(snapshot);
      return "snap_1";
    }),
  };
});

// The queue helper is dynamically imported by the capture path. Keep the real
// implementation for every normal case and only inject the datastore fault the
// MONEY-SAFETY finding is about.
vi.mock("../src/modules/orders/cancelRefundObligation", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    ensureCancelledPaidRefundObligation: vi.fn(async (...args: any[]) => {
      if (control.queueFaultCode !== null) {
        const fault: any = new Error("refund review queue datastore fault");
        fault.code = control.queueFaultCode;
        throw fault;
      }
      return actual.ensureCancelledPaidRefundObligation(...args);
    }),
  };
});

import {
  planLateCaptureRefund,
  refundLateCaptureOnCancelledOrder,
  kitchenTicketAccepted,
  LATE_CAPTURE_REFUND_MAX_ATTEMPTS,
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
  // The order was never captured: payment is pending, no channel marker yet.
  payment: { method: "online", label: "Pay Online", status: "pending" },
  ...over,
});

/** The shape `customerCancel` writes for an order cancelled before acceptance. */
const customerCancelledBeforeAcceptance = (id: string, over: Record<string, any> = {}) =>
  CANCELLED(id, {
    cancellationReason: "order_cancelled",
    cancelledFromStatus: "PLACED",
    petpoojaCancelStatus: "pending",
    petpoojaCancelRequestedBy: "customer:cust_1",
    ...over,
  });

const parkedDoc = (paymentId: string) => savedDocs[`unmatched_payments/ump_term_${paymentId}`];

describe("a capture after a CUSTOMER cancel is refunded, not kept", () => {
  const prevMock = config.mock.paymentGateway;

  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    snapshots.length = 0;
    control.refundPosts = [];
    control.afterOrderWrite = null;
    control.queueFaultCode = null;
    config.mock.paymentGateway = false;
    __setRefundPostForTests(async (paymentId, body, key) => {
      control.refundPosts.push({ paymentId, body, key });
      return {
        id: `rfnd_${paymentId}`,
        payment_id: paymentId,
        amount: body.amount ?? 25000,
        status: "processed",
      };
    });
  });

  const restore = () => {
    config.mock.paymentGateway = prevMock;
    control.afterOrderWrite = null;
    __setRefundPostForTests(null);
  };

  it("refunds exactly once, stamps the capture and marks the park auto_refunded", async () => {
    savedDocs["orders/ord_cust_cancel"] = customerCancelledBeforeAcceptance("ord_cust_cancel");
    try {
      const outcome = await refundLateCaptureOnCancelledOrder({
        orderId: "ord_cust_cancel",
        razorpayPaymentId: "pay_cust_cancel",
        razorpayOrderId: "rzp_cust_cancel",
        capturedAmountPaise: 25000,
        source: "webhook_capture_after_cancellation",
      });

      expect(outcome).toMatchObject({
        refunded: true,
        reason: "captured_after_customer_cancel",
      });
      // ONE provider refund, through the same accounting every refund uses.
      expect(control.refundPosts).toHaveLength(1);
      expect(control.refundPosts[0].paymentId).toBe("pay_cust_cancel");
      expect(control.refundPosts[0].key).toMatch(/^rfnd_[0-9a-f]{64}$/);

      const order = savedDocs["orders/ord_cust_cancel"];
      // The capture is visible on the order (the old early return left it unset).
      expect(order.payment.razorpayPaymentId).toBe("pay_cust_cancel");
      expect(order.payment.capturedAmountPaise).toBe(25000);
      expect(order.paymentLateCapture).toMatchObject({
        razorpayPaymentId: "pay_cust_cancel",
        capturedAmountPaise: 25000,
      });
      // Money returned, order never resurrected.
      expect(order.status).toMatchObject({ code: "CANCELLED", terminal: true });
      expect(order.refundedTotalPaise).toBe(25000);
      expect(order.refundStatus).toBe("refunded");
      expect(Object.keys(order.refundLedger)).toHaveLength(1);
      expect(
        Object.keys(savedDocs).filter((k) => k.startsWith("payment_audits/aud_rfnd_"))
      ).toHaveLength(1);

      // Ops must NOT be asked to review money that was already returned.
      expect(parkedDoc("pay_cust_cancel")).toMatchObject({
        status: "auto_refunded",
        reason: "capture_after_customer_cancel_refunded",
        autoRefundId: outcome.refunded ? outcome.refundId : null,
      });
    } finally {
      restore();
    }
  });

  it("treats a legacy US-spelled CANCELED status (bare or object) as cancelled and refunds its late capture", async () => {
    savedDocs["orders/ord_cust_canceled_bare"] = customerCancelledBeforeAcceptance(
      "ord_cust_canceled_bare",
      { status: "CANCELED" }
    );
    savedDocs["orders/ord_cust_canceled_obj"] = customerCancelledBeforeAcceptance(
      "ord_cust_canceled_obj",
      {
        status: { code: "CANCELED", label: "Canceled", kind: "cancelled", terminal: true },
      }
    );
    try {
      for (const orderId of ["ord_cust_canceled_bare", "ord_cust_canceled_obj"]) {
        const outcome = await refundLateCaptureOnCancelledOrder({
          orderId,
          razorpayPaymentId: `pay_${orderId}`,
          razorpayOrderId: `rzp_${orderId}`,
          capturedAmountPaise: 25000,
          source: "webhook_capture_after_cancellation",
        });
        expect(outcome).toMatchObject({
          refunded: true,
          reason: "captured_after_customer_cancel",
        });
        const order = savedDocs[`orders/${orderId}`];
        // Never resurrected/overwritten: the legacy status spelling survives.
        expect(order.status).toEqual(
          orderId.endsWith("_bare") ? "CANCELED" : expect.objectContaining({ code: "CANCELED" })
        );
        expect(order.refundedTotalPaise).toBe(25000);
        expect(parkedDoc(`pay_${orderId}`)).toMatchObject({
          status: "auto_refunded",
          reason: "capture_after_customer_cancel_refunded",
        });
      }
      expect(control.refundPosts).toHaveLength(2);
    } finally {
      restore();
    }
  });

  it("does NOT refund a cancellation that happened AFTER kitchen acceptance — still needs_review", async () => {
    // The customer cancelled while the kitchen was cooking (the owner window
    // allows cancelling up to PREPARING). Food exists; a human decides.
    savedDocs["orders/ord_cooking"] = customerCancelledBeforeAcceptance("ord_cooking", {
      cancelledFromStatus: "PREPARING",
    });
    try {
      const outcome = await refundLateCaptureOnCancelledOrder({
        orderId: "ord_cooking",
        razorpayPaymentId: "pay_cooking",
        razorpayOrderId: "rzp_cooking",
        capturedAmountPaise: 25000,
        source: "webhook_capture_after_cancellation",
      });

      expect(outcome).toMatchObject({ refunded: false, reason: "kitchen_ticket_accepted" });
      expect(control.refundPosts).toHaveLength(0);
      // The capture is still stamped: the refund queue/ops can see the money.
      expect(savedDocs["orders/ord_cooking"].payment.capturedAmountPaise).toBe(25000);
      expect(parkedDoc("pay_cooking")).toMatchObject({
        status: "needs_review",
        reason: "late_capture_kitchen_ticket_accepted",
      });
    } finally {
      restore();
    }
  });

  it("does NOT refund when a POS acceptance/KOT record is the evidence of acceptance", async () => {
    // `cancelledFromStatus` says PLACED, but the POS already holds the ticket:
    // state, not the cancel reason, decides.
    savedDocs["orders/ord_pos"] = customerCancelledBeforeAcceptance("ord_pos", {
      petpoojaOrderId: "POS-991",
      petpoojaStatus: "synced",
    });
    try {
      const outcome = await refundLateCaptureOnCancelledOrder({
        orderId: "ord_pos",
        razorpayPaymentId: "pay_pos",
        razorpayOrderId: "rzp_pos",
        capturedAmountPaise: 25000,
        source: "webhook_capture_after_cancellation",
      });
      expect(outcome).toMatchObject({ refunded: false, reason: "kitchen_ticket_accepted" });
      expect(control.refundPosts).toHaveLength(0);
      expect(parkedDoc("pay_pos").status).toBe("needs_review");
    } finally {
      restore();
    }
  });

  it("queues a PENDING refund review row for a capture automation may not refund", async () => {
    // The kitchen accepted the ticket: this automation must not refund. But the
    // money is real, so it must appear where staff look — the Refunds console —
    // not only on unmatched_payments.
    savedDocs["orders/ord_review"] = customerCancelledBeforeAcceptance("ord_review", {
      cancelledFromStatus: "PREPARING",
    });
    try {
      const outcome = await refundLateCaptureOnCancelledOrder({
        orderId: "ord_review",
        razorpayPaymentId: "pay_review",
        razorpayOrderId: "rzp_review",
        capturedAmountPaise: 25000,
        source: "webhook_capture_after_cancellation",
      });

      expect(outcome).toMatchObject({ refunded: false, reason: "kitchen_ticket_accepted" });
      expect(outcome).not.toHaveProperty("queueFailed");
      expect(control.refundPosts).toHaveLength(0);

      const row = savedDocs["refunds/refund_cancel_ord_review"];
      expect(row).toMatchObject({
        orderId: "ord_review",
        paymentId: "pay_review",
        razorpayPaymentId: "pay_review",
        amountPaise: 25000,
        capturedPaise: 25000,
        status: "PENDING",
        source: "order_cancel",
        ownership: "machine",
        reason: "LATE_CAPTURE_AFTER_CANCELLATION_REVIEW",
      });
      // Exactly one row, and the order points at it.
      expect(
        Object.keys(savedDocs).filter((k) => k.startsWith("refunds/refund_cancel_"))
      ).toHaveLength(1);
      expect(savedDocs["orders/ord_review"].refundObligation).toMatchObject({
        status: "QUEUED",
        refundId: "refund_cancel_ord_review",
        amountPaise: 25000,
      });
      // The capture is still parked too (two visible surfaces, no silent hold).
      expect(parkedDoc("pay_review")).toMatchObject({
        status: "needs_review",
        reason: "late_capture_kitchen_ticket_accepted",
      });
    } finally {
      restore();
    }
  });

  // MONEY-SAFETY lane 2: the capture is successfully parked, but the shared
  // obligation helper threw (code 7/9). The old console.warn-only catch still
  // returned a clean outcome, so ops had a parked capture and NO refunds row.
  it.each([9, 7])(
    "marks a queue fault (code %i) on the park outcome instead of hiding the missing review row",
    async (code) => {
      savedDocs["orders/ord_queue_fault"] = customerCancelledBeforeAcceptance("ord_queue_fault", {
        cancelledFromStatus: "PREPARING",
      });
      control.queueFaultCode = code;
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        const outcome = await refundLateCaptureOnCancelledOrder({
          orderId: "ord_queue_fault",
          razorpayPaymentId: "pay_queue_fault",
          razorpayOrderId: "rzp_queue_fault",
          capturedAmountPaise: 25000,
          source: "webhook_capture_after_cancellation",
        });

        // The successful park is preserved — do not re-throw and lose it.
        expect(outcome).toMatchObject({
          refunded: false,
          reason: "kitchen_ticket_accepted",
          parkReason: "late_capture_kitchen_ticket_accepted",
          queueFailed: true,
        });
        expect(parkedDoc("pay_queue_fault")).toMatchObject({
          status: "needs_review",
          reason: "late_capture_kitchen_ticket_accepted",
          reviewQueueFailed: true,
          reviewQueueCode: code,
        });
        expect(savedDocs["refunds/refund_cancel_ord_queue_fault"]).toBeUndefined();
        expect(control.refundPosts).toHaveLength(0);

        const faultSnap = snapshots.find(
          (s) => s.severity === "high" && s.message.includes("not queued")
        );
        expect(faultSnap).toBeDefined();
        expect(faultSnap.context).toMatchObject({ firestoreCode: code });
        expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(`code ${code}`));
      } finally {
        restore();
        errorSpy.mockRestore();
      }
    }
  );

  it("re-reads the order after stamping: a POS acceptance landing in that window blocks the refund", async () => {
    savedDocs["orders/ord_interleave"] = customerCancelledBeforeAcceptance("ord_interleave");
    try {
      // The first read sees no acceptance; the stamp write then races a POS
      // acceptance that lands immediately afterwards. Deciding on the stale
      // snapshot would refund food the kitchen already took.
      control.afterOrderWrite = () => {
        savedDocs["orders/ord_interleave"] = {
          ...savedDocs["orders/ord_interleave"],
          petpoojaOrderId: "POS-RACE-1",
          petpoojaStatus: "synced",
        };
      };

      const outcome = await refundLateCaptureOnCancelledOrder({
        orderId: "ord_interleave",
        razorpayPaymentId: "pay_interleave",
        razorpayOrderId: "rzp_interleave",
        capturedAmountPaise: 25000,
        source: "webhook_capture_after_cancellation",
      });

      expect(outcome).toMatchObject({ refunded: false, reason: "kitchen_ticket_accepted" });
      expect(control.refundPosts).toHaveLength(0);
      expect(savedDocs["orders/ord_interleave"].payment.capturedAmountPaise).toBe(25000);
    } finally {
      restore();
    }
  });

  it("does NOT refund a legacy customer cancel whose pre-acceptance state was never recorded", async () => {
    // Documents written before `cancelledFromStatus` existed: acceptance cannot
    // be ruled out, so money is not moved automatically.
    const legacy = customerCancelledBeforeAcceptance("ord_legacy");
    delete (legacy as any).cancelledFromStatus;
    savedDocs["orders/ord_legacy"] = legacy;
    try {
      const outcome = await refundLateCaptureOnCancelledOrder({
        orderId: "ord_legacy",
        razorpayPaymentId: "pay_legacy",
        razorpayOrderId: "rzp_legacy",
        capturedAmountPaise: 25000,
        source: "webhook_capture_after_cancellation",
      });
      expect(outcome).toMatchObject({ refunded: false, reason: "kitchen_acceptance_unproven" });
      expect(control.refundPosts).toHaveLength(0);
      expect(savedDocs["orders/ord_legacy"].payment.capturedAmountPaise).toBe(25000);
      expect(parkedDoc("pay_legacy")).toMatchObject({
        status: "needs_review",
        reason: "late_capture_kitchen_acceptance_unproven",
      });
    } finally {
      restore();
    }
  });

  it("does NOT auto-reverse a STAFF cancellation", async () => {
    savedDocs["orders/ord_staff"] = CANCELLED("ord_staff", {
      cancellationReason: "Customer asked to cancel",
      cancelledFromStatus: "CONFIRMED",
      petpoojaCancelRequestedBy: "staff@burgonomics.in",
    });
    try {
      const outcome = await refundLateCaptureOnCancelledOrder({
        orderId: "ord_staff",
        razorpayPaymentId: "pay_staff",
        razorpayOrderId: "rzp_staff",
        capturedAmountPaise: 25000,
        source: "webhook_capture_after_cancellation",
      });
      expect(outcome).toMatchObject({ refunded: false, reason: "not_an_expiry_cancellation" });
      expect(control.refundPosts).toHaveLength(0);
      expect(parkedDoc("pay_staff").status).toBe("needs_review");
    } finally {
      restore();
    }
  });

  it("queues a review row even when the capture amount is unreadable", async () => {
    // FINDING (LOW): the obligation helper used to be called only when
    // `capturedPaise > 0`. A capture whose event carried no amount (order.paid,
    // unparseable payload) was STAMPED on the order but never appeared in the
    // Refunds console — money invisibly held. The row says the amount is
    // unresolved instead of inventing one, and a replay cannot mint a second.
    savedDocs["orders/ord_staff_null"] = CANCELLED("ord_staff_null", {
      cancellationReason: "Customer asked to cancel",
      cancelledFromStatus: "CONFIRMED",
      petpoojaCancelRequestedBy: "staff@burgonomics.in",
    });
    try {
      const first = await refundLateCaptureOnCancelledOrder({
        orderId: "ord_staff_null",
        razorpayPaymentId: "pay_staff_null",
        razorpayOrderId: "rzp_staff_null",
        capturedAmountPaise: null,
        source: "webhook_capture_after_cancellation",
      });

      expect(first).toMatchObject({
        refunded: false,
        reason: "not_an_expiry_cancellation",
        parkReason: "late_capture_refund_not_authorized",
      });
      expect(control.refundPosts).toHaveLength(0);

      // Stamped, and the absence of an amount is explicit (never a zero).
      const order = savedDocs["orders/ord_staff_null"];
      expect(order.payment.razorpayPaymentId).toBe("pay_staff_null");
      expect(order.paymentLateCapture).toMatchObject({
        razorpayPaymentId: "pay_staff_null",
        capturedAmountPaise: null,
      });

      const rowPath = "refunds/refund_cancel_ord_staff_null";
      expect(savedDocs[rowPath]).toMatchObject({
        orderId: "ord_staff_null",
        paymentId: "pay_staff_null",
        status: "PENDING",
        ownership: "machine",
        amountPaise: null,
        amountUnknown: true,
        gatewayStatus: "awaiting_amount_reconciliation",
      });
      expect(
        Object.keys(savedDocs).filter((k) => k.startsWith("refunds/refund_cancel_"))
      ).toHaveLength(1);

      // Replay the capture path...
      const second = await refundLateCaptureOnCancelledOrder({
        orderId: "ord_staff_null",
        razorpayPaymentId: "pay_staff_null",
        razorpayOrderId: "rzp_staff_null",
        capturedAmountPaise: null,
        source: "webhook_capture_after_cancellation",
      });
      expect(second).toMatchObject({ refunded: false, reason: "not_an_expiry_cancellation" });
      // ...and fire the cancelled-order trigger (same helper, no capture proof).
      const { ensureCancelledPaidRefundObligation } = await import(
        "../src/modules/orders/cancelRefundObligation"
      );
      await ensureCancelledPaidRefundObligation({
        orderId: "ord_staff_null",
        after: savedDocs["orders/ord_staff_null"],
      });

      const rows = Object.keys(savedDocs).filter((k) => k.startsWith("refunds/refund_cancel_"));
      expect(rows, "a replay or the trigger must never mint a second review row").toEqual([rowPath]);
      // The single row is still the amount-unresolved one (not withdrawn or
      // re-cut by a later pass that no longer carries the capture proof).
      expect(savedDocs[rowPath]).toMatchObject({
        status: "PENDING",
        amountPaise: null,
        amountUnknown: true,
      });
    } finally {
      restore();
    }
  });

  it("a transient gateway failure persists a bounded retry the recovery sweep resumes", async () => {
    savedDocs["orders/ord_retry"] = customerCancelledBeforeAcceptance("ord_retry");
    let posts = 0;
    __setRefundPostForTests(async (paymentId: string, body: any) => {
      posts += 1;
      if (posts === 1) throw new Error("gateway transient 502");
      return {
        id: `rfnd_${paymentId}`,
        payment_id: paymentId,
        amount: body.amount ?? 25000,
        status: "processed",
      };
    });
    try {
      const first = await refundLateCaptureOnCancelledOrder({
        orderId: "ord_retry",
        razorpayPaymentId: "pay_retry",
        razorpayOrderId: "rzp_retry",
        capturedAmountPaise: 25000,
        source: "webhook_capture_after_cancellation",
      });
      expect(first).toMatchObject({
        refunded: false,
        reason: "refund_refused",
        parkReason: "late_capture_refund_failed",
        refundAttempts: 1,
      });
      expect(first).not.toHaveProperty("refundRetryExhausted");
      // Persisted against THIS payment, in the lane the recovery sweep scans:
      // lane attempts run +2 ahead so sweep resumes (4, 5) stay within the
      // 3-total-attempt bound including this first failure.
      const orderAfterFail = savedDocs["orders/ord_retry"];
      expect(orderAfterFail.captureFulfillmentState).toBe("refund_failed");
      expect(orderAfterFail.captureFulfillment).toMatchObject({
        state: "refund_failed",
        paymentId: "pay_retry",
        attempts: 3,
      });
      expect(orderAfterFail.lateCaptureRefundRetry).toMatchObject({
        razorpayPaymentId: "pay_retry",
        attempts: 1,
        maxAttempts: LATE_CAPTURE_REFUND_MAX_ATTEMPTS,
        state: "refund_failed",
      });
      expect(parkedDoc("pay_retry")).toMatchObject({
        status: "needs_review",
        reason: "late_capture_refund_failed",
        lateCaptureRefundAttempts: 1,
        lateCaptureRefundRetryState: "refund_failed",
      });

      // The resume (redelivery here; the scheduled sweep takes the same lane)
      // retries the SAME payment identity and succeeds exactly once.
      const second = await refundLateCaptureOnCancelledOrder({
        orderId: "ord_retry",
        razorpayPaymentId: "pay_retry",
        razorpayOrderId: "rzp_retry",
        capturedAmountPaise: 25000,
        source: "webhook_capture_after_cancellation",
      });
      expect(second).toMatchObject({ refunded: true, refundAttempts: 2 });
      expect(posts).toBe(2);
      const order = savedDocs["orders/ord_retry"];
      expect(order.refundedTotalPaise).toBe(25000);
      // Lane retired — a landed refund must never be resumed again.
      expect(order.captureFulfillment).toMatchObject({ state: "refunded", paymentId: "pay_retry" });
      expect(order.captureFulfillmentState).toBe("refunded");
      expect(order.lateCaptureRefundRetry).toMatchObject({ state: "refunded", attempts: 2 });
      expect(parkedDoc("pay_retry")).toMatchObject({ status: "auto_refunded" });
    } finally {
      restore();
    }
  });

  it("stops at the bound: parked needs_review, lane exhausted, HIGH alert, no 4th gateway call", async () => {
    savedDocs["orders/ord_exhaust"] = customerCancelledBeforeAcceptance("ord_exhaust");
    let posts = 0;
    __setRefundPostForTests(async () => {
      posts += 1;
      throw new Error("gateway transient 502");
    });
    const call = () =>
      refundLateCaptureOnCancelledOrder({
        orderId: "ord_exhaust",
        razorpayPaymentId: "pay_exhaust",
        razorpayOrderId: "rzp_exhaust",
        capturedAmountPaise: 25000,
        source: "webhook_capture_after_cancellation",
      });
    try {
      expect(LATE_CAPTURE_REFUND_MAX_ATTEMPTS).toBe(3);
      await call();
      expect(savedDocs["orders/ord_exhaust"].captureFulfillment.attempts).toBe(3);
      await call();
      expect(savedDocs["orders/ord_exhaust"].captureFulfillment.attempts).toBe(4);
      const third = await call();
      expect(third).toMatchObject({
        refunded: false,
        reason: "refund_refused",
        refundAttempts: 3,
        refundRetryExhausted: true,
      });
      expect(posts).toBe(3);
      const order = savedDocs["orders/ord_exhaust"];
      expect(order.captureFulfillmentState).toBe("refund_exhausted");
      expect(order.captureFulfillment).toMatchObject({
        state: "refund_exhausted",
        paymentId: "pay_exhaust",
      });
      expect(order.lateCaptureRefundRetry).toMatchObject({ attempts: 3, state: "refund_exhausted" });
      expect(parkedDoc("pay_exhaust")).toMatchObject({
        status: "needs_review",
        reason: "late_capture_refund_failed",
        lateCaptureRefundAttempts: 3,
        lateCaptureRefundRetryState: "refund_exhausted",
      });
      expect(
        snapshots.some((s) => s.severity === "high" && s.message.includes("EXHAUSTED"))
      ).toBe(true);
      expect(order.refundedTotalPaise ?? 0).toBe(0);

      // A further redelivery makes NO new gateway attempt.
      const fourth = await call();
      expect(fourth).toMatchObject({ refunded: false, refundRetryExhausted: true });
      expect(posts).toBe(3);
    } finally {
      restore();
    }
  });

  it("the EXISTING recovery sweep resumes the seeded lane and lands the refund", async () => {
    savedDocs["orders/ord_sweep"] = customerCancelledBeforeAcceptance("ord_sweep");
    let posts = 0;
    __setRefundPostForTests(async (paymentId: string, body: any) => {
      posts += 1;
      if (posts === 1) {
        // A PROVEN rejection (definite 4xx): no refund was created, so the
        // claim is released and a resume under the sweep's identity is safe.
        // (An uncertain failure retains the claim and is refused a new-key
        // resume by autoRefund until reconciliation — by design.)
        const err: any = new Error("gateway rate limited");
        err.statusCode = 429;
        throw err;
      }
      return {
        id: `rfnd_${paymentId}`,
        payment_id: paymentId,
        amount: body.amount ?? 25000,
        status: "processed",
      };
    });
    try {
      const first = await refundLateCaptureOnCancelledOrder({
        orderId: "ord_sweep",
        razorpayPaymentId: "pay_sweep",
        razorpayOrderId: "rzp_sweep",
        capturedAmountPaise: 25000,
        source: "webhook_capture_after_cancellation",
      });
      expect(first).toMatchObject({ refunded: false, refundAttempts: 1 });
      expect(savedDocs["orders/ord_sweep"].captureFulfillmentState).toBe("refund_failed");

      const { recoverStuckCaptureFulfilments } = await import(
        "../src/modules/payments/captureRecovery"
      );
      const stats = await recoverStuckCaptureFulfilments();
      expect(stats.refunded).toBe(1);
      expect(posts).toBe(2);
      const order = savedDocs["orders/ord_sweep"];
      expect(order.refundedTotalPaise).toBe(25000);
      expect(order.captureFulfillment).toMatchObject({
        state: "refunded",
        paymentId: "pay_sweep",
      });
      expect(order.status).toMatchObject({ code: "CANCELLED" });

      // A second sweep tick makes no further gateway attempt.
      await recoverStuckCaptureFulfilments();
      expect(posts).toBe(2);
    } finally {
      restore();
    }
  });

  it("a gateway PENDING refund seeds the refund_pending recovery lane, park and staff row", async () => {
    savedDocs["orders/ord_pendingpay"] = customerCancelledBeforeAcceptance("ord_pendingpay");
    __setRefundPostForTests(async (paymentId: string, body: any) => ({
      id: `rfnd_${paymentId}`,
      payment_id: paymentId,
      amount: body.amount ?? 25000,
      status: "pending",
    }));
    try {
      const outcome = await refundLateCaptureOnCancelledOrder({
        orderId: "ord_pendingpay",
        razorpayPaymentId: "pay_pendingpay",
        razorpayOrderId: "rzp_pendingpay",
        capturedAmountPaise: 25000,
        source: "webhook_capture_after_cancellation",
      });
      // Accepted is not settled: non-terminal outcome, but NOT alert-and-forget.
      expect(outcome).toMatchObject({
        refunded: false,
        reason: "refund_refused",
        detail: "gateway accepted the refund as pending; not settled yet",
        parkReason: "late_capture_refund_pending",
        refundAttempts: 1,
      });
      const order = savedDocs["orders/ord_pendingpay"];
      expect(order.captureFulfillmentState).toBe("refund_pending");
      expect(order.captureFulfillment).toMatchObject({
        state: "refund_pending",
        paymentId: "pay_pendingpay",
        attempts: 3,
        detail: "late_capture_after_customer_cancel",
        reason: "capture_after_expiry",
        refundId: "rfnd_pay_pendingpay",
      });
      expect(order.lateCaptureRefundRetry).toMatchObject({
        razorpayPaymentId: "pay_pendingpay",
        attempts: 1,
        state: "refund_pending",
        pendingRefundId: "rfnd_pay_pendingpay",
      });
      expect(parkedDoc("pay_pendingpay")).toMatchObject({
        status: "needs_review",
        reason: "late_capture_refund_pending",
        lateCaptureRefundAttempts: 1,
        lateCaptureRefundRetryState: "refund_pending",
        lateCaptureRefundPendingRefundId: "rfnd_pay_pendingpay",
      });
      // Durable staff surface: one PENDING Refunds-console row to chase if the
      // bank later fails this pending refund.
      expect(savedDocs["refunds/refund_cancel_ord_pendingpay"]).toMatchObject({
        orderId: "ord_pendingpay",
        paymentId: "pay_pendingpay",
        razorpayPaymentId: "pay_pendingpay",
        amountPaise: 25000,
        capturedPaise: 25000,
        status: "PENDING",
        ownership: "machine",
        reason: "LATE_CAPTURE_REFUND_PENDING_REVIEW",
        gatewayStatus: "pending",
        gatewayRefundId: "rfnd_pay_pendingpay",
      });
      expect(order.status).toMatchObject({ code: "CANCELLED" });
    } finally {
      restore();
    }
  });

  it("the sweep resumes an UNCERTAIN late-capture failure under the ORIGINAL latecap identity, not unful_", async () => {
    savedDocs["orders/ord_sweep_samekey"] =
      customerCancelledBeforeAcceptance("ord_sweep_samekey");
    const keys: string[] = [];
    let posts = 0;
    __setRefundPostForTests(async (paymentId: string, body: any, key: string) => {
      posts += 1;
      keys.push(key);
      if (posts === 1) {
        // UNCERTAIN failure (lost response): the claim is RETAINED under the
        // latecap_<order>_<payment> identity. A resume under unful_… would be
        // refused by autoRefund on every tick, burning the attempt budget.
        throw new Error("socket hang up");
      }
      return {
        id: `rfnd_${paymentId}`,
        payment_id: paymentId,
        amount: body.amount ?? 25000,
        status: "processed",
      };
    });
    try {
      const first = await refundLateCaptureOnCancelledOrder({
        orderId: "ord_sweep_samekey",
        razorpayPaymentId: "pay_sweep_samekey",
        razorpayOrderId: "rzp_sweep_samekey",
        capturedAmountPaise: 25000,
        source: "webhook_capture_after_cancellation",
      });
      expect(first).toMatchObject({ refunded: false, refundAttempts: 1 });
      const seeded = savedDocs["orders/ord_sweep_samekey"];
      expect(seeded.captureFulfillmentState).toBe("refund_failed");
      expect(seeded.refundActiveClaim).toMatchObject({
        requestId: "latecap_ord_sweep_samekey_pay_sweep_samekey",
      });

      const { recoverStuckCaptureFulfilments } = await import(
        "../src/modules/payments/captureRecovery"
      );
      const stats = await recoverStuckCaptureFulfilments();
      expect(stats.refunded).toBe(1);
      // Exactly one resume POST happened — not a refused resume per tick.
      expect(posts).toBe(2);
      // Same gateway idempotency key ⇒ the resume replayed the ORIGINAL intent.
      expect(keys[1]).toBe(keys[0]);
      const order = savedDocs["orders/ord_sweep_samekey"];
      expect(order.refundedTotalPaise).toBe(25000);
      expect(order.captureFulfillment).toMatchObject({
        state: "refunded",
        paymentId: "pay_sweep_samekey",
      });
      expect(order.status).toMatchObject({ code: "CANCELLED" });
    } finally {
      restore();
    }
  });

  it("keeps the EXPIRY path unchanged", async () => {
    savedDocs["orders/ord_expiry"] = CANCELLED("ord_expiry", {
      cancellationReason: "payment_not_completed",
      // Server-owned marker the unpaid-expiry sweep writes in its cancel
      // transaction. The free-text reason alone is not proof (F2, W22-R5).
      cancellationOrigin: "expiry_sweep",
      petpoojaCancelRequestedBy: "system",
    });
    try {
      const outcome = await refundLateCaptureOnCancelledOrder({
        orderId: "ord_expiry",
        razorpayPaymentId: "pay_expiry",
        razorpayOrderId: "rzp_expiry",
        capturedAmountPaise: 25000,
        source: "webhook_capture_after_expiry",
      });
      expect(outcome).toMatchObject({ refunded: true, reason: "captured_after_expiry" });
      expect(control.refundPosts).toHaveLength(1);
      expect(parkedDoc("pay_expiry")).toMatchObject({
        status: "auto_refunded",
        reason: "capture_after_expiry_refunded",
      });
    } finally {
      restore();
    }
  });
});

describe("planLateCaptureRefund — the capability boundary", () => {
  it("refunds only a customer cancel recorded before acceptance", () => {
    expect(planLateCaptureRefund(customerCancelledBeforeAcceptance("ord_a"))).toEqual({
      eligible: true,
      kind: "customer_cancelled_before_acceptance",
    });
    expect(
      planLateCaptureRefund(
        customerCancelledBeforeAcceptance("ord_b", { cancelledFromStatus: "PREPARING" })
      )
    ).toEqual({ eligible: false, reason: "kitchen_ticket_accepted" });
    expect(
      planLateCaptureRefund(CANCELLED("ord_c", { cancellationReason: "order_cancelled" }))
    ).toEqual({ eligible: false, reason: "kitchen_acceptance_unproven" });
    // No reason string buys a refund past the kitchen-acceptance boundary —
    // not even the expiry marker on an order the POS already holds.
    expect(
      planLateCaptureRefund(
        CANCELLED("ord_d", {
          cancellationReason: "payment_not_completed",
          petpoojaOrderId: "POS-1",
        })
      )
    ).toEqual({ eligible: false, reason: "kitchen_ticket_accepted" });
    // Legacy US spelling is the same cancelled state (bare string and object).
    expect(
      planLateCaptureRefund(
        customerCancelledBeforeAcceptance("ord_canceled_bare", {
          status: "CANCELED",
        })
      )
    ).toEqual({ eligible: true, kind: "customer_cancelled_before_acceptance" });
    expect(
      planLateCaptureRefund(
        customerCancelledBeforeAcceptance("ord_canceled_obj", {
          status: { code: "CANCELED", label: "Canceled", kind: "cancelled", terminal: true },
        })
      )
    ).toEqual({ eligible: true, kind: "customer_cancelled_before_acceptance" });
    // Live orders belong to the normal confirm path.
    expect(
      planLateCaptureRefund({
        status: { code: "CONFIRMED" },
        cancellationReason: "order_cancelled",
      })
    ).toEqual({ eligible: false, reason: "order_not_expired" });
  });

  it("treats a POS send claim or KOT relay as a ticket that may exist", () => {
    expect(kitchenTicketAccepted({ petpoojaPushClaimedAt: 1 })).toBe(true);
    expect(kitchenTicketAccepted({ kotPushedAt: "TS" })).toBe(true);
    expect(kitchenTicketAccepted({ petpoojaStatus: "pending_retry" })).toBe(true);
    expect(kitchenTicketAccepted({ cancelledFromStatus: "CONFIRMED" })).toBe(false);
  });

  // F2 (W22-R5): `cancellationReason` is free text written from the customer
  // cancel body and the staff bump body. It must never buy the expiry refund.
  it("a forged payment_not_completed reason is not an expiry cancellation", () => {
    // Staff bump: the reason rides the body verbatim and the server canceller
    // marker is a staff identity.
    expect(
      planLateCaptureRefund(
        CANCELLED("ord_forged_staff", {
          cancellationReason: "payment_not_completed",
          petpoojaCancelRequestedBy: "staff@burgonomics.in",
        })
      )
    ).toEqual({ eligible: false, reason: "not_an_expiry_cancellation" });

    // A caller-supplied label impersonating the customer marker buys nothing:
    // no server-recorded cancelledFromStatus means acceptance is unproven.
    expect(
      planLateCaptureRefund(
        CANCELLED("ord_forged_customer", {
          cancellationReason: "payment_not_completed",
          petpoojaCancelRequestedBy: "customer:cust_1",
        })
      )
    ).toEqual({ eligible: false, reason: "kitchen_acceptance_unproven" });

    // Cancelled from PREPARING: the kitchen already had the ticket.
    expect(
      planLateCaptureRefund(
        customerCancelledBeforeAcceptance("ord_forged_preparing", {
          cancellationReason: "payment_not_completed",
          cancelledFromStatus: "PREPARING",
        })
      )
    ).toEqual({ eligible: false, reason: "kitchen_ticket_accepted" });
  });

  it("only the server-owned sweep marker authorizes the expiry refund", () => {
    expect(
      planLateCaptureRefund(
        CANCELLED("ord_sweep_marker", {
          cancellationReason: "payment_not_completed",
          cancellationOrigin: "expiry_sweep",
        })
      )
    ).toEqual({ eligible: true, kind: "expiry" });
    // The marker never overrides the kitchen-acceptance capability boundary.
    expect(
      planLateCaptureRefund(
        CANCELLED("ord_sweep_marker_pos", {
          cancellationOrigin: "expiry_sweep",
          petpoojaOrderId: "POS-1",
        })
      )
    ).toEqual({ eligible: false, reason: "kitchen_ticket_accepted" });
  });
});
