import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as crypto from "crypto";

/**
 * FINAL-REVIEW FINDINGS (a7a74c8).
 *
 * (1) The recovery sweep could be STARVED. Its `fulfillable` lane is an
 *     equality query with a limit, and nothing ever moved a confirmed order out
 *     of that state — so the first N healthy orders filled the page forever and
 *     a later crashed paid order never got scanned.
 *
 * (2) A failed refund POST released the claim lease on EVERY error, including a
 *     LOST RESPONSE after the gateway had already accepted the refund. A second
 *     operator using a DIFFERENT refund key then saw "no outstanding claim" and
 *     POSTed a second partial refund — money returned twice.
 *
 * Both are exercised through REAL entry points: the scheduled recovery worker,
 * `verifyPayment`, the Razorpay webhook handler and `autoRefund`.
 */
const { mockDb, docs, control, snapshots } = vi.hoisted(() => {
  process.env.OTP_HMAC_SECRET = "test_otp_final_findings";

  const docs = new Map<string, any>();
  const snapshots: any[] = [];
  const control: any = {
    refundPosts: [] as any[],
    /** Queued refund outcomes: Error instances are thrown, objects returned. */
    refundQueue: [] as any[],
    gateway: {} as Record<string, any>,
  };

  const applyWrite = (path: string, data: any, merge?: boolean) => {
    const existing = docs.get(path);
    const next =
      merge && existing && typeof existing === "object" && typeof data === "object"
        ? { ...existing, ...data }
        : { ...data };
    docs.set(path, next);
  };

  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: async () => ({
        exists: docs.has(path),
        data: () => (docs.has(path) ? JSON.parse(JSON.stringify(docs.get(path))) : undefined),
        ref: docRef(col, id),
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
      // Keyset paging by document name, as the recovery sweep uses it.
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
            return { id, ref: docRef(colName, id), data: () => JSON.parse(JSON.stringify(d)) };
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

  const runTransaction = (fn: (tx: any) => any): Promise<any> => {
    const attempt = async (): Promise<any> => {
      for (let tries = 0; tries <= 8; tries++) {
        const reads = new Map<string, string>();
        const writes: Array<{ path: string; data: any; merge?: boolean }> = [];
        const tx = {
          get: async (ref: any) => {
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
        return result;
      }
      const err: any = new Error("ABORTED");
      err.code = 10;
      throw err;
    };
    return attempt();
  };

  const mockDb: any = { collection: collectionMock, runTransaction };

  return { mockDb, docs, control, snapshots };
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
  getRazorpayKeyId: () => "rzp_test_final",
}));

vi.mock("../src/core/errors", async (io) => ({
  ...(await io<any>()),
  captureErrorSnapshot: vi.fn(async (s: any) => {
    snapshots.push(s);
    return "snap_1";
  }),
}));

import {
  autoRefund,
  verifyPayment,
  completeRecoveredCapture,
  __setPaymentsFetchForTests,
  __setRefundPostForTests,
} from "../src/modules/payments/razorpay.service";
import { handleRazorpayWebhook } from "../src/modules/payments/webhookHandler";
import {
  recoverStuckCaptureFulfilments,
  CAPTURE_RECOVERY_SCAN_LIMIT,
} from "../src/modules/payments/captureRecovery";
import { CAPTURE_RECOVERY_AFTER_MS } from "../src/modules/payments/captureFulfillment";
import { config } from "../src/config/env";

const BRANCH = "branch_fin";
const SECRET = "rzp_fin_secret";
const WHSEC = "whsec_fin_test_only";
const ITEMS = [{ id: "p1", productId: "p1", name: "Burger", price: 100, quantity: 1 }];

const signVerify = (gw: string, pay: string) =>
  crypto.createHmac("sha256", SECRET).update(`${gw}|${pay}`).digest("hex");
const signWebhook = (raw: string) =>
  crypto.createHmac("sha256", WHSEC).update(raw).digest("hex");

function seedBase() {
  docs.set(`branches/${BRANCH}`, { id: BRANCH, isOpen: true, packagingFee: 0, monthlyFee: 0 });
  docs.set("products/p1", { id: "p1", name: "Burger", price: 100, inStock: true });
}

/** A paid, PLACED order with a paid intent, ready for either capture channel. */
function seedPaidOrder(
  orderId: string,
  gatewayOrderId: string,
  paymentId: string,
  over: Record<string, any> = {}
) {
  docs.set(`orders/${orderId}`, {
    id: orderId,
    customerId: "cust_fin",
    userId: "cust_fin",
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
    customerId: "cust_fin",
    pricing: { grandTotal: 100, loyaltyDiscount: 0, split: { branchTransferPaise: 10000 } },
    createdAtMs: Date.now(),
    expiresAtMs: Date.now() + 60_000,
  });
}

const orderOf = (id: string) => docs.get(`orders/${id}`);
const refundLedgerKeys = () =>
  [...docs.keys()].filter((k) => k.startsWith("payment_refund_requests/"));

beforeEach(() => {
  for (const key of [...docs.keys()]) docs.delete(key);
  snapshots.length = 0;
  control.refundPosts = [];
  control.refundQueue = [];
  control.gateway = {};

  config.mock.paymentGateway = false;
  config.mock.petpoojaPos = true;
  config.razorpay.keySecret = SECRET;
  config.razorpay.webhookSecret = WHSEC;
  seedBase();

  __setRefundPostForTests(async (paymentId: string, body: any, key: string) => {
    // Record EVERY attempt (success or failure): the assertion under test is
    // "how many refunds did we ask the gateway for", not just successes.
    control.refundPosts.push({ paymentId, body, key });
    const next = control.refundQueue.shift();
    if (next instanceof Error) throw next;
    return next ?? {
      id: `rfnd_fin_${paymentId}`,
      payment_id: paymentId,
      amount: body.amount ?? 10000,
      status: "processed",
    };
  });
});

afterEach(() => {
  __setRefundPostForTests(null);
  __setPaymentsFetchForTests(null);
});

// ===========================================================================
// FINDING 1 — a confirmed order must leave the recovery scan.
// ===========================================================================
/**
 * A CAPTURED-BUT-UNCONFIRMED order: the gateway has the money and the gate
 * decided `fulfillable`, but no channel has written payment truth yet. This is
 * the only shape in which a confirmation actually happens (a `paymentStatus:
 * completed` order is a replay).
 */
function seedUnconfirmedCapture(
  orderId: string,
  gatewayOrderId: string,
  paymentId: string,
  over: Record<string, any> = {}
) {
  seedPaidOrder(orderId, gatewayOrderId, paymentId, over);
  docs.set(`orders/${orderId}`, {
    ...orderOf(orderId),
    payment: {
      method: "online",
      status: "pending",
      razorpayPaymentId: paymentId,
      razorpayOrderId: gatewayOrderId,
      capturedAmountPaise: 10000,
    },
    "payment.status": "pending",
    paymentStatus: "pending",
    captureFulfillment: { state: "fulfillable", paymentId, atMs: Date.now() },
    captureFulfillmentState: "fulfillable",
  });
}

describe("FINDING 1 — terminal confirmation clears the recovery scan state", () => {
  it("a fulfilled order confirmed by VERIFY no longer carries a scan state", async () => {
    // The gate decided "fulfillable" and the channel is about to confirm.
    seedUnconfirmedCapture("ord_v", "rzp_v", "pay_v");
    __setPaymentsFetchForTests(async () => ({
      id: "pay_v",
      order_id: "rzp_v",
      amount: 10000,
      currency: "INR",
      status: "captured",
      notes: { orderId: "ord_v" },
    }));

    const res: any = await verifyPayment(
      {
        orderId: "ord_v",
        razorpayOrderId: "rzp_v",
        razorpayPaymentId: "pay_v",
        razorpaySignature: signVerify("rzp_v", "pay_v"),
      },
      { uid: "cust_fin" }
    );
    expect(res.ok).toBe(true);
    expect(orderOf("ord_v").paymentStatus).toBe("completed");

    // The terminal state is no longer something a recovery sweep should see.
    expect(orderOf("ord_v").captureFulfillmentState).not.toBe("fulfillable");
  });

  it("a fulfilled order confirmed by the WEBHOOK no longer carries a scan state", async () => {
    seedUnconfirmedCapture("ord_w", "rzp_w", "pay_w");

    const payload = {
      id: "evt_w",
      event: "payment.captured",
      created_at: Math.floor(Date.now() / 1000),
      payload: {
        payment: {
          entity: {
            id: "pay_w",
            order_id: "rzp_w",
            amount: 10000,
            currency: "INR",
            notes: { orderId: "ord_w", branchId: BRANCH },
          },
        },
      },
    };
    const raw = JSON.stringify(payload);
    const req: any = {
      headers: { "x-razorpay-signature": signWebhook(raw), "x-razorpay-event-id": payload.id },
      rawBody: Buffer.from(raw, "utf8"),
      body: payload,
    };
    const res: any = { status: () => ({ json: () => undefined }) };
    await handleRazorpayWebhook(req, res);

    expect(orderOf("ord_w").paymentStatus).toBe("completed");
    expect(orderOf("ord_w").captureFulfillmentState).not.toBe("fulfillable");
  });

  it("a backlog of healthy confirmed orders cannot starve a crashed paid order", async () => {
    // Fill the page with more CONFIRMED orders than the scan limit, each left in
    // the `fulfillable` mirror exactly as the pre-fix code left them. This is
    // the situation that used to occupy the bounded page forever.
    const backlog = CAPTURE_RECOVERY_SCAN_LIMIT + 5;
    for (let i = 0; i < backlog; i += 1) {
      seedPaidOrder(`ord_old_${i}`, `rzp_old_${i}`, `pay_old_${i}`, {
        captureFulfillment: {
          state: "fulfillable",
          paymentId: `pay_old_${i}`,
          // Stale enough to be scanned, but ALREADY CONFIRMED: it must be
          // retired rather than occupy the lane.
          atMs: Date.now() - CAPTURE_RECOVERY_AFTER_MS - 60_000,
        },
        captureFulfillmentState: "fulfillable",
      });
      expect(
        await completeRecoveredCapture({
          orderId: `ord_old_${i}`,
          razorpayPaymentId: `pay_old_${i}`,
        })
      ).toBe(true);
      expect(orderOf(`ord_old_${i}`).captureFulfillmentState).not.toBe("fulfillable");
    }

    // Now a genuinely stuck order is created AFTER the page would have filled.
    seedUnconfirmedCapture("ord_stuck_victim", "rzp_stuck_victim", "pay_stuck_victim");
    docs.set("orders/ord_stuck_victim", {
      ...orderOf("ord_stuck_victim"),
      captureFulfillment: {
        state: "fulfillable",
        paymentId: "pay_stuck_victim",
        atMs: Date.now() - CAPTURE_RECOVERY_AFTER_MS - 60_000,
      },
    });

    const stats = await recoverStuckCaptureFulfilments();
    expect(stats.confirmed).toBe(1);
    expect(orderOf("ord_stuck_victim").paymentStatus).toBe("completed");
  });
});

// ===========================================================================
// FINDING 2 — an UNCERTAIN refund outcome must keep the claim.
// ===========================================================================
describe("FINDING 2 — only a PROVEN rejection releases the refund claim", () => {
  const seedRefundable = (orderId: string, paymentId: string) => {
    docs.set(`orders/${orderId}`, {
      id: orderId,
      payment: { razorpayPaymentId: paymentId, status: "completed", capturedAmountPaise: 10000 },
      "payment.razorpayPaymentId": paymentId,
      "payment.capturedAmountPaise": 10000,
      pricing: { grandTotal: 100 },
      paymentStatus: "completed",
    });
  };

  /** A transport loss: the request left, the gateway may have accepted it. */
  const lostResponse = () => {
    const err: any = new Error("socket hang up");
    err.code = "ECONNRESET";
    return err;
  };

  /** A proveable rejection: the gateway answered with a 4xx. */
  const proven4xx = () => {
    const err: any = new Error("The payment has been fully refunded.");
    err.statusCode = 400;
    return err;
  };

  it("a LOST RESPONSE keeps the claim, so a DIFFERENT key cannot post a second partial", async () => {
    seedRefundable("ord_lost", "pay_lost");
    control.refundQueue = [lostResponse()];

    await expect(
      autoRefund({
        orderId: "ord_lost",
        razorpayPaymentId: "pay_lost",
        amountRupees: 40,
        reason: "ticket A",
        refundRequestId: "req_lost_a",
      })
    ).rejects.toBeTruthy();

    // The outstanding identity must survive: the money may already be out.
    expect(orderOf("ord_lost").refundActiveClaim).toMatchObject({
      requestId: "req_lost_a",
    });

    // A different operator, different key: refused instead of paying again.
    const second: any = await autoRefund({
      orderId: "ord_lost",
      razorpayPaymentId: "pay_lost",
      amountRupees: 40,
      reason: "ticket B",
      refundRequestId: "req_lost_b",
    }).then(
      (r) => ({ unexpectedSuccess: r }),
      (e) => e
    );
    expect(second.unexpectedSuccess).toBeUndefined();
    // Refused because the outstanding identity is still held: either the lease
    // is live (`REFUND_IN_PROGRESS`) or the differing request demands
    // reconciliation (`REFUND_RECONCILIATION_REQUIRED`). Both mean "do not pay
    // again"; neither releases the money twice.
    expect(["REFUND_IN_PROGRESS", "REFUND_RECONCILIATION_REQUIRED"]).toContain(second.code);
    // Exactly ONE gateway POST for the money that actually moved.
    expect(control.refundPosts).toHaveLength(1);
  });

  it("the SAME key still retries safely after a lost response (no second payout)", async () => {
    seedRefundable("ord_lost_same", "pay_lost_same");
    control.refundQueue = [lostResponse(), { id: "rfnd_same_1", status: "processed", amount: 4000 }];

    await expect(
      autoRefund({
        orderId: "ord_lost_same",
        razorpayPaymentId: "pay_lost_same",
        amountRupees: 40,
        reason: "ticket A",
        refundRequestId: "req_same_a",
      })
    ).rejects.toBeTruthy();

    // Same identity, immediately: allowed to retry on the SAME key. The
    // production guarantee is the IDENTICAL gateway idempotency key, which
    // makes Razorpay replay the original refund instead of creating a second.
    const retried: any = await autoRefund({
      orderId: "ord_lost_same",
      razorpayPaymentId: "pay_lost_same",
      amountRupees: 40,
      reason: "ticket A",
      refundRequestId: "req_same_a",
    });
    expect(retried.id).toBe("rfnd_same_1");
    expect(control.refundPosts).toHaveLength(2);
    expect(control.refundPosts[0].key).toBe(control.refundPosts[1].key);
    // And the money is accounted ONCE.
    expect(refundLedgerKeys()).toHaveLength(1);
    expect(orderOf("ord_lost_same").refundedTotalPaise).toBe(4000);
  });

  it("a PROVEN 4xx releases the claim so a later legitimate refund is not wedged", async () => {
    seedRefundable("ord_4xx", "pay_4xx");
    control.refundQueue = [proven4xx()];

    await expect(
      autoRefund({
        orderId: "ord_4xx",
        razorpayPaymentId: "pay_4xx",
        amountRupees: 40,
        reason: "ticket A",
        refundRequestId: "req_4xx_a",
      })
    ).rejects.toBeTruthy();

    // Nothing moved: no outstanding identity, and no claim lease.
    expect(orderOf("ord_4xx").refundActiveClaim).toBeNull();
    expect(orderOf("ord_4xx").refundClaimedAt ?? null).toBeNull();

    // A genuinely new request is accepted and posts exactly once.
    const fresh: any = await autoRefund({
      orderId: "ord_4xx",
      razorpayPaymentId: "pay_4xx",
      amountRupees: 40,
      reason: "ticket B",
      refundRequestId: "req_4xx_b",
    });
    expect(fresh.id).toBeTruthy();
    expect(control.refundPosts).toHaveLength(2);
  });

  it("a proven transient failure (5xx) still retries through the SAME identity", async () => {
    seedRefundable("ord_5xx", "pay_5xx");
    const transient: any = new Error("upstream temporarily unavailable");
    transient.statusCode = 503;
    control.refundQueue = [
      transient,
      { id: "rfnd_5xx_ok", status: "processed", amount: 4000 },
    ];

    await expect(
      autoRefund({
        orderId: "ord_5xx",
        razorpayPaymentId: "pay_5xx",
        amountRupees: 40,
        reason: "ticket A",
        refundRequestId: "req_5xx_a",
      })
    ).rejects.toBeTruthy();

    const retried: any = await autoRefund({
      orderId: "ord_5xx",
      razorpayPaymentId: "pay_5xx",
      amountRupees: 40,
      reason: "ticket A",
      refundRequestId: "req_5xx_a",
    });
    expect(retried.id).toBe("rfnd_5xx_ok");
    expect(refundLedgerKeys()).toHaveLength(1);
  });
});

// ===========================================================================
// FINDINGS 6/7/8 (audit wave) — settlement proof, HTTP 429, release fencing.
// ===========================================================================
describe("refund settlement proof, 429 and release fencing", () => {
  const seedRefundableOrder = (orderId: string, paymentId: string) => {
    docs.set(`orders/${orderId}`, {
      id: orderId,
      customerId: "cust_fin",
      branchId: BRANCH,
      payment: {
        razorpayPaymentId: paymentId,
        status: "completed",
        capturedAmountPaise: 10000,
      },
      "payment.razorpayPaymentId": paymentId,
      "payment.capturedAmountPaise": 10000,
      pricing: { grandTotal: 100 },
      paymentStatus: "completed",
    });
  };

  /** The operator row the refund console reads, keyed by the request's row id. */
  const seedOperatorRow = (rowId: string, orderId: string) => {
    docs.set(`refunds/${rowId}`, {
      id: rowId,
      orderId,
      status: "PENDING",
      amountPaise: 4000,
    });
  };

  const requestDoc = (orderId: string, paymentId: string, requestId: string) =>
    docs.get(
      `payment_refund_requests/prfnd_${crypto
        .createHash("sha256")
        .update(JSON.stringify([orderId, paymentId, requestId]))
        .digest("hex")
        .slice(0, 48)}`
    );

  /** A real, signed `refund.processed` webhook through the product handler. */
  const deliverRefundProcessed = async (
    eventId: string,
    refundId: string,
    paymentId: string,
    amountPaise: number
  ) => {
    const payload = {
      id: eventId,
      event: "refund.processed",
      created_at: Math.floor(Date.now() / 1000),
      payload: {
        refund: {
          entity: {
            id: refundId,
            payment_id: paymentId,
            amount: amountPaise,
            currency: "INR",
            status: "processed",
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
  };

  it.each([
    ["missing", undefined],
    ["created", "created"],
  ])(
    "a 2xx with a %s status keeps the refund pending (never settled), and the real webhook still settles it once",
    async (_label, status) => {
      seedRefundableOrder("ord_unproven", "pay_unproven");
      seedOperatorRow("proof_a", "ord_unproven");
      control.refundQueue = [
        { id: "rfnd_unproven", payment_id: "pay_unproven", amount: 4000, ...(status ? { status } : {}) },
      ];

      const out: any = await autoRefund({
        orderId: "ord_unproven",
        razorpayPaymentId: "pay_unproven",
        amountRupees: 40,
        reason: "ticket A",
        refundRequestId: "refundreq_proof_a",
      });
      // The accepted identity is returned, but nothing is claimed settled.
      expect(out.id).toBe("rfnd_unproven");

      const parked = orderOf("ord_unproven");
      expect(parked.refundObligation?.status).toBe("IN_FLIGHT");
      expect(parked.refundObligation?.status).not.toBe("SETTLED");
      expect(parked.refundObligation?.settledRefundId).toBeUndefined();
      expect(parked.refundStatus).toBe("refund_pending");
      expect(parked.refundId).toBe("rfnd_unproven");
      expect(parked.refundPendingGatewayId).toBe("rfnd_unproven");
      expect(parked.refundLedger).toMatchObject({ rfnd_unproven: 4000 });
      expect(requestDoc("ord_unproven", "pay_unproven", "refundreq_proof_a").status).toBe(
        "pending"
      );
      expect(docs.get("refunds/proof_a").status).toBe("IN_FLIGHT");

      // The accepted identity still owns the lane: a SECOND request id must be
      // refused before it can post another refund.
      await expect(
        autoRefund({
          orderId: "ord_unproven",
          razorpayPaymentId: "pay_unproven",
          amountRupees: 40,
          reason: "ticket A2",
          refundRequestId: "refundreq_proof_a2",
        })
      ).rejects.toMatchObject({ statusCode: 409, code: "REFUND_IN_PROGRESS" });
      expect(control.refundPosts).toHaveLength(1);

      // The authoritative final signal: the real signed webhook.
      await deliverRefundProcessed("evt_proof_settle", "rfnd_unproven", "pay_unproven", 4000);
      const settled = orderOf("ord_unproven");
      expect(settled.refundObligation).toMatchObject({
        status: "SETTLED",
        settledRefundId: "rfnd_unproven",
      });
      expect(settled.refundLedger).toEqual({ rfnd_unproven: 4000 });
      expect(settled.refundedTotalPaise).toBe(4000);
      expect(requestDoc("ord_unproven", "pay_unproven", "refundreq_proof_a").status).toBe(
        "completed"
      );
      expect(docs.get("refunds/proof_a").status).toBe("COMPLETED");

      // A redelivery must not double-count the same refund id.
      await deliverRefundProcessed("evt_proof_settle_2", "rfnd_unproven", "pay_unproven", 4000);
      expect(orderOf("ord_unproven").refundLedger).toEqual({ rfnd_unproven: 4000 });
      expect(orderOf("ord_unproven").refundedTotalPaise).toBe(4000);
    }
  );

  it.each([
    ["missing", undefined],
    ["zero", 0],
  ])(
    "a processed 2xx with a %s amount is parked like the webhook guard (no invented ledger entry)",
    async (_label, amount) => {
      seedRefundableOrder("ord_noamount", "pay_noamount");
      seedOperatorRow("proof_b", "ord_noamount");
      control.refundQueue = [
        {
          id: "rfnd_noamount",
          payment_id: "pay_noamount",
          status: "processed",
          ...(amount !== undefined ? { amount } : {}),
        },
      ];

      const out: any = await autoRefund({
        orderId: "ord_noamount",
        razorpayPaymentId: "pay_noamount",
        reason: "ticket B",
        refundRequestId: "refundreq_proof_b",
      });
      expect(out.id).toBe("rfnd_noamount");

      const parked = orderOf("ord_noamount");
      expect(parked.refundObligation?.status).toBe("IN_FLIGHT");
      expect(parked.refundObligation?.settledRefundId).toBeUndefined();
      expect(parked.refundStatus).toBe("refund_pending");
      expect(parked.refundPendingGatewayId).toBe("rfnd_noamount");
      // No amount was echoed, so no money may be invented in the ledger.
      expect(parked.refundLedger ?? {}).not.toHaveProperty("rfnd_noamount");
      expect(parked.refundedTotalPaise ?? 0).toBe(0);
      expect(requestDoc("ord_noamount", "pay_noamount", "refundreq_proof_b").status).toBe(
        "pending"
      );
      expect(docs.get("refunds/proof_b").status).toBe("IN_FLIGHT");

      // No ledger reservation exists to count against the cap, but the
      // ACCEPTED identity still blocks a second request id: the money may be
      // out with an amount nobody knows yet. (A FULL second request avoids the
      // unkeyed-legacy ambiguity refusal so this pins the in-flight guard.)
      await expect(
        autoRefund({
          orderId: "ord_noamount",
          razorpayPaymentId: "pay_noamount",
          reason: "ticket B2",
          refundRequestId: "refundreq_proof_b2",
        })
      ).rejects.toMatchObject({ statusCode: 409, code: "REFUND_IN_PROGRESS" });
      expect(control.refundPosts).toHaveLength(1);
    }
  );

  it("a processed 2xx with the requested amount settles once and the cap refuses a second request", async () => {
    seedRefundableOrder("ord_proven", "pay_proven");
    seedOperatorRow("proof_c", "ord_proven");
    control.refundQueue = [
      { id: "rfnd_proven", payment_id: "pay_proven", amount: 8000, status: "processed" },
    ];

    const out: any = await autoRefund({
      orderId: "ord_proven",
      razorpayPaymentId: "pay_proven",
      amountRupees: 80,
      reason: "ticket C",
      refundRequestId: "refundreq_proof_c",
    });
    expect(out.id).toBe("rfnd_proven");

    const settled = orderOf("ord_proven");
    expect(settled.refundObligation).toMatchObject({
      status: "SETTLED",
      settledRefundId: "rfnd_proven",
    });
    expect(settled.refundLedger).toMatchObject({ rfnd_proven: 8000 });
    expect(settled.refundedTotalPaise).toBe(8000);
    expect(settled.refundStatus).toBe("partially_refunded");
    expect(requestDoc("ord_proven", "pay_proven", "refundreq_proof_c").status).toBe(
      "completed"
    );
    expect(docs.get("refunds/proof_c").status).toBe("COMPLETED");

    // The ledger stays AUTHORITATIVE: a second request id cannot refund past
    // the capture even though the scalar status is only "partially_refunded".
    await expect(
      autoRefund({
        orderId: "ord_proven",
        razorpayPaymentId: "pay_proven",
        amountRupees: 40,
        reason: "ticket D",
        refundRequestId: "refundreq_proof_d",
      })
    ).rejects.toMatchObject({ statusCode: 400, code: "REFUND_EXCEEDS_REMAINING" });
    expect(control.refundPosts).toHaveLength(1);
  });

  it("a 429 keeps the claim and the same key reconciles; a 400 releases it", async () => {
    seedRefundableOrder("ord_429", "pay_429");
    const throttled: any = new Error("Too many requests");
    throttled.statusCode = 429;
    control.refundQueue = [throttled];

    await expect(
      autoRefund({
        orderId: "ord_429",
        razorpayPaymentId: "pay_429",
        amountRupees: 40,
        reason: "ticket E",
        refundRequestId: "refundreq_429_a",
      })
    ).rejects.toMatchObject({ code: "REFUND_RECONCILIATION_REQUIRED" });

    // Throttled is not rejected: the outstanding identity (and key) survives.
    const kept = orderOf("ord_429");
    expect(kept.refundActiveClaim).toMatchObject({ requestId: "refundreq_429_a" });
    expect(kept.refundClaimedAt).toBeGreaterThan(0);
    const keptKey = kept.refundActiveClaim.gatewayKey;
    // No status regression: the claim's own word is still stored.
    expect(kept.refundStatus).toBe("refunding");

    // Same request id: replays the ORIGINAL key and reconciles.
    control.refundQueue = [
      { id: "rfnd_429_ok", payment_id: "pay_429", amount: 4000, status: "processed" },
    ];
    const ok: any = await autoRefund({
      orderId: "ord_429",
      razorpayPaymentId: "pay_429",
      amountRupees: 40,
      reason: "ticket E",
      refundRequestId: "refundreq_429_a",
    });
    expect(ok.id).toBe("rfnd_429_ok");
    expect(control.refundPosts[1].key).toBe(keptKey);
    expect(orderOf("ord_429").refundLedger).toMatchObject({ rfnd_429_ok: 4000 });

    // A definite 400 IS a rejection: the lease is released for a later intent.
    seedRefundableOrder("ord_400", "pay_400");
    const rejected: any = new Error("The amount must be at least 1");
    rejected.statusCode = 400;
    control.refundQueue = [rejected];
    await expect(
      autoRefund({
        orderId: "ord_400",
        razorpayPaymentId: "pay_400",
        amountRupees: 40,
        reason: "ticket F",
        refundRequestId: "refundreq_400_a",
      })
    ).rejects.toMatchObject({ code: "REFUND_GATEWAY_FAILED" });
    expect(orderOf("ord_400").refundActiveClaim).toBeNull();
    expect(orderOf("ord_400").refundClaimedAt ?? null).toBeNull();
    expect(orderOf("ord_400").refundStatus ?? null).toBeNull();
  });

  it("a webhook settlement between claim and a definite-rejection release survives the release", async () => {
    seedRefundableOrder("ord_race", "pay_race");
    __setRefundPostForTests(async (paymentId: string, body: any, key: string) => {
      control.refundPosts.push({ paymentId, body, key });
      // The gateway callback lands while the POST is still on the wire...
      await deliverRefundProcessed("evt_race_settle", "rfnd_race_settled", paymentId, 4000);
      // ...and the POST itself then answers a definite rejection.
      const err: any = new Error("Bad request");
      err.statusCode = 400;
      throw err;
    });

    await expect(
      autoRefund({
        orderId: "ord_race",
        razorpayPaymentId: "pay_race",
        amountRupees: 40,
        reason: "ticket G",
        refundRequestId: "refundreq_race_a",
      })
    ).rejects.toMatchObject({ code: "REFUND_GATEWAY_FAILED" });

    // The stale release must not restore the pre-claim status over the
    // settlement the webhook committed, nor rewrite its money.
    const after = orderOf("ord_race");
    expect(after.refundObligation).toMatchObject({
      status: "SETTLED",
      settledRefundId: "rfnd_race_settled",
    });
    expect(after.refundLedger).toEqual({ rfnd_race_settled: 4000 });
    expect(after.refundedTotalPaise).toBe(4000);
    expect(after.refundStatus).toBe("partially_refunded");
  });
});

// ===========================================================================
// Capture recovery must not INVENT a captured amount from the priced bill.
// ===========================================================================
describe("capture recovery without a capture stamp", () => {
  it("does not stamp pricing.grandTotal as the captured amount", async () => {
    const orderId = "ord_no_capture_stamp";
    docs.set(`orders/${orderId}`, {
      id: orderId,
      branchId: "br_a",
      paymentMethod: "online",
      paymentStatus: "pending",
      status: { code: "PLACED" },
      customerId: "cust_1",
      pricing: { grandTotal: 100 },
      payment: { status: "pending" },
      captureFulfillment: {
        state: "fulfillable",
        paymentId: "pay_no_stamp",
        atMs: Date.now() - CAPTURE_RECOVERY_AFTER_MS - 60_000,
      },
      "payment.razorpayPaymentId": "pay_no_stamp",
    });

    expect(
      await completeRecoveredCapture({
        orderId,
        razorpayPaymentId: "pay_no_stamp",
      })
    ).toBe(true);

    const order = orderOf(orderId);
    // The priced total is NOT capture evidence: refunds and settlement treat
    // `capturedAmountPaise` as money that actually moved.
    expect(order.payment?.capturedAmountPaise ?? null).toBeNull();
    expect(order["payment.capturedAmountPaise"] ?? null).toBeNull();
  });
});
