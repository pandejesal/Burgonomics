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
  /**
   * Per-document commit counter. A transaction records the version of every
   * document it reads; if any of them moved before commit, the attempt is
   * ABORTED and re-run — the same optimistic concurrency the real SDK applies,
   * so a `Promise.all` race is a real race here and not two blind writes.
   */
  const versions = new Map<string, number>();
  const writes: Array<{ path: string; data: any }> = [];
  /** Every document read, transaction or not (proves "nothing was read"). */
  const reads: string[] = [];

  const versionOf = (path: string) => versions.get(path) ?? 0;

  const snapshotOf = (path: string) => ({
    exists: docs.has(path),
    data: () => docs.get(path),
  });

  const applyWrite = (path: string, data: any) => {
    writes.push({ path, data });
    docs.set(path, { ...data });
    versions.set(path, versionOf(path) + 1);
  };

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
    if (token === "anon-token") {
      return { uid: "u_guest_anon", role: "customer", firebase: { sign_in_provider: "anonymous" } };
    }
    throw new Error("invalid token");
  });

  const docRef = (path: string) => ({
    path,
    id: path.split("/").pop(),
    get: async () => {
      reads.push(path);
      return snapshotOf(path);
    },
    set: async (data: any) => {
      applyWrite(path, data);
    },
  });

  let abortCount = 0;
  const abort = () =>
    Object.assign(new Error("10 ABORTED: Too much contention on these documents."), { code: 10 });

  /**
   * Optional commit barrier. When set, an attempt that has buffered writes
   * waits here BEFORE the version check, which lets a second transaction
   * finish its reads first — the same interleaving two devices produce, made
   * deterministic instead of relying on request scheduling.
   */
  let commitBarrier: (() => Promise<void>) | null = null;

  const db: any = {
    collection(name: string) {
      return {
        doc: (id: string) => {
          // The real SDK rejects these before any network call; the service
          // must refuse them itself rather than let a raw FirebaseError become
          // a 500.
          const raw = String(id);
          if (!raw || raw === "." || raw === ".." || raw.includes("/")) {
            throw Object.assign(
              new Error(
                `Value for argument "documentPath" is not a valid resource path: ${name}/${raw}`
              ),
              { code: "invalid-argument" }
            );
          }
          return docRef(`${name}/${raw}`);
        },
      };
    },
    /**
     * Versioned transaction double. Reads are recorded per attempt, writes are
     * buffered and only applied if no read version moved; a conflict re-runs
     * the callback (up to `maxAttempts`, default 5 like the SDK). Non-ABORTED
     * errors — the service's own 4xx serviceError refusals — rethrow at once.
     */
    runTransaction: async (fn: any, options?: { maxAttempts?: number }) => {
      const maxAttempts = options?.maxAttempts ?? 5;
      let lastError: unknown;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        const readVersions = new Map<string, number>();
        const pending: Array<{ path: string; data: any }> = [];
        const tx = {
          get: (ref: any) => {
            reads.push(ref.path);
            readVersions.set(ref.path, versionOf(ref.path));
            return snapshotOf(ref.path);
          },
          set: (ref: any, data: any) => {
            pending.push({ path: ref.path, data });
          },
        };
        try {
          const result = await fn(tx);
          if (commitBarrier && pending.length > 0) await commitBarrier();
          for (const [path, seen] of readVersions) {
            if (versionOf(path) !== seen) {
              abortCount += 1;
              throw abort();
            }
          }
          for (const write of pending) applyWrite(write.path, write.data);
          return result;
        } catch (error: any) {
          lastError = error;
          if (error?.code !== 10 || attempt === maxAttempts - 1) throw error;
        }
      }
      throw lastError;
    },
  };

  const messaging = {
    send: vi.fn(async () => "id"),
    sendEachForMulticast: vi.fn(async () => ({ successCount: 0, failureCount: 0, responses: [] })),
    subscribeToTopic: vi.fn(async () => ({ failureCount: 0 })),
    unsubscribeFromTopic: vi.fn(async () => ({ failureCount: 0 })),
  };

  return {
    docs,
    versions,
    writes,
    reads,
    verifyIdToken,
    db,
    messaging,
    abort,
    abortCount: () => abortCount,
    resetAbortCount: () => {
      abortCount = 0;
    },
    setCommitBarrier: (barrier: (() => Promise<void>) | null) => {
      commitBarrier = barrier;
    },
  };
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
import { createOrderRating, normaliseRatingTags } from "../src/modules/orders/orderRating";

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
  h.versions.clear();
  h.writes.length = 0;
  h.reads.length = 0;
  h.resetAbortCount();
  h.setCommitBarrier(null);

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
  // The real id shape the customer app mints.
  h.docs.set("orders/ord_1732_AB12CD", {
    customerId: "u_owner",
    branchId: "branch_1",
    status: { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true },
  });
  // No explicit branchId: the authoritative store mapping must resolve it.
  h.docs.set("orders/ord_store_mapped", {
    customerId: "u_owner",
    storeId: "store_9",
    status: { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true },
  });
  h.docs.set("stores/store_9", { partnerBranchId: "branch_9" });
  // The order contradicts itself: the two store references name different
  // stores, so neither may be stamped on the rating.
  h.docs.set("orders/ord_store_conflict", {
    customerId: "u_owner",
    storeId: "store_1",
    store: { id: "store_2" },
    branchId: "branch_1",
    status: { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true },
  });
  h.docs.set("orders/ord_store_agree", {
    customerId: "u_owner",
    storeId: "store_1",
    store: { id: "store_1" },
    branchId: "branch_1",
    status: { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true },
  });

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

/**
 * Two-party commit barrier: both transactions must finish their reads before
 * either may commit. The 2s cap keeps a missing partner from hanging the suite
 * (the interleaving is otherwise guaranteed because both fetches are in flight
 * before either handler awaits).
 */
function twoPartyCommitBarrier(): () => Promise<void> {
  let arrivals = 0;
  let release: () => void = () => {};
  const reached = new Promise<void>((resolve) => {
    release = resolve;
  });
  return async () => {
    arrivals += 1;
    if (arrivals >= 2) {
      release();
      return;
    }
    await Promise.race([reached, new Promise<void>((resolve) => setTimeout(resolve, 2000))]);
  };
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

  it("lets only the canonical customerId of a DISAGREEING order rate it (W7-R5-F6)", async () => {
    // customerId=A, userId=B: the pre-fix OR-of-aliases let B rate A's order.
    h.docs.set("orders/ord_alias_conflict", {
      customerId: "u_owner",
      userId: "u_other",
      branchId: "branch_1",
      status: { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true },
    });

    const byAlias = await post({ orderId: "ord_alias_conflict", stars: 5 }, "other-token");
    expect(byAlias.status).toBe(403);
    expect((await byAlias.json()).code).toBe("ORDER_NOT_OWNED");
    expect(ratingWrites()).toHaveLength(0);

    const byCanonical = await post({ orderId: "ord_alias_conflict", stars: 4 });
    expect(byCanonical.status).toBe(200);
    expect(ratingWrites()).toHaveLength(1);
    expect(ratingWrites()[0].data.uid).toBe("u_owner");
  });

  it("keeps a STAMPED guest-migrated order rateable by the permanent account", async () => {
    // auth/guestMigration.ts rewrites customerId to the permanent uid, leaves
    // userId on the anonymous source and stamps it as originalCustomerId.
    h.docs.set("orders/ord_migrated", {
      customerId: "u_owner",
      userId: "u_guest_anon",
      originalCustomerId: "u_guest_anon",
      branchId: "branch_1",
      status: { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true },
    });

    const res = await post({ orderId: "ord_migrated", stars: 5 });
    expect(res.status).toBe(200);
    expect(ratingWrites()[0].data.uid).toBe("u_owner");
    expect(ratingWrites()[0].data.orderId).toBe("ord_migrated");
  });

  it("still refuses the ANONYMOUS source alias of a stamped migration (the stamp proves the permanent owner)", async () => {
    h.docs.set("orders/ord_migrated_alias", {
      customerId: "u_owner",
      userId: "u_guest_anon",
      originalCustomerId: "u_guest_anon",
      branchId: "branch_1",
      status: { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true },
    });
    // The anonymous source of a migrated order is not its owner, whatever the
    // stamp says: only the permanent account may rate it.
    const res = await post({ orderId: "ord_migrated_alias", stars: 5 }, "anon-token");
    expect(res.status).toBe(403);
    expect(ratingWrites()).toHaveLength(0);
  });

  it("refuses a THIRD party on an order whose aliases disagree", async () => {
    h.docs.set("orders/ord_alias_conflict_b", {
      customerId: "u_owner",
      userId: "u_guest_anon",
      branchId: "branch_1",
      status: { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true },
    });
    const res = await post({ orderId: "ord_alias_conflict_b", stars: 5 }, "other-token");
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("ORDER_NOT_OWNED");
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

  it("answers a non-existent order id exactly like a foreign order (no existence oracle)", async () => {
    // Both cases must be indistinguishable: a 404 here and a 403 there would
    // tell a prober which order ids exist. One status, one body, byte for
    // byte: 403 ORDER_NOT_OWNED.
    const missing = await post({ orderId: "ord_never_existed", stars: 5 });
    const foreign = await post({ orderId: "ord_someone_else", stars: 5 });

    expect(missing.status).toBe(403);
    expect(foreign.status).toBe(403);
    const missingBody = await missing.text();
    const foreignBody = await foreign.text();
    expect(missingBody).toBe(foreignBody);
    expect(JSON.parse(missingBody)).toMatchObject({ code: "ORDER_NOT_OWNED" });
    expect(ratingWrites()).toHaveLength(0);
  });
});

describe("POST /orders/rate — orderId is a Firestore document id", () => {
  it("rejects path separators and dot segments with 400 before any read or write", async () => {
    for (const orderId of ["a/b", "..", "a%2Fb"]) {
      const res = await post({ orderId, stars: 5 });
      expect(res.status, `orderId=${orderId}`).toBe(400);
      // A raw FirebaseError would say "Invalid document reference"; the
      // refusal must carry none of that.
      const body = await res.text();
      expect(body).not.toMatch(/firestore|invalid document reference|invalid resource/i);
    }
    expect(h.reads).toHaveLength(0);
    expect(ratingWrites()).toHaveLength(0);
  });

  it("accepts the id shape the customer app really mints", async () => {
    const res = await post({ orderId: "ord_1732_AB12CD", stars: 4 });
    expect(res.status).toBe(200);
    expect(ratingWrites()).toHaveLength(1);
    expect(ratingWrites()[0].path).toBe("order_ratings/ord_1732_AB12CD");
  });

  it("pins the charset in the Zod boundary itself", () => {
    expect(orderRatingSchema.safeParse({ orderId: "a/b", stars: 5 }).success).toBe(false);
    expect(orderRatingSchema.safeParse({ orderId: "..", stars: 5 }).success).toBe(false);
    expect(orderRatingSchema.safeParse({ orderId: "a%2Fb", stars: 5 }).success).toBe(false);
    expect(orderRatingSchema.safeParse({ orderId: "ord_1732_AB12CD", stars: 5 }).success).toBe(true);
  });

  it("refuses the same ids in the service for a direct caller (no raw SDK throw)", async () => {
    await expect(
      createOrderRating({ orderId: "a/b", uid: "u_owner", stars: 5 })
    ).rejects.toMatchObject({ code: "INVALID_ORDER_ID", statusCode: 400 });
    expect(h.reads).toHaveLength(0);
    expect(ratingWrites()).toHaveLength(0);
  });
});

describe("POST /orders/rate — guest gate inside the service", () => {
  it("refuses a guest with 403 before any read, for a direct caller", async () => {
    await expect(
      createOrderRating({ orderId: "ord_mine", uid: "u_guest", stars: 5, isAnonymous: true })
    ).rejects.toMatchObject({ code: "GUEST_NOT_ALLOWED", statusCode: 403 });
    expect(h.reads).toHaveLength(0);
    expect(ratingWrites()).toHaveLength(0);
  });
});

describe("POST /orders/rate — store attribution fails closed", () => {
  it("stores null when the explicit storeId and the nested store.id disagree", async () => {
    const res = await post({ orderId: "ord_store_conflict", stars: 5 });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.rating.storeId).toBeNull();
    expect(ratingWrites()[0].data.storeId).toBeNull();
  });

  it("stores the reference when both references agree", async () => {
    const res = await post({ orderId: "ord_store_agree", stars: 5 });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.rating.storeId).toBe("store_1");
    expect(ratingWrites()[0].data.storeId).toBe("store_1");
  });
});

describe("POST /orders/rate — branch is resolved from the store, not the claim (W7-R5-F7)", () => {
  it("stamps NO branch when the order claims b2 but its store resolves to b1", async () => {
    h.docs.set("stores/store_b1", { partnerBranchId: "branch_b1" });
    h.docs.set("orders/ord_branch_claim_conflict", {
      customerId: "u_owner",
      storeId: "store_b1",
      branchId: "branch_b2",
      status: { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true },
    });

    const res = await post({ orderId: "ord_branch_claim_conflict", stars: 5 });
    expect(res.status).toBe(200);
    const body = await res.json();
    // Never the forged claim, and never a silent override that would file the
    // rating against another live outlet either: the contradiction stamps null.
    expect(body.rating.branchId).toBeNull();
    expect(body.rating.branchId).not.toBe("branch_b2");
    expect(ratingWrites()[0].data.branchId).toBeNull();
    expect(ratingWrites()[0].data.storeId).toBe("store_b1");
  });

  it("stamps the store's authoritative branch when the order claim agrees", async () => {
    h.docs.set("stores/store_b1", { partnerBranchId: "branch_b1" });
    h.docs.set("orders/ord_branch_claim_ok", {
      customerId: "u_owner",
      store: { id: "store_b1" },
      branchId: "branch_b1",
      status: { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true },
    });

    const res = await post({ orderId: "ord_branch_claim_ok", stars: 5 });
    expect(res.status).toBe(200);
    expect((await res.json()).rating.branchId).toBe("branch_b1");
    expect(ratingWrites()[0].data.branchId).toBe("branch_b1");
  });

  it("stamps no branch at all when the order's two store references disagree", async () => {
    h.docs.set("orders/ord_branch_store_conflict", {
      customerId: "u_owner",
      storeId: "store_b1",
      store: { id: "store_b2" },
      branchId: "branch_b2",
      status: { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true },
    });
    h.docs.set("stores/store_b1", { partnerBranchId: "branch_b1" });
    h.docs.set("stores/store_b2", { partnerBranchId: "branch_b2" });

    const res = await post({ orderId: "ord_branch_store_conflict", stars: 5 });
    expect(res.status).toBe(200);
    expect((await res.json()).rating.branchId).toBeNull();
    expect(ratingWrites()[0].data.branchId).toBeNull();
    expect(ratingWrites()[0].data.storeId).toBeNull();
  });

  it("falls back to the order's own branchId only when no store resolves", async () => {
    // ord_mine carries storeId store_1 with no stores/store_1 document, so no
    // authoritative store branch exists and its server-written claim stands.
    const res = await post({ orderId: "ord_mine", stars: 5 });
    expect(res.status).toBe(200);
    expect((await res.json()).rating.branchId).toBe("branch_1");
  });
});

describe("POST /orders/rate — bounded comment in the service", () => {  it("caps a 5000-character comment at 1000 stored characters", async () => {
    const result = await createOrderRating({
      orderId: "ord_mine",
      uid: "u_owner",
      stars: 4,
      comment: "x".repeat(5000),
    });
    expect(result.created).toBe(true);
    expect(ratingWrites()).toHaveLength(1);
    expect((ratingWrites()[0].data.comment as string)).toHaveLength(1000);
    expect(ratingWrites()[0].data.comment).toBe("x".repeat(1000));
  });
});

/** Run `run` against a transaction that always fails with `error`. */
async function runWithFailingTransaction<T>(
  error: Error & { code?: unknown },
  run: () => Promise<T>
): Promise<{ outcome: T; options: any[] }> {
  const original = h.db.runTransaction;
  const options: any[] = [];
  h.db.runTransaction = async (_fn: any, supplied: any) => {
    options.push(supplied);
    throw error;
  };
  try {
    return { outcome: await run(), options };
  } finally {
    h.db.runTransaction = original;
  }
}

function storedRating(overrides: Record<string, unknown> = {}) {
  return {
    orderId: "ord_mine",
    uid: "u_owner",
    stars: 3,
    tags: ["Warm"],
    comment: "the stored comment",
    branchId: "branch_1",
    storeId: "store_1",
    createdAt: "STORED_CREATED_AT",
    updatedAt: "STORED_UPDATED_AT",
    ...overrides,
  };
}

describe("POST /orders/rate — transaction retry exhaustion", () => {
  it("replays the stored same-uid rating as 200 instead of a 500", async () => {
    h.docs.set("order_ratings/ord_mine", storedRating());

    const { outcome, options } = await runWithFailingTransaction(
      h.abort(),
      () => post({ orderId: "ord_mine", stars: 1, tags: ["Fast Delivery"] })
    );

    expect(outcome.status).toBe(200);
    const body = await outcome.json();
    expect(body.ok).toBe(true);
    expect(body.rating).toEqual({
      orderId: "ord_mine",
      uid: "u_owner",
      stars: 3,
      tags: ["Warm"],
      comment: "the stored comment",
      branchId: "branch_1",
      storeId: "store_1",
      createdAt: "STORED_CREATED_AT",
      updatedAt: "STORED_UPDATED_AT",
    });
    // Exactly ONE attempt budget was requested, and the recovery path never
    // wrote anything.
    expect(options).toEqual([{ maxAttempts: 10 }]);
    expect(ratingWrites()).toHaveLength(0);
  });

  it("returns created:false when the exhausted transaction had already committed", async () => {
    h.docs.set("order_ratings/ord_mine", storedRating());

    const { outcome } = await runWithFailingTransaction(h.abort(), () =>
      createOrderRating({ orderId: "ord_mine", uid: "u_owner", stars: 1 })
    );

    expect(outcome.created).toBe(false);
    expect(outcome.rating.stars).toBe(3);
    expect(outcome.rating.comment).toBe("the stored comment");
  });

  it("treats FAILED_PRECONDITION (9) the same as ABORTED (10)", async () => {
    h.docs.set("order_ratings/ord_mine", storedRating());
    const failedPrecondition = Object.assign(new Error("9 FAILED_PRECONDITION"), { code: 9 });

    const { outcome } = await runWithFailingTransaction(failedPrecondition, () =>
      createOrderRating({ orderId: "ord_mine", uid: "u_owner", stars: 1 })
    );

    expect(outcome.created).toBe(false);
    expect(outcome.rating.stars).toBe(3);
  });

  it("still surfaces the contention as 500 when no rating was stored", async () => {
    const { outcome } = await runWithFailingTransaction(h.abort(), () =>
      post({ orderId: "ord_mine", stars: 5 })
    );

    expect(outcome.status).toBe(500);
    expect(ratingWrites()).toHaveLength(0);
  });

  it("does not replay when the stored rating belongs to a DIFFERENT uid", async () => {
    h.docs.set("order_ratings/ord_mine", storedRating({ uid: "u_other" }));

    const original = h.db.runTransaction;
    h.db.runTransaction = async () => {
      throw h.abort();
    };
    try {
      // The original ABORTED error is what the caller sees — never the other
      // account's rating.
      await expect(
        createOrderRating({ orderId: "ord_mine", uid: "u_owner", stars: 1 })
      ).rejects.toMatchObject({ code: 10 });
    } finally {
      h.db.runTransaction = original;
    }
    expect(ratingWrites()).toHaveLength(0);
  });
});

describe("POST /orders/rate — concurrent posts", () => {
  it("answers two simultaneous posts by the SAME uid with 200 and stores exactly one rating", async () => {
    h.setCommitBarrier(twoPartyCommitBarrier());
    const [first, second] = await Promise.all([
      post({ orderId: "ord_mine", stars: 5 }),
      post({ orderId: "ord_mine", stars: 2 }),
    ]);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(ratingWrites()).toHaveLength(1);

    // Both bodies echo the ONE stored rating, whichever request won, and the
    // versioned double really did re-run one attempt (a commit precondition
    // failed) rather than serialising the two calls.
    const stars = (await Promise.all([first.json(), second.json()])).map(
      (body) => body.rating.stars
    );
    expect(new Set(stars).size).toBe(1);
    expect(stars[0]).toBe(ratingWrites()[0].data.stars);
    expect(h.abortCount()).toBeGreaterThanOrEqual(1);
  });

  it("refuses the stale alias with 403 before any rating exists, then the canonical owner rates once", async () => {
    // customerId is CANONICAL and userId here is a stale alias (W7-R5-F6), so
    // exactly one account may rate. The alias is refused as NOT_OWNED (not as
    // "already rated"), and the single document belongs to the canonical owner.
    h.docs.set("orders/ord_shared", {
      customerId: "u_owner",
      userId: "u_other",
      branchId: "branch_1",
      status: { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true },
    });

    const byAlias = await post({ orderId: "ord_shared", stars: 1 }, "other-token");
    expect(byAlias.status).toBe(403);
    expect((await byAlias.json()).code).toBe("ORDER_NOT_OWNED");
    expect(ratingWrites()).toHaveLength(0);

    const byCanonical = await post({ orderId: "ord_shared", stars: 5 });
    expect(byCanonical.status).toBe(200);
    expect(ratingWrites()).toHaveLength(1);
    expect(ratingWrites()[0].data.uid).toBe("u_owner");
  });
});
