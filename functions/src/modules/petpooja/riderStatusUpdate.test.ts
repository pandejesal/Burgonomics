import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const h = vi.hoisted(() => {
  const docs: Record<string, any> = {};
  const restIds: Record<string, string> = {};
  let txQueue: Promise<unknown> = Promise.resolve();

  const clone = (v: any) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

  function makeRef(path: string) {
    return {
      id: path.split("/").pop(),
      path,
      async get() {
        return { exists: path in docs, data: () => clone(docs[path]), ref: makeRef(path) };
      },
      async set(data: any, opts?: any) {
        if (opts?.merge) {
          docs[path] = { ...(docs[path] || {}), ...clone(data) };
        } else {
          docs[path] = clone(data);
        }
      },
    };
  }

  const db = {
    collection: (name: string) => ({
      doc: (id: string) => makeRef(`${name}/${id}`),
    }),
    runTransaction: (fn: any) => {
      // Serialize transactions the way Firestore serializes contended writes.
      const next = txQueue.then(() =>
        fn({
          get: (ref: any) => ref.get(),
          set: (ref: any, data: any, opts: any) => ref.set(data, opts),
        })
      );
      txQueue = next.catch(() => undefined);
      return next;
    },
  };

  return { db, docs, restIds, clone };
});

vi.mock("../../core/firebase", () => ({ db: h.db }));
vi.mock("../branches/branchSecrets", () => ({
  loadPetpoojaStoreId: vi.fn(async (branchId: string) => h.restIds[branchId] || ""),
}));
vi.mock("firebase-functions/logger", () => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));

import { config } from "../../config/env";
import { getPetpoojaConfig } from "./client";
import {
  PETPOOJA_RIDER_STATUS_VALUES,
  buildPetpoojaRiderStatusBody,
  mapOrderToPetpoojaRiderStatus,
  petpoojaRiderStatusEligibility,
  pushPetpoojaRiderStatusForOrder,
  readPetpoojaRiderStatusAck,
  resetPetpoojaRiderInFlightForTests,
  resetPetpoojaRiderQueueForTests,
  flushPetpoojaRiderStatusPush,
  schedulePetpoojaRiderStatusPush,
} from "./riderStatusUpdate";

function courierOrder(overrides: Record<string, any> = {}) {
  return {
    id: "ord_1",
    branchId: "hl-road",
    fulfillment: "delivery",
    status: { code: "PREPARING", kind: "in_progress", terminal: false },
    deliveryStatus: "pending",
    petpoojaStatus: "synced",
    petpoojaOrderId: "pp_998877",
    ...overrides,
  };
}

const saved = {
  env: process.env.BURGONOMICS_ENV,
  enabled: config.petpooja.enabled,
  riderUrl: config.petpooja.riderStatusUrl,
  appKey: config.petpooja.appKey,
  appSecret: config.petpooja.appSecret,
  accessToken: config.petpooja.accessToken,
  mockPos: config.mock.petpoojaPos,
};

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  resetPetpoojaRiderInFlightForTests();
  resetPetpoojaRiderQueueForTests();
  for (const k of Object.keys(h.docs)) delete h.docs[k];
  for (const k of Object.keys(h.restIds)) delete h.restIds[k];
  h.restIds["hl-road"] = "135148";
  process.env.BURGONOMICS_ENV = "dev"; // non-strict runtime for unit doubles
  config.petpooja.enabled = true;
  config.petpooja.riderStatusUrl = "https://sandbox.petpooja.test/V1/rider_status_update";
  config.petpooja.appKey = "test_app_key";
  config.petpooja.appSecret = "test_app_secret_value";
  config.petpooja.accessToken = "test_access_token_value";
  config.mock.petpoojaPos = false;
  fetchMock = vi.fn(async () => ({
    status: 200,
    ok: true,
    text: async () =>
      JSON.stringify({ code: "200", message: "Rider status saved successfully.", success: "success" }),
  }));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  if (saved.env === undefined) delete process.env.BURGONOMICS_ENV;
  else process.env.BURGONOMICS_ENV = saved.env;
  config.petpooja.enabled = saved.enabled;
  config.petpooja.riderStatusUrl = saved.riderUrl;
  config.petpooja.appKey = saved.appKey;
  config.petpooja.appSecret = saved.appSecret;
  config.petpooja.accessToken = saved.accessToken;
  config.mock.petpoojaPos = saved.mockPos;
});

describe("pure builders & mapping (V2.1.0 §06)", () => {
  it("exposes the exact 4 vendor rider status values", () => {
    expect([...PETPOOJA_RIDER_STATUS_VALUES]).toEqual([
      "rider-assigned",
      "rider-arrived",
      "pickedup",
      "delivered",
    ]);
  });

  it("builds exact body with credentials, order_id string, outlet_id, rider_data and blank external_order_id", () => {
    const body = buildPetpoojaRiderStatusBody({
      orderId: "ordDoc99",
      outletId: "135148",
      status: "rider-assigned",
      riderName: "Ravi",
      riderPhone: "9999999999",
      credentials: { appKey: "k", appSecret: "s", accessToken: "t" },
    });
    expect(body).toEqual({
      app_key: "k",
      app_secret: "s",
      access_token: "t",
      order_id: "ordDoc99",
      outlet_id: "135148",
      status: "rider-assigned",
      rider_data: { rider_name: "Ravi", rider_phone_number: "9999999999" },
      external_order_id: "",
    });
  });

  it("ack reader accepts documented 200 body and refuses failed/SQS/non-2xx", () => {
    expect(readPetpoojaRiderStatusAck(200, { code: "200", success: "success", message: "ok" }).ok).toBe(true);
    expect(readPetpoojaRiderStatusAck(200, { code: "200", success: "failed" }).ok).toBe(false);
    expect(readPetpoojaRiderStatusAck(200, { code: "400", success: "failed", message: "Order Id not found." }).ok).toBe(false);
    expect(readPetpoojaRiderStatusAck(200, { MessageId: "sqs-msg-1", ResponseMetadata: { RequestId: "x" } }).ok).toBe(false);
    expect(readPetpoojaRiderStatusAck(500, { code: "200", success: "success" }).ok).toBe(false);
    expect(readPetpoojaRiderStatusAck(200, null).ok).toBe(false);
  });

  it("maps persisted delivery statuses to the 4 vendor statuses and never maps cancellations", () => {
    const base = { riderName: "Amit", riderPhone: "+919876543210" };
    expect(mapOrderToPetpoojaRiderStatus({ ...base, deliveryStatus: "dispatched", delivery: { status: "rider_assigned" } })?.status).toBe("rider-assigned");
    expect(mapOrderToPetpoojaRiderStatus({ ...base, deliveryStatus: "dispatched", delivery: { status: "at_pickup" } })?.status).toBe("rider-arrived");
    // Stale riderArrivedAtStore flag from a previous booking is NOT used when deliveryStatus/delivery say dispatched/rider_assigned.
    expect(mapOrderToPetpoojaRiderStatus({ ...base, deliveryStatus: "dispatched", delivery: { status: "rider_assigned" }, riderArrivedAtStore: true })?.status).toBe("rider-assigned");
    expect(mapOrderToPetpoojaRiderStatus({ ...base, deliveryStatus: "driver_arrived" })?.status).toBe("rider-arrived");
    expect(mapOrderToPetpoojaRiderStatus({ ...base, deliveryStatus: "in_transit", status: { code: "OUT_FOR_DELIVERY" } })?.status).toBe("pickedup");
    expect(mapOrderToPetpoojaRiderStatus({ ...base, deliveryStatus: "delivered", status: { code: "DELIVERED" } })?.status).toBe("delivered");
    expect(mapOrderToPetpoojaRiderStatus({ ...base, deliveryStatus: "delivered", status: { code: "CANCELLED" } })).toBeNull();
    expect(mapOrderToPetpoojaRiderStatus({ ...base, deliveryStatus: "cancelled" })).toBeNull();
    // Missing rider identity never fabricates rider_data
    expect(mapOrderToPetpoojaRiderStatus({ deliveryStatus: "delivered" })).toBeNull();
    expect(mapOrderToPetpoojaRiderStatus({ ...base, riderPhone: "  ", deliveryStatus: "dispatched" })).toBeNull();
    // Non-rider statuses do not map
    expect(mapOrderToPetpoojaRiderStatus({ ...base, deliveryStatus: "pending" })).toBeNull();
  });

  it("eligibility matches enable_delivery: 0 courier lane only and POS acceptance", () => {
    expect(petpoojaRiderStatusEligibility(courierOrder()).eligible).toBe(true);
    expect(petpoojaRiderStatusEligibility(courierOrder({ fulfillment: "takeaway" })).eligible).toBe(false);
    expect(petpoojaRiderStatusEligibility(courierOrder({ fulfillmentType: "dinein" })).eligible).toBe(false);
    // Self-delivery (`manual_branch_terminal`) carries enable_delivery: 1 -> POS buttons own delivery
    expect(petpoojaRiderStatusEligibility(courierOrder({ dispatchType: "manual_branch_terminal" })).eligible).toBe(false);
    expect(petpoojaRiderStatusEligibility(courierOrder({ petpoojaStatus: "pending_retry", petpoojaOrderId: undefined })).eligible).toBe(false);
    expect(petpoojaRiderStatusEligibility(courierOrder({ petpoojaStatus: "failed" })).eligible).toBe(false);
  });
});

describe("pushPetpoojaRiderStatusForOrder", () => {
  it("POSTs the exact vendor body to riderStatusUrl with redirect:error and commits monotonic rank", async () => {
    h.docs["orders/ord_doc_1"] = courierOrder({
      deliveryStatus: "dispatched",
      riderName: "Ravi",
      riderPhone: "9876543210",
      delivery: { status: "rider_assigned" },
    });
    const res = await pushPetpoojaRiderStatusForOrder("ord_doc_1");
    expect(res).toEqual({ ok: true, status: "rider-assigned", orderId: "ord_doc_1" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as any;
    expect(url).toBe("https://sandbox.petpooja.test/V1/rider_status_update");
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("error");
    expect(JSON.parse(init.body)).toEqual({
      app_key: "test_app_key",
      app_secret: "test_app_secret_value",
      access_token: "test_access_token_value",
      order_id: "ord_doc_1",
      outlet_id: "135148",
      status: "rider-assigned",
      rider_data: { rider_name: "Ravi", rider_phone_number: "9876543210" },
      external_order_id: "",
    });
    const savedDoc = h.docs["orders/ord_doc_1"];
    expect(savedDoc.petpoojaRiderLastSentRank).toBe(1);
    expect(savedDoc.petpoojaRiderStatusInFlight).toBeNull();
    expect(savedDoc.updatedAt).toBeUndefined();
  });

  it("dedupes redeliveries and never sends a lower rank after a higher one", async () => {
    h.docs["orders/o1"] = courierOrder({ deliveryStatus: "in_transit", riderName: "R", riderPhone: "9876543210" });
    const r1 = await pushPetpoojaRiderStatusForOrder("o1");
    expect(r1.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Redelivered in_transit: 0 extra POSTs
    const r2 = await pushPetpoojaRiderStatusForOrder("o1");
    expect(r2.ok).toBe(false);
    expect(r2.skipped).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Out-of-order older dispatched event overwrites deliveryStatus (or stale doc): rank 1 <= 3 skipped
    h.docs["orders/o1"].deliveryStatus = "dispatched";
    h.docs["orders/o1"].delivery = { status: "rider_assigned" };
    const r3 = await pushPetpoojaRiderStatusForOrder("o1");
    expect(r3.ok).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("skips takeaway/dine-in/self-delivery/unpushed orders without calling fetch or writing tx fields", async () => {
    const cases: Array<[string, Record<string, any>]> = [
      ["takeaway", { fulfillment: "takeaway" }],
      ["self", { dispatchType: "manual_branch_terminal" }],
      ["unpushed", { petpoojaStatus: "pending_retry", petpoojaOrderId: undefined }],
      ["cancel", { deliveryStatus: "cancelled", status: { code: "CANCELLED" } }],
    ];
    for (const [key, over] of cases) {
      h.docs[`orders/${key}`] = courierOrder({ deliveryStatus: "delivered", riderName: "R", riderPhone: "9876543210", ...over });
      const res = await pushPetpoojaRiderStatusForOrder(key);
      expect(res.ok).toBe(false);
      expect(res.skipped).toBe(true);
    }
    expect(fetchMock).not.toHaveBeenCalled();
    for (const [key] of cases) {
      expect(h.docs[`orders/${key}`].petpoojaRiderLastSentRank).toBeUndefined();
    }
  });

  it("releases lease on 400/SQS/network failure without advancing rank and retries cleanly afterwards", async () => {
    h.docs["orders/retry1"] = courierOrder({
      deliveryStatus: "dispatched",
      riderName: "Ravi",
      riderPhone: "9876543210",
    });
    // First attempt: 200 with SQS body (unconfirmed)
    fetchMock.mockResolvedValueOnce({
      status: 200,
      ok: true,
      text: async () => JSON.stringify({ MessageId: "abc", ResponseMetadata: {} }),
    });
    const r1 = await pushPetpoojaRiderStatusForOrder("retry1");
    expect(r1.ok).toBe(false);
    expect(r1.skipped).toBe(false);
    expect(h.docs["orders/retry1"].petpoojaRiderLastSentRank).toBeUndefined();
    expect(h.docs["orders/retry1"].petpoojaRiderStatusInFlight).toBeNull();
    expect(String(h.docs["orders/retry1"].petpoojaRiderLastError)).not.toContain("test_app_secret_value");

    // Second attempt: HTTP 400 documented refusal
    fetchMock.mockResolvedValueOnce({
      status: 400,
      ok: false,
      text: async () => JSON.stringify({ code: "400", success: "failed", message: "Order Id not found." }),
    });
    const r2 = await pushPetpoojaRiderStatusForOrder("retry1");
    expect(r2.ok).toBe(false);
    expect(h.docs["orders/retry1"].petpoojaRiderLastSentRank).toBeUndefined();

    // Third attempt: documented success -> rank committed
    const r3 = await pushPetpoojaRiderStatusForOrder("retry1");
    expect(r3.ok).toBe(true);
    expect(h.docs["orders/retry1"].petpoojaRiderLastSentRank).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("never calls fetch when PETPOOJA_ENABLED=false or riderStatusUrl unset", async () => {
    h.docs["orders/off1"] = courierOrder({ deliveryStatus: "delivered", riderName: "R", riderPhone: "9876543210" });
    config.petpooja.enabled = false;
    const r1 = await pushPetpoojaRiderStatusForOrder("off1");
    expect(r1).toMatchObject({ ok: false, skipped: true });

    config.petpooja.enabled = true;
    config.petpooja.riderStatusUrl = "";
    const r2 = await pushPetpoojaRiderStatusForOrder("off1");
    expect(r2).toMatchObject({ ok: false, skipped: true, reason: "rider_url_not_configured" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses dev-hosted riderStatusUrl in strict production runtime", async () => {
    h.docs["orders/prod1"] = courierOrder({ deliveryStatus: "delivered", riderName: "R", riderPhone: "9876543210" });
    process.env.BURGONOMICS_ENV = "production";
    config.petpooja.riderStatusUrl = "https://qle1yy2ydc.execute-api.ap-southeast-1.amazonaws.com/V1/rider_status_update";
    expect(() => getPetpoojaConfig("riderStatus")).toThrow();
    const res = await pushPetpoojaRiderStatusForOrder("prod1");
    expect(res.ok).toBe(false);
    expect(res.skipped).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("unlinked branch restID fails closed without POSTing", async () => {
    h.docs["orders/nolink"] = courierOrder({ branchId: "unlinked_b", deliveryStatus: "delivered", riderName: "R", riderPhone: "9876543210" });
    const res = await pushPetpoojaRiderStatusForOrder("nolink");
    expect(res).toMatchObject({ ok: false, skipped: true, reason: "branch_rest_id_unlinked" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("schedulePetpoojaRiderStatusPush never throws and respects disabled bridge synchronously", async () => {
    config.petpooja.enabled = false;
    expect(() => schedulePetpoojaRiderStatusPush("ord_x")).not.toThrow();
    expect(() => schedulePetpoojaRiderStatusPush(undefined)).not.toThrow();
    expect(() => schedulePetpoojaRiderStatusPush("")).not.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rebook on a new dispatchGeneration starts a fresh rank ladder (Rider 2 rider-assigned is not blocked by Rider 1 rank)", async () => {
    h.docs["orders/rbk"] = courierOrder({
      dispatchGeneration: 1,
      deliveryStatus: "in_transit",
      riderName: "Rider1",
      riderPhone: "9811111111",
      delivery: { status: "in_transit" },
    });
    const r1 = await pushPetpoojaRiderStatusForOrder("rbk");
    expect(r1.ok).toBe(true);
    expect(h.docs["orders/rbk"].petpoojaRiderLastSentRank).toBe(3);

    // Rebook to generation 2 with Rider 2 (and stale riderArrivedAtStore true left over from before)
    h.docs["orders/rbk"] = {
      ...h.docs["orders/rbk"],
      dispatchGeneration: 2,
      dispatchOrderId: "pp_book_2",
      deliveryStatus: "dispatched",
      riderName: "Rider2",
      riderPhone: "9822222222",
      riderArrivedAtStore: true,
      delivery: { status: "rider_assigned", riderName: "Rider2", riderPhone: "9822222222" },
    };
    const r2 = await flushPetpoojaRiderStatusPush("rbk");
    expect(r2.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const body2 = JSON.parse((fetchMock.mock.calls[1][1] as any).body);
    expect(body2).toMatchObject({
      status: "rider-assigned",
      rider_data: { rider_name: "Rider2", rider_phone_number: "9822222222" },
    });
    expect(h.docs["orders/rbk"].petpoojaRiderLastSentRank).toBe(1);
    expect(h.docs["orders/rbk"].petpoojaRiderGen).toBe("2");
  });

  it("never drops a delivered nudge arriving while pickedup POST is in flight (coalescing flush)", async () => {
    h.docs["orders/term"] = courierOrder({
      dispatchGeneration: 5,
      deliveryStatus: "in_transit",
      riderName: "Ravi",
      riderPhone: "9876543210",
      delivery: { status: "in_transit" },
    });
    let resolveFirst!: () => void;
    const gate = new Promise<void>((r) => {
      resolveFirst = r;
    });
    fetchMock.mockImplementationOnce(async () => {
      await gate;
      return {
        status: 200,
        ok: true,
        text: async () => JSON.stringify({ code: "200", success: "success", message: "ok" }),
      };
    });

    const p1 = flushPetpoojaRiderStatusPush("term");
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // While pickedup POST is awaiting vendor response, order flips to delivered and a second nudge arrives:
    h.docs["orders/term"] = {
      ...h.docs["orders/term"],
      deliveryStatus: "delivered",
      status: { code: "DELIVERED", kind: "completed", terminal: true },
      delivery: { status: "delivered" },
    };
    const p2 = flushPetpoojaRiderStatusPush("term");
    resolveFirst();
    await Promise.all([p1, p2]);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const statuses = fetchMock.mock.calls.map((c) => JSON.parse((c[1] as any).body).status);
    expect(statuses).toEqual(["pickedup", "delivered"]);
    expect(h.docs["orders/term"].petpoojaRiderLastSentRank).toBe(4);
  });

  it("refuses rider status when petpoojaCancelStatus is active (orderCancel.ts field)", async () => {
    for (const cs of ["pending", "processing", "pending_retry", "cancelled", "pos_originated", "manual_required"]) {
      const key = `ord_cs_${cs}`;
      h.docs[`orders/${key}`] = courierOrder({
        deliveryStatus: "dispatched",
        riderName: "Ravi",
        riderPhone: "9876543210",
        petpoojaCancelStatus: cs,
      });
      const res = await pushPetpoojaRiderStatusForOrder(key);
      expect(res.ok).toBe(false);
      expect(res.skipped).toBe(true);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("stale attempt release does not clear a newer attempt's lease (token guard)", async () => {
    h.docs["orders/tok1"] = courierOrder({
      deliveryStatus: "dispatched",
      riderName: "Ravi",
      riderPhone: "9876543210",
    });
    // Simulate attempt A's slow fetch while another writer B replaces the in-flight token before A fails.
    fetchMock.mockImplementationOnce(async () => {
      h.docs["orders/tok1"].petpoojaRiderStatusInFlight = { token: "newer_token", rank: 2, status: "rider-arrived", atMs: Date.now() };
      return { status: 500, ok: false, text: async () => "{}" };
    });
    const res = await pushPetpoojaRiderStatusForOrder("tok1");
    expect(res.ok).toBe(false);
    // Newer lease survived untouched:
    expect(h.docs["orders/tok1"].petpoojaRiderStatusInFlight).toMatchObject({ token: "newer_token", rank: 2 });
  });
});
