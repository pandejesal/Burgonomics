import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Review-5 finding 3: Shadowfax callbacks authenticate with a static shared
 * header, so a captured callback is replayable. Without a vendor timestamp the
 * callback is parked for review and NEVER applied. Borzo (body-bound HMAC) and
 * Porter remain on their existing paths.
 */

const { mockDb, savedDocs } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const mergeSet = (col: string, id: string, data: any) => {
    const path = `${col}/${id}`;
    savedDocs[path] = { ...(savedDocs[path] || {}), ...data };
  };
  const readDoc = (col: string, id: string) => {
    const snap: any = {
      exists: Object.prototype.hasOwnProperty.call(savedDocs, `${col}/${id}`),
      data: () => savedDocs[`${col}/${id}`],
      ref: {
        get: vi.fn(async () => readDoc(col, id)),
        set: vi.fn(async (data: any) => mergeSet(col, id, data)),
      },
    };
    return snap;
  };
  const mockDb: any = {
    collection: (col: string) => ({
      doc: (id: string) => ({
        id,
        get: vi.fn(async () => readDoc(col, id)),
        set: vi.fn(async (data: any) => mergeSet(col, id, data)),
      }),
      where: () => ({ limit: () => ({ get: async () => ({ empty: true, docs: [] }) }) }),
    }),
    runTransaction: vi.fn(async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
      })
    ),
  };
  return { mockDb, savedDocs };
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
  return { ...actual, captureErrorSnapshot: vi.fn(async () => "err_test_snapshot") };
});

import { handleDispatchWebhook } from "../src/modules/dispatch/dispatch.webhooks";
import { config } from "../src/config/env";

const SFX_SECRET = "unit_shadowfax_whsec";
const ORDER_ID = "ord_sfx_missing_ts";

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  config.shadowfax.webhookSecret = SFX_SECRET;
  // This suite calls the handler with the agreed static header value; the
  // compat arm is selected by the human contract flag.
  config.shadowfax.contractVerified = true;
  savedDocs[`orders/${ORDER_ID}`] = {
    id: ORDER_ID,
    branchId: "branch_1",
    deliveryStatus: "dispatched",
    dispatchProvider: "shadowfax",
    dispatchOrderId: "SFX-1",
    status: { code: "OUT_FOR_DELIVERY", kind: "active", terminal: false },
  };
  savedDocs["dispatch_order_map/SFX-1"] = { orderId: ORDER_ID, provider: "shadowfax" };
});

function parkedRows(): Array<[string, any]> {
  return Object.entries(savedDocs)
    .filter(([path]) => path.startsWith("unmatched_dispatch_events/"))
    .filter(([, value]) => value.reason === "missing_timestamp");
}

describe("Shadowfax timestamp-less callbacks", () => {
  it("parks a mapped state change with no timestamp and leaves the order untouched", async () => {
    const payload = {
      order_status: "DELIVERED",
      sfx_order_id: "SFX-1",
      client_order_id: ORDER_ID,
    };
    await handleDispatchWebhook("shadowfax", JSON.stringify(payload), SFX_SECRET, payload);

    expect(parkedRows()).toHaveLength(1);
    const dedup = Object.entries(savedDocs).find(([path]) =>
      path.startsWith("dispatch_webhook_events/")
    );
    expect(dedup?.[1]).toMatchObject({ status: "parked", parkReason: "missing_timestamp" });
    expect(savedDocs[`orders/${ORDER_ID}`].deliveryStatus).toBe("dispatched");
  });

  it("does not apply the missing-timestamp park when a vendor timestamp is present", async () => {
    const payload = {
      order_status: "SOME_FUTURE_STATUS",
      sfx_order_id: "SFX-1",
      client_order_id: ORDER_ID,
      allot_time: new Date().toISOString(),
    };
    await handleDispatchWebhook("shadowfax", JSON.stringify(payload), SFX_SECRET, payload);

    expect(parkedRows()).toEqual([]);
  });

  it("accepts cancel_time as the timestamp on a CANCELLED callback", async () => {
    const payload = {
      order_status: "CANCELLED",
      sfx_order_id: "SFX-1",
      client_order_id: ORDER_ID,
      cancel_time: new Date().toISOString(),
    };
    await handleDispatchWebhook("shadowfax", JSON.stringify(payload), SFX_SECRET, payload);

    // The documented CANCELLED body has no allot/delivery time. It must be
    // contained, not parked as an unverifiable timestamp-less event.
    expect(parkedRows()).toEqual([]);
  });

  it("still refuses a bad signature before any park", async () => {
    const payload = { order_status: "DELIVERED", sfx_order_id: "SFX-1", client_order_id: ORDER_ID };
    await expect(
      handleDispatchWebhook("shadowfax", JSON.stringify(payload), "wrong-secret", payload)
    ).rejects.toMatchObject({ statusCode: 401 });
    expect(parkedRows()).toEqual([]);
    expect(savedDocs[`orders/${ORDER_ID}`].deliveryStatus).toBe("dispatched");
  });
});
