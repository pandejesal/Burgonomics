import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * W6-R5-F4 — the rate-limit identity must parse the bearer exactly like auth.
 *
 * The general budget keys authenticated callers on `uid:<uid>`, which is only
 * fair if every spelling of the SAME Authorization header reaches the same
 * bucket. Auth accepts `/^bearer\s+(\S+)\s*$/i` (optionalAuthWithRevocationCheck
 * uses it verbatim, and `parseBearerToken` is that regex), while the identity
 * resolver used an exact-case `header.startsWith("Bearer ")`. A lowercase
 * `bearer <token>` authenticated as the customer but was budgeted as an
 * ANONYMOUS caller on the IP key — two people behind one NAT then shared one
 * budget, and one caller could spend two budgets by changing case.
 *
 * Measured through the limiter's own `RateLimit-Remaining` header on a probe
 * path (404, no route, no datastore), so the counters are read instead of
 * spending 100 requests. Only Firestore + the token verifier are doubles.
 */
vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  process.env.APP_CHECK_ENFORCEMENT = "";
});

const h = vi.hoisted(() => {
  const verifyIdToken = vi.fn(async (token: string) => {
    const known: Record<string, Record<string, unknown>> = {
      "case-user": { uid: "uid_case_user", role: "customer" },
      "case-user-b": { uid: "uid_case_user_b", role: "customer" },
    };
    const decoded = known[token];
    if (!decoded) throw new Error("invalid token");
    return decoded;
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

/** Must match GENERAL_RATE_LIMIT_MAX in src/index.ts. */
const GENERAL_BUDGET = 100;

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

/** One request through the GENERAL limiter only; returns the remaining budget. */
async function remaining(headers: Record<string, string>): Promise<number> {
  const res = await fetch(`${baseUrl}/__rate-limit-probe`, { headers });
  await res.text();
  expect(res.status).toBe(404);
  const header = res.headers.get("ratelimit-remaining");
  expect(header).not.toBeNull();
  return Number(header);
}

describe("general limiter identity — bearer scheme spelling (W6-R5-F4)", () => {
  it("buckets `bearer`, `Bearer` and `BEARER` for one token as the SAME uid budget", async () => {
    const ip = "203.0.113.61";
    const canonical = { "x-forwarded-for": ip, authorization: "Bearer case-user" };
    const lowercase = { "x-forwarded-for": ip, authorization: "bearer case-user" };
    const uppercase = { "x-forwarded-for": ip, authorization: "BEARER   case-user" };

    expect(await remaining(canonical)).toBe(GENERAL_BUDGET - 1);
    // Pre-fix this read 99: the lowercase header was ignored by the identity
    // resolver and the call fell into the anonymous IP bucket.
    expect(await remaining(lowercase)).toBe(GENERAL_BUDGET - 2);
    // `\s+` tolerance matches auth too: extra spaces between scheme and token.
    expect(await remaining(uppercase)).toBe(GENERAL_BUDGET - 3);

    // The token was actually verified for the lowercase spelling (it was not
    // silently treated as anonymous).
    const verifiedTokens = h.verifyIdToken.mock.calls.map((call) => call[0]);
    expect(verifiedTokens).toContain("case-user");
  });

  it("keeps a DIFFERENT account on its own budget even from the same address", async () => {
    const res = await remaining({
      "x-forwarded-for": "203.0.113.61",
      authorization: "Bearer case-user-b",
    });
    expect(res).toBe(GENERAL_BUDGET - 1);
  });

  it("keeps a real non-bearer scheme on the anonymous IP budget", async () => {
    // A header auth would REFUSE is not allowed to mint a uid bucket: it must
    // stay on the address key, like every other anonymous caller.
    const ip = "203.0.113.62";
    expect(
      await remaining({ "x-forwarded-for": ip, authorization: "Token case-user" })
    ).toBe(GENERAL_BUDGET - 1);
    // ...and it shares that address bucket with requests that carry no header.
    expect(await remaining({ "x-forwarded-for": ip })).toBe(GENERAL_BUDGET - 2);
  });

  it("does not let a bare scheme word authenticate a bucket", async () => {
    const ip = "203.0.113.63";
    expect(
      await remaining({ "x-forwarded-for": ip, authorization: "bearer" })
    ).toBe(GENERAL_BUDGET - 1);
    expect(
      await remaining({ "x-forwarded-for": ip, authorization: "bearer   " })
    ).toBe(GENERAL_BUDGET - 2);
  });
});

describe("lowercase bearer on a requireAuth-protected route", () => {
  // The identity fix above is only meaningful if AUTH also accepts the same
  // spelling: /consent/state is gated by bare `requireAuth`, so a 200 here is
  // end-to-end proof that `bearer <token>` authenticates exactly like
  // `Bearer <token>`.
  it("authenticates GET /consent/state with `bearer <token>`", async () => {
    const res = await fetch(`${baseUrl}/consent/state`, {
      headers: {
        "x-forwarded-for": "203.0.113.64",
        authorization: "bearer case-user",
      },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    // uid came from the VERIFIED token, so auth really ran.
    expect(body.uid).toBe("uid_case_user");
  });

  it("keeps malformed or unverifiable credentials on the 401 path", async () => {
    const foreignScheme = await fetch(`${baseUrl}/consent/state`, {
      headers: { "x-forwarded-for": "203.0.113.65", authorization: "Token case-user" },
    });
    expect(foreignScheme.status).toBe(401);
    expect(await foreignScheme.json()).toMatchObject({
      error: expect.stringMatching(/Missing or invalid Bearer token/),
    });

    const badToken = await fetch(`${baseUrl}/consent/state`, {
      headers: { "x-forwarded-for": "203.0.113.66", authorization: "bearer nope" },
    });
    expect(badToken.status).toBe(401);
    expect(await badToken.json()).toMatchObject({
      error: expect.stringMatching(/Token verification failed or revoked/),
    });
  });
});
