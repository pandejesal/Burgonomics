import { beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.PORTER_ENABLED = "true";
});

const h = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const snapshot = (path: string): any => {
    const id = path.split("/").pop() || "unknown";
    const get = vi.fn(async () => snapshot(path));
    const set = vi.fn(async (data: any, opts?: any) => {
      savedDocs[path] = opts?.merge ? { ...(savedDocs[path] || {}), ...data } : data;
    });
    return {
      id,
      exists: savedDocs[path] !== undefined,
      data: () => savedDocs[path],
      get,
      set,
      ref: { id, get, set },
    };
  };
  const db: any = {
    collection: (col: string) => ({
      doc: (id: string) => snapshot(`${col}/${id}`),
      where: () => ({ limit: () => ({ get: async () => ({ empty: true, docs: [] }) }) }),
    }),
    runTransaction: vi.fn(async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
      })
    ),
  };
  return { savedDocs, db };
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

vi.mock("../src/core/errors", () => ({ captureErrorSnapshot: vi.fn(async () => "snapshot") }));
vi.mock("../src/modules/notifications/fcm.service", () => ({
  dispatchFCM: vi.fn(async () => ({ successCount: 1 })),
}));

import { handlePorterWebhook } from "../src/modules/porter/porter.service";
import { dispatchFCM } from "../src/modules/notifications/fcm.service";
import { computeHmacSha256 } from "../src/core/security";
import { config } from "../src/config/env";

const SECRET = "test_porter_whsec_ordering";
const sig = (raw: string) => computeHmacSha256(raw, SECRET);

beforeEach(() => {
  for (const key of Object.keys(h.savedDocs)) delete h.savedDocs[key];
  config.porter.webhookSecret = SECRET;
  vi.mocked(dispatchFCM).mockClear();
});

function seed(orderId: string, extra: Record<string, any> = {}) {
  h.savedDocs[`orders/${orderId}`] = {
    branchId: "branch_1",
    porterOrderId: "PRT-ORD-1",
    deliveryStatus: "dispatched",
    ...extra,
  };
}

async function webhook(orderId: string, event: string, extra: Record<string, any> = {}) {
  const payload = {
    event,
    request_id: `REQ-${orderId}`,
    order_id: "PRT-ORD-1",
    timestamp: Date.now(),
    ...extra,
  };
  const raw = JSON.stringify(payload);
  await handlePorterWebhook(raw, sig(raw), payload);
}

describe("Porter cancel ordering and cause classification", () => {
  it("a late STARTED_DELIVERY cannot resurrect a rider-cancelled order into in_transit", async () => {
    seed("ord_cancelled", {
      deliveryStatus: "rider_cancelled",
      needsRebook: false,
      rebookTrigger: "carrier_cancelled",
    });

    await webhook("ord_cancelled", "STARTED_DELIVERY");

    const doc = h.savedDocs["orders/ord_cancelled"];
    expect(doc.deliveryStatus).toBe("rider_cancelled");
    expect(doc.status?.code).not.toBe("OUT_FOR_DELIVERY");
    expect(doc.porterWebhookEvent).toBeUndefined();
  });

  it("a cancelled order is terminal for every non-DELIVERED event", async () => {
    seed("ord_terminal_cancel", { deliveryStatus: "cancelled" });
    await webhook("ord_terminal_cancel", "DRIVER_ALLOCATED");
    expect(h.savedDocs["orders/ord_terminal_cancel"].deliveryStatus).toBe("cancelled");
    expect(h.savedDocs["orders/ord_terminal_cancel"].riderName).toBeUndefined();
  });

  it("a customer cancel never arms auto-rebook, even when Porter reports a rider cancel", async () => {
    seed("ord_customer_cancel", {
      customerCancelled: true,
      status: { code: "CANCELLED", kind: "cancelled", terminal: true },
    });

    await webhook("ord_customer_cancel", "RIDER_CANCELLED", {
      reason: "Cancelled by customer",
    });

    const doc = h.savedDocs["orders/ord_customer_cancel"];
    expect(doc.deliveryStatus).toBe("needs_review");
    expect(doc.needsRebook).toBe(false);
    expect(doc.rebookTrigger).toBe("customer_cancelled");
    expect(doc.status?.code).not.toBe("RIDER_CANCELLED");
    const alert = vi.mocked(dispatchFCM).mock.calls[0]?.[0] as any;
    expect(alert?.data).toMatchObject({ type: "dispatch_manual_review", needsRebook: "false" });
  });

  it("an unclassifiable cancel reason is parked for review, not auto-rebooked", async () => {
    seed("ord_unverified");
    await webhook("ord_unverified", "RIDER_CANCELLED");
    const doc = h.savedDocs["orders/ord_unverified"];
    expect(doc.needsRebook).toBe(false);
    expect(doc.rebookTrigger).toBe("cancellation_unverified");
  });

  it("a genuine carrier cancel keeps the existing auto-rebook flow", async () => {
    seed("ord_carrier");
    await webhook("ord_carrier", "NO_RIDERS_FOUND", { reason: "No riders available" });
    const doc = h.savedDocs["orders/ord_carrier"];
    expect(doc.deliveryStatus).toBe("rider_cancelled");
    expect(doc.needsRebook).toBe(true);
    expect(doc.rebookTrigger).toBe("carrier_cancelled");
    expect(doc.status).toMatchObject({ code: "RIDER_CANCELLED" });
  });

  it("allows an advancing DELIVERED at the same timestamp as IN_TRANSIT", async () => {
    seed("ord_porter_equal");
    const ts = Date.now() - 2000;
    const transit = JSON.stringify({
      event: "IN_TRANSIT",
      request_id: "REQ-ord_porter_equal",
      order_id: "PRT-ORD-1",
      timestamp: ts,
    });
    await handlePorterWebhook(transit, sig(transit), JSON.parse(transit));

    const deliver = JSON.stringify({
      event: "DELIVERED",
      request_id: "REQ-ord_porter_equal",
      order_id: "PRT-ORD-1",
      timestamp: ts,
    });
    await handlePorterWebhook(deliver, sig(deliver), JSON.parse(deliver));

    const doc = h.savedDocs["orders/ord_porter_equal"];
    expect(doc.deliveryStatus).toBe("delivered");
    expect(doc.status).toMatchObject({ code: "DELIVERED", terminal: true });
  });

  it("an older Porter timestamp cannot overwrite a newer applied event", async () => {
    seed("ord_clock");
    const newer = Date.now() - 1000;
    await webhook("ord_clock", "IN_TRANSIT");
    h.savedDocs["orders/ord_clock"].lastProviderEventAtMs = newer;

    const older = JSON.stringify({
      event: "RIDER_CANCELLED",
      request_id: "REQ-ord_clock",
      order_id: "PRT-ORD-1",
      timestamp: newer - 5000,
      reason: "No riders available",
    });
    await handlePorterWebhook(older, sig(older), JSON.parse(older));

    const doc = h.savedDocs["orders/ord_clock"];
    expect(doc.deliveryStatus).toBe("in_transit");
    expect(doc.lastProviderEventAtMs).toBe(newer);
  });
});
