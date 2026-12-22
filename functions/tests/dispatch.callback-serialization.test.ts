import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The final Borzo/Shadowfax state flip re-reads the order inside a transaction.
 * These tests force the pre-read and the transaction read to disagree (a rebook
 * between them) and replay an older provider timestamp after a newer one.
 */

const h = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  let onFirstOrderRead: ((path: string) => void) | null = null;
  let orderReads = 0;
  let orderSets = 0;

  const snapOf = (path: string, data: any, id: string): any => {
    const get = vi.fn(async () => {
      if (path.startsWith("orders/")) {
        orderReads++;
        if (orderReads === 1) {
          // The plain pre-read returns the SNAPSHOT captured before the rebook,
          // while the document itself has already moved to the new binding.
          onFirstOrderRead?.(path);
          return snapOf(path, data, id);
        }
      }
      return snapOf(path, savedDocs[path], id);
    });
    const set = vi.fn(async (next: any, opts?: any) => {
      if (path.startsWith("orders/")) orderSets++;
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
      orderSets = 0;
    },
    orderSets: () => orderSets,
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

import { handleDispatchWebhook } from "../src/modules/dispatch/dispatch.webhooks";
import { computeHmacSha256 } from "../src/core/security";
import { config } from "../src/config/env";

const SECRET = "test_whsec_serialization";
const sig = (raw: string) => computeHmacSha256(raw, SECRET);

beforeEach(() => {
  for (const key of Object.keys(h.savedDocs)) delete h.savedDocs[key];
  h.setFirstReadHook(null);
  h.resetReads();
  config.borzo.webhookSecret = SECRET;
});

function seed(orderId: string, providerOrderId: string) {
  h.savedDocs[`orders/${orderId}`] = {
    branchId: "branch_1",
    dispatchProvider: "borzo",
    dispatchOrderId: providerOrderId,
    deliveryStatus: "dispatched",
  };
  h.savedDocs[`dispatch_order_map/${providerOrderId}`] = { orderId, provider: "borzo" };
}

describe("dispatch provider callback serialization", () => {
  it("a rebook between the pre-read and the write prevents the old callback from delivering the new booking", async () => {
    seed("ord_race", "BZ-OLD-1");
    // The first (plain) read sees the OLD binding; before it returns, a rebook
    // replaces the active booking. The transaction re-read must see the NEW one.
    h.setFirstReadHook((path) => {
      h.savedDocs[path] = {
        ...h.savedDocs[path],
        dispatchProvider: "shadowfax",
        dispatchOrderId: "SFX-NEW-1",
        deliveryStatus: "dispatched",
      };
    });

    const payload = { event: "DELIVERED", order_id: "BZ-OLD-1", timestamp: Date.now() };
    const raw = JSON.stringify(payload);
    await handleDispatchWebhook("borzo", raw, sig(raw), payload);

    const doc = h.savedDocs["orders/ord_race"];
    expect(doc.deliveryStatus).toBe("dispatched");
    expect(doc.dispatchProvider).toBe("shadowfax");
    expect(doc.dispatchOrderId).toBe("SFX-NEW-1");
    expect(doc.dispatchWebhookEvent).toBeUndefined();
    const parked = Object.keys(h.savedDocs)
      .filter((key) => key.startsWith("unmatched_dispatch_events/"))
      .map((key) => h.savedDocs[key]);
    expect(parked).toHaveLength(1);
    expect(parked[0]).toMatchObject({ reason: "order_id_conflict", status: "needs_review" });
    const dedupKey = Object.keys(h.savedDocs).find((key) => key.startsWith("dispatch_webhook_events/"));
    expect(h.savedDocs[dedupKey!]).toMatchObject({ status: "parked", parkReason: "order_id_conflict" });
  });

  it("rejects an older non-terminal provider event after a newer event has been applied", async () => {
    seed("ord_clock", "BZ-CLOCK-1");
    const newer = { event: "COURIER_ASSIGNED", order_id: "BZ-CLOCK-1", timestamp: Date.now() - 1000 };
    const newerRaw = JSON.stringify(newer);
    await handleDispatchWebhook("borzo", newerRaw, sig(newerRaw), newer);
    expect(h.savedDocs["orders/ord_clock"].deliveryStatus).toBe("dispatched");
    expect(h.savedDocs["orders/ord_clock"].lastProviderEventAtMs).toBe(newer.timestamp);

    const older = { event: "STARTED_DELIVERY", order_id: "BZ-CLOCK-1", timestamp: newer.timestamp - 5000 };
    const olderRaw = JSON.stringify(older);
    await handleDispatchWebhook("borzo", olderRaw, sig(olderRaw), older);

    const doc = h.savedDocs["orders/ord_clock"];
    expect(doc.deliveryStatus).toBe("dispatched");
    expect(doc.status?.code).not.toBe("OUT_FOR_DELIVERY");
    expect(doc.lastProviderEventAtMs).toBe(newer.timestamp);
    const parked = Object.keys(h.savedDocs)
      .filter((key) => key.startsWith("unmatched_dispatch_events/"))
      .map((key) => h.savedDocs[key]);
    expect(parked.some((row) => row.reason === "stale_provider_event")).toBe(true);
  });

  it("applies an older DELIVERED even after a newer event (forward-only, no stale park)", async () => {
    seed("ord_clock_delivered", "BZ-CLOCK-DEL-1");
    const newer = { event: "COURIER_ASSIGNED", order_id: "BZ-CLOCK-DEL-1", timestamp: Date.now() - 1000 };
    const newerRaw = JSON.stringify(newer);
    await handleDispatchWebhook("borzo", newerRaw, sig(newerRaw), newer);
    expect(h.savedDocs["orders/ord_clock_delivered"].deliveryStatus).toBe("dispatched");

    const older = { event: "DELIVERED", order_id: "BZ-CLOCK-DEL-1", timestamp: newer.timestamp - 5000 };
    const olderRaw = JSON.stringify(older);
    await handleDispatchWebhook("borzo", olderRaw, sig(olderRaw), older);

    const doc = h.savedDocs["orders/ord_clock_delivered"];
    expect(doc.deliveryStatus).toBe("delivered");
    expect(doc.status).toMatchObject({ code: "DELIVERED", terminal: true });
    const parked = Object.keys(h.savedDocs)
      .filter((key) => key.startsWith("unmatched_dispatch_events/"))
      .map((key) => h.savedDocs[key]);
    expect(parked.some((row) => row.reason === "stale_provider_event")).toBe(false);
  });

  it("allows a legitimately advancing DELIVERED at the SAME timestamp as ALLOTTED", async () => {
    seed("ord_equal", "BZ-EQUAL-1");
    const ts = Date.now() - 2000;
    const allot = { event: "COURIER_ASSIGNED", order_id: "BZ-EQUAL-1", timestamp: ts };
    const allotRaw = JSON.stringify(allot);
    await handleDispatchWebhook("borzo", allotRaw, sig(allotRaw), allot);
    expect(h.savedDocs["orders/ord_equal"].deliveryStatus).toBe("dispatched");

    const deliver = { event: "DELIVERED", order_id: "BZ-EQUAL-1", timestamp: ts };
    const deliverRaw = JSON.stringify(deliver);
    await handleDispatchWebhook("borzo", deliverRaw, sig(deliverRaw), deliver);

    const doc = h.savedDocs["orders/ord_equal"];
    expect(doc.deliveryStatus).toBe("delivered");
    expect(doc.status).toMatchObject({ code: "DELIVERED", terminal: true });
    expect(doc.lastProviderEventAtMs).toBe(ts);
    const parked = Object.keys(h.savedDocs)
      .filter((key) => key.startsWith("unmatched_dispatch_events/"))
      .map((key) => h.savedDocs[key]);
    expect(parked.some((row) => row.reason === "stale_provider_event")).toBe(false);
  });

  it("an exact duplicate event is deduped by id/body hash, not by the clock", async () => {
    seed("ord_dup", "BZ-DUP-1");
    const payload = { event: "DELIVERED", order_id: "BZ-DUP-1", timestamp: Date.now() - 1000 };
    const raw = JSON.stringify(payload);
    await handleDispatchWebhook("borzo", raw, sig(raw), payload);
    const writesAfterFirst = h.orderSets();

    await handleDispatchWebhook("borzo", raw, sig(raw), payload);

    expect(h.orderSets()).toBe(writesAfterFirst);
    expect(h.savedDocs["orders/ord_dup"].deliveryStatus).toBe("delivered");
    const dedupKey = Object.keys(h.savedDocs).find((key) => key.startsWith("dispatch_webhook_events/"));
    expect(h.savedDocs[dedupKey!]).toMatchObject({ status: "processed" });
  });
});
