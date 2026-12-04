import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * HTTP surface hardening, findings 3, 5, 6 and 7.
 *
 * (3) Twelve catch blocks answered `{ error: err.message }`, echoing Firestore /
 *     provider text (two of them on the CREDENTIAL-LESS store-status admission,
 *     i.e. reachable by any caller who knows the URL). They now log the real
 *     error server-side and answer a fixed, endpoint-specific message + code.
 * (5) No JSON 404 and no JSON 500: an unknown path got Express's HTML page, and
 *     an uncaught throw got a stack trace in development. Both are JSON now.
 * (6) Authenticated/user-specific responses carry `Cache-Control: no-store,
 *     private`; /health and /config/app stay cacheable.
 * (7) `x-powered-by` is off and the three baseline security headers are set on
 *     every response.
 *
 * Drives the real app from src/index.ts. The datastore, the token verifier and
 * one notification service are doubles; nothing else is stubbed.
 */

vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  process.env.APP_CHECK_ENFORCEMENT = "";
  // Development is the WORST case for stack leakage: the error middleware must
  // stay opaque here too.
  process.env.NODE_ENV = "development";
});

/** The text a downstream failure carries — it must never reach the client. */
const DOWNSTREAM_DETAIL = "STUB_FIRESTORE_PERMISSION_DENIED_7f3a";

const h = vi.hoisted(() => {
  const verifyIdToken = vi.fn(async (token: string) => {
    if (token === "surface-user") return { uid: "uid_surface", role: "customer" };
    throw new Error("invalid token");
  });

  const docRef = (path: string): any => ({
    id: path.split("/").pop(),
    get: async () =>
      path.startsWith("users/") && !path.includes("/device_prefs/")
        ? { exists: true, data: () => ({ active: true }) }
        : { exists: false, data: () => undefined },
    set: async () => undefined,
    collection: (name: string) => collection(`${path}/${name}`),
  });

  const collection = (path: string): any => {
    const query: any = {
      doc: (id?: string) => docRef(`${path}/${id ?? "auto"}`),
      where: () => query,
      limit: () => query,
      orderBy: () => query,
      get: async () => ({ empty: true, size: 0, docs: [] }),
    };
    return query;
  };

  return { verifyIdToken, db: { collection } };
});

vi.mock("../src/core/firebase", () => ({
  db: h.db,
  auth: { verifyIdToken: h.verifyIdToken },
  messaging: {},
}));

// The one downstream throw used to prove finding 3: this service is the only
// importer of the module, so the mock cannot affect another route.
vi.mock("../src/modules/notifications/unregisterToken", () => ({
  unregisterDeviceToken: async () => {
    const err: any = new Error(DOWNSTREAM_DETAIL);
    err.stack = `Error: ${DOWNSTREAM_DETAIL}\n    at unregisterDeviceToken (src/modules/notifications/unregisterToken.ts:1:1)`;
    throw err;
  },
}));

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "UNIT_TIMESTAMP",
    arrayUnion: (value: unknown) => ({ union: value }),
    arrayRemove: (...values: unknown[]) => ({ remove: values }),
    delete: () => "DELETE",
  };
  const firestoreFn: any = vi.fn(() => h.db);
  firestoreFn.FieldValue = FieldValue;
  return {
    default: {
      firestore: firestoreFn,
      auth: vi.fn(() => ({ verifyIdToken: h.verifyIdToken })),
      messaging: vi.fn(() => ({})),
      appCheck: vi.fn(() => ({ verifyToken: vi.fn(async () => ({})) })),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore: firestoreFn,
    auth: vi.fn(() => ({ verifyIdToken: h.verifyIdToken })),
    messaging: vi.fn(() => ({})),
    appCheck: vi.fn(() => ({ verifyToken: vi.fn(async () => ({})) })),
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

import { apiErrorHandler } from "../src/index";
import { app } from "../src/index";

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server.once("listening", () => resolve());
    server.once("error", reject);
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("baseline security headers (finding 7)", () => {
  it("serves /health without x-powered-by and with nosniff, no-referrer and HSTS", async () => {
    const res = await fetch(`${baseUrl}/health`);
    expect(res.status).toBe(200);
    await res.text();

    expect(res.headers.get("x-powered-by")).toBeNull();
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("strict-transport-security")).toContain("max-age=");
  });
});

describe("cache policy (finding 6)", () => {
  it("marks an authenticated preferences read no-store, private", async () => {
    const res = await fetch(
      `${baseUrl}/notifications/preferences?installationId=install_surface_1`,
      { headers: { authorization: "Bearer surface-user" } }
    );
    expect(res.status).toBe(200);
    await res.text();
    expect(res.headers.get("cache-control")).toBe("no-store, private");
  });

  it("marks a user-specific coupon read no-store, private", async () => {
    const res = await fetch(`${baseUrl}/coupons/available`, {
      headers: { authorization: "Bearer surface-user" },
    });
    expect(res.status).toBe(200);
    await res.text();
    expect(res.headers.get("cache-control")).toBe("no-store, private");
  });

  it("leaves /health cacheable (no no-store header)", async () => {
    const res = await fetch(`${baseUrl}/health`);
    await res.text();
    expect(res.headers.get("cache-control")).toBeNull();
  });

  it("leaves the native-version bootstrap (/config/app) cacheable", async () => {
    const res = await fetch(`${baseUrl}/config/app`);
    expect(res.status).toBe(200);
    await res.text();
    expect(res.headers.get("cache-control")).toBeNull();
  });
});

describe("JSON 404 (finding 5)", () => {
  it("answers an unknown path with a JSON 404, not an HTML page", async () => {
    const res = await fetch(`${baseUrl}/no-such-route-anywhere`, {
      headers: { accept: "text/html" },
    });
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toMatchObject({ error: "Not found" });
    expect(res.headers.get("x-powered-by")).toBeNull();
  });
});

describe("JSON 500 without internals (findings 3 and 5)", () => {
  it("answers a downstream throw with a fixed body while logging the real error", async () => {
    const logged: unknown[][] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      logged.push(args);
    });

    const res = await fetch(`${baseUrl}/notifications/unregisterToken`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer surface-user",
      },
      body: JSON.stringify({ token: "device-token-surface-1" }),
    });

    const body = await res.json();
    expect(res.status).toBe(500);
    // Fixed, endpoint-specific contract...
    expect(body).toEqual({
      error: "Failed to unregister token",
      code: "TOKEN_UNREGISTER_FAILED",
    });
    // ...that leaks neither the message nor the stack of the downstream error.
    expect(JSON.stringify(body)).not.toContain(DOWNSTREAM_DETAIL);
    expect(JSON.stringify(body)).not.toContain("unregisterToken.ts");

    // ...while the server log DOES carry it, so the failure stays diagnosable.
    const loggedText = logged.map((args) => args.map((a) => String(a)).join(" ")).join("\n");
    expect(loggedText).toContain(DOWNSTREAM_DETAIL);
  });

  it("the error middleware itself is a 4-arg handler that answers opaque JSON", () => {
    const err: any = new Error("INTERNAL_DETAIL_should_not_leak");
    err.stack = "Error: INTERNAL_DETAIL_should_not_leak\n    at somewhere (src/secret.ts:1:1)";
    const logged: unknown[][] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      logged.push(args);
    });

    const res = {
      statusCode: 200,
      headersSent: false,
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
      setHeader: vi.fn(),
    } as any;

    apiErrorHandler(err, {} as any, res, vi.fn());

    expect(apiErrorHandler.length).toBe(4);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({ error: "Internal server error" });
    const body = JSON.stringify(res.json.mock.calls[0][0]);
    expect(body).not.toContain("INTERNAL_DETAIL_should_not_leak");
    expect(body).not.toContain("secret.ts");
    expect(
      logged.map((args) => args.map((a) => String(a)).join(" ")).join("\n")
    ).toContain("INTERNAL_DETAIL_should_not_leak");
  });
});

describe("raw error text is gone from the twelve public 5xx bodies (finding 3)", () => {
  const messages = [
    "Stock webhook failed",
    "Petpooja webhook failed",
    "Failed to create support ticket",
    "Failed to record feedback",
    "Failed to add message",
    "Failed to escalate ticket",
    "Failed to dispatch notification",
    "Failed to unregister token",
    "Failed to subscribe topics",
    "Failed to unsubscribe topics",
    "Failed to set custom claims",
    "Failed to verify bonus eligibility",
  ];

  it.each(messages)("does not answer %j with err.message", (message) => {
    const source = readFileSync(resolve(__dirname, "../src/index.ts"), "utf8");
    expect(source).not.toContain(`err.message || "${message}"`);
  });
});
