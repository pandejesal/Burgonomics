import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * POST /orders/rate — the opaque-500 contract.
 *
 * The route's catch used to answer `res.status(500).json({ error: err.message })`
 * for unmapped errors, echoing Firestore/provider text (e.g. an invalid document
 * path) to the client. It now answers a fixed message + code and logs the real
 * error server-side, while typed 4xx refusals keep their own message and code.
 *
 * The rating service itself is stubbed here: the route, its auth and its
 * Zod boundary stay real, so a 400 below can only come from `validateBody`.
 */

vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  process.env.APP_CHECK_ENFORCEMENT = "";
});

const h = vi.hoisted(() => {
  const verifyIdToken = vi.fn(async (token: string) => {
    if (token === "rating-owner-token") {
      return { uid: "u_owner", role: "customer", firebase: { sign_in_provider: "password" } };
    }
    throw new Error("invalid token");
  });
  return { verifyIdToken, db: { collection: () => ({}) } };
});

vi.mock("../src/core/firebase", () => ({
  db: h.db,
  auth: { verifyIdToken: h.verifyIdToken },
  messaging: {},
}));

/**
 * Switchable service double: untyped Firestore-shaped throw by default; one
 * test flips it to a typed 409 refusal to prove the 4xx contract is untouched.
 */
const stub = vi.hoisted(() => ({ typedRefusal: false }));

vi.mock("../src/modules/orders/orderRating", async () => {
  const actual = await vi.importActual<any>("../src/modules/orders/orderRating");
  return {
    ...actual,
    createOrderRating: async () => {
      if (stub.typedRefusal) {
        throw Object.assign(new Error("Only delivered or completed orders can be rated."), {
          statusCode: 409,
          code: "ORDER_NOT_RATEABLE",
        });
      }
      throw new Error("7 PERMISSION_DENIED: Missing or insufficient permissions");
    },
  };
});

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
  stub.typedRefusal = false;
  vi.restoreAllMocks();
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function post(body: Record<string, unknown>) {
  return fetch(`${baseUrl}/orders/rate`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer rating-owner-token",
    },
    body: JSON.stringify(body),
  });
}

describe("POST /orders/rate — unmapped failures are opaque", () => {
  it("answers a Firestore-shaped throw with the fixed 500 body and logs the detail", async () => {
    const logged: unknown[][] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      logged.push(args);
    });

    const res = await post({ orderId: "ord_mine", stars: 5 });
    const body = await res.json();

    expect(res.status).toBe(500);
    expect(body).toEqual({ error: "Failed to record the rating", code: "RATING_FAILED" });
    // Neither the message nor anything Firestore-adjacent may reach the client.
    expect(JSON.stringify(body)).not.toContain("PERMISSION_DENIED");
    expect(JSON.stringify(body)).not.toContain("Firestore");

    // ...while the server log DOES carry it, so the failure stays diagnosable.
    const loggedText = logged.map((args) => args.map((a) => String(a)).join(" ")).join("\n");
    expect(loggedText).toContain("PERMISSION_DENIED");
  });

  it("keeps a typed 409 refusal's own message and code", async () => {
    stub.typedRefusal = true;
    try {
      const res = await post({ orderId: "ord_mine", stars: 5 });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        error: "Only delivered or completed orders can be rated.",
        code: "ORDER_NOT_RATEABLE",
      });
    } finally {
      stub.typedRefusal = false;
    }
  });
});

describe("POST /orders/rate — orderId boundary rejects path separators", () => {
  it("rejects orderId with / and .. with 400 and no Firestore text", async () => {
    for (const orderId of ["a/b", ".."]) {
      const res = await post({ orderId, stars: 5 });
      expect(res.status, `orderId=${orderId}`).toBe(400);
      // The service double would throw a 500 if it ran; a 400 here proves the
      // Zod boundary refused the id, and its message carries no SDK internals.
      const text = await res.text();
      expect(text).not.toMatch(/firestore|invalid document reference|invalid resource/i);
    }
  });
});
