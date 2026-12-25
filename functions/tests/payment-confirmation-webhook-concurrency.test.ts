import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as crypto from "crypto";

/**
 * R21 — payment confirmation concurrency evidence (authoritative
 * `payment.captured` webhook path).
 *
 * Same repair as the sibling verify suite: the previous revision installed a
 * *passthrough* `runTransaction` (callback run once with `get`/`set` delegates).
 * It tested single-threaded branch selection, not the atomic confirmation guard.
 *
 * This revision uses a self-contained in-memory document store with:
 *   1. a COMMIT QUEUE that applies commits strictly one at a time, and
 *   2. OPTIMISTIC CONCURRENCY: a transaction that read a document which a
 *      competing writer advanced before its commit is ABORTED and its callback
 *      RE-INVOKED against the CHANGED snapshot (the retry the guard must survive).
 *
 * `control.injectCompetingCommit(fn)` forces that conflict deterministically.
 *
 * HONESTY LIMIT: in-process model only. It proves retry-safety against an
 * in-memory conflict, not real Firebase cross-process transaction semantics.
 */
const { mockDb, docs, writeLog, commitStats, control } = vi.hoisted(() => {
  process.env.OTP_HMAC_SECRET = "test_otp_r21_webhook";

  type Rec = { data: any; version: number };
  const docs = new Map<string, Rec>();
  /** R29: EVERY store write in arrival order (path + merged payload). Doc
   *  keys alone cannot count two writes that collide on one id — the audit id
   *  is `aud_${Date.now()}_${paymentId}`, so two confirmations inside one
   *  millisecond overwrite the same key. Counting write events closes that
   *  window independently of the id scheme. */
  const writeLog: Array<{ path: string; data: any; merge?: boolean }> = [];
  const commitStats = { commits: 0, retries: 0, contentions: 0 };
  const MAX_RETRIES = 8;
  let pendingCompetingWrite: (() => void) | null = null;

  const versionOf = (path: string): number => {
    const rec = docs.get(path);
    return rec ? rec.version : -1;
  };
  const dataOf = (path: string): any => {
    const rec = docs.get(path);
    return rec ? rec.data : undefined;
  };
  const applyWrite = (path: string, data: any, merge?: boolean) => {
    const existing = docs.get(path);
    const next = merge && existing ? { ...existing.data, ...data } : { ...data };
    docs.set(path, { data: next, version: (existing?.version ?? 0) + 1 });
    writeLog.push({ path, data: next, merge: !!merge });
  };

  let commitTail: Promise<unknown> = Promise.resolve();
  const enqueueCommit = <T>(task: () => T): Promise<T> => {
    const run = commitTail.then(task, task);
    commitTail = run.then(() => undefined, () => undefined);
    return run;
  };

  const runTransaction = (fn: (tx: any) => any): Promise<any> => {
    const attempt = async (): Promise<any> => {
      for (let tries = 0; tries <= MAX_RETRIES; tries++) {
        const readVersions = new Map<string, number>();
        const writes: Array<{ path: string; data: any; merge?: boolean }> = [];
        const tx = {
          get: async (ref: any) => {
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
          if (conflicted()) {
            commitStats.retries += 1;
            continue;
          }
          return result;
        }

        const outcome = await enqueueCommit(() => {
          if (pendingCompetingWrite) {
            const hook = pendingCompetingWrite;
            pendingCompetingWrite = null;
            hook();
          }
          if (conflicted()) {
            commitStats.contentions += 1;
            return { conflicted: true as const };
          }
          for (const w of writes) applyWrite(w.path, w.data, w.merge);
          commitStats.commits += 1;
          return { conflicted: false as const, result };
        });
        if (!outcome.conflicted) return outcome.result;
        commitStats.retries += 1;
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
      get: async () => {
        const data = dataOf(path);
        return { exists: data !== undefined, data: () => data, ref: docRef(colName, docId) };
      },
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
    };
  };

  const getByPath = (obj: any, path: string) =>
    path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), obj);

  const collectionMock = (colName: string) => {
    const filters: Array<{ field: string; value: any }> = [];
    const q: any = {
      where: (field: string, _op: string, value: any) => {
        filters.push({ field, value });
        return q;
      },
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

  return {
    mockDb,
    docs,
    writeLog,
    commitStats,
    control: {
      seed: (path: string, data: any, merge = false) => applyWrite(path, data, merge),
      injectCompetingCommit: (fn: () => void) => {
        pendingCompetingWrite = fn;
      },
      reset: () => {
        docs.clear();
        writeLog.length = 0;
        commitStats.commits = 0;
        commitStats.retries = 0;
        commitStats.contentions = 0;
        pendingCompetingWrite = null;
      },
    },
  };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_SERVER_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
    delete: () => "MOCK_DELETE",
  };
  const firestoreFn: any = vi.fn(() => mockDb);
  firestoreFn.FieldValue = FieldValue;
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

import { handleRazorpayWebhook } from "../src/modules/payments/webhookHandler";
import { verifyPayment } from "../src/modules/payments/razorpay.service";
import { config } from "../src/config/env";
import { branchMonthlyFeeId, istMonthKey } from "../src/modules/payments/monthlyFee";

/** This month's fixed branch fee already met — keeps payout lanes under test. */
function monthlyFeeMet(branchId: string): Record<string, any> {
  const monthKey = istMonthKey();
  return {
    branchId,
    monthKey,
    feePaise: 250000,
    feeCollectedPaise: 250000,
    razorpayOrders: 1,
    razorpayEarnedPaise: 250000,
    razorpayRefundedPaise: 0,
  };
}

const confirmAudits = () =>
  [...docs.keys()].filter(
    (k) => k.startsWith("payment_audits/aud_") && !k.startsWith("payment_audits/aud_evt_")
  );
/**
 * R29 — count of confirmation-audit WRITES (events), not distinct doc ids.
 * `finishVerifiedPayment` keys its audit `aud_${Date.now()}_${paymentId…}`
 * (razorpay.service.ts:1406), so two confirmations of one payment inside the
 * same millisecond share ONE document id and a key-based count reports 1 even
 * when 2 confirmations ran. This count is immune to that collision; the
 * webhook's own `aud_evt_*` docs are delivery claims, not confirmations, and
 * stay excluded.
 */
const confirmAuditWrites = () =>
  writeLog.filter(
    (e) => e.path.startsWith("payment_audits/aud_") && !e.path.startsWith("payment_audits/aud_evt_")
  );
const keysWithPrefix = (prefix: string) => [...docs.keys()].filter((k) => k.startsWith(prefix));

/**
 * R29 — deterministic audit-id clock (see the sibling verify suite).
 * Monotonic and seeded from the REAL wall clock before the spy is installed,
 * so production time windows (webhook freshness, 10-min idempotency claim
 * TTL, 10-min transfer claim lease) keep reading realistic deltas while every
 * confirmation audit id stays unique. `freezeClock(ms)` pins later `Date.now()`
 * calls when a test wants a fully predictable id.
 */
let nowSpy: { mockRestore: () => void } | null = null;
let nowNext = 0;
let nowFrozen: number | null = null;
const nowIssued = new Set<number>();
const installClock = () => {
  nowSpy?.mockRestore();
  nowNext = Date.now(); // real time, read BEFORE the spy is in place
  nowFrozen = null;
  nowIssued.clear();
  nowSpy = vi.spyOn(Date, "now").mockImplementation(() => {
    const value = nowFrozen === null ? (nowNext += 1) : nowFrozen;
    nowIssued.add(value);
    return value;
  });
};
const uninstallClock = () => {
  nowSpy?.mockRestore();
  nowSpy = null;
};

function mockReqRes(payload: any, signature?: string) {
  const rawBody = Buffer.from(JSON.stringify(payload), "utf8");
  const req: any = {
    headers: {
      "content-type": "application/json",
      ...(signature ? { "x-razorpay-signature": signature } : {}),
    },
    rawBody,
    body: payload,
  };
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

const capturedPayload = (
  eventId: string,
  orderId = "order_race_1",
  paymentId = "pay_race_123",
  amount = 25000
) => ({
  id: eventId,
  event: "payment.captured",
  payload: {
    payment: {
      entity: {
        id: paymentId,
        amount,
        currency: "INR",
        notes: { orderId, branchId: "branch_surat_01" },
      },
    },
  },
});

describe("payment confirmation concurrency (webhook path)", () => {
  let prevPg: boolean;
  let prevPp: boolean;
  beforeEach(() => {
    installClock();
    control.reset();
    prevPg = config.mock.paymentGateway;
    prevPp = config.mock.petpoojaPos;
    config.mock.paymentGateway = true;
    config.mock.petpoojaPos = true;
  });
  afterEach(() => {
    uninstallClock();
    config.mock.paymentGateway = prevPg;
    config.mock.petpoojaPos = prevPp;
  });

  it("isolated later-state guard: pending + PREPARING is not regressed and runs no downstream work", async () => {
    control.seed("orders/order_race_1", {
      id: "order_race_1",
      branchId: "branch_surat_01",
      pricing: { grandTotal: 250, split: { branchTransferPaise: 9000 } },
      // paymentStatus NOT completed → the later-state branch is the deciding factor.
      paymentStatus: "pending",
      status: { code: "PREPARING", label: "Preparing", kind: "in_progress", terminal: false },
    });

    const call = mockReqRes(capturedPayload("evt_race_prep_1"));
    await handleRazorpayWebhook(call.req, call.res);

    expect(call.out().statusCode).toBe(200);
    const order = docs.get("orders/order_race_1")!.data;
    expect(order.status).toMatchObject({ code: "PREPARING" });
    expect(order.paymentStatus).toBe("pending");
    // No split, no coin debit, no KOT for a suppressed late capture.
    expect(order.routeTransferStatus).toBeUndefined();
    expect(order.petpoojaOrderId).toBeUndefined();
    expect(keysWithPrefix("coin_transactions/")).toHaveLength(0);
    expect(docs.get("unmatched_payments/ump_evt_race_prep_1")!.data).toMatchObject({
      reason: "suppressed_later_state",
      status: "needs_review",
    });
  });

  // Real bump vocabulary: orderStatus.ts writes READY_FOR_PICKUP (pickup and
  // delivery) and READY_TO_SERVE (dine-in). The guard used to list "READY",
  // which no bump ever writes, so a duplicate/late payment.captured on a ready
  // order fell through and regressed it back to CONFIRMED. These pin the code.
  it("isolated later-state guard: READY_FOR_PICKUP is not regressed by a late capture", async () => {
    control.seed("orders/order_race_1", {
      id: "order_race_1",
      branchId: "branch_surat_01",
      pricing: { grandTotal: 250, split: { branchTransferPaise: 9000 } },
      paymentStatus: "pending",
      status: {
        code: "READY_FOR_PICKUP",
        label: "Ready for pickup",
        kind: "in_progress",
        terminal: false,
      },
    });

    const call = mockReqRes(capturedPayload("evt_race_pick_1"));
    await handleRazorpayWebhook(call.req, call.res);

    expect(call.out().statusCode).toBe(200);
    const order = docs.get("orders/order_race_1")!.data;
    expect(order.status).toMatchObject({ code: "READY_FOR_PICKUP" });
    expect(order.paymentStatus).toBe("pending");
    expect(order.routeTransferStatus).toBeUndefined();
    expect(order.petpoojaOrderId).toBeUndefined();
    expect(docs.get("unmatched_payments/ump_evt_race_pick_1")!.data).toMatchObject({
      reason: "suppressed_later_state",
      status: "needs_review",
    });
  });

  it("isolated later-state guard: READY_TO_SERVE is not regressed by a late capture", async () => {
    control.seed("orders/order_race_1", {
      id: "order_race_1",
      branchId: "branch_surat_01",
      pricing: { grandTotal: 250, split: { branchTransferPaise: 9000 } },
      paymentStatus: "pending",
      status: {
        code: "READY_TO_SERVE",
        label: "Ready to serve",
        kind: "in_progress",
        terminal: false,
      },
    });

    const call = mockReqRes(capturedPayload("evt_race_serve_1"));
    await handleRazorpayWebhook(call.req, call.res);

    expect(call.out().statusCode).toBe(200);
    const order = docs.get("orders/order_race_1")!.data;
    expect(order.status).toMatchObject({ code: "READY_TO_SERVE" });
    expect(order.paymentStatus).toBe("pending");
    expect(order.routeTransferStatus).toBeUndefined();
    expect(order.petpoojaOrderId).toBeUndefined();
    expect(docs.get("unmatched_payments/ump_evt_race_serve_1")!.data).toMatchObject({
      reason: "suppressed_later_state",
    });
  });

  it("isolated terminal guard: pending + DELIVERED (terminal) is not regressed by a late capture", async () => {
    control.seed("orders/order_race_1", {
      id: "order_race_1",
      branchId: "branch_surat_01",
      pricing: { grandTotal: 250, split: { branchTransferPaise: 9000 } },
      paymentStatus: "pending",
      status: { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true },
    });

    const call = mockReqRes(capturedPayload("evt_race_del_1"));
    await handleRazorpayWebhook(call.req, call.res);

    expect(call.out().statusCode).toBe(200);
    const order = docs.get("orders/order_race_1")!.data;
    expect(order.status).toMatchObject({ code: "DELIVERED", terminal: true });
    expect(order.paymentStatus).toBe("pending");
    expect(order.routeTransferStatus).toBeUndefined();
    expect(order.petpoojaOrderId).toBeUndefined();
    expect(docs.get("unmatched_payments/ump_evt_race_del_1")!.data).toMatchObject({
      reason: "suppressed_later_state",
    });
  });

  /**
   * R29 — TERMINAL CAPTURE regression (R27 third pass, blocker #2), webhook
   * side.
   *
   * A terminal capture must be suppressed (no confirm write) and must leave
   * the retired payout lane untouched. The existing terminal test (W2 above)
   * seeds no split state at all; this one keeps the legacy split UNRESOLVED
   * (`pending_retry`) and links the branch to a Razorpay account, so any
   * reordering that touched the payout lane on a CANCELLED/REFUNDED order
   * fails the assertions below with an explicit message.
   */
  it.each([
    ["CANCELLED", "Cancelled"],
    ["REFUNDED", "Refunded"],
  ] as const)(
    "R29 terminal capture: %s + payment.captured + UNRESOLVED legacy split is parked with the payout lane untouched",
    async (code, label) => {
      const orderId = `order_r29_wh_${code.toLowerCase()}`;
      control.seed(`orders/${orderId}`, {
        id: orderId,
        branchId: "branch_surat_01",
        pricing: {
          grandTotal: 250,
          split: { branchTransferPaise: 9000, brandRoyaltyPaise: 1600, totalAmountPaise: 25000 },
        },
        paymentStatus: "pending",
        // UNRESOLVED legacy split: nothing on the retired payout lane may move.
        routeTransferStatus: "pending_retry",
        routeTransferError: "Route transfer failed",
        routeTransferRetryCount: 0,
        status: { code, label, kind: code === "CANCELLED" ? "cancelled" : "completed", terminal: true },
      });
      // Linked payout account → a live split could have acted on this order;
      // the terminal suppression must leave that lane untouched.
      control.seed("branches/branch_surat_01", { razorpayAccountId: "acc_surat_1" });
    control.seed(`branch_monthly_fees/${branchMonthlyFeeId("branch_surat_01", istMonthKey())}`, monthlyFeeMet("branch_surat_01"));

      const eventId = `evt_r29_${code.toLowerCase()}`;
      // Amount matches the priced total on purpose: an amount mismatch would
      // park earlier (confirm_amount_mismatch) and never exercise the
      // terminal/suppression ordering this test exists to pin.
      const call = mockReqRes(capturedPayload(eventId, orderId, "pay_r29_wh", 25000));
      await handleRazorpayWebhook(call.req, call.res);

      expect(call.out().statusCode).toBe(200);

      const ORDERING_DEFECT =
        `R29 TERMINAL-CAPTURE DEFECT: a ${code} order with an unresolved legacy split ` +
        `must be suppressed; nothing on the retired payout lane may move.`;

      const order = docs.get(`orders/${orderId}`)!.data;
      expect(order.routeTransferStatus, ORDERING_DEFECT).toBe("pending_retry");
      expect(order.routeTransferClaimedAt, ORDERING_DEFECT).toBeUndefined();
      expect(order["payment.routeTransfer"], ORDERING_DEFECT).toBeUndefined();
      expect(order.routeTransferError, ORDERING_DEFECT).toBe("Route transfer failed");

      // Terminal state preserved, nothing confirmed, nothing pushed to the POS.
      expect(order.status, ORDERING_DEFECT).toMatchObject({ code, terminal: true });
      expect(order.paymentStatus, ORDERING_DEFECT).toBe("pending");
      expect(order.petpoojaOrderId, ORDERING_DEFECT).toBeUndefined();

      // The capture is parked for ops (this is the "suppressed captures are
      // parked" half of R27 4c) — with the event, payment and order bound.
      const park = docs.get(`unmatched_payments/ump_${eventId}`);
      expect(
        park,
        `R29: the ${code} capture must be parked in unmatched_payments by the suppression branch`
      ).toBeDefined();
      expect(park!.data).toMatchObject({
        // A CANCELLED order is handed to the shared late-capture path, which
        // names the guard that refused the automatic refund (this legacy doc
        // carries no cancel evidence) instead of the generic confirmation
        // suppression. REFUNDED is not a cancellation at all, so it keeps the
        // confirmation reason.
        reason:
          code === "CANCELLED"
            ? "late_capture_not_an_expiry_cancellation"
            : "suppressed_later_state",
        status: "needs_review",
        razorpayPaymentId: "pay_r29_wh",
        claimedOrderId: orderId,
      });

      expect(confirmAuditWrites(), ORDERING_DEFECT).toHaveLength(0);
      expect(confirmAudits(), ORDERING_DEFECT).toHaveLength(0);
      expect(keysWithPrefix("coin_transactions/"), ORDERING_DEFECT).toHaveLength(0);
    }
  );

  it.each([
    ["bare string", { status: "CANCELED" }],
    [
      "status object",
      { status: { code: "CANCELED", label: "Canceled", kind: "cancelled" } },
    ],
  ])(
    "legacy CANCELED alias (%s): payment.captured is suppressed and follows the late-capture refund path, never confirming",
    async (_label, statusExtra) => {
      const orderId = "order_canceled_alias";
      const paymentId = "pay_canceled_alias";
      const eventId = "evt_canceled_alias";
      control.seed(`orders/${orderId}`, {
        id: orderId,
        branchId: "branch_surat_01",
        pricing: { grandTotal: 250, split: {} },
        paymentStatus: "pending",
        cancellationReason: "order_cancelled",
        cancelledFromStatus: "PLACED",
        petpoojaCancelRequestedBy: "customer:cust_1",
        ...statusExtra,
      });
      control.seed("branches/branch_surat_01", { razorpayAccountId: "acc_surat_1" });
      control.seed(
        `branch_monthly_fees/${branchMonthlyFeeId("branch_surat_01", istMonthKey())}`,
        monthlyFeeMet( "branch_surat_01" )
      );

      const call = mockReqRes(capturedPayload(eventId, orderId, paymentId, 25000));
      await handleRazorpayWebhook(call.req, call.res);

      expect(call.out().statusCode).toBe(200);
      const order = docs.get(`orders/${orderId}`)!.data;
      // Never confirmed or overwritten: the legacy status spelling survives.
      expect(order.status).toEqual(statusExtra.status);
      expect(order.paymentStatus, "capture must not confirm the cancelled order").toBe(
        "pending"
      );
      expect(order.payment?.razorpayPaymentId).toBe(paymentId);
      expect(order.refundedTotalPaise).toBeGreaterThan(0);
      expect(docs.get(`unmatched_payments/ump_${eventId}`)!.data).toMatchObject({
        status: "auto_refunded",
        reason: "capture_after_cancellation_refunded",
        razorpayPaymentId: paymentId,
        claimedOrderId: orderId,
      });
      expect(
        confirmAuditWrites().filter(
          (w) => !w.path.startsWith("payment_audits/aud_rfnd_")
        )
      ).toHaveLength(0);
      expect(
        confirmAudits().filter((k) => !k.startsWith("payment_audits/aud_rfnd_"))
      ).toHaveLength(0);
    }
  );

  it("foreign capture preserves recorded payment truth and runs no downstream work", async () => {
    control.seed("orders/order_race_1", {
      id: "order_race_1",
      branchId: "branch_surat_01",
      pricing: { grandTotal: 250, split: { branchTransferPaise: 9000 } },
      paymentStatus: "completed",
      status: { code: "CONFIRMED", label: "Order confirmed", kind: "upcoming", terminal: false },
      payment: { status: "completed", razorpayPaymentId: "pay_other_original" },
    });

    const call = mockReqRes(capturedPayload("evt_race_foreign_1"));
    await handleRazorpayWebhook(call.req, call.res);

    expect(call.out().statusCode).toBe(200);
    const order = docs.get("orders/order_race_1")!.data;
    expect(order.payment.razorpayPaymentId).toBe("pay_other_original");
    expect(order["payment.razorpayPaymentId"] ?? order.payment.razorpayPaymentId).not.toBe(
      "pay_race_123"
    );
    expect(order.routeTransferStatus).toBeUndefined();
    expect(order.petpoojaOrderId).toBeUndefined();
    expect(keysWithPrefix("coin_transactions/")).toHaveLength(0);
    expect(docs.get("unmatched_payments/ump_evt_race_foreign_1")!.data).toMatchObject({
      reason: "suppressed_foreign_capture",
      recordedPaymentId: "pay_other_original",
    });
  });

  it("parks a captured amount that does not match the priced total (amount binding, no downstream)", async () => {
    control.seed("orders/order_race_1", {
      id: "order_race_1",
      branchId: "branch_surat_01",
      pricing: { grandTotal: 100, split: { branchTransferPaise: 9000 } },
      paymentStatus: "pending",
    });

    const call = mockReqRes(capturedPayload("evt_race_amt_1", "order_race_1", "pay_race_123", 25000));
    await handleRazorpayWebhook(call.req, call.res);

    expect(call.out().statusCode).toBe(200);
    const order = docs.get("orders/order_race_1")!.data;
    expect(order.paymentStatus).toBe("pending");
    expect(order.status).toBeUndefined();
    expect(order.routeTransferStatus).toBeUndefined();
    expect(order.petpoojaOrderId).toBeUndefined();
    expect(docs.get("unmatched_payments/ump_evt_race_amt_1")!.data).toMatchObject({
      reason: "confirm_amount_mismatch",
      expectedAmount: 100,
    });
    // B5: the customer's own capture was refused, so the order they can read
    // must say a payment is under review instead of looking merely unpaid.
    expect(order.reconciliation).toMatchObject({
      state: "payment_review",
      reason: "confirm_amount_mismatch",
      razorpayPaymentId: "pay_race_123",
    });
  });

  it("parks a capture event that carries no numeric amount instead of confirming blind", async () => {
    control.seed("orders/order_race_1", {
      id: "order_race_1",
      branchId: "branch_surat_01",
      pricing: { grandTotal: 100, split: { branchTransferPaise: 9000 } },
      paymentStatus: "pending",
    });

    const payload = capturedPayload("evt_race_noamt_1", "order_race_1", "pay_race_123");
    delete (payload.payload.payment.entity as any).amount;

    const call = mockReqRes(payload);
    await handleRazorpayWebhook(call.req, call.res);

    expect(call.out().statusCode).toBe(200);
    const order = docs.get("orders/order_race_1")!.data;
    expect(order.paymentStatus).toBe("pending");
    expect(order.status).toBeUndefined();
    expect(docs.get("unmatched_payments/ump_evt_race_noamt_1")!.data).toMatchObject({
      reason: "confirm_amount_unstated",
      amount: null,
      expectedAmount: 100,
    });
    expect(order.reconciliation).toMatchObject({
      state: "payment_review",
      reason: "confirm_amount_unstated",
    });
  });

  it("normal captured delivery still confirms and runs the downstream split + KOT", async () => {
    control.seed("orders/order_race_1", {
      id: "order_race_1",
      branchId: "branch_surat_01",
      pricing: { grandTotal: 250, split: { branchTransferPaise: 9000, brandRoyaltyPaise: 1600, totalAmountPaise: 25000 } },
      paymentStatus: "pending",
    });
    control.seed("branches/branch_surat_01", { razorpayAccountId: "acc_surat_1" });
    control.seed(`branch_monthly_fees/${branchMonthlyFeeId("branch_surat_01", istMonthKey())}`, monthlyFeeMet("branch_surat_01"));

    const call = mockReqRes(capturedPayload("evt_race_ok_1"));
    await handleRazorpayWebhook(call.req, call.res);

    expect(call.out().statusCode).toBe(200);
    const order = docs.get("orders/order_race_1")!.data;
    expect(order.paymentStatus).toBe("completed");
    expect(order.status).toMatchObject({ code: "CONFIRMED" });
    // F5a retired: no per-order settlement lane is stamped on confirm.
    expect(order.routeTransferStatus).toBeUndefined();
    expect(order).toBeDefined();
    // C11: the POS sync is QUEUED in the confirm transaction — the webhook must
    // answer inside Razorpay's 5 s budget instead of awaiting the 15 s POS POST.
    expect(order.petpoojaStatus).toBe("pending_retry");
    expect(order.petpoojaOrderId).toBeUndefined();
  });

  // B4 contract guard. references/order_flow.md still describes a
  // [pending] -> [accepted] vocabulary while the server writes CONFIRMED plus
  // BOTH completed markers. Renaming either side is a policy change and out of
  // scope; what is in scope is making any silent rename FAIL LOUDLY here, so
  // the drift is a visible test failure instead of a production mismatch.
  it("B4 contract guard: the confirm writes the documented literal shape (CONFIRMED + both completed markers)", async () => {
    control.seed("orders/order_b4_1", {
      id: "order_b4_1",
      branchId: "branch_surat_01",
      pricing: { grandTotal: 250, split: { branchTransferPaise: 9000 } },
      paymentStatus: "pending",
    });
    control.seed("branches/branch_surat_01", { razorpayAccountId: "acc_surat_1" });
    control.seed(`branch_monthly_fees/${branchMonthlyFeeId("branch_surat_01", istMonthKey())}`, monthlyFeeMet("branch_surat_01"));

    const call = mockReqRes(capturedPayload("evt_b4_1", "order_b4_1", "pay_b4_123", 25000));
    await handleRazorpayWebhook(call.req, call.res);
    expect(call.out().statusCode).toBe(200);

    const order = docs.get("orders/order_b4_1")!.data;
    // The canonical render shape, field for field (razorpay.service.ts:1341-1355
    // verify path / webhookHandler.ts:456-475 confirm path). `kind` and
    // `terminal` matter to the client's active-vs-completed bucketing; a rename
    // here silently re-buckets live orders.
    expect(order.status).toMatchObject({
      code: "CONFIRMED",
      label: "Order confirmed",
      kind: "upcoming",
      terminal: false,
    });
    // BOTH markers, because clients differ on which one they read.
    expect(order.paymentStatus).toBe("completed");
    expect(order["payment.status"]).toBe("completed");
  });

  // B5 follow-through: the marker must not OUTLIVE its cause. A park that is
  // later resolved (the customer retries and the capture now binds, or ops fix
  // it) confirms the order — and a confirmed order that still told the payer
  // "do not pay again" would be exactly the untruthful state this lane exists
  // to remove.
  it("B5: a successful confirmation retires an earlier reconciliation marker", async () => {
    control.seed("orders/order_b5_clear", {
      id: "order_b5_clear",
      branchId: "branch_surat_01",
      pricing: { grandTotal: 250, split: { branchTransferPaise: 9000 } },
      paymentStatus: "pending",
      // A marker from an earlier parked attempt on this same order.
      reconciliation: {
        state: "payment_review",
        reason: "confirm_amount_mismatch",
        razorpayPaymentId: "pay_earlier_1",
      },
    });
    control.seed("branches/branch_surat_01", { razorpayAccountId: "acc_surat_1" });
    control.seed(`branch_monthly_fees/${branchMonthlyFeeId("branch_surat_01", istMonthKey())}`, monthlyFeeMet("branch_surat_01"));
    // Prove the fixture really carries the marker, so the assertion below is
    // about clearing it and not about it never having been there.
    expect(docs.get("orders/order_b5_clear")!.data.reconciliation).toMatchObject({
      state: "payment_review",
    });

    const call = mockReqRes(capturedPayload("evt_b5_clear", "order_b5_clear", "pay_now_1", 25000));
    await handleRazorpayWebhook(call.req, call.res);
    expect(call.out().statusCode).toBe(200);

    const order = docs.get("orders/order_b5_clear")!.data;
    expect(order.status).toMatchObject({ code: "CONFIRMED" });
    expect(order.reconciliation).toBeNull();
  });

  it("serializes concurrent captured deliveries: one queued KOT row, no re-POST on repeat", async () => {
    control.seed("orders/order_race_1", {
      id: "order_race_1",
      branchId: "branch_surat_01",
      pricing: { grandTotal: 250, split: { branchTransferPaise: 9000, brandRoyaltyPaise: 1600, totalAmountPaise: 25000 } },
      paymentStatus: "pending",
    });
    control.seed("branches/branch_surat_01", { razorpayAccountId: "acc_surat_1" });
    control.seed(`branch_monthly_fees/${branchMonthlyFeeId("branch_surat_01", istMonthKey())}`, monthlyFeeMet("branch_surat_01"));

    const first = mockReqRes(capturedPayload("evt_race_cc_1"));
    const second = mockReqRes(capturedPayload("evt_race_cc_2"));
    const [a, b] = await Promise.all([
      handleRazorpayWebhook(first.req, first.res),
      handleRazorpayWebhook(second.req, second.res),
    ]);
    void a;
    void b;

    // Guarded policy: exactly ONE racing delivery confirms (200); the
    // pending sibling gets a retryable 202/503 so Razorpay redelivers and
    // converges — never two confirmations of one capture.
    const raceCodes = [first.out().statusCode, second.out().statusCode].sort((x, y) => x - y);
    expect(raceCodes[0]).toBe(200);
    expect([202, 503]).toContain(raceCodes[1]);
    const order = docs.get("orders/order_race_1")!.data;
    expect(order.paymentStatus).toBe("completed");
    expect(order.status).toMatchObject({ code: "CONFIRMED" });
    // F5a retired: no per-order settlement lane is stamped on confirm.
    expect(order.routeTransferStatus).toBeUndefined();
    // C11: both deliveries converge on ONE queued POS row (`pending_retry` is a
    // single lane keyed by the order), and neither rings the kitchen.
    expect(order.petpoojaStatus).toBe("pending_retry");
    expect(order.petpoojaOrderId).toBeUndefined();

    // Swap the stored receipt for a sentinel: a further delivery that re-POSTed
    // the non-idempotent transfer would overwrite it. The recorded POS
    // acceptance (written by the worker) must survive a redelivery untouched.
    control.seed("orders/order_race_1", { "payment.routeTransfer": { id: "trf_sentinel_no_repost" } }, true);
    control.seed("orders/order_race_1", { petpoojaOrderId: "pp_queued_once" }, true);
    const third = mockReqRes(capturedPayload("evt_race_cc_3"));
    await handleRazorpayWebhook(third.req, third.res);
    expect(third.out().statusCode).toBe(200);
    const after = docs.get("orders/order_race_1")!.data;
    expect(after["payment.routeTransfer"].id).toBe("trf_sentinel_no_repost");
    expect(after.petpoojaOrderId).toBe("pp_queued_once");
  });

  it("serializes concurrent webhook + verify on one order: one confirm audit, stable healed hash", async () => {
    control.seed("orders/order_race_1", {
      id: "order_race_1",
      branchId: "branch_surat_01",
      pricing: { grandTotal: 250, split: { branchTransferPaise: 9000 } },
      paymentStatus: "pending",
      // Isolate the confirmation guard: skip the split claim and the KOT push.
      routeTransferStatus: "transferred",
      petpoojaOrderId: "pp_existing_kot",
    });
    // P1-F: verification requires the durable server intent that binds the
    // gateway order to this internal order (it is also the amount authority).
    // This is exactly the document `createPaymentOrder` writes in production;
    // without it the payload below is indistinguishable from the exploit's
    // cheap-order-A/expensive-order-B swap.
    control.seed("payment_intents/intent_order_rzp_1", {
      razorpayOrderId: "order_rzp_1",
      orderId: "order_race_1",
      amountPaise: 25000,
      branchId: "branch_surat_01",
      customerId: "cust_race",
      createdAtMs: Date.now(),
      expiresAtMs: Date.now() + 60_000,
    });

    const call = mockReqRes(capturedPayload("evt_race_x_1"));
    const [, verifySettled] = await Promise.allSettled([
      handleRazorpayWebhook(call.req, call.res),
      verifyPayment({
        orderId: "order_race_1",
        razorpayOrderId: "order_rzp_1",
        razorpayPaymentId: "pay_race_123",
        razorpaySignature: "mock_signature_valid",
      }),
    ]);

    // Guarded policy: exactly ONE channel confirms; the pending sibling is
    // retryable (verify → 202 CAPTURE_FULFILLMENT_PENDING, webhook → 202/503),
    // never two confirmations racing to completion. Which channel won is
    // settled below via `payment.verifiedAt` + the exact audit count.
    const webhookCode = call.out().statusCode;
    if (verifySettled.status === "rejected") {
      expect([202, 503]).toContain((verifySettled.reason as any)?.statusCode);
      expect(webhookCode).toBe(200);
    } else {
      expect(verifySettled.value.success).toBe(true);
      expect([202, 503]).toContain(webhookCode);
    }
    const order = docs.get("orders/order_race_1")!.data;
    expect(order.paymentStatus).toBe("completed");
    expect(order.status).toMatchObject({ code: "CONFIRMED" });
    // The browser channel's OTP hash is present (verify generated or healed it).
    const hash = order.deliveryOtpHash;
    expect(hash).toBeDefined();

    // R29 — EXACT audit accounting (replaces the loose `<= 1`, which also
    // accepted 0 and could be masked by a same-millisecond id collision):
    //  * `payment.verifiedAt` is written ONLY by finishVerifiedPayment's
    //    confirm branch; the webhook writes no such field (its own audit
    //    family is `aud_evt_*`, a delivery claim rather than a confirmation
    //    record). So the count is pinned in BOTH directions — exactly 1 iff
    //    verify itself confirmed this order, exactly 0 iff the webhook won
    //    the race — and 2 is unreachable on the collision-free clock.
    const verifyConfirmed = order["payment.verifiedAt"] !== undefined;
    const expectedAudits = verifyConfirmed ? 1 : 0;
    expect(
      confirmAuditWrites(),
      verifyConfirmed
        ? "R29: verify confirmed this order, so exactly ONE confirmation audit write must exist — a second would mean both channels ran the confirm"
        : "R29: the webhook won the race, so verify must have written NO confirmation audit — one would mean the idempotent guard let a second confirmation through"
    ).toHaveLength(expectedAudits);
    expect(
      confirmAudits(),
      "R29: audit document count must equal the audit write count (no same-millisecond id-collision window)"
    ).toHaveLength(expectedAudits);
    if (verifyConfirmed) {
      // Exact expected id: `aud_<deterministic clock value>_<paymentId…>`
      // (`pay_race_123` -> `pay_race_1`), stamped by this test's clock.
      const auditKey = confirmAudits()[0];
      const auditParts = /^payment_audits\/aud_(\d+)_pay_race_1$/.exec(auditKey);
      expect(auditParts, `unexpected confirmation audit id: ${auditKey}`).not.toBeNull();
      expect(
        nowIssued.has(Number(auditParts![1])),
        "audit id must be stamped by the deterministic clock — a wall-clock id reopens the same-millisecond collision window"
      ).toBe(true);
    }
    const auditsAfterRace = confirmAudits().length;
    const auditWritesAfterRace = confirmAuditWrites().length;
    expect(keysWithPrefix("coin_transactions/")).toHaveLength(0);

    // A follow-up verify neither regenerates the hash nor adds a confirm audit.
    const again: any = await verifyPayment({
      orderId: "order_race_1",
      razorpayOrderId: "order_rzp_1",
      razorpayPaymentId: "pay_race_123",
      razorpaySignature: "mock_signature_valid",
    });
    expect(again.deliveryOtp).toBeUndefined();
    expect(docs.get("orders/order_race_1")!.data.deliveryOtpHash).toBe(hash);
    expect(confirmAudits()).toHaveLength(auditsAfterRace);
    expect(confirmAuditWrites()).toHaveLength(auditWritesAfterRace);
  });

  // ── B6 / C12: the delivery-OTP invariant on the AUTHORITATIVE webhook path ──
  // Before the fix, the webhook wrote CONFIRMED with no `deliveryOtpHash` at
  // all, so an app-closed payer's delivery order could never be handed over —
  // verifyDeliveryOtp throws "No delivery OTP found" — for exactly the payers
  // this channel exists to serve. These pin the shared invariant:
  // eligible + absent => mint inside the confirm transaction; an existing hash
  // is never overwritten (idempotent replays); non-delivery orders get none;
  // and this channel never persists the plaintext, which it cannot deliver.

  const seedDeliveryOrder = (orderId: string, extra: Record<string, any> = {}) =>
    control.seed(`orders/${orderId}`, {
      id: orderId,
      branchId: "branch_surat_01",
      orderType: "delivery",
      pricing: { grandTotal: 250, split: { branchTransferPaise: 9000 } },
      paymentStatus: "pending",
      // Isolate the confirmation guard: skip the split claim and the KOT push.
      routeTransferStatus: "transferred",
      petpoojaOrderId: "pp_existing_kot",
      ...extra,
    });

  it("B6: a webhook-only confirm mints the delivery OTP hash in the same confirm, never the plaintext", async () => {
    seedDeliveryOrder("order_otp_1");
    const call = mockReqRes(capturedPayload("evt_otp_1", "order_otp_1", "pay_otp_1"));
    await handleRazorpayWebhook(call.req, call.res);

    expect(call.out().statusCode).toBe(200);
    const order = docs.get("orders/order_otp_1")!.data;
    expect(order.paymentStatus).toBe("completed");
    expect(order.status).toMatchObject({ code: "CONFIRMED" });
    expect(typeof order.deliveryOtpHash).toBe("string");
    expect(order.deliveryOtpHash.length).toBeGreaterThan(0);
    // The plaintext must never be persisted: only the client-verify channel is
    // a defined delivery of the code, and this channel cannot show it.
    expect(order.deliveryOtp).toBeUndefined();
  });

  it("B6: a redelivery of the same capture never overwrites the minted hash", async () => {
    seedDeliveryOrder("order_otp_2");
    const first = mockReqRes(capturedPayload("evt_otp_2a", "order_otp_2", "pay_otp_2"));
    await handleRazorpayWebhook(first.req, first.res);
    const minted = docs.get("orders/order_otp_2")!.data.deliveryOtpHash;
    expect(typeof minted).toBe("string");

    // Same logical capture under a DIFFERENT transport event id
    // (payment.captured and order.paid are distinct ids for one payment):
    // the hash must be identical afterwards — no re-mint, no rotation.
    const second = mockReqRes(capturedPayload("evt_otp_2b", "order_otp_2", "pay_otp_2"));
    await handleRazorpayWebhook(second.req, second.res);
    expect(docs.get("orders/order_otp_2")!.data.deliveryOtpHash).toBe(minted);
  });

  it("B6: non-delivery order types receive no OTP hash", async () => {
    seedDeliveryOrder("order_otp_3", { orderType: "takeaway" });
    const call = mockReqRes(capturedPayload("evt_otp_3", "order_otp_3", "pay_otp_3"));
    await handleRazorpayWebhook(call.req, call.res);

    const order = docs.get("orders/order_otp_3")!.data;
    expect(order.paymentStatus).toBe("completed");
    expect(order.deliveryOtpHash).toBeUndefined();
  });

  it("B6: a pre-existing hash (client-verify confirmed first) is preserved byte-identical", async () => {
    seedDeliveryOrder("order_otp_4", { deliveryOtpHash: "pre_existing_hash_value" });
    const call = mockReqRes(capturedPayload("evt_otp_4", "order_otp_4", "pay_otp_4"));
    await handleRazorpayWebhook(call.req, call.res);

    expect(docs.get("orders/order_otp_4")!.data.deliveryOtpHash).toBe("pre_existing_hash_value");
  });

  it("B6: an order.paid-only confirm (captured event missed or delayed) still mints the delivery OTP hash", async () => {
    // Out-of-order coverage: Razorpay may deliver `order.paid` with no prior
    // `payment.captured` (or that event may be delayed). `order.paid` carries
    // NO payment id of its own, so this exercises the other id-resolution path
    // (payments[]) through the same confirm transaction — the app-closed payer
    // must still end up with a handover hash.
    seedDeliveryOrder("order_otp_5");
    const call = mockReqRes({
      id: "evt_otp_5",
      event: "order.paid",
      payload: {
        order: {
          entity: {
            id: "rzp_order_otp5",
            amount: 25000,
            currency: "INR",
            notes: { orderId: "order_otp_5", branchId: "branch_surat_01" },
            payments: ["pay_otp_5"],
          },
        },
      },
    });
    await handleRazorpayWebhook(call.req, call.res);

    expect(call.out().statusCode).toBe(200);
    const order = docs.get("orders/order_otp_5")!.data;
    expect(order.paymentStatus).toBe("completed");
    expect(order.status).toMatchObject({ code: "CONFIRMED" });
    expect(typeof order.deliveryOtpHash).toBe("string");
    expect(order.deliveryOtpHash.length).toBeGreaterThan(0);
    expect(order.deliveryOtp).toBeUndefined();
  });

  it("deterministic contention: a competing confirm between read and commit forces a retry against the changed snapshot", async () => {
    control.seed("orders/order_race_1", {
      id: "order_race_1",
      branchId: "branch_surat_01",
      pricing: { grandTotal: 250, split: { branchTransferPaise: 9000 } },
      paymentStatus: "pending",
      routeTransferStatus: "transferred",
      petpoojaOrderId: "pp_existing_kot",
    });

    // Competing writer confirms + advances the order between our read and commit.
    control.injectCompetingCommit(() =>
      control.seed(
        "orders/order_race_1",
        {
          paymentStatus: "completed",
          "payment.status": "completed",
          "payment.razorpayPaymentId": "pay_race_123",
          status: { code: "CONFIRMED", label: "Order confirmed", kind: "upcoming", terminal: false },
        },
        true
      )
    );

    const call = mockReqRes(capturedPayload("evt_race_det_1"));
    await handleRazorpayWebhook(call.req, call.res);

    // The injection fired: exactly one contention and one retry (abort → re-read).
    expect(commitStats.contentions).toBe(1);
    expect(commitStats.retries).toBe(1);
    expect(call.out().statusCode).toBe(200);
    // The retry observed a later/competing CONFIRMED and did not re-run the
    // suppressed downstream split / KOT work.
    const order = docs.get("orders/order_race_1")!.data;
    expect(order.petpoojaOrderId).toBe("pp_existing_kot");
    expect(order.routeTransferStatus).toBe("transferred");
  });

  it("fails closed on a forged signature with no order write (local HMAC, no provider call)", async () => {
    const prevSecret = config.razorpay.webhookSecret;
    const prevGate = config.mock.paymentGateway;
    try {
      config.mock.paymentGateway = false;
      (config.razorpay as any).webhookSecret = "whsec_r21_local_secret";
      control.seed("orders/order_race_1", {
        id: "order_race_1",
        branchId: "branch_surat_01",
        pricing: { grandTotal: 250, split: { branchTransferPaise: 9000 } },
        paymentStatus: "pending",
      });

      const payload = capturedPayload("evt_race_sig_1");
      const goodSig = crypto
        .createHmac("sha256", "whsec_r21_local_secret")
        .update(JSON.stringify(payload))
        .digest("hex");
      const forged = mockReqRes(payload, goodSig.split("").reverse().join(""));
      await handleRazorpayWebhook(forged.req, forged.res);

      expect(forged.out().statusCode).toBe(401);
      const order = docs.get("orders/order_race_1")!.data;
      expect(order.paymentStatus).toBe("pending");
      expect(order.status).toBeUndefined();
    } finally {
      config.mock.paymentGateway = prevGate;
      (config.razorpay as any).webhookSecret = prevSecret;
    }
  });
});


describe("cycle 9c: provider-confirmed capture is terminal", () => {
  let prevPg: boolean;
  beforeEach(() => {
    prevPg = config.mock.paymentGateway;
    config.mock.paymentGateway = true;
  });
  afterEach(() => { config.mock.paymentGateway = prevPg; });
  const capturedPayloadNow = (eventId: string) => ({
    id: eventId,
    event: "payment.captured",
    created_at: Math.floor(Date.now() / 1000),
    payload: { payment: { entity: {
      id: "pay_c9c", amount: 21900, currency: "INR", captured: true,
      created_at: Math.floor(Date.now() / 1000) - 30,
      notes: { orderId: "order_c9c", branchId: "branch_surat_01" },
    } } },
  });
  const verify = () => verifyPayment({
    orderId: "order_c9c", razorpayOrderId: "order_c9c",
    razorpayPaymentId: "pay_c9c", razorpaySignature: "mock_signature_valid",
  });
  const seed = () => {
    control.seed("orders/order_c9c", {
      id: "order_c9c", branchId: "branch_surat_01",
      status: { code: "PLACED" }, paymentStatus: "pending", payment: { status: "pending" },
      pricing: { grandTotal: 219, split: { branchTransferPaise: 21900 } },
    });
    control.seed("payment_intents/intent_order_c9c", {
      orderId: "order_c9c", razorpayOrderId: "order_c9c", amountPaise: 21900,
      branchId: "branch_surat_01", createdAtMs: Date.now(), expiresAtMs: Date.now() + 60000,
    });
  };

  it("webhook then verify: verify never downgrades the resolved capture", async () => {
    seed();
    const call = mockReqRes(capturedPayloadNow("evt_c9c_1"));
    await handleRazorpayWebhook(call.req, call.res);
    const first = docs.get("orders/order_c9c")!.data;
    expect(first.settlementCaptureState).toBe("confirmed");
    expect(first.settlementCaptureUnresolved).toBe(false);
    const stamp = first.settlementEffectiveAtMs;
    await verify();
    const after = docs.get("orders/order_c9c")!.data;
    expect(after.settlementEffectiveAtMs).toBe(stamp);
    expect(after.settlementCaptureState).toBe("confirmed");
    expect(after.settlementCaptureUnresolved).toBe(false);
  });

  it("verify then webhook: the provider event resolves the pending capture", async () => {
    seed();
    await verify();
    const pending = docs.get("orders/order_c9c")!.data;
    expect(pending.settlementCaptureUnresolved).toBe(true);
    const call = mockReqRes(capturedPayloadNow("evt_c9c_2"));
    await handleRazorpayWebhook(call.req, call.res);
    const after = docs.get("orders/order_c9c")!.data;
    expect(after.settlementCaptureState).toBe("confirmed");
    expect(after.settlementCaptureUnresolved).toBe(false);
    expect(typeof after.settlementEffectiveAtMs).toBe("number");
  });

  it("a confirmed stamp survives a later verify that still performs confirmation", async () => {
    seed();
    const stamp = Math.floor(Date.now() / 1000) * 1000;
    control.seed("orders/order_c9c", {
      settlementEffectiveAtMs: stamp,
      settlementCaptureState: "confirmed",
      settlementCaptureUnresolved: false,
    }, true);
    await verify();
    const after = docs.get("orders/order_c9c")!.data;
    expect(after.settlementEffectiveAtMs).toBe(stamp);
    expect(after.settlementCaptureState).toBe("confirmed");
    expect(after.settlementCaptureUnresolved).toBe(false);
  });

  const orderPaidPayload = (eventId: string) => ({
    id: eventId,
    event: "order.paid",
    created_at: Math.floor(Date.now() / 1000),
    payload: { order: { entity: {
      id: "order_c9c", amount: 21900, currency: "INR",
      payments: ["pay_c9c"],
      notes: { orderId: "order_c9c", branchId: "branch_surat_01" },
    } } },
  });

  it("payment.captured then order.paid stays confirmed and resolved", async () => {
    seed();
    const captured = mockReqRes(capturedPayloadNow("evt_c9c_cap_first"));
    await handleRazorpayWebhook(captured.req, captured.res);
    const paid = mockReqRes(orderPaidPayload("evt_c9c_paid_second"));
    await handleRazorpayWebhook(paid.req, paid.res);
    const order = docs.get("orders/order_c9c")!.data;
    expect(order.settlementCaptureState).toBe("confirmed");
    expect(order.settlementCaptureUnresolved).toBe(false);
  });

  it("order.paid then payment.captured ends confirmed and resolved", async () => {
    seed();
    const paid = mockReqRes(orderPaidPayload("evt_c9c_paid_first"));
    await handleRazorpayWebhook(paid.req, paid.res);
    const captured = mockReqRes(capturedPayloadNow("evt_c9c_cap_second"));
    await handleRazorpayWebhook(captured.req, captured.res);
    const order = docs.get("orders/order_c9c")!.data;
    expect(order.settlementCaptureState).toBe("confirmed");
    expect(order.settlementCaptureUnresolved).toBe(false);
  });

  it("replays of both channels keep the confirmed capture", async () => {
    seed();
    const one = mockReqRes(capturedPayloadNow("evt_c9c_3"));
    await handleRazorpayWebhook(one.req, one.res);
    const two = mockReqRes(capturedPayloadNow("evt_c9c_4"));
    await handleRazorpayWebhook(two.req, two.res);
    await verify();
    const after = docs.get("orders/order_c9c")!.data;
    expect(after.settlementCaptureState).toBe("confirmed");
    expect(after.settlementCaptureUnresolved).toBe(false);
  });

  /**
   * FINDING (HIGH) — `already_confirmed` must commit the coupon.
   *
   * The first confirmation writes CONFIRMED and can die before the coupon
   * commit. Every redelivery then answers `already_confirmed` from the capture
   * gate, so a commit gated on `fulfillable` alone NEVER ran: the money had
   * moved, usage was never counted, and `totalCap` could oversell the last slot.
   * Delivery is deliberately done TWICE to prove the fix commits once and only
   * once (the commit is idempotent; the redelivery must not inflate `committed`).
   */
  it("commits the coupon on an already_confirmed redelivery, exactly once", async () => {
    const orderId = "order_f1_coupon";
    const gatewayOrderId = "rzp_order_f1_coupon";
    const code = "SAVE10";
    const slotId = orderId; // couponRedemptionId(): safe ids keep their own key
    const expiresAtMs = Date.now() + 600_000;

    control.seed(`orders/${orderId}`, {
      id: orderId,
      branchId: "branch_surat_01",
      customerId: "cust_f1",
      // The intent that reserved the slot, and the coupon marker the commit
      // branch keys on.
      couponIntentId: "intent_f1",
      couponCode: code,
      pricing: { grandTotal: 225, split: {} },
      paymentStatus: "completed",
      status: { code: "CONFIRMED", label: "Order confirmed", kind: "upcoming", terminal: false },
      deliveryOtpHash: "F1_HASH",
    });
    control.seed(`coupon_redemptions/${slotId}`, {
      code,
      orderId,
      customerId: "cust_f1",
      branchId: "branch_surat_01",
      discount: 25,
      status: "reserved",
      paymentIntentId: "intent_f1",
      gatewayOrderId,
      version: 1,
      reservedAtMs: Date.now(),
      expiresAtMs,
    });
    control.seed(`coupon_gateway_bindings/${gatewayOrderId}`, {
      orderId,
      slotId,
      gatewayOrderId,
      version: 1,
      code,
      customerId: "cust_f1",
    });
    control.seed(`coupon_stats/${code}`, {
      code,
      committed: 0,
      reservations: { [slotId]: { expiresAtMs, held: true } },
    });

    const payload = (eventId: string) => ({
      id: eventId,
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: "pay_f1_coupon",
            amount: 22500,
            currency: "INR",
            order_id: gatewayOrderId,
            notes: { orderId, branchId: "branch_surat_01" },
          },
        },
      },
    });

    for (const eventId of ["evt_f1_first", "evt_f1_redelivery"]) {
      const call = mockReqRes(payload(eventId));
      await handleRazorpayWebhook(call.req, call.res);
      expect(call.out().statusCode).toBe(200);
    }

    expect(docs.get(`coupon_redemptions/${slotId}`)!.data.status).toBe("committed");
    expect(
      docs.get(`coupon_stats/${code}`)!.data.committed,
      "an already_confirmed redelivery must commit the slot exactly once"
    ).toBe(1);
    expect(docs.get(`coupon_obligations/${slotId}`)!.data.status).toBe("settled");
    // The confirmation itself was never re-written by the redelivery.
    expect(docs.get(`orders/${orderId}`)!.data.deliveryOtpHash).toBe("F1_HASH");
  });
});
