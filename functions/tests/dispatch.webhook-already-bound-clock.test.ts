import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * P2 regressions:
 * 1. A booking landing between the hint pre-read and the correlated
 *    transaction (alreadyBound) must still apply the racing event patch
 *    (RIDER_CANCELLED / DELIVERED), not just mark processed.
 * 2. lastProviderEventAtMs surviving a rebook must not park the new
 *    booking's events as stale: the clock is scoped/reset by
 *    dispatchOrderId at bind time.
 */

const h = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  let onFirstOrderRead: ((path: string) => void) | null = null;
  let orderReads = 0;

  const snapOf = (path: string, data: any, id: string): any => {
    const get = vi.fn(async () => {
      if (path.startsWith("orders/")) {
        orderReads++;
        if (orderReads === 1) {
          onFirstOrderRead?.(path);
          return snapOf(path, data, id);
        }
      }
      return snapOf(path, savedDocs[path], id);
    });
    const set = vi.fn(async (next: any, opts?: any) => {
      savedDocs[path] = opts?.merge ? { ...(savedDocs[path] || {}), ...next } : next;
    });
    return {
      id,
      exists: data !== undefined,
      data: () => data,
      get,
      set,
      ref: { id, get, set },
    };
  };

  const db: any = {
    collection: (col: string) => ({
      doc: (id: string) => snapOf(`${col}/${id}`, savedDocs[`${col}/${id}`], id),
      where: () => ({ limit: () => ({ get: async () => ({ empty: true, docs: [] }) }) }),
    }),
    runTransaction: vi.fn(async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
      })
    ),
  };
  return {
    savedDocs,
    db,
    setFirstReadHook: (fn: any) => (onFirstOrderRead = fn),
    resetReads: () => {
      orderReads = 0;
    },
  };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (v: unknown) => [v],
  };
  const fn: any = vi.fn(() => h.db);
  fn.FieldValue = FieldValue;
  return {
    default: { firestore: fn, auth: vi.fn(() => ({})), messaging: vi.fn(() => ({})), initializeApp: vi.fn(), apps: [{ name: "mock" }] },
    firestore: fn,
    auth: vi.fn(() => ({})),
    messaging: vi.fn(() => ({})),
    initializeApp: vi.fn(),
    apps: [{ name: "mock" }],
  };
});

async function adminModules() {
  const { moduleMocks } = await import("./helpers/firebaseAdminMock");
  return moduleMocks(await import("firebase-admin"));
}
vi.mock("firebase-admin/app", async () => (await adminModules()).app);
vi.mock("firebase-admin/firestore", async () => (await adminModules()).firestore);
vi.mock("firebase-admin/auth", async () => (await adminModules()).auth);
vi.mock("firebase-admin/messaging", async () => (await adminModules()).messaging);
vi.mock("firebase-admin/storage", async () => (await adminModules()).storage);
vi.mock("firebase-admin/app-check", async () => (await adminModules()).appCheck);

vi.mock("../src/core/errors", () => ({
  captureErrorSnapshot: vi.fn(async () => "snapshot"),
}));
vi.mock("../src/modules/notifications/fcm.service", () => ({
  dispatchFCM: vi.fn(async () => true),
}));

import { handleDispatchWebhook } from "../src/modules/dispatch/dispatch.webhooks";
import { computeHmacSha256 } from "../src/core/security";
import { config } from "../src/config/env";

const SECRET = "test_whsec_already_bound";
const sig = (raw: string) => computeHmacSha256(raw, SECRET);

beforeEach(() => {
  for (const key of Object.keys(h.savedDocs)) delete h.savedDocs[key];
  h.setFirstReadHook(null);
  h.resetReads();
  config.borzo.webhookSecret = SECRET;
});

function seedPending(orderId: string, token: string, extra: Record<string, any> = {}) {
  h.savedDocs[`orders/${orderId}`] = {
    branchId: "branch_1",
    dispatchStatus: "needs_reconciliation",
    dispatchPendingCorrelation: {
      token,
      generation: 1,
      provider: "borzo",
      branchId: "branch_1",
      orderId,
    },
    ...extra,
  };
  h.savedDocs[`dispatch_correlation_map/${token}`] = {
    orderId,
    generation: 1,
    provider: "borzo",
    branchId: "branch_1",
  };
}

/** Between pre-read and tx, dispatchBook lands the very same booking. */
function landBooking(orderId: string, providerOrderId: string) {
  h.setFirstReadHook((path) => {
    h.savedDocs[path] = {
      branchId: "branch_1",
      dispatchStatus: "dispatched",
      dispatchProvider: "borzo",
      dispatchOrderId: providerOrderId,
      deliveryStatus: "dispatched",
      dispatchPendingCorrelation: null,
    };
    expect(path).toBe(`orders/${orderId}`);
  });
}

function dedupDoc() {
  const key = Object.keys(h.savedDocs).find((k) => k.startsWith("dispatch_webhook_events/"));
  return key ? h.savedDocs[key] : undefined;
}

describe("alreadyBound racing events are applied, not dropped", () => {
  it("racing RIDER_CANCELLED applies the cancel patch", async () => {
    seedPending("ord_race_cancel", "cr_race_cancel_1");
    landBooking("ord_race_cancel", "BZ-RACE-CANCEL");
    const ts = Date.now() - 1000;
    const payload = {
      event: "RIDER_CANCELLED",
      order_id: "BZ-RACE-CANCEL",
      client_order_id: "cr_race_cancel_1",
      timestamp: ts,
      reason_text: "Courier unavailable",
    };
    const raw = JSON.stringify(payload);
    await handleDispatchWebhook("borzo", raw, sig(raw), payload);

    const doc = h.savedDocs["orders/ord_race_cancel"];
    expect(doc.deliveryStatus).toBe("rider_cancelled");
    expect(doc.needsRebook).toBe(true);
    expect(doc.rebookTrigger).toBe("carrier_cancelled");
    expect(doc.status).toMatchObject({ code: "RIDER_CANCELLED" });
    expect(doc.lastProviderEventAtMs).toBe(ts);
    expect(doc.lastProviderEventDispatchOrderId).toBe("BZ-RACE-CANCEL");
    expect(dedupDoc()).toMatchObject({ status: "processed" });
  });

  it("racing DELIVERED applies the delivered patch", async () => {
    seedPending("ord_race_delivered", "cr_race_delivered_1");
    landBooking("ord_race_delivered", "BZ-RACE-DELIVERED");
    const ts = Date.now() - 1000;
    const payload = {
      event: "DELIVERED",
      order_id: "BZ-RACE-DELIVERED",
      client_order_id: "cr_race_delivered_1",
      timestamp: ts,
    };
    const raw = JSON.stringify(payload);
    await handleDispatchWebhook("borzo", raw, sig(raw), payload);

    const doc = h.savedDocs["orders/ord_race_delivered"];
    expect(doc.deliveryStatus).toBe("delivered");
    expect(doc.status).toMatchObject({ code: "DELIVERED", terminal: true });
    expect(doc.lastProviderEventAtMs).toBe(ts);
    expect(doc.lastProviderEventDispatchOrderId).toBe("BZ-RACE-DELIVERED");
    expect(dedupDoc()).toMatchObject({ status: "processed" });
  });
});

describe("provider clock scoped by dispatchOrderId at bind/rebook", () => {
  it("correlated bind resets a surviving lastProviderEventAtMs to this event", async () => {
    const ts = Date.now() - 5000;
    seedPending("ord_bind_reset", "cr_bind_reset_1", {
      // Survived from a superseded booking; newer than this event.
      lastProviderEventAtMs: Date.now(),
    });
    const payload = {
      event: "COURIER_ASSIGNED",
      order_id: "BZ-BIND-RESET",
      client_order_id: "cr_bind_reset_1",
      timestamp: ts,
      courier: { name: "Rider Suresh", phone: "+91 98989 12345" },
    };
    const raw = JSON.stringify(payload);
    await handleDispatchWebhook("borzo", raw, sig(raw), payload);

    const doc = h.savedDocs["orders/ord_bind_reset"];
    expect(doc.dispatchOrderId).toBe("BZ-BIND-RESET");
    expect(doc.deliveryStatus).toBe("dispatched");
    expect(doc.lastProviderEventAtMs).toBe(ts);
    expect(doc.lastProviderEventDispatchOrderId).toBe("BZ-BIND-RESET");
  });

  it("a rebooked order's first event is not parked stale by the old clock", async () => {
    const ts = Date.now() - 5000;
    h.savedDocs["orders/ord_rebooked"] = {
      branchId: "branch_1",
      dispatchProvider: "borzo",
      dispatchOrderId: "BZ-NEW-BOOKING",
      deliveryStatus: "dispatched",
      // Legacy unscoped timestamp from the superseded booking.
      lastProviderEventAtMs: Date.now(),
    };
    h.savedDocs["dispatch_order_map/BZ-NEW-BOOKING"] = {
      orderId: "ord_rebooked",
      provider: "borzo",
    };
    const payload = { event: "STARTED_DELIVERY", order_id: "BZ-NEW-BOOKING", timestamp: ts };
    const raw = JSON.stringify(payload);
    await handleDispatchWebhook("borzo", raw, sig(raw), payload);

    const doc = h.savedDocs["orders/ord_rebooked"];
    expect(doc.deliveryStatus).toBe("in_transit");
    expect(doc.status).toMatchObject({ code: "OUT_FOR_DELIVERY" });
    expect(doc.lastProviderEventAtMs).toBe(ts);
    expect(doc.lastProviderEventDispatchOrderId).toBe("BZ-NEW-BOOKING");
    const parked = Object.keys(h.savedDocs)
      .filter((k) => k.startsWith("unmatched_dispatch_events/"))
      .map((k) => h.savedDocs[k]);
    expect(parked.some((row) => row.reason === "stale_provider_event")).toBe(false);
  });

  it("still parks a genuinely older non-terminal event scoped to the same booking", async () => {
    h.savedDocs["orders/ord_clock"] = {
      branchId: "branch_1",
      dispatchProvider: "borzo",
      dispatchOrderId: "BZ-CLOCK-SCOPED",
      deliveryStatus: "dispatched",
      lastProviderEventAtMs: Date.now() - 1000,
      lastProviderEventDispatchOrderId: "BZ-CLOCK-SCOPED",
    };
    h.savedDocs["dispatch_order_map/BZ-CLOCK-SCOPED"] = {
      orderId: "ord_clock",
      provider: "borzo",
    };
    const payload = {
      event: "STARTED_DELIVERY",
      order_id: "BZ-CLOCK-SCOPED",
      timestamp: Date.now() - 6000,
    };
    const raw = JSON.stringify(payload);
    await handleDispatchWebhook("borzo", raw, sig(raw), payload);

    const doc = h.savedDocs["orders/ord_clock"];
    expect(doc.deliveryStatus).toBe("dispatched");
    expect(doc.status?.code).not.toBe("OUT_FOR_DELIVERY");
    const parked = Object.keys(h.savedDocs)
      .filter((k) => k.startsWith("unmatched_dispatch_events/"))
      .map((k) => h.savedDocs[k]);
    expect(parked.some((row) => row.reason === "stale_provider_event")).toBe(true);
  });

  it("applies an older DELIVERED on the same booking (forward-only completion)", async () => {
    h.savedDocs["orders/ord_clock_delivered"] = {
      branchId: "branch_1",
      dispatchProvider: "borzo",
      dispatchOrderId: "BZ-CLOCK-DELIVERED",
      deliveryStatus: "in_transit",
      lastProviderEventAtMs: Date.now() - 1000,
      lastProviderEventDispatchOrderId: "BZ-CLOCK-DELIVERED",
    };
    h.savedDocs["dispatch_order_map/BZ-CLOCK-DELIVERED"] = {
      orderId: "ord_clock_delivered",
      provider: "borzo",
    };
    const payload = {
      event: "DELIVERED",
      order_id: "BZ-CLOCK-DELIVERED",
      timestamp: Date.now() - 6000,
    };
    const raw = JSON.stringify(payload);
    await handleDispatchWebhook("borzo", raw, sig(raw), payload);

    const doc = h.savedDocs["orders/ord_clock_delivered"];
    expect(doc.deliveryStatus).toBe("delivered");
    expect(doc.status).toMatchObject({ code: "DELIVERED", terminal: true });
    const parked = Object.keys(h.savedDocs)
      .filter((k) => k.startsWith("unmatched_dispatch_events/"))
      .map((k) => h.savedDocs[k]);
    expect(parked.some((row) => row.reason === "stale_provider_event")).toBe(false);
  });
});
