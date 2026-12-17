import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as crypto from "node:crypto";

/**
 * W1-R6-F3 — a "capture correction" must not skip amount reconciliation.
 *
 * `isCaptureCorrection` is true when a later `payment.captured` for the SAME
 * payment id reports a LOWER amount (or a different `created_at`) than the one
 * recorded on the order. That only says WHERE the number came from — it says
 * nothing about the number matching what the order is owed.
 *
 * The amount-mismatch branch was gated on `!isCaptureCorrection`, so a
 * corrected capture of any lower amount fell straight through to CONFIRM:
 * `storedPaise = 50000` (₹500 order), recorded `capturedAmountPaise = 50000`,
 * event amount `1000` paise (₹10) → recognised as a correction → order marked
 * paid, KOT queued, ₹490 short.
 *
 * Now a correction reconciles exactly like any other capture and parks with the
 * dedicated `confirm_amount_correction_mismatch` reason (never CONFIRM, never
 * a KOT). Harness mirrors `payments.webhook-capture-correction-park.test.ts`
 * (strict read-before-write transactions).
 */
const { mockDb, docs, control } = vi.hoisted(() => {
  process.env.OTP_HMAC_SECRET = "test_r6_correction_mismatch";

  const docs = new Map<string, any>();
  const control = { snapshots: [] as any[], notifications: [] as any[] };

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
    docs.set(path, clone(mergeInto(merge ? docs.get(path) : undefined, data)));
  };

  const nested = (doc: any, path: string) =>
    path.split(".").reduce((o: any, k: any) => (o == null ? undefined : o[k]), doc);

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
          const err: any = new Error("ALREADY_EXISTS");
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
        filters.push({
          field: typeof field === "string" ? field : String(field?._fieldPath?.[0] ?? field),
          value,
        });
        return q;
      },
      limit: (n: number) => {
        limitN = n;
        return q;
      },
      orderBy: () => q,
      startAfter: () => q,
      get: async () => {
        const found = [...docs.entries()]
          .filter(([p]) => p.startsWith(`${colName}/`))
          .filter(([, d]) => filters.every((f) => nested(d, f.field) === f.value))
          .map(([p]) => {
            const id = p.slice(colName.length + 1);
            return { id, ref: docRef(colName, id), exists: true, data: () => clone(docs.get(p)) };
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
          const err: any = new Error(
            "FAILED_PRECONDITION: Firestore transactions require all reads to be executed before all writes."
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

const WEBHOOK_SECRET = "whsec_r6_correction_mismatch";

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

function paidButPendingOrder(id: string, paymentId: string, recordedCapturedPaise: number) {
  docs.set(`orders/${id}`, {
    id,
    branchId: "branch_r6",
    customerId: "cust_r6",
    orderType: "takeaway",
    status: { code: "PENDING", label: "Pending", kind: "pending", terminal: false },
    paymentStatus: "pending",
    payment: { status: "pending", razorpayPaymentId: paymentId, capturedAmountPaise: recordedCapturedPaise },
    pricing: { grandTotal: 500 },
    totals: { grandTotal: 500 },
  });
}

function correctionEvent(eventId: string, orderId: string, paymentId: string, amountPaise: number) {
  return {
    id: eventId,
    event: "payment.captured",
    created_at: Math.floor(Date.now() / 1000),
    payload: {
      payment: {
        entity: {
          id: paymentId,
          order_id: "order_RzR6",
          amount: amountPaise,
          currency: "INR",
          status: "captured",
          created_at: Math.floor(Date.now() / 1000) - 60,
          notes: { orderId, branchId: "branch_r6" },
        },
      },
    },
  };
}

let prevMock = true;
let prevSecret = "";

beforeEach(() => {
  docs.clear();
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

describe("W1-R6-F3 — a correction must match the stored total before CONFIRM", () => {
  it("parks an underpaid correction instead of confirming and queueing a KOT", async () => {
    paidButPendingOrder("ord_r6_short", "pay_r6_short", 50000);

    const out = await deliver(correctionEvent("evt_r6_short", "ord_r6_short", "pay_r6_short", 1000));

    // Money is real: the delivery is acknowledged (no provider retry) …
    expect(out.statusCode).toBe(200);
    // … but the order is NOT confirmed and owes no kitchen ticket.
    const order = docs.get("orders/ord_r6_short");
    expect(order.paymentStatus).toBe("pending");
    expect(order.status.code).toBe("PENDING");
    expect(order.petpoojaStatus).toBeUndefined();
    expect(order.payment?.razorpayPaymentId).toBe("pay_r6_short");
    expect(order.payment?.capturedAmountPaise).toBe(50000);

    // The correction is parked with its OWN reason, not silently reconciled.
    const park = docs.get("unmatched_payments/ump_evt_r6_short");
    expect(park).toMatchObject({
      status: "needs_review",
      reason: "confirm_amount_correction_mismatch",
      captureCorrection: true,
      amount: 10, // 1000 paise
      expectedAmount: 500, // 50000 paise
      claimedOrderId: "ord_r6_short",
    });
    expect(control.snapshots.some((s) => String(s?.message || "").includes("capture correction"))).toBe(
      true
    );
  });

  it("a correction that DOES match the stored total is still reconciled (no regression)", async () => {
    paidButPendingOrder("ord_r6_exact", "pay_r6_exact", 60000);

    const out = await deliver(correctionEvent("evt_r6_exact", "ord_r6_exact", "pay_r6_exact", 50000));

    expect(out.statusCode).toBe(200);
    expect(docs.get("unmatched_payments/ump_evt_r6_exact")).toBeUndefined();
    // The correction rewrote the recorded capture (60000 → 50000) and the
    // confirmed order carries the corrected amount, exactly as before.
    const order = docs.get("orders/ord_r6_exact");
    expect(order.payment?.capturedAmountPaise).toBe(50000);
    expect(order.paymentStatus).toBe("completed");
  });
});
