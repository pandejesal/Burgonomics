import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Server } from "http";
import type { AddressInfo } from "net";

/**
 * Cold-start budget: the heavy, route-specific stacks must NOT be in the module
 * graph of `src/index.ts`.
 *
 * A Functions v2 instance parses everything reachable from its entry module
 * before serving its first request, and each function instance is its own
 * process — so a module imported at the top of `index.ts` is parsed on EVERY
 * cold start even when that instance only serves order creation or a Razorpay
 * webhook. Four stacks are needed by a slice of the routes only and are now
 * imported inside the handler / scheduler body:
 *
 *   • `modules/porter/porter.service`            (~2,100 lines, retired lane),
 *   • `modules/dispatch` (router + webhooks)     (barrel binds 3 adapters),
 *   • `modules/settlements/*`                    (`/settlements/*`, schedulers),
 *   • `modules/petpooja/testRunner`              (debug-only sandbox relay).
 *
 * HOW THIS IS PROVED — not by reading the source, by watching the loader. Each
 * module is `vi.mock`ed with a factory that records the first import and then
 * returns the REAL module (`importOriginal`), so the mock is a pure spy and the
 * route still runs production code. A factory only fires when some importer
 * actually requests the module, which makes it an exact "was this parsed?"
 * probe:
 *
 *   1. after `import { app }` nothing is recorded → not in the cold-start graph;
 *   2. after a hot route (`/health`) nothing is recorded → serving an unrelated
 *      request does not pull them in either;
 *   3. one representative route per stack records exactly its own module and
 *      answers with its real contract → the deferred import resolves.
 */

vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  process.env.APP_CHECK_ENFORCEMENT = "";
  // Porter must stay retired for the typed-refusal case below (matches the
  // production default); the petpooja bearer token lets the hot POS webhook
  // reach its handler instead of stopping at the auth gate.
  delete process.env.PORTER_ENABLED;
  process.env.PETPOOJA_WEBHOOK_SECRET = "coldstart_pp_token";
});

const h = vi.hoisted(() => {
  /** First-import order, in the order the loaders ran. */
  const loaded: string[] = [];

  const docs = new Map<string, any>();
  const verifyIdToken = vi.fn(async (token: string) => {
    if (token === "brand-token") return { uid: "u_brand", role: "brand_owner" };
    if (token === "staff-token") return { uid: "u_staff", role: "branch_staff" };
    if (token === "legacy-token") return { uid: "u_legacy", role: "superadmin" };
    throw new Error("invalid token");
  });

  const docRef = (path: string) => ({
    path,
    id: path.split("/").pop(),
    get: async () => ({ exists: docs.has(path), data: () => docs.get(path) }),
    set: async (data: any) => {
      docs.set(path, data);
    },
    update: async (data: any) => {
      docs.set(path, { ...(docs.get(path) || {}), ...data });
    },
  });

  const query: any = {
    where: () => query,
    orderBy: () => query,
    limit: () => query,
    startAfter: () => query,
    get: async () => ({ docs: [], empty: true, size: 0 }),
  };

  const db: any = {
    collection: (name: string) => ({
      ...query,
      doc: (id: string) => docRef(`${name}/${id}`),
      add: async () => ({ id: "added" }),
    }),
    runTransaction: async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
        update: (ref: any, data: any) => ref.update(data),
      }),
  };

  const messaging = {
    send: vi.fn(async () => "id"),
    sendEachForMulticast: vi.fn(async () => ({ successCount: 0, failureCount: 0, responses: [] })),
    subscribeToTopic: vi.fn(async () => ({ failureCount: 0 })),
    unsubscribeFromTopic: vi.fn(async () => ({ failureCount: 0 })),
  };

  return { loaded, db, verifyIdToken, messaging };
});

vi.mock("../src/core/firebase", () => ({
  db: h.db,
  auth: { verifyIdToken: h.verifyIdToken },
  messaging: h.messaging,
}));

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "UNIT_TIMESTAMP",
    increment: (n: number) => n,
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
      messaging: vi.fn(() => h.messaging),
      appCheck: vi.fn(() => ({ verifyToken: vi.fn(async () => ({})) })),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore: firestoreFn,
    auth: vi.fn(() => ({ verifyIdToken: h.verifyIdToken })),
    messaging: vi.fn(() => h.messaging),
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

/** Records the first import of a module, then hands back the real one. */
function spyOnLoad(name: string) {
  return async (importOriginal: () => Promise<unknown>) => {
    if (!h.loaded.includes(name)) h.loaded.push(name);
    return await importOriginal();
  };
}

vi.mock("../src/modules/porter/porter.service", spyOnLoad("porter.service"));
vi.mock("../src/modules/dispatch", spyOnLoad("dispatch"));
vi.mock("../src/modules/dispatch/readiness", spyOnLoad("dispatch.readiness"));
vi.mock("../src/modules/settlements/exported", spyOnLoad("settlements.exported"));
vi.mock("../src/modules/settlements/settlementRoutes", spyOnLoad("settlements.routes"));
vi.mock("../src/modules/payments/settlementCaptureRecovery", spyOnLoad("captureRecovery"));
vi.mock("../src/modules/petpooja/testRunner", spyOnLoad("petpooja.testRunner"));

import { app } from "../src/index";

const HEAVY = [
  "porter.service",
  "dispatch",
  "dispatch.readiness",
  "settlements.exported",
  "settlements.routes",
  "petpooja.testRunner",
];

/**
 * `settlementCaptureRecovery` is deliberately NOT in the list above. The hot
 * payment chain (`razorpay.service` and `payments/webhookHandler`, both eager by
 * necessity) already requires it, so no edit to this file can take it out of the
 * cold-start graph — asserting otherwise would be pinning a fiction. Its direct
 * import here is gone all the same, and the loader keeps the route's dependency
 * named at the call site instead of hidden in the top-level block.
 */
const deferrable = () => h.loaded.filter((name) => HEAVY.includes(name));

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  server = app.listen(0);
  await new Promise<void>((resolve, reject) => {
    server.once("listening", () => resolve());
    server.once("error", reject);
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function post(path: string, body: unknown, token?: string) {
  return fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

describe("cold start does not parse route-specific stacks", () => {
  it("importing src/index.ts loads none of them", () => {
    // The whole point: app.post/onSchedule registration happens at module load,
    // the module FETCH inside those bodies does not.
    expect(deferrable()).toEqual([]);
  });

  it("serving an unrelated hot request loads none of them", async () => {
    const response = await fetch(`${baseUrl}/health`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "healthy" });
    expect(deferrable()).toEqual([]);
  });

  it("the hot Petpooja POS webhook loads none of them (and not the sandbox relay)", async () => {
    // A bare `{restID}` is the documented credential-less Get Store Status
    // read: it reaches the handler and is answered with the vendor's body.
    const response = await post("/petpooja/webhook", { restID: "31z58ciw0h" });
    expect(response.status).toBe(200);
    // The outlet is not linked in this double, so the vendor's documented
    // failure body comes back — the handler ran either way.
    expect(await response.json()).toMatchObject({ status: "failed", http_code: 400 });
    expect(deferrable()).toEqual([]);
  });
});

describe("each stack is fetched on demand by its own route", () => {
  it("/settlements/list loads the settlement stack", async () => {
    // Review-5 finding 1: `requireRole` now requires an ACTIVE profile AND a
    // matching `admins/{uid}` registry row (the registry is the role authority).
    // Seed both so the request reaches the deferred handler; the empty
    // settlements collection then produces an honest empty list.
    await h.db.collection("users").doc("u_brand").set({ active: true });
    await h.db.collection("admins").doc("u_brand").set({ role: "brand_owner" });

    const response = await post("/settlements/list", { monthKey: "2026-11" }, "brand-token");
    // The handler ran and returned the (empty) statement list — proof the lazy
    // import resolved, not a module-resolution failure.
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ monthKey: "2026-11", statements: [] });
    expect(h.loaded).toContain("settlements.exported");
    expect(h.loaded).toContain("settlements.routes");
  });

  it("/porter/quote loads the Porter service and its retirement guard answers", async () => {
    const response = await post("/porter/quote", {
      pickupLat: 19.07,
      pickupLng: 72.87,
      dropLat: 19.11,
      dropLng: 72.9,
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "PORTER_RETIRED" });
    expect(h.loaded).toContain("porter.service");
    expect(h.loaded).toContain("dispatch.readiness");
  });

  it("/dispatch/quote loads the dispatch router", async () => {
    const response = await post("/dispatch/quote", {
      pickupLat: 19.07,
      pickupLng: 72.87,
      dropLat: 19.11,
      dropLng: 72.9,
    });
    // No provider is enabled/eligible in this configuration, so the router
    // refuses the quote itself instead of inventing a fare.
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: "NO_SERVICEABLE_PROVIDER" });
    expect(h.loaded).toContain("dispatch");
  });

  it("/petpooja/testRunner refuses branch_staff before loading the relay (F2)", async () => {
    // ORDER MATTERS: this runs before the brand-owner test below, so the
    // relay module has not been fetched yet — a role refusal must leave it
    // unloaded (the handler, and its lazy import, are never reached).
    h.db.collection("users").doc("u_staff").set({ active: true });
    h.db.collection("admins").doc("u_staff").set({ role: "branch_staff", active: true });

    const loadedBefore = [...h.loaded];
    const response = await post(
      "/petpooja/testRunner",
      { scenarioId: "dinein-basic-kot" },
      "staff-token"
    );
    expect(response.status).toBe(403);
    expect(h.loaded).toEqual(loadedBefore);
    expect(h.loaded).not.toContain("petpooja.testRunner");
  });

  it("/petpooja/testRunner refuses non-canonical legacy roles (F6)", async () => {
    // `superadmin`/`manager` used to be admitted to a relay that can print a
    // LIVE kitchen ticket, yet no admins row or claim schema can legitimately
    // hold either role.
    h.db.collection("users").doc("u_legacy").set({ active: true });
    h.db.collection("admins").doc("u_legacy").set({ role: "superadmin", active: true });
    const loadedBefore = [...h.loaded];
    const response = await post(
      "/petpooja/testRunner",
      { scenarioId: "dine_in" },
      "legacy-token"
    );
    expect(response.status).toBe(403);
    expect(h.loaded).toEqual(loadedBefore);
    expect(h.loaded).not.toContain("petpooja.testRunner");
  });

  it("/petpooja/testRunner loads the sandbox relay", async () => {
    // The staff gate reads the activation registry (users/{uid}.active) and,
    // when claims admit, the admins registry; seed both so the request reaches
    // the handler instead of stopping at 403.
    h.db.collection("users").doc("u_brand").set({ active: true });
    h.db.collection("admins").doc("u_brand").set({ role: "brand_owner", active: true });

    const response = await post(
      "/petpooja/testRunner",
      { scenarioId: "dine_in" },
      "brand-token"
    );
    // The relay itself ran and refused: no outlet in this double carries the
    // requested Petpooja store id. The point is that its module was fetched by
    // THIS route — and was not fetched by the hot webhook above.
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: expect.stringMatching(/not linked to a branch/),
    });
    expect(h.loaded).toContain("petpooja.testRunner");
  });

  it("M12: POST /customers/adjustCoins fails closed with 409 COIN_REDEMPTION_DISABLED when flag is off", async () => {
    h.db.collection("users").doc("u_brand").set({ active: true });
    h.db.collection("admins").doc("u_brand").set({ role: "brand_owner", active: true });

    const response = await post(
      "/customers/adjustCoins",
      { customerId: "cust_1", delta: 50, reason: "Support compensation" },
      "brand-token"
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "COIN_REDEMPTION_DISABLED" });
  });
});
