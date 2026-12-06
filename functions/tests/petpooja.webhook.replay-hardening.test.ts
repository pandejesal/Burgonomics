import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Review-5 finding 2: the inbound bearer token must belong to the outlet named
 * in the payload, and an identical delivery must never be applied twice. The
 * replay guard is mounted after verifyPetpoojaAuth on all three POS routes.
 */

const { mockDb, savedDocs, writeLog } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const writeLog: Array<{ path: string; data: any }> = [];
  const clone = (value: any) => JSON.parse(JSON.stringify(value));

  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: vi.fn(async () => ({
        exists: Object.prototype.hasOwnProperty.call(savedDocs, path),
        data: () => clone(savedDocs[path]),
      })),
      set: vi.fn(async (data: any) => {
        savedDocs[path] = clone(data);
        writeLog.push({ path, data: clone(data) });
      }),
      create: vi.fn(async (data: any) => {
        if (Object.prototype.hasOwnProperty.call(savedDocs, path)) {
          const err: any = new Error("Document already exists");
          err.code = 6;
          throw err;
        }
        savedDocs[path] = clone(data);
        writeLog.push({ path, data: clone(data) });
      }),
    };
  };

  const mockDb: any = {
    collection: (col: string) => ({ doc: (id?: string) => docRef(col, id || "auto") }),
  };
  return { mockDb, savedDocs, writeLog };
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
import { guardPetpoojaReplay, parseReplayTimestamp } from "../src/core/petpoojaReplayGuard";

const GLOBAL_TOKEN = "global_pp_token";
const TOKEN_A = "outlet_a_token";
const TOKEN_B = "outlet_b_token";
const PATH = "/petpooja/webhook";

async function invoke(
  body: any,
  headers: Record<string, string> = {},
  rawBody?: string
): Promise<{ status: number; code?: string; reachedHandler: boolean }> {
  const req: any = { path: PATH, headers, body, rawBody: rawBody ?? JSON.stringify(body) };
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

  it("falls back to the global token for an unmapped outlet", async () => {
    config.petpooja.webhookTokens = { outlet_a: TOKEN_A };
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
    });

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

  it("hard-fails a header-less callback only when PETPOOJA_REQUIRE_REPLAY_HEADERS=true", async () => {
    process.env.PETPOOJA_REQUIRE_REPLAY_HEADERS = "true";
    const result = await invoke(
      { restID: "outlet_a", order_id: "ord_required", status: "Accept" },
      { authorization: `Bearer ${GLOBAL_TOKEN}` }
    );
    expect(result).toMatchObject({ status: 401, code: "REPLAY_HEADERS_REQUIRED", reachedHandler: false });
    expect(replayRows()).toEqual([]);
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
});
