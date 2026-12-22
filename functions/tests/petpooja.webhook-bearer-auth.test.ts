import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// Petpooja inbound callback authentication — STATIC BEARER TOKEN contract
// (vendor-confirmed 2026-12). These cases replace the old credential-less
// SHAPE admission:
//
//   * every callback except the documented bare `{restID}` Get Store Status
//     read must present `Authorization: Bearer <PETPOOJA_WEBHOOK_SECRET>`;
//   * a missing/wrong/malformed/wrong-scheme credential is answered 401 at the
//     gate, before the handler runs — so the order document is byte-identical
//     and no review/refund row is written;
//   * an unset secret fails closed (401), never open;
//   * Get Store Status stays credential-less, 200 and read-only;
//   * Petpooja sends NO event ids, so duplicate suppression is derived from the
//     callback (outlet + order + intent + payload hash) inside a 15-minute
//     freshness window, and distinct callbacks are never dropped.

const { mockDb, savedDocs, writeLog } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const writeLog: Array<{ path: string; data: any }> = [];
  let autoId = 0;

  const clone = (value: any) =>
    value === undefined ? undefined : JSON.parse(JSON.stringify(value));

  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: vi.fn(async () => ({
        exists: Object.prototype.hasOwnProperty.call(savedDocs, path),
        data: () => clone(savedDocs[path]),
        ref: docRef(col, id),
      })),
      set: vi.fn(async (data: any, opts?: any) => {
        writeLog.push({ path, data: clone(data) });
        savedDocs[path] =
          opts?.merge && savedDocs[path] ? { ...savedDocs[path], ...clone(data) } : clone(data);
      }),
      update: vi.fn(async (data: any) => {
        writeLog.push({ path, data: clone(data) });
        savedDocs[path] = { ...(savedDocs[path] || {}), ...clone(data) };
      }),
    };
  };

  const query = (col: string) => {
    const filters: Array<[string, string, any]> = [];
    const q: any = {
      where: (field: string, op: string, value: any) => {
        filters.push([field, op, value]);
        return q;
      },
      limit: () => q,
      get: vi.fn(async () => {
        const docs = Object.keys(savedDocs)
          .filter(
            (path) =>
              path.startsWith(`${col}/`) &&
              filters.every(([field, op, value]) =>
                op === "==" ? savedDocs[path]?.[field] === value : false
              )
          )
          .map((path) => {
            const id = path.slice(col.length + 1);
            return { id, ref: docRef(col, id), exists: true, data: () => clone(savedDocs[path]) };
          });
        return { docs, empty: docs.length === 0 };
      }),
    };
    return q;
  };

  const mockDb: any = {
    collection: (col: string) => ({
      doc: (id?: string) => docRef(col, id || `auto_${++autoId}`),
      where: query(col).where,
    }),
    runTransaction: vi.fn(async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
      })
    ),
  };

  return { mockDb, savedDocs, writeLog };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
    delete: () => "MOCK_DELETE",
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

import { config } from "../src/config/env";
import { verifyPetpoojaAuth } from "../src/core/middleware";
import { handlePetpoojaWebhook } from "../src/modules/petpooja/item86ingSync";

const REST = "31z58ciw0h";
const BRANCH = "branch_t1";
const TOKEN = "unit_pp_bearer_token";
const ORDER_ID = "ord_bearer_1";

const PENDING_STATUS = {
  code: "PENDING",
  label: "Pending",
  kind: "upcoming",
  terminal: false,
};

/**
 * Faithful stand-in for the real route wiring (`src/index.ts`):
 * `verifyPetpoojaAuth` first, and the handler runs ONLY when it calls next().
 * That is what makes a 401 here proof of "no handler execution".
 */
async function invokeWebhook(
  path: "/petpooja/webhook" | "/petpooja/stockWebhook" | "/petpooja/menu-sync",
  body: any,
  headers: Record<string, any> = {}
): Promise<{ status: number; body: any; reachedHandler: boolean }> {
  const req: any = { path, headers, body };
  let reachedHandler = false;
  let responseStatus = 0;
  let responseBody: any = undefined;

  const res: any = {
    status(code: number) {
      responseStatus = code;
      return {
        json(payload: any) {
          responseBody = payload;
          return res;
        },
      };
    },
  };

  verifyPetpoojaAuth(req, res, () => {
    reachedHandler = true;
  });

  if (!reachedHandler) return { status: responseStatus, body: responseBody, reachedHandler };

  try {
    const storeReply = await handlePetpoojaWebhook(body, {
      authenticated: req.petpoojaAuthenticated === true,
    });
    if (storeReply) {
      return {
        status: storeReply.httpStatus,
        body: storeReply.body,
        reachedHandler,
      };
    }
    return { status: 200, body: { status: "success" }, reachedHandler };
  } catch (err: any) {
    // Mirrors the route's catch: a handler failure is a 5xx, never a 2xx.
    return { status: 500, body: { error: err?.message || err }, reachedHandler };
  }
}

const seedLinkedOrder = (id = ORDER_ID, extra: Record<string, any> = {}) => {
  savedDocs[`branches/${BRANCH}`] = { petpoojaStoreId: REST, name: "HL Road" };
  // #15: Get Store Status fails closed without a linked storefront, so the
  // credential-less-read tests seed the gate doc they read back.
  savedDocs[`stores/store_t1`] = {
    id: "store_t1",
    partnerBranchId: BRANCH,
    petpoojaRestId: REST,
    isOpen: true,
  };
  savedDocs[`orders/${id}`] = {
    id,
    branchId: BRANCH,
    payment: { razorpayPaymentId: "pay_bearer_1" },
    status: { ...PENDING_STATUS },
    ...extra,
  };
};

const orderWrites = (id = ORDER_ID) =>
  writeLog.filter((entry) => entry.path === `orders/${id}`);

const parkRows = () =>
  Object.keys(savedDocs).filter((path) =>
    path.startsWith("unmatched_petpooja_orders/") ||
    path.startsWith("refunds/") ||
    path.startsWith("petpooja_stock_hints/")
  );

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  writeLog.length = 0;
  config.petpooja.webhookSecret = TOKEN;
  // A previously-configured legacy credential: the pre-bearer code admitted the
  // credential-less order callback by SHAPE whenever this was set, so the 401
  // cases below genuinely exercise the bearer gate instead of an unset-secret
  // coincidence.
  config.petpooja.appKey = "legacy_pp_app_key";
});

afterEach(() => {
  vi.useRealTimers();
  config.petpooja.webhookSecret = "";
  config.petpooja.appKey = "";
});

// ---------------------------------------------------------------------------
// 1. 401 on every non-Bearer credential, with byte-identical order state
// ---------------------------------------------------------------------------
describe("inbound callback authentication — 401 without the bearer token", () => {
  const DENIED_HEADERS: Array<[string, Record<string, any>]> = [
    ["no header", {}],
    ["wrong token", { authorization: "Bearer not-the-token" }],
    ["empty bearer", { authorization: "Bearer " }],
    ["bare scheme", { authorization: "Bearer" }],
    ["wrong scheme (Basic)", { authorization: `Basic ${TOKEN}` }],
    ["wrong scheme (Token)", { authorization: `Token ${TOKEN}` }],
    ["token without scheme", { authorization: TOKEN }],
    ["legacy app-key header", { "x-petpooja-token": "legacy_pp_app_key" }],
    ["legacy app-key as bearer", { authorization: "Bearer legacy_pp_app_key" }],
    ["content_key header", { content_key: TOKEN }],
    ["outbound access token as bearer", { authorization: "Bearer outbound-access-token" }],
    ["raw-body HMAC header", { "x-petpooja-signature": "deadbeef" }],
  ];

  it.each(DENIED_HEADERS)(
    "answers 401 for %s and never runs the handler",
    async (_label, headers) => {
      seedLinkedOrder();
      const before = JSON.stringify(savedDocs[`orders/${ORDER_ID}`]);

      const result = await invokeWebhook(
        "/petpooja/webhook",
        { order_id: ORDER_ID, restID: REST, orderID: ORDER_ID, status: "Accept" },
        headers
      );

      expect(result.status).toBe(401);
      expect(result.reachedHandler).toBe(false);
      // Byte-identical order document: no status, no POS binding, no replay marker.
      expect(JSON.stringify(savedDocs[`orders/${ORDER_ID}`])).toBe(before);
      expect(orderWrites()).toEqual([]);
      // Not even a review/refund row: a rejection writes nothing at all.
      expect(parkRows()).toEqual([]);
    }
  );

  it("names an invalid token as invalid instead of blaming a missing bearer header", async () => {
    // Petpooja's documented callback header is `x-petpooja-token`. A WRONG
    // value there used to be reported as a missing/malformed Authorization
    // bearer, which sent operators to the wrong cause.
    seedLinkedOrder();
    const wrongHeader = await invokeWebhook(
      "/petpooja/webhook",
      { order_id: ORDER_ID, restID: REST, orderID: ORDER_ID, status: "Accept" },
      { "x-petpooja-token": "not-the-token" }
    );
    expect(wrongHeader.status).toBe(401);
    expect(wrongHeader.reachedHandler).toBe(false);
    expect(JSON.stringify(wrongHeader.body)).toContain("Invalid Petpooja webhook token");

    const noCredential = await invokeWebhook(
      "/petpooja/webhook",
      { order_id: ORDER_ID, restID: REST, orderID: ORDER_ID, status: "Accept" },
      {}
    );
    expect(noCredential.status).toBe(401);
    expect(JSON.stringify(noCredential.body)).toContain("Missing Petpooja webhook token");
  });

  it("401s a contradictory terminal callback without cancelling or parking a refund", async () => {    seedLinkedOrder();
    const before = JSON.stringify(savedDocs[`orders/${ORDER_ID}`]);

    const result = await invokeWebhook(
      "/petpooja/webhook",
      { order_id: ORDER_ID, restID: REST, orderID: ORDER_ID, status: "Cancel", cancel_reason: "forged" },
      { authorization: "Bearer not-the-token" }
    );

    expect(result.status).toBe(401);
    expect(JSON.stringify(savedDocs[`orders/${ORDER_ID}`])).toBe(before);
    expect(savedDocs[`orders/${ORDER_ID}`].status).toEqual(PENDING_STATUS);
    expect(savedDocs[`refunds/refund_pos_cancel_${ORDER_ID}`]).toBeUndefined();
    expect(parkRows()).toEqual([]);
  });

  it("401s the sibling write routes too (stock + menu-sync)", async () => {
    const stock = await invokeWebhook(
      "/petpooja/stockWebhook",
      { rest_id: REST, item_id: "pp_item_1", in_stock: 0 },
      { authorization: "Bearer not-the-token" }
    );
    expect(stock.status).toBe(401);
    expect(stock.reachedHandler).toBe(false);

    const menu = await invokeWebhook(
      "/petpooja/menu-sync",
      { restaurants: [{ details: { menusharingcode: REST } }] },
      {}
    );
    expect(menu.status).toBe(401);
    expect(menu.reachedHandler).toBe(false);
    expect(parkRows()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 2. Get Store Status: credential-less, 200, no canonical write
// ---------------------------------------------------------------------------
describe("Get Store Status stays credential-less and read-only", () => {
  it("answers 200 for a bare {restID} with no credential and writes no canonical state", async () => {
    seedLinkedOrder();
    const before = JSON.stringify(savedDocs[`orders/${ORDER_ID}`]);
    const branchBefore = JSON.stringify(savedDocs[`branches/${BRANCH}`]);

    const result = await invokeWebhook("/petpooja/webhook", { restID: REST });

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      http_code: 200,
      status: "success",
      store_status: "1",
    });
    expect(JSON.stringify(savedDocs[`orders/${ORDER_ID}`])).toBe(before);
    expect(JSON.stringify(savedDocs[`branches/${BRANCH}`])).toBe(branchBefore);
    // The ONLY write is the non-canonical evidence row for the read itself.
    expect(writeLog.map((entry) => entry.path.split("/")[0])).toEqual([
      "petpooja_store_status_events",
    ]);
  });

  it("still 401s the same bare body on the sibling write routes", async () => {
    for (const path of ["/petpooja/stockWebhook", "/petpooja/menu-sync"] as const) {
      const result = await invokeWebhook(path, { restID: REST });
      expect(result.status).toBe(401);
      expect(result.reachedHandler).toBe(false);
    }
    expect(writeLog).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 3. The bearer token is the gate: a verified callback does apply
// ---------------------------------------------------------------------------
describe("bearer-authenticated callbacks apply", () => {
  it("advances the order on an Accept callback", async () => {
    seedLinkedOrder();

    const result = await invokeWebhook(
      "/petpooja/webhook",
      { order_id: ORDER_ID, restID: REST, orderID: ORDER_ID, status: "Accept" },
      { authorization: `Bearer ${TOKEN}` }
    );

    expect(result.status).toBe(200);
    const doc = savedDocs[`orders/${ORDER_ID}`];
    expect(doc.status).toMatchObject({ code: "CONFIRMED", terminal: false });
    expect(doc.petpoojaKitchenStatus).toBe("Accept");
    expect(doc.petpoojaStatus).toBe("synced");
    expect(parkRows()).toEqual([]);
    expect(typeof doc.petpoojaLastReplayKey).toBe("string");
    expect(doc.petpoojaLastReplayKey).toMatch(/^pr_[0-9a-f]{64}$/);
  });

  it("accepts the Bearer scheme case-insensitively (RFC 6750)", async () => {
    seedLinkedOrder();
    const result = await invokeWebhook(
      "/petpooja/webhook",
      { order_id: ORDER_ID, restID: REST, orderID: ORDER_ID, status: "Accept" },
      { authorization: `bearer ${TOKEN}` }
    );
    expect(result.status).toBe(200);
    expect(savedDocs[`orders/${ORDER_ID}`].status).toMatchObject({ code: "CONFIRMED" });
  });
});

// ---------------------------------------------------------------------------
// 4. Replay suppression (vendor sends no event ids)
// ---------------------------------------------------------------------------
describe("replay suppression for callbacks without event ids", () => {
  const accepted = {
    order_id: ORDER_ID,
    restID: REST,
    orderID: ORDER_ID,
    status: "Accept",
  };
  const headers = { authorization: `Bearer ${TOKEN}` };

  it("suppresses an exact duplicate inside the 15-minute window", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-02T10:00:00.000Z"));
    seedLinkedOrder();

    await invokeWebhook("/petpooja/webhook", accepted, headers);
    const firstKey = savedDocs[`orders/${ORDER_ID}`].petpoojaLastReplayKey;
    const firstAppliedAt = savedDocs[`orders/${ORDER_ID}`].petpoojaReplayAppliedAtMs;
    expect(orderWrites()).toHaveLength(1);

    // Same body 14 minutes later: a vendor redelivery, not new information.
    vi.setSystemTime(new Date("2026-12-02T10:14:00.000Z"));
    await invokeWebhook("/petpooja/webhook", accepted, headers);

    expect(orderWrites()).toHaveLength(1); // no second order write at all
    expect(savedDocs[`orders/${ORDER_ID}`].petpoojaLastReplayKey).toBe(firstKey);
    expect(savedDocs[`orders/${ORDER_ID}`].petpoojaReplayAppliedAtMs).toBe(firstAppliedAt);
  });

  it("re-applies idempotently once the window has passed", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-02T10:00:00.000Z"));
    seedLinkedOrder();

    await invokeWebhook("/petpooja/webhook", accepted, headers);
    const firstKey = savedDocs[`orders/${ORDER_ID}`].petpoojaLastReplayKey;
    const firstAppliedAt = savedDocs[`orders/${ORDER_ID}`].petpoojaReplayAppliedAtMs;
    expect(orderWrites()).toHaveLength(1);

    // 16 minutes later the marker is no longer authoritative: the callback is a
    // fresh application and must be applied again (idempotently — same status).
    vi.setSystemTime(new Date("2026-12-02T10:16:00.000Z"));
    await invokeWebhook("/petpooja/webhook", accepted, headers);

    expect(orderWrites()).toHaveLength(2);
    expect(savedDocs[`orders/${ORDER_ID}`].petpoojaLastReplayKey).toBe(firstKey);
    expect(savedDocs[`orders/${ORDER_ID}`].petpoojaReplayAppliedAtMs).toBeGreaterThan(
      firstAppliedAt
    );
    expect(savedDocs[`orders/${ORDER_ID}`].status).toMatchObject({ code: "CONFIRMED" });
  });

  it("never drops a legitimately distinct callback", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-02T10:00:00.000Z"));
    seedLinkedOrder();

    await invokeWebhook("/petpooja/webhook", accepted, headers);

    // Different intent (Ready) one second later: a distinct callback.
    vi.setSystemTime(new Date("2026-12-02T10:00:01.000Z"));
    await invokeWebhook(
      "/petpooja/webhook",
      {
        restID: REST,
        order_id: ORDER_ID,
        orderID: ORDER_ID,
        status: "5",
      },
      headers
    );
    expect(savedDocs[`orders/${ORDER_ID}`].status).toMatchObject({
      code: "READY_FOR_PICKUP",
    });
    expect(orderWrites()).toHaveLength(2);

    // Same intent but a different payload field: also distinct, applied again.
    vi.setSystemTime(new Date("2026-12-02T10:00:02.000Z"));
    await invokeWebhook(
      "/petpooja/webhook",
      { ...accepted, note: "counter re-confirmed" },
      headers
    );
    expect(orderWrites()).toHaveLength(3);
  });

  it("does not let a suppressed duplicate park a refund or rewrite POS state", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-02T10:00:00.000Z"));
    seedLinkedOrder();

    const cancel = {
      order_id: ORDER_ID,
      restID: REST,
      orderID: ORDER_ID,
      status: "Cancel",
      cancel_reason: "kitchen closed",
    };

    await invokeWebhook("/petpooja/webhook", cancel, headers);
    expect(savedDocs[`refunds/refund_pos_cancel_${ORDER_ID}`]).toMatchObject({
      status: "PENDING",
      reason: "POS_CANCELLED",
    });
    expect(orderWrites()).toHaveLength(1);

    vi.setSystemTime(new Date("2026-12-02T10:05:00.000Z"));
    await invokeWebhook("/petpooja/webhook", cancel, headers);

    expect(orderWrites()).toHaveLength(1);
    expect(parkRows().filter((path) => path.startsWith("refunds/"))).toEqual([
      `refunds/refund_pos_cancel_${ORDER_ID}`,
    ]);
  });
});

// ---------------------------------------------------------------------------
// 5. Missing secret fails closed (never open)
// ---------------------------------------------------------------------------
describe("unset PETPOOJA_WEBHOOK_SECRET fails closed", () => {
  it("401s every callback — even with a bearer header — and writes nothing", async () => {
    config.petpooja.webhookSecret = "";
    seedLinkedOrder();
    const before = JSON.stringify(savedDocs[`orders/${ORDER_ID}`]);

    for (const headers of [
      {},
      { authorization: "Bearer " },
      { authorization: "Bearer any-token" },
      { authorization: `Bearer ${TOKEN}` },
    ]) {
      const result = await invokeWebhook(
        "/petpooja/webhook",
        { order_id: ORDER_ID, restID: REST, orderID: ORDER_ID, status: "Accept" },
        headers
      );
      expect(result.status).toBe(401);
      expect(result.reachedHandler).toBe(false);
    }

    expect(JSON.stringify(savedDocs[`orders/${ORDER_ID}`])).toBe(before);
    expect(writeLog).toEqual([]);
  });

  it("keeps the read-only Get Store Status answer working with no secret", async () => {
    config.petpooja.webhookSecret = "";
    seedLinkedOrder();

    const result = await invokeWebhook("/petpooja/webhook", { restID: REST });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ status: "success", store_status: "1" });
    expect(writeLog.map((entry) => entry.path.split("/")[0])).toEqual([
      "petpooja_store_status_events",
    ]);
  });
});

// ---------------------------------------------------------------------------
// 6. Route wiring pin (source contract): all three inbound routes are gated
// ---------------------------------------------------------------------------
const indexSource = readFileSync(resolve(__dirname, "../src/index.ts"), "utf8");

describe("Petpooja inbound routes are bearer-gated", () => {
  it.each(["/petpooja/webhook", "/petpooja/stockWebhook", "/petpooja/menu-sync"])(
    "%s is registered with verifyPetpoojaAuth, guardPetpoojaReplay",
    (route) => {
      const match = indexSource.match(
        new RegExp(
          `app\\.post\\(\\s*"${route}"\\s*,\\s*verifyPetpoojaAuth\\s*,\\s*guardPetpoojaReplay\\s*,`
        )
      );
      expect(match, `${route} must use verifyPetpoojaAuth, guardPetpoojaReplay`).not.toBeNull();
    }
  );
});
