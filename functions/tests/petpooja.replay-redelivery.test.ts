import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Review-5 round 2 hardening:
 *  1. a handler that answers a retryable status must release its replay claim
 *     so the vendor's identical redelivery can actually re-run the handler;
 *  2. an expired claim must be reclaimed when no Firestore TTL policy exists;
 *  3. a per-outlet token must resolve from a MENU PUSH's nested restID.
 */

const { mockDb, savedDocs, replayPrefix } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const replayPrefix = "petpooja_webhook_replays/";
  const clone = (value: any) => JSON.parse(JSON.stringify(value));

  const alreadyExists = () => {
    const err: any = new Error("Document already exists");
    err.code = 6;
    return err;
  };

  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    const exists = () => Object.prototype.hasOwnProperty.call(savedDocs, path);
    return {
      id,
      path,
      get: vi.fn(async () => ({
        exists: exists(),
        data: () => clone(savedDocs[path]),
      })),
      create: vi.fn(async (data: any) => {
        if (exists()) throw alreadyExists();
        savedDocs[path] = clone(data);
      }),
      set: vi.fn(async (data: any) => {
        savedDocs[path] = clone(data);
      }),
      delete: vi.fn(async () => {
        delete savedDocs[path];
      }),
    };
  };

  const mockDb: any = {
    collection: (col: string) => ({ doc: (id?: string) => docRef(col, id || "auto") }),
  };
  return { mockDb, savedDocs, replayPrefix };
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
import { guardPetpoojaReplay, petpoojaReplayKey } from "../src/core/petpoojaReplayGuard";

const GLOBAL_TOKEN = "global_pp_token";
const OUTLET_TOKEN = "outlet_x_token";
const OTHER_TOKEN = "outlet_y_token_is_also_global_fallback";
const STOCK_PATH = "/petpooja/stockWebhook";
const MENU_PATH = "/petpooja/menu-sync";

interface FakeResponse extends EventEmitter {
  statusCode: number;
  body?: unknown;
  status(code: number): FakeResponse;
  json(payload: unknown): FakeResponse;
}

function makeResponse(): FakeResponse {
  const res = new EventEmitter() as FakeResponse;
  res.statusCode = 200;
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (payload: unknown) => {
    res.body = payload;
    return res;
  };
  return res;
}

interface InvokeOptions {
  path?: string;
  handlerStatus?: number;
  rawBody?: string;
  /** Simulate a dropped connection: `close` fires without `finish`. */
  abortBeforeFinish?: boolean;
}

interface Invocation {
  status: number;
  code?: string;
  reachedHandler: boolean;
  tokenScope?: unknown;
  req: any;
}

async function invoke(
  body: any,
  headers: Record<string, string>,
  options: InvokeOptions = {}
): Promise<Invocation> {
  const req: any = {
    path: options.path ?? STOCK_PATH,
    headers,
    body,
    rawBody: options.rawBody ?? JSON.stringify(body),
  };
  const res = makeResponse();
  let guardPromise: Promise<void> | undefined;
  let reachedHandler = false;

  verifyPetpoojaAuth(req, res, () => {
    guardPromise = guardPetpoojaReplay(req, res, () => {
      reachedHandler = true;
      const status = options.handlerStatus ?? 200;
      res.status(status).json({ applied: status < 500 });
    });
  });
  if (guardPromise) await guardPromise;

  if (options.abortBeforeFinish) {
    res.emit("close");
  } else if (reachedHandler) {
    // Express emits `finish` after the handler writes its response.
    res.emit("finish");
  }
  // The release listener's delete is async; let its microtasks settle.
  await Promise.resolve();
  await Promise.resolve();

  return {
    status: res.statusCode,
    code: (res.body as { code?: string } | undefined)?.code,
    reachedHandler,
    tokenScope: req.petpoojaTokenScope,
    req,
  };
}

const replayRows = () => Object.entries(savedDocs).filter(([path]) => path.startsWith(replayPrefix));
const keyFor = (body: any, path = STOCK_PATH, headers: Record<string, string> = {}) =>
  petpoojaReplayKey({
    path,
    headers,
    body,
    rawBody: JSON.stringify(body),
  } as any).key;

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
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
  vi.restoreAllMocks();
});

describe("retryable deliveries release their replay claim", () => {
  const stockBody = { rest_id: "outlet_x", item_id: "sku_1", in_stock: 0 };
  const headers = { authorization: `Bearer ${GLOBAL_TOKEN}` };

  it("503 once -> claim removed -> identical redelivery reaches the handler", async () => {
    const first = await invoke(stockBody, headers, { handlerStatus: 503 });
    expect(first).toMatchObject({ status: 503, reachedHandler: true });
    expect(replayRows()).toHaveLength(0);

    const redelivery = await invoke(stockBody, headers, { handlerStatus: 200 });
    expect(redelivery).toMatchObject({ status: 200, reachedHandler: true });
    expect(replayRows()).toHaveLength(1);
  });

  it("a 2xx delivery keeps its claim and an identical redelivery still 409s", async () => {
    const first = await invoke(stockBody, headers, { handlerStatus: 200 });
    expect(first).toMatchObject({ status: 200, reachedHandler: true });
    expect(replayRows()).toHaveLength(1);

    const duplicate = await invoke(stockBody, headers, { handlerStatus: 200 });
    expect(duplicate).toMatchObject({
      status: 409,
      code: "REPLAY_DETECTED",
      reachedHandler: false,
    });
    expect(replayRows()).toHaveLength(1);
  });

  it("an aborted response keeps the claim instead of deleting it blindly", async () => {
    const aborted = await invoke(stockBody, headers, {
      handlerStatus: 503,
      abortBeforeFinish: true,
    });
    expect(aborted.reachedHandler).toBe(true);
    expect(replayRows()).toHaveLength(1);

    // A later, identical delivery must still be deduped, not silently applied.
    const retry = await invoke(stockBody, headers, { handlerStatus: 200 });
    expect(retry).toMatchObject({ status: 409, reachedHandler: false });
  });
});

describe("expired replay claims are reclaimed without a TTL policy", () => {
  const body = { restID: "outlet_x", order_id: "ord_expired", status: "Accept" };
  const headers = { authorization: `Bearer ${GLOBAL_TOKEN}` };

  it("applies an identical body when the stored expiresAt is in the past", async () => {
    savedDocs[`${replayPrefix}${keyFor(body)}`] = {
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    };

    const result = await invoke(body, headers, { path: "/petpooja/webhook" });
    expect(result).toMatchObject({ status: 200, reachedHandler: true });
    const rows = replayRows();
    expect(rows).toHaveLength(1);
    expect(Date.parse(rows[0][1].expiresAt)).toBeGreaterThan(Date.now());
  });

  it("keeps refusing an identical body while the claim is still active", async () => {
    savedDocs[`${replayPrefix}${keyFor(body)}`] = {
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };

    const result = await invoke(body, headers, { path: "/petpooja/webhook" });
    expect(result).toMatchObject({
      status: 409,
      code: "REPLAY_DETECTED",
      reachedHandler: false,
    });
    expect(replayRows()).toHaveLength(1);
  });
});

describe("menu-push per-outlet bearer binding", () => {
  const menuBody = { restaurants: [{ details: { menusharingcode: "outlet_x" } }] };

  beforeEach(() => {
    // The global fallback is deliberately ANOTHER outlet's token: admitting the
    // wrong one would mean the nested outlet id was not resolved at all.
    config.petpooja.webhookSecret = OTHER_TOKEN;
    config.petpooja.webhookTokens = { outlet_x: OUTLET_TOKEN };
  });

  it("admits outlet X's token carried for a nested menu restID", async () => {
    const result = await invoke(menuBody, { authorization: `Bearer ${OUTLET_TOKEN}` }, {
      path: MENU_PATH,
    });
    expect(result).toMatchObject({ status: 200, reachedHandler: true, tokenScope: "outlet" });
  });

  it("401s a different outlet's token (even when it is the global fallback)", async () => {
    const result = await invoke(menuBody, { authorization: `Bearer ${OTHER_TOKEN}` }, {
      path: MENU_PATH,
    });
    expect(result).toMatchObject({ status: 401, reachedHandler: false });
    expect(replayRows()).toHaveLength(0);
  });

  it("still falls back to the global token for an unmapped nested outlet", async () => {
    const unmapped = { restaurants: [{ details: { menusharingcode: "outlet_unmapped" } }] };
    const result = await invoke(unmapped, { authorization: `Bearer ${OTHER_TOKEN}` }, {
      path: MENU_PATH,
    });
    expect(result).toMatchObject({ status: 200, reachedHandler: true, tokenScope: "global" });
  });
});
