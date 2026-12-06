import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * RESIDUAL 3 — the strict lanes are globally enforced, not per-instance.
 *
 * The Express in-memory limiter shards counters per instance
 * (`maxInstances: 20`), so the 20/15-min budgets on the expensive/guessable
 * routes were really "20 per instance". A second gate
 * (`src/core/rateLimitStore.ts`) consumes one unit per admitted request from a
 * single shared `rate_limits/{docId}` document in ONE transaction, so the cap
 * holds across instances. The general 100/15-min limiter stays per-instance by
 * design (a datastore round trip on every request would tax all traffic).
 *
 * This file drives the REAL Express app from src/index with a Map-backed
 * Firestore double, plus direct store-level tests with isolated doubles:
 *  (a) two limiter instances sharing one Firestore — 20 allowed, 21st denied;
 *  (b) window rollover resets the counter;
 *  (c) a denied strict request answers 429 + code + Retry-After;
 *  (d) the document id is a hash (exact id asserted) holding no raw identity;
 *  (e) a Firestore rejection falls back to the in-memory decision, logs the
 *      code, and writes a snapshot;
 *  (f) an unrelated route never touches `rate_limits`.
 */

vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  process.env.APP_CHECK_ENFORCEMENT = "";
});

const WINDOW_MS = 15 * 60 * 1000;
const ROUTE_BUDGET = 20;

const h = vi.hoisted(() => {
  const store = new Map<string, any>();
  const verifyIdToken = vi.fn(async (token: string) => {
    const known: Record<string, Record<string, unknown>> = {
      "rl-staff": { uid: "uid_rl_staff", role: "brand_owner", email: "staff@burgonomics.test" },
      "rl-staff-cap": { uid: "uid_rl_staff_cap", role: "brand_owner", email: "staffcap@burgonomics.test" },
      "rl-staff-hash": { uid: "uid_rl_staff_hash", role: "brand_owner", email: "staffhash@burgonomics.test" },
      "rl-staff-nat": { uid: "uid_rl_staff_nat", role: "brand_owner", email: "staffnat@burgonomics.test" },
      "rl-customer": { uid: "uid_rl_cust", role: "customer", email: "cust@burgonomics.test" },
      "rl-customer-nat": { uid: "uid_rl_cust_nat", role: "customer", email: "custnat@burgonomics.test" },
    };
    const decoded = known[token];
    if (!decoded) throw new Error("invalid token");
    return decoded;
  });

  const makeDocRef = (path: string): any => ({
    id: path.split("/").pop(),
    get: async () => {
      if (store.has(path)) {
        const data = store.get(path);
        return { exists: true, data: () => data };
      }
      // Only what these routes touch: an ACTIVE staff profile (requireRole
      // reads it) and empty reads everywhere else.
      if (path.startsWith("users/") && !path.includes("/device_prefs/")) {
        return { exists: true, data: () => ({ active: true }) };
      }
      // Review-5 finding 1: the admins registry decides the role. Staff
      // fixtures are the `uid_rl_staff*` uids; customers have no registry row.
      if (path.startsWith("admins/")) {
        const uid = path.slice("admins/".length);
        return uid.startsWith("uid_rl_staff")
          ? { exists: true, data: () => ({ role: "brand_owner" }) }
          : { exists: false, data: () => undefined };
      }
      return { exists: false, data: () => undefined };
    },
    set: async (value: unknown) => {
      store.set(path, { ...(value as Record<string, unknown>) });
    },
    update: async (value: unknown) => {
      store.set(path, { ...(store.get(path) ?? {}), ...(value as Record<string, unknown>) });
    },
    collection: (name: string) => makeCollection(`${path}/${name}`),
  });

  const emptyQuery = (): any => {
    const query: any = {};
    query.where = () => query;
    query.limit = () => query;
    query.orderBy = () => query;
    query.get = async () => ({ empty: true, size: 0, docs: [] });
    return query;
  };

  const makeCollection = (path: string): any => ({
    doc: (id?: string) => makeDocRef(`${path}/${id ?? "auto"}`),
    ...emptyQuery(),
  });

  const txShim = (): any => ({
    get: (ref: any) => ref.get(),
    set: (ref: any, value: any) => ref.set(value),
    update: (ref: any, value: any) => ref.update(value),
  });

  const db: any = {
    __store: store,
    collection: (path: string) => makeCollection(path),
    runTransaction: async (fn: (tx: any) => Promise<unknown>) => fn(txShim()),
    __setRunTransaction: (impl: (...args: any[]) => Promise<unknown>) => {
      db.runTransaction = impl;
    },
    __resetRunTransaction: () => {
      db.runTransaction = async (fn: (tx: any) => Promise<unknown>) => fn(txShim());
    },
  };
  return { store, verifyIdToken, db };
});

vi.mock("../src/core/firebase", () => ({
  db: h.db,
  auth: { verifyIdToken: h.verifyIdToken },
  messaging: {},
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

import { consumeGlobalRateLimit, rateLimitDocId } from "../src/core/rateLimitStore";
import * as errorsModule from "../src/core/errors";
import { app } from "../src/index";

/** Isolated Map-backed Firestore double for store-level tests. */
function makeIsolatedDb(): { db: any; store: Map<string, any> } {
  const store = new Map<string, any>();
  const doc = (path: string): any => ({
    get: async () => {
      const data = store.get(path);
      return { exists: data !== undefined, data: () => data };
    },
    set: async (value: unknown) => {
      store.set(path, { ...(value as Record<string, unknown>) });
    },
  });
    const tx = (): any => ({
      get: (ref: any) => ref.get(),
      set: (ref: any, value: unknown) => ref.set(value),
    });
    const db: any = {
      collection: (name: string) => ({
        doc: (id: string) => doc(`${name}/${id}`),
      }),
      runTransaction: async (fn: (t: any) => Promise<unknown>) => fn(tx()),
    };
    return { db, store };
  }

  /**
   * Store double that faithfully models Firestore's transaction retry cap
   * (`options?.maxAttempts ?? 5`): invokes `fn` up to `maxAttempts` times when
   * it rejects with ABORTED (code 10), and stops immediately on permanent errors.
   */
  function makeMaxAttemptsDb(onInvoke: (attemptErr?: unknown) => Promise<void> | void): {
    db: any;
    totalInvocations: () => number;
  } {
    let invocations = 0;
    const tx = (): any => ({
      get: async () => ({ exists: false, data: () => undefined }),
      set: async () => undefined,
    });
    const db: any = {
      collection: () => ({
        doc: () => ({ get: async () => ({ exists: false, data: () => undefined }), set: async () => undefined }),
      }),
      runTransaction: async (fn: (t: any) => Promise<unknown>, options?: { maxAttempts?: number }) => {
        const cap = options?.maxAttempts ?? 5;
        let lastErr: unknown;
        for (let inner = 1; inner <= cap; inner += 1) {
          invocations += 1;
          try {
            await onInvoke();
            return await fn(tx());
          } catch (err: any) {
            lastErr = err;
            const code = Number(err?.code);
            const isAborted = code === 10 || String(err?.code).toLowerCase() === "aborted";
            if (!isAborted) throw err;
          }
        }
        throw lastErr;
      },
    };
    return { db, totalInvocations: () => invocations };
  }

function rateLimitDocIds(): string[] {
  return [...h.store.keys()].filter((key) => key.startsWith("rate_limits/"));
}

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

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("global rate-limit store (two instances, one Firestore)", () => {
  it("allows 20 shared consumptions, then denies the 21st on EITHER instance", async () => {
    const { db } = makeIsolatedDb();
    const key = "otp:203.0.113.71";
    // Two limiter "instances": separate callers, one shared backing document.
    const instanceA = (now: number) =>
      consumeGlobalRateLimit({ key, limit: ROUTE_BUDGET, windowMs: WINDOW_MS, now }, { db });
    const instanceB = (now: number) =>
      consumeGlobalRateLimit({ key, limit: ROUTE_BUDGET, windowMs: WINDOW_MS, now }, { db });

    const now = 1_700_000_000_000;
    for (let index = 0; index < ROUTE_BUDGET; index += 1) {
      const verdict = await (index % 2 === 0 ? instanceA : instanceB)(now + index);
      expect(verdict.allowed).toBe(true);
      expect(verdict.remaining).toBe(ROUTE_BUDGET - 1 - index);
      expect(verdict.retryAfterMs).toBe(0);
    }

    // The cap is global: whichever instance asks next is refused, even though
    // each instance only spent half the budget locally.
    for (const instance of [instanceA, instanceB]) {
      const denied = await instance(now + ROUTE_BUDGET);
      expect(denied.allowed).toBe(false);
      expect(denied.remaining).toBe(0);
      expect(denied.retryAfterMs).toBeGreaterThan(0);
    }

    // A different key is a different bucket.
    const other = await consumeGlobalRateLimit(
      { key: "otp:203.0.113.72", limit: ROUTE_BUDGET, windowMs: WINDOW_MS, now },
      { db }
    );
    expect(other.allowed).toBe(true);
  });

  it("rolls the window over: the first consumption after expiry resets to 1", async () => {
    const { db, store } = makeIsolatedDb();
    const key = "quote:/coupons/quote:uid:rollover_probe";
    const start = 1_700_000_000_000;
    for (let index = 0; index < ROUTE_BUDGET; index += 1) {
      await consumeGlobalRateLimit({ key, limit: ROUTE_BUDGET, windowMs: WINDOW_MS, now: start }, { db });
    }
    const denied = await consumeGlobalRateLimit(
      { key, limit: ROUTE_BUDGET, windowMs: WINDOW_MS, now: start },
      { db }
    );
    expect(denied.allowed).toBe(false);

    const reopened = await consumeGlobalRateLimit(
      { key, limit: ROUTE_BUDGET, windowMs: WINDOW_MS, now: start + WINDOW_MS },
      { db }
    );
    expect(reopened).toEqual({ allowed: true, remaining: ROUTE_BUDGET - 1, retryAfterMs: 0 });
    expect(store.get(`rate_limits/${rateLimitDocId(key)}`)).toMatchObject({
      count: 1,
      windowStartMs: start + WINDOW_MS,
    });
  });
});

describe("strict lanes denied globally (real app, shared Firestore double)", () => {
  const seedAtCap = (key: string): string => {
    const docId = rateLimitDocId(key);
    const now = Date.now();
    h.store.set(`rate_limits/${docId}`, {
      count: ROUTE_BUDGET,
      windowStartMs: now,
      expiresAt: new Date(now + WINDOW_MS),
    });
    return docId;
  };

  it("refuses the OTP attempt at the global cap with 429 + code + Retry-After", async () => {
    const ip = "203.0.113.81";
    const expectedDocId = seedAtCap("otp:uid:uid_rl_staff_cap");
    const before = rateLimitDocIds();

    const res = await fetch(`${baseUrl}/orders/verifyDeliveryOtp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": ip,
        authorization: "Bearer rl-staff-cap",
      },
      // Invalid body on purpose: the global gate runs BEFORE validation, so a
      // 429 here proves the gate fired, not the handler.
      body: JSON.stringify({ orderId: "ord_global_probe", otp: "12" }),
    });
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ code: "OTP_RATE_LIMITED" });
    const retryAfter = res.headers.get("retry-after");
    expect(retryAfter).not.toBeNull();
    expect(Number(retryAfter)).toBeGreaterThan(0);

    // The in-memory bucket for this fresh caller still had room: the refusal
    // came from the shared document, which is exactly the pre-seeded one.
    expect(before).toContain(`rate_limits/${expectedDocId}`);
    expect(expectedDocId).toHaveLength(32);
    expect(expectedDocId).toMatch(/^[0-9a-f]{32}$/);
  });

  it("refuses a quote at the global cap with 429 + code + Retry-After", async () => {
    const ip = "203.0.113.82";
    seedAtCap(`quote:/coupons/quote:${ip}`);

    const res = await fetch(`${baseUrl}/coupons/quote`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": ip },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ code: "QUOTE_RATE_LIMITED" });
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("hashes the document id: exact id asserted, no raw identity in any id", async () => {
    const ip = "203.0.113.83";
    const orderId = "ord_must_never_appear_in_id";
    const expected = createHash("sha256")
      .update("otp:uid:uid_rl_staff_hash", "utf8")
      .digest("hex")
      .slice(0, 32);

    const res = await fetch(`${baseUrl}/orders/verifyDeliveryOtp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": ip,
        authorization: "Bearer rl-staff-hash",
      },
      body: JSON.stringify({ orderId, otp: "12" }),
    });
    // Under the cap: admitted by both gates, then refused by validation (400).
    expect(res.status).toBe(400);
    await res.text();

    const docId = `rate_limits/${expected}`;
    expect(h.store.has(docId)).toBe(true);
    for (const id of rateLimitDocIds()) {
      expect(id).not.toContain(ip);
      expect(id).not.toContain(orderId);
      expect(id).not.toContain("uid_rl_staff");
      expect(id).not.toContain("/orders/");
      expect(id).not.toContain("/coupons/");
    }
    const stored = h.store.get(docId) as Record<string, unknown>;
    expect(Object.keys(stored).sort()).toEqual(["count", "expiresAt", "windowStartMs"]);
  });
});

describe("global gate failure policy (fail open, page once)", () => {
  it("falls back to the in-memory decision, logs the code, and writes a snapshot", async () => {
    const firestoreError = Object.assign(new Error("datastore unavailable"), { code: 14 });
    h.db.__setRunTransaction(async () => {
      throw firestoreError;
    });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const ip = "203.0.113.84";
      const res = await fetch(`${baseUrl}/orders/verifyDeliveryOtp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": ip,
          authorization: "Bearer rl-staff",
        },
        body: JSON.stringify({ orderId: "ord_fallback_probe", otp: "12" }),
      });
      // The in-memory gate admitted (fresh address) and the global gate fell
      // back to admitting too: validation answers 400, never a datastore 429.
      expect(res.status).toBe(400);
      await res.text();

      expect(consoleError).toHaveBeenCalledWith(
        expect.stringContaining("firestore code: 14")
      );
      const snapshot = h.store.get("dev_error_snapshots/global-rate-limit-unavailable-otp");
      expect(snapshot).toBeDefined();
      expect(snapshot).toMatchObject({ severity: "high", source: "system" });
      // The failed lane wrote NO counter document for this caller.
      const fallbackDocId = rateLimitDocId("otp:uid:uid_rl_staff");
      expect(h.store.has(`rate_limits/${fallbackDocId}`)).toBe(false);
    } finally {
      consoleError.mockRestore();
      h.db.__resetRunTransaction();
    }
  });
});

describe("global rate-limit ABORTED contention retries", () => {
  it("(a) fake store throws code 10 twice then succeeds -> allowed result, 3 tx attempts, no error snapshot", async () => {
    // Store-level: 2x code 10 followed by success -> allowed, 3 tx attempts.
    const isolated = makeIsolatedDb();
    let storeAttempts = 0;
    const origRunTx = isolated.db.runTransaction;
    isolated.db.runTransaction = vi.fn(async (fn: any) => {
      storeAttempts += 1;
      if (storeAttempts <= 2) {
        throw Object.assign(new Error("ABORTED"), { code: 10 });
      }
      return origRunTx(fn);
    });
    const storeVerdict = await consumeGlobalRateLimit(
      { key: "otp:203.0.113.90", limit: ROUTE_BUDGET, windowMs: WINDOW_MS, now: 1_700_000_000_000 },
      { db: isolated.db }
    );
    expect(storeVerdict).toEqual({ allowed: true, remaining: ROUTE_BUDGET - 1, retryAfterMs: 0 });
    expect(isolated.db.runTransaction).toHaveBeenCalledTimes(3);

    // Gate-level: 2x code 10 followed by success -> admitted, counter persisted, NO snapshot/error log.
    h.store.delete("dev_error_snapshots/global-rate-limit-unavailable-otp");
    const ip = "203.0.113.91";
    const expectedDocId = rateLimitDocId("otp:uid:uid_rl_staff");
    h.store.delete(`rate_limits/${expectedDocId}`);
    let gateAttempts = 0;
    const txSpy = vi.fn(async (fn: any) => {
      gateAttempts += 1;
      if (gateAttempts <= 2) {
        throw Object.assign(new Error("ABORTED"), { code: 10 });
      }
      const tx = {
        get: (ref: any) => ref.get(),
        set: (ref: any, value: any) => ref.set(value),
        update: (ref: any, value: any) => ref.update(value),
      };
      return fn(tx);
    });
    h.db.__setRunTransaction(txSpy);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const res = await fetch(`${baseUrl}/orders/verifyDeliveryOtp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": ip,
          authorization: "Bearer rl-staff",
        },
        body: JSON.stringify({ orderId: "ord_aborted_recover", otp: "12" }),
      });
      expect(res.status).toBe(400);
      await res.text();
      expect(txSpy).toHaveBeenCalledTimes(3);
      expect(h.store.get(`rate_limits/${expectedDocId}`)).toMatchObject({ count: 1 });
      expect(h.store.get("dev_error_snapshots/global-rate-limit-unavailable-otp")).toBeUndefined();
      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
      h.db.__resetRunTransaction();
    }
  });

  it("(b) always throws code 10 -> exhausts 3 retries, then fails open with one snapshot and code 10 logged", async () => {
    // Reset in-memory alert dedup window by running one healthy otp-lane check first.
    h.db.__resetRunTransaction();
    const warmupRes = await fetch(`${baseUrl}/orders/verifyDeliveryOtp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": "203.0.113.92",
        authorization: "Bearer rl-staff",
      },
      body: JSON.stringify({ orderId: "ord_aborted_warmup", otp: "12" }),
    });
    await warmupRes.text();
    h.store.delete("dev_error_snapshots/global-rate-limit-unavailable-otp");

    const txSpy = vi.fn(async () => {
      throw Object.assign(new Error("ABORTED"), { code: 10 });
    });
    h.db.__setRunTransaction(txSpy);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const res = await fetch(`${baseUrl}/orders/verifyDeliveryOtp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": "203.0.113.93",
          authorization: "Bearer rl-staff",
        },
        body: JSON.stringify({ orderId: "ord_aborted_exhaust", otp: "12" }),
      });
      expect(res.status).toBe(400);
      await res.text();
      // 3 outer retries for consumeGlobalRateLimit + 1 durable alert-claim attempt on ops_alert_state.
      expect(txSpy).toHaveBeenCalledTimes(4);
      expect(consoleError).toHaveBeenCalledWith(
        expect.stringContaining("firestore code: 10")
      );
      expect(h.store.get("dev_error_snapshots/global-rate-limit-unavailable-otp")).toMatchObject({
        severity: "high",
        source: "system",
        context: { lane: "otp", firestoreCode: "10" },
      });
    } finally {
      consoleError.mockRestore();
      consoleWarn.mockRestore();
      h.db.__resetRunTransaction();
    }
  });

  it("(c) permanent code 7 throws immediately with NO retry (tx called once)", async () => {
    const isolated = makeIsolatedDb();
    const txSpy = vi.fn(async () => {
      throw Object.assign(new Error("PERMISSION_DENIED"), { code: 7 });
    });
    isolated.db.runTransaction = txSpy;

    await expect(
      consumeGlobalRateLimit(
        { key: "otp:203.0.113.94", limit: ROUTE_BUDGET, windowMs: WINDOW_MS, now: 1_700_000_000_000 },
        { db: isolated.db }
      )
    ).rejects.toMatchObject({ code: 7 });
    expect(txSpy).toHaveBeenCalledTimes(1);
  });

  it("retries on string 'aborted' and does not retry on non-aborted transient code 14", async () => {
    const isolated = makeIsolatedDb();
    const origRunTx = isolated.db.runTransaction;
    let attempts = 0;
    isolated.db.runTransaction = vi.fn(async (fn: any) => {
      attempts += 1;
      if (attempts === 1) {
        throw Object.assign(new Error("transaction aborted"), { code: "aborted" });
      }
      return origRunTx(fn);
    });
    const ok = await consumeGlobalRateLimit(
      { key: "otp:203.0.113.95", limit: ROUTE_BUDGET, windowMs: WINDOW_MS, now: 1_700_000_000_000 },
      { db: isolated.db }
    );
    expect(ok.allowed).toBe(true);
    expect(isolated.db.runTransaction).toHaveBeenCalledTimes(2);

    const tx14 = vi.fn(async () => {
      throw Object.assign(new Error("UNAVAILABLE"), { code: 14 });
    });
    isolated.db.runTransaction = tx14;
    await expect(
      consumeGlobalRateLimit(
        { key: "otp:203.0.113.96", limit: ROUTE_BUDGET, windowMs: WINDOW_MS, now: 1_700_000_000_000 },
        { db: isolated.db }
      )
    ).rejects.toMatchObject({ code: 14 });
    expect(tx14).toHaveBeenCalledTimes(1);
  });
});

describe("only the four strict routes touch rate_limits", () => {
  it("an unrelated route through the general limiter writes no counter", async () => {
    const before = new Set(rateLimitDocIds());
    const res = await fetch(`${baseUrl}/__rate-limit-probe`, {
      headers: { "x-forwarded-for": "203.0.113.85" },
    });
    expect(res.status).toBe(404);
    await res.text();
    expect(new Set(rateLimitDocIds())).toEqual(before);
  });
});

describe("canonical firestore.rules tripwire", () => {
  it("keeps rate_limits server-only (read+write denied for every client)", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve, dirname } = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
    const rules = readFileSync(resolve(root, "firestore.rules"), "utf8");
    const start = rules.indexOf("match /rate_limits/{docId}");
    expect(start, "firestore.rules has no rate_limits tripwire").toBeGreaterThan(-1);
    expect(rules.slice(start, start + 120)).toContain("allow read, write: if false;");
  });
});

describe("FIX 3: bounded inner transaction maxAttempts (3 x 2 = 6 total)", () => {
  it("always-aborting store double honoring maxAttempts stays <= 6 total invocations (not 15); permanent code still 1", async () => {
    const alwaysAbort = makeMaxAttemptsDb(async () => {
      throw Object.assign(new Error("ABORTED"), { code: 10 });
    });
    await expect(
      consumeGlobalRateLimit(
        { key: "otp:203.0.113.110", limit: ROUTE_BUDGET, windowMs: WINDOW_MS, now: 1_700_000_000_000 },
        { db: alwaysAbort.db }
      )
    ).rejects.toMatchObject({ code: 10 });
    expect(alwaysAbort.totalInvocations()).toBeLessThanOrEqual(6);
    expect(alwaysAbort.totalInvocations()).toBe(6);

    const permanent = makeMaxAttemptsDb(async () => {
      throw Object.assign(new Error("PERMISSION_DENIED"), { code: 7 });
    });
    await expect(
      consumeGlobalRateLimit(
        { key: "otp:203.0.113.111", limit: ROUTE_BUDGET, windowMs: WINDOW_MS, now: 1_700_000_000_000 },
        { db: permanent.db }
      )
    ).rejects.toMatchObject({ code: 7 });
    expect(permanent.totalInvocations()).toBe(1);
  });
});

describe("FIX 4: durable once-per-window alert claim in ops_alert_state", () => {
  it("two sequential failures in one window -> 1 snapshot + 1 error (2nd is warn); new window -> 1 more; durable-claim failure -> fails open and logs, does not throw", async () => {
    h.store.clear();
    h.db.__resetRunTransaction();
    // Simulate rate_limits transaction failing while ops_alert_state succeeds.
    const makePathAwareTx = (failClaim: boolean) => {
      return async (fn: (tx: any) => Promise<unknown>) => {
        const tx = {
          get: async (ref: any) => {
            if (ref.id === "rate-limit-quote" && failClaim) {
              throw Object.assign(new Error("CLAIM_UNAVAILABLE"), { code: 14 });
            }
            if (ref.id !== "rate-limit-quote" && ref.id !== "rate-limit-otp") {
              throw Object.assign(new Error("RATE_LIMIT_UNAVAILABLE"), { code: 14 });
            }
            return ref.get();
          },
          set: (ref: any, value: any) => ref.set(value),
          update: (ref: any, value: any) => ref.update(value),
        };
        return fn(tx);
      };
    };

    const snapSpy = vi.spyOn(errorsModule, "captureErrorSnapshot");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const baseNow = 1_800_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);

    try {
      h.db.__setRunTransaction(makePathAwareTx(false));

      // Failure 1 in window: wins ops_alert_state claim -> 1 snapshot, 1 console.error.
      const res1 = await fetch(`${baseUrl}/coupons/quote`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.120" },
        body: JSON.stringify({}),
      });
      expect(res1.status).toBe(400);
      await res1.text();
      expect(snapSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(h.store.get("ops_alert_state/rate-limit-quote")).toMatchObject({
        lastAlertWindowStartMs: baseNow,
      });

      // Failure 2 in the SAME window (even on a fresh IP, 1000ms later):
      // first simulate a healthy check / fresh-instance in-memory state (`globalRateLimitLastAlertAt.quote = 0`)
      // to prove dedup is governed by durable `ops_alert_state`, not process RAM.
      nowSpy.mockReturnValue(baseNow + 500);
      h.db.__resetRunTransaction();
      const healthyBetween = await fetch(`${baseUrl}/coupons/quote`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.129" },
        body: JSON.stringify({}),
      });
      await healthyBetween.text();
      h.db.__setRunTransaction(makePathAwareTx(false));

      nowSpy.mockReturnValue(baseNow + 1_000);
      const warnCountBefore = warnSpy.mock.calls.filter((args) =>
        String(args[0]).includes("[RateLimit]")
      ).length;
      const res2 = await fetch(`${baseUrl}/coupons/quote`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.121" },
        body: JSON.stringify({}),
      });
      expect(res2.status).toBe(400);
      await res2.text();
      expect(snapSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      const warnCountAfter = warnSpy.mock.calls.filter((args) =>
        String(args[0]).includes("[RateLimit]")
      ).length;
      expect(warnCountAfter).toBe(warnCountBefore + 1);

      // Failure 3 in a NEW window (+15 minutes): wins durable claim -> 1 more snapshot + 1 more error.
      nowSpy.mockReturnValue(baseNow + WINDOW_MS);
      const res3 = await fetch(`${baseUrl}/coupons/quote`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.122" },
        body: JSON.stringify({}),
      });
      expect(res3.status).toBe(400);
      await res3.text();
      expect(snapSpy).toHaveBeenCalledTimes(2);
      expect(errorSpy).toHaveBeenCalledTimes(2);
      expect(h.store.get("ops_alert_state/rate-limit-quote")).toMatchObject({
        lastAlertWindowStartMs: baseNow + WINDOW_MS,
      });

      // Durable-claim failure in a fresh window: still fails open, logs, does not throw.
      nowSpy.mockReturnValue(baseNow + WINDOW_MS * 2);
      h.db.__setRunTransaction(makePathAwareTx(true));
      const claimWarnBefore = warnSpy.mock.calls.filter((args) =>
        String(args[0]).includes("durable alert-claim failed for quote")
      ).length;
      const res4 = await fetch(`${baseUrl}/coupons/quote`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.123" },
        body: JSON.stringify({}),
      });
      expect(res4.status).toBe(400);
      await res4.text();
      expect(snapSpy).toHaveBeenCalledTimes(3);
      expect(errorSpy).toHaveBeenCalledTimes(3);
      const claimWarnAfterFirst = warnSpy.mock.calls.filter((args) =>
        String(args[0]).includes("durable alert-claim failed for quote")
      ).length;
      expect(claimWarnAfterFirst).toBe(claimWarnBefore + 1);

      // Second request while durable-claim keeps failing in same window -> warns, no extra snapshot, no extra claim log.
      nowSpy.mockReturnValue(baseNow + WINDOW_MS * 2 + 5_000);
      const res5 = await fetch(`${baseUrl}/coupons/quote`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.124" },
        body: JSON.stringify({}),
      });
      expect(res5.status).toBe(400);
      await res5.text();
      expect(snapSpy).toHaveBeenCalledTimes(3);
      expect(errorSpy).toHaveBeenCalledTimes(3);
      const claimWarnAfterSecond = warnSpy.mock.calls.filter((args) =>
        String(args[0]).includes("durable alert-claim failed for quote")
      ).length;
      expect(claimWarnAfterSecond).toBe(claimWarnAfterFirst);
    } finally {
      nowSpy.mockRestore();
      snapSpy.mockRestore();
      errorSpy.mockRestore();
      warnSpy.mockRestore();
      h.db.__resetRunTransaction();
    }
  });

  it("FIX 6 (global gate): refuses a non-staff token at globalOtpGate (429) BEFORE requireRole reads Firestore", async () => {
    const ip = "203.0.113.130";
    const docId = rateLimitDocId("otp:uid:uid_rl_cust");
    const now = Date.now();
    h.store.set(`rate_limits/${docId}`, {
      count: ROUTE_BUDGET,
      windowStartMs: now,
      expiresAt: new Date(now + WINDOW_MS),
    });

    const getSpy = vi.fn();
    const origCollection = h.db.collection;
    h.db.collection = (name: string) => {
      const col = origCollection(name);
      if (name !== "admins" && name !== "users") return col;
      return {
        ...col,
        doc: (id: string) => {
          const ref = col.doc(id);
          return {
            ...ref,
            get: () => {
              getSpy(`${name}/${id}`);
              return ref.get();
            },
          };
        },
      };
    };
    try {
      const res = await fetch(`${baseUrl}/orders/verifyDeliveryOtp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": ip,
          authorization: "Bearer rl-customer",
        },
        body: JSON.stringify({ orderId: "ord_global_nonstaff", otp: "12" }),
      });
      expect(res.status).toBe(429);
      expect(await res.json()).toMatchObject({ code: "OTP_RATE_LIMITED" });
      expect(getSpy).not.toHaveBeenCalled();
    } finally {
      h.db.collection = origCollection;
    }
  });

  it("MEDIUM 2 (global gate): non-staff exhausting 20 OTP requests from an IP leaves staff from the SAME IP unblocked", async () => {
    const sharedIp = "203.0.113.160";
    for (let i = 0; i < ROUTE_BUDGET; i += 1) {
      const res = await fetch(`${baseUrl}/orders/verifyDeliveryOtp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": sharedIp,
          authorization: "Bearer rl-customer-nat",
        },
        body: JSON.stringify({ orderId: `ord_nat_glob_${i}`, otp: "12" }),
      });
      expect(res.status).toBe(403);
      await res.text();
    }
    const nonStaffOver = await fetch(`${baseUrl}/orders/verifyDeliveryOtp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": sharedIp,
        authorization: "Bearer rl-customer-nat",
      },
      body: JSON.stringify({ orderId: "ord_nat_glob_over", otp: "12" }),
    });
    expect(nonStaffOver.status).toBe(429);
    await nonStaffOver.text();

    const staffSameIp = await fetch(`${baseUrl}/orders/verifyDeliveryOtp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": sharedIp,
        authorization: "Bearer rl-staff-nat",
      },
      body: JSON.stringify({ orderId: "ord_nat_glob_staff", otp: "12" }),
    });
    expect(staffSameIp.status).toBe(400);
    await staffSameIp.text();
  });

  it("LOW 6: ops_alert_state claim passes { maxAttempts: 2 } and falls back to per-instance dedup on ABORTED", async () => {
    h.store.clear();
    h.db.__resetRunTransaction();

    let claimInvocations = 0;
    const seenClaimOptions: Array<unknown> = [];
    const maxAttemptsTx = async (fn: (tx: any) => Promise<unknown>, options?: { maxAttempts?: number }) => {
      // Probe what target this transaction attempts by capturing reads.
      const cap = options?.maxAttempts ?? 5;
      let lastErr: unknown;
      let isClaimTx = false;
      for (let attempt = 1; attempt <= cap; attempt += 1) {
        const tx = {
          get: async (ref: any) => {
            if (ref.id === "rate-limit-quote" || ref.id === "rate-limit-otp") {
              isClaimTx = true;
              if (attempt === 1) seenClaimOptions.push(options);
              claimInvocations += 1;
              throw Object.assign(new Error("ABORTED"), { code: 10 });
            }
            throw Object.assign(new Error("RATE_LIMIT_UNAVAILABLE"), { code: 14 });
          },
          set: (ref: any, value: any) => ref.set(value),
          update: (ref: any, value: any) => ref.update(value),
        };
        try {
          return await fn(tx);
        } catch (err) {
          lastErr = err;
          if (!isClaimTx || Number((err as any)?.code) !== 10) throw err;
        }
      }
      throw lastErr;
    };

    const snapSpy = vi.spyOn(errorsModule, "captureErrorSnapshot");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const baseNow = 1_900_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);

    try {
      // Ensure healthy reset of per-instance dedup window first.
      const warmup = await fetch(`${baseUrl}/coupons/quote`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.165" },
        body: JSON.stringify({}),
      });
      await warmup.text();
      snapSpy.mockClear();
      errorSpy.mockClear();
      warnSpy.mockClear();

      h.db.__setRunTransaction(maxAttemptsTx);
      const res1 = await fetch(`${baseUrl}/coupons/quote`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.166" },
        body: JSON.stringify({}),
      });
      expect(res1.status).toBe(400);
      await res1.text();

      expect(seenClaimOptions[0]).toEqual({ maxAttempts: 2 });
      expect(claimInvocations).toBe(2);
      expect(snapSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledTimes(1);

      // Second failure in the same window stays suppressed by per-instance fallback.
      nowSpy.mockReturnValue(baseNow + 5_000);
      const res2 = await fetch(`${baseUrl}/coupons/quote`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.167" },
        body: JSON.stringify({}),
      });
      expect(res2.status).toBe(400);
      await res2.text();
      expect(snapSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledTimes(1);
    } finally {
      nowSpy.mockRestore();
      snapSpy.mockRestore();
      errorSpy.mockRestore();
      warnSpy.mockRestore();
      h.db.__resetRunTransaction();
    }
  });
});
