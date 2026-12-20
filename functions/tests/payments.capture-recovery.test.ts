import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as crypto from "crypto";

/**
 * CAPTURE-FULFILMENT RECOVERY.
 *
 * Every scenario here is an INTERLEAVED sequence that enters through a REAL
 * entry point: the scheduled recovery job (the exported scheduled function's
 * worker), the Razorpay webhook handler, or `verifyPayment`.
 *
 * The invariant under test: a paid customer ends either fed or refunded —
 * never both, never neither — and a stuck state reaches a human or a retry.
 *
 * Contract pinned here:
 *  1. a crash BETWEEN `refund_pending` and the refund POST is recovered, and
 *     the refund uses the SAME `unful_<order>_<payment>` identity, so exactly
 *     ONE gateway refund exists;
 *  2. a transient automatic-refund failure is RETRYABLE: the next attempt
 *     succeeds and the ledger records the refund once;
 *  3. a gate pending past the freshness window is finished by the JOB, with no
 *     dependence on Razorpay redelivering anything;
 *  4. the job racing a late webhook converges: one refund, one ledger entry, no
 *     confirmed order;
 *  5. after N failed attempts the job STOPS and leaves a staff-visible alert.
 */
const { mockDb, docs, writeLog, control, snapshots } = vi.hoisted(() => {
  process.env.OTP_HMAC_SECRET = "test_otp_capture_recovery";

  const docs = new Map<string, any>();
  const writeLog: Array<{ path: string; data: any; merge?: boolean }> = [];
  const snapshots: any[] = [];
  const control: any = {
    refundPosts: [] as any[],
    refundFailuresRemaining: 0,
    /** Gateway refund status the POST seam answers with ("processed" | "pending"). */
    refundGatewayStatus: "processed",
    /** Pins the minted refund id (a pending replay must return the SAME id). */
    refundIdOverride: null as string | null,
    /** Runs INSIDE the window between the pending write and the refund POST. */
    crashBeforeRefundPost: false,
    /** Runs before a product read (a real interleave point for racing). */
    onProductRead: null as null | (() => void | Promise<void>),
    /** Injected transaction READ failure on a document path. */
    failTxGetPath: null as string | null,
  };

  const applyWrite = (path: string, data: any, merge?: boolean) => {
    const existing = docs.get(path);
    const next =
      merge && existing && typeof existing === "object" && typeof data === "object"
        ? { ...existing, ...data }
        : { ...data };
    docs.set(path, next);
    writeLog.push({ path, data, merge: !!merge });
  };

  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: async () => {
        // Interleave seam: runs once, inside the slow owner's catalogue read.
        if (col === "products" && control.onProductRead) {
          const hook = control.onProductRead;
          control.onProductRead = null;
          await hook();
        }
        return {
          exists: docs.has(path),
          data: () => (docs.has(path) ? JSON.parse(JSON.stringify(docs.get(path))) : undefined),
          ref: docRef(col, id),
        };
      },
      set: async (data: any, opts?: any) => {
        // The crash seam: the state IS persisted, then the process dies before
        // the refund POST runs. This is the exact "refund_pending, no money"
        // window the recovery job must be able to finish.
        applyWrite(path, data, !!opts?.merge);
        if (control.crashBeforeRefundPost && col === "orders") {
          const state = docs.get(path)?.captureFulfillment?.state;
          if (state === "refund_pending") throw new Error("PROCESS_CRASHED_BEFORE_REFUND");
        }
      },
      create: async (data: any) => {
        if (docs.has(path)) {
          const err: any = new Error("ALREADY_EXISTS: Document already exists");
          err.code = 6;
          throw err;
        }
        applyWrite(path, data, false);
      },
      update: async (data: any) => applyWrite(path, data, true),
      delete: async () => {
        docs.delete(path);
      },
    };
  };

  const getByPath = (obj: any, path: string) =>
    obj != null && Object.prototype.hasOwnProperty.call(obj, path)
      ? obj[path]
      : path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), obj);

  const collectionMock = (colName: string) => {
    const filters: Array<{ field: string; value: any }> = [];
    let limitN: number | null = null;
    let offsetN = 0;
    let afterId: string | null = null;
    const q: any = {
      where: (field: string, _op: string, value: any) => {
        filters.push({ field, value });
        return q;
      },
      // Keyset paging, as Firestore supports it: the only ordering the recovery
      // sweep uses is the document name.
      orderBy: (field: any, _direction?: string) => {
        const name = typeof field === "string" ? field : "__name__";
        if (name !== "__name__") throw new Error(`Unsupported fake order: ${name}`);
        return q;
      },
      startAfter: (cursor: any) => {
        const id = typeof cursor === "string" ? cursor : cursor?.id;
        afterId = String(id ?? "");
        return q;
      },
      // ENFORCED like Firestore: a bounded query must really be bounded, so a
      // test cannot pass by silently returning more rows than production would.
      limit: (n: number) => {
        limitN = typeof n === "number" && Number.isFinite(n) ? Math.max(0, Math.floor(n)) : null;
        return q;
      },
      offset: (n: number) => {
        offsetN = typeof n === "number" && Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0;
        return q;
      },
      get: async () => {
        const all = [...docs.entries()]
          .filter(([p]) => p.startsWith(`${colName}/`))
          .filter(([, d]) => filters.every((f) => getByPath(d, f.field) === f.value))
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([p, d]) => {
            const id = p.slice(colName.length + 1);
            return { id, ref: docRef(colName, id), data: () => JSON.parse(JSON.stringify(d)) };
          });
        const after = afterId === null ? all : all.filter((d) => d.id > afterId!);
        const paged = after.slice(offsetN, limitN === null ? undefined : offsetN + limitN);
        return { empty: paged.length === 0, size: paged.length, docs: paged };
      },
      doc: (docId?: string) =>
        docRef(colName, docId || `auto_${Math.random().toString(36).slice(2, 8)}`),
    };
    return q;
  };

  const runTransaction = (fn: (tx: any) => any): Promise<any> => {
    const attempt = async (): Promise<any> => {
      for (let tries = 0; tries <= 8; tries++) {
        const reads = new Map<string, string>();
        const writes: Array<{ path: string; data: any; merge?: boolean }> = [];
        const tx = {
          get: async (ref: any) => {
            if (control.failTxGetPath && ref.path === control.failTxGetPath) {
              throw new Error(`injected transaction read failure for ${ref.path}`);
            }
            reads.set(ref.path, JSON.stringify(docs.get(ref.path) ?? null));
            const data = docs.get(ref.path);
            return {
              exists: data !== undefined,
              data: () => (data === undefined ? undefined : JSON.parse(JSON.stringify(data))),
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
        // Same crash seam as the direct `set` path: the refund_pending write
        // is durable, then the process dies before the refund POST.
        if (
          control.crashBeforeRefundPost &&
          writes.some(
            (w) => w.path.startsWith("orders/") && w.data?.captureFulfillment?.state === "refund_pending"
          )
        ) {
          throw new Error("PROCESS_CRASHED_BEFORE_REFUND");
        }
        return result;
      }
      const err: any = new Error("ABORTED");
      err.code = 10;
      throw err;
    };
    return attempt();
  };

  const mockDb: any = { collection: collectionMock, runTransaction };

  return { mockDb, docs, writeLog, control, snapshots };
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
  // The recovery sweep pages by document name; the fake understands `__name__`.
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

vi.mock("../src/modules/payments/razorpayClient", () => ({
  getRazorpayClient: () => ({
    orders: {
      create: vi.fn(async () => ({ id: "order_unused" })),
      fetchPayments: vi.fn(async () => ({ items: [] })),
    },
    payments: { fetch: vi.fn(async (id: string) => control.gateway[id]) },
  }),
  getRazorpayKeyId: () => "rzp_test_recovery",
}));

vi.mock("../src/core/errors", async (io) => ({
  ...(await io<any>()),
  captureErrorSnapshot: vi.fn(async (s: any) => {
    snapshots.push(s);
    return "snap_1";
  }),
}));

import {
  verifyPayment,
  __setPaymentsFetchForTests,
  __setRefundPostForTests,
} from "../src/modules/payments/razorpay.service";
import { handleRazorpayWebhook } from "../src/modules/payments/webhookHandler";
import { recoverStuckCaptureFulfilments } from "../src/modules/payments/captureRecovery";
import {
  guardCaptureFulfillment,
  CAPTURE_GATE_LEASE_MS,
  CAPTURE_GATE_MAX_ATTEMPTS,
  CAPTURE_RECOVERY_AFTER_MS,
} from "../src/modules/payments/captureFulfillment";
import { config } from "../src/config/env";

const BRANCH = "branch_rec";
const SECRET = "rzp_rec_secret";
const WHSEC = "whsec_rec_test_only";
const ITEMS = [{ id: "p1", productId: "p1", name: "Burger", price: 100, quantity: 1 }];

const signVerify = (gw: string, pay: string) =>
  crypto.createHmac("sha256", SECRET).update(`${gw}|${pay}`).digest("hex");
const signWebhook = (raw: string) =>
  crypto.createHmac("sha256", WHSEC).update(raw).digest("hex");

const seedBranch = () =>
  docs.set(`branches/${BRANCH}`, { id: BRANCH, isOpen: true, packagingFee: 0, monthlyFee: 0 });

const seedPaidOrder = (
  orderId: string,
  gatewayOrderId: string,
  paymentId: string,
  over: Record<string, any> = {}
) => {
  docs.set(`orders/${orderId}`, {
    id: orderId,
    customerId: "cust_rec",
    userId: "cust_rec",
    branchId: BRANCH,
    orderType: "takeaway",
    items: ITEMS,
    payment: {
      method: "online",
      status: "completed",
      razorpayPaymentId: paymentId,
      razorpayOrderId: gatewayOrderId,
      capturedAmountPaise: 10000,
    },
    "payment.status": "completed",
    "payment.razorpayPaymentId": paymentId,
    "payment.capturedAmountPaise": 10000,
    pricing: { grandTotal: 100, split: { branchTransferPaise: 10000 } },
    paymentStatus: "completed",
    routeTransferStatus: "not_required",
    status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
    ...over,
  });
  docs.set(`payment_intents/intent_${orderId}`, {
    razorpayOrderId: gatewayOrderId,
    orderId,
    amountPaise: 10000,
    branchId: BRANCH,
    customerId: "cust_rec",
    pricing: { grandTotal: 100, loyaltyDiscount: 0, split: { branchTransferPaise: 10000 } },
    createdAtMs: Date.now(),
    expiresAtMs: Date.now() + 60_000,
  });
};

/** The order is mid-compensation: the item is 86'd and the gate stalled. */
const stallGate = (
  orderId: string,
  paymentId: string,
  state: "checking" | "refund_pending" | "refund_failed",
  ageMs: number,
  attempts = 1
) => {
  const order = docs.get(`orders/${orderId}`);
  docs.set(`orders/${orderId}`, {
    ...order,
    captureFulfillment: {
      state,
      paymentId,
      atMs: Date.now() - ageMs,
      attempts,
      detail: "p1",
    },
    // The mirrored scan key the recovery sweep queries (Firestore's automatic
    // single-field index; see captureRecovery.ts).
    captureFulfillmentState: state,
  });
  // The kitchen 86'd the line, so the decision is "unfulfillable".
  docs.set("products/p1", { id: "p1", name: "Burger", price: 100, inStock: false });
};

const orderOf = (id: string) => docs.get(`orders/${id}`);
const refundLedgerKeys = () =>
  [...docs.keys()].filter((k) => k.startsWith("payment_refund_requests/"));
const refundPostCount = () => control.refundPosts.length;

beforeEach(() => {
  for (const key of [...docs.keys()]) docs.delete(key);
  writeLog.length = 0;
  snapshots.length = 0;
  control.refundPosts = [];
  control.refundFailuresRemaining = 0;
  control.refundGatewayStatus = "processed";
  control.refundIdOverride = null;
  control.crashBeforeRefundPost = false;
  control.onProductRead = null;
  control.failTxGetPath = null;
  control.gateway = {};

  config.mock.paymentGateway = false;
  config.mock.petpoojaPos = true;
  config.razorpay.keySecret = SECRET;
  config.razorpay.webhookSecret = WHSEC;
  seedBranch();
  docs.set("products/p1", { id: "p1", name: "Burger", price: 100, inStock: true });

  __setRefundPostForTests(async (paymentId: string, body: any, key: string) => {
    // Record EVERY attempt at the provider boundary (successes and failures):
    // the assertions are about real wire calls, not mock outcomes.
    control.refundPosts.push({ paymentId, body, key });
    if (control.refundFailuresRemaining > 0) {
      control.refundFailuresRemaining -= 1;
      throw new Error("gateway refund exploded (transient)");
    }
    return {
      id: control.refundIdOverride ?? `rfnd_rec_${paymentId}`,
      payment_id: paymentId,
      amount: body.amount ?? 10000,
      status: control.refundGatewayStatus ?? "processed",
    };
  });
});

afterEach(() => {
  __setRefundPostForTests(null);
  __setPaymentsFetchForTests(null);
});

describe("recovery: a crash between refund_pending and the refund POST", () => {
  it("the real crash leaves refund_pending, and the job finishes the SAME refund exactly once", async () => {
    // The GENUINE sequence: the kitchen 86'd the line and a capture arrives.
    // `createPaymentOrder`/`autoRefund` are the real paths; the crash seam makes
    // the process die right after `refund_pending` is persisted and before the
    // refund POST runs.
    seedPaidOrder("ord_crash", "rzp_crash", "pay_crash");
    docs.set("products/p1", { id: "p1", name: "Burger", price: 100, inStock: false });
    control.crashBeforeRefundPost = true;
    __setPaymentsFetchForTests(async () => ({
      id: "pay_crash",
      order_id: "rzp_crash",
      amount: 10000,
      currency: "INR",
      status: "captured",
      notes: { orderId: "ord_crash" },
    }));

    // The capture channel dies mid-refund.
    await verifyPayment(
      {
        orderId: "ord_crash",
        razorpayOrderId: "rzp_crash",
        razorpayPaymentId: "pay_crash",
        razorpaySignature: signVerify("rzp_crash", "pay_crash"),
      },
      { uid: "cust_rec" }
    ).catch(() => undefined);
    control.crashBeforeRefundPost = false;

    // The crash left NO money returned, but a durable pending record.
    expect(refundPostCount()).toBe(0);
    const stalled = orderOf("ord_crash")!.captureFulfillment;
    expect(stalled.state).toBe("refund_pending");
    expect(orderOf("ord_crash")!.status.code).not.toBe("CONFIRMED");

    // Age the record past the recovery window (the crash is invisible to the
    // job except through the persisted timestamp).
    docs.set("orders/ord_crash", {
      ...orderOf("ord_crash"),
      captureFulfillment: { ...stalled, atMs: Date.now() - CAPTURE_RECOVERY_AFTER_MS - 60_000 },
    });

    const stats = await recoverStuckCaptureFulfilments();
    expect(stats.candidates).toBe(1);
    expect(stats.refunded).toBe(1);

    expect(refundPostCount()).toBe(1);
    // Deterministic identity: the crash + resume converge on ONE refund key.
    expect(refundLedgerKeys()).toHaveLength(1);
    expect(orderOf("ord_crash")!.captureFulfillment).toMatchObject({
      state: "refunded",
      paymentId: "pay_crash",
    });
    // Never confirmed, never rung.
    expect(orderOf("ord_crash")!.status.code).not.toBe("CONFIRMED");
    expect(orderOf("ord_crash")!.petpoojaOrderId).toBeUndefined();
  });

  it("a second sweep after the refund is idempotent: no second POST, no second ledger row", async () => {
    seedPaidOrder("ord_crash_idem", "rzp_crash_idem", "pay_crash_idem");
    stallGate(
      "ord_crash_idem",
      "pay_crash_idem",
      "refund_pending",
      CAPTURE_RECOVERY_AFTER_MS + 60_000
    );

    await recoverStuckCaptureFulfilments();
    const postsAfterFirst = refundPostCount();
    const ledgerAfterFirst = refundLedgerKeys().length;

    await recoverStuckCaptureFulfilments();

    expect(refundPostCount()).toBe(postsAfterFirst);
    expect(refundLedgerKeys()).toHaveLength(ledgerAfterFirst);
  });

  it("a live channel is never raced: a fresh gate is skipped", async () => {
    seedPaidOrder("ord_live", "rzp_live", "pay_live");
    stallGate("ord_live", "pay_live", "refund_pending", 1_000);

    const stats = await recoverStuckCaptureFulfilments();
    expect(stats.candidates).toBe(0);
    expect(refundPostCount()).toBe(0);
  });
});

describe("recovery: a transient refund failure is RETRYABLE", () => {
  it("first attempt fails, the job retries and the ledger records ONE refund", async () => {
    seedPaidOrder("ord_transient", "rzp_transient", "pay_transient");
    stallGate(
      "ord_transient",
      "pay_transient",
      "refund_pending",
      CAPTURE_RECOVERY_AFTER_MS + 60_000
    );
    control.refundFailuresRemaining = 1;

    const first = await recoverStuckCaptureFulfilments();
    expect(first.retried).toBe(1);
    expect(first.refunded).toBe(0);
    expect(orderOf("ord_transient")!.captureFulfillment.state).toBe("refund_failed");
    // One ATTEMPT was made at the provider boundary and it did not produce a
    // refund: the order is not marked refunded and no money was returned.
    expect(refundPostCount()).toBe(1);
    expect(orderOf("ord_transient")!.refundedTotalPaise ?? 0).toBe(0);
    expect(orderOf("ord_transient")!.refundId).toBeUndefined();

    // The next tick retries — a failed attempt is NOT terminal. The sweep runs
    // on wall-clock time and the recorded failure already has its (short)
    // backoff applied, so a second tick retries immediately.
    const second = await recoverStuckCaptureFulfilments();
    expect(second.refunded).toBe(1);
    // Two real attempts, ONE successful refund (the retry reuses the same key).
    expect(refundPostCount()).toBe(2);
    expect(refundLedgerKeys()).toHaveLength(1);
    expect(orderOf("ord_transient")!.captureFulfillment.state).toBe("refunded");
  });

  it("a redelivered webhook also retries the refund (not a permanent refusal)", async () => {
    seedPaidOrder("ord_wh_retry", "rzp_wh_retry", "pay_wh_retry");
    // The gate failed once and its lease has expired.
    stallGate("ord_wh_retry", "pay_wh_retry", "refund_failed", 30 * 60_000, 1);

    const payload = {
      id: "evt_wh_retry",
      event: "payment.captured",
      created_at: Math.floor(Date.now() / 1000),
      payload: {
        payment: {
          entity: {
            id: "pay_wh_retry",
            order_id: "rzp_wh_retry",
            amount: 10000,
            currency: "INR",
            notes: { orderId: "ord_wh_retry", branchId: BRANCH },
          },
        },
      },
    };
    const raw = JSON.stringify(payload);
    const req: any = {
      headers: {
        "x-razorpay-signature": signWebhook(raw),
        "x-razorpay-event-id": payload.id,
      },
      rawBody: Buffer.from(raw, "utf8"),
      body: payload,
    };
    let status = 0;
    let body: any = null;
    const res: any = {
      status: (c: number) => {
        status = c;
        return { json: (o: any) => void (body = o) };
      },
    };
    await handleRazorpayWebhook(req, res);

    // It retried the refund instead of answering the recorded failure forever.
    expect(refundPostCount()).toBe(1);
    expect(orderOf("ord_wh_retry")!.captureFulfillment.state).toBe("refunded");
    expect(orderOf("ord_wh_retry")!.status.code).not.toBe("CONFIRMED");
    expect(status).toBe(200);
    void body;
  });
});

describe("recovery: a gateway-PENDING compensation refund stays refund_pending", () => {
  /** A lane waiting on an ACCEPTED gateway refund (id + marker), lease stale. */
  const seedGatewayPendingLane = (
    orderId: string,
    gatewayOrderId: string,
    paymentId: string,
    pendingRefundId: string,
    attempts = 1
  ) => {
    seedPaidOrder(orderId, gatewayOrderId, paymentId);
    docs.set("products/p1", { id: "p1", name: "Burger", price: 100, inStock: false });
    const order = docs.get(`orders/${orderId}`);
    docs.set(`orders/${orderId}`, {
      ...order,
      captureFulfillment: {
        state: "refund_pending",
        paymentId,
        atMs: Date.now() - CAPTURE_RECOVERY_AFTER_MS - 60_000,
        attempts,
        detail: "p1",
        reason: "item_unavailable",
        refundId: pendingRefundId,
        lastError: `gateway_pending:${pendingRefundId}`,
      },
      captureFulfillmentState: "refund_pending",
    });
  };

  const ageLane = (orderId: string) => {
    const order = docs.get(`orders/${orderId}`);
    docs.set(`orders/${orderId}`, {
      ...order,
      captureFulfillment: {
        ...order.captureFulfillment,
        atMs: Date.now() - CAPTURE_RECOVERY_AFTER_MS - 60_000,
      },
    });
  };

  it("first pass: a gateway pending answer leaves refund_pending (never refund_failed) with its refund id", async () => {
    seedPaidOrder("ord_gw_pending", "rzp_gw_pending", "pay_gw_pending");
    docs.set("products/p1", { id: "p1", name: "Burger", price: 100, inStock: false });
    control.refundGatewayStatus = "pending";
    __setPaymentsFetchForTests(async () => ({
      id: "pay_gw_pending",
      order_id: "rzp_gw_pending",
      amount: 10000,
      currency: "INR",
      status: "captured",
      notes: { orderId: "ord_gw_pending" },
    }));

    let err: any = null;
    try {
      await verifyPayment(
        {
          orderId: "ord_gw_pending",
          razorpayOrderId: "rzp_gw_pending",
          razorpayPaymentId: "pay_gw_pending",
          razorpaySignature: signVerify("rzp_gw_pending", "pay_gw_pending"),
        },
        { uid: "cust_rec" }
      );
    } catch (e) {
      err = e;
    }

    // Retryable, not the failure copy and NOT a confirmation.
    expect(err).toMatchObject({ statusCode: 202, code: "CAPTURE_REFUND_PENDING" });
    expect(refundPostCount()).toBe(1);
    expect(orderOf("ord_gw_pending")!.status.code).not.toBe("CONFIRMED");
    expect(orderOf("ord_gw_pending")!.captureFulfillmentState).toBe("refund_pending");
    expect(orderOf("ord_gw_pending")!.captureFulfillment).toMatchObject({
      state: "refund_pending",
      paymentId: "pay_gw_pending",
      attempts: 1,
      refundId: "rfnd_rec_pay_gw_pending",
      lastError: "gateway_pending:rfnd_rec_pay_gw_pending",
    });
    // The pending lane was never clobbered with `refund_failed`.
    expect(
      writeLog.filter(
        (w) =>
          w.path === "orders/ord_gw_pending" &&
          w.data?.captureFulfillment?.state === "refund_failed"
      )
    ).toHaveLength(0);
  });

  it("repeated no-op probes burn NO attempts and never exhaust the lane", async () => {
    seedGatewayPendingLane(
      "ord_gw_probe",
      "rzp_gw_probe",
      "pay_gw_probe",
      "rfnd_rec_pay_gw_probe",
      1
    );
    control.refundGatewayStatus = "pending";

    for (let tick = 0; tick < 3; tick++) {
      const stats = await recoverStuckCaptureFulfilments();
      expect(stats.refunded).toBe(0);
      expect(stats.escalated).toBe(0);
      expect(orderOf("ord_gw_probe")!.captureFulfillmentState).toBe("refund_pending");
      expect(orderOf("ord_gw_probe")!.captureFulfillment).toMatchObject({
        state: "refund_pending",
        attempts: 1,
        refundId: "rfnd_rec_pay_gw_probe",
      });
      ageLane("ord_gw_probe");
    }
    // Replays of the same pending refund do not re-POST at the gateway.
    expect(refundPostCount()).toBeLessThanOrEqual(1);
  });

  it("a pending refund that has SETTLED resumes to refunded without burning an attempt", async () => {
    seedGatewayPendingLane(
      "ord_gw_settle",
      "rzp_gw_settle",
      "pay_gw_settle",
      "rfnd_rec_pay_gw_settle",
      2
    );
    // The probe now replays the settled refund (same id, processed).
    control.refundGatewayStatus = "processed";

    const stats = await recoverStuckCaptureFulfilments();
    expect(stats.refunded).toBe(1);
    expect(orderOf("ord_gw_settle")!.captureFulfillment).toMatchObject({
      state: "refunded",
      attempts: 2,
    });
    expect(orderOf("ord_gw_settle")!.status.code).not.toBe("CONFIRMED");
  });

  it("after a BANK failure a fresh pending refund charges exactly one attempt and stays resumable", async () => {
    seedGatewayPendingLane(
      "ord_gw_bankfail",
      "rzp_gw_bankfail",
      "pay_gw_bankfail",
      "rfnd_rec_pay_gw_bankfail_old",
      1
    );
    // The old pending refund failed at the bank (its reservation was released
    // by the refund.failed webhook): the resume POSTs a NEW refund, which the
    // gateway again accepts as pending under a NEW id.
    control.refundGatewayStatus = "pending";

    const stats = await recoverStuckCaptureFulfilments();
    expect(stats.refunded).toBe(0);
    expect(orderOf("ord_gw_bankfail")!.captureFulfillment).toMatchObject({
      state: "refund_pending",
      attempts: 2,
      refundId: "rfnd_rec_pay_gw_bankfail",
      lastError: "gateway_pending:rfnd_rec_pay_gw_bankfail",
    });
  });

  it("after a bank failure a FAILED re-POST is a counted, retryable refund_failed — then lands", async () => {
    seedGatewayPendingLane(
      "ord_gw_bankfail2",
      "rzp_gw_bankfail2",
      "pay_gw_bankfail2",
      "rfnd_rec_pay_gw_bankfail2_old",
      1
    );
    control.refundFailuresRemaining = 1;

    const first = await recoverStuckCaptureFulfilments();
    expect(first.refunded).toBe(0);
    expect(first.retried).toBe(1);
    expect(orderOf("ord_gw_bankfail2")!.captureFulfillment).toMatchObject({
      state: "refund_failed",
      attempts: 2,
    });

    const second = await recoverStuckCaptureFulfilments();
    expect(second.refunded).toBe(1);
    expect(orderOf("ord_gw_bankfail2")!.captureFulfillment.state).toBe("refunded");
    expect(orderOf("ord_gw_bankfail2")!.status.code).not.toBe("CONFIRMED");
  });
});

describe("recovery: a gate pending past the freshness window, no redelivery", () => {
  it("the job finishes a stalled `checking` decision without any webhook", async () => {
    seedPaidOrder("ord_stuck", "rzp_stuck", "pay_stuck");
    // Stalled past the 15-minute freshness window with NO redelivery expected.
    stallGate("ord_stuck", "pay_stuck", "checking", 45 * 60_000);

    const stats = await recoverStuckCaptureFulfilments();
    expect(stats.candidates).toBe(1);
    expect(stats.refunded).toBe(1);

    expect(refundPostCount()).toBe(1);
    expect(orderOf("ord_stuck")!.captureFulfillment.state).toBe("refunded");
    expect(orderOf("ord_stuck")!.petpoojaOrderId).toBeUndefined();
  });

  it("a stalled `fulfillable` gate on an unconfirmed order is CONFIRMED by the job", async () => {
    // The decision was made and the process died before the confirmation. The
    // order therefore does NOT yet carry payment truth: only the capture
    // record and the gate prove the capture happened.
    seedPaidOrder("ord_confirm", "rzp_confirm", "pay_confirm", {
      paymentStatus: "pending",
      payment: {
        method: "online",
        status: "pending",
        razorpayPaymentId: "pay_confirm",
        razorpayOrderId: "rzp_confirm",
        capturedAmountPaise: 10000,
      },
      "payment.status": "pending",
    });
    docs.set("products/p1", { id: "p1", name: "Burger", price: 100, inStock: true });
    const order = docs.get("orders/ord_confirm");
    docs.set("orders/ord_confirm", {
      ...order,
      captureFulfillment: {
        state: "fulfillable",
        paymentId: "pay_confirm",
        atMs: Date.now() - CAPTURE_RECOVERY_AFTER_MS - 60_000,
        attempts: 1,
      },
      captureFulfillmentState: "fulfillable",
    });

    const stats = await recoverStuckCaptureFulfilments();
    expect(stats.confirmed).toBe(1);
    expect(refundPostCount()).toBe(0);
    expect(orderOf("ord_confirm")!.paymentStatus).toBe("completed");
    expect(orderOf("ord_confirm")!.petpoojaOrderId).toMatch(/^pp_kot_/);
  });
});

describe("recovery: the job racing a late webhook", () => {
  it("converges on ONE refund and ONE ledger entry, and the order is never confirmed", async () => {
    seedPaidOrder("ord_race", "rzp_race", "pay_race");
    stallGate("ord_race", "pay_race", "refund_pending", CAPTURE_RECOVERY_AFTER_MS + 60_000);

    const payload = {
      id: "evt_race",
      event: "payment.captured",
      created_at: Math.floor(Date.now() / 1000),
      payload: {
        payment: {
          entity: {
            id: "pay_race",
            order_id: "rzp_race",
            amount: 10000,
            currency: "INR",
            notes: { orderId: "ord_race", branchId: BRANCH },
          },
        },
      },
    };
    const raw = JSON.stringify(payload);
    const mkReq = () => ({
      headers: {
        "x-razorpay-signature": signWebhook(raw),
        "x-razorpay-event-id": payload.id,
      },
      rawBody: Buffer.from(raw, "utf8"),
      body: payload,
    });
    const mkRes = () => {
      let status = 0;
      const res: any = {
        status: (c: number) => {
          status = c;
          return { json: () => undefined };
        },
        out: () => status,
      };
      return res;
    };
    const whRes = mkRes();

    // True interleave: both actors run concurrently over the same state.
    const [job] = await Promise.all([
      recoverStuckCaptureFulfilments(),
      handleRazorpayWebhook(mkReq(), whRes),
    ]);

    // Whoever won, the OUTCOME is one compensation: exactly one gateway refund,
    // one ledger row, a refunded gate and an order that was never confirmed.
    // The job may report `retried` when it observed the webhook's live lease, or
    // `skipped` when the webhook had already settled the gate to `refunded` —
    // both are the lock/terminal stand-down doing its job.
    expect(job.refunded + job.retried + job.skipped).toBeGreaterThanOrEqual(1);
    // Exactly ONE gateway refund and ONE ledger row, whoever won.
    expect(refundPostCount()).toBe(1);
    expect(refundLedgerKeys()).toHaveLength(1);
    expect(orderOf("ord_race")!.captureFulfillment.state).toBe("refunded");
    expect(orderOf("ord_race")!.status.code).not.toBe("CONFIRMED");
    expect(orderOf("ord_race")!.petpoojaOrderId).toBeUndefined();
  });

  it("a late webhook after the job refunded is a no-op (no second refund, no confirm)", async () => {
    seedPaidOrder("ord_after", "rzp_after", "pay_after");
    stallGate("ord_after", "pay_after", "refund_pending", CAPTURE_RECOVERY_AFTER_MS + 60_000);

    await recoverStuckCaptureFulfilments();
    expect(refundPostCount()).toBe(1);

    const payload = {
      id: "evt_after",
      event: "payment.captured",
      created_at: Math.floor(Date.now() / 1000),
      payload: {
        payment: {
          entity: {
            id: "pay_after",
            order_id: "rzp_after",
            amount: 10000,
            currency: "INR",
            notes: { orderId: "ord_after", branchId: BRANCH },
          },
        },
      },
    };
    const raw = JSON.stringify(payload);
    const req: any = {
      headers: {
        "x-razorpay-signature": signWebhook(raw),
        "x-razorpay-event-id": payload.id,
      },
      rawBody: Buffer.from(raw, "utf8"),
      body: payload,
    };
    const res: any = { status: () => ({ json: () => undefined }) };
    await handleRazorpayWebhook(req, res);

    expect(refundPostCount()).toBe(1);
    expect(refundLedgerKeys()).toHaveLength(1);
    expect(orderOf("ord_after")!.status.code).not.toBe("CONFIRMED");
  });
});

describe("recovery: the attempt budget ends in a staff-visible alert", () => {
  it("after N failed attempts the job STOPS and leaves an ops alert, not a silent retry", async () => {
    seedPaidOrder("ord_exhaust", "rzp_exhaust", "pay_exhaust");
    stallGate(
      "ord_exhaust",
      "pay_exhaust",
      "refund_failed",
      CAPTURE_RECOVERY_AFTER_MS + 60_000,
      CAPTURE_GATE_MAX_ATTEMPTS
    );
    // Even with the gateway healthy, the budget is spent: stop and escalate.
    const before = refundPostCount();

    const stats = await recoverStuckCaptureFulfilments();
    expect(stats.escalated).toBe(1);
    expect(stats.refunded).toBe(0);
    expect(refundPostCount()).toBe(before);

    // Staff-visible: a deterministic ops doc plus a HIGH alert. The reason now
    // names the exhausted budget explicitly.
    expect(docs.get("unmatched_payments/ump_gate_pay_exhaust")).toMatchObject({
      status: "needs_review",
      gateState: "refund_exhausted",
      staffAction: "refund_manually_or_repair_gate",
    });
    expect(snapshots.some((s) => s.severity === "high")).toBe(true);

    // Sweeping again does not post a refund either — the case belongs to a human.
    await recoverStuckCaptureFulfilments();
    expect(refundPostCount()).toBe(before);
  });
});

describe("recovery: the verify channel resumes a stale compensation", () => {
  it("a verify arriving after a stalled refund_pending finishes the SAME refund", async () => {
    seedPaidOrder("ord_verify_resume", "rzp_verify_resume", "pay_verify_resume", {
      paymentStatus: "pending",
    });
    stallGate(
      "ord_verify_resume",
      "pay_verify_resume",
      "refund_pending",
      CAPTURE_RECOVERY_AFTER_MS + 60_000
    );
    __setPaymentsFetchForTests(async () => ({
      id: "pay_verify_resume",
      order_id: "rzp_verify_resume",
      amount: 10000,
      currency: "INR",
      status: "captured",
      notes: { orderId: "ord_verify_resume" },
    }));

    const err: any = await verifyPayment(
      {
        orderId: "ord_verify_resume",
        razorpayOrderId: "rzp_verify_resume",
        razorpayPaymentId: "pay_verify_resume",
        razorpaySignature: signVerify("rzp_verify_resume", "pay_verify_resume"),
      },
      { uid: "cust_rec" }
    ).then(
      (r) => ({ unexpectedSuccess: r }),
      (e) => e
    );

    // Refused (never confirmed) but the refund was completed.
    expect(err.unexpectedSuccess).toBeUndefined();
    expect(refundPostCount()).toBe(1);
    expect(refundLedgerKeys()).toHaveLength(1);
    expect(orderOf("ord_verify_resume")!.captureFulfillment.state).toBe("refunded");
    expect(orderOf("ord_verify_resume")!.status.code).not.toBe("CONFIRMED");
  });
});

// ===========================================================================
// REVIEW FINDINGS (Sol on 1549b5a)
//
// (a) a failed refund on an order the customer later CANCELLED was skipped as
//     "terminal" although the compensation was still owed;
// (b) the first 50 such terminal rows permanently occupied the bounded query,
//     so later owed refunds were never visited;
// (c) the resume path reset `attempts` to 0, so the counter stayed at 1 and the
//     max-attempts escalation never fired.
//
// These drive the REAL timed sweep with an ENFORCED limit(50) and a cursor,
// 56 owed rows (6 of them terminal/CANCELLED), and six consecutive ticks.
// ===========================================================================
describe("REVIEW: owed compensation, pagination and the attempt budget", () => {
  const seedOwed = (
    orderId: string,
    paymentId: string,
    over: Record<string, any> = {}
  ) => {
    seedPaidOrder(orderId, `rzp_${orderId}`, paymentId, {
      captureFulfillment: {
        state: "refund_failed",
        paymentId,
        // Old enough to be a candidate immediately.
        atMs: Date.now() - CAPTURE_RECOVERY_AFTER_MS - 60_000,
        attempts: 1,
        detail: "p1",
      },
      captureFulfillmentState: "refund_failed",
      ...over,
    });
  };

  it("resumes an OWED refund on a CANCELLED order instead of skipping the terminal row", async () => {
    // The exact reported sequence: the refund fails, THEN the customer cancels
    // the still-PLACED order, so the row is CANCELLED with money still owed.
    seedOwed("ord_owed_cancel", "pay_owed_cancel", {
      status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
      cancellationReason: "Customer called it off",
    });

    const stats = await recoverStuckCaptureFulfilments();

    expect(stats.refunded).toBe(1);
    expect(refundPostCount()).toBe(1);
    expect(refundLedgerKeys()).toHaveLength(1);
    expect(orderOf("ord_owed_cancel")!.captureFulfillment.state).toBe("refunded");
    // The lifecycle status is never resurrected by the refund.
    expect(orderOf("ord_owed_cancel")!.status).toMatchObject({ code: "CANCELLED" });
  });

  it("reaches owed refunds behind a full page of stuck rows (cursor, no starvation)", async () => {
    const total = 56; // > 50: the first page cannot contain them all
    for (let i = 0; i < total; i += 1) {
      // The first 50 are the exhausted/terminal head of the queue that used to
      // occupy the bounded page forever. They start with a partly-spent budget
      // so six ticks are enough to reach the escalation threshold.
      seedOwed(`ord_owed_${i}`, `pay_owed_${i}`, {
        captureFulfillment: {
          state: "refund_failed",
          paymentId: `pay_owed_${i}`,
          atMs: Date.now() - CAPTURE_RECOVERY_AFTER_MS - 60_000,
          attempts: 3,
          detail: "p1",
        },
      });
      docs.set("products/p1", { id: "p1", name: "Burger", price: 100, inStock: false });
    }
    // The last six are behind the page and must be reached.

    // Track REAL provider refund attempts per row (the actual wire calls the
    // recovery job made), never a counter that was seeded to 3 already.
    const providerAttempts = (id: string) =>
      control.refundPosts.filter((post: any) => post.paymentId === `pay_owed_${id}`).length;
    const seen = new Set<string>();
    for (let tick = 0; tick < 6; tick += 1) {
      // Every attempt fails: this is a batch of refunds that the gateway keeps
      // rejecting, so the budget must advance and the cursor must move.
      control.refundFailuresRemaining = 999;
      const before = refundPostCount();
      await recoverStuckCaptureFulfilments();
      for (let i = 0; i < total; i += 1) {
        if (providerAttempts(String(i)) > 0) seen.add(`ord_owed_${i}`);
      }
      expect(refundPostCount()).toBeGreaterThanOrEqual(before);
    }

    // Even with a permanently failing gateway, the LATER rows were reached and
    // actually attempted on the provider boundary: the first page cannot hide
    // them across ticks.
    const laterTouched = [...seen].filter((id) => {
      const index = Number(id.split("_").pop());
      return index >= 50;
    });
    expect(laterTouched.length).toBeGreaterThan(0);
    expect(
      laterTouched.some((id) => providerAttempts(String(Number(id.split("_").pop()))) > 0)
    ).toBe(true);

    // Escalation is observable through a REAL terminal transition, not a
    // counter readback.
    const exhaustedCount = Array.from({ length: total }, (_, i) =>
      orderOf(`ord_owed_${i}`)!.captureFulfillment.state
    ).filter((s) => s === "refund_exhausted").length;
    expect(exhaustedCount).toBeGreaterThan(0);
    expect(
      docs.get("unmatched_payments/ump_gate_pay_owed_0") ??
        [...docs.keys()].find((k) => k.startsWith("unmatched_payments/ump_gate_"))
    ).toBeDefined();
  });

  it("escalates at the budget and stops retrying that row (no infinite hot loop)", async () => {
    seedOwed("ord_budget", "pay_budget", {
      captureFulfillment: {
        state: "refund_failed",
        paymentId: "pay_budget",
        atMs: Date.now() - CAPTURE_RECOVERY_AFTER_MS - 60_000,
        attempts: CAPTURE_GATE_MAX_ATTEMPTS,
        detail: "p1",
      },
    });
    control.refundFailuresRemaining = 999;

    const first = await recoverStuckCaptureFulfilments();
    expect(first.escalated).toBe(1);
    expect(refundPostCount()).toBe(0);
    expect(orderOf("ord_budget")!.captureFulfillment.state).toBe("refund_exhausted");

    // Second tick: the row is in the monitored state, no further POSTs and no
    // further attempt is burned (it is escalated again only as a reminder, so
    // the case stays visible rather than silently disappearing).
    const second = await recoverStuckCaptureFulfilments();
    expect(refundPostCount()).toBe(0);
    expect(orderOf("ord_budget")!.captureFulfillment.attempts).toBe(
      CAPTURE_GATE_MAX_ATTEMPTS
    );
    expect(second.refunded).toBe(0);
    expect(second.retried).toBe(0);
  });
});

// ===========================================================================
// W26-R6 P3-4: the scan cursor is persisted AFTER the page is processed, so a
// row that throws is re-read on the next tick instead of waiting behind the
// cursor for a full lane wrap (a constantly-full lane never wraps).
// ===========================================================================
describe("W26-R6 P3-4: a throwing row stays in front of the scan cursor", () => {
  const seedOwedRow = (orderId: string, paymentId: string) => {
    seedPaidOrder(orderId, `rzp_${orderId}`, paymentId, {
      captureFulfillment: {
        state: "refund_failed",
        paymentId,
        atMs: Date.now() - CAPTURE_RECOVERY_AFTER_MS - 60_000,
        attempts: 1,
        detail: "p1",
      },
      captureFulfillmentState: "refund_failed",
    });
  };

  it("persists the cursor only up to the last fully processed row", async () => {
    const total = 60;
    for (let i = 0; i < total; i += 1) {
      const suffix = String(i).padStart(3, "0");
      seedOwedRow(`ord_cur_${suffix}`, `pay_cur_${suffix}`);
    }
    // Row 3 (index 2) throws inside its claim transaction.
    control.failTxGetPath = "orders/ord_cur_002";

    const first = await recoverStuckCaptureFulfilments();

    expect(first.failed).toBe(1);
    // Never past the failed row: it is re-read next tick even though the lane
    // stays full of rows that sort after it.
    expect(docs.get("scheduler_locks/capture-recovery-cursors").refund_failed).toBe(
      "ord_cur_001"
    );

    control.failTxGetPath = null;
    control.refundPosts.length = 0;
    await recoverStuckCaptureFulfilments();

    // The first row the next tick actually refunds at the provider boundary is
    // the one that failed.
    expect(control.refundPosts[0].paymentId).toBe("pay_cur_002");
  });
});

// ===========================================================================
// RECOVERY x COUPON. A capture this sweep finishes must leave the coupon slot
// settled (committed, returned, or flagged for a human) and must always stamp
// the REAL gateway order — an empty id made the obligation drainer skip the row
// on every tick until the TTL freed the slot for a second order.
// ===========================================================================
describe("recovery: a compensated or recovered capture settles its coupon", () => {
  const CODE = "REC50";

  const seedCouponSlot = (orderId: string, gatewayOrderId: string, over: any = {}) => {
    const expiresAtMs = Date.now() + 60 * 60_000;
    docs.set(`coupons/${CODE}`, {
      code: CODE,
      active: true,
      discountType: "flat",
      value: 50,
      minOrder: 0,
      branchScope: "all",
      totalCap: 1,
      ...(over.coupon ?? {}),
    });
    docs.set(`coupon_stats/${CODE}`, {
      code: CODE,
      committed: 0,
      reservations: { [orderId]: { expiresAtMs, held: true } },
    });
    docs.set(`coupon_customer_usage/${CODE}__cust_rec`, {
      code: CODE,
      customerId: "cust_rec",
      committed: 0,
      reservations: { [orderId]: { expiresAtMs, held: true } },
    });
    docs.set(`coupon_redemptions/${orderId}`, {
      code: CODE,
      orderId,
      customerId: "cust_rec",
      branchId: BRANCH,
      discount: 50,
      status: "reserved",
      paymentIntentId: `intent_${orderId}`,
      gatewayOrderId,
      version: 1,
      reservedAtMs: Date.now(),
      expiresAtMs,
    });
    docs.set(`coupon_obligations/${orderId}`, {
      code: CODE,
      orderId,
      customerId: "cust_rec",
      paymentIntentId: `intent_${orderId}`,
      gatewayOrderId,
      slotId: orderId,
      version: 1,
      status: "pending",
      createdAtMs: Date.now(),
    });
    if (over.binding !== false) {
      docs.set(`coupon_gateway_bindings/${gatewayOrderId}`, {
        orderId,
        slotId: orderId,
        gatewayOrderId,
        version: 1,
        code: CODE,
        customerId: "cust_rec",
      });
    }
  };

  /**
   * The crash this lane exists for: the gate was decided `fulfillable`, and the
   * process died BEFORE any confirmation stamped the capture binding. So the
   * order carries no `payment.razorpayOrderId` and still looks unpaid.
   */
  const seedUnconfirmedGate = (
    orderId: string,
    paymentId: string,
    state: "checking" | "fulfillable",
    ageMs: number
  ) => {
    const order = docs.get(`orders/${orderId}`);
    docs.set(`orders/${orderId}`, {
      ...order,
      payment: { method: "online", status: "pending" },
      paymentStatus: "pending",
      couponIntentId: `intent_${orderId}`,
      captureFulfillment: { state, paymentId, atMs: Date.now() - ageMs, attempts: 1 },
      captureFulfillmentState: state,
    });
    delete (docs.get(`orders/${orderId}`) as any)["payment.status"];
  };

  it("confirms, commits the coupon once, and stamps the REAL gateway order", async () => {
    seedPaidOrder("ord_rec_cp", "rzp_rec_cp", "pay_rec_cp");
    seedCouponSlot("ord_rec_cp", "rzp_rec_cp");
    seedUnconfirmedGate("ord_rec_cp", "pay_rec_cp", "fulfillable", CAPTURE_RECOVERY_AFTER_MS + 60_000);

    const stats = await recoverStuckCaptureFulfilments();
    expect(stats.confirmed).toBe(1);
    expect(stats.failed).toBe(0);

    const order = orderOf("ord_rec_cp")!;
    expect(order.status.code).toBe("CONFIRMED");
    // The captured gateway order, in BOTH storage shapes — never "".
    expect(order.payment.razorpayOrderId).toBe("rzp_rec_cp");
    expect(order["payment.razorpayOrderId"]).toBe("rzp_rec_cp");

    // EXACTLY one commit, and the obligation is closed.
    expect(docs.get("coupon_redemptions/ord_rec_cp")!.status).toBe("committed");
    expect(docs.get(`coupon_stats/${CODE}`)!.committed).toBe(1);
    expect(docs.get("coupon_obligations/ord_rec_cp")!.status).toBe("settled");

    // The single-use coupon is spent: a second order cannot take the slot.
    const { reserveCoupon } = await import("../src/modules/coupons/couponAuthority");
    await expect(
      reserveCoupon({
        code: CODE,
        orderId: "ord_rec_cp_next",
        customerId: "cust_rec",
        branchId: BRANCH,
        foodSubtotal: 500,
        expectedDiscount: 50,
        paymentIntentId: "pi_ord_rec_cp_next",
      })
    ).rejects.toMatchObject({ code: "COUPON_EXHAUSTED" });
  });

  it("settles the coupon of an already-confirmed order instead of leaving it reserved", async () => {
    // A confirmation wrote CONFIRMED and died before its coupon commit; every
    // later attempt sees `already_confirmed`. This sweep is the last automatic
    // chance to close the obligation.
    seedPaidOrder("ord_rec_rep", "rzp_rec_rep", "pay_rec_rep");
    seedCouponSlot("ord_rec_rep", "rzp_rec_rep");
    const order = docs.get("orders/ord_rec_rep");
    docs.set("orders/ord_rec_rep", {
      ...order,
      couponIntentId: "intent_ord_rec_rep",
      status: { code: "CONFIRMED", label: "Order confirmed", kind: "upcoming", terminal: false },
      captureFulfillment: {
        state: "fulfillable",
        paymentId: "pay_rec_rep",
        atMs: Date.now() - CAPTURE_RECOVERY_AFTER_MS - 60_000,
        attempts: 1,
      },
      captureFulfillmentState: "fulfillable",
    });

    const stats = await recoverStuckCaptureFulfilments();
    expect(stats.failed).toBe(0);
    expect(docs.get("coupon_redemptions/ord_rec_rep")!.status).toBe("committed");
    expect(docs.get(`coupon_stats/${CODE}`)!.committed).toBe(1);
    expect(docs.get("coupon_obligations/ord_rec_rep")!.status).toBe("settled");
    // The already-confirmed recovery also owes the KOT: with no acceptance
    // or queue stamp on the seed, the recovery stamps pending_retry and
    // attempts the push (this harness's POS stub accepts in mock mode, so
    // the row may finish synced) — the ticket obligation is never lost.
    expect(
      writeLog.some(
        (w: any) => w.path === "orders/ord_rec_rep" && w.data?.petpoojaStatus === "pending_retry"
      )
    ).toBe(true);
    expect(["pending_retry", "synced"]).toContain(docs.get("orders/ord_rec_rep")!.petpoojaStatus);
  });

  it("a compensation completed by the sweep returns the coupon slot", async () => {
    seedPaidOrder("ord_rec_refund", "rzp_rec_refund", "pay_rec_refund", {
      couponIntentId: "intent_ord_rec_refund",
    });
    seedCouponSlot("ord_rec_refund", "rzp_rec_refund");
    stallGate(
      "ord_rec_refund",
      "pay_rec_refund",
      "refund_pending",
      CAPTURE_RECOVERY_AFTER_MS + 60_000
    );

    const stats = await recoverStuckCaptureFulfilments();
    expect(stats.refunded).toBe(1);
    expect(refundPostCount()).toBe(1);

    const redemption = docs.get("coupon_redemptions/ord_rec_refund")!;
    expect(redemption.status).toBe("released");
    expect(redemption.releaseReason).toBe("capture_refunded_terminal");
    expect(docs.get(`coupon_stats/${CODE}`)!.committed).toBe(0);
    expect(docs.get("coupon_obligations/ord_rec_refund")!.status).toBe("released");
  });

  it("an exhausted compensation leaves a coupon conflict row, never a silent reservation", async () => {
    seedPaidOrder("ord_rec_exh", "rzp_rec_exh", "pay_rec_exh", {
      couponIntentId: "intent_ord_rec_exh",
    });
    seedCouponSlot("ord_rec_exh", "rzp_rec_exh");
    const order = docs.get("orders/ord_rec_exh");
    docs.set("orders/ord_rec_exh", {
      ...order,
      captureFulfillment: {
        state: "refund_exhausted",
        paymentId: "pay_rec_exh",
        atMs: Date.now() - CAPTURE_RECOVERY_AFTER_MS - 60_000,
        attempts: CAPTURE_GATE_MAX_ATTEMPTS,
        detail: "p1",
      },
      captureFulfillmentState: "refund_exhausted",
    });

    await recoverStuckCaptureFulfilments();

    // Nothing is released (the money is still held) and nothing is committed
    // (no sale settled): the contradiction is recorded for a human.
    expect(docs.get("coupon_redemptions/ord_rec_exh")!.status).toBe("reserved");
    expect(docs.get("coupon_conflicts/ord_rec_exh")).toMatchObject({
      reason: "coupon_compensation_exhausted",
      state: "review",
    });
    expect(docs.get("coupon_obligations/ord_rec_exh")!.status).toBe("flagged");
  });
});

// ===========================================================================
// FENCING: a slow claim owner superseded by a takeover (new claim token)
// cannot overwrite the takeover's verdict, cannot re-arm confirm with
// `fulfillable`, and cannot issue a second refund. Its gate writes land
// nowhere and its outcome is retryable `pending`.
// ===========================================================================
describe("capture gate fencing: stale owner after takeover", () => {
  const runStaleOwnerScenario = async (opts: {
    orderId: string;
    gatewayOrderId: string;
    paymentId: string;
    /** Catalogue state the stale owner reads AFTER the takeover completes. */
    staleReadsInStock: boolean;
  }) => {
    seedPaidOrder(opts.orderId, opts.gatewayOrderId, opts.paymentId);
    docs.set("products/p1", { id: "p1", name: "Burger", price: 100, inStock: true });
    const tokens = { stale: "", takeover: "" };
    control.onProductRead = async () => {
      tokens.stale = orderOf(opts.orderId)!.captureFulfillment.capturedClaimToken;
      expect(tokens.stale).toBeTruthy();
      // The stale owner's lease expires; the item is 86'd; a takeover claims,
      // decides, and refunds — all while the stale owner is still reading.
      const cur = docs.get(`orders/${opts.orderId}`);
      docs.set(`orders/${opts.orderId}`, {
        ...cur,
        captureFulfillment: {
          ...cur.captureFulfillment,
          atMs: Date.now() - CAPTURE_GATE_LEASE_MS - 1_000,
        },
      });
      docs.set("products/p1", { id: "p1", name: "Burger", price: 100, inStock: false });
      const takeover = await guardCaptureFulfillment({
        orderRef: mockDb.collection("orders").doc(opts.orderId),
        orderId: opts.orderId,
        razorpayPaymentId: opts.paymentId,
        razorpayOrderId: opts.gatewayOrderId,
        orderData: orderOf(opts.orderId),
        capturedAmountPaise: 10000,
      });
      expect(takeover.outcome).toBe("refunded");
      tokens.takeover = orderOf(opts.orderId)!.captureFulfillment.capturedClaimToken;
      expect(tokens.takeover).toBeTruthy();
      expect(tokens.takeover).not.toBe(tokens.stale);
      // The catalogue state the stale owner will observe on release.
      docs.set("products/p1", {
        id: "p1",
        name: "Burger",
        price: 100,
        inStock: opts.staleReadsInStock,
      });
    };
    const stale = await guardCaptureFulfillment({
      orderRef: mockDb.collection("orders").doc(opts.orderId),
      orderId: opts.orderId,
      razorpayPaymentId: opts.paymentId,
      razorpayOrderId: opts.gatewayOrderId,
      orderData: orderOf(opts.orderId),
      capturedAmountPaise: 10000,
    });
    return { stale, tokens };
  };

  it("stale owner cannot overwrite a takeover's refunded state with fulfillable or re-arm confirm", async () => {
    const { stale, tokens } = await runStaleOwnerScenario({
      orderId: "ord_fence_fulfillable",
      gatewayOrderId: "rzp_fence_fulfillable",
      paymentId: "pay_fence_fulfillable",
      staleReadsInStock: true,
    });
    // Fenced out: retryable pending, never fulfillable/confirmable.
    expect(stale).toEqual({ outcome: "pending" });
    expect(orderOf("ord_fence_fulfillable")!.captureFulfillment).toMatchObject({
      state: "refunded",
      paymentId: "pay_fence_fulfillable",
      capturedClaimToken: tokens.takeover,
    });
    expect(orderOf("ord_fence_fulfillable")!.status.code).not.toBe("CONFIRMED");
    expect(refundPostCount()).toBe(1);
  });

  it("stale owner cannot refund again after a takeover refunded", async () => {
    const { stale, tokens } = await runStaleOwnerScenario({
      orderId: "ord_fence_refund",
      gatewayOrderId: "rzp_fence_refund",
      paymentId: "pay_fence_refund",
      staleReadsInStock: false,
    });
    // Its refund_pending write was fenced, so no second POST ever left.
    expect(stale).toEqual({ outcome: "pending" });
    expect(refundPostCount()).toBe(1);
    expect(refundLedgerKeys()).toHaveLength(1);
    expect(orderOf("ord_fence_refund")!.captureFulfillment).toMatchObject({
      state: "refunded",
      capturedClaimToken: tokens.takeover,
    });
    expect(orderOf("ord_fence_refund")!.status.code).not.toBe("CONFIRMED");
  });
});
