import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Hardening regression tests for the Borzo/Shadowfax webhook intake
 * (audit-results/integrations-2026-10-17/audit-dispatch.md findings 3, 8, 10, 16).
 *
 * Harness is deliberately identical to `dispatch.router.test.ts` (firebase-admin
 * mocked, `handleDispatchWebhook` called directly with a real HMAC body) so the
 * two suites exercise the same fake Firestore and the same signature helper.
 */

const { mockDb, savedDocs, defaultOrder } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const defaultOrder = () => ({
    branchId: "branch_ahmedabad_1",
    branchName: "Burgonomics CG Road",
    branchCoordinates: { lat: 23.0131, lng: 72.5085 },
    deliveryAddress: {
      full: "102, Shivalik Highstreet, Vastrapur",
      lat: 23.0338,
      lng: 72.5262,
    },
    customerPhone: "+91 99999 88888",
    customerName: "Aarav Shah",
    status: "ready",
  });
  const mergeSet = (colName: string, docId: string, data: any) => {
    savedDocs[`${colName}/${docId}`] = {
      ...(savedDocs[`${colName}/${docId}`] || {}),
      ...data,
    };
  };
  // Refreshable snapshot: ref.get() re-reads savedDocs so re-attempts observe
  // writes, exactly like Firestore.
  const readDoc: any = (colName: string, docId: string) => {
    const snap: any = {
      exists: true,
      data: () => savedDocs[`${colName}/${docId}`] || defaultOrder(),
      ref: {
        get: vi.fn(async () => readDoc(colName, docId)),
        set: vi.fn(async (data: any) => mergeSet(colName, docId, data)),
      },
    };
    return snap;
  };
  const mockDb: any = {
    collection: (colName: string) => ({
      doc: (docId: string) => ({
        id: docId,
        set: vi.fn(async (data: any) => mergeSet(colName, docId, data)),
        get: vi.fn(async () => readDoc(colName, docId)),
      }),
      where: (field: string, op: string, val: any) => ({
        limit: (n: number) => ({
          get: async () => ({ empty: true, docs: [] }),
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

// `captureErrorSnapshot` is the operator-alert boundary: a return/reattempt
// must never reach it (finding 16), while a genuinely unknown status must.
vi.mock("../src/core/errors", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core/errors")>();
  return {
    ...actual,
    captureErrorSnapshot: vi.fn(async () => "err_test_snapshot"),
  };
});

import {
  eventTimestampMs,
  handleDispatchWebhook,
} from "../src/modules/dispatch/dispatch.webhooks";
import { computeHmacSha256 } from "../src/core/security";
import { captureErrorSnapshot } from "../src/core/errors";
import { config } from "../src/config/env";

const TEST_BORZO_WEBHOOK_SECRET = "test_borzo_whsec_vitest_only";

const snapshotSpy = vi.mocked(captureErrorSnapshot);

function seedOrder(id: string, extra: Record<string, any> = {}) {
  savedDocs[`orders/${id}`] = { ...defaultOrder(), ...extra };
}

function docOf(id: string): any {
  return savedDocs[`orders/${id}`];
}

function keysWithPrefix(prefix: string): string[] {
  return Object.keys(savedDocs).filter((k) => k.startsWith(prefix));
}

const borzoSig = (rawBody: string) => computeHmacSha256(rawBody, TEST_BORZO_WEBHOOK_SECRET);

const savedConfig = {
  borzo: { ...config.borzo },
  shadowfax: { ...config.shadowfax },
};

beforeEach(() => {
  config.borzo = { ...savedConfig.borzo };
  config.borzo.webhookSecret = TEST_BORZO_WEBHOOK_SECRET;
  config.shadowfax = { ...savedConfig.shadowfax };

  for (const k of Object.keys(savedDocs)) delete savedDocs[k];
  snapshotSpy.mockClear();
});

describe("dispatch webhook hardening (findings 3, 8, 10, 16)", () => {
  it("parks re-attemptably: a parked event writes status 'parked' and self-heals on redelivery without duplicating the review row (finding 3)", async () => {
    // Order exists and is bound to BZ-HEAL-1, but the dispatch_order_map write
    // has NOT landed yet — the exact race the audit describes.
    seedOrder("ord_heal", {
      deliveryStatus: "dispatched",
      dispatchProvider: "borzo",
      dispatchOrderId: "BZ-HEAL-1",
    });

    const payload = { event: "DELIVERED", order_id: "BZ-HEAL-1", timestamp: Date.now() };
    const raw = JSON.stringify(payload);

    // Parked AND retry-requested: without the non-2XX answer Borzo would stop
    // retrying and the race below could never heal on its own.
    await expect(
      handleDispatchWebhook("borzo", raw, borzoSig(raw), payload)
    ).rejects.toMatchObject({ code: "DISPATCH_WEBHOOK_RETRY" });

    // No resolution possible yet → parked, order untouched.
    expect(docOf("ord_heal").deliveryStatus).toBe("dispatched");
    expect(docOf("ord_heal").dispatchWebhookEvent).toBeUndefined();

    const parkKeys = keysWithPrefix("unmatched_dispatch_events/");
    expect(parkKeys).toHaveLength(1);
    expect(savedDocs[parkKeys[0]]).toMatchObject({
      reason: "no_matching_order",
      status: "needs_review",
    });

    // The dedup doc must record the PARK, not `processed` — otherwise the
    // identical redelivery below is dropped forever and the event never heals.
    const dedupKey = `dispatch_webhook_events/dwe_borzo_DELIVERED_BZ-HEAL-1_`;
    const dedupKeys = keysWithPrefix(dedupKey);
    expect(dedupKeys).toHaveLength(1);
    expect(savedDocs[dedupKeys[0]]).toMatchObject({
      status: "parked",
      parkReason: "no_matching_order",
    });

    // The map write lands; Borzo redelivers the byte-identical body.
    savedDocs["dispatch_order_map/BZ-HEAL-1"] = { orderId: "ord_heal", provider: "borzo" };
    await handleDispatchWebhook("borzo", raw, borzoSig(raw), payload);

    // Re-attempted (not dedup-skipped) and now resolved.
    expect(docOf("ord_heal").deliveryStatus).toBe("delivered");
    expect(savedDocs[dedupKeys[0]].status).toBe("processed");
    // The review row is idempotent — one row, never one per redelivery.
    expect(keysWithPrefix("unmatched_dispatch_events/")).toHaveLength(1);
  });

  it("settles a COD cash order on provider DELIVERED: collection stamp + pending correction, idempotent", async () => {
    seedOrder("ord_cod_delivered", {
      deliveryStatus: "in_transit",
      dispatchProvider: "borzo",
      dispatchOrderId: "BZ-COD-1",
      branchId: "b1",
      paymentChannel: "cash",
      paymentMethod: "cod",
      paymentStatus: "pending",
      payment: { method: "cod", status: "pending" },
      cashDuePaise: 10900,
      settlementEffectiveAtMs: Date.now() - 86_400_000,
    });
    savedDocs["dispatch_order_map/BZ-COD-1"] = { orderId: "ord_cod_delivered", provider: "borzo" };

    const payload = { event: "DELIVERED", order_id: "BZ-COD-1", timestamp: Date.now() };
    const raw = JSON.stringify(payload);
    await handleDispatchWebhook("borzo", raw, borzoSig(raw), payload);

    const doc = docOf("ord_cod_delivered");
    expect(doc.deliveryStatus).toBe("delivered");
    expect(doc.cashCollectedPaise).toBe(10900);
    expect(doc.paymentStatus).toBe("paid");
    expect(typeof doc.cashCompletedAtMs).toBe("number");
    expect(doc.settlementEffectiveAtMs).toBe(doc.cashCompletedAtMs);
    expect(doc.receiptEvidence).toMatchObject({ kind: "cash", paise: 10900, by: "server" });
    expect(doc.payment).toMatchObject({ method: "cod", status: "completed", cashCollectedPaise: 10900 });
    const monthKey = new Date(doc.cashCompletedAtMs).toISOString().slice(0, 7);
    expect(savedDocs[`settlement_versions/b1_${monthKey}`]?.pendingCorrections?.ord_cod_delivered).toMatchObject({ tender: "cash" });

    // A distinct redelivery of the same completion must not restamp/re-audit.
    const firstCompletedAtMs = doc.cashCompletedAtMs;
    const payload2 = { event: "DELIVERED", order_id: "BZ-COD-1", timestamp: Date.now() + 1000, note: "redelivery-check" };
    const raw2 = JSON.stringify(payload2);
    await handleDispatchWebhook("borzo", raw2, borzoSig(raw2), payload2);
    expect(docOf("ord_cod_delivered").cashCompletedAtMs).toBe(firstCompletedAtMs);
    expect(docOf("ord_cod_delivered").cashCollectedPaise).toBe(10900);
  });

  it("parks a hint for an order with no dispatch binding (unbound_order) and never flips its state (finding 8)", async () => {
    seedOrder("ord_unbound", { deliveryStatus: "ready" });

    // No dispatch_order_map entry for the attacker-chosen providerOrderId, so
    // resolution falls to the hint (client_order_id/COID-shaped) path.
    const payload = {
      event: "DELIVERED",
      order_id: "BZ-UNBOUND-1",
      merchant_order_id: "ord_unbound",
      timestamp: Date.now(),
    };
    const raw = JSON.stringify(payload);

    // Parked, and the provider is asked to retry: the callback may simply have
    // raced the dispatch_order_map write, and a 200 would end Borzo's retry
    // schedule (it retries until 2XX), leaving the order stuck.
    await expect(
      handleDispatchWebhook("borzo", raw, borzoSig(raw), payload)
    ).rejects.toMatchObject({ statusCode: 503, code: "DISPATCH_WEBHOOK_RETRY" });

    const doc = docOf("ord_unbound");
    expect(doc.deliveryStatus).toBe("ready"); // never resolved, never flipped
    expect(doc.dispatchWebhookEvent).toBeUndefined();
    expect(doc.status).toBe("ready");

    const parkKeys = keysWithPrefix("unmatched_dispatch_events/");
    expect(parkKeys).toHaveLength(1);
    expect(savedDocs[parkKeys[0]]).toMatchObject({ reason: "unbound_order" });

    const dedupKeys = keysWithPrefix("dispatch_webhook_events/dwe_borzo_DELIVERED_BZ-UNBOUND-1_");
    expect(dedupKeys).toHaveLength(1);
    expect(savedDocs[dedupKeys[0]]).toMatchObject({ status: "parked", parkReason: "unbound_order" });
  });

  it("does not claim 'rider assigned' when courier_assigned carries no courier (truthful status)", async () => {
    seedOrder("ord_nocourier", {
      deliveryStatus: "dispatched",
      dispatchProvider: "borzo",
      dispatchOrderId: "BZ-NOCOURIER-1",
    });
    savedDocs["dispatch_order_map/BZ-NOCOURIER-1"] = { orderId: "ord_nocourier", provider: "borzo" };

    const payload = {
      event: "COURIER_ASSIGNED",
      order_id: "BZ-NOCOURIER-1",
      timestamp: Date.now(),
    };
    const raw = JSON.stringify(payload);
    await handleDispatchWebhook("borzo", raw, borzoSig(raw), payload);

    const doc = docOf("ord_nocourier");
    // No rider identity in the payload => the customer view stays pending.
    expect(doc.delivery?.status).toBe("pending");
    expect(doc.riderName).toBeUndefined();
  });

  it("does not rewind an in_transit order on a late courier_assigned (no state rewind)", async () => {
    seedOrder("ord_moving", {
      deliveryStatus: "in_transit",
      dispatchProvider: "borzo",
      dispatchOrderId: "BZ-MOVING-1",
    });
    savedDocs["dispatch_order_map/BZ-MOVING-1"] = { orderId: "ord_moving", provider: "borzo" };

    const payload = {
      event: "COURIER_ASSIGNED",
      order_id: "BZ-MOVING-1",
      courier: { name: "Late Rider", phone: "918880000009" },
      timestamp: Date.now(),
    };
    const raw = JSON.stringify(payload);
    await handleDispatchWebhook("borzo", raw, borzoSig(raw), payload);

    expect(docOf("ord_moving").deliveryStatus).toBe("in_transit");
  });

  it("ignores a late non-DELIVERED callback on a cancelled order (no resurrection to dispatched) (finding 10)", async () => {
    seedOrder("ord_cancel", {
      deliveryStatus: "cancelled",
      dispatchProvider: "borzo",
      dispatchOrderId: "BZ-CAN-1",
      status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
    });
    savedDocs["dispatch_order_map/BZ-CAN-1"] = { orderId: "ord_cancel", provider: "borzo" };

    const payload = {
      event_datetime: new Date().toISOString(),
      event_type: "delivery_changed",
      delivery: {
        order_id: "BZ-CAN-1",
        status: "courier_assigned",
        client_order_id: "ord_cancel",
        courier: { name: "Amit", phone: "918880000001" },
      },
    };
    const raw = JSON.stringify(payload);
    await handleDispatchWebhook("borzo", raw, borzoSig(raw), payload);

    const doc = docOf("ord_cancel");
    expect(doc.deliveryStatus).toBe("cancelled"); // never rewound
    expect(doc.status).toMatchObject({ code: "CANCELLED", terminal: true });
    expect(doc.riderName).toBeUndefined(); // no rider identity written onto a cancelled order
    expect(keysWithPrefix("unmatched_dispatch_events/")).toHaveLength(0);
  });

  it("records a return_*/reattempt_* lifecycle status without raising an error snapshot (finding 16)", async () => {
    seedOrder("ord_ret", {
      deliveryStatus: "in_transit",
      dispatchProvider: "borzo",
      dispatchOrderId: "BZ-RET-1",
    });
    savedDocs["dispatch_order_map/BZ-RET-1"] = { orderId: "ord_ret", provider: "borzo" };

    for (const status of ["return_in_transit", "reattempt_scheduled"]) {
      const payload = { event: status, order_id: "BZ-RET-1", timestamp: Date.now() };
      const raw = JSON.stringify(payload);
      await handleDispatchWebhook("borzo", raw, borzoSig(raw), payload);
    }

    // Still traceable — one review row per distinct raw body.
    const parkKeys = keysWithPrefix("unmatched_dispatch_events/");
    expect(parkKeys).toHaveLength(2);
    for (const key of parkKeys) {
      expect(savedDocs[key]).toMatchObject({ reason: "unmapped_lifecycle_status" });
    }
    // ...but a documented normal-flow status is NOT an operator alert.
    expect(snapshotSpy).not.toHaveBeenCalled();
    expect(docOf("ord_ret").deliveryStatus).toBe("in_transit"); // untouched
  });

  it("still raises an error snapshot for a genuinely unknown event (control for the finding-16 assertion)", async () => {
    seedOrder("ord_ctl", { deliveryStatus: "in_transit" });
    savedDocs["dispatch_order_map/BZ-CTL-1"] = { orderId: "ord_ctl", provider: "borzo" };

    const payload = { event: "TELEPORTED", order_id: "BZ-CTL-1", timestamp: Date.now() };
    const raw = JSON.stringify(payload);
    await handleDispatchWebhook("borzo", raw, borzoSig(raw), payload);

    expect(keysWithPrefix("unmatched_dispatch_events/")).toHaveLength(1);
    expect(snapshotSpy).toHaveBeenCalledTimes(1);
  });

  it("ignores a late DELIVERED callback on a cancelled order (no cancelled -> delivered) (review on 39efc40)", async () => {
    seedOrder("ord_cancel_del", {
      deliveryStatus: "cancelled",
      dispatchProvider: "borzo",
      dispatchOrderId: "BZ-CAN-DEL-1",
      status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
    });
    savedDocs["dispatch_order_map/BZ-CAN-DEL-1"] = { orderId: "ord_cancel_del", provider: "borzo" };

    const payload = { event: "DELIVERED", order_id: "BZ-CAN-DEL-1", timestamp: Date.now() };
    const raw = JSON.stringify(payload);
    await handleDispatchWebhook("borzo", raw, borzoSig(raw), payload);

    // DELIVERED is exempt from the guard only as a re-confirm of an
    // ALREADY-delivered order. A cancelled delivery must never become a paid
    // delivery through a late callback.
    const doc = docOf("ord_cancel_del");
    expect(doc.deliveryStatus).toBe("cancelled");
    expect(doc.dispatchWebhookEvent).toBeUndefined();
    expect(doc.riderName).toBeUndefined();
    expect(keysWithPrefix("unmatched_dispatch_events/")).toHaveLength(0);
  });

  it("does not re-alert on a redelivery of an already-parked event (review on 39efc40)", async () => {
    seedOrder("ord_realert", { deliveryStatus: "dispatched", dispatchProvider: "borzo" });

    // No map row and no binding hint -> parks as `no_matching_order`.
    const payload = { event: "DELIVERED", order_id: "BZ-NOALERT-1", timestamp: Date.now() };
    const raw = JSON.stringify(payload);

    await expect(
      handleDispatchWebhook("borzo", raw, borzoSig(raw), payload)
    ).rejects.toMatchObject({ code: "DISPATCH_WEBHOOK_RETRY" });
    expect(snapshotSpy).toHaveBeenCalledTimes(1); // a first park is a real alert
    const parkKeys = keysWithPrefix("unmatched_dispatch_events/");
    expect(parkKeys).toHaveLength(1);

    // The provider retries the byte-identical body: re-attempted (finding 3) but
    // the operator is not alerted twice, and the review row stays single.
    await expect(
      handleDispatchWebhook("borzo", raw, borzoSig(raw), payload)
    ).rejects.toMatchObject({ code: "DISPATCH_WEBHOOK_RETRY" });
    expect(snapshotSpy).toHaveBeenCalledTimes(1);
    expect(keysWithPrefix("unmatched_dispatch_events/")).toHaveLength(1);
  });

  it("asks for a retry only when a real provider order is named - not for unreferenceable garbage", async () => {
    // Control for the retry signal: an event with no provider order and no hint
    // can never match, so it must park WITHOUT a retry request. 24h of retries
    // for an unmatchable body would be noise, not self-healing.
    const payload = { event: "DELIVERED", timestamp: Date.now() };
    const raw = JSON.stringify(payload);

    await handleDispatchWebhook("borzo", raw, borzoSig(raw), payload);

    const parkKeys = keysWithPrefix("unmatched_dispatch_events/");
    expect(parkKeys).toHaveLength(1);
    expect(savedDocs[parkKeys[0]]).toMatchObject({ reason: "no_order_reference" });
  });

  it("dedups a reserialized redelivery of the same event, but not different content (finding 15)", async () => {
    seedOrder("ord_reser", { deliveryStatus: "dispatched", dispatchProvider: "borzo" });

    // No map row and no binding hint -> parks as `no_matching_order`.
    const ts = Date.now();
    const payload = { event: "DELIVERED", order_id: "BZ-RESER-1", timestamp: ts };
    const rawA = JSON.stringify(payload);
    // The same event with the same values, reserialized: different key order.
    const rawB = `{"timestamp":${ts},"order_id":"BZ-RESER-1","event":"DELIVERED"}`;
    expect(rawB).not.toBe(rawA); // the bytes really do differ

    await expect(
      handleDispatchWebhook("borzo", rawA, borzoSig(rawA), payload)
    ).rejects.toMatchObject({ code: "DISPATCH_WEBHOOK_RETRY" });
    expect(keysWithPrefix("unmatched_dispatch_events/")).toHaveLength(1);
    expect(snapshotSpy).toHaveBeenCalledTimes(1);

    await expect(
      handleDispatchWebhook("borzo", rawB, borzoSig(rawB), payload)
    ).rejects.toMatchObject({ code: "DISPATCH_WEBHOOK_RETRY" });
    // One canonical dedup id -> one review row and one alert, not a second of each.
    // (Pre-fix the raw-byte hash made this a brand-new event.)
    expect(keysWithPrefix("unmatched_dispatch_events/")).toHaveLength(1);
    expect(snapshotSpy).toHaveBeenCalledTimes(1);

    // Content that genuinely differs is still a distinct event: canonicalising
    // must not merge real changes away. `courier` is inert here (it affects
    // neither the event name nor the provider order id).
    const payloadC = { ...payload, courier: { name: "Amit", phone: "918880000001" } };
    const rawC = JSON.stringify(payloadC);
    await expect(
      handleDispatchWebhook("borzo", rawC, borzoSig(rawC), payloadC)
    ).rejects.toMatchObject({ code: "DISPATCH_WEBHOOK_RETRY" });
    expect(keysWithPrefix("unmatched_dispatch_events/")).toHaveLength(2);
  });
});

describe("dispatch webhook tracking link is sanitized like the book adapters (W21-R6-03)", () => {
  async function allocate(opts: {
    orderId: string;
    providerOrderId: string;
    tracking: Record<string, any>;
  }): Promise<any> {
    seedOrder(opts.orderId, {
      deliveryStatus: "dispatched",
      dispatchProvider: "borzo",
      dispatchOrderId: opts.providerOrderId,
    });
    savedDocs[`dispatch_order_map/${opts.providerOrderId}`] = {
      orderId: opts.orderId,
      provider: "borzo",
    };
    const payload = {
      event: "COURIER_ASSIGNED",
      order_id: opts.providerOrderId,
      courier: { name: "Amit", phone: "918880000001" },
      ...opts.tracking,
      timestamp: Date.now(),
    };
    const raw = JSON.stringify(payload);
    await handleDispatchWebhook("borzo", raw, borzoSig(raw), payload);
    return docOf(opts.orderId);
  }

  it("drops javascript:/http:/blank tracking links instead of persisting them", async () => {
    const unsafe = ["javascript:alert(1)", "http://insecure.example/track", "   "];
    for (const [i, tracking] of unsafe.entries()) {
      const doc = await allocate({
        orderId: `ord_track_bad_${i}`,
        providerOrderId: `BZ-TRACK-BAD-${i}`,
        tracking: { tracking_url: tracking },
      });
      expect(doc.riderTrackingUrl).toBeUndefined();
      expect(doc.delivery?.trackingUrl).toBeUndefined();
    }
  });

  it("persists a trimmed https link in both fields", async () => {
    const doc = await allocate({
      orderId: "ord_track_ok",
      providerOrderId: "BZ-TRACK-OK-1",
      tracking: { tracking_url: " https://shadowfax.in/track/1 " },
    });
    expect(doc.riderTrackingUrl).toBe("https://shadowfax.in/track/1");
    expect(doc.delivery?.trackingUrl).toBe("https://shadowfax.in/track/1");
  });

  it("takes the first VALID candidate: an unsafe first field never shadows a usable later one", async () => {
    const doc = await allocate({
      orderId: "ord_track_first_valid",
      providerOrderId: "BZ-TRACK-FV-1",
      tracking: {
        tracking_url: "javascript:alert(1)",
        tracking_link: " https://shadowfax.in/track/2 ",
        track_url: "https://other.example/track/3",
      },
    });
    expect(doc.riderTrackingUrl).toBe("https://shadowfax.in/track/2");
    expect(doc.delivery?.trackingUrl).toBe("https://shadowfax.in/track/2");
  });
});

describe("Borzo callback rider identity: performer aliases", () => {
  function seedBound(orderId: string, providerOrderId: string): void {
    seedOrder(orderId, {
      deliveryStatus: "dispatched",
      dispatchProvider: "borzo",
      dispatchOrderId: providerOrderId,
    });
    savedDocs[`dispatch_order_map/${providerOrderId}`] = { orderId, provider: "borzo" };
  }

  it("reads name/phone from order.performer on an order callback", async () => {
    seedBound("ord_perf_order", "BZ-PERF-1");
    const payload = {
      event_datetime: new Date().toISOString(),
      event_type: "order_changed",
      order: {
        order_id: "BZ-PERF-1",
        status: "active",
        // Borzo's order payload names the courier `performer`; the book
        // adapter already treats it as a courier source.
        performer: { name: "Ravi", surname: "Kumar", phone: "918880000011" },
      },
    };
    const raw = JSON.stringify(payload);
    await handleDispatchWebhook("borzo", raw, borzoSig(raw), payload);

    const doc = docOf("ord_perf_order");
    expect(doc.riderName).toBe("Kumar Ravi");
    expect(doc.riderPhone).toBe("918880000011");
    expect(doc.delivery).toMatchObject({
      status: "rider_assigned",
      riderName: "Kumar Ravi",
      riderPhone: "918880000011",
    });
  });

  it("reads name/phone from delivery.performer on a delivery callback", async () => {
    seedBound("ord_perf_delivery", "BZ-PERF-2");
    const payload = {
      event_datetime: new Date().toISOString(),
      event_type: "delivery_changed",
      delivery: {
        order_id: "BZ-PERF-2",
        status: "courier_assigned",
        performer: { name: "Sana", phone: "918880000022" },
      },
    };
    const raw = JSON.stringify(payload);
    await handleDispatchWebhook("borzo", raw, borzoSig(raw), payload);

    const doc = docOf("ord_perf_delivery");
    expect(doc.riderName).toBe("Sana");
    expect(doc.riderPhone).toBe("918880000022");
    expect(doc.delivery?.status).toBe("rider_assigned");
  });

  it("never lets a performer fallback shadow an explicit driver/rider identity", async () => {
    seedBound("ord_perf_precedence", "BZ-PERF-3");
    const payload = {
      event: "COURIER_ASSIGNED",
      order_id: "BZ-PERF-3",
      timestamp: Date.now(),
      driver: { name: "Explicit Driver", phone: "918880000033" },
      performer: { name: "Fallback Performer", phone: "918880000044" },
      order: { performer: { name: "Nested Fallback", phone: "918880000055" } },
    };
    const raw = JSON.stringify(payload);
    await handleDispatchWebhook("borzo", raw, borzoSig(raw), payload);

    const doc = docOf("ord_perf_precedence");
    expect(doc.riderName).toBe("Explicit Driver");
    expect(doc.riderPhone).toBe("918880000033");
  });
});

describe("vendor event timestamps: naive IST is not read as server-local", () => {
  it("parses naive `YYYY-MM-DD HH:mm:ss` and `YYYY-MM-DDTHH:mm:ss` as IST", () => {
    const expected = Date.parse("2026-10-29T16:48:57+05:30");
    expect(eventTimestampMs({ event_datetime: "2026-10-29 16:48:57" })).toBe(expected);
    expect(eventTimestampMs({ event_datetime: "2026-10-29T16:48:57" })).toBe(expected);
    expect(eventTimestampMs({ event_datetime: "2026-10-29 16:48:57.250" })).toBe(
      Date.parse("2026-10-29T16:48:57.250+05:30")
    );
  });

  it("parses naive `YYYY-MM-DD HH:mm` (no seconds) and long fractions as IST", () => {
    expect(eventTimestampMs({ event_datetime: "2026-10-29 16:48" })).toBe(
      Date.parse("2026-10-29T16:48+05:30")
    );
    expect(eventTimestampMs({ event_datetime: "2026-10-29T16:48:57.123456" })).toBe(
      Date.parse("2026-10-29T16:48:57.123456+05:30")
    );
  });

  it("leaves explicit offsets and Z untouched", () => {
    for (const iso of [
      "2026-10-29T16:48:57+05:30",
      "2026-10-29T11:18:57Z",
      "2026-10-29T11:18:57.123Z",
      "2026-10-29T16:48:57.123456+05:30",
      "2026-10-29T11:18:57.123456Z",
      "2026-10-29T06:48:57-05:00",
    ]) {
      expect(eventTimestampMs({ event_datetime: iso })).toBe(Date.parse(iso));
    }
  });

  it("fails closed (null) for unparseable or absent timestamps", () => {
    expect(eventTimestampMs({ event_datetime: "not-a-date" })).toBeNull();
    expect(eventTimestampMs({ event_datetime: "2026-13-45 99:99:99" })).toBeNull();
    expect(eventTimestampMs({})).toBeNull();
    expect(eventTimestampMs({ event_datetime: {} })).toBeNull();
  });

  it("prefers the event's own clock and skips unparseable candidates", () => {
    // A CANCELLED snapshot carrying an older allot_time must be dated by
    // cancel_time; dating it by the allotment parked it `stale_event` forever.
    expect(
      eventTimestampMs({
        allot_time: "2026-10-29T15:00:00+05:30",
        cancel_time: "2026-10-29T16:00:00+05:30",
      })
    ).toBe(Date.parse("2026-10-29T16:00:00+05:30"));
    // A malformed high-priority candidate must not mask a valid later field.
    expect(
      eventTimestampMs({
        timestamp: { bogus: true },
        event_datetime: "2026-10-29T16:48:57+05:30",
      })
    ).toBe(Date.parse("2026-10-29T16:48:57+05:30"));
  });

  it("a fresh naive-IST Borzo callback is applied, not parked by the future-skew guard", async () => {
    seedOrder("ord_naive_ts", {
      deliveryStatus: "dispatched",
      dispatchProvider: "borzo",
      dispatchOrderId: "BZ-NAIVE-1",
    });
    savedDocs["dispatch_order_map/BZ-NAIVE-1"] = { orderId: "ord_naive_ts", provider: "borzo" };

    // "Now" in IST with no zone designator, formatted the naive way.
    const istNow = new Date(Date.now() + 5.5 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 19)
      .replace("T", " ");
    const payload = {
      event_datetime: istNow,
      event_type: "delivery_changed",
      delivery: {
        order_id: "BZ-NAIVE-1",
        status: "courier_assigned",
        courier: { name: "Naive Rider", phone: "918880000066" },
      },
    };
    const raw = JSON.stringify(payload);
    await handleDispatchWebhook("borzo", raw, borzoSig(raw), payload);

    expect(docOf("ord_naive_ts").riderName).toBe("Naive Rider");
    expect(keysWithPrefix("unmatched_dispatch_events/")).toHaveLength(0);
  });
});
