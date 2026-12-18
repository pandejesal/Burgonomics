import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * W7-R6-F2 (P3) — `completeRecoveredCapture`'s ALREADY-CONFIRMED branch must not
 * overwrite a POS park/acceptance/settle with `pending_retry`.
 *
 * The block used to compute `posSyncQueueFields(orderData)` from the PRE-READ
 * snapshot and merge it unconditionally. Anything that committed between that
 * read and this write — a reconciliation park
 * (`reconciliation_required` / `petpoojaAmbiguousProcessing`), a recorded POS
 * acceptance, a terminal settle — was replaced by `pending_retry`, so the retry
 * worker would push a parked row and a dead-letter replay could ring the kitchen
 * twice.
 *
 * The fix re-reads inside `db.runTransaction` and recomputes terminality + the
 * guarded queue fields from THAT read (the same contract as
 * `captureRecovery.retireConfirmedMarker` and `orderPush.ts`), and fails closed
 * (marker only, no queue stamp) without `runTransaction`.
 *
 * The suite pins the interleaving directly: the fake transaction applies a
 * "concurrent commit" to the order on its FIRST fresh read — exactly the commit
 * Firestore's serializable transaction semantics guarantee that read observes
 * after the earlier pre-read.
 */
const { mockDb, docs, writeLog, control, snapshots, couponCalls } = vi.hoisted(() => {
  process.env.OTP_HMAC_SECRET = "test_otp_already_confirmed_fresh_read";

  const docs = new Map<string, any>();
  const writeLog: Array<{ path: string; data: any; merge?: boolean }> = [];
  const snapshots: any[] = [];
  const couponCalls: any[] = [];
  const control: any = {
    /** path -> merge patch applied by the NEXT fresh transaction read. */
    concurrentPatch: new Map<string, any>(),
    /** Simulate a runtime without `db.runTransaction`. */
    withoutTransaction: false,
  };

  const clone = (v: any) => JSON.parse(JSON.stringify(v));
  const mergeMaps = (base: any, patch: any): any => {
    const out = { ...base };
    for (const [k, v] of Object.entries(patch)) {
      out[k] =
        v && typeof v === "object" && !Array.isArray(v)
          ? mergeMaps(base?.[k] || {}, v)
          : v;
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
            return { id, ref: docRef(colName, id), data: () => clone(d) };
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

  const runTransaction = async (fn: (tx: any) => any): Promise<any> => {
    for (let tries = 0; tries <= 8; tries++) {
      const reads = new Map<string, string>();
      const writes: Array<{ path: string; data: any; merge?: boolean }> = [];
      const tx = {
        get: async (ref: any) => {
          // The concurrent commit lands between the pre-read and this fresh
          // read. Serialized Firestore would observe it; so do we. The read-set
          // is recorded AFTER the patch, so no retry is forced.
          const patch = control.concurrentPatch.get(ref.path);
          if (patch) {
            control.concurrentPatch.delete(ref.path);
            applyWrite(ref.path, patch, true);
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

// The POS barrel is not the subject here: the post-confirm push has its own
// suites and must stay network-free.
vi.mock("../src/modules/petpooja", () => ({
  pushOrderToPetpooja: vi.fn(async () => false),
  queueOrderForPetpoojaRetry: vi.fn(async () => false),
}));

// The coupon lane is the OTHER half of the already-confirmed branch and must
// keep running exactly as before (last automatic chance to close the slot).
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
      snapshots.push({ ...snapshot, __snapshotId: opts?.snapshotId ?? null });
      return "snap_1";
    }),
  };
});

import { completeRecoveredCapture } from "../src/modules/payments/razorpay.service";
import { posSyncQueueFields } from "../src/modules/payments/posSyncQueue";

const BRANCH = "branch_already_confirmed";
const ITEMS = [{ id: "p1", productId: "p1", name: "Burger", price: 100, quantity: 1 }];

const orderPath = (id: string) => `orders/${id}`;
const orderOf = (id: string) => docs.get(orderPath(id));
/** The retire write of the already-confirmed branch (marker + queue stamp). */
const confirmedWriteOf = (id: string) =>
  writeLog
    .filter(
      (w) => w.path === orderPath(id) && w.data?.captureFulfillmentState === "confirmed"
    )
    .at(-1);

/**
 * A paid order whose lifecycle is already CONFIRMED but whose mirror still says
 * `fulfillable` — the shape the recovery sweep hands to `completeRecoveredCapture`
 * when a confirmation died before retiring its marker.
 */
function seedAlreadyConfirmed(orderId: string, over: Record<string, any> = {}) {
  const paymentId = `pay_${orderId}`;
  docs.set(orderPath(orderId), {
    id: orderId,
    customerId: "cust_already",
    userId: "cust_already",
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
    captureFulfillment: {
      state: "fulfillable",
      paymentId,
      atMs: Date.now() - 600_000,
      attempts: 1,
    },
    captureFulfillmentState: "fulfillable",
    ...over,
  });
  return paymentId;
}

beforeEach(() => {
  for (const key of [...docs.keys()]) docs.delete(key);
  writeLog.length = 0;
  snapshots.length = 0;
  couponCalls.length = 0;
  control.concurrentPatch.clear();
  control.withoutTransaction = false;
  docs.set(`branches/${BRANCH}`, { id: BRANCH, isOpen: true, packagingFee: 0, monthlyFee: 0 });
  docs.set("products/p1", { id: "p1", name: "Burger", price: 100, inStock: true });
});

afterEach(() => {
  control.concurrentPatch.clear();
  control.withoutTransaction = false;
});

describe("completeRecoveredCapture — already-confirmed branch re-reads before stamping", () => {
  it("preserves a reconciliation park committed between the pre-read and the write", async () => {
    const paymentId = seedAlreadyConfirmed("ord_cf_park");
    // The pre-read snapshot has NO park. The park commits before the fresh read.
    expect(orderOf("ord_cf_park").petpoojaStatus).toBeUndefined();
    control.concurrentPatch.set(orderPath("ord_cf_park"), {
      petpoojaStatus: "reconciliation_required",
      petpoojaSyncStatus: "reconciliation_required",
      petpoojaAmbiguousProcessing: true,
    });

    const recovered = await completeRecoveredCapture({
      orderId: "ord_cf_park",
      razorpayPaymentId: paymentId,
    });

    expect(recovered).toBe(true);
    const order = orderOf("ord_cf_park");
    expect(order).toMatchObject({
      petpoojaStatus: "reconciliation_required",
      petpoojaSyncStatus: "reconciliation_required",
      petpoojaAmbiguousProcessing: true,
      captureFulfillmentState: "confirmed",
    });
    // Nothing may queue a parked row.
    expect(posSyncQueueFields(order)).toEqual({});
    const write = confirmedWriteOf("ord_cf_park");
    expect(write?.merge).toBe(true);
    expect(write?.data?.petpoojaStatus).toBeUndefined();
    expect(write?.data?.petpoojaSyncStatus).toBeUndefined();
    // Coupon behavior is unchanged: the last automatic chance still runs.
    expect(couponCalls).toHaveLength(1);
    expect(couponCalls[0]).toMatchObject({ kind: "commit", orderId: "ord_cf_park" });
  });

  it("preserves a recorded POS acceptance committed before the write", async () => {
    const paymentId = seedAlreadyConfirmed("ord_cf_accept");
    control.concurrentPatch.set(orderPath("ord_cf_accept"), {
      petpoojaOrderId: "pp_accepted_1",
      petpoojaStatus: "synced",
      petpoojaSyncStatus: "synced",
    });

    await completeRecoveredCapture({ orderId: "ord_cf_accept", razorpayPaymentId: paymentId });

    const order = orderOf("ord_cf_accept");
    expect(order).toMatchObject({
      petpoojaOrderId: "pp_accepted_1",
      petpoojaStatus: "synced",
      petpoojaSyncStatus: "synced",
      captureFulfillmentState: "confirmed",
    });
    expect(posSyncQueueFields(order)).toEqual({});
    expect(confirmedWriteOf("ord_cf_accept")?.data.petpoojaStatus).toBeUndefined();
  });

  it("never queues a row that is TERMINAL at the fresh read", async () => {
    const paymentId = seedAlreadyConfirmed("ord_cf_terminal");
    // Cancelled + refund settled between the pre-read and the write.
    control.concurrentPatch.set(orderPath("ord_cf_terminal"), {
      status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
      captureFulfillment: {
        state: "refunded",
        paymentId,
        atMs: Date.now(),
        attempts: 1,
      },
    });

    await completeRecoveredCapture({ orderId: "ord_cf_terminal", razorpayPaymentId: paymentId });

    const order = orderOf("ord_cf_terminal");
    expect(order.captureFulfillmentState).toBe("confirmed");
    expect(order.petpoojaStatus).toBeUndefined();
    expect(order.petpoojaSyncStatus).toBeUndefined();
    expect(confirmedWriteOf("ord_cf_terminal")?.data.petpoojaStatus).toBeUndefined();
    // The coupon lane is deliberately UNCHANGED by this fix: it still decides
    // from the pre-read snapshot (the money path), so it commits here. What the
    // fix guarantees is that the POS queue stamp is never drawn from that stale
    // snapshot.
    expect(couponCalls).toHaveLength(1);
    expect(couponCalls[0]).toMatchObject({ kind: "commit", orderId: "ord_cf_terminal" });
  });

  it("still stamps pending_retry for a bare confirmed order (lane not disabled)", async () => {
    const paymentId = seedAlreadyConfirmed("ord_cf_bare");

    await completeRecoveredCapture({ orderId: "ord_cf_bare", razorpayPaymentId: paymentId });

    const order = orderOf("ord_cf_bare");
    expect(order).toMatchObject({
      captureFulfillmentState: "confirmed",
      petpoojaStatus: "pending_retry",
      petpoojaSyncStatus: "pending_retry",
    });
    expect(confirmedWriteOf("ord_cf_bare")?.data).toMatchObject({
      captureFulfillmentState: "confirmed",
      petpoojaStatus: "pending_retry",
      petpoojaSyncStatus: "pending_retry",
    });
  });

  it("fails closed without runTransaction: marker lands, NO queue stamp, loud snapshot", async () => {
    const paymentId = seedAlreadyConfirmed("ord_cf_no_tx");
    control.withoutTransaction = true;

    await completeRecoveredCapture({ orderId: "ord_cf_no_tx", razorpayPaymentId: paymentId });

    const order = orderOf("ord_cf_no_tx");
    // The idempotent marker still lands so the row leaves the recovery lane…
    expect(order.captureFulfillmentState).toBe("confirmed");
    // …but the queue stamp is never guessed from the stale pre-read.
    expect(order.petpoojaStatus).toBeUndefined();
    expect(order.petpoojaSyncStatus).toBeUndefined();
    const writes = writeLog.filter((w) => w.path === orderPath("ord_cf_no_tx"));
    expect(writes).toHaveLength(1);
    expect(writes[0].data.petpoojaStatus).toBeUndefined();
    expect(writes[0].data.petpoojaSyncStatus).toBeUndefined();
    expect(
      snapshots.some((s) => /no runTransaction support/.test(String(s.message)))
    ).toBe(true);
  });
});
