import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * W9-R6-F1 (P2) — a capture settled by a MONEY CHANNEL must stand the OPS side
 * down itself; W9-R6-F2 (P3) — and the stand-down must never overwrite a human
 * verdict.
 *
 * The scheduled capture-recovery sweep retires the parked
 * `unmatched_payments/ump_gate_<payment>` escalation case and the order's
 * `captureStall` counter for the rows IT settles. `verifyPayment` and the
 * Razorpay webhook settle the same captures, and they run first whenever the
 * provider reaches them before a sweep tick. They confirmed (or compensated)
 * the money truth and left the ops case at `status: needs_review` with its
 * escalation alert live, plus the stall counter. The gate is terminal after
 * that, so the row leaves every recoverable lane and NO sweep ever re-reads it:
 * ops keeps a page that says "neither confirmed nor refunded — decide manually"
 * about an order that is already confirmed (staff told to refund a paid order)
 * or already refunded (staff chasing money that is back with the customer).
 *
 * Contract pinned here:
 *  - verify success on a `fulfillable` row with a LIVE delivered escalation:
 *    stall nulled, case stamped `recovered.confirmed` and a
 *    `recovered_confirmed` "do NOT refund" follow-up actually emitted;
 *  - verify's refunded arm: stall nulled, case leaves `needs_review`;
 *  - both are replay-idempotent (a settled case and an absent stall are not
 *    rewritten);
 *  - the same stand-down happens on the WEBHOOK confirm arm and the webhook
 *    compensated arm;
 *  - a compensation that is only PENDING/FAILED at the gateway keeps its case
 *    and its stall (retiring it as "refund already issued" would be a lie);
 *  - F2: a staff verdict committing between the caller's snapshot and the write
 *    survives with ZERO case writes, because the gate and the write are one
 *    transaction.
 *
 * The harness is the proven verify/webhook double used by
 * `payments.verify-kot-parity.test.ts`: in-process datastore with serializable
 * transaction emulation, real capture gate + real channel code, no network.
 */
const { mockDb, docs, writeLog, control, snapshots } = vi.hoisted(() => {
  process.env.OTP_HMAC_SECRET = "test_otp_capture_ops_channel";

  type Rec = { data: any; version: number };
  const docs = new Map<string, Rec>();
  const writeLog: Array<{ path: string; data: any; merge?: boolean }> = [];
  const snapshots: any[] = [];
  const control: any = {
    /** Drives `guardCaptureFulfillment` (real gate by default, see beforeEach). */
    guardImpl: async () => {
      throw new Error("guardCaptureFulfillment not stubbed for this test");
    },
    /**
     * path -> merge patch applied by the NEXT transactional read. Models a
     * concurrent commit (a staff verdict) landing between the caller's
     * non-transactional snapshot and the transaction's fresh read.
     */
    concurrentPatch: new Map<string, any>(),
  };

  const versionOf = (path: string): number => docs.get(path)?.version ?? -1;
  const dataOf = (path: string): any => docs.get(path)?.data;
  const applyWrite = (path: string, data: any, merge?: boolean) => {
    const existing = docs.get(path);
    const next = merge && existing ? { ...existing.data, ...data } : { ...data };
    docs.set(path, { data: next, version: (existing?.version ?? 0) + 1 });
    writeLog.push({ path, data, merge: !!merge });
  };
  /** A commit made by somebody ELSE: versioned, but not part of the write log. */
  const applyForeignCommit = (path: string, patch: any) => {
    const existing = docs.get(path);
    docs.set(path, {
      data: { ...(existing?.data || {}), ...patch },
      version: (existing?.version ?? 0) + 1,
    });
  };

  // Commits run one at a time, in arrival order (Firestore commit semantics).
  let commitTail: Promise<unknown> = Promise.resolve();
  const enqueueCommit = <T>(task: () => T): Promise<T> => {
    const run = commitTail.then(task, task);
    commitTail = run.then(() => undefined, () => undefined);
    return run;
  };

  const runTransaction = (fn: (tx: any) => any): Promise<any> => {
    const attempt = async (): Promise<any> => {
      for (let tries = 0; tries <= 8; tries++) {
        const readVersions = new Map<string, number>();
        const writes: Array<{ path: string; data: any; merge?: boolean }> = [];
        const tx = {
          get: async (ref: any) => {
            const foreign = control.concurrentPatch.get(ref.path);
            if (foreign) {
              control.concurrentPatch.delete(ref.path);
              applyForeignCommit(ref.path, foreign);
            }
            readVersions.set(ref.path, versionOf(ref.path));
            const data = dataOf(ref.path);
            return { exists: data !== undefined, data: () => data, ref };
          },
          set: (ref: any, data: any, opts?: any) =>
            void writes.push({ path: ref.path, data, merge: !!opts?.merge }),
          update: (ref: any, data: any) => void writes.push({ path: ref.path, data, merge: true }),
        };

        const result = await fn(tx);
        const conflicted = (): boolean =>
          [...readVersions.entries()].some(([path, v]) => versionOf(path) !== v);

        if (writes.length === 0) {
          if (conflicted()) continue;
          return result;
        }

        const outcome = await enqueueCommit(() => {
          if (conflicted()) return { conflicted: true as const };
          for (const w of writes) applyWrite(w.path, w.data, w.merge);
          return { conflicted: false as const, result };
        });
        if (!outcome.conflicted) return outcome.result;
      }
      const err: any = new Error("SIMULATED_TRANSACTION_CONTENTION: retries exhausted");
      err.code = "ABORTED";
      throw err;
    };
    return attempt();
  };

  const docRef = (colName: string, docId: string) => {
    const path = `${colName}/${docId}`;
    return {
      id: docId,
      path,
      get: async () => ({
        exists: dataOf(path) !== undefined,
        data: () => dataOf(path),
        ref: docRef(colName, docId),
      }),
      set: async (data: any, opts?: any) => applyWrite(path, data, !!opts?.merge),
      create: async (data: any) => {
        if (docs.has(path)) {
          const err: any = new Error("ALREADY_EXISTS: Document already exists");
          err.code = 6;
          throw err;
        }
        applyWrite(path, data, false);
      },
      update: async (data: any) => applyWrite(path, data, true),
      delete: async () => void docs.delete(path),
    };
  };

  // Dotted top-level keys win over a nested walk so both payment shapes resolve.
  const getByPath = (obj: any, path: string) =>
    obj != null && Object.prototype.hasOwnProperty.call(obj, path)
      ? obj[path]
      : path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), obj);

  const collectionMock = (colName: string) => {
    const filters: Array<{ field: string; value: any }> = [];
    const q: any = {
      where: (field: string, _op: string, value: any) => {
        filters.push({ field, value });
        return q;
      },
      orderBy: () => q,
      startAfter: () => q,
      limit: () => q,
      get: async () => {
        const found = [...docs.entries()]
          .filter(([path]) => path.startsWith(`${colName}/`))
          .filter(([, rec]) => filters.every((f) => getByPath(rec.data, f.field) === f.value))
          .map(([path, rec]) => {
            const [col, id] = path.split("/");
            return { id, ref: docRef(col, id), data: () => rec.data };
          });
        return { empty: found.length === 0, size: found.length, docs: found };
      },
      doc: (docId?: string) =>
        docRef(colName, docId || `auto_${Math.random().toString(36).slice(2, 8)}`),
    };
    return q;
  };

  const mockDb: any = { collection: collectionMock, runTransaction };

  return { mockDb, docs, writeLog, control, snapshots };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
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

// The decision gate is the subject's INPUT: the same real implementation is the
// default (a clean order is `fulfillable`), and each compensation case drives
// the outcome it needs. Everything else in the module stays real, because the
// recovery module shares its constants and predicates.
vi.mock("../src/modules/payments/captureFulfillment", async (io) => {
  const actual = await io<any>();
  return {
    ...actual,
    guardCaptureFulfillment: vi.fn((...args: any[]) => control.guardImpl(...args)),
  };
});

// The alert transport is recorded instead of being sent: the follow-up's DELIVERY
// state (not just its text) is what the ops case must show.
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

import { verifyPayment } from "../src/modules/payments/razorpay.service";
import { handleRazorpayWebhook } from "../src/modules/payments/webhookHandler";
import {
  retireRefundedCaptureOpsState,
  settleCaptureOpsAfterChannelOutcome,
} from "../src/modules/payments/captureRecovery";
import { config } from "../src/config/env";

const ORDER_AMOUNT_PAISE = 25000;
const CASE = (paymentId: string) => `unmatched_payments/ump_gate_${paymentId}`;
const ORDER = (orderId: string) => `orders/${orderId}`;
const docOf = (path: string) => docs.get(path)?.data;

const STALL = {
  paymentId: "stale",
  gateState: "fulfillable",
  failedAttempts: 13,
  firstFailureAtMs: 1,
  lastFailureAtMs: 2,
  escalatedAtMs: 3,
};

/** A paid, PLACED order still sitting in the confirmation lane. */
function seedConfirmableOrder(orderId: string, gatewayOrderId: string) {
  const paymentId = `pay_${orderId}`;
  docOfSeed(ORDER(orderId), {
    id: orderId,
    branchId: "branch_ops_channel",
    orderType: "delivery",
    customerId: "cust_ops_channel",
    paymentStatus: "pending",
    pricing: { grandTotal: ORDER_AMOUNT_PAISE / 100 },
    status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
    routeTransferStatus: "transferred",
  });
  // P1-F: verification requires the durable server intent binding the gateway
  // order to this internal order (and carrying the amount authority).
  docOfSeed(`payment_intents/intent_${orderId}`, {
    razorpayOrderId: gatewayOrderId,
    orderId,
    amountPaise: ORDER_AMOUNT_PAISE,
    branchId: "branch_ops_channel",
    customerId: "cust_ops_channel",
    createdAtMs: Date.now(),
    expiresAtMs: Date.now() + 60_000,
  });
  return paymentId;
}

function docOfSeed(path: string, data: any) {
  docs.set(path, { data, version: 0 });
}

/** The stuck-decision surface a failing sweep would have left behind. */
function seedStuckOpsSurface(
  orderId: string,
  paymentId: string,
  gateState: "fulfillable" | "refunded" | "refund_pending" | "refund_failed",
  alertDelivery: Record<string, any>
) {
  const order = docOf(ORDER(orderId));
  docs.set(ORDER(orderId), {
    data: {
      ...order,
      captureFulfillment: {
        state: gateState,
        paymentId,
        atMs: Date.now() - 6 * 60 * 60_000,
        attempts: 13,
        detail: "p1",
      },
      captureFulfillmentState: gateState,
      captureStall: { ...STALL, paymentId, gateState },
    },
    version: (docs.get(ORDER(orderId))?.version ?? 0) + 1,
  });
  docs.set(CASE(paymentId), {
    data: {
      eventId: `gate_${paymentId}`,
      orderId,
      razorpayPaymentId: paymentId,
      claimedOrderId: orderId,
      amount: null,
      currency: "INR",
      status: "needs_review",
      reason: "capture_decision_stuck",
      gateState,
      attempts: 13,
      staffAction: "confirm_or_refund_manually",
      receivedAt: "MOCK_TIMESTAMP",
      alertDelivery,
    },
    version: 0,
  });
}

const DELIVERED_ALERT = {
  state: "delivered",
  attempts: 1,
  alertKind: "stuck_decision",
  deliveredAtMs: 12_345,
  leaseUntilMs: 0,
  nextAttemptAtMs: 0,
};

const PENDING_ALERT = {
  state: "pending",
  attempts: 2,
  alertKind: "stuck_decision",
  lastError: "slack_transport",
  leaseUntilMs: 0,
  nextAttemptAtMs: 0,
};

function mockReqRes(payload: any) {
  const req: any = { headers: {}, body: payload };
  let statusCode = 0;
  let body: any = null;
  const res: any = {
    status: (code: number) => {
      statusCode = code;
      return { json: (obj: any) => void (body = obj) };
    },
  };
  return { req, res, out: () => ({ statusCode, body }) };
}

const capturedPayload = (eventId: string, orderId: string, paymentId: string, gatewayOrderId: string) => ({
  id: eventId,
  event: "payment.captured",
  created_at: Math.floor(Date.now() / 1000),
  payload: {
    payment: {
      entity: {
        id: paymentId,
        order_id: gatewayOrderId,
        amount: ORDER_AMOUNT_PAISE,
        currency: "INR",
        notes: { orderId, branchId: "branch_ops_channel" },
      },
    },
  },
});

const caseWrites = (paymentId: string) =>
  writeLog.filter((w) => w.path === CASE(paymentId));

const stallWrites = (orderId: string) =>
  writeLog.filter(
    (w) => w.path === ORDER(orderId) && w.data != null && "captureStall" in w.data
  );

const recoveryFollowUps = () =>
  snapshots.filter((s) =>
    String(s.message || "").includes("RECOVERED AUTOMATICALLY")
  );

const verifyParams = (orderId: string, gatewayOrderId: string) => ({
  orderId,
  razorpayOrderId: gatewayOrderId,
  razorpayPaymentId: `pay_${orderId}`,
  razorpaySignature: "mock_signature_valid",
});

describe("W9-R6-F1 — a channel-settled capture stands its ops surface down", () => {
  let prevPaymentMock: boolean;
  let prevPetpoojaMock: boolean;
  let realGuard: any;

  beforeEach(async () => {
    for (const key of [...docs.keys()]) docs.delete(key);
    writeLog.length = 0;
    snapshots.length = 0;
    control.concurrentPatch.clear();
    const actual = await vi.importActual<any>(
      "../src/modules/payments/captureFulfillment"
    );
    realGuard = actual.guardCaptureFulfillment;
    control.guardImpl = realGuard;
    prevPaymentMock = config.mock.paymentGateway;
    prevPetpoojaMock = config.mock.petpoojaPos;
    config.mock.paymentGateway = true; // no gateway egress
    config.mock.petpoojaPos = true; // mock POS — no vendor egress
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("UNEXPECTED NETWORK CALL — this suite must never reach a provider");
      })
    );
  });

  afterEach(() => {
    config.mock.paymentGateway = prevPaymentMock;
    config.mock.petpoojaPos = prevPetpoojaMock;
    vi.unstubAllGlobals();
  });

  it("verify success on a `fulfillable` row clears the stall and follows up on a DELIVERED escalation", async () => {
    const gatewayOrder = "rzp_ops_verify_ok";
    const paymentId = seedConfirmableOrder("ord_ops_verify_ok", gatewayOrder);
    seedStuckOpsSurface("ord_ops_verify_ok", paymentId, "fulfillable", { ...DELIVERED_ALERT });

    const result: any = await verifyPayment(verifyParams("ord_ops_verify_ok", gatewayOrder));
    expect(result.success).toBe(true);

    // The money truth is unchanged…
    const order = docOf(ORDER("ord_ops_verify_ok"));
    expect(order.paymentStatus).toBe("completed");
    expect(order.status).toMatchObject({ code: "CONFIRMED" });
    // …and the ops surface followed it: no stall counter, and the case records
    // the confirmation so nobody refunds an order that is going to be cooked.
    expect(order.captureStall).toBeNull();
    const caseDoc = docOf(CASE(paymentId));
    expect(caseDoc.status).toBe("needs_review");
    expect(caseDoc.recovered).toMatchObject({ outcome: "confirmed" });
    expect(caseDoc.recovered.note.toLowerCase()).toContain("do not refund");
    // A delivered page may already be in a human's hands, so it is NOT
    // superseded — a second "do NOT refund" alert is sent on the same outbox.
    expect(caseDoc.alertDelivery).toMatchObject({
      state: "delivered",
      alertKind: "recovered_confirmed",
    });
    const followUps = recoveryFollowUps();
    expect(followUps).toHaveLength(1);
    expect(followUps[0].message.toLowerCase()).toContain("do not refund");
    expect(followUps[0].message).toContain("ord_ops_verify_ok");
  });

  it("verify success on a row with an UNDELIVERED escalation supersedes it instead of paging again", async () => {
    const gatewayOrder = "rzp_ops_verify_pending";
    const paymentId = seedConfirmableOrder("ord_ops_verify_pending", gatewayOrder);
    seedStuckOpsSurface("ord_ops_verify_pending", paymentId, "fulfillable", {
      ...PENDING_ALERT,
    });

    const result: any = await verifyPayment(
      verifyParams("ord_ops_verify_pending", gatewayOrder)
    );
    expect(result.success).toBe(true);

    const caseDoc = docOf(CASE(paymentId));
    expect(caseDoc.recovered).toMatchObject({ outcome: "confirmed" });
    // The page never went out, so it must not: the truthful outcome supersedes it.
    expect(caseDoc.alertDelivery.state).toBe("superseded");
    expect(caseDoc.alertDelivery.lastError).toBe("gate_recovered");
    expect(recoveryFollowUps()).toHaveLength(0);
    expect(docOf(ORDER("ord_ops_verify_pending")).captureStall).toBeNull();
  });

  it("is replay-idempotent: a second verify after recovery writes nothing to the case or stall", async () => {
    const gatewayOrder = "rzp_ops_replay";
    const paymentId = seedConfirmableOrder("ord_ops_replay", gatewayOrder);
    seedStuckOpsSurface("ord_ops_replay", paymentId, "fulfillable", { ...DELIVERED_ALERT });

    const first: any = await verifyPayment(verifyParams("ord_ops_replay", gatewayOrder));
    expect(first.success).toBe(true);
    const caseAfterFirst = JSON.parse(JSON.stringify(docOf(CASE(paymentId))));
    const caseWritesAfterFirst = caseWrites(paymentId).length;
    const stallWritesAfterFirst = stallWrites("ord_ops_replay").length;
    expect(caseWritesAfterFirst).toBeGreaterThan(0);
    expect(stallWritesAfterFirst).toBeGreaterThan(0);

    const second: any = await verifyPayment(verifyParams("ord_ops_replay", gatewayOrder));
    expect(second.success).toBe(true);

    expect(caseWrites(paymentId)).toHaveLength(caseWritesAfterFirst);
    expect(stallWrites("ord_ops_replay")).toHaveLength(stallWritesAfterFirst);
    expect(docOf(CASE(paymentId))).toEqual(caseAfterFirst);
    expect(recoveryFollowUps()).toHaveLength(1);
  });

  it("verify's refunded arm clears the stall and takes the case out of the review queue", async () => {
    const gatewayOrder = "rzp_ops_verify_refunded";
    const paymentId = seedConfirmableOrder("ord_ops_verify_refunded", gatewayOrder);
    seedStuckOpsSurface("ord_ops_verify_refunded", paymentId, "refunded", {
      ...PENDING_ALERT,
    });
    control.guardImpl = async () => ({
      outcome: "refunded",
      state: "refunded",
      refundId: "rfnd_ops_verify_refunded",
    });

    await expect(
      verifyPayment(verifyParams("ord_ops_verify_refunded", gatewayOrder))
    ).rejects.toMatchObject({ code: "ORDER_ITEM_UNAVAILABLE_REFUNDED" });

    const order = docOf(ORDER("ord_ops_verify_refunded"));
    expect(order.captureStall).toBeNull();
    const caseDoc = docOf(CASE(paymentId));
    expect(caseDoc.status).toBe("refunded_externally");
    expect(caseDoc.staffAction).toBe("refund_already_issued_do_not_confirm");
    expect(caseDoc.alertDelivery.state).toBe("superseded");
    expect(caseDoc.alertDelivery.lastError).toBe("refunded_externally");
  });

  it("webhook confirm arm performs the same stand-down", async () => {
    const gatewayOrder = "rzp_ops_webhook_ok";
    const paymentId = seedConfirmableOrder("ord_ops_webhook_ok", gatewayOrder);
    seedStuckOpsSurface("ord_ops_webhook_ok", paymentId, "fulfillable", {
      ...DELIVERED_ALERT,
    });

    const call = mockReqRes(
      capturedPayload("evt_ops_webhook_ok", "ord_ops_webhook_ok", paymentId, gatewayOrder)
    );
    await handleRazorpayWebhook(call.req, call.res);

    expect(call.out().statusCode).toBe(200);
    const order = docOf(ORDER("ord_ops_webhook_ok"));
    expect(order.paymentStatus).toBe("completed");
    expect(order.captureStall).toBeNull();
    const caseDoc = docOf(CASE(paymentId));
    expect(caseDoc.recovered).toMatchObject({ outcome: "confirmed" });
    expect(caseDoc.alertDelivery).toMatchObject({
      state: "delivered",
      alertKind: "recovered_confirmed",
    });
    expect(recoveryFollowUps()).toHaveLength(1);
  });

  it("a REDELIVERY of an already-confirmed capture still stands the case down (crash backstop)", async () => {
    const gatewayOrder = "rzp_ops_webhook_redelivery";
    const paymentId = seedConfirmableOrder("ord_ops_webhook_redelivery", gatewayOrder);
    // The confirmation landed in an earlier delivery/verify, which then died
    // before its own stand-down. The gate is terminal, so only this redelivery
    // can still retire the page.
    docOfSeed(ORDER("ord_ops_webhook_redelivery"), {
      ...docOf(ORDER("ord_ops_webhook_redelivery")),
      paymentStatus: "completed",
      payment: { status: "completed", razorpayPaymentId: paymentId },
      status: { code: "CONFIRMED", label: "Order confirmed", kind: "upcoming", terminal: false },
    });
    seedStuckOpsSurface("ord_ops_webhook_redelivery", paymentId, "fulfillable", {
      ...PENDING_ALERT,
    });

    const call = mockReqRes(
      capturedPayload(
        "evt_ops_webhook_redelivery",
        "ord_ops_webhook_redelivery",
        paymentId,
        gatewayOrder
      )
    );
    await handleRazorpayWebhook(call.req, call.res);

    expect(call.out().statusCode).toBe(200);
    const order = docOf(ORDER("ord_ops_webhook_redelivery"));
    expect(order.captureStall).toBeNull();
    const caseDoc = docOf(CASE(paymentId));
    expect(caseDoc.recovered).toMatchObject({ outcome: "confirmed" });
    expect(caseDoc.alertDelivery.state).toBe("superseded");
  });

  it("webhook compensated arm takes the case out of the review queue", async () => {    const gatewayOrder = "rzp_ops_webhook_refunded";
    const paymentId = seedConfirmableOrder("ord_ops_webhook_refunded", gatewayOrder);
    seedStuckOpsSurface("ord_ops_webhook_refunded", paymentId, "refunded", {
      ...PENDING_ALERT,
    });
    control.guardImpl = async () => ({
      outcome: "refunded",
      state: "refunded",
      refundId: "rfnd_ops_webhook_refunded",
    });

    const call = mockReqRes(
      capturedPayload(
        "evt_ops_webhook_refunded",
        "ord_ops_webhook_refunded",
        paymentId,
        gatewayOrder
      )
    );
    await handleRazorpayWebhook(call.req, call.res);

    expect(call.out().statusCode).toBe(200);
    expect(call.out().body).toMatchObject({ status: "captured_unfulfillable" });
    expect(docOf(ORDER("ord_ops_webhook_refunded")).captureStall).toBeNull();
    expect(docOf(CASE(paymentId)).status).toBe("refunded_externally");
  });
});

describe("W9-R6-F1 — a NOT-proven compensation keeps its case", () => {
  beforeEach(() => {
    for (const key of [...docs.keys()]) docs.delete(key);
    writeLog.length = 0;
    snapshots.length = 0;
    control.concurrentPatch.clear();
  });

  it.each(["refund_pending", "refund_failed"] as const)(
    "a `%s` gate is not retired as 'refund already issued'",
    async (gateState) => {
      const orderId = `ord_ops_${gateState}`;
      const paymentId = `pay_${orderId}`;
      docOfSeed(ORDER(orderId), {
        id: orderId,
        status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
        payment: { status: "completed", razorpayPaymentId: paymentId },
        captureFulfillment: { state: gateState, paymentId, atMs: 1, attempts: 2 },
        captureFulfillmentState: gateState,
        captureStall: { ...STALL, paymentId, gateState },
      });
      docOfSeed(CASE(paymentId), {
        orderId,
        razorpayPaymentId: paymentId,
        status: "needs_review",
        alertDelivery: { ...PENDING_ALERT },
      });

      await settleCaptureOpsAfterChannelOutcome(orderId, paymentId, "compensated");

      // Nothing was written: the money has NOT gone back, so the human who owns
      // the owed refund keeps their case and the stall counter that paged them.
      expect(writeLog.filter((w) => w.path === CASE(paymentId))).toHaveLength(0);
      expect(writeLog.filter((w) => w.path === ORDER(orderId))).toHaveLength(0);
      expect(docOf(CASE(paymentId)).status).toBe("needs_review");
      expect(docOf(ORDER(orderId)).captureStall).not.toBeNull();
    }
  );

  it("a `confirmed` outcome never stands down a row another channel compensated", async () => {
    const orderId = "ord_ops_confirmed_mismatch";
    const paymentId = "pay_ops_confirmed_mismatch";
    docOfSeed(ORDER(orderId), {
      id: orderId,
      status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
      captureFulfillment: { state: "refunded", paymentId, atMs: 1, attempts: 2 },
      captureFulfillmentState: "refunded",
      captureStall: { ...STALL, paymentId },
    });
    docOfSeed(CASE(paymentId), {
      orderId,
      razorpayPaymentId: paymentId,
      status: "needs_review",
      alertDelivery: { ...PENDING_ALERT },
    });

    await settleCaptureOpsAfterChannelOutcome(orderId, paymentId, "confirmed");

    expect(writeLog).toHaveLength(0);
    expect(docOf(CASE(paymentId)).status).toBe("needs_review");
  });

  it("is a no-op for another payment's gate", async () => {
    const orderId = "ord_ops_foreign_gate";
    docOfSeed(ORDER(orderId), {
      id: orderId,
      captureFulfillment: { state: "fulfillable", paymentId: "pay_someone_else", atMs: 1 },
      captureFulfillmentState: "fulfillable",
      captureStall: { ...STALL },
    });

    await settleCaptureOpsAfterChannelOutcome(orderId, "pay_our_payment", "confirmed");

    expect(writeLog).toHaveLength(0);
  });
});

describe("W9-R6-F2 — the refunded-externally verdict cannot overwrite a human", () => {
  beforeEach(() => {
    for (const key of [...docs.keys()]) docs.delete(key);
    writeLog.length = 0;
    snapshots.length = 0;
    control.concurrentPatch.clear();
  });

  it("a staff `resolved` committing before the write survives, with ZERO case writes", async () => {
    const orderId = "ord_ops_staff_race";
    const paymentId = "pay_ops_staff_race";
    docOfSeed(ORDER(orderId), {
      id: orderId,
      captureFulfillment: { state: "refunded", paymentId, atMs: 1, attempts: 1 },
      captureFulfillmentState: "refunded",
      captureStall: { ...STALL, paymentId },
    });
    docOfSeed(CASE(paymentId), {
      orderId,
      razorpayPaymentId: paymentId,
      status: "needs_review",
      alertDelivery: { ...PENDING_ALERT },
    });
    // A human settles the case between the caller's snapshot and the
    // transaction's fresh read — the exact window the old read-modify-write pair
    // lost the verdict in.
    control.concurrentPatch.set(CASE(paymentId), {
      status: "resolved",
      staffAction: "refunded_by_staff",
      resolvedAtMs: 999,
    });

    await retireRefundedCaptureOpsState(orderId, paymentId);

    const caseDoc = docOf(CASE(paymentId));
    expect(caseDoc.status).toBe("resolved");
    expect(caseDoc.staffAction).toBe("refunded_by_staff");
    expect(caseDoc.resolvedAtMs).toBe(999);
    expect(caseDoc.refundedExternallyAtMs).toBeUndefined();
    // The machine wrote NOTHING on that case, and did not page over the verdict.
    expect(writeLog.filter((w) => w.path === CASE(paymentId))).toHaveLength(0);
    expect(snapshots.some((s) => String(s.message || "").includes("REFUNDED at the gateway"))).toBe(
      false
    );
    // The stall counter still clears: the refund is terminal either way.
    expect(docOf(ORDER(orderId)).captureStall).toBeNull();
  });

  it("a DELIVERED alert keeps its delivery record while the case is settled", async () => {
    const orderId = "ord_ops_delivered";
    const paymentId = "pay_ops_delivered";
    docOfSeed(ORDER(orderId), {
      id: orderId,
      captureFulfillment: { state: "refunded", paymentId, atMs: 1 },
      captureFulfillmentState: "refunded",
      captureStall: { ...STALL, paymentId },
    });
    docOfSeed(CASE(paymentId), {
      orderId,
      razorpayPaymentId: paymentId,
      status: "needs_review",
      alertDelivery: { ...DELIVERED_ALERT },
    });

    await retireRefundedCaptureOpsState(orderId, paymentId);

    const caseDoc = docOf(CASE(paymentId));
    expect(caseDoc).toMatchObject({ status: "refunded_externally" });
    expect(caseDoc.alertDelivery).toMatchObject({
      state: "delivered",
      deliveredAtMs: 12_345,
      alertKind: "stuck_decision",
    });
    expect(caseDoc.alertDelivery.lastError).toBeUndefined();
  });

  it("is idempotent: a replay writes nothing and pages nobody again", async () => {
    const orderId = "ord_ops_replay_case";
    const paymentId = "pay_ops_replay_case";
    docOfSeed(ORDER(orderId), {
      id: orderId,
      captureFulfillment: { state: "refunded", paymentId, atMs: 1 },
      captureFulfillmentState: "refunded",
      captureStall: { ...STALL, paymentId },
    });
    docOfSeed(CASE(paymentId), {
      orderId,
      razorpayPaymentId: paymentId,
      status: "needs_review",
      alertDelivery: { ...PENDING_ALERT },
    });

    await retireRefundedCaptureOpsState(orderId, paymentId);
    const caseAfterFirst = JSON.parse(JSON.stringify(docOf(CASE(paymentId))));
    const caseWritesAfterFirst = writeLog.filter((w) => w.path === CASE(paymentId)).length;
    const snapshotCountAfterFirst = snapshots.length;
    expect(caseWritesAfterFirst).toBeGreaterThan(0);
    expect(snapshotCountAfterFirst).toBeGreaterThan(0);

    await retireRefundedCaptureOpsState(orderId, paymentId);

    expect(writeLog.filter((w) => w.path === CASE(paymentId))).toHaveLength(
      caseWritesAfterFirst
    );
    expect(docOf(CASE(paymentId))).toEqual(caseAfterFirst);
    expect(snapshots).toHaveLength(snapshotCountAfterFirst);
  });
});

describe("W10-R6-F1 — a foreign second capture is never reported as this payment's refund", () => {
  let prevPaymentMock: boolean;
  let prevPetpoojaMock: boolean;

  beforeEach(() => {
    for (const key of [...docs.keys()]) docs.delete(key);
    writeLog.length = 0;
    snapshots.length = 0;
    control.concurrentPatch.clear();
    prevPaymentMock = config.mock.paymentGateway;
    prevPetpoojaMock = config.mock.petpoojaPos;
    config.mock.paymentGateway = true; // no gateway egress
    config.mock.petpoojaPos = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("UNEXPECTED NETWORK CALL — this suite must never reach a provider");
      })
    );
  });

  afterEach(() => {
    config.mock.paymentGateway = prevPaymentMock;
    config.mock.petpoojaPos = prevPetpoojaMock;
    vi.unstubAllGlobals();
  });

  /** The order's gate is a compensation record for a DIFFERENT capture. */
  function seedForeignCompensation(orderId: string, foreignPaymentId: string) {
    const paymentId = seedConfirmableOrder(orderId, `rzp_${orderId}`);
    docOfSeed(ORDER(orderId), {
      ...docOf(ORDER(orderId)),
      captureFulfillment: {
        state: "refunded",
        paymentId: foreignPaymentId,
        atMs: Date.now() - 6 * 60 * 60_000,
        attempts: 2,
      },
      captureFulfillmentState: "refunded",
    });
    docOfSeed(`coupon_redemptions/${orderId}`, {
      code: "RECF1",
      orderId,
      customerId: "cust_ops_channel",
      branchId: "branch_ops_channel",
      discount: 50,
      status: "reserved",
      paymentIntentId: `intent_${orderId}`,
      version: 1,
      reservedAtMs: Date.now(),
      expiresAtMs: Date.now() + 60 * 60_000,
    });
    return paymentId;
  }

  it("verify answers SECOND_CAPTURE_REFUND_QUEUED and keeps the coupon reserved", async () => {
    const orderId = "ord_ops_second_capture_verify";
    seedForeignCompensation(orderId, "pay_foreign_first");
    control.guardImpl = async () => ({
      outcome: "already_compensated",
      state: "refunded",
      provenance: "foreign_capture",
      refundProven: false,
    });

    const err: any = await verifyPayment(
      verifyParams(orderId, `rzp_${orderId}`)
    ).then(
      (r) => ({ unexpectedSuccess: r }),
      (e) => e
    );

    expect(err.unexpectedSuccess).toBeUndefined();
    expect(err.statusCode).toBe(409);
    expect(err.code).toBe("SECOND_CAPTURE_REFUND_QUEUED");
    // Truthful copy: a manual refund is queued — never "this payment was refunded".
    expect(String(err.message).toLowerCase()).toContain("manual refund");
    expect(String(err.message).toLowerCase()).not.toContain("your payment has been refunded");
    // The order is untouched (no confirm, payment truth unchanged) and no coupon
    // slot was returned from the OTHER capture's refund record.
    const order = docOf(ORDER(orderId));
    expect(order.paymentStatus).toBe("pending");
    expect(order.status).toMatchObject({ code: "PLACED" });
    expect(order.captureFulfillment).toMatchObject({
      state: "refunded",
      paymentId: "pay_foreign_first",
    });
    expect(docOf(`coupon_redemptions/${orderId}`).status).toBe("reserved");
    expect(
      writeLog.filter((w) => w.path === `coupon_redemptions/${orderId}`)
    ).toHaveLength(0);
  });

  it("webhook records an OPEN manual-refund row, not an auto_refunded one", async () => {
    const orderId = "ord_ops_second_capture_webhook";
    seedForeignCompensation(orderId, "pay_foreign_first");
    control.guardImpl = async () => ({
      outcome: "already_compensated",
      state: "refunded",
      provenance: "foreign_capture",
      refundProven: false,
    });

    const call = mockReqRes(
      capturedPayload(
        "evt_ops_second_capture_webhook",
        orderId,
        "pay_second_capture",
        `rzp_${orderId}`
      )
    );
    await handleRazorpayWebhook(call.req, call.res);

    expect(call.out().statusCode).toBe(200);
    expect(call.out().body).toMatchObject({ status: "second_capture_refund_queued" });
    const park = docOf("unmatched_payments/ump_evt_ops_second_capture_webhook");
    expect(park.status).toBe("needs_review");
    expect(park.reason).toBe("second_capture_manual_refund");
    expect(park.staffAction).toBe("refund_second_capture");
    expect(park.refundId).toBeUndefined();
    expect(docOf(`coupon_redemptions/${orderId}`).status).toBe("reserved");
  });

  it("an OWN-payment compensation keeps the proven-refund contract (409 ORDER_ITEM_UNAVAILABLE_REFUNDED)", async () => {
    const orderId = "ord_ops_own_compensation";
    seedConfirmableOrder(orderId, `rzp_${orderId}`);
    control.guardImpl = async () => ({
      outcome: "already_compensated",
      state: "refunded",
      provenance: "payment",
      refundProven: true,
    });

    const err: any = await verifyPayment(
      verifyParams(orderId, `rzp_${orderId}`)
    ).then(
      (r) => ({ unexpectedSuccess: r }),
      (e) => e
    );

    expect(err.unexpectedSuccess).toBeUndefined();
    expect(err.code).toBe("ORDER_ITEM_UNAVAILABLE_REFUNDED");
    expect(err.statusCode).toBe(409);
    expect(String(err.message).toLowerCase()).toContain("already refunded");
  });
});

describe("W10-R6-F3 — the CASE stand-down does not depend on a stall counter", () => {
  beforeEach(() => {
    for (const key of [...docs.keys()]) docs.delete(key);
    writeLog.length = 0;
    snapshots.length = 0;
    control.concurrentPatch.clear();
  });

  it("a case-only recovery (NO stall counter) still stands the case down, idempotently", async () => {
    const orderId = "ord_ops_case_only";
    const paymentId = "pay_ops_case_only";
    // The stall was already cleared by an earlier tick (or never recorded), and
    // the open escalation case is the only thing left.
    docOfSeed(ORDER(orderId), {
      id: orderId,
      status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
      payment: { status: "completed", razorpayPaymentId: paymentId },
      captureFulfillment: { state: "fulfillable", paymentId, atMs: 1, attempts: 1 },
      captureFulfillmentState: "fulfillable",
    });
    docOfSeed(CASE(paymentId), {
      orderId,
      razorpayPaymentId: paymentId,
      status: "needs_review",
      alertDelivery: { ...PENDING_ALERT },
    });

    await settleCaptureOpsAfterChannelOutcome(orderId, paymentId, "confirmed");

    const caseDoc = docOf(CASE(paymentId));
    expect(caseDoc.status).toBe("needs_review");
    expect(caseDoc.recovered).toMatchObject({ outcome: "confirmed" });
    // The undelivered page never went out: it is superseded, not re-sent.
    expect(caseDoc.alertDelivery.state).toBe("superseded");
    expect(caseDoc.alertDelivery.lastError).toBe("gate_recovered");
    // Nothing invented a stall counter just to clear it.
    expect(writeLog.filter((w) => w.path === ORDER(orderId))).toHaveLength(0);

    const caseWritesAfterFirst = caseWrites(paymentId).length;
    const caseAfterFirst = JSON.parse(JSON.stringify(caseDoc));
    expect(caseWritesAfterFirst).toBeGreaterThan(0);

    await settleCaptureOpsAfterChannelOutcome(orderId, paymentId, "confirmed");
    expect(caseWrites(paymentId)).toHaveLength(caseWritesAfterFirst);
    expect(docOf(CASE(paymentId))).toEqual(caseAfterFirst);
  });

  it("still clears BOTH halves when the stall and the case are present", async () => {
    const orderId = "ord_ops_case_and_stall";
    const paymentId = seedConfirmableOrder(orderId, `rzp_${orderId}`);
    seedStuckOpsSurface(orderId, paymentId, "fulfillable", { ...DELIVERED_ALERT });

    await settleCaptureOpsAfterChannelOutcome(orderId, paymentId, "confirmed");

    expect(docOf(ORDER(orderId)).captureStall).toBeNull();
    const caseDoc = docOf(CASE(paymentId));
    expect(caseDoc.recovered).toMatchObject({ outcome: "confirmed" });
    // A delivered page is followed up (staff may already act on it).
    expect(caseDoc.alertDelivery).toMatchObject({
      state: "delivered",
      alertKind: "recovered_confirmed",
    });
  });
});
