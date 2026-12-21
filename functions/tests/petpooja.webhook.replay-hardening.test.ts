import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Review-5 finding 2: the inbound bearer token must belong to the outlet named
 * in the payload, and an identical delivery must never be applied twice. The
 * replay guard is mounted after verifyPetpoojaAuth on all three POS routes.
 */

const { mockDb, savedDocs, writeLog, storeOutage } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const writeLog: Array<{ path: string; data: any }> = [];
  const storeOutage = { value: false };
  const clone = (value: any) =>
    value === undefined ? undefined : JSON.parse(JSON.stringify(value));

  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    const exists = () => Object.prototype.hasOwnProperty.call(savedDocs, path);
    const ref: any = {
      id,
      path,
      get: vi.fn(async () => ({
        exists: exists(),
        data: () => clone(savedDocs[path]),
      })),
      set: vi.fn(async (data: any, options?: any) => {
        savedDocs[path] =
          options?.merge && exists() ? { ...savedDocs[path], ...clone(data) } : clone(data);
        writeLog.push({ path, data: clone(data) });
      }),
      update: vi.fn(async (data: any) => {
        savedDocs[path] = { ...(savedDocs[path] || {}), ...clone(data) };
        writeLog.push({ path, data: clone(data) });
      }),
      delete: vi.fn(async () => {
        delete savedDocs[path];
      }),
      create: vi.fn(async (data: any) => {
        if (storeOutage.value) {
          const err: any = new Error("firestore store unavailable");
          err.code = "UNAVAILABLE";
          throw err;
        }
        if (exists()) {
          const err: any = new Error("Document already exists");
          err.code = 6;
          throw err;
        }
        savedDocs[path] = clone(data);
        writeLog.push({ path, data: clone(data) });
      }),
    };
    return ref;
  };

  const mockDb: any = {
    collection: (col: string) => ({ doc: (id?: string) => docRef(col, id || "auto") }),
    runTransaction: vi.fn(async (fn: any) => {
      const tx = {
        get: async (ref: any) => ref.get(),
        delete: async (ref: any) => {
          delete savedDocs[ref.path];
        },
        set: async (ref: any, data: any, options?: any) => {
          savedDocs[ref.path] =
            options?.merge && Object.prototype.hasOwnProperty.call(savedDocs, ref.path)
              ? { ...savedDocs[ref.path], ...clone(data) }
              : clone(data);
        },
        update: async (ref: any, data: any) => {
          savedDocs[ref.path] = { ...(savedDocs[ref.path] || {}), ...clone(data) };
        },
      };
      return fn(tx);
    }),
  };
  return { mockDb, savedDocs, writeLog, storeOutage };
});

vi.mock("firebase-admin", () => {
  const FieldValue = { serverTimestamp: () => "MOCK_TIMESTAMP" };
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

import { config } from "../src/config/env";
import { verifyPetpoojaAuth } from "../src/core/middleware";
import {
  guardPetpoojaReplay,
  parseReplayTimestamp,
  petpoojaReplayKey,
} from "../src/core/petpoojaReplayGuard";

const GLOBAL_TOKEN = "global_pp_token";
const TOKEN_A = "outlet_a_token";
const TOKEN_B = "outlet_b_token";
const PATH = "/petpooja/webhook";

async function invoke(
  body: any,
  headers: Record<string, string> = {},
  rawBody?: string,
  path: string = PATH
): Promise<{ status: number; code?: string; reachedHandler: boolean }> {
  const req: any = { path, headers, body, rawBody: rawBody ?? JSON.stringify(body) };
  let status = 0;
  let code: string | undefined;
  let passedAuth = false;
  let reachedHandler = false;
  const res: any = {
    status(value: number) {
      status = value;
      return {
        json(payload: any) {
          code = payload?.code;
          return res;
        },
      };
    },
  };
  verifyPetpoojaAuth(req, res, () => {
    passedAuth = true;
  });
  if (!passedAuth) return { status, code, reachedHandler };
  await guardPetpoojaReplay(req, res, () => {
    reachedHandler = true;
  });
  return { status, code, reachedHandler };
}

function replayRows(): Array<[string, any]> {
  return Object.entries(savedDocs).filter(([path]) =>
    path.startsWith("petpooja_webhook_replays/")
  );
}

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  writeLog.length = 0;
  storeOutage.value = false;
  config.petpooja.webhookSecret = GLOBAL_TOKEN;
  config.petpooja.webhookTokens = {};
  config.petpooja.webhookTokensError = null;
  delete process.env.PETPOOJA_REQUIRE_REPLAY_HEADERS;
});

afterEach(() => {
  config.petpooja.webhookSecret = "";
  config.petpooja.webhookTokens = {};
  config.petpooja.webhookTokensError = null;
  delete process.env.PETPOOJA_REQUIRE_REPLAY_HEADERS;
});

describe("per-outlet bearer binding", () => {
  it("refuses outlet A's token on an outlet B payload", async () => {
    config.petpooja.webhookTokens = { outlet_a: TOKEN_A, outlet_b: TOKEN_B };
    const body = { restID: "outlet_b", order_id: "ord_x", status: "Accept" };

    const denied = await invoke(body, { authorization: `Bearer ${TOKEN_A}` });
    expect(denied).toMatchObject({ status: 401, reachedHandler: false });
    expect(replayRows()).toEqual([]);

    const admitted = await invoke(body, { authorization: `Bearer ${TOKEN_B}` });
    expect(admitted.reachedHandler).toBe(true);
  });

  it("401s the global token for an unmapped outlet when a per-outlet map is configured (no global fallback)", async () => {
    config.petpooja.webhookTokens = { outlet_a: TOKEN_A };
    const result = await invoke(
      { restID: "outlet_new", order_id: "ord_y", status: "Accept" },
      { authorization: `Bearer ${GLOBAL_TOKEN}` }
    );
    expect(result).toMatchObject({ status: 401, reachedHandler: false });
    expect(replayRows()).toEqual([]);
  });

  it("401s a restID-less payload under the global token when a per-outlet map is configured", async () => {
    config.petpooja.webhookTokens = { outlet_a: TOKEN_A };
    const result = await invoke(
      { order_id: "ord_norest", status: "Accept" },
      { authorization: `Bearer ${GLOBAL_TOKEN}` }
    );
    expect(result).toMatchObject({ status: 401, reachedHandler: false });
  });

  it("preserves the global-token fallback when the per-outlet map is empty", async () => {
    config.petpooja.webhookTokens = {};
    const result = await invoke(
      { restID: "outlet_new", order_id: "ord_y", status: "Accept" },
      { authorization: `Bearer ${GLOBAL_TOKEN}` }
    );
    expect(result.reachedHandler).toBe(true);
  });

  it("denies every callback when the token map is malformed", async () => {
    config.petpooja.webhookTokensError = "PETPOOJA_WEBHOOK_TOKENS is not a valid restID -> token map";
    const result = await invoke(
      { restID: "outlet_a", status: "Accept" },
      { authorization: `Bearer ${GLOBAL_TOKEN}` }
    );
    expect(result).toMatchObject({ status: 401, reachedHandler: false });
    expect(replayRows()).toEqual([]);
  });
});

describe("durable replay defence", () => {
  it("applies a header-less legacy body once and refuses an exact duplicate", async () => {
    const body = { restID: "outlet_a", order_id: "ord_legacy", status: "Accept" };
    const headers = { authorization: `Bearer ${GLOBAL_TOKEN}` };

    const first = await invoke(body, headers);
    expect(first.reachedHandler).toBe(true);
    expect(replayRows()).toHaveLength(1);
    expect(replayRows()[0][1]).toMatchObject({
      replayGuard: "timestamp_absent",
      eventHeader: null,
      timestampHeader: null,
      state: "claimed",
    });
    expect(typeof replayRows()[0][1].claimOwner).toBe("string");
    expect(replayRows()[0][1].claimOwner.length).toBeGreaterThan(0);
    expect(Date.parse(replayRows()[0][1].inFlightExpiresAt)).toBeGreaterThan(Date.now());
    expect(Date.parse(replayRows()[0][1].expiresAt)).toBeGreaterThan(Date.now());

    const second = await invoke(body, headers);
    expect(second).toMatchObject({ status: 409, code: "REPLAY_DETECTED", reachedHandler: false });
    expect(replayRows()).toHaveLength(1);
  });

  it("refuses a stale timestamp header outside ±5 minutes", async () => {
    const stale = String(Date.now() - 6 * 60 * 1000);
    const result = await invoke(
      { restID: "outlet_a", order_id: "ord_stale", status: "Accept" },
      { authorization: `Bearer ${GLOBAL_TOKEN}`, "x-petpooja-timestamp": stale }
    );
    expect(result).toMatchObject({ status: 401, code: "STALE_REPLAY_TIMESTAMP", reachedHandler: false });
    expect(replayRows()).toEqual([]);
  });

  it("records a fresh timestamp and dedups a resend with the same header", async () => {
    const fresh = String(Date.now());
    const body = { restID: "outlet_a", order_id: "ord_fresh", status: "Accept" };
    const headers = {
      authorization: `Bearer ${GLOBAL_TOKEN}`,
      "x-petpooja-event-id": "evt_1",
      "x-petpooja-timestamp": fresh,
    };
    expect((await invoke(body, headers)).reachedHandler).toBe(true);
    expect(replayRows()[0][1]).toMatchObject({
      replayGuard: "timestamp_present",
      eventHeader: "evt_1",
      timestampHeader: fresh,
    });
    expect((await invoke(body, headers)).status).toBe(409);
  });

  it("dedups the same body even when event/timestamp headers are regenerated", async () => {
    const body = { restID: "outlet_a", order_id: "ord_regenerated", status: "Accept" };
    const firstHeaders = {
      authorization: `Bearer ${GLOBAL_TOKEN}`,
      "x-petpooja-event-id": "evt_first",
      "x-petpooja-timestamp": String(Date.now()),
    };
    const secondHeaders = {
      authorization: `Bearer ${GLOBAL_TOKEN}`,
      "x-petpooja-event-id": "evt_regenerated",
      "x-petpooja-timestamp": String(Date.now()),
    };
    // The dedup key is the raw body alone: regenerated unsigned headers
    // cannot mint a new key for the same delivery.
    expect(
      petpoojaReplayKey({ headers: secondHeaders, body, rawBody: JSON.stringify(body) } as any).key
    ).toBe(
      petpoojaReplayKey({ headers: firstHeaders, body, rawBody: JSON.stringify(body) } as any).key
    );

    expect((await invoke(body, firstHeaders)).reachedHandler).toBe(true);
    const second = await invoke(body, secondHeaders);
    expect(second).toMatchObject({
      status: 409,
      code: "REPLAY_DETECTED",
      reachedHandler: false,
    });
    expect(replayRows()).toHaveLength(1);
  });

  it("fails closed with 503 when the dedup store is unavailable", async () => {
    storeOutage.value = true;
    const result = await invoke(
      { restID: "outlet_a", order_id: "ord_outage", status: "Accept" },
      { authorization: `Bearer ${GLOBAL_TOKEN}` }
    );
    expect(result).toMatchObject({
      status: 503,
      code: "REPLAY_STORE_UNAVAILABLE",
      reachedHandler: false,
    });
    expect(replayRows()).toEqual([]);
  });

  it("hard-fails a header-less callback only when PETPOOJA_REQUIRE_REPLAY_HEADERS=true", async () => {
    process.env.PETPOOJA_REQUIRE_REPLAY_HEADERS = "true";
    const result = await invoke(
      { restID: "outlet_a", order_id: "ord_required", status: "Accept" },
      { authorization: `Bearer ${GLOBAL_TOKEN}` }
    );
    expect(result).toMatchObject({ status: 401, code: "REPLAY_HEADERS_REQUIRED", reachedHandler: false });
    expect(replayRows()).toEqual([]);
  });

  it("passes an authenticated bare Get Store Status poll on repeat (shape skip, not auth-flag skip)", async () => {
    const body = { restID: "outlet_a" };
    const headers = { authorization: `Bearer ${GLOBAL_TOKEN}` };

    const first = await invoke(body, headers);
    const second = await invoke(body, headers);

    expect(first.reachedHandler).toBe(true);
    expect(second.reachedHandler).toBe(true);
    expect(second.status).not.toBe(409);
    expect(replayRows()).toEqual([]);
  });

  it("audits an authenticated duplicate refusal once (replay_409, endpoint from path)", async () => {
    const body = { restID: "outlet_a", order_id: "ord_dup_audit", status: "Accept" };
    const headers = { authorization: `Bearer ${GLOBAL_TOKEN}` };

    expect((await invoke(body, headers)).reachedHandler).toBe(true);
    const duplicate = await invoke(body, headers);
    expect(duplicate).toMatchObject({ status: 409, code: "REPLAY_DETECTED" });

    const audits = writeLog.filter((e) => e.path.startsWith("pos_webhook_audits/"));
    expect(audits).toHaveLength(1);
    expect(audits[0].data).toMatchObject({
      endpoint: "/petpooja/webhook",
      outcome: "error",
      detail: "replay_409",
      restId: "outlet_a",
      orderId: "ord_dup_audit",
    });
  });

  it("derives the stock endpoint (and bounded item ref) for a duplicate audit row", async () => {
    const body = { rest_id: "outlet_a", item_id: "sku_1", in_stock: 0 };
    const headers = { authorization: `Bearer ${GLOBAL_TOKEN}` };

    expect((await invoke(body, headers, undefined, "/petpooja/stockWebhook")).reachedHandler).toBe(true);
    const duplicate = await invoke(body, headers, undefined, "/petpooja/stockWebhook");
    expect(duplicate.status).toBe(409);

    const audits = writeLog.filter((e) => e.path.startsWith("pos_webhook_audits/"));
    expect(audits).toHaveLength(1);
    expect(audits[0].data).toMatchObject({
      endpoint: "/petpooja/stockWebhook",
      outcome: "error",
      detail: "replay_409",
      restId: "outlet_a",
      itemId: "sku_1",
    });
  });

  it("parses epoch seconds, epoch milliseconds and ISO timestamps", () => {
    const now = Date.now();
    const seconds = parseReplayTimestamp(String(Math.floor(now / 1000)));
    expect(seconds).toBeGreaterThan(now - 1000);
    expect(seconds).toBeLessThanOrEqual(now);
    expect(parseReplayTimestamp(String(now))).toBe(now);
    expect(parseReplayTimestamp(new Date(now).toISOString())).toBe(now);
    expect(parseReplayTimestamp("not-a-date")).toBeNull();
  });

  it("pins zone-less timestamps to IST (+05:30) instead of the server's local zone", () => {
    const ist = Date.parse("2026-12-21T10:00:00+05:30");
    // Accepted naive forms: `YYYY-MM-DD HH:mm`, optional seconds and fraction.
    expect(parseReplayTimestamp("2026-12-21 10:00:00")).toBe(ist);
    expect(parseReplayTimestamp("2026-12-21T10:00")).toBe(ist);
    expect(parseReplayTimestamp("2026-12-21 10:00:00.250")).toBe(ist + 250);
    // An explicit zone is never re-interpreted.
    expect(parseReplayTimestamp("2026-12-21T10:00:00Z")).toBe(
      Date.UTC(2026, 11, 21, 10, 0, 0)
    );
    expect(parseReplayTimestamp("2026-12-21T10:00:00+02:00")).toBe(
      Date.UTC(2026, 11, 21, 8, 0, 0)
    );
    expect(parseReplayTimestamp("2026-12-21T10:00:00-05:00")).toBe(
      Date.UTC(2026, 11, 21, 15, 0, 0)
    );
  });
});
