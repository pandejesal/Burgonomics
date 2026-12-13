import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from "vitest";

/**
 * P1 regressions:
 * 1. cancelPorterBooking checked a stale pre-read then blind-merge-wrote, so a
 *    DELIVERED landing between was overwritten to rider_cancelled+needsRebook.
 *    Check+write must be one transaction on a fresh read.
 * 2. The poll apply guard omitted customerCancelled, so a pre-cancel poll
 *    rewrote status. Non-cancel polls must be blocked when fresh is
 *    customer-cancelled; cancel polls still park for review.
 */
const { mockDb, savedDocs, state } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const state = {
    onFreshRead: null as null | (() => void),
    onTxStart: null as null | (() => void),
    writes: [] as Array<{ path: string; data: any }>,
  };
  const write = (path: string, data: any, merge?: boolean) => {
    state.writes.push({ path, data });
    savedDocs[path] = merge ? { ...(savedDocs[path] || {}), ...data } : { ...data };
  };
  const makeRef: any = (path: string, id: string) => {
    const ref: any = {
      id,
      __path: path,
      get: vi.fn(async () => {
        if (state.onFreshRead) state.onFreshRead();
        return { id, ref, exists: savedDocs[path] !== undefined, data: () => savedDocs[path] };
      }),
      set: vi.fn(async (data: any, opts?: any) => write(path, data, opts?.merge)),
      update: vi.fn(async (data: any) => write(path, data, true)),
    };
    return ref;
  };
  const mockDb: any = {
    collection: (col: string) => ({
      doc: (id: string) => makeRef(`${col}/${id}`, id),
      where: () => ({
        limit: (n: number) => ({
          get: async () => {
            const docs = Object.keys(savedDocs)
              .filter((k) => k.startsWith(`${col}/`))
              .map((k) => {
                const ref = makeRef(k, k.slice(col.length + 1));
                return { id: ref.id, ref, exists: true, data: () => savedDocs[k] };
              })
              .slice(0, n);
            return { empty: docs.length === 0, docs };
          },
        }),
      }),
    }),
    runTransaction: vi.fn(async (fn: any) => {
      if (state.onTxStart) state.onTxStart();
      return fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
      });
    }),
  };
  return { mockDb, savedDocs, state };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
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

vi.mock("../src/core/errors", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core/errors")>();
  return { ...actual, captureErrorSnapshot: vi.fn(async () => "snap") };
});
vi.mock("../src/modules/notifications/fcm.service", () => ({
  dispatchFCM: vi.fn(async () => ({ successCount: 1 })),
}));

import { cancelPorterBooking, pollActivePorterOrdersWorker } from "../src/modules/porter/porter.service";
import { config } from "../src/config/env";

const okJson = (data: any, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
const originalFetch = globalThis.fetch;
let fetchHandler: ((url: string) => Response) | null = null;
let savedCfg: any;

beforeAll(() => {
  globalThis.fetch = vi.fn(async (url: any) => {
    if (fetchHandler) return fetchHandler(String(url));
    return okJson({ message: "no handler" }, 404);
  }) as any;
});
afterAll(() => {
  globalThis.fetch = originalFetch;
});
beforeEach(() => {
  for (const k of Object.keys(savedDocs)) delete savedDocs[k];
  state.onFreshRead = null;
  state.onTxStart = null;
  state.writes.length = 0;
  fetchHandler = null;
  savedCfg = { porter: { ...config.porter }, mock: { ...config.mock } };
  config.porter.enabled = true;
  config.porter.apiKey = "test_porter_key";
  config.porter.baseUrl = "https://api.porter.in";
  config.mock.porterDispatch = false;
});
afterEach(() => {
  config.porter = savedCfg.porter;
  config.mock = savedCfg.mock;
});

function seedOrder(id: string, extra: Record<string, any> = {}) {
  savedDocs[`orders/${id}`] = {
    branchId: "branch_ahmedabad_1",
    deliveryStatus: "dispatched",
    dispatchProvider: "porter",
    dispatchStatus: "dispatched",
    porterOrderId: "POR-555",
    dispatchOrderId: "POR-555",
    updatedAt: { toMillis: () => Date.now() - 20 * 60 * 1000 },
    ...extra,
  };
}

describe("porter cancel/poll race regressions", () => {
  it("cancel does not overwrite a DELIVERED landing between pre-read and write", async () => {
    seedOrder("ord_cancel_race");
    state.onTxStart = () => {
      savedDocs["orders/ord_cancel_race"] = {
        ...savedDocs["orders/ord_cancel_race"],
        deliveryStatus: "delivered",
        status: { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true },
      };
    };
    const err: any = await cancelPorterBooking("ord_cancel_race", "Store Manager").then(
      () => null,
      (e) => e
    );
    expect(err?.code).toBe("NOTHING_TO_CANCEL");
    expect(err?.statusCode).toBe(409);
    const doc = savedDocs["orders/ord_cancel_race"];
    expect(doc.deliveryStatus).toBe("delivered");
    expect(doc.needsRebook).toBeUndefined();
    expect(doc.dispatchPendingCancel).toBeUndefined();
    expect(state.writes.filter((w) => w.path === "orders/ord_cancel_race")).toHaveLength(0);
  });

  it("cancel still releases a genuinely active owned booking", async () => {
    seedOrder("ord_cancel_ok");
    const res = await cancelPorterBooking("ord_cancel_ok", "Store Manager");
    expect(res.success).toBe(true);
    const doc = savedDocs["orders/ord_cancel_ok"];
    expect(doc.deliveryStatus).toBe("rider_cancelled");
    expect(doc.needsRebook).toBe(true);
    expect(doc.dispatchPendingCancel).toMatchObject({ provider: "porter", providerOrderId: "POR-555" });
  });

  it("non-cancel poll is blocked when fresh order is customer-cancelled", async () => {
    seedOrder("ord_poll_custcancel");
    state.onFreshRead = () => {
      savedDocs["orders/ord_poll_custcancel"] = {
        ...savedDocs["orders/ord_poll_custcancel"],
        customerCancelled: true,
      };
    };
    fetchHandler = () =>
      okJson({ status: "STARTED_DELIVERY", driver_details: { name: "Ravi", phone: "9000000001" } });

    const res = await pollActivePorterOrdersWorker();

    const doc = savedDocs["orders/ord_poll_custcancel"];
    expect(doc.deliveryStatus).toBe("dispatched");
    expect(doc.riderName).toBeUndefined();
    expect(state.writes.filter((w) => w.path === "orders/ord_poll_custcancel")).toHaveLength(0);
    expect(res.updatedCount).toBe(0);
  });

  it("cancel poll still parks a customer-cancelled order for review", async () => {
    seedOrder("ord_poll_custcancel2", { customerCancelled: true });
    fetchHandler = () => okJson({ status: "CANCELLED", reason: "Cancelled by customer" });

    const res = await pollActivePorterOrdersWorker();

    const doc = savedDocs["orders/ord_poll_custcancel2"];
    expect(doc.deliveryStatus).toBe("needs_review");
    expect(doc.needsRebook).toBe(false);
    expect(doc.rebookTrigger).toBe("customer_cancelled");
    expect(res.updatedCount).toBe(1);
  });
});
