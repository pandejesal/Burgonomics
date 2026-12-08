import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Server } from "http";
import type { AddressInfo } from "net";

/**
 * GET /admin/ratings — the partner-facing read path for `order_ratings`.
 *
 * `order_ratings/{orderId}` is written by the customer rating route and is
 * server-only (the rules deny every client read/write), so until this route
 * existed NOTHING read it and a store never saw its own scores. Every case
 * below drives the REAL Express handler and middleware chain; only Firestore
 * and the token verifier are doubled.
 *
 * The collection double honours `where` / `orderBy` / `limit`, so the response
 * is produced by the query the route really builds (not by a pre-computed
 * fixture), and each recorded query is asserted so a route that fetched the
 * whole collection and filtered in memory would fail.
 */

vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  process.env.APP_CHECK_ENFORCEMENT = "";
});

interface QueryRecord {
  ops: string[];
  where: Array<[string, unknown]>;
  orderBy: [string, string] | null;
  limit: number | null;
}

const h = vi.hoisted(() => {
  /** Non-query documents (`users/{uid}` activation, `admins/{uid}` fallback). */
  const docs = new Map<string, any>();
  /** `order_ratings` documents, keyed by order id (the real doc id). */
  const ratings = new Map<string, any>();
  const queries: QueryRecord[] = [];
  let queryFailure: { code: unknown; message: string } | null = null;

  const verifyIdToken = vi.fn(async (token: string) => {
    switch (token) {
      case "brand-token":
        return { uid: "u_brand", role: "brand_owner" };
      case "regional-token":
        return { uid: "u_regional", role: "regional_manager", branchIds: ["branch_a", "branch_b"] };
      case "staff-token":
        return { uid: "u_staff", role: "branch_staff", branchIds: ["branch_a"] };
      case "owner-token":
        return { uid: "u_owner", role: "branch_owner", branchIds: ["branch_a"] };
      case "branchless-token":
        return { uid: "u_branchless", role: "branch_staff", branchIds: [] };
      case "customer-token":
        return { uid: "u_customer", role: "customer" };
      default:
        throw new Error("invalid token");
    }
  });

  const snapshotOf = (path: string) => ({
    exists: docs.has(path),
    data: () => docs.get(path),
  });

  const docRef = (path: string) => ({
    path,
    id: path.split("/").pop(),
    get: async () => snapshotOf(path),
  });

  /**
   * `order_ratings` query handle. Sorting/filtering/slicing mirrors what the
   * Firestore composite index (branchId ASC, createdAt DESC) serves, so a
   * route that asked for the wrong branch, the wrong direction or no limit
   * returns visibly wrong data here.
   */
  const ratingsQuery = () => {
    const record: QueryRecord = { ops: [], where: [], orderBy: null, limit: null };
    queries.push(record);
    const api: any = {
      where(field: string, op: string, value: unknown) {
        record.ops.push(op);
        record.where.push([field, value]);
        return api;
      },
      orderBy(field: string, direction: string) {
        record.orderBy = [field, direction];
        return api;
      },
      limit(value: number) {
        record.limit = value;
        return api;
      },
      async get() {
        if (queryFailure) {
          throw Object.assign(new Error(queryFailure.message), { code: queryFailure.code });
        }
        let rows = [...ratings.entries()].map(([id, data]) => ({ id, data }));
        for (const [field, value] of record.where) {
          rows = rows.filter((row) => row.data[field] === value);
        }
        if (record.orderBy) {
          const [field, direction] = record.orderBy;
          const sign = direction === "desc" ? -1 : 1;
          rows.sort((a, b) => {
            const left = a.data[field];
            const right = b.data[field];
            if (left === right) return 0;
            return (left > right ? 1 : -1) * sign;
          });
        }
        if (record.limit !== null) rows = rows.slice(0, record.limit);
        return {
          docs: rows.map((row) => ({ id: row.id, data: () => row.data })),
          size: rows.length,
        };
      },
    };
    return api;
  };

  const db: any = {
    collection(name: string) {
      if (name === "order_ratings") {
        return {
          doc: (id: string) => docRef(`order_ratings/${id}`),
          where: (field: string, op: string, value: unknown) =>
            ratingsQuery().where(field, op, value),
        };
      }
      return { doc: (id: string) => docRef(`${name}/${id}`) };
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
    ratings,
    queries,
    verifyIdToken,
    db,
    messaging,
    failQueriesWith: (failure: { code: unknown; message: string } | null) => {
      queryFailure = failure;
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
import { assertBranchAccess } from "../src/core/middleware";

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
  h.ratings.clear();
  h.queries.length = 0;
  h.failQueriesWith(null);

  // `requireRole` admits only when the `admins/{uid}` registry role MATCHES the
  // token claim and the profile is ACTIVE (`users/{uid}.active`). The registry is
  // the role authority; a claim alone no longer admits (review-5 finding 1).
  // The registry is now the AUTHORITY for scope as well as role: provisioning
  // writes role + branchIds in lockstep with the token, so the fixtures must
  // mirror that or a legitimately scoped caller fails closed to [].
  const staff: Array<[string, string, string[]]> = [
    ["u_brand", "brand_owner", ["branch_a", "branch_b"]],
    ["u_regional", "regional_manager", ["branch_a", "branch_b"]],
    ["u_staff", "branch_staff", ["branch_a"]],
    ["u_owner", "branch_owner", ["branch_a"]],
    ["u_branchless", "branch_staff", []],
  ];
  for (const [uid, role, branchIds] of staff) {
    h.docs.set(`admins/${uid}`, { role, branchIds });
    h.docs.set(`users/${uid}`, { active: true });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

function getRatings(query: string, token: string | null = "staff-token") {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  return fetch(`${baseUrl}/admin/ratings?${query}`, { headers });
}

function seedRating(orderId: string, data: Record<string, unknown>) {
  h.ratings.set(orderId, { orderId, ...data });
}

function seedBranchA() {
  seedRating("ord_1", {
    uid: "u_customer_a",
    email: "a@example.com",
    phone: "+919000000001",
    stars: 5,
    tags: ["Hot & Fresh", "Fast Delivery"],
    branchId: "branch_a",
    createdAt: "2026-11-04T10:00:00.000Z",
  });
  seedRating("ord_2", {
    uid: "u_customer_b",
    stars: 4,
    tags: ["Hot & Fresh"],
    branchId: "branch_a",
    createdAt: "2026-11-03T10:00:00.000Z",
  });
  seedRating("ord_3", {
    uid: "u_customer_c",
    stars: 4,
    tags: ["Fast Delivery"],
    branchId: "branch_a",
    createdAt: "2026-11-02T10:00:00.000Z",
  });
  seedRating("ord_4", {
    uid: "u_customer_d",
    stars: 3,
    tags: [],
    branchId: "branch_a",
    createdAt: "2026-11-01T10:00:00.000Z",
  });
}

describe("GET /admin/ratings — authentication and branch scoping", () => {
  it("401 without a bearer token", async () => {
    const res = await getRatings("branchId=branch_a", null);
    expect(res.status).toBe(401);
    expect(h.queries).toHaveLength(0);
  });

  it("lets a brand admin read ANY branch", async () => {
    seedRating("ord_z", {
      uid: "u_customer_z",
      stars: 2,
      tags: [],
      branchId: "branch_z",
      createdAt: "2026-11-05T10:00:00.000Z",
    });

    const res = await getRatings("branchId=branch_z", "brand-token");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.branchId).toBe("branch_z");
    expect(body.summary.count).toBe(1);
    expect(h.queries[0].where).toEqual([["branchId", "branch_z"]]);
  });

  it("refuses a branch_staff asking for another branch with 403 BRANCH_FORBIDDEN", async () => {
    seedRating("ord_b", {
      uid: "u_customer_b",
      stars: 5,
      tags: [],
      branchId: "branch_b",
      createdAt: "2026-11-05T10:00:00.000Z",
    });

    const res = await getRatings("branchId=branch_b", "staff-token");
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.code).toBe("BRANCH_FORBIDDEN");
    // The refusal is the SHARED ownership rule, not a bespoke one.
    expect(body.error).toMatch(/outside your assigned branches/);
    expect(() =>
      assertBranchAccess(
        { uid: "u_staff", role: "branch_staff", branchIds: ["branch_a"] },
        "branch_b"
      )
    ).toThrow(/outside your assigned branches/);
    // A denied caller must not reach Firestore at all.
    expect(h.queries).toHaveLength(0);
  });

  it("reads the caller's own branch and scopes the query to it", async () => {
    seedBranchA();

    const res = await getRatings("branchId=branch_a", "staff-token");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.branchId).toBe("branch_a");
    expect(body.summary.count).toBe(4);

    expect(h.queries).toHaveLength(1);
    expect(h.queries[0].ops).toEqual(["=="]);
    expect(h.queries[0].where).toEqual([["branchId", "branch_a"]]);
    expect(h.queries[0].orderBy).toEqual(["createdAt", "desc"]);
    expect(h.queries[0].limit).toBe(50);
  });
});

describe("GET /admin/ratings — aggregates", () => {
  it("computes count, 2dp average and the 1..5 distribution", async () => {
    seedBranchA();

    const res = await getRatings("branchId=branch_a", "staff-token");
    expect(res.status).toBe(200);
    const { summary } = await res.json();

    expect(summary.count).toBe(4);
    expect(summary.averageStars).toBe(4);
    expect(summary.distribution).toEqual({ "1": 0, "2": 0, "3": 1, "4": 2, "5": 1 });
  });

  it("rounds the average to two decimals", async () => {
    seedRating("ord_1", { stars: 5, tags: [], branchId: "branch_a", createdAt: "2026-11-01T00:00:00.000Z" });
    seedRating("ord_2", { stars: 4, tags: [], branchId: "branch_a", createdAt: "2026-11-02T00:00:00.000Z" });
    seedRating("ord_3", { stars: 4, tags: [], branchId: "branch_a", createdAt: "2026-11-03T00:00:00.000Z" });

    const res = await getRatings("branchId=branch_a", "staff-token");
    // 13 / 3 = 4.333... -> 4.33, never the raw float.
    expect((await res.json()).summary.averageStars).toBe(4.33);
  });

  it("excludes malformed stars from the summary and the recent window", async () => {
    const malformedStars: Array<[string, unknown]> = [
      ["ord_zero", 0],
      ["ord_nine", 9],
      ["ord_string", "5"],
      ["ord_hot", "hot"],
    ];
    for (const [orderId, stars] of malformedStars) {
      seedRating(orderId, {
        stars,
        tags: [],
        branchId: "branch_a",
        createdAt: "2026-11-05T10:00:00.000Z",
      });
    }
    seedRating("ord_valid", {
      stars: 4,
      tags: [],
      branchId: "branch_a",
      createdAt: "2026-11-04T10:00:00.000Z",
    });

    const res = await getRatings("branchId=branch_a", "staff-token");
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.summary.count).toBe(1);
    expect(body.summary.averageStars).toBe(4);
    expect(body.summary.distribution).toEqual({ "1": 0, "2": 0, "3": 0, "4": 1, "5": 0 });

    const recentIds = body.recent.map((entry: any) => entry.orderId);
    expect(recentIds).toEqual(["ord_valid"]);
    for (const [orderId] of malformedStars) {
      expect(recentIds).not.toContain(orderId);
    }
  });

  it("orders topTags by count then tag, and caps the list at 10", async () => {
    seedRating("ord_1", {
      stars: 4,
      tags: ["Zed", "Alpha", "Alpha", "Mid"],
      branchId: "branch_a",
      createdAt: "2026-11-01T00:00:00.000Z",
    });
    seedRating("ord_2", {
      stars: 4,
      tags: ["Mid", "t1", "t2", "t3", "t4", "t5"],
      branchId: "branch_a",
      createdAt: "2026-11-02T00:00:00.000Z",
    });
    seedRating("ord_3", {
      stars: 4,
      tags: ["Alpha", "t6", "t7", "t8", "t9"],
      branchId: "branch_a",
      createdAt: "2026-11-03T00:00:00.000Z",
    });

    const res = await getRatings("branchId=branch_a", "staff-token");
    const { topTags } = (await res.json()).summary;

    // Alpha (2) and Mid (2) lead; the duplicate "Alpha" INSIDE ord_1 counts
    // once (one rating carries the tag). Ties break by tag ascending, so
    // uppercase "Zed" precedes the lowercase "t*" singles.
    expect(topTags.slice(0, 4)).toEqual([
      { tag: "Alpha", count: 2 },
      { tag: "Mid", count: 2 },
      { tag: "Zed", count: 1 },
      { tag: "t1", count: 1 },
    ]);
    expect(topTags).toHaveLength(10);
    expect(topTags.map((entry: any) => entry.tag)).not.toContain("t9");
  });
});

describe("GET /admin/ratings — recent window", () => {
  it("is ordered desc, honours the limit and carries no customer identifier", async () => {
    seedRating("ord_old", {
      uid: "u_secret_uid",
      email: "secret@example.com",
      phone: "+919999999999",
      customerId: "u_secret_uid",
      stars: 3,
      tags: ["Warm"],
      comment: "   decent   ",
      branchId: "branch_a",
      createdAt: "2026-11-01T00:00:00.000Z",
    });
    seedRating("ord_mid", {
      uid: "u_secret_uid",
      stars: 4,
      tags: [],
      branchId: "branch_a",
      createdAt: "2026-11-02T00:00:00.000Z",
    });
    seedRating("ord_new", {
      uid: "u_secret_uid",
      stars: 5,
      tags: [],
      branchId: "branch_a",
      createdAt: "2026-11-03T00:00:00.000Z",
    });

    const res = await getRatings("branchId=branch_a&limit=2", "staff-token");
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(h.queries[0].limit).toBe(2);
    expect(body.recent.map((entry: any) => entry.orderId)).toEqual(["ord_new", "ord_mid"]);

    // Exactly the allowlisted projection, nothing else.
    expect(Object.keys(body.recent[0]).sort()).toEqual(["createdAt", "orderId", "stars", "tags"]);

    const serialised = JSON.stringify(body);
    expect(serialised).not.toContain("uid");
    expect(serialised).not.toContain("u_secret_uid");
    expect(serialised).not.toContain("secret@example.com");
    expect(serialised).not.toContain("+919999999999");
    expect(serialised).not.toMatch(/"(email|phone|customerId)"/);
  });

  it("trims a comment, caps it at 280 and omits it when blank", async () => {
    seedRating("ord_trim", {
      stars: 5,
      tags: [],
      comment: "   arrived warm   ",
      branchId: "branch_a",
      createdAt: "2026-11-03T00:00:00.000Z",
    });
    seedRating("ord_blank", {
      stars: 4,
      tags: [],
      comment: "   ",
      branchId: "branch_a",
      createdAt: "2026-11-02T00:00:00.000Z",
    });
    seedRating("ord_long", {
      stars: 3,
      tags: [],
      // The doc may hold up to 1000 chars; the response must not.
      comment: "x".repeat(1000),
      branchId: "branch_a",
      createdAt: "2026-11-01T00:00:00.000Z",
    });

    const res = await getRatings("branchId=branch_a", "staff-token");
    const { recent } = await res.json();
    const byId = new Map(recent.map((entry: any) => [entry.orderId, entry]));

    expect((byId.get("ord_trim") as any).comment).toBe("arrived warm");
    expect(byId.get("ord_blank") as any).not.toHaveProperty("comment");
    expect(((byId.get("ord_long") as any).comment as string)).toHaveLength(280);
  });
});

describe("GET /admin/ratings — defensive tag bounds", () => {
  it("bounds echoed tags from a planted doc: strings only, <=40 chars, <=20 tags", async () => {
    const hugeTag = "H".repeat(5000);
    const plantedTags: unknown[] = [
      ...Array.from({ length: 50 }, (_, index) => `tag-${String(index).padStart(2, "0")}`),
      hugeTag,
      42,
      null,
      { nested: "not a tag" },
    ];
    seedRating("ord_planted", {
      stars: 5,
      tags: plantedTags,
      branchId: "branch_a",
      createdAt: "2026-11-10T10:00:00.000Z",
    });

    const res = await getRatings("branchId=branch_a", "staff-token");
    expect(res.status).toBe(200);

    const raw = await res.text();
    expect(raw.length).toBeLessThan(200 * 1024);
    expect(raw).not.toContain(hugeTag);

    const { recent, summary } = JSON.parse(raw);
    const entry = recent.find((rating: any) => rating.orderId === "ord_planted");
    expect(entry).toBeDefined();
    expect(Array.isArray(entry.tags)).toBe(true);
    expect(entry.tags).toHaveLength(20);
    expect(entry.tags.every((tag: unknown) => typeof tag === "string")).toBe(true);
    expect(entry.tags.every((tag: string) => tag.length > 0 && tag.length <= 40)).toBe(true);
    expect(entry.tags).toEqual(
      Array.from({ length: 20 }, (_, index) => `tag-${String(index).padStart(2, "0")}`)
    );
    expect(summary.count).toBe(1);
  });

  it("keeps a full 200-doc window with planted 5 KB tags under the response budget", async () => {
    const hugeTag = "H".repeat(5000);
    for (let index = 0; index < 200; index += 1) {
      seedRating(`ord_flood_${index}`, {
        stars: 4,
        tags: [...Array.from({ length: 50 }, (_, tag) => `t${tag}`), hugeTag, 7, null],
        branchId: "branch_a",
        createdAt: `2026-11-${String((index % 28) + 1).padStart(2, "0")}T10:00:00.000Z`,
      });
    }

    const res = await getRatings("branchId=branch_a&limit=200", "staff-token");
    expect(res.status).toBe(200);

    const raw = await res.text();
    expect(raw.length).toBeLessThan(200 * 1024);
    expect(raw).not.toContain(hugeTag);

    const { recent } = JSON.parse(raw);
    expect(recent).toHaveLength(200);
    expect(recent.every((rating: any) => rating.tags.length <= 20)).toBe(true);
    expect(
      recent.every((rating: any) => rating.tags.every((tag: unknown) => typeof tag === "string" && tag.length <= 40))
    ).toBe(true);
  });
});

describe("GET /admin/ratings — limit clamping", () => {
  it("clamps 0 up to 1 and 9999 down to 200", async () => {
    seedBranchA();

    const low = await getRatings("branchId=branch_a&limit=0", "staff-token");
    expect(low.status).toBe(200);
    expect(h.queries.at(-1)!.limit).toBe(1);
    expect((await low.json()).recent).toHaveLength(1);

    const high = await getRatings("branchId=branch_a&limit=9999", "staff-token");
    expect(high.status).toBe(200);
    expect(h.queries.at(-1)!.limit).toBe(200);
  });

  it("rejects a non-numeric limit with 400 and never queries", async () => {
    for (const limit of ["abc", "1.5", "-", "12x", ""]) {
      const res = await getRatings(`branchId=branch_a&limit=${encodeURIComponent(limit)}`, "staff-token");
      expect(res.status, `limit=${JSON.stringify(limit)}`).toBe(400);
      expect((await res.json()).code).toBe("INVALID_LIMIT");
    }
    expect(h.queries).toHaveLength(0);
  });
});

describe("GET /admin/ratings — empty and failing reads", () => {
  it("answers an empty branch with zeros, a null average and empty arrays (200, not 404)", async () => {
    const res = await getRatings("branchId=branch_a", "staff-token");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      branchId: "branch_a",
      summary: {
        count: 0,
        averageStars: null,
        distribution: { "1": 0, "2": 0, "3": 0, "4": 0, "5": 0 },
        topTags: [],
      },
      recent: [],
    });
  });

  it("answers a missing-index failure with a fixed 500 and logs the index URL server-side", async () => {
    const indexUrl =
      "https://console.firebase.google.com/project/demo/firestore/indexes?create_composite=abc123";
    h.failQueriesWith({
      code: 9,
      message: `9 FAILED_PRECONDITION: The query requires an index. You can create it here: ${indexUrl}`,
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await getRatings("branchId=branch_a", "staff-token");
    expect(res.status).toBe(500);

    const raw = await res.text();
    expect(JSON.parse(raw)).toEqual({
      error: "Failed to load branch ratings",
      code: "RATINGS_UNAVAILABLE",
    });
    // The index URL is operator information, never client information.
    expect(raw).not.toContain("index");
    expect(raw).not.toContain("https://");
    expect(raw).not.toContain("FAILED_PRECONDITION");

    const logged = errorSpy.mock.calls.flat().map((value) => String(value)).join(" ");
    expect(logged).toContain(indexUrl);
  });
});

describe("GET /admin/ratings — branchId resolution", () => {
  it("uses the single assigned branch when a branch role omits branchId", async () => {
    seedBranchA();

    const res = await getRatings("", "staff-token");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.branchId).toBe("branch_a");
    expect(h.queries[0].where).toEqual([["branchId", "branch_a"]]);
  });

  it("answers 400 for a multi-branch role that omits branchId (ambiguous scope)", async () => {
    const res = await getRatings("", "regional-token");
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe("BRANCH_REQUIRED");
    expect(body.error).toMatch(/more than one branch/);
    expect(h.queries).toHaveLength(0);
  });

  it("answers 400 for a brand admin that omits branchId (v1 requires it)", async () => {
    const res = await getRatings("", "brand-token");
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe("BRANCH_REQUIRED");
    expect(body.error).toMatch(/branchId is required/);
    expect(h.queries).toHaveLength(0);
  });

  it("answers 403 for a branch role that holds no branch at all", async () => {
    const res = await getRatings("", "branchless-token");
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("BRANCH_FORBIDDEN");
    expect(h.queries).toHaveLength(0);
  });

  it("refuses a customer claim with 403 (staff roles only)", async () => {
    const res = await getRatings("branchId=branch_a", "customer-token");
    expect(res.status).toBe(403);
    expect(h.queries).toHaveLength(0);
  });

  it("answers 400 INVALID_BRANCH for a repeated branchId without querying", async () => {
    const res = await getRatings("branchId=a&branchId=b", "staff-token");
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      code: "INVALID_BRANCH",
      error: "branchId must be a single value",
    });
    expect(h.queries).toHaveLength(0);
  });

  it("answers 400 INVALID_BRANCH for a branchId over 128 chars without querying", async () => {
    const res = await getRatings(`branchId=${"b".repeat(129)}`, "staff-token");
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("INVALID_BRANCH");
    expect(h.queries).toHaveLength(0);
  });
});
