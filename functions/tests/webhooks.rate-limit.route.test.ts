import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createHmac } from "node:crypto";

/**
 * H4 (2026-12-02) — inbound webhooks were EXEMPT from every rate limit.
 *
 * The general limiter (100/15 min/IP) deliberately skips webhook paths, because
 * providers publish from shared egress IPs and one 429 would starve a whole
 * merchant population. Skipping it entirely left those paths UNBOUNDED, though:
 * HMAC verification refuses forged events, it does not slow down a flood of
 * well-formed ones, and every accepted delivery writes an audit row and reads
 * the datastore. `webhookLimiter` (src/index.ts) adds a webhook-scoped budget
 * (600/15 min/IP, same client-key scheme as the general limiter) evaluated
 * BEFORE any webhook handler.
 *
 * Contract pinned here, driving the REAL app from src/index.ts:
 *   1. a burst of shape-conforming /petpooja/webhook deliveries from one IP is
 *      answered 200 up to the budget and 429 after it;
 *   2. a correctly signed Razorpay delivery from a DIFFERENT provider IP, sent
 *      in the middle of that burst, still answers 200 — budgets are per client
 *      address, never global across providers;
 *   3. the audit trail cannot grow past the budget: exactly one audit row per
 *      ACCEPTED delivery, and a refused (429) delivery writes none, so the
 *      document count is bounded by the window budget;
 *   4. the general budget is untouched by the flood (a normal app route from the
 *      same IP still answers), and /health stays exempt from both.
 *
 * NO NETWORK EGRESS: an in-process datastore model answers every read/write.
 * HONESTY LIMIT: this proves middleware/route behaviour and the audit-write
 * bound, not Firestore's cross-process transaction semantics.
 */

/** Must equal WEBHOOK_RATE_LIMIT_MAX in src/index.ts — change both together. */
const WEBHOOK_BUDGET = 600;
/** Petpooja's shared egress address in this scenario (the flood). */
const FLOOD_IP = "198.51.100.7";
/** Razorpay's egress address — a different provider, so a different budget. */
const GATEWAY_IP = "198.51.100.8";
const RAZORPAY_SECRET = "h4_razorpay_webhook_secret_for_tests";

const { db, store, counters } = vi.hoisted(() => {
  // Set BEFORE src/config/env.ts is imported (its `config` snapshot is taken at
  // module evaluation), so the Petpooja shape-admission gate and the Razorpay
  // HMAC verifier both have a real secret to check against.
  process.env.BURGONOMICS_ENV = "dev";
  process.env.APP_CHECK_ENFORCEMENT = "";
  process.env.PETPOOJA_APP_KEY = "h4_petpooja_app_key_for_tests";
  process.env.RAZORPAY_WEBHOOK_SECRET = "h4_razorpay_webhook_secret_for_tests";

  const store = new Map<string, any>();
  /** Writes per collection, so "audit growth" is measurable, not inferred. */
  const counters = { auditWrites: 0 };

  const docRef = (collection: string, id: string) => {
    const path = `${collection}/${id}`;
    return {
      id,
      path,
      get: async () => ({
        exists: store.has(path),
        id,
        data: () => (store.has(path) ? store.get(path) : undefined),
      }),
      set: async (data: any, opts?: any) => {
        if (collection === "pos_webhook_audits") counters.auditWrites += 1;
        const existing = store.get(path);
        store.set(
          path,
          opts?.merge && existing && typeof existing === "object"
            ? { ...existing, ...data }
            : { ...data }
        );
      },
      create: async (data: any) => {
        // Firestore semantics the Razorpay idempotency lease depends on: a
        // create on an existing id REJECTS (that rejection is the claim).
        if (store.has(path)) {
          const err: any = new Error("ALREADY_EXISTS: Document already exists");
          err.code = 6;
          throw err;
        }
        store.set(path, { ...data });
      },
      update: async (data: any) => store.set(path, { ...(store.get(path) ?? {}), ...data }),
      delete: async () => void store.delete(path),
    };
  };

  const collectionFn = (collection: string) => {
    const filters: Array<{ field: string; value: any }> = [];
    const autoId = () => `auto_${Math.random().toString(36).slice(2, 10)}`;
    const query: any = {
      where: (field: string, _op: string, value: any) => {
        filters.push({ field, value });
        return query;
      },
      limit: () => query,
      orderBy: () => query,
      get: async () => {
        const docs = [...store.entries()]
          .filter(([path]) => path.startsWith(`${collection}/`))
          .filter(([, data]) =>
            filters.every((f) => data != null && data[f.field] === f.value)
          )
          .map(([path, data]) => ({ id: path.slice(collection.length + 1), data: () => data }));
        return { empty: docs.length === 0, size: docs.length, docs };
      },
      doc: (id?: string) => docRef(collection, id ?? autoId()),
    };
    return query;
  };

  const db: any = {
    collection: collectionFn,
    runTransaction: async (fn: any) =>
      fn({
        get: async (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
      }),
  };

  return { db, store, counters };
});

vi.mock("../src/core/firebase", () => ({
  db,
  admin: {
    firestore: {
      FieldValue: { serverTimestamp: () => "MOCK_TIMESTAMP", delete: () => "MOCK_DELETE" },
    },
  },
  auth: { verifyIdToken: vi.fn() },
  messaging: {},
}));

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (value: unknown) => ({ union: value }),
    arrayRemove: (...values: unknown[]) => ({ remove: values }),
    delete: () => "MOCK_DELETE",
  };
  const firestoreFn: any = vi.fn(() => db);
  firestoreFn.FieldValue = FieldValue;
  const authFn: any = vi.fn(() => ({ verifyIdToken: vi.fn(), getUser: vi.fn() }));
  return {
    default: {
      firestore: firestoreFn,
      auth: authFn,
      messaging: vi.fn(() => ({ send: vi.fn() })),
      appCheck: vi.fn(() => ({ verifyToken: vi.fn() })),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
      credential: { cert: vi.fn() },
    },
    firestore: firestoreFn,
    auth: authFn,
    messaging: vi.fn(() => ({ send: vi.fn() })),
    appCheck: vi.fn(() => ({ verifyToken: vi.fn() })),
    initializeApp: vi.fn(),
    apps: [{ name: "mock" }],
    credential: { cert: vi.fn() },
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

import { app } from "../src/index";

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  // The burst exercises scheduled-store-status logging on every delivery; silence
  // it so the suite's output stays readable (assertions do the talking).
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server.once("listening", () => resolve());
    server.once("error", reject);
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  vi.restoreAllMocks();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** A documented Get Store Status body: shape-conforming, no credential. */
function petpoojaDelivery(ip: string) {
  return fetch(`${baseUrl}/petpooja/webhook`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": ip },
    body: JSON.stringify({ restID: "res_h4_rate_limit_probe" }),
  });
}

function razorpaySignature(rawBody: string): string {
  return createHmac("sha256", RAZORPAY_SECRET).update(rawBody).digest("hex");
}

/**
 * A signature-verified Razorpay delivery. The event id is pre-seeded as an
 * already-completed claim, so the handler answers `already_processed` with a
 * 2xx without touching order state — the point here is the ROUTE reached the
 * handler at all, past the webhook budget.
 */
async function razorpayDelivery(ip: string): Promise<{ status: number; body: any }> {
  const eventId = "evt_h4_interleaved";
  store.set(`payment_audits/aud_evt_${eventId}`, { eventId, completedAt: 1 });
  const rawBody = JSON.stringify({
    id: eventId,
    event: "payment.captured",
    payload: {},
    created_at: Math.floor(Date.now() / 1000),
  });
  const res = await fetch(`${baseUrl}/payments/webhook`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-forwarded-for": ip,
      "x-razorpay-signature": razorpaySignature(rawBody),
      "x-razorpay-event-id": eventId,
    },
    body: rawBody,
  });
  return { status: res.status, body: await res.json() };
}

describe("webhook-scoped rate limit", () => {
  it(
    "429s a Petpooja burst after its own budget while a signed Razorpay delivery from another provider IP still answers 200",
    async () => {
      const before = counters.auditWrites;
      const statuses: number[] = [];
      let gateway: { status: number; body: any } | null = null;

      const total = WEBHOOK_BUDGET + 15;
      for (let i = 0; i < total; i += 1) {
        // Interleaved mid-burst: provider B must never inherit provider A's 429s.
        if (i === 10) gateway = await razorpayDelivery(GATEWAY_IP);
        const res = await petpoojaDelivery(FLOOD_IP);
        statuses.push(res.status);
        await res.text(); // drain, so the client keeps reusing connections
      }

      // 1. The budget is real, and it is exactly the budget (not "some requests
      //    failed somewhere"): the first WIN orders are served, the rest refused.
      expect(statuses.slice(0, WEBHOOK_BUDGET).every((s) => s === 200)).toBe(true);
      expect(statuses.slice(WEBHOOK_BUDGET).every((s) => s === 429)).toBe(true);
      expect(statuses.filter((s) => s === 200)).toHaveLength(WEBHOOK_BUDGET);
      expect(statuses.filter((s) => s === 429)).toHaveLength(15);

      // 2. The Razorpay lane is unaffected: its own budget is its own IP's.
      expect(gateway).not.toBeNull();
      expect(gateway!.status).toBe(200);
      expect(gateway!.body).toMatchObject({ status: "already_processed" });

      // 3. Audit growth is bounded by the budget: one row per ACCEPTED delivery,
      //    and the 429'd deliveries wrote nothing at all.
      expect(counters.auditWrites - before).toBe(WEBHOOK_BUDGET);

      // A refused delivery is refused by the LIMITER, with a machine code.
      const refused = await petpoojaDelivery(FLOOD_IP);
      expect(refused.status).toBe(429);
      expect(await refused.json()).toMatchObject({ code: "WEBHOOK_RATE_LIMITED" });
      // ...and it still wrote no audit row.
      expect(counters.auditWrites - before).toBe(WEBHOOK_BUDGET);

      // 4. The flood consumed the WEBHOOK budget only: a normal app route from
      //    the same address still answers (the general 100/15-min budget was
      //    untouched), and /health remains exempt from both.
      const appRoute = await fetch(`${baseUrl}/config/app`, {
        headers: { "x-forwarded-for": FLOOD_IP },
      });
      expect(appRoute.status).toBe(200);
      const health = await fetch(`${baseUrl}/health`, {
        headers: { "x-forwarded-for": FLOOD_IP },
      });
      expect(health.status).toBe(200);
    },
    180_000
  );

  /**
   * Muse review finding 1. Express routes are slash- and case-insensitive, so
   * `/payments/webhook/` and `/PAYMENTS/WEBHOOK` reach the SAME handler as
   * `/payments/webhook` — but the general limiter's skip compared `req.path`
   * with `===`, so those variants were NOT skipped. A webhook-shaped URL could
   * therefore burn the customer/staff 100-budget (DoS), and
   * `/dispatch/webhooks/borzo/` was counted by both limiters.
   */
  it(
    "counts slash/case variants of a webhook path against the WEBHOOK budget only, never the general one",
    async () => {
      const variantIp = "198.51.100.9";
      const postWebhookVariant = (path: string) =>
        fetch(`${baseUrl}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": variantIp },
          body: JSON.stringify({ restID: "res_h4_variant_probe" }),
        });

      // 1) 101 trailing-slash Razorpay deliveries from ONE address. They reach
      //    the handler (no signature => 401), and the 101st must NOT be a 429:
      //    on the old exact-match skip this address would have spent its entire
      //    general budget here.
      const trailingSlash: number[] = [];
      for (let i = 0; i < 101; i += 1) {
        const res = await postWebhookVariant("/payments/webhook/");
        trailingSlash.push(res.status);
        await res.text();
      }
      expect(trailingSlash.every((status) => status === 401)).toBe(true);
      expect(trailingSlash).not.toContain(429);

      // 2) The general budget is untouched by those 101 webhook-shaped calls.
      const appRoute = await fetch(`${baseUrl}/config/app`, {
        headers: { "x-forwarded-for": variantIp },
      });
      expect(appRoute.status).toBe(200);

      // 3) Exhaust the webhook budget with a MIX of the two spellings. The
      //    arithmetic is the proof they share ONE counter: 101 already spent, so
      //    exactly 499 more are served before the ceiling.
      const mixed: number[] = [];
      for (let i = 0; i < WEBHOOK_BUDGET - 101; i += 1) {
        const res = await postWebhookVariant(
          i % 2 === 0 ? "/petpooja/webhook" : "/petpooja/webhook/"
        );
        mixed.push(res.status);
        await res.text();
      }
      expect(mixed).not.toContain(429);

      // 4) Past 600 counted deliveries the variants are refused together — the
      //    CASE variant included, because it routes to the same handler.
      for (const path of [
        "/petpooja/webhook",
        "/petpooja/webhook/",
        "/PETPOOJA/WEBHOOK",
        "/payments/webhook/",
      ]) {
        const res = await postWebhookVariant(path);
        expect(res.status).toBe(429);
        expect(await res.json()).toMatchObject({ code: "WEBHOOK_RATE_LIMITED" });
      }

      // 5) 606 webhook-shaped deliveries, and the general budget is still
      //    intact (a single app call is served).
      const stillServed = await fetch(`${baseUrl}/config/app`, {
        headers: { "x-forwarded-for": variantIp },
      });
      expect(stillServed.status).toBe(200);
    },
    180_000
  );

  /**
   * Muse review finding 2. `startsWith("/dispatch/webhooks/")` matched the BARE
   * prefix — a 404 with no route — and the general limiter's frozen list named
   * only borzo/shadowfax, so a future provider subpath would be counted twice
   * (webhook + general) while a 404 burned webhook budget.
   *
   * Asserted through the limiters' own counters (`RateLimit-Remaining`, draft-6
   * headers) rather than by spending 600 requests.
   */
  it("does not charge the webhook budget for the bare /dispatch/webhooks/ 404, and charges exactly one for a real subpath", async () => {
    const dispatchIp = "198.51.100.10";

    const post = (path: string) =>
      fetch(`${baseUrl}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": dispatchIp },
        body: JSON.stringify({ event: "order.status", order_id: "ord_h4_dispatch" }),
      });
    const webhookRemaining = async (path: string): Promise<number> => {
      const res = await post(path);
      await res.text();
      const header = res.headers.get("ratelimit-remaining");
      expect(header).not.toBeNull();
      return Number(header);
    };

    // A real provider callback: one webhook unit (599 left of 600).
    const baseline = await webhookRemaining("/dispatch/webhooks/borzo");
    expect(baseline).toBe(WEBHOOK_BUDGET - 1);

    // Five requests to the BARE prefix: no route lives there, so all 404 and
    // NONE of them may touch the webhook budget.
    for (let i = 0; i < 5; i += 1) {
      const res = await post("/dispatch/webhooks/");
      expect(res.status).toBe(404);
      await res.text();
    }

    // One more real callback: the counter moved by exactly ONE, so the five
    // bare-prefix 404s cost nothing.
    expect(await webhookRemaining("/dispatch/webhooks/borzo")).toBe(baseline - 1);

    // A real SUBPATH is a webhook: it spends exactly one webhook unit...
    const subpath = await post("/dispatch/webhooks/borzo/extra");
    expect(subpath.status).toBe(404);
    await subpath.text();
    // ...which is the only unit the next delivery sees.
    expect(await webhookRemaining("/dispatch/webhooks/borzo")).toBe(baseline - 3);

    // The general budget was charged for the five bare 404s and this probe —
    // and nothing else. Any webhook-path request above leaking into the general
    // counter would read lower than 100 - 5 - 1.
    const general = await fetch(`${baseUrl}/config/app`, {
      headers: { "x-forwarded-for": dispatchIp },
    });
    expect(general.status).toBe(200);
    expect(Number(general.headers.get("ratelimit-remaining"))).toBe(100 - 5 - 1);
  });

  it("M9: HTTP JSON webhook routes reject non-JSON Content-Type with 415 while accepting +json", async () => {
    for (const path of ["/payments/webhook", "/payouts/webhook", "/dispatch/webhooks/borzo"]) {
      const res = await fetch(`${baseUrl}${path}`, {
        method: "POST",
        headers: {
          "content-type": "text/plain",
          "x-forwarded-for": "198.51.100.25",
        },
        body: JSON.stringify({ id: "evt_m9_http", event: "payment.captured" }),
      });
      expect(res.status, `${path} should reject text/plain`).toBe(415);
      expect(await res.json()).toMatchObject({ code: "UNSUPPORTED_MEDIA_TYPE" });
    }

    const eventId = "evt_m9_plus_json";
    store.set(`payment_audits/aud_evt_${eventId}`, { eventId, completedAt: 1 });
    const rawBody = JSON.stringify({
      id: eventId,
      event: "payment.captured",
      payload: {},
      created_at: Math.floor(Date.now() / 1000),
    });
    const okRes = await fetch(`${baseUrl}/payments/webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/cloudevents+json; charset=utf-8",
        "x-forwarded-for": "198.51.100.26",
        "x-razorpay-signature": razorpaySignature(rawBody),
        "x-razorpay-event-id": eventId,
      },
      body: rawBody,
    });
    expect(okRes.status).toBe(200);
  });
});
