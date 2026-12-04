import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Server } from "http";
import type { AddressInfo } from "net";

/**
 * POST /orders/rate — customer order ratings, persisted server-side.
 *
 * Before this route existed a submitted rating lived only in the customer's
 * `localStorage`, so the store never saw it (and the baseline for every case
 * below is 404: the path simply did not exist). These cases drive the REAL
 * Express handler through the real middleware chain; only Firestore and the
 * token verifier are doubled, so the assertions are about the documents the
 * route really writes and the statuses it really returns.
 */

vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  process.env.APP_CHECK_ENFORCEMENT = "";
});

const h = vi.hoisted(() => {
  const docs = new Map<string, any>();
  const writes: Array<{ path: string; data: any }> = [];
  const verifyIdToken = vi.fn(async (token: string) => {
    if (token === "owner-token") {
      return { uid: "u_owner", role: "customer", firebase: { sign_in_provider: "password" } };
    }
    if (token === "other-token") {
      return { uid: "u_other", role: "customer", firebase: { sign_in_provider: "password" } };
    }
    if (token === "guest-token") {
      return { uid: "u_guest", firebase: { sign_in_provider: "anonymous" } };
    }
    throw new Error("invalid token");
  });

  const docRef = (path: string) => ({
    path,
    id: path.split("/").pop(),
    get: async () => ({ exists: docs.has(path), data: () => docs.get(path) }),
    set: async (data: any) => {
      writes.push({ path, data });
      docs.set(path, { ...data });
    },
  });

  const db: any = {
    collection(name: string) {
      return {
        doc: (id: string) => docRef(`${name}/${id}`),
      };
    },
    // The service decides "create vs replay" inside one transaction. The
    // double serialises the body against the same map, exactly like the real
    // atomic read-then-write.
    runTransaction: async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any) => ref.set(data),
      }),
  };

  const messaging = {
    send: vi.fn(async () => "id"),
    sendEachForMulticast: vi.fn(async () => ({ successCount: 0, failureCount: 0, responses: [] })),
    subscribeToTopic: vi.fn(async () => ({ failureCount: 0 })),
    unsubscribeFromTopic: vi.fn(async () => ({ failureCount: 0 })),
  };

  return { docs, writes, verifyIdToken, db, messaging };
});

vi.mock("../src/core/firebase", () => ({
  db: h.db,
  auth: { verifyIdToken: h.verifyIdToken },
  messaging: h.messaging,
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

// The source imports the modular subpath entrypoints; project the legacy
// root-namespace double onto each of them (same rules as every other suite).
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
import { orderRatingSchema } from "../src/core/validation";
import { normaliseRatingTags } from "../src/modules/orders/orderRating";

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

beforeEach(() => {
  h.docs.clear();
  h.writes.length = 0;

  h.docs.set("orders/ord_mine", {
    customerId: "u_owner",
    userId: "u_owner",
    storeId: "store_1",
    branchId: "branch_1",
    status: { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true },
  });
  // Legacy doc bound by userId only (the pair the rules and cancel path read).
  h.docs.set("orders/ord_legacy", {
    userId: "u_owner",
    branchId: "branch_2",
    status: { code: "PICKED_UP", label: "Picked up", kind: "completed", terminal: true },
  });
  h.docs.set("orders/ord_completed", {
    customerId: "u_owner",
    branchId: "branch_1",
    status: { code: "COMPLETED", label: "Completed", kind: "completed", terminal: true },
  });
  // No explicit branchId: the authoritative store mapping must resolve it.
  h.docs.set("orders/ord_store_mapped", {
    customerId: "u_owner",
    storeId: "store_9",
    status: { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true },
  });
  h.docs.set("stores/store_9", { partnerBranchId: "branch_9" });

  h.docs.set("orders/ord_someone_else", {
    customerId: "u_other",
    branchId: "branch_1",
    status: { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true },
  });
  h.docs.set("orders/ord_preparing", {
    customerId: "u_owner",
    branchId: "branch_1",
    status: { code: "PREPARING", label: "Preparing", kind: "in_progress", terminal: false },
  });
  h.docs.set("orders/ord_cancelled", {
    customerId: "u_owner",
    branchId: "branch_1",
    status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
  });
});

function post(body: Record<string, unknown>, token: string | null = "owner-token") {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  return fetch(`${baseUrl}/orders/rate`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

function ratingWrites() {
  return h.writes.filter((w) => w.path.startsWith("order_ratings/"));
}

describe("POST /orders/rate — success", () => {
  it("stores the rating for the caller's delivered order and echoes it back", async () => {
    const res = await post({
      orderId: "ord_mine",
      stars: 5,
      tags: ["Hot & Fresh", "  Hot & Fresh  ", "Fast Delivery"],
      comment: "  arrived warm  ",
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    // Identity is the TOKEN, never the body.
    expect(body.rating.uid).toBe("u_owner");
    expect(body.rating.orderId).toBe("ord_mine");
    expect(body.rating.stars).toBe(5);
    // Trimmed, then deduped (first occurrence wins; comparison is exact).
    expect(body.rating.tags).toEqual(["Hot & Fresh", "Fast Delivery"]);
    expect(body.rating.comment).toBe("arrived warm");
    expect(body.rating.branchId).toBe("branch_1");
    expect(body.rating.storeId).toBe("store_1");

    expect(ratingWrites()).toHaveLength(1);
    const stored = ratingWrites()[0].data;
    expect(stored).toMatchObject({
      orderId: "ord_mine",
      uid: "u_owner",
      stars: 5,
      tags: ["Hot & Fresh", "Fast Delivery"],
      comment: "arrived warm",
      branchId: "branch_1",
      storeId: "store_1",
      createdAt: "UNIT_TIMESTAMP",
      updatedAt: "UNIT_TIMESTAMP",
    });
  });

  it("omits the comment field entirely when none was sent", async () => {
    const res = await post({ orderId: "ord_mine", stars: 4 });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.rating).not.toHaveProperty("comment");
    expect(ratingWrites()[0].data).not.toHaveProperty("comment");
    expect(body.rating.tags).toEqual([]);
  });

  it("accepts a legacy order bound by userId only", async () => {
    const res = await post({ orderId: "ord_legacy", stars: 3 });
    expect(res.status).toBe(200);
    expect(ratingWrites()[0].data.uid).toBe("u_owner");
  });

  it("accepts a COMPLETED (dine-in) order", async () => {
    const res = await post({ orderId: "ord_completed", stars: 5 });
    expect(res.status).toBe(200);
  });

  it("resolves branchId through the authoritative store mapping when the order carries none", async () => {
    const res = await post({ orderId: "ord_store_mapped", stars: 5 });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.rating.branchId).toBe("branch_9");
    expect(body.rating.storeId).toBe("store_9");
  });
});

describe("POST /orders/rate — ownership and identity", () => {
  it("refuses another customer's order with 403 and writes nothing", async () => {
    const res = await post({ orderId: "ord_someone_else", stars: 5 });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.code).toBe("ORDER_NOT_OWNED");
    expect(ratingWrites()).toHaveLength(0);
  });

  it("refuses a guest (Firebase anonymous auth) with 403 and writes nothing", async () => {
    const res = await post({ orderId: "ord_mine", stars: 5 }, "guest-token");
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.code).toBe("GUEST_NOT_ALLOWED");
    expect(ratingWrites()).toHaveLength(0);
  });

  it("requires authentication before any lookup (401, unchanged requireAuth contract)", async () => {
    const res = await post({ orderId: "ord_mine", stars: 5 }, null);
    expect(res.status).toBe(401);
    expect(ratingWrites()).toHaveLength(0);
  });

  it("never trusts a body-supplied uid", async () => {
    // `uid` is not part of the schema, so `.strict()` rejects the attempt
    // outright instead of letting a caller rate as someone else.
    const res = await post({ orderId: "ord_someone_else", stars: 5, uid: "u_other" });
    expect(res.status).toBe(400);
    expect(ratingWrites()).toHaveLength(0);
  });
});

describe("POST /orders/rate — rating shape", () => {
  it("rejects a missing/empty rating", async () => {
    const missing = await post({ orderId: "ord_mine" });
    expect(missing.status).toBe(400);
    expect(ratingWrites()).toHaveLength(0);
  });

  it("rejects out-of-range and non-integer stars", async () => {
    for (const stars of [0, 6, -1, 4.5, "5"]) {
      const res = await post({ orderId: "ord_mine", stars });
      expect(res.status, `stars=${JSON.stringify(stars)}`).toBe(400);
    }
    expect(ratingWrites()).toHaveLength(0);
  });

  it("rejects an unknown tag shape (non-array, non-string entries, too many, too long, blank)", async () => {
    const badTagBodies = [
      { tags: "Hot & Fresh" },
      { tags: [1, 2] },
      { tags: ["a", "b", "c", "d", "e", "f"] },
      { tags: ["x".repeat(41)] },
      { tags: ["   "] },
      { tags: [{ label: "Hot & Fresh" }] },
    ];
    for (const extra of badTagBodies) {
      const res = await post({ orderId: "ord_mine", stars: 5, ...extra });
      expect(res.status, JSON.stringify(extra).slice(0, 60)).toBe(400);
    }
    expect(ratingWrites()).toHaveLength(0);
  });

  it("rejects unknown keys via the strict schema", async () => {
    const res = await post({ orderId: "ord_mine", stars: 5, branchId: "branch_forged" });
    expect(res.status).toBe(400);
    expect(ratingWrites()).toHaveLength(0);
  });

  it("pins the Zod boundary itself (independent of the route)", () => {
    expect(orderRatingSchema.safeParse({ orderId: "o", stars: 5 }).success).toBe(true);
    expect(orderRatingSchema.safeParse({ orderId: "o" }).success).toBe(false);
    expect(orderRatingSchema.safeParse({ orderId: "", stars: 5 }).success).toBe(false);
    expect(orderRatingSchema.safeParse({ orderId: "o", stars: 2.5 }).success).toBe(false);
    expect(orderRatingSchema.safeParse({ orderId: "o", stars: 5, tags: ["a", "a", "b"] }).success).toBe(
      true,
    ); // dedupe is the service's job; the boundary bounds the array only
    expect(orderRatingSchema.safeParse({ orderId: "o", stars: 5, comment: "x".repeat(1001) }).success).toBe(
      false,
    );
  });

  it("normalises tags as the service contract promises", () => {
    expect(normaliseRatingTags([" a ", "a", "  ", "b", 7 as any])).toEqual(["a", "b"]);
    expect(normaliseRatingTags(undefined)).toEqual([]);
    expect(normaliseRatingTags(Array.from({ length: 9 }, (_, i) => `t${i}`))).toHaveLength(5);
  });
});

describe("POST /orders/rate — rateable state", () => {
  it("refuses an in-progress order with 409 ORDER_NOT_RATEABLE", async () => {
    const res = await post({ orderId: "ord_preparing", stars: 5 });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("ORDER_NOT_RATEABLE");
    expect(ratingWrites()).toHaveLength(0);
  });

  it("refuses a cancelled order with 409 ORDER_NOT_RATEABLE", async () => {
    const res = await post({ orderId: "ord_cancelled", stars: 5 });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("ORDER_NOT_RATEABLE");
    expect(ratingWrites()).toHaveLength(0);
  });
});

describe("POST /orders/rate — one rating per order", () => {
  it("answers a repeat by the SAME uid idempotently (one document, stored values)", async () => {
    const first = await post({ orderId: "ord_mine", stars: 4, tags: ["Crispy Buns"] });
    expect(first.status).toBe(200);
    const firstRating = (await first.json()).rating;

    const second = await post({ orderId: "ord_mine", stars: 1, tags: ["Fast Delivery"] });
    expect(second.status).toBe(200);
    const secondRating = (await second.json()).rating;

    // Exactly ONE document was ever written, and the replay returns the
    // STORED values, not the values the second request asked for.
    expect(ratingWrites()).toHaveLength(1);
    expect(secondRating).toEqual(firstRating);
    expect(secondRating.stars).toBe(4);
    expect(secondRating.tags).toEqual(["Crispy Buns"]);
  });

  it("refuses a repeat by a DIFFERENT uid with 409 and keeps the original rating", async () => {
    const first = await post({ orderId: "ord_mine", stars: 5 });
    expect(first.status).toBe(200);

    // Same order, another account that (legitimately) also owns it — the
    // rating itself is what is taken, so the second account is refused.
    h.docs.set("orders/ord_mine", {
      ...h.docs.get("orders/ord_mine"),
      userId: "u_other",
    });
    const second = await post({ orderId: "ord_mine", stars: 1 }, "other-token");
    expect(second.status).toBe(409);
    expect((await second.json()).code).toBe("ORDER_ALREADY_RATED");
    expect(ratingWrites()).toHaveLength(1);
    expect(ratingWrites()[0].data.uid).toBe("u_owner");
  });

  it("answers a non-existent order with 404 and writes nothing", async () => {
    const res = await post({ orderId: "ord_does_not_exist", stars: 5 });
    expect(res.status).toBe(404);
    expect((await res.json()).code).toBe("ORDER_NOT_FOUND");
    expect(ratingWrites()).toHaveLength(0);
  });

  it("answers a foreign order's id with 403 rather than leaking its existence", async () => {
    const res = await post({ orderId: "ord_someone_else", stars: 5 });
    const body = await res.json();
    expect(res.status).toBe(403);
    expect(body.code).toBe("ORDER_NOT_OWNED");
  });
});
