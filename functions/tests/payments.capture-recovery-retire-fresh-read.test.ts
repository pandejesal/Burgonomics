import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * W5-R6-F1 (P2) — the capture-recovery RETIRE write must not overwrite a POS
 * park or acceptance with `pending_retry`.
 *
 * `retireConfirmedMarker` used to compute `posSyncQueueFields(order)` from the
 * PAGE SNAPSHOT the sweep scanned and merge it unconditionally. Anything that
 * committed between that page read and the merge — a reconciliation park
 * (`reconciliation_required` / `petpoojaAmbiguousProcessing`) or a recorded POS
 * acceptance (`petpoojaOrderId` / `petpoojaAcceptedNoId`) — was silently
 * replaced by `pending_retry`, so the retry worker would push a parked row and
 * a dead-letter replay could ring the kitchen twice.
 *
 * The fix re-reads inside `db.runTransaction` and recomputes the guarded fields
 * from THAT read (exactly like `queueOrderForPetpoojaRetry` in orderPush.ts),
 * and fails closed (marker only, no queue stamp) without `runTransaction`.
 *
 * This suite pins the interleaving directly: the fake transaction applies a
 * "concurrent commit" to the order on its FIRST fresh read, which is precisely
 * the commit Firestore's serializable transaction semantics guarantee the
 * transaction observes after the sweep's earlier page read.
 */
const { mockDb, docs, writeLog, control, snapshots, pushCalls } = vi.hoisted(() => {
  process.env.OTP_HMAC_SECRET = "test_otp_retire_fresh_read";

  const docs = new Map<string, any>();
  const writeLog: Array<{ path: string; data: any; merge?: boolean }> = [];
  const snapshots: any[] = [];
  const pushCalls: string[] = [];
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
          // A concurrent commit lands between the sweep's page read and this
          // fresh read. Firestore's transaction would observe it; so do we —
          // the read-set is recorded AFTER the patch, so no retry is forced.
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

  return { mockDb, docs, writeLog, control, snapshots, pushCalls };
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

// The post-confirm inline push is NOT the subject here (it has its own suites);
// a spy keeps the sweep hermetic while proving the retirement lane still
// attempts it. The push itself re-reads and refuses parked/accepted rows.
vi.mock("../src/modules/payments/razorpay.service", () => ({
  pushConfirmedOrderToPos: vi.fn(async (orderId: string) => {
    pushCalls.push(orderId);
  }),
}));

// Coupon settlement is unrelated to the queue stamp; keep it inert.
vi.mock("../src/modules/coupons/couponAuthority", () => ({
  commitCouponForFulfilledCapture: vi.fn(async () => "none"),
  settleCouponOnTerminalRefund: vi.fn(async () => "none"),
  flagCouponConflictForRecoveredCapture: vi.fn(async () => "none"),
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

import { recoverStuckCaptureFulfilments } from "../src/modules/payments/captureRecovery";
import { posSyncQueueFields } from "../src/modules/payments/posSyncQueue";
import { CAPTURE_RECOVERY_AFTER_MS } from "../src/modules/payments/captureFulfillment";

const BRANCH = "branch_retire";
const ITEMS = [{ id: "p1", productId: "p1", name: "Burger", price: 100, quantity: 1 }];

const orderPath = (id: string) => `orders/${id}`;
const orderOf = (id: string) => docs.get(orderPath(id));
/**
 * The RETIRE write for an order (the merge that carries the scan-lane marker).
 * The log also holds the simulated concurrent commit applied by the fresh read,
 * so the marker is what identifies the write under test.
 */
const retireWriteOf = (id: string) =>
  writeLog.filter(
    (w) => w.path === orderPath(id) && w.data?.captureFulfillmentState === "confirmed"
  ).at(-1);

/**
 * A paid, CONFIRMED order still sitting in the `fulfillable` scan lane — the
 * exact shape `retireConfirmedMarker` retires.
 */
function seedConfirmedFulfillable(orderId: string, over: Record<string, any> = {}) {
  const paymentId = `pay_${orderId}`;
  docs.set(orderPath(orderId), {
    id: orderId,
    customerId: "cust_retire",
    userId: "cust_retire",
    branchId: BRANCH,
    orderType: "takeaway",
    items: ITEMS,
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
      atMs: Date.now() - CAPTURE_RECOVERY_AFTER_MS - 60_000,
      attempts: 1,
      detail: "p1",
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
  pushCalls.length = 0;
  control.concurrentPatch.clear();
  control.withoutTransaction = false;
  docs.set(`branches/${BRANCH}`, { id: BRANCH, isOpen: true, packagingFee: 0, monthlyFee: 0 });
  docs.set("products/p1", { id: "p1", name: "Burger", price: 100, inStock: true });
});

afterEach(() => {
  control.concurrentPatch.clear();
  control.withoutTransaction = false;
});

describe("capture recovery retire — fresh transactional queue stamp", () => {
  it("preserves a reconciliation park committed after the page read", async () => {
    seedConfirmedFulfillable("ord_park");
    // The page snapshot the sweep scanned has NO park. The park commits before
    // the retire transaction's fresh read — the exact race W5-R6-F1 describes.
    expect(orderOf("ord_park").petpoojaStatus).toBeUndefined();
    control.concurrentPatch.set(orderPath("ord_park"), {
      petpoojaStatus: "reconciliation_required",
      petpoojaSyncStatus: "reconciliation_required",
      petpoojaAmbiguousProcessing: true,
    });

    const stats = await recoverStuckCaptureFulfilments();
    expect(stats.failed).toBe(0);

    const order = orderOf("ord_park");
    expect(order).toMatchObject({
      petpoojaStatus: "reconciliation_required",
      petpoojaSyncStatus: "reconciliation_required",
      petpoojaAmbiguousProcessing: true,
    });
    // The marker still lands: the row must leave the scan lane.
    expect(order.captureFulfillmentState).toBe("confirmed");
    // Nothing may queue a parked row: no pending_retry anywhere on it.
    expect(posSyncQueueFields(order)).toEqual({});
    // The retire write itself carried no queue fields.
    const retireWrite = retireWriteOf("ord_park");
    expect(retireWrite?.data).toMatchObject({ captureFulfillmentState: "confirmed" });
    expect(retireWrite?.data.petpoojaStatus).toBeUndefined();
    expect(retireWrite?.data.petpoojaSyncStatus).toBeUndefined();
    // The post-confirm push is still attempted (it dedupes on POS knowledge).
    expect(pushCalls).toEqual(["ord_park"]);
  });

  it("preserves a recorded POS acceptance committed after the page read", async () => {
    seedConfirmedFulfillable("ord_accept");
    control.concurrentPatch.set(orderPath("ord_accept"), {
      petpoojaOrderId: "pp_accepted_1",
      petpoojaStatus: "synced",
      petpoojaSyncStatus: "synced",
    });

    await recoverStuckCaptureFulfilments();

    const order = orderOf("ord_accept");
    expect(order).toMatchObject({
      petpoojaOrderId: "pp_accepted_1",
      petpoojaStatus: "synced",
      petpoojaSyncStatus: "synced",
    });
    expect(order.captureFulfillmentState).toBe("confirmed");
    expect(posSyncQueueFields(order)).toEqual({});
    const retireWrite = retireWriteOf("ord_accept");
    expect(retireWrite?.data.petpoojaStatus).toBeUndefined();
    expect(retireWrite?.data.petpoojaSyncStatus).toBeUndefined();
  });

  it("preserves an id-less acceptance marker committed after the page read", async () => {
    seedConfirmedFulfillable("ord_accept_no_id");
    control.concurrentPatch.set(orderPath("ord_accept_no_id"), {
      petpoojaAcceptedNoId: true,
      petpoojaStatus: "accepted_unconfirmed",
    });

    await recoverStuckCaptureFulfilments();

    const order = orderOf("ord_accept_no_id");
    expect(order).toMatchObject({
      petpoojaAcceptedNoId: true,
      petpoojaStatus: "accepted_unconfirmed",
    });
    expect(posSyncQueueFields(order)).toEqual({});
  });

  it("preserves a MIRROR-ONLY park (petpoojaSyncStatus) committed after the page read", async () => {
    // Ties W5-R6-F2 to the retire lane: a legacy/partial row parks on the
    // mirror spelling only, and the fresh read must still refuse the stamp.
    seedConfirmedFulfillable("ord_mirror_park");
    control.concurrentPatch.set(orderPath("ord_mirror_park"), {
      petpoojaSyncStatus: "reconciliation_required",
    });

    await recoverStuckCaptureFulfilments();

    const order = orderOf("ord_mirror_park");
    expect(order.petpoojaSyncStatus).toBe("reconciliation_required");
    expect(order.petpoojaStatus).toBeUndefined();
    expect(posSyncQueueFields(order)).toEqual({});
  });

  it("still stamps pending_retry for a bare confirmed order (the lane is not disabled)", async () => {
    seedConfirmedFulfillable("ord_bare");

    await recoverStuckCaptureFulfilments();

    const order = orderOf("ord_bare");
    expect(order.captureFulfillmentState).toBe("confirmed");
    expect(order).toMatchObject({
      petpoojaStatus: "pending_retry",
      petpoojaSyncStatus: "pending_retry",
    });
    const retireWrite = retireWriteOf("ord_bare");
    expect(retireWrite?.data).toMatchObject({
      captureFulfillmentState: "confirmed",
      petpoojaStatus: "pending_retry",
      petpoojaSyncStatus: "pending_retry",
    });
    expect(retireWrite?.merge).toBe(true);
  });

  it("never queues a row whose fresh read is terminal", async () => {
    seedConfirmedFulfillable("ord_terminal_race");
    // Cancelled between the page read and the fresh read.
    control.concurrentPatch.set(orderPath("ord_terminal_race"), {
      status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
    });

    await recoverStuckCaptureFulfilments();

    const order = orderOf("ord_terminal_race");
    expect(order.petpoojaStatus).toBeUndefined();
    expect(order.petpoojaSyncStatus).toBeUndefined();
    expect(order.captureFulfillmentState).toBe("confirmed");
    // The inline push is still ATTEMPTED from the (pre-cancel) page snapshot,
    // but `pushOrderToPetpooja` refuses a cancelled/terminal row on its own
    // fresh read and claims nothing (orderPush.ts `isCancelledOrTerminal`), so
    // no KOT can be emitted for it here. What this lane must never do is stamp
    // the retry queue for it — asserted above.
    expect(pushCalls).toEqual(["ord_terminal_race"]);
  });

  it("fails closed without runTransaction: marker lands, NO queue status write", async () => {
    seedConfirmedFulfillable("ord_no_tx");
    control.withoutTransaction = true;

    await recoverStuckCaptureFulfilments();

    const order = orderOf("ord_no_tx");
    // The idempotent marker still lands (the row must leave the scan lane)…
    expect(order.captureFulfillmentState).toBe("confirmed");
    // …but the queue stamp is never guessed from the stale page snapshot.
    expect(order.petpoojaStatus).toBeUndefined();
    expect(order.petpoojaSyncStatus).toBeUndefined();
    const orderWrites = writeLog.filter((w) => w.path === orderPath("ord_no_tx"));
    expect(orderWrites).toHaveLength(1);
    expect(orderWrites[0].data.petpoojaStatus).toBeUndefined();
    expect(orderWrites[0].data.petpoojaSyncStatus).toBeUndefined();
    // The skipped stamp is loud, not silent.
    expect(
      snapshots.some((s) => /no runTransaction support/.test(String(s.message)))
    ).toBe(true);
  });
});
