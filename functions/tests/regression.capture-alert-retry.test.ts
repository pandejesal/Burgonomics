import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * REGRESSION: alert-send failure must never suppress the next alert.
 *
 *  1. Settlement-capture recovery (`settlementCaptureRecovery`): the alert is
 *     sent FIRST and `lastAlertedAtMs` is stamped only on success. A failed
 *     send leaves the issue unstamped (or restores the pre-send stamp), so the
 *     NEXT sweep is due immediately instead of being silenced for the 24h TTL.
 *  2. Capture-fulfilment recovery (`captureRecovery`): an ops alert in state
 *     `sending` is potentially delivered (staff may already hold it), so when
 *     the order recovers it must get the `recovered_*` follow-up — never be
 *     superseded into silence.
 *
 * Doubles follow `payments.stuck-decision.test.ts` (in-memory Firestore with
 * transactional read/write sets, mocked Razorpay client + alert transport);
 * only Firestore, the provider fetch and `captureErrorSnapshot` are faked.
 */
const { mockDb, docs, writeLog, control, snapshots } = vi.hoisted(() => {
  process.env.OTP_HMAC_SECRET = "test_otp_capture_alert_retry";

  const docs = new Map<string, any>();
  const writeLog: Array<{ path: string; data: any; merge?: boolean }> = [];
  const snapshots: any[] = [];
  const DELETE = "__field_delete__";
  const control: any = {
    refundPosts: [] as any[],
    /** While true, every alert send rejects (no channel / transport down). */
    alertFails: false,
    /** Provider payment truth by payment id, for the settlement sweep fetch. */
    gateway: {} as Record<string, any>,
    /** Orders whose next `completeRecoveredCapture` should succeed. */
    confirmSucceedsOnce: new Set<string>(),
  };

  const clone = (v: any) => JSON.parse(JSON.stringify(v));
  const stripDeletes = (value: any): any => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    const out: any = { ...value };
    for (const key of Object.keys(out)) {
      if (out[key] === DELETE) delete out[key];
      else out[key] = stripDeletes(out[key]);
    }
    return out;
  };
  const mergeMaps = (base: any, patch: any): any => {
    const out = { ...base };
    for (const [k, v] of Object.entries(patch)) {
      if (v === DELETE) delete out[k];
      else if (v && typeof v === "object" && !Array.isArray(v) && out[k] && typeof out[k] === "object") {
        out[k] = mergeMaps(out[k], v);
      } else {
        out[k] = v && typeof v === "object" ? clone(v) : v;
      }
    }
    return out;
  };
  const applyWrite = (path: string, data: any, merge?: boolean) => {
    docs.set(path, clone(merge ? mergeMaps(docs.get(path) || {}, data) : stripDeletes(data)));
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
  const scalar = (v: any) => (v instanceof Date ? v.getTime() : v?.toMillis?.() ?? v);

  const collectionMock = (colName: string) => {
    const filters: Array<{ field: string; value: any }> = [];
    let limitN: number | null = null;
    let afterId: string | null = null;
    let sortField: string | null = null;
    const q: any = {
      where: (field: string, _op: string, value: any) => {
        filters.push({ field, value });
        return q;
      },
      orderBy: (field: any) => {
        sortField =
          typeof field === "string" ? field : field?.segments?.[0] ?? null;
        return q;
      },
      startAfter: (cursor: any) => {
        afterId = String(
          typeof cursor === "string" ? cursor : cursor?.id ?? cursor?.ref?.path?.split("/").pop() ?? ""
        );
        return q;
      },
      limit: (n: number) => {
        limitN = typeof n === "number" && Number.isFinite(n) ? Math.max(0, Math.floor(n)) : null;
        return q;
      },
      offset: (_n: number) => q,
      get: async () => {
        const all = [...docs.entries()]
          .filter(([p]) => p.startsWith(`${colName}/`))
          .filter(([, d]) => filters.every((f) => getByPath(d, f.field) === f.value))
          .sort(([a, da], [b, db]) => {
            if (sortField && sortField !== "__name__") {
              const va = scalar(getByPath(da, sortField));
              const vb = scalar(getByPath(db, sortField));
              if (va < vb) return -1;
              if (va > vb) return 1;
            }
            return a < b ? -1 : a > b ? 1 : 0;
          })
          .map(([p, d]) => {
            const id = p.slice(colName.length + 1);
            return { id, ref: docRef(colName, id), data: () => clone(d) };
          });
        const after = afterId === null || afterId === "" ? all : all.filter((d) => d.id > afterId!);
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
        const writes: Array<{ path: string; data?: any; merge?: boolean; remove?: boolean }> = [];
        const tx = {
          get: async (ref: any) => {
            if (!ref?.path) {
              return { exists: false, data: () => undefined, ref, docs: [] };
            }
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
          create: (ref: any, data: any) => void writes.push({ path: ref.path, data, merge: false }),
          delete: (ref: any) => void writes.push({ path: ref.path, remove: true }),
        };
        const result = await fn(tx);
        if ([...reads.entries()].some(([p, v]) => JSON.stringify(docs.get(p) ?? null) !== v)) continue;
        for (const w of writes) {
          if (w.remove) docs.delete(w.path);
          else applyWrite(w.path, w.data, w.merge);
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
  const DELETE = "__field_delete__";
  const FieldValue = {
    serverTimestamp: () => "MOCK_TS",
    increment: (n: number) => n,
    arrayUnion: (i: any) => [i],
    delete: () => DELETE,
  };
  class FieldPath {
    segments: string[];
    constructor(...segments: string[]) {
      this.segments = segments;
    }
    static documentId() {
      return new FieldPath("__name__");
    }
  }
  const f: any = vi.fn(() => mockDb);
  f.FieldValue = FieldValue;
  f.FieldPath = FieldPath;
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
  getRazorpayKeyId: () => "rzp_test_alert_retry",
}));

// Alert transport seam: records every attempt (and its deterministic snapshot
// id) and rejects while `control.alertFails` is set — the "no channel" case.
vi.mock("../src/core/errors", async (io) => ({
  ...(await io<any>()),
  captureErrorSnapshot: vi.fn(async (snapshot: any, opts?: any) => {
    const delivered = !control.alertFails;
    snapshots.push({ ...snapshot, __snapshotId: opts?.snapshotId ?? null, __delivered: delivered });
    if (!delivered) {
      const err: any = new Error("No alert channel configured");
      err.code = "ALERT_DELIVERY_FAILED";
      throw err;
    }
    return "snap_1";
  }),
}));

// Confirmation seam (same pattern as payments.stuck-decision.test.ts): real
// recovery decides, only the final write is faked so a recovery is reproducible.
vi.mock("../src/modules/payments/razorpay.service", async (io) => {
  const actual = await io<any>();
  return {
    ...actual,
    completeRecoveredCapture: vi.fn(async (args: any) => {
      if (control.confirmSucceedsOnce.has(args.orderId)) {
        control.confirmSucceedsOnce.delete(args.orderId);
        docs.set(`orders/${args.orderId}`, {
          ...docs.get(`orders/${args.orderId}`),
          paymentStatus: "completed",
          captureFulfillmentState: "confirmed",
        });
        return true;
      }
      return false;
    }),
  };
});

import {
  __setPaymentsFetchForTests,
  __setRefundPostForTests,
} from "../src/modules/payments/razorpay.service";
import {
  deliverCaptureRecoveryAlert,
  runCaptureRecoverySweep,
} from "../src/modules/payments/settlementCaptureRecovery";
import { recoverStuckCaptureFulfilments } from "../src/modules/payments/captureRecovery";
import { CAPTURE_RECOVERY_AFTER_MS } from "../src/modules/payments/captureFulfillment";
import { config } from "../src/config/env";

const BRANCH = "branch_alert_retry";
const ALERT_TTL_MS = 86_400_000;
const THREE_HOURS_MS = 3 * 3_600_000;

const orderOf = (id: string) => docs.get(`orders/${id}`);
const issueOf = (orderId: string) => docs.get(`settlement_capture_issues/${orderId}`);
const caseOf = (paymentId: string) => docs.get(`unmatched_payments/ump_gate_${paymentId}`);
const alertAttempts = (snapshotId: string) =>
  snapshots.filter((s) => s.__snapshotId === snapshotId);

/** An unresolved Razorpay capture old enough for the settlement sweep (2h). */
function seedSettlementOrder(orderId: string, paymentId: string) {
  const createdAt = Date.now() - THREE_HOURS_MS;
  docs.set(`orders/${orderId}`, {
    id: orderId,
    branchId: BRANCH,
    createdAt,
    paymentChannel: "razorpay",
    paymentStatus: "pending",
    payment: { razorpayPaymentId: paymentId, status: "pending" },
    settlementCaptureState: "unknown",
    settlementCaptureUnresolved: true,
  });
  control.gateway[paymentId] = {
    id: paymentId,
    status: "authorized",
    captured: false,
    created_at: Math.floor(createdAt / 1000),
  };
}

beforeEach(() => {
  for (const key of [...docs.keys()]) docs.delete(key);
  writeLog.length = 0;
  snapshots.length = 0;
  control.refundPosts = [];
  control.alertFails = false;
  control.gateway = {};
  control.confirmSucceedsOnce = new Set<string>();

  config.mock.paymentGateway = false;
  config.mock.petpoojaPos = true;
  docs.set(`branches/${BRANCH}`, { id: BRANCH, isOpen: true, packagingFee: 0, monthlyFee: 0 });
  docs.set("products/p1", { id: "p1", name: "Burger", price: 100, inStock: true });

  __setRefundPostForTests(async (paymentId: string, body: any) => {
    control.refundPosts.push({ paymentId, body });
    return { id: `rfnd_${paymentId}`, payment_id: paymentId, amount: 10000, status: "processed" };
  });
  __setPaymentsFetchForTests(async (paymentId: string) => ({
    id: paymentId,
    order_id: `rzp_${paymentId}`,
    amount: 10000,
    currency: "INR",
    status: "captured",
    amount_refunded: 0,
    notes: {},
  }));
});

afterEach(() => {
  __setRefundPostForTests(null);
  __setPaymentsFetchForTests(null);
});

describe("settlement-capture alert: a failed send does not stamp lastAlertedAtMs", () => {
  it("with no prior stamp, a failed send leaves the key absent (next sweep stays due)", async () => {
    const orderId = "ord_alert_nostamp";
    const paymentId = "pay_alert_nostamp";
    seedSettlementOrder(orderId, paymentId);
    docs.set(`settlement_capture_issues/${orderId}`, {
      orderId,
      paymentId,
      status: "open",
      attempts: 1,
    });
    control.alertFails = true;

    const delivered = await deliverCaptureRecoveryAlert(orderId, `capture-recovery-issue-${orderId}`);

    expect(delivered).toBe(false);
    expect(alertAttempts(`capture-recovery-issue-${orderId}`)).toHaveLength(1);
    expect(issueOf(orderId).status).toBe("open");
    expect("lastAlertedAtMs" in issueOf(orderId)).toBe(false);
    expect(issueOf(orderId).lastAlertedAtMs).toBeUndefined();
  });

  it("with a prior stamp, a failed send restores it instead of re-stamping to now", async () => {
    const orderId = "ord_alert_priorstamp";
    const paymentId = "pay_alert_priorstamp";
    const priorStamp = Date.now() - ALERT_TTL_MS;
    seedSettlementOrder(orderId, paymentId);
    docs.set(`settlement_capture_issues/${orderId}`, {
      orderId,
      paymentId,
      status: "open",
      attempts: 1,
      lastAlertedAtMs: priorStamp,
    });
    control.alertFails = true;

    const delivered = await deliverCaptureRecoveryAlert(orderId, `capture-recovery-issue-${orderId}`);

    expect(delivered).toBe(false);
    // Not re-stamped: the old (already due) value survives untouched, so the
    // very next sweep/webhook retries instead of waiting another full TTL.
    expect(issueOf(orderId).lastAlertedAtMs).toBe(priorStamp);
  });
});

describe("settlement-capture sweep: failure retries next tick, success stamps and gates", () => {
  it("the next sweep retries after a failed send, then a successful send suppresses the reminder", async () => {
    const orderId = "ord_alert_sweep";
    const paymentId = "pay_alert_sweep";
    const snapshotId = `capture-recovery-issue-${orderId}`;
    seedSettlementOrder(orderId, paymentId);

    // Tick 1: transport down. The issue is opened but NOT stamped.
    control.alertFails = true;
    await runCaptureRecoverySweep();
    expect(alertAttempts(snapshotId)).toHaveLength(1);
    expect(alertAttempts(snapshotId)[0].__delivered).toBe(false);
    expect(issueOf(orderId)).toMatchObject({ status: "open", orderId, paymentId, attempts: 1 });
    expect("lastAlertedAtMs" in issueOf(orderId)).toBe(false);

    // Tick 2 (immediately after): still due — the failed send stamped nothing,
    // so the retry is not suppressed for the TTL. Channel back: now it stamps.
    control.alertFails = false;
    const beforeSecondTick = Date.now();
    await runCaptureRecoverySweep();
    expect(alertAttempts(snapshotId)).toHaveLength(2);
    expect(alertAttempts(snapshotId)[1].__delivered).toBe(true);
    const stampedAt = issueOf(orderId).lastAlertedAtMs;
    expect(typeof stampedAt).toBe("number");
    expect(stampedAt).toBeGreaterThanOrEqual(beforeSecondTick);

    // Tick 3: within the TTL of a successful send the reminder is gated again.
    await runCaptureRecoverySweep();
    expect(alertAttempts(snapshotId)).toHaveLength(2);
    expect(issueOf(orderId).lastAlertedAtMs).toBe(stampedAt);
  });
});

describe("capture recovery: a `sending` alert still gets the recovered_* follow-up", () => {
  it("recovery queues and sends recovered_confirmed — the case is never superseded", async () => {
    const orderId = "ord_alert_sending";
    const paymentId = `pay_${orderId}`;
    const now = Date.now();

    docs.set(`orders/${orderId}`, {
      id: orderId,
      customerId: "cust_alert_retry",
      userId: "cust_alert_retry",
      branchId: BRANCH,
      orderType: "takeaway",
      items: [{ id: "p1", productId: "p1", name: "Burger", price: 100, quantity: 1 }],
      payment: {
        method: "online",
        status: "completed",
        razorpayPaymentId: paymentId,
        razorpayOrderId: `rzp_${orderId}`,
        capturedAmountPaise: 10000,
      },
      "payment.status": "completed",
      "payment.razorpayPaymentId": paymentId,
      "payment.capturedAmountPaise": 10000,
      pricing: { grandTotal: 100, split: { branchTransferPaise: 10000 } },
      paymentStatus: "completed",
      routeTransferStatus: "not_required",
      status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
      captureFulfillment: {
        state: "fulfillable",
        paymentId,
        atMs: now - CAPTURE_RECOVERY_AFTER_MS - 60_000,
        attempts: 1,
        detail: "p1",
      },
      captureFulfillmentState: "fulfillable",
      captureStall: {
        paymentId,
        gateState: "fulfillable",
        failedAttempts: 13,
        firstFailureAtMs: now - 3_600_000,
        lastFailureAtMs: now,
        escalatedAtMs: now - 60_000,
      },
    });
    // The ops case whose first (stuck-decision) page is still in flight.
    docs.set(`unmatched_payments/ump_gate_${paymentId}`, {
      eventId: `gate_${paymentId}`,
      orderId,
      razorpayPaymentId: paymentId,
      claimedOrderId: orderId,
      amount: null,
      currency: "INR",
      status: "needs_review",
      reason: "capture_decision_stuck",
      gateState: "fulfillable",
      attempts: 13,
      staffAction: "confirm_or_refund_manually",
      receivedAt: "MOCK_TS",
      alertDelivery: {
        state: "sending",
        attempts: 1,
        escalatedAtMs: now - 60_000,
        leaseUntilMs: now + 300_000,
        nextAttemptAtMs: now + 300_000,
        lastError: null,
      },
    });

    control.confirmSucceedsOnce.add(orderId);
    const stats = await recoverStuckCaptureFulfilments();

    expect(stats.confirmed).toBe(1);
    expect(orderOf(orderId).paymentStatus).toBe("completed");
    expect(orderOf(orderId).captureStall).toBeNull();

    // `sending` is potentially delivered, so the follow-up is queued on the
    // same outbox (not superseded) and actually sent.
    const staffCase = caseOf(paymentId);
    expect(staffCase.status).toBe("needs_review");
    expect(staffCase.recovered).toMatchObject({ outcome: "confirmed" });
    expect(staffCase.alertDelivery.state).toBe("delivered");
    expect(staffCase.alertDelivery.state).not.toBe("superseded");
    expect(staffCase.alertDelivery.alertKind).toBe("recovered_confirmed");

    const followUps = alertAttempts(`err_capture_recovered_${orderId}`);
    expect(followUps).toHaveLength(1);
    expect(followUps[0].__delivered).toBe(true);
    expect(followUps[0].severity).toBe("high");
    expect(followUps[0].message).toContain("RECOVERED AUTOMATICALLY");
    expect(followUps[0].message.toLowerCase()).toContain("do not refund");
    // The first page was never re-sent by this tick (its lease was live).
    expect(alertAttempts(`err_capture_stuck_${orderId}`)).toHaveLength(0);
    expect(control.refundPosts).toHaveLength(0);
  });
});
