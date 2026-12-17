import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Server } from "http";
import type { AddressInfo } from "net";

/**
 * KOT idempotency (client contract, 2026-12-01) — driven through the REAL
 * Express route (`POST /petpooja/pushOrder`) with the REAL service and an
 * in-memory Firestore, so the header parse and the dedupe are proved together.
 *
 * The Partner app stamps the push and every outbox replay of the same KOT with
 * `X-Idempotency-Key: kot-<orderId>` (httpGateway.kotIdempotencyKey). Before
 * this change the route never read the header, so the only thing standing
 * between a dropped response and a duplicate kitchen ticket was the
 * order-scoped acceptance marker.
 *
 * Pinned here:
 *   1. the same key on a replay of an ACCEPTED push answers from the recorded
 *      result and never reaches the vendor a second time;
 *   2. a DIFFERENT key after a non-accepted attempt is a new attempt and does
 *      reach the vendor;
 *   3. the SAME key after a non-accepted attempt ALSO reaches the vendor — the
 *      asymmetry is deliberate: the Partner outbox replays the same key
 *      precisely because the previous attempt never landed, so short-circuiting
 *      it would strand the ticket forever;
 *   4. a present but unusable key is a 400 before any lease, write or POST.
 */

vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  process.env.APP_CHECK_ENFORCEMENT = "";
});

const h = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};

  const verifyIdToken = vi.fn(async (token: string) => {
    if (token !== "staff-token") throw new Error("invalid token");
    return {
      uid: "staff_kot_idem",
      role: "branch_staff",
      branchIds: ["branch_idem_1"],
      email: "ops.idem@burgonomics.test",
    };
  });

  const clone = (v: any) => (v && typeof v === "object" ? JSON.parse(JSON.stringify(v)) : v);

  const mergeSet = (path: string, data: any, merge: boolean | undefined) => {
    savedDocs[path] =
      merge && savedDocs[path] ? { ...savedDocs[path], ...clone(data) } : clone(data);
  };

  const docRef = (colName: string, docId: string): any => {
    const path = `${colName}/${docId}`;
    const ref: any = {
      id: docId,
      path,
      get: async () => ({
        exists: Object.prototype.hasOwnProperty.call(savedDocs, path),
        id: docId,
        data: () => (savedDocs[path] ? clone(savedDocs[path]) : undefined),
        ref,
      }),
      set: async (data: any, opts?: any) => mergeSet(path, data, opts?.merge),
      update: async (data: any) => mergeSet(path, data, true),
    };
    return ref;
  };

  const emptyQuery: any = {
    where: () => emptyQuery,
    orderBy: () => emptyQuery,
    limit: () => emptyQuery,
    startAfter: () => emptyQuery,
    get: async () => ({ empty: true, docs: [] }),
  };

  const mockDb: any = {
    collection: (colName: string) => ({
      ...emptyQuery,
      doc: (docId?: string) => docRef(colName, docId as string),
    }),
    getAll: async (...refs: any[]) => Promise.all(refs.map((r: any) => r.get())),
    // Real-ish transaction: reads must precede writes.
    runTransaction: async (fn: any) => {
      let hasWritten = false;
      return fn({
        get: async (ref: any) => {
          if (hasWritten) {
            throw new Error(
              "Firestore transactions require all reads to be executed before all writes."
            );
          }
          return ref.get();
        },
        set: (ref: any, data: any, opts?: any) => {
          hasWritten = true;
          return ref.set(data, opts);
        },
        update: (ref: any, data: any) => {
          hasWritten = true;
          return ref.update(data);
        },
      });
    },
  };

  return { savedDocs, verifyIdToken, mockDb };
});

vi.mock("../src/core/firebase", () => ({
  db: h.mockDb,
  auth: { verifyIdToken: h.verifyIdToken },
  messaging: { send: vi.fn(async () => "msg"), sendEachForMulticast: vi.fn(async () => ({})) },
}));

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (value: unknown) => ({ union: value }),
    arrayRemove: (...values: unknown[]) => ({ remove: values }),
    delete: () => "MOCK_DELETE",
  };
  const firestoreFn: any = vi.fn(() => h.mockDb);
  firestoreFn.FieldValue = FieldValue;
  return {
    default: {
      firestore: firestoreFn,
      auth: vi.fn(() => ({ verifyIdToken: h.verifyIdToken })),
      messaging: vi.fn(() => ({ send: vi.fn(async () => "msg") })),
      appCheck: vi.fn(() => ({ verifyToken: vi.fn(async () => ({})) })),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore: firestoreFn,
    auth: vi.fn(() => ({ verifyIdToken: h.verifyIdToken })),
    messaging: vi.fn(() => ({ send: vi.fn(async () => "msg") })),
    appCheck: vi.fn(() => ({ verifyToken: vi.fn(async () => ({})) })),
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

vi.mock("../src/modules/notifications/fcm.service", () => ({
  dispatchFCM: vi.fn(async () => true),
}));

import { app } from "../src/index";
import { config } from "../src/config/env";

const BRANCH = "branch_idem_1";

let server: Server;
let baseUrl: string;
let posFetch: any;
/** What the next POS save_order answers. */
let nextPos: "accepted_id" | "rejected_in_band" = "accepted_id";

const posCalls = () =>
  posFetch.mock.calls.filter((call: any[]) => String(call[0]).includes("save_order")).length;

function seedOrder(orderId: string) {
  h.savedDocs[`branches/${BRANCH}`] = {
    name: "Idempotency Outlet",
    petpoojaStoreId: "res_idem_1",
    petpoojaTaxes: [
      { id: "3928", name: "CGST", rate: 2.5 },
      { id: "3929", name: "SGST", rate: 2.5 },
    ],
  };
  h.savedDocs[`products/prod_idem_${orderId}`] = {
    id: `prod_idem_${orderId}`,
    branchId: BRANCH,
    name: "Idempotency Burger",
    price: 199,
    inStock: true,
    petpoojaItemId: "7765862",
  };
  h.savedDocs[`orders/${orderId}`] = {
    id: orderId,
    branchId: BRANCH,
    customerId: "cust_idem_1",
    userId: "cust_idem_1",
    fulfillment: "takeaway",
    paymentMethod: "cod",
    // Server cash marker: a manual push is admitted only for server-confirmed
    // payment (#7) — this fixture is a legitimately admitted cash order.
    paymentChannel: "cash",
    paymentStatus: "completed",
    customerName: "Idempotency Customer",
    customerPhone: "+919825000333",
    items: [
      {
        id: "l1",
        productId: `prod_idem_${orderId}`,
        name: "Idempotency Burger",
        price: 199,
        quantity: 1,
      },
    ],
    pricing: { grandTotal: 199, gst: 9.48 },
    status: "pending",
  };
}

/** POST the staff KOT push, optionally with the client's idempotency key. */
function postPush(orderId: string, idempotencyKey?: string) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: "Bearer staff-token",
  };
  if (idempotencyKey !== undefined) headers["X-Idempotency-Key"] = idempotencyKey;
  return fetch(`${baseUrl}/petpooja/pushOrder`, {
    method: "POST",
    headers,
    body: JSON.stringify({ orderId }),
  });
}

beforeAll(async () => {
  const prevMock = config.mock.petpoojaPos;
  config.mock.petpoojaPos = false;

  const realFetch = globalThis.fetch;
  posFetch = vi.fn(async (url: any, init?: any) => {
    const target = String(url);
    // Requests to this suite's own Express server are the "client" calls.
    if (target.startsWith("http://127.0.0.1:")) return realFetch(url, init);
    if (!target.includes("save_order")) {
      throw new Error(`unexpected provider call in this suite: ${target}`);
    }
    if (nextPos === "rejected_in_band") {
      // The vendor's documented refusal: HTTP 200 with success:"0".
      return new Response(JSON.stringify({ success: "0", message: "invalid resID" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(
      JSON.stringify({
        success: "1",
        message: "Your order is saved.",
        restID: "res_idem_1",
        orderID: `pp_${Date.now()}`,
        code: 200,
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  });
  vi.stubGlobal("fetch", posFetch);

  server = app.listen(0);
  await new Promise<void>((resolve, reject) => {
    server.once("listening", () => resolve());
    server.once("error", reject);
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  (globalThis as any).__restoreIdemConfig = () => {
    config.mock.petpoojaPos = prevMock;
  };
});

afterAll(async () => {
  vi.unstubAllGlobals();
  (globalThis as any).__restoreIdemConfig?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  for (const key of Object.keys(h.savedDocs)) delete h.savedDocs[key];
  h.verifyIdToken.mockClear();
  posFetch.mockClear();
  nextPos = "accepted_id";
  // F06 + review-5 finding 1: ACTIVE users profile AND matching admins registry
  // role. The registry now also carries the branch scope the token mirrors.
  h.savedDocs["users/staff_kot_idem"] = { role: "branch_staff", active: true };
  h.savedDocs["admins/staff_kot_idem"] = {
    role: "branch_staff",
    branchIds: ["branch_idem_1"],
  };
});

describe("POST /petpooja/pushOrder honours the client idempotency key", () => {
  it("a replay with the same key answers from the recorded result: ONE vendor call", async () => {
    seedOrder("ord_idem_replay");

    const first = await postPush("ord_idem_replay", "kot-ord_idem_replay");
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ success: true });
    expect(posCalls()).toBe(1);

    // The acceptance write records the client key with its result, on the SAME
    // document the order-scoped dedupe reads.
    const afterFirst = h.savedDocs["orders/ord_idem_replay"];
    expect(afterFirst.petpoojaKotIdempotencyKey).toBe("kot-ord_idem_replay");
    expect(afterFirst.petpoojaKotIdempotencyResult).toBe(true);
    expect(afterFirst.petpoojaOrderId).toEqual(expect.any(String));

    // The client lost the response and replays the identical request. It must be
    // answered from the record — not POSTed to the POS a second time.
    const replay = await postPush("ord_idem_replay", "kot-ord_idem_replay");
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ success: true });
    expect(posCalls()).toBe(1);

    // Nothing was re-claimed or re-sent: the row still carries one acceptance.
    const afterReplay = h.savedDocs["orders/ord_idem_replay"];
    expect(afterReplay.petpoojaOrderId).toBe(afterFirst.petpoojaOrderId);
    expect(afterReplay.petpoojaStatus).toBe("synced");
  });

  it("a different key after a non-accepted attempt is a new attempt: TWO vendor calls", async () => {
    seedOrder("ord_idem_diffkey");

    // First attempt: the POS refuses in band, so nothing is at the kitchen and
    // no acceptance is recorded.
    nextPos = "rejected_in_band";
    const first = await postPush("ord_idem_diffkey", "kot-ord_idem_diffkey-a");
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ success: false });
    expect(posCalls()).toBe(1);
    expect(h.savedDocs["orders/ord_idem_diffkey"].petpoojaKotIdempotencyResult).toBeUndefined();

    // A different key is a different client request: it must reach the vendor.
    nextPos = "accepted_id";
    const second = await postPush("ord_idem_diffkey", "kot-ord_idem_diffkey-b");
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ success: true });
    expect(posCalls()).toBe(2);
  });

  it("the same key after a non-accepted attempt still reaches the vendor (outbox replay)", async () => {
    seedOrder("ord_idem_samekey_retry");

    nextPos = "rejected_in_band";
    const first = await postPush("ord_idem_samekey_retry", "kot-ord_idem_samekey_retry");
    expect(await first.json()).toEqual({ success: false });
    expect(posCalls()).toBe(1);

    // The Partner outbox replays with the SAME key precisely because the ticket
    // never landed. Short-circuiting it to the first (false) result would leave
    // the order unprintable forever, so acceptance — not key equality alone —
    // is what makes a replay a dedupe.
    nextPos = "accepted_id";
    const replay = await postPush("ord_idem_samekey_retry", "kot-ord_idem_samekey_retry");
    expect(await replay.json()).toEqual({ success: true });
    expect(posCalls()).toBe(2);
    expect(h.savedDocs["orders/ord_idem_samekey_retry"].petpoojaKotIdempotencyResult).toBe(true);
  });

  it("disabled bridge: an UNPAID manual push answers 503 and writes NO pending_retry", async () => {
    seedOrder("ord_idem_disabled_unpaid");
    const doc = h.savedDocs["orders/ord_idem_disabled_unpaid"];
    delete doc.paymentChannel;
    doc.paymentStatus = "pending";
    doc.paymentMethod = "online";
    doc.payment = { method: "online", status: "pending" };

    const prevEnabled = config.petpooja.enabled;
    config.petpooja.enabled = false;
    try {
      const res = await postPush("ord_idem_disabled_unpaid");
      expect(res.status).toBe(503);
      expect(posCalls()).toBe(0);
      // The route-catch queue is admission-gated: no durable stamp, so the
      // caller-less scheduler can never inherit this unadmitted ticket.
      expect(h.savedDocs["orders/ord_idem_disabled_unpaid"].petpoojaStatus).toBeUndefined();
    } finally {
      config.petpooja.enabled = prevEnabled;
    }
  });

  it("disabled bridge: an ADMITTED manual push still queues pending_retry durably", async () => {
    seedOrder("ord_idem_disabled_admitted");

    const prevEnabled = config.petpooja.enabled;
    config.petpooja.enabled = false;
    try {
      const res = await postPush("ord_idem_disabled_admitted");
      expect(res.status).toBe(503);
      expect(posCalls()).toBe(0);
      expect(h.savedDocs["orders/ord_idem_disabled_admitted"].petpoojaStatus).toBe(
        "pending_retry"
      );
    } finally {
      config.petpooja.enabled = prevEnabled;
    }
  });

  it("a present but unusable key is refused with 400 before any vendor call", async () => {
    seedOrder("ord_idem_badkey");

    const res = await postPush("ord_idem_badkey", "not a url safe key");
    expect(res.status).toBe(400);
    const body: any = await res.json();
    expect(String(body.error)).toContain("Invalid X-Idempotency-Key header");
    expect(posCalls()).toBe(0);
    // Nothing was claimed or written for the refused request.
    expect(h.savedDocs["orders/ord_idem_badkey"].petpoojaPushClaimedAt).toBeUndefined();
  });
});
