import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * W8-R6-F3 (P3) — a FAILED POS-stamp must be visible, and reported once.
 *
 * `stampRecoveredConfirmation` re-reads the order inside a transaction and
 * writes `captureFulfillmentState: "confirmed"` plus the guarded POS queue
 * stamp. On a transaction fault it wrote NOTHING and only logged a warning,
 * while `completeRecoveredCapture` still answered `true`: the sweep counted the
 * row as recovered, cleared its case/stall, and re-scanned it for ever with no
 * durable marker that the POS stamp was ever missed.
 *
 * The helper now returns `"stamped" | "failed"`. The caller keeps returning
 * `true` (the order IS confirmed; the money decision is final) but emits ONE
 * deterministic, deduped `medium` snapshot `err_capture_stamp_<orderId>`, so a
 * persistent fault is visible without one document per tick.
 */
const { mockDb, docs, writeLog, control, snapshots, couponCalls } = vi.hoisted(() => {
  process.env.OTP_HMAC_SECRET = "test_otp_capture_stamp_fault";

  const docs = new Map<string, any>();
  const writeLog: Array<{ path: string; data: any; merge?: boolean }> = [];
  const snapshots = new Map<string, any>();
  const couponCalls: any[] = [];
  const control: any = {
    /** Make the next (and every) transaction throw, like a contended/aborted tx. */
    transactionFault: false,
    withoutTransaction: false,
  };

  const clone = (v: any) => JSON.parse(JSON.stringify(v));
  const mergeMaps = (base: any, patch: any): any => {
    const out = { ...base };
    for (const [k, v] of Object.entries(patch)) {
      out[k] =
        v && typeof v === "object" && !Array.isArray(v) ? mergeMaps(base?.[k] || {}, v) : v;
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

  const collectionMock = (colName: string) => {
    const q: any = {
      where: () => q,
      orderBy: () => q,
      startAfter: () => q,
      limit: () => q,
      get: async () => ({ empty: true, size: 0, docs: [] }),
      doc: (docId?: string) =>
        docRef(colName, docId || `auto_${Math.random().toString(36).slice(2, 8)}`),
    };
    return q;
  };

  const runTransaction = async (fn: (tx: any) => any): Promise<any> => {
    if (control.transactionFault) {
      const err: any = new Error("ABORTED: too much contention");
      err.code = 10;
      throw err;
    }
    const writes: Array<{ path: string; data: any; merge?: boolean }> = [];
    const result = await fn({
      get: async (ref: any) => ({
        exists: docs.has(ref.path),
        data: () => (docs.has(ref.path) ? clone(docs.get(ref.path)) : undefined),
        ref,
      }),
      set: (ref: any, data: any, opts?: any) =>
        void writes.push({ path: ref.path, data, merge: !!opts?.merge }),
      update: (ref: any, data: any) => void writes.push({ path: ref.path, data, merge: true }),
    });
    for (const w of writes) applyWrite(w.path, w.data, w.merge);
    return result;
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

vi.mock("../src/modules/petpooja", () => ({
  pushOrderToPetpooja: vi.fn(async () => false),
  queueOrderForPetpoojaRetry: vi.fn(async () => false),
}));

vi.mock("../src/modules/coupons/couponAuthority", () => ({
  couponRedemptionId: (orderId: string) => `cr_${orderId}`,
  commitCouponRedemption: vi.fn(async () => "none"),
  commitCouponForFulfilledCapture: vi.fn(async (orderId: string, gateway: any) => {
    couponCalls.push({ kind: "commit", orderId, gateway });
    return "none";
  }),
  isCouponRefusal: vi.fn(() => false),
  releaseCouponRedemption: vi.fn(async () => "none"),
  reserveCouponInTx: vi.fn(() => undefined),
  settleCouponOnTerminalRefund: vi.fn(async (orderId: string, intent: any) => {
    couponCalls.push({ kind: "settle", orderId, intent });
    return "none";
  }),
}));

vi.mock("../src/core/errors", async (io) => {
  const actual = await io<any>();
  return {
    ...actual,
    captureErrorSnapshot: vi.fn(async (snapshot: any, opts?: any) => {
      // Mirrors the real writer: an explicit id is the document id, so the same
      // fault on a later tick updates ONE document instead of minting another.
      const id = opts?.snapshotId ?? `err_random_${snapshots.size}`;
      snapshots.set(id, { ...snapshot, __snapshotId: opts?.snapshotId ?? null });
      return id;
    }),
  };
});

import { completeRecoveredCapture } from "../src/modules/payments/razorpay.service";

const BRANCH = "branch_stamp_fault";
const ITEMS = [{ id: "p1", productId: "p1", name: "Burger", price: 100, quantity: 1 }];
const orderPath = (id: string) => `orders/${id}`;
const orderOf = (id: string) => docs.get(orderPath(id));

/** A paid order already CONFIRMED whose mirror still says `fulfillable`. */
function seedAlreadyConfirmed(orderId: string) {
  const paymentId = `pay_${orderId}`;
  docs.set(orderPath(orderId), {
    id: orderId,
    customerId: "cust_stamp",
    userId: "cust_stamp",
    branchId: BRANCH,
    orderType: "takeaway",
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
    status: { code: "CONFIRMED", label: "Confirmed", kind: "upcoming", terminal: false },
    captureFulfillment: { state: "fulfillable", paymentId, atMs: Date.now() - 600_000, attempts: 1 },
    captureFulfillmentState: "fulfillable",
  });
  return paymentId;
}

beforeEach(() => {
  for (const key of [...docs.keys()]) docs.delete(key);
  writeLog.length = 0;
  snapshots.clear();
  couponCalls.length = 0;
  control.transactionFault = false;
  control.withoutTransaction = false;
});

afterEach(() => {
  control.transactionFault = false;
  control.withoutTransaction = false;
});

describe("completeRecoveredCapture — a failed POS stamp is reported deterministically", () => {
  it("transaction fault: no marker, ONE medium deduped snapshot, confirmation still succeeds", async () => {
    const paymentId = seedAlreadyConfirmed("ord_stamp_fault");
    control.transactionFault = true;

    const first = await completeRecoveredCapture({ orderId: "ord_stamp_fault", razorpayPaymentId: paymentId });

    // The confirmation itself is still reported (money/fulfilment are final)…
    expect(first).toBe(true);
    // …but the stamp never landed: the row stays in the recovery lane.
    const order = orderOf("ord_stamp_fault");
    expect(order.captureFulfillmentState).toBe("fulfillable");
    expect(order.petpoojaStatus).toBeUndefined();
    expect(
      writeLog.filter((w) => w.path === orderPath("ord_stamp_fault")).every(
        (w) => w.data?.captureFulfillmentState !== "confirmed"
      )
    ).toBe(true);

    const snap = snapshots.get("err_capture_stamp_ord_stamp_fault");
    expect(snap).toBeTruthy();
    expect(snap.severity).toBe("medium");
    expect(snap.message).toMatch(/could NOT write its POS/);
    expect(snap.orderId).toBe("ord_stamp_fault");

    // The next tick repeats the same fault: same snapshot IDENTITY, no new doc.
    const second = await completeRecoveredCapture({ orderId: "ord_stamp_fault", razorpayPaymentId: paymentId });
    expect(second).toBe(true);
    expect(snapshots.size).toBe(1);
    expect([...snapshots.keys()]).toEqual(["err_capture_stamp_ord_stamp_fault"]);
    // The attempt count/budget of the order are untouched by the stamp path.
    expect(orderOf("ord_stamp_fault").captureFulfillment.attempts).toBe(1);
  });

  it("no runTransaction: marker lands, same deterministic report (fail closed)", async () => {
    const paymentId = seedAlreadyConfirmed("ord_stamp_no_tx");
    control.withoutTransaction = true;

    const recovered = await completeRecoveredCapture({
      orderId: "ord_stamp_no_tx",
      razorpayPaymentId: paymentId,
    });

    expect(recovered).toBe(true);
    expect(orderOf("ord_stamp_no_tx").captureFulfillmentState).toBe("confirmed");
    expect(orderOf("ord_stamp_no_tx").petpoojaStatus).toBeUndefined();
    expect(snapshots.get("err_capture_stamp_ord_stamp_no_tx")).toMatchObject({
      severity: "medium",
      __snapshotId: "err_capture_stamp_ord_stamp_no_tx",
    });
  });

  it("a healthy stamp emits no snapshot at all", async () => {
    const paymentId = seedAlreadyConfirmed("ord_stamp_ok");

    const recovered = await completeRecoveredCapture({
      orderId: "ord_stamp_ok",
      razorpayPaymentId: paymentId,
    });

    expect(recovered).toBe(true);
    expect(orderOf("ord_stamp_ok")).toMatchObject({
      captureFulfillmentState: "confirmed",
      petpoojaStatus: "pending_retry",
    });
    expect(snapshots.size).toBe(0);
  });
});
