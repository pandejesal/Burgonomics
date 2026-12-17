import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * PETPOOJA_ONLY production profile — the refusal must be READABLE by a browser.
 *
 * W6-R5-F3: the profile gate used to run first in the chain, ahead of the S7
 * security headers and the CORS allowlist. A browser caller therefore received a
 * 503 with neither `nosniff` nor `Access-Control-Allow-Origin`: the web/partner
 * apps saw an opaque CORS/network failure instead of the typed `PETPOOJA_ONLY`
 * body, and the "every outcome carries the headers" claim was false for exactly
 * this response.
 *
 * Pinned here against the REAL app booted with PETPOOJA_ONLY=true:
 *  - a non-Petpooja route is still refused with 503 `PETPOOJA_ONLY`;
 *  - that refusal carries the S7 headers and the exact allowed origin;
 *  - a preflight is answered by CORS (so the body is readable at all);
 *  - a disallowed origin is still refused by the CORS policy;
 *  - /health and /petpooja/* are NOT refused by this gate.
 *
 * The env must be set before `src/index` is imported, because the profile is a
 * module-load decision. PETPOOJA_ENABLED=true is required too: the boot guard
 * refuses a "bridge with no bridge".
 */
vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  process.env.APP_CHECK_ENFORCEMENT = "";
  process.env.PETPOOJA_ONLY = "true";
  process.env.PETPOOJA_ENABLED = "true";
});

const h = vi.hoisted(() => {
  const verifyIdToken = vi.fn(async () => {
    throw new Error("invalid token");
  });

  const docRef = (path: string): any => ({
    id: path.split("/").pop(),
    path,
    get: async () => ({ exists: false, data: () => undefined }),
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

import { app } from "../src/index";

/** An EXACT origin from core/cors.ts (no wildcard, no regex). */
const ALLOWED_ORIGIN = "https://burgonomics.web.app";
const DISALLOWED_ORIGIN = "https://evil.example.com";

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

describe("PETPOOJA_ONLY refusal is a readable JSON response", () => {
  it("refuses a customer route with 503 PETPOOJA_ONLY + security and CORS headers", async () => {
    const res = await fetch(`${baseUrl}/orders/createWalkIn`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: ALLOWED_ORIGIN,
        "x-forwarded-for": "203.0.113.70",
      },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: "PETPOOJA_ONLY" });

    // S7 baseline headers, previously missing on this exact response.
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("strict-transport-security")).toContain("max-age=");
    expect(res.headers.get("x-powered-by")).toBeNull();

    // The browser can actually READ the body: exact origin, not a wildcard.
    expect(res.headers.get("access-control-allow-origin")).toBe(ALLOWED_ORIGIN);
    expect(res.headers.get("access-control-allow-credentials")).toBe("true");
    // A refused write is not cacheable.
    expect(res.headers.get("cache-control")).toBe("no-store, private");
  });

  it("refuses the bootstrap read the same way", async () => {
    const res = await fetch(`${baseUrl}/config/app`, {
      headers: { origin: ALLOWED_ORIGIN, "x-forwarded-for": "203.0.113.71" },
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: "PETPOOJA_ONLY" });
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("access-control-allow-origin")).toBe(ALLOWED_ORIGIN);
  });

  it("answers a preflight with CORS instead of refusing it as an API call", async () => {
    const res = await fetch(`${baseUrl}/orders/createWalkIn`, {
      method: "OPTIONS",
      headers: {
        origin: ALLOWED_ORIGIN,
        "access-control-request-method": "POST",
        "access-control-request-headers": "authorization,content-type",
        "x-forwarded-for": "203.0.113.72",
      },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe(ALLOWED_ORIGIN);
    expect(res.headers.get("access-control-allow-methods")).toMatch(/POST/);
    await res.text();
  });

  it("keeps the CORS allowlist authoritative for a foreign origin", async () => {
    const res = await fetch(`${baseUrl}/orders/createWalkIn`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: DISALLOWED_ORIGIN,
        "x-forwarded-for": "203.0.113.73",
      },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Forbidden" });
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("still serves /health", async () => {
    const res = await fetch(`${baseUrl}/health`, {
      headers: { origin: ALLOWED_ORIGIN, "x-forwarded-for": "203.0.113.74" },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "healthy" });
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("access-control-allow-origin")).toBe(ALLOWED_ORIGIN);
  });

  it("still routes /petpooja/* to the vendor bridge (not the profile gate)", async () => {
    const res = await fetch(`${baseUrl}/petpooja/webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": "203.0.113.75",
      },
      body: JSON.stringify({}),
    });
    // Fail-closed vendor auth, exactly as in the full profile: the request
    // reached the route's own chain instead of being refused by the profile.
    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.code).not.toBe("PETPOOJA_ONLY");
    expect(String(body.error)).toMatch(/Unauthorized/);
  });
});
