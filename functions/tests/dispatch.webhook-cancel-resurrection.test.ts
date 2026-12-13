import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Regression pins for two courier-webhook defects in dispatch.webhooks.ts:
 *
 * 1. CANCEL RESURRECTION: after an active CARRIER cancel (rider_cancelled +
 *    needsRebook + carrier_cancelled), a late ALLOTTED/COURIER_ASSIGNED or
 *    DISPATCHED/PARCEL_PICKED_UP on the SAME booking flipped the order back to
 *    dispatched/in_transit (OUT_FOR_DELIVERY) — the cancelled booking came
 *    back to life with its old rider. Porter's webhook already fences this
 *    wind-down state; the Borzo/Shadowfax intake only fenced the needs_review
 *    containment half. A correlated-promotion rider_cancelled SIDECAR
 *    (needsRebook false, trigger null) is a live booking and must still
 *    progress — pinned as the positive control.
 *
 * 2. TERMINAL GUARD (cancelled-code shapes): terminalDeliveryStatus only
 *    recognised deliveryStatus delivered/cancelled, status.terminal===true, or
 *    kind "completed". A cancelled order stamped {code:"CANCELLED"} (or legacy
 *    string status "cancelled") without terminal/kind — a shape
 *    customerCancel's own terminal predicate accepts — was treated as LIVE:
 *    a late DELIVERED flipped it to DELIVERED and ran COD cash settlement on
 *    a cancelled/refunded order.
 *
 * Harness mirrors dispatch.webhook-boundary.fresh.test.ts (true-absence fake
 * Firestore, dispatchFCM spy, static-header Shadowfax contract).
 */

const { mockDb, savedDocs, defaultOrder } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const defaultOrder = () => ({
    branchId: "branch_ahmedabad_1",
    branchName: "Burgonomics CG Road",
    deliveryAddress: { full: "102, Shivalik Highstreet, Vastrapur", lat: 23.0338, lng: 72.5262 },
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
  const readDoc: any = (colName: string, docId: string) => {
    const rec = savedDocs[`${colName}/${docId}`];
    const snap: any = {
      exists: !!rec,
      data: () => (rec ? rec : undefined),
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
  return {
    ...actual,
    captureErrorSnapshot: vi.fn(async () => "err_test_snapshot"),
  };
});

vi.mock("../src/modules/notifications/fcm.service", () => ({
  dispatchFCM: vi.fn(async () => undefined),
}));

import { handleDispatchWebhook } from "../src/modules/dispatch/dispatch.webhooks";
import { config } from "../src/config/env";

const savedShadowfax = { ...config.shadowfax };

function seedOrder(id: string, extra: Record<string, any> = {}) {
  savedDocs[`orders/${id}`] = { ...defaultOrder(), ...extra };
}

function docOf(id: string): any {
  return savedDocs[`orders/${id}`];
}

const sfxWebhook = (payload: any) => {
  const withTimestamp = { timestamp: Date.now(), ...payload };
  return handleDispatchWebhook(
    "shadowfax",
    JSON.stringify(withTimestamp),
    config.shadowfax.webhookSecret,
    withTimestamp
  );
};

beforeEach(() => {
  config.shadowfax = { ...savedShadowfax };
  config.shadowfax.webhookSecret = "test_sfx_whsec_vitest_only";
  config.shadowfax.contractVerified = true;
  for (const k of Object.keys(savedDocs)) delete savedDocs[k];
});

describe("carrier-cancel wind-down: late progression events must not resurrect the booking", () => {
  it("NO_RIDERS_FOUND then late ALLOTTED + DISPATCHED stay rider_cancelled (no dispatched/in_transit rewind, no rider stamp)", async () => {
    seedOrder("ord_rz_carrier", {
      deliveryStatus: "dispatched",
      dispatchProvider: "shadowfax",
      dispatchOrderId: "SFX-RZ1",
    });
    savedDocs["dispatch_order_map/SFX-RZ1"] = {
      orderId: "ord_rz_carrier",
      provider: "shadowfax",
      branchId: "branch_ahmedabad_1",
    };

    await sfxWebhook({ sfx_order_id: "SFX-RZ1", order_status: "NO_RIDERS_FOUND" });
    expect(docOf("ord_rz_carrier")).toMatchObject({
      deliveryStatus: "rider_cancelled",
      needsRebook: true,
      rebookTrigger: "carrier_cancelled",
    });

    // Out-of-order vendor replay on the SAME (now cancelled) booking.
    await sfxWebhook({
      sfx_order_id: "SFX-RZ1",
      order_status: "ALLOTTED",
      rider_name: "Ghost Rider",
      rider_phone: "+91 90000 00000",
    });
    await sfxWebhook({ sfx_order_id: "SFX-RZ1", order_status: "DISPATCHED" });

    const order = docOf("ord_rz_carrier");
    expect(order.deliveryStatus).toBe("rider_cancelled");
    expect(order.status?.code).toBe("RIDER_CANCELLED"); // not OUT_FOR_DELIVERY
    expect(order.needsRebook).toBe(true);
    expect(order.rebookTrigger).toBe("carrier_cancelled");
    expect(order.riderName).toBeUndefined();
    expect(order.delivery?.status).toBe("rider_cancelled");
  });

  it("POSITIVE CONTROL: a promoted rider_cancelled SIDECAR (needsRebook false, trigger null) is a live booking — DISPATCHED still progresses to in_transit", async () => {
    seedOrder("ord_rz_sidecar", {
      deliveryStatus: "rider_cancelled",
      needsRebook: false,
      rebookTrigger: null,
      dispatchProvider: "shadowfax",
      dispatchOrderId: "SFX-RZ2",
    });
    savedDocs["dispatch_order_map/SFX-RZ2"] = {
      orderId: "ord_rz_sidecar",
      provider: "shadowfax",
      branchId: "branch_ahmedabad_1",
    };

    await sfxWebhook({ sfx_order_id: "SFX-RZ2", order_status: "DISPATCHED" });

    const order = docOf("ord_rz_sidecar");
    expect(order.deliveryStatus).toBe("in_transit");
    expect(order.status?.code).toBe("OUT_FOR_DELIVERY");
  });
});

describe("terminal guard: cancelled-code shapes are final (no DELIVERED resurrection, no COD settlement)", () => {
  it("DELIVERED on a {code:CANCELLED} order (no terminal/kind) flips nothing and settles no COD cash", async () => {
    seedOrder("ord_tc_cancelled", {
      status: { code: "CANCELLED", label: "Cancelled" },
      deliveryStatus: "dispatched",
      dispatchProvider: "shadowfax",
      dispatchOrderId: "SFX-TC1",
      paymentChannel: "cash",
      paymentStatus: "pending",
      payment: { method: "cod", status: "pending" },
      cashDuePaise: 10900,
      settlementEffectiveAtMs: Date.now() - 86_400_000,
    });
    savedDocs["dispatch_order_map/SFX-TC1"] = {
      orderId: "ord_tc_cancelled",
      provider: "shadowfax",
      branchId: "branch_ahmedabad_1",
    };

    await sfxWebhook({ sfx_order_id: "SFX-TC1", order_status: "DELIVERED" });

    const order = docOf("ord_tc_cancelled");
    expect(order.status?.code).toBe("CANCELLED");
    expect(order.deliveryStatus).toBe("dispatched");
    expect(order.cashCollectedPaise).toBeUndefined();
    expect(order.paymentStatus).toBe("pending");
    expect(order.deliveredAt).toBeUndefined();
  });

  it("legacy string status 'cancelled' is equally terminal: a late DISPATCHED does not stamp OUT_FOR_DELIVERY", async () => {
    seedOrder("ord_tc_str", {
      status: "cancelled",
      deliveryStatus: "dispatched",
      dispatchProvider: "shadowfax",
      dispatchOrderId: "SFX-TC2",
    });
    savedDocs["dispatch_order_map/SFX-TC2"] = {
      orderId: "ord_tc_str",
      provider: "shadowfax",
      branchId: "branch_ahmedabad_1",
    };

    await sfxWebhook({ sfx_order_id: "SFX-TC2", order_status: "DISPATCHED" });

    const order = docOf("ord_tc_str");
    expect(order.status).toBe("cancelled");
    expect(order.deliveryStatus).toBe("dispatched");
  });
});
