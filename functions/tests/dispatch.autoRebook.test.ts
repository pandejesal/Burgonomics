import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from "vitest";

// Porter is retired (opt-in). This suite exercises Porter booking, so it
// declares the capability explicitly; hoisted so config sees it at import time.
vi.hoisted(() => {
  process.env.PORTER_ENABLED = "true";
});

const { mockDb, savedDocs, defaultOrder } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const defaultOrder = () => ({
    branchId: "branch_ahmedabad_1",
    branchName: "Burgonomics CG Road",
    // Real orders carry the branch's own number as `store.phone` (a required
    // field of the client's OrderStoreSnapshot). Dispatch resolves the pickup
    // CONTACT pre-claim, so an order fixture without it is not a real order.
    store: { name: "Burgonomics CG Road", phone: "+91 98250 12345" },
    branchCoordinates: { lat: 23.0131, lng: 72.5085 },
    deliveryAddress: {
      full: "102, Shivalik Highstreet, Vastrapur",
      lat: 23.0338,
      lng: 72.5262,
    },
    customerPhone: "+91 99999 88888",
    customerName: "Aarav Shah",
    paymentChannel: "razorpay",
    status: "ready",
  });
  const mergeSet = (colName: string, docId: string, data: any) => {
    savedDocs[`${colName}/${docId}`] = {
      ...(savedDocs[`${colName}/${docId}`] || {}),
      ...data,
    };
  };
  const readDoc: any = (colName: string, docId: string) => ({
    exists: true,
    id: docId,
    data: () => savedDocs[`${colName}/${docId}`] || defaultOrder(),
    ref: {
      get: vi.fn(async () => readDoc(colName, docId)),
      set: vi.fn(async (data: any) => mergeSet(colName, docId, data)),
    },
  });
  // Working where().limit().get() so the auto-rebook scan actually sees the
  // seeded orders (the dispatch.router rig returns an empty query result).
  const mockDb: any = {
    collection: (colName: string) => ({
      doc: (docId: string) => ({
        id: docId,
        set: vi.fn(async (data: any) => mergeSet(colName, docId, data)),
        get: vi.fn(async () => readDoc(colName, docId)),
      }),
      where: (field: string, _op: string, val: any) => ({
        limit: (n: number) => ({
          get: async () => {
            const docs = Object.keys(savedDocs)
              .filter((k) => k.startsWith(`${colName}/`))
              .map((k) => ({ id: k.slice(colName.length + 1) }))
              .filter((d) => savedDocs[`${colName}/${d.id}`]?.[field] === val)
              .slice(0, n)
              .map((d) => ({
                id: d.id,
                data: () => savedDocs[`${colName}/${d.id}`],
                ref: readDoc(colName, d.id).ref,
              }));
            return { empty: docs.length === 0, docs };
          },
        }),
      }),
    }),
    runTransaction: vi.fn(async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
      })
    ),
  };
  return { mockDb, savedDocs, defaultOrder };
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

import {
  autoRebookDispatchWorker,
  dispatchBook,
  dispatchRebook,
  markAcceptOverdueDispatches,
  ACCEPT_TIMEOUT_MS,
  AUTO_REBOOK_MAX_ATTEMPTS,
} from "../src/modules/dispatch/dispatch.router";
import { rebookPorterRider } from "../src/modules/porter/porter.service";
import { config } from "../src/config/env";

const originalFetch = globalThis.fetch;
let fetchCalls: Array<{ url: string; init: any }> = [];

let saved: any = {};

beforeAll(() => {
  globalThis.fetch = vi.fn(async (url: any, init: any) => {
    fetchCalls.push({ url: String(url), init });
    return new Response(JSON.stringify({ message: "no fetch handler registered" }), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    });
  }) as any;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

function seedOrder(id: string, extra: Record<string, any> = {}) {
  savedDocs[`orders/${id}`] = { ...defaultOrder(), ...extra };
}

function docOf(id: string): any {
  return savedDocs[`orders/${id}`];
}

beforeEach(() => {
  saved = {
    borzo: { ...config.borzo },
    shadowfax: { ...config.shadowfax },
    porter: { ...config.porter },
    mock: { ...config.mock },
  };
  config.borzo.enabled = true;
  config.borzo.apiKey = "";
  config.borzo.customerId = "";
  config.shadowfax.enabled = true;
  config.shadowfax.apiKey = "";
  config.shadowfax.clientCode = "";
  config.porter.enabled = true;
  config.porter.apiKey = "";
  config.porter.customerId = "";
  config.mock.borzoDispatch = true;
  config.mock.shadowfaxDispatch = true;
  config.mock.porterDispatch = false;

  for (const k of Object.keys(savedDocs)) delete savedDocs[k];
  // Canonical branch record: dispatchBook now takes the pickup contact ONLY
  // from `branches/{branchId}` (a client-writable `order.store` is not an
  // authority for a new booking).
  savedDocs["branches/branch_ahmedabad_1"] = {
    name: "Burgonomics CG Road",
    phone: "+91 98250 12345",
    coordinates: { lat: 23.0131, lng: 72.5085 },
  };
  fetchCalls = [];
});

afterEach(() => {
  config.borzo = { ...saved.borzo };
  config.shadowfax = { ...saved.shadowfax };
  config.porter = { ...saved.porter };
  config.mock = { ...saved.mock };
});

describe("autoRebookDispatchWorker (starvation/livelock fixes)", () => {
  it("clears the flag on a staff-cancelled order so it leaves the scan window", async () => {
    seedOrder("ord_staff", {
      needsRebook: true,
      rebookTrigger: "staff_cancelled",
      deliveryStatus: "rider_cancelled",
    });

    const res = await autoRebookDispatchWorker();

    expect(res).toMatchObject({ scanned: 1, skipped: 1, rebooked: 0, failed: 0 });
    expect(docOf("ord_staff").needsRebook).toBe(false);
    // Nothing was dispatched for a staff-owned cancel.
    expect(docOf("ord_staff").deliveryStatus).toBe("rider_cancelled");
    expect(fetchCalls).toHaveLength(0);
  });

  it("clears the flag on a legacy no-trigger row (never auto-rebooked)", async () => {
    seedOrder("ord_legacy", { needsRebook: true, deliveryStatus: "rider_cancelled" });

    const res = await autoRebookDispatchWorker();

    expect(res).toMatchObject({ scanned: 1, skipped: 1, rebooked: 0 });
    expect(docOf("ord_legacy").needsRebook).toBe(false);
  });

  it("clears the flag on a terminal order and never pays for a rider", async () => {
    seedOrder("ord_done", {
      needsRebook: true,
      rebookTrigger: "carrier_cancelled",
      deliveryStatus: "delivered",
    });

    const res = await autoRebookDispatchWorker();

    expect(res).toMatchObject({ scanned: 1, skipped: 1, rebooked: 0 });
    expect(docOf("ord_done").needsRebook).toBe(false);
    expect(docOf("ord_done").deliveryStatus).toBe("delivered");
  });

  it("clears the flag on a CANCELLED status code even without the terminal flag", async () => {
    // A cancel path that wrote only `status.code: "CANCELLED"` (no `terminal`)
    // leaves the delivery looking mid-flight. Re-booking it would pay a carrier
    // to collect food nobody is making, so the code alone must stop the worker.
    config.porter.enabled = false;
    seedOrder("ord_cancelled_code", {
      needsRebook: true,
      rebookTrigger: "carrier_cancelled",
      deliveryStatus: "dispatched",
      status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled" },
    });

    const res = await autoRebookDispatchWorker();

    expect(res).toMatchObject({ scanned: 1, skipped: 1, rebooked: 0, failed: 0 });
    const doc = docOf("ord_cancelled_code");
    expect(doc.needsRebook).toBe(false);
    // Never dispatched: no provider was contacted for a cancelled order.
    expect(fetchCalls).toHaveLength(0);
    expect(doc.deliveryStatus).toBe("dispatched");
    expect(doc.dispatchStatus).toBeUndefined();
  });

  it("clears the flag (with an exhaustion stamp) when attempts are already spent", async () => {
    seedOrder("ord_spent", {
      needsRebook: true,
      rebookTrigger: "dispatch_failed",
      dispatchStatus: "dispatch_failed",
      autoRebookAttempts: AUTO_REBOOK_MAX_ATTEMPTS,
    });

    const res = await autoRebookDispatchWorker();

    expect(res).toMatchObject({ scanned: 1, exhausted: 1, rebooked: 0, failed: 0 });
    const doc = docOf("ord_spent");
    expect(doc.needsRebook).toBe(false);
    expect(doc.autoRebookExhaustedAt).toBe("MOCK_TIMESTAMP");
  });

  it("auto-rebooks a carrier-cancelled order and clears the flag on success", async () => {
    config.porter.enabled = false;
    seedOrder("ord_carrier", {
      needsRebook: true,
      rebookTrigger: "carrier_cancelled",
      deliveryStatus: "rider_cancelled",
    });

    const res = await autoRebookDispatchWorker();

    expect(res).toMatchObject({ scanned: 1, rebooked: 1, skipped: 0, failed: 0 });
    const doc = docOf("ord_carrier");
    expect(doc.deliveryStatus).toBe("dispatched");
    expect(doc.needsRebook).toBe(false);
    expect(doc.rebookTrigger).toBeNull();
  });

  it("counts a DR8 manual-lane booking separately and alerts, never as rebooked", async () => {
    // Porter enabled but unkeyed/unmocked = the only provider is the manual
    // paste lane. dispatchBook returns manual_action_required WITHOUT throwing,
    // so the worker must not report this cancelled delivery as rebooked.
    config.borzo.enabled = false;
    config.shadowfax.enabled = false;
    config.porter.enabled = true;
    config.mock.porterDispatch = false;
    seedOrder("ord_manual_worker", {
      needsRebook: true,
      rebookTrigger: "carrier_cancelled",
      deliveryStatus: "rider_cancelled",
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const res = await autoRebookDispatchWorker();

    expect(res).toMatchObject({
      scanned: 1,
      rebooked: 0,
      manual: 1,
      failed: 0,
      skipped: 0,
    });
    const doc = docOf("ord_manual_worker");
    expect(doc.dispatchStatus).toBe("manual_pending");
    expect(doc.needsRebook).toBe(false);
    const alert = errorSpy.mock.calls
      .map((c) => c.map(String).join(" "))
      .find((line) => line.includes("MANUAL_ACTION_REQUIRED"));
    expect(alert).toBeTruthy();
    expect(alert).toContain("ord_manual_worker");
    errorSpy.mockRestore();
  });

  it("never re-books the carrier that cancelled the dispatch (DR6 exclusion)", async () => {
    config.porter.enabled = false;
    // Borzo owns the cancelled dispatch AND is the cheapest mock quote
    // (38 + 9d vs shadowfax 42 + 10d), so without the exclusion the worker would
    // re-book the same carrier and cancel-loop forever.
    seedOrder("ord_excl", {
      needsRebook: true,
      rebookTrigger: "carrier_cancelled",
      deliveryStatus: "rider_cancelled",
      // A real carrier cancel leaves the live booking's status/binding in
      // place; the rebook flag is what marks it replaceable.
      dispatchStatus: "dispatched",
      dispatchProvider: "borzo",
      borzoOrderId: "BZ-CANCELLED-1",
      dispatchOrderId: "BZ-CANCELLED-1",
    });

    const res = await autoRebookDispatchWorker();

    expect(res).toMatchObject({ scanned: 1, rebooked: 1, failed: 0 });
    const doc = docOf("ord_excl");
    expect(doc.deliveryStatus).toBe("dispatched");
    // The NEXT provider booked; the cancelling carrier was skipped entirely.
    expect(doc.dispatchProvider).toBe("shadowfax");
    expect(doc.delivery.provider).toBe("shadowfax");
    // The cancelled carrier's identifiers do not carry into the new dispatch.
    expect(doc.borzoOrderId).toBeNull();
    expect(doc.dispatchOrderId).not.toBe("BZ-CANCELLED-1");
  });

  it("keeps the flag for a mid-budget failed attempt (retry still pending)", async () => {
    config.porter.enabled = false;
    config.mock.borzoDispatch = false;
    config.mock.shadowfaxDispatch = false;
    seedOrder("ord_mid", {
      needsRebook: true,
      rebookTrigger: "dispatch_failed",
      autoRebookAttempts: 0,
    });

    const res = await autoRebookDispatchWorker();

    expect(res).toMatchObject({ scanned: 1, failed: 1, exhausted: 0 });
    const doc = docOf("ord_mid");
    expect(doc.autoRebookAttempts).toBe(1);
    expect(doc.needsRebook).toBe(true); // releaseClaimFailed re-armed it
    expect(doc.autoRebookExhaustedAt).toBeUndefined();
  });

  it("clears the flag when the final budgeted attempt fails (poison order retires)", async () => {
    config.porter.enabled = false;
    config.mock.borzoDispatch = false;
    config.mock.shadowfaxDispatch = false;
    seedOrder("ord_poison", {
      needsRebook: true,
      rebookTrigger: "dispatch_failed",
      autoRebookAttempts: AUTO_REBOOK_MAX_ATTEMPTS - 1,
    });

    const res = await autoRebookDispatchWorker();

    expect(res).toMatchObject({ scanned: 1, failed: 1, exhausted: 1 });
    const doc = docOf("ord_poison");
    expect(doc.autoRebookAttempts).toBe(AUTO_REBOOK_MAX_ATTEMPTS);
    expect(doc.needsRebook).toBe(false);
    expect(doc.autoRebookExhaustedAt).toBe("MOCK_TIMESTAMP");
    // A second run no longer sees it at all — the window has drained.
    const again = await autoRebookDispatchWorker();
    expect(again).toMatchObject({ scanned: 0 });
  });
});

describe("manual rebook stays open after the worker clears the flag", () => {
  it("dispatchRebook opens an exhausted dispatch_failed order (no needsRebook flag)", async () => {
    config.porter.enabled = false;
    seedOrder("ord_exhausted", {
      needsRebook: false,
      dispatchStatus: "dispatch_failed",
      autoRebookExhaustedAt: "MOCK_TIMESTAMP",
    });

    // Rebook now hands the drifted/unseen fare back to staff (DR7) instead of
    // auto-confirming it; the confirm tap re-enters /dispatch/book.
    const gate = await dispatchRebook({ orderId: "ord_exhausted", staffName: "Ops" });
    expect(gate.needsFareConfirm).toBe(true);
    const res = await dispatchBook({
      orderId: "ord_exhausted",
      staffName: "Ops",
      quotedFare: gate.newFare,
      confirmFare: true,
    });

    expect(res.provider).toBe("borzo");
    expect(res.status).toBe("dispatched");
    expect(docOf("ord_exhausted").deliveryStatus).toBe("dispatched");
  });

  it("rebookPorterRider parity: dispatch_failed status alone passes the guard", async () => {
    // Guard-pass check: with porter unkeyed/unmocked, booking itself fails —
    // what matters is the error is NOT NOT_REBOOKABLE (the guard opened).
    config.mock.porterDispatch = false;
    seedOrder("ord_p_exhausted", {
      needsRebook: false,
      dispatchStatus: "dispatch_failed",
    });

    const err: any = await rebookPorterRider("ord_p_exhausted", "Store Manager").then(
      () => null,
      (e) => e
    );
    expect(err?.code).not.toBe("NOT_REBOOKABLE");
  });
});

describe("dispatchBook manual lane (DR8) clears auto-rebook ownership", () => {
  it("manual_pending write clears needsRebook/rebookTrigger (paste lane owns it)", async () => {
    config.borzo.enabled = false;
    config.shadowfax.enabled = false;
    seedOrder("ord_manual_rb", {
      needsRebook: true,
      rebookTrigger: "carrier_cancelled",
    });

    const gate = await dispatchRebook({ orderId: "ord_manual_rb", staffName: "Ops" });
    expect(gate.needsFareConfirm).toBe(true);
    const res = await dispatchBook({
      orderId: "ord_manual_rb",
      staffName: "Ops",
      quotedFare: gate.newFare,
      confirmFare: true,
    });

    expect(res.manual_action_required).toBe(true);
    const doc = docOf("ord_manual_rb");
    expect(doc.dispatchStatus).toBe("manual_pending");
    expect(doc.needsRebook).toBe(false);
    expect(doc.rebookTrigger).toBeNull();
  });
});

describe("8-minute rider-acceptance timeout marker", () => {
  it("marks a booked delivery whose rider has not accepted in time", async () => {
    const now = Date.now();
    seedOrder("ord_overdue", {
      dispatchProvider: "borzo",
      dispatchOrderId: "BZ-OVERDUE-1",
      dispatchStatus: "dispatched",
      deliveryStatus: "dispatched",
      dispatchedAt: now - (ACCEPT_TIMEOUT_MS + 60_000),
    });

    const result = await markAcceptOverdueDispatches(now);

    expect(result.marked).toBe(1);
    const doc = docOf("ord_overdue");
    expect(doc.dispatchAcceptOverdue).toBe(true);
    expect(doc.dispatchAcceptOverdueProvider).toBe("borzo");
    // Nothing is cancelled or rebooked by the sweep.
    expect(doc.needsRebook).toBeUndefined();
    expect(doc.dispatchStatus).toBe("dispatched");
  });

  it("does not mark a fresh booking, an accepted rider, or an already-marked order", async () => {
    const now = Date.now();
    seedOrder("ord_fresh", {
      dispatchProvider: "shadowfax",
      dispatchOrderId: "SFX-FRESH",
      dispatchStatus: "dispatched",
      deliveryStatus: "dispatched",
      dispatchedAt: now - 60_000,
    });
    seedOrder("ord_accepted", {
      dispatchProvider: "borzo",
      dispatchOrderId: "BZ-ACCEPTED",
      dispatchStatus: "dispatched",
      deliveryStatus: "driver_allocated",
      dispatchedAt: now - (ACCEPT_TIMEOUT_MS + 60_000),
    });
    seedOrder("ord_marked", {
      dispatchProvider: "borzo",
      dispatchOrderId: "BZ-MARKED",
      dispatchStatus: "dispatched",
      deliveryStatus: "dispatched",
      dispatchAcceptOverdue: true,
      dispatchedAt: now - (ACCEPT_TIMEOUT_MS + 60_000),
    });

    const result = await markAcceptOverdueDispatches(now);

    expect(result.marked).toBe(0);
    expect(docOf("ord_fresh").dispatchAcceptOverdue).toBeUndefined();
    expect(docOf("ord_accepted").dispatchAcceptOverdue).toBeUndefined();
    expect(docOf("ord_marked").dispatchAcceptOverdue).toBe(true);
  });

  it("does not re-mark an order whose rider is allocated between the scan and the transaction", async () => {
    const now = Date.now();
    seedOrder("ord_overdue_race", {
      dispatchProvider: "borzo",
      dispatchOrderId: "BZ-OVERDUE-RACE",
      dispatchStatus: "dispatched",
      deliveryStatus: "dispatched",
      dispatchedAt: now - (ACCEPT_TIMEOUT_MS + 60_000),
    });
    const original = mockDb.runTransaction.getMockImplementation();
    mockDb.runTransaction.mockImplementationOnce(async (fn: any) => {
      // DRIVER_ALLOCATED lands after the scan read, before the write transaction.
      savedDocs["orders/ord_overdue_race"] = {
        ...savedDocs["orders/ord_overdue_race"],
        riderName: "Accepted Rider",
        riderPhone: "+919800000123",
      };
      return original(fn);
    });
    try {
      const result = await markAcceptOverdueDispatches(now);
      expect(result.marked).toBe(0);
      expect(docOf("ord_overdue_race").dispatchAcceptOverdue).toBeUndefined();
      expect(docOf("ord_overdue_race").dispatchAcceptOverdueProvider).toBeUndefined();
    } finally {
      mockDb.runTransaction.mockImplementation(original);
    }
  });
});
