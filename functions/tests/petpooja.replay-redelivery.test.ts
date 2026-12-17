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
  const clone = (value: any) =>
    value === undefined ? undefined : JSON.parse(JSON.stringify(value));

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
      set: vi.fn(async (data: any, options?: any) => {
        savedDocs[path] =
          options?.merge && exists() ? { ...savedDocs[path], ...clone(data) } : clone(data);
      }),
      update: vi.fn(async (data: any) => {
        savedDocs[path] = { ...(savedDocs[path] || {}), ...clone(data) };
      }),
      delete: vi.fn(async () => {
        delete savedDocs[path];
      }),
    };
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

/** Drain the microtask queue so pending fenced transactions settle. */
async function flushAsync(): Promise<void> {
  await new Promise<void>(resolve => setImmediate(resolve));
}

/**
 * Begin an invocation whose handler response is deferred, so a test can
 * interleave a second invoker between the first claim and its late
 * settlement (the owner-fence race).
 */
async function beginInvocation(
  body: any,
  headers: Record<string, string>,
  options: { path?: string } = {}
) {
  const req: any = {
    path: options.path ?? STOCK_PATH,
    headers,
    body,
    rawBody: JSON.stringify(body),
  };
  const res = makeResponse();
  let guardPromise: Promise<void> | undefined;
  let reached = false;
  verifyPetpoojaAuth(req, res, () => {
    guardPromise = guardPetpoojaReplay(req, res, () => {
      reached = true;
    });
  });
  if (guardPromise) await guardPromise;
  return {
    req,
    res,
    reached: () => reached,
    respond: async (status: number) => {
      res.status(status).json({ applied: status < 500 });
      res.emit("finish");
      await flushAsync();
    },
  };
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
  // The settlement listener's fenced transaction is async; let it settle.
  await flushAsync();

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

  it("reclaims an in-flight claim past inFlightExpiresAt even while the completed-record expiry is future", async () => {
    savedDocs[`${replayPrefix}${keyFor(body)}`] = {
      state: "claimed",
      claimOwner: "stale-owner",
      inFlightExpiresAt: new Date(Date.now() - 60_000).toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };

    const result = await invoke(body, headers, { path: "/petpooja/webhook" });
    expect(result).toMatchObject({ status: 200, reachedHandler: true });
    expect(replayRows()).toHaveLength(1);
    expect(replayRows()[0][1].claimOwner).not.toBe("stale-owner");
  });

  it("does not reclaim a completed record on its in-flight bound — only expiresAt governs it", async () => {
    savedDocs[`${replayPrefix}${keyFor(body)}`] = {
      state: "completed",
      claimOwner: "done-owner",
      inFlightExpiresAt: new Date(Date.now() - 60_000).toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };

    const result = await invoke(body, headers, { path: "/petpooja/webhook" });
    expect(result).toMatchObject({
      status: 409,
      code: "REPLAY_DETECTED",
      reachedHandler: false,
    });
    expect(replayRows()[0][1].claimOwner).toBe("done-owner");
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

describe("owner-fenced claim settlement", () => {
  const stockBody = { rest_id: "outlet_x", item_id: "sku_1", in_stock: 0 };
  const headers = { authorization: `Bearer ${GLOBAL_TOKEN}` };

  it("a late retryable release cannot delete the fresh claim that reclaimed the expired one", async () => {
    const path = `${replayPrefix}${keyFor(stockBody)}`;

    // Invoker A claims the delivery but its handler is still running.
    const a = await beginInvocation(stockBody, headers);
    expect(a.reached()).toBe(true);
    const ownerA = a.req.petpoojaReplayClaimOwner;
    expect(typeof ownerA).toBe("string");
    expect(savedDocs[path].claimOwner).toBe(ownerA);
    expect(savedDocs[path].state).toBe("claimed");

    // A's in-flight bound lapses (crashed/slow invoker); invoker B legitimately
    // reclaims the expired claim and completes the delivery.
    savedDocs[path] = {
      ...savedDocs[path],
      inFlightExpiresAt: new Date(Date.now() - 60_000).toISOString(),
    };
    const b = await beginInvocation(stockBody, headers);
    expect(b.reached()).toBe(true);
    const ownerB = b.req.petpoojaReplayClaimOwner;
    expect(ownerB).not.toBe(ownerA);
    expect(savedDocs[path].claimOwner).toBe(ownerB);
    await b.respond(200);
    expect(savedDocs[path]).toMatchObject({ claimOwner: ownerB, state: "completed" });

    // A finally answers retryable: its late release must be fenced off B's claim.
    await a.respond(503);
    expect(savedDocs[path]).toMatchObject({ claimOwner: ownerB, state: "completed" });

    // And the delivery is still deduped afterwards.
    const duplicate = await invoke(stockBody, headers, { handlerStatus: 200 });
    expect(duplicate).toMatchObject({
      status: 409,
      code: "REPLAY_DETECTED",
      reachedHandler: false,
    });
  });

  it("exposes the retryable release as an awaitable settlement promise", async () => {
    const inv = await beginInvocation(stockBody, headers);
    expect(inv.reached()).toBe(true);
    inv.res.status(503).json({ applied: false });
    inv.res.emit("finish");
    await inv.req.petpoojaReplaySettlement;
    expect(replayRows()).toHaveLength(0);
  });

  it("stamps a non-retryable finish completed under its own owner", async () => {
    const inv = await beginInvocation(stockBody, headers);
    await inv.respond(200);
    const rows = replayRows();
    expect(rows).toHaveLength(1);
    expect(rows[0][1]).toMatchObject({
      claimOwner: inv.req.petpoojaReplayClaimOwner,
      state: "completed",
    });
    expect(Date.parse(rows[0][1].expiresAt)).toBeGreaterThan(Date.now());
  });
});

describe("authenticated bare Get Store Status polls are not deduped", () => {
  it("passes the same authenticated {restID} body twice on /petpooja/webhook", async () => {
    const body = { restID: "outlet_x" };
    const headers = { authorization: `Bearer ${GLOBAL_TOKEN}` };

    const first = await invoke(body, headers, { path: "/petpooja/webhook" });
    const second = await invoke(body, headers, { path: "/petpooja/webhook" });

    expect(first).toMatchObject({ status: 200, reachedHandler: true, tokenScope: "global" });
    expect(second).toMatchObject({ status: 200, reachedHandler: true });
    expect(replayRows()).toHaveLength(0);
  });
});

describe("transaction failure fails closed (no non-transactional fallback)", () => {
  const stockBody = { rest_id: "outlet_x", item_id: "sku_1", in_stock: 0 };
  const headers = { authorization: `Bearer ${GLOBAL_TOKEN}` };

  it("a failed release transaction keeps the claim instead of deleting it unchecked", async () => {
    (mockDb.runTransaction as any).mockRejectedValueOnce(new Error("tx unavailable"));

    const first = await invoke(stockBody, headers, { handlerStatus: 503 });
    expect(first).toMatchObject({ status: 503, reachedHandler: true });
    // Claim kept (still `claimed`): the fallback read-check-then-delete is gone.
    expect(replayRows()).toHaveLength(1);
    expect(replayRows()[0][1].state).toBe("claimed");

    const duplicate = await invoke(stockBody, headers, { handlerStatus: 200 });
    expect(duplicate).toMatchObject({ status: 409, code: "REPLAY_DETECTED", reachedHandler: false });
  });

  it("a failed completion transaction keeps the claim in claimed state", async () => {
    (mockDb.runTransaction as any).mockRejectedValueOnce(new Error("tx unavailable"));

    const first = await invoke(stockBody, headers, { handlerStatus: 200 });
    expect(first).toMatchObject({ status: 200, reachedHandler: true });
    expect(replayRows()).toHaveLength(1);
    expect(replayRows()[0][1].state).toBe("claimed");
  });

  it("a failed reclaim transaction keeps the expired duplicate instead of reclaiming it", async () => {
    const body = { restID: "outlet_x", order_id: "ord_tx_reclaim", status: "Accept" };
    const expiredAt = new Date(Date.now() - 60_000).toISOString();
    savedDocs[`${replayPrefix}${keyFor(body)}`] = { expiresAt: expiredAt };
    (mockDb.runTransaction as any).mockRejectedValueOnce(new Error("tx unavailable"));

    const result = await invoke(body, headers, { path: "/petpooja/webhook" });
    expect(result).toMatchObject({ status: 409, code: "REPLAY_DETECTED", reachedHandler: false });
    expect(replayRows()).toHaveLength(1);
    expect(replayRows()[0][1].expiresAt).toBe(expiredAt);
  });

  it("without runTransaction an expired claim is not reclaimed (no unchecked delete)", async () => {
    const body = { restID: "outlet_x", order_id: "ord_no_tx", status: "Accept" };
    const expiredAt = new Date(Date.now() - 60_000).toISOString();
    savedDocs[`${replayPrefix}${keyFor(body)}`] = { expiresAt: expiredAt };
    const original = mockDb.runTransaction;
    mockDb.runTransaction = undefined;
    try {
      const result = await invoke(body, headers, { path: "/petpooja/webhook" });
      expect(result).toMatchObject({ status: 409, code: "REPLAY_DETECTED", reachedHandler: false });
    } finally {
      mockDb.runTransaction = original;
    }
    expect(replayRows()).toHaveLength(1);
    expect(replayRows()[0][1].expiresAt).toBe(expiredAt);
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

  it("401s the global token for an unmapped nested outlet when a per-outlet map is configured", async () => {
    const unmapped = { restaurants: [{ details: { menusharingcode: "outlet_unmapped" } }] };
    const result = await invoke(unmapped, { authorization: `Bearer ${OTHER_TOKEN}` }, {
      path: MENU_PATH,
    });
    expect(result).toMatchObject({ status: 401, reachedHandler: false });
    expect(replayRows()).toHaveLength(0);
  });

  it("preserves the global-token fallback for an unmapped nested outlet when the map is empty", async () => {
    config.petpooja.webhookTokens = {};
    const unmapped = { restaurants: [{ details: { menusharingcode: "outlet_unmapped" } }] };
    const result = await invoke(unmapped, { authorization: `Bearer ${OTHER_TOKEN}` }, {
      path: MENU_PATH,
    });
    expect(result).toMatchObject({ status: 200, reachedHandler: true, tokenScope: "global" });
  });
});
