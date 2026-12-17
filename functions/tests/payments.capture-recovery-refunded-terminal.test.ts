import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * A settled capture (`captureFulfillment.state === "refunded"`) can carry a
 * stale retry count at/over the attempt budget. The sweep must treat
 * `refunded` as terminal BEFORE any budget reasoning: never overwrite it with
 * `refund_exhausted`, never page a manual refund (double-refund risk), and
 * never flag a coupon conflict for money already returned.
 */
const { mockDb, docs, snapshots, control } = vi.hoisted(() => {
  process.env.OTP_HMAC_SECRET = "test_otp_refunded_terminal";

  const docs = new Map<string, any>();
  const snapshots: any[] = [];
  const control: any = {
    guardImpl: async () => {
      throw new Error("guardCaptureFulfillment not stubbed for this test");
    },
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
    return attempt();
  };

  const mockDb: any = { collection: collectionMock, runTransaction };

  return { mockDb, docs, snapshots, control };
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

vi.mock("../src/modules/payments/razorpayClient", () => ({
  getRazorpayClient: () => ({
    orders: {
      create: vi.fn(async () => ({ id: "order_unused" })),
      fetchPayments: vi.fn(async () => ({ items: [] })),
    },
    payments: { fetch: vi.fn(async () => undefined) },
  }),
  getRazorpayKeyId: () => "rzp_test_refunded_terminal",
}));

vi.mock("../src/modules/payments/captureFulfillment", async (io) => {
  const actual = await io<any>();
  return {
    ...actual,
    guardCaptureFulfillment: vi.fn((...args: any[]) => control.guardImpl(...args)),
  };
});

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
import { config } from "../src/config/env";

const DAY_MS = 24 * 60 * 60_000;

function seedOrder(orderId: string, gateState: string, attempts: number) {
  const paymentId = `pay_${orderId}`;
  const now = Date.now();
  docs.set(`orders/${orderId}`, {
    id: orderId,
    customerId: "cust_terminal",
    userId: "cust_terminal",
    branchId: "branch_terminal",
    items: [{ id: "p1", productId: "p1", name: "Burger", price: 100, quantity: 1 }],
    payment: {
      method: "online",
      status: "completed",
      razorpayPaymentId: paymentId,
      razorpayOrderId: `rzp_${orderId}`,
      capturedAmountPaise: 10000,
    },
    pricing: { grandTotal: 100, split: { branchTransferPaise: 10000 } },
    status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
    captureFulfillment: {
      state: gateState,
      paymentId,
      atMs: now - DAY_MS,
      attempts,
    },
    // Stale top-level mirror: this is the lane that gets the doc scanned.
    captureFulfillmentState: "refund_failed",
  });
  return paymentId;
}

const orderOf = (id: string) => docs.get(`orders/${id}`);
const conflictDocs = () =>
  [...docs.keys()].filter((k) => k.startsWith("coupon_conflicts/"));

beforeEach(() => {
  for (const key of [...docs.keys()]) docs.delete(key);
  snapshots.length = 0;
  control.guardImpl = async () => {
    throw new Error("guardCaptureFulfillment not stubbed for this test");
  };
  config.mock.paymentGateway = false;
  config.mock.petpoojaPos = true;
  config.razorpay.keySecret = "rzp_terminal_secret";
});

describe("refunded gate is terminal before the attempt budget", () => {
  it("scanned settled lane is retired as refunded — never refund_exhausted", async () => {
    const paymentId = seedOrder("ord_settled", "refunded", 3);

    const stats = await recoverStuckCaptureFulfilments(Date.now());

    expect(orderOf("ord_settled").captureFulfillment.state).toBe("refunded");
    // W6-R6-F1: the stale lane mirror is RETIRED to the truthful terminal state
    // so the next sweep no longer re-scans this settled row. It must never be
    // relabelled `refund_exhausted` (that would page a manual double refund).
    expect(orderOf("ord_settled").captureFulfillmentState).toBe("refunded");
    expect(docs.has(`unmatched_payments/ump_gate_${paymentId}`)).toBe(false);
    expect(conflictDocs()).toEqual([]);
    expect(
      snapshots.some((s) => String(s.message || "").includes("STOPPED"))
    ).toBe(false);
    expect(stats.refunded).toBe(1);
    expect(stats.completed).toBe(1);
    expect(stats.escalated).toBe(0);
    expect(stats.escalationPending).toBe(0);
  });

  it("re-read after a failed attempt shows refunded: terminal, no escalation", async () => {
    const paymentId = seedOrder("ord_raced", "refund_failed", 2);
    // A sibling settles the capture while our guard attempt reports failure;
    // the re-read gate is `refunded` carrying the stale count 3.
    control.guardImpl = async () => {
      const current = docs.get("orders/ord_raced");
      docs.set("orders/ord_raced", {
        ...current,
        captureFulfillment: {
          state: "refunded",
          paymentId,
          atMs: Date.now(),
          attempts: 3,
        },
      });
      return { outcome: "refund_failed", state: "refund_failed", detail: "boom" };
    };

    const stats = await recoverStuckCaptureFulfilments(Date.now());

    expect(orderOf("ord_raced").captureFulfillment.state).toBe("refunded");
    expect(orderOf("ord_raced").captureFulfillmentState).toBe("refund_failed");
    expect(docs.has(`unmatched_payments/ump_gate_${paymentId}`)).toBe(false);
    expect(conflictDocs()).toEqual([]);
    expect(
      snapshots.some((s) => String(s.message || "").includes("STOPPED"))
    ).toBe(false);
    expect(stats.refunded).toBe(1);
    expect(stats.completed).toBe(1);
    expect(stats.escalated).toBe(0);
    expect(stats.escalationPending).toBe(0);
  });
});
