import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as crypto from "node:crypto";

/**
 * P1: the capture-claim correction read `payment_captures` with tx.get AFTER
 * tx.set(orderRef) — Firestore rejects read-after-write, so the correction
 * delivery 500'd forever and its late-capture settlement never ran.
 * P2: the refund.processed( failed ) park doc reported status "released" for
 * order_not_found / unknown_order outcomes where nothing was released.
 *
 * Harness: strict read-before-write transaction model (mirrors
 * payments.c11.refund-failed-release.test.ts) — a read-after-write throws.
 */
const { mockDb, docs, control } = vi.hoisted(() => {
  process.env.OTP_HMAC_SECRET = "test_otp_capture_correction_park";

  const docs = new Map<string, any>();
  const control = {
    readAfterWriteViolations: 0,
    snapshots: [] as any[],
    notifications: [] as any[],
  };

  const isPlain = (v: any) => !!v && typeof v === "object" && !Array.isArray(v);
  const isDelete = (v: any) => isPlain(v) && v.__fakeDelete === true;

  const mergeInto = (target: any, patch: any): any => {
    const out: any = isPlain(target) ? { ...target } : {};
    for (const [key, value] of Object.entries(patch)) {
      if (isDelete(value)) {
        delete out[key];
        continue;
      }
      if (isPlain(value)) {
        out[key] = mergeInto(out[key], value);
        continue;
      }
      out[key] = value;
    }
    return out;
  };

  const clone = (v: any) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

  const applyWrite = (path: string, data: any, merge?: boolean) => {
    const base = merge ? docs.get(path) : undefined;
    docs.set(path, clone(mergeInto(base, data)));
  };

  const nested = (doc: any, path: string) =>
    path.split(".").reduce((o: any, k) => (o == null ? undefined : o[k]), doc);

  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: async () => {
        const exists = docs.has(path);
        const captured = exists ? clone(docs.get(path)) : undefined;
        return { exists, data: () => clone(captured), ref: docRef(col, id) };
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
      delete: async () => void docs.delete(path),
    };
  };

  const collectionMock = (colName: string) => {
    const filters: Array<{ field: string; value: any }> = [];
    let limitN: number | null = null;
    const q: any = {
      where: (field: any, _op: string, value: any) => {
        filters.push({ field: typeof field === "string" ? field : String(field?._fieldPath?.[0] ?? field), value });
        return q;
      },
      limit: (n: number) => {
        limitN = n;
        return q;
      },
      orderBy: () => q,
      get: async () => {
        const found = [...docs.entries()]
          .filter(([p]) => p.startsWith(`${colName}/`))
          .filter(([, d]) => filters.every((f) => nested(d, f.field) === f.value))
          .map(([p]) => {
            const id = p.slice(colName.length + 1);
            const captured = clone(docs.get(p));
            return { id, ref: docRef(colName, id), exists: true, data: () => clone(captured) };
          });
        const page = limitN === null ? found : found.slice(0, limitN);
        return { empty: page.length === 0, size: page.length, docs: page };
      },
      doc: (docId?: string) =>
        docRef(colName, docId || `auto_${Math.random().toString(36).slice(2, 8)}`),
    };
    return q;
  };

  const runTransaction = async (fn: (tx: any) => any): Promise<any> => {
    const writes: Array<{ path: string; data: any; merge?: boolean }> = [];
    const tx = {
      get: async (ref: any) => {
        if (writes.length > 0) {
          control.readAfterWriteViolations += 1;
          const err: any = new Error(
            "FAILED_PRECONDITION: Firestore transactions require all reads to be " +
              "executed before all writes"
          );
          err.code = 9;
          throw err;
        }
        const stored = docs.has(ref.path) ? clone(docs.get(ref.path)) : undefined;
        return { exists: stored !== undefined, data: () => clone(stored), ref };
      },
      set: (ref: any, data: any, opts?: any) =>
        void writes.push({ path: ref.path, data, merge: !!opts?.merge }),
      update: (ref: any, data: any) => void writes.push({ path: ref.path, data, merge: true }),
    };
    const result = await fn(tx);
    for (const w of writes) applyWrite(w.path, w.data, w.merge);
    return result;
  };

  const mockDb: any = { collection: collectionMock, runTransaction };
  return { mockDb, docs, control };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_SERVER_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
    delete: () => ({ __fakeDelete: true }),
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

vi.mock("../src/core/errors", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/core/errors")>()),
  captureErrorSnapshot: vi.fn(async (snapshot: any) => {
    control.snapshots.push(snapshot);
    return "mock_snapshot";
  }),
}));

vi.mock("../src/modules/tickets/supportNotifications", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/modules/tickets/supportNotifications")>()),
  dispatchCustomerAccountNotification: vi.fn(async (request: any) => {
    control.notifications.push(request);
    return { outcome: "unknown", detail: "no_provider_ack" };
  }),
}));

import { handleRazorpayWebhook } from "../src/modules/payments/webhookHandler";
import { config } from "../src/config/env";

const WEBHOOK_SECRET = "whsec_capture_correction_park";

function deliver(payload: any) {
  const rawBody = JSON.stringify(payload);
  const signature = crypto.createHmac("sha256", WEBHOOK_SECRET).update(rawBody).digest("hex");
  const req: any = {
    headers: { "x-razorpay-event-id": payload.id, "x-razorpay-signature": signature },
    rawBody: Buffer.from(rawBody, "utf8"),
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
  return handleRazorpayWebhook(req, res).then(() => ({ statusCode, body }));
}

let prevMock = true;
let prevSecret = "";

beforeEach(() => {
  docs.clear();
  control.readAfterWriteViolations = 0;
  control.snapshots = [];
  control.notifications = [];
  prevMock = config.mock.paymentGateway;
  prevSecret = config.razorpay.webhookSecret;
  config.mock.paymentGateway = false;
  config.razorpay.webhookSecret = WEBHOOK_SECRET;
});

afterEach(() => {
  config.mock.paymentGateway = prevMock;
  config.razorpay.webhookSecret = prevSecret;
});

describe("P1: overstated-capture correction reads the claim before writing the order", () => {
  it("corrects order + claim amounts on a later-state order without a read-after-write 500", async () => {
    docs.set("orders/ord_corr", {
      id: "ord_corr",
      branchId: "branch_1",
      customerId: "cust_1",
      status: { code: "PREPARING", label: "Preparing", kind: "inProgress", terminal: false },
      paymentStatus: "completed",
      payment: {
        status: "completed",
        razorpayPaymentId: "pay_corr1",
        capturedAmountPaise: 60000,
      },
      pricing: { grandTotal: 500 },
    });
    docs.set("payment_captures/pay_corr1", {
      razorpayPaymentId: "pay_corr1",
      orderId: "ord_corr",
      amountPaise: 60000,
    });

    const out = await deliver({
      id: "evt_corr1",
      event: "payment.captured",
      created_at: Math.floor(Date.now() / 1000),
      payload: {
        payment: {
          entity: {
            id: "pay_corr1",
            order_id: "order_RzCorr1",
            amount: 50000,
            currency: "INR",
            status: "captured",
            created_at: Math.floor(Date.now() / 1000) - 60,
            notes: { orderId: "ord_corr", branchId: "branch_1" },
          },
        },
      },
    });

    expect(control.readAfterWriteViolations).toBe(0);
    expect(out.statusCode).toBe(200);
    const order = docs.get("orders/ord_corr");
    expect(order.payment.capturedAmountPaise).toBe(50000);
    expect(order.status.code).toBe("PREPARING");
    expect(docs.get("payment_captures/pay_corr1").amountPaise).toBe(50000);
  });
});

describe("P2: refund.processed(failed) park status maps only actual releases to released", () => {
  const processedFailedPayload = (eventId: string, refundId: string, paymentId: string, notes: any = {}) => ({
    id: eventId,
    event: "refund.processed",
    created_at: Math.floor(Date.now() / 1000),
    payload: {
      refund: {
        entity: {
          id: refundId,
          payment_id: paymentId,
          amount: 10000,
          currency: "INR",
          status: "failed",
          notes,
        },
      },
    },
  });

  it("order_not_found parks as needs_review, not released", async () => {
    const out = await deliver(processedFailedPayload("evt_pd_ghost", "rfnd_ghost", "pay_ghost"));

    expect(out.statusCode).toBe(200);
    const park = docs.get("unmatched_payments/ump_refund_evt_pd_ghost");
    expect(park).toMatchObject({
      status: "needs_review",
      reason: "refund_processed_failed_status",
    });
  });

  it("unknown_order (ambiguous payment match) parks as needs_review, not released", async () => {
    for (const orderId of ["ord_amb_a", "ord_amb_b"]) {
      docs.set(`orders/${orderId}`, {
        id: orderId,
        payment: { razorpayPaymentId: "pay_amb" },
      });
    }

    const out = await deliver(processedFailedPayload("evt_pd_amb", "rfnd_amb", "pay_amb"));

    expect(out.statusCode).toBe(200);
    const park = docs.get("unmatched_payments/ump_refund_evt_pd_amb");
    expect(park).toMatchObject({
      status: "needs_review",
      reason: "refund_processed_failed_status",
    });
  });

  it("an actual release still parks as released and clears the reservation", async () => {
    docs.set("orders/ord_rel", {
      id: "ord_rel",
      branchId: "branch_1",
      customerId: "cust_1",
      paymentStatus: "completed",
      payment: {
        status: "completed",
        razorpayPaymentId: "pay_rel",
        capturedAmountPaise: 50000,
        refundStatus: "pending",
      },
      pricing: { grandTotal: 500 },
      refundStatus: "refund_pending",
      refundPendingGatewayId: "rfnd_rel",
      refundPendingSince: 1_700_000_000_000,
      refundedTotalPaise: 10000,
      refundLedger: { rfnd_rel: 10000 },
      settlementProcessedRefunds: {},
    });

    const out = await deliver(
      processedFailedPayload("evt_pd_rel", "rfnd_rel", "pay_rel", { orderId: "ord_rel" })
    );

    expect(out.statusCode).toBe(200);
    const park = docs.get("unmatched_payments/ump_refund_evt_pd_rel");
    expect(park).toMatchObject({
      status: "released",
      reason: "refund_processed_failed_status_released",
    });
    expect(docs.get("orders/ord_rel").refundLedger?.rfnd_rel).toBeUndefined();
  });
});
