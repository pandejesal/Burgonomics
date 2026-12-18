import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * STAFF REVIEW SURFACE FOR PARKED PETPOOJA EVENTS (v1).
 *
 * `unmatched_petpooja_orders` (parked order-status callbacks) and
 * `unmatched_petpooja_stock` (parked Item On/Off toggles) were written by the
 * webhook handlers with no staff reader. This suite pins the new v1 contract:
 *
 *   1. both queues have a BOUNDED, newest-first list helper (no composite
 *      index, legacy rows without `receivedAt` still listed);
 *   2. reviewing is a TRANSACTION: typed 404 when missing, idempotent when the
 *      row already carries a terminal verdict (the first reviewer is never
 *      clobbered), evidence (`history`, refs, `reason`, `trusted`) preserved;
 *   3. a review NEVER re-applies the parked callback: no write touches
 *      `orders/*` or `products/*`;
 *   4. GET /petpooja/unmatched and the two POST review routes enforce
 *      requireAuth + the brand/developer/support role gate, validate the body,
 *      and answer the documented shapes (opaque 500 on unexpected faults).
 */

vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  process.env.APP_CHECK_ENFORCEMENT = "";
  process.env.ALLOW_LEGACY_CLAIM_ADMIN = "";
});

const h = vi.hoisted(() => {
  const docs: Record<string, any> = {};
  /** Every persisted write, so the suite can prove no business state moved. */
  const writes: Array<{ path: string; data: any }> = [];
  const queries: Array<{
    collection: string;
    limit: number | null;
    orderBy?: string | null;
    desc?: boolean;
    startAfter?: string | null;
  }> = [];
  const snapshots: any[] = [];
  const verifyIdToken = vi.fn();

  const applyPatch = (path: string, data: any, merge: boolean) => {
    const next = merge && docs[path] ? { ...docs[path] } : {};
    for (const [key, value] of Object.entries(data)) {
      if (value === "MOCK_DELETE") delete next[key];
      else next[key] = value;
    }
    docs[path] = next;
  };

  const makeDoc = (collectionName: string, docId: string): any => {
    const path = `${collectionName}/${docId}`;
    return {
      id: docId,
      path,
      async get() {
        return {
          id: docId,
          exists: docs[path] !== undefined,
          data: () => (docs[path] === undefined ? undefined : { ...docs[path] }),
          updateTime: undefined,
        };
      },
      async set(data: any, options?: any) {
        writes.push({ path, data });
        applyPatch(path, data, options?.merge === true);
      },
      async update(data: any) {
        if (docs[path] === undefined) throw new Error(`No document to update: ${path}`);
        writes.push({ path, data });
        applyPatch(path, data, true);
      },
      async delete() {
        writes.push({ path, data: "MOCK_DELETE" });
        delete docs[path];
      },
    };
  };

  const makeQuery = (name: string): any => {
    let lim: number | null = null;
    let orderField: string | null = null;
    let orderDesc = false;
    let cursorId: string | null = null;

    /** The ordering value; `null` means the document cannot be ordered. */
    const sortValue = (data: any): number | null => {
      if (!orderField) return null;
      const raw = data?.[orderField];
      return typeof raw === "number" && Number.isFinite(raw) ? raw : null;
    };

    const entries = () =>
      Object.keys(docs)
        .filter((p) => {
          const rest = p.slice(name.length + 1);
          return p.startsWith(`${name}/`) && !rest.includes("/");
        })
        .map((p) => ({ id: p.slice(name.length + 1), data: docs[p] }));

    const q: any = {
      where: () => q,
      orderBy: (field: string, dir?: string) => {
        orderField = String(field);
        orderDesc = dir === "desc";
        return q;
      },
      startAfter: (cursor: any) => {
        cursorId = String(cursor?.id ?? cursor ?? "");
        return q;
      },
      limit: (n: number) => {
        lim = n;
        return q;
      },
      async get() {
        queries.push({
          collection: name,
          limit: lim,
          orderBy: orderField,
          desc: orderDesc,
          startAfter: cursorId,
        });
        let rows = entries();
        if (orderField) {
          // Like real Firestore: documents missing the orderBy field are
          // EXCLUDED from an ordered query (that is why a legacy sweep exists).
          rows = rows.filter((row) => sortValue(row.data) !== null);
          rows.sort((a, b) => {
            const av = sortValue(a.data) as number;
            const bv = sortValue(b.data) as number;
            if (av !== bv) return orderDesc ? bv - av : av - bv;
            return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
          });
        } else {
          rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        }
        if (cursorId !== null) {
          const at = rows.findIndex((row) => row.id === cursorId);
          if (at >= 0) rows = rows.slice(at + 1);
        }
        if (lim !== null) rows = rows.slice(0, lim);
        return {
          docs: rows.map((row) => ({
            id: row.id,
            exists: true,
            ref: makeDoc(name, row.id),
            data: () => docs[`${name}/${row.id}`],
          })),
          empty: rows.length === 0,
        };
      },
    };
    return q;
  };

  const collection = (name: string): any => {
    const query = () => makeQuery(name);
    return {
      doc: (id: string) => makeDoc(name, id),
      orderBy: (field: string, dir?: string) => query().orderBy(field, dir),
      limit: (n: number) => query().limit(n),
      where: () => query(),
      // W8-R6-F4: the legacy sweep walks the collection in document-id order
      // with a persisted keyset cursor, so a collection must be able to position
      // itself before `.limit()`.
      startAfter: (cursor: any) => query().startAfter(cursor),
      get: () => query().get(),
    };
  };

  const db: any = {
    collection,
    async runTransaction(fn: any) {
      return fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
        update: (ref: any, data: any, opts?: any) =>
          typeof ref.update === "function" ? ref.update(data, opts) : ref.set(data, opts),
        delete: (ref: any) => ref.delete(),
      });
    },
  };

  return { docs, writes, queries, snapshots, verifyIdToken, db };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    delete: () => "MOCK_DELETE",
    increment: (n: number) => n,
    arrayUnion: (v: unknown) => v,
    arrayRemove: (...v: unknown[]) => v,
  };
  const firestoreFn: any = vi.fn(() => h.db);
  firestoreFn.FieldValue = FieldValue;
  const authFn: any = vi.fn(() => ({ verifyIdToken: h.verifyIdToken }));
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
vi.mock("../src/core/errors", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    captureErrorSnapshot: vi.fn(async (snapshot: any) => {
      h.snapshots.push(snapshot);
      return "err_test";
    }),
  };
});

import { app } from "../src/index";
import {
  listUnmatchedPetpoojaOrders,
  listUnmatchedPetpoojaStock,
  reviewUnmatchedPetpoojaOrder,
  reviewUnmatchedPetpoojaStock,
  PetpoojaUnmatchedReviewError,
} from "../src/modules/petpooja/item86ingSync";

const ORDER_DOC = "unmatched_petpooja_orders";
const STOCK_DOC = "unmatched_petpooja_stock";

let server: Server;
let baseUrl: string;

const ORDER_PARK = {
  orderId: "ord_r1",
  callbackOrderId: "cb_r1",
  rawStatus: "5",
  restId: "REST1",
  branchId: "branch_1",
  status: "needs_review",
  trusted: true,
  reason: "no order matched callback",
  history: [{ type: "parked", eventHash: "abc", receivedAtMs: 100 }],
  receivedAt: "MOCK_TIMESTAMP",
};

const STOCK_PARK = {
  restId: "REST1",
  branchId: "branch_1",
  itemId: "101",
  inStock: false,
  status: "needs_review",
  reason: "product does not exist",
  receivedAt: "MOCK_TIMESTAMP",
};

/** Writes that would mean a review re-applied parked evidence. */
const businessWrites = () =>
  h.writes.filter(
    (w) => w.path.startsWith("orders/") || w.path.startsWith("products/"),
  );
const writesFor = (path: string) => h.writes.filter((w) => w.path === path);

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

beforeEach(() => {
  for (const key of Object.keys(h.docs)) delete h.docs[key];
  h.writes.length = 0;
  h.queries.length = 0;
  h.snapshots.length = 0;
  h.verifyIdToken.mockReset();
  h.verifyIdToken.mockResolvedValue({
    uid: "uid_brand",
    auth_time: Math.floor(Date.now() / 1000),
  });
  h.docs["users/uid_brand"] = { active: true };
  h.docs["admins/uid_brand"] = { role: "brand_owner", branchIds: [] };
});

function seeded(extra: { role?: string } = {}) {
  h.docs["users/uid_branch"] = { active: true };
  h.docs["admins/uid_branch"] = { role: extra.role ?? "branch_owner", branchIds: ["branch_1"] };
}

const get = (path: string, token = "staff-token") =>
  fetch(`${baseUrl}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });

const post = (path: string, body: unknown = {}, token: string | null = "staff-token") =>
  fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token === null ? {} : { Authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(body),
  });

describe("list helpers (bounded, newest-first, legacy-safe)", () => {
  it("lists bounded order rows newest-first, with legacy rows (no receivedAt) kept", async () => {
    h.docs[`${ORDER_DOC}/upo_old`] = { status: "needs_review", receivedAtMs: 100 };
    h.docs[`${ORDER_DOC}/upo_mid`] = { status: "needs_review", receivedAtMs: 200 };
    h.docs[`${ORDER_DOC}/upo_new`] = { status: "reviewed", receivedAt: 300 };
    h.docs[`${ORDER_DOC}/upo_legacy`] = { orderId: "legacy" };

    const rows = await listUnmatchedPetpoojaOrders(50);

    expect(rows.map((r) => r.id)).toEqual(["upo_new", "upo_mid", "upo_old", "upo_legacy"]);
    // The legacy row is listed with its (missing-field) data, never dropped.
    expect(rows.at(-1)?.data).toMatchObject({ orderId: "legacy" });
    expect(rows.at(-1)?.data.status).toBeUndefined();
    const orderQuery = h.queries.find((q) => q.collection === ORDER_DOC);
    expect(orderQuery?.limit).toBe(50);
  });

  it("clamps the requested window to 1..200", async () => {
    await listUnmatchedPetpoojaOrders(9999);
    expect(h.queries.find((q) => q.collection === ORDER_DOC)?.limit).toBe(200);

    await listUnmatchedPetpoojaStock(0);
    expect(h.queries.find((q) => q.collection === STOCK_DOC)?.limit).toBe(1);
  });

  it("lists stock rows newest-first from the server-only queue", async () => {
    h.docs[`${STOCK_DOC}/ups_a`] = { ...STOCK_PARK, receivedAtMs: 10 };
    h.docs[`${STOCK_DOC}/ups_b`] = { ...STOCK_PARK, receivedAtMs: 20 };
    h.docs[`${STOCK_DOC}/ups_legacy`] = { itemId: "9" };

    const rows = await listUnmatchedPetpoojaStock(200);

    expect(rows.map((r) => r.id)).toEqual(["ups_b", "ups_a", "ups_legacy"]);
    expect(rows.at(-1)?.data).toEqual({ itemId: "9" });
    expect(h.queries.find((q) => q.collection === STOCK_DOC)?.limit).toBe(200);
  });

  it("W7-R6-F1: reviewed rows cannot consume the open window — the newest park is returned", async () => {
    // A full window of already-reviewed rows: ids sort FIRST (the park ids are
    // deterministic hashes, so this is an arbitrary — and in production,
    // permanent — ordering).
    h.docs[`${ORDER_DOC}/upo_a`] = { status: "reviewed", receivedAtMs: 100 };
    h.docs[`${ORDER_DOC}/upo_b`] = { status: "ignored", receivedAtMs: 200 };
    h.docs[`${ORDER_DOC}/upo_c`] = { status: "reviewed", receivedAtMs: 300 };
    // The callback parked just now: newest received time, id sorts LAST.
    h.docs[`${ORDER_DOC}/upo_zzz_fresh`] = { status: "needs_review", receivedAtMs: 999 };

    const rows = await listUnmatchedPetpoojaOrders(3, { openOnly: true });

    // Newest first, and the fresh park is the FIRST row — never sliced away by
    // the bounded window.
    expect(rows.map((r) => r.id)).toEqual(["upo_zzz_fresh", "upo_c", "upo_b", "upo_a"]);
    // The read is ordered (desc) and keyset-paged, not an id-ordered slice.
    const reads = h.queries.filter((q) => q.collection === ORDER_DOC);
    expect(reads[0]).toMatchObject({ orderBy: "receivedAtMs", desc: true, limit: 3 });
    expect(reads.length).toBeGreaterThan(1);
  });

  it("W7-R6-F1: legacy rows (no receivedAtMs) stay visible via the bounded sweep, sorted last", async () => {
    h.docs[`${ORDER_DOC}/upo_new`] = { status: "needs_review", receivedAtMs: 5000 };
    // Parked before the ordering field existed: real Firestore EXCLUDES it from
    // an ordered query, so the legacy sweep is what keeps it staff-visible.
    h.docs[`${ORDER_DOC}/upo_legacy`] = { status: "needs_review", receivedAt: "MOCK_TIMESTAMP" };

    const rows = await listUnmatchedPetpoojaOrders(10);

    expect(rows.map((r) => r.id)).toEqual(["upo_new", "upo_legacy"]);
    const reads = h.queries.filter((q) => q.collection === ORDER_DOC);
    expect(reads[0].orderBy).toBe("receivedAtMs");
    expect(reads.some((q) => q.orderBy === null)).toBe(true);
  });

  it("W8-R6-F4: 300 legacy rows stay reachable across ticks behind a full id-ordered head", async () => {
    // The pre-fix sweep was ONE unordered `.limit()`. Park ids are deterministic
    // hashes, so a 300-row legacy backlog far outnumbered any bounded head and
    // the rows after it were unreachable for ever.
    for (let i = 0; i < 300; i += 1) {
      const id = `${ORDER_DOC}/upo_legacy_${String(i).padStart(3, "0")}`;
      h.docs[id] = { orderId: `legacy_${i}`, status: "needs_review" };
    }
    const freshIds: string[] = [];
    for (let i = 0; i < 10; i += 1) {
      const id = `upo_new_${i}`;
      h.docs[`${ORDER_DOC}/${id}`] = { status: "needs_review", receivedAtMs: 10_000 + i };
      freshIds.push(id);
    }

    const seenLegacy = new Set<string>();
    const perTickFresh: string[][] = [];
    // 7 ticks: six full 50-doc pages (300 docs) plus the 10-doc final page.
    for (let tick = 0; tick < 7; tick += 1) {
      const rows = await listUnmatchedPetpoojaOrders(50);
      perTickFresh.push(rows.filter((r) => freshIds.includes(r.id)).map((r) => r.id).sort());
      for (const row of rows) if (row.id.startsWith("upo_legacy_")) seenLegacy.add(row.id);
    }

    // Every legacy row was reached, and every tick still sees the newest parks.
    expect(seenLegacy.size).toBe(300);
    for (const tickFresh of perTickFresh) expect(tickFresh).toEqual([...freshIds].sort());

    // The cursor walked the collection in document order and reset on the final
    // short page, so the next tick starts over rather than pinning the head.
    const cursor =
      h.docs[`scheduler_locks/petpooja-86ing-legacy-cursor-${ORDER_DOC}`]?.cursorId;
    expect(cursor).toBe("");
    // And the sweep was a keyset read, not one arbitrary id-ordered slice.
    const legacyReads = h.queries.filter(
      (q) => q.collection === ORDER_DOC && q.orderBy === null,
    );
    expect(legacyReads.some((q) => q.startAfter !== null && q.startAfter !== undefined)).toBe(true);
  });
});

describe("reviewUnmatchedPetpoojaOrder — transactional ACK", () => {
  it("records a reviewed decision, preserves evidence and never touches order state", async () => {
    h.docs[`${ORDER_DOC}/upo_r1`] = { ...ORDER_PARK };
    h.docs["orders/ord_r1"] = { id: "ord_r1", status: "CONFIRMED", totalPaise: 1234 };
    const beforeOrder = { ...h.docs["orders/ord_r1"] };

    const result = await reviewUnmatchedPetpoojaOrder("upo_r1", "uid_reviewer", {
      status: "reviewed",
      note: "  looked at POS, no matching order  ",
    });

    expect(result).toMatchObject({
      kind: "order",
      id: "upo_r1",
      status: "reviewed",
      reviewedBy: "uid_reviewer",
      reviewNote: "looked at POS, no matching order",
      alreadyReviewed: false,
    });
    expect(result.reviewedAt).toBeNull();
    expect(typeof result.reviewedAtMs).toBe("number");

    const stored = h.docs[`${ORDER_DOC}/upo_r1`];
    expect(stored).toMatchObject({
      status: "reviewed",
      reviewedBy: "uid_reviewer",
      reviewedAt: "MOCK_TIMESTAMP",
      reviewNote: "looked at POS, no matching order",
    });
    // Evidence is untouched by the merge.
    expect(stored.orderId).toBe("ord_r1");
    expect(stored.reason).toBe(ORDER_PARK.reason);
    expect(stored.trusted).toBe(true);
    expect(stored.history).toEqual(ORDER_PARK.history);

    // Exactly one write, to the park doc; business state is untouched.
    expect(h.writes.map((w) => w.path)).toEqual([`${ORDER_DOC}/upo_r1`]);
    expect(businessWrites()).toEqual([]);
    expect(h.docs["orders/ord_r1"]).toEqual(beforeOrder);
  });

  it("is idempotent: an already reviewed row keeps its first reviewer and verdict", async () => {
    h.docs[`${ORDER_DOC}/upo_r2`] = {
      ...ORDER_PARK,
      status: "reviewed",
      reviewedBy: "uid_first",
      reviewedAt: "MOCK_TIMESTAMP",
      reviewedAtMs: 111,
      reviewNote: "first note",
    };

    const result = await reviewUnmatchedPetpoojaOrder("upo_r2", "uid_second", {
      status: "ignored",
      note: "second note",
    });

    expect(result).toMatchObject({
      kind: "order",
      id: "upo_r2",
      status: "reviewed",
      reviewedBy: "uid_first",
      reviewNote: "first note",
      alreadyReviewed: true,
    });
    expect(result.reviewedAt).toBe("MOCK_TIMESTAMP");
    expect(result.reviewedAtMs).toBe(111);
    // No second write: the later reviewer cannot clobber the decision.
    expect(h.writes).toEqual([]);
    expect(h.docs[`${ORDER_DOC}/upo_r2`].reviewedBy).toBe("uid_first");
    expect(h.docs[`${ORDER_DOC}/upo_r2`].reviewNote).toBe("first note");
  });

  it("answers a typed 404 for a missing row", async () => {
    await expect(
      reviewUnmatchedPetpoojaOrder("upo_missing", "uid_reviewer", {}),
    ).rejects.toMatchObject({
      name: "PetpoojaUnmatchedReviewError",
      statusCode: 404,
      code: "PETPOOJA_UNMATCHED_NOT_FOUND",
    });
    expect(h.writes).toEqual([]);
  });

  it("rejects invalid ids, statuses, reviewers and oversized notes", async () => {
    const cases: Array<() => Promise<unknown>> = [
      () => reviewUnmatchedPetpoojaOrder("", "uid_reviewer", {}),
      () => reviewUnmatchedPetpoojaOrder("upo/one", "uid_reviewer", {}),
      () => reviewUnmatchedPetpoojaOrder("x".repeat(205), "uid_reviewer", {}),
      () => reviewUnmatchedPetpoojaOrder("upo_r1", "", {}),
      () => reviewUnmatchedPetpoojaOrder("upo_r1", "uid_reviewer", { status: "approved" as any }),
      () => reviewUnmatchedPetpoojaOrder("upo_r1", "uid_reviewer", { note: "n".repeat(501) }),
    ];
    for (const run of cases) {
      await expect(run()).rejects.toBeInstanceOf(PetpoojaUnmatchedReviewError);
    }
    expect(h.writes).toEqual([]);
  });

  it("defaults the status to reviewed when the body carries none", async () => {
    h.docs[`${ORDER_DOC}/upo_r3`] = { ...ORDER_PARK };
    const result = await reviewUnmatchedPetpoojaOrder("upo_r3", "uid_reviewer", {});
    expect(result.status).toBe("reviewed");
    expect(result.reviewNote).toBeNull();
    expect(h.docs[`${ORDER_DOC}/upo_r3`]).toMatchObject({
      status: "reviewed",
      reviewedBy: "uid_reviewer",
    });
  });
});

describe("reviewUnmatchedPetpoojaStock — transactional ACK", () => {
  it("records an ignored decision and never re-applies the toggle", async () => {
    h.docs[`${STOCK_DOC}/ups_r1`] = { ...STOCK_PARK };
    h.docs["products/prod_101"] = { id: "prod_101", branchId: "branch_1", inStock: true };
    const beforeProduct = { ...h.docs["products/prod_101"] };

    const result = await reviewUnmatchedPetpoojaStock("ups_r1", "uid_reviewer", {
      status: "ignored",
      note: "stale toggle from a delisted SKU",
    });

    expect(result).toMatchObject({
      kind: "stock",
      id: "ups_r1",
      status: "ignored",
      alreadyReviewed: false,
    });
    expect(h.docs[`${STOCK_DOC}/ups_r1`]).toMatchObject({
      status: "ignored",
      reviewedBy: "uid_reviewer",
      reviewNote: "stale toggle from a delisted SKU",
      reviewedAt: "MOCK_TIMESTAMP",
    });
    // The parked `inStock` evidence stays evidence; the product is untouched.
    expect(h.docs[`${STOCK_DOC}/ups_r1`].inStock).toBe(false);
    expect(h.docs["products/prod_101"]).toEqual(beforeProduct);
    expect(h.writes.map((w) => w.path)).toEqual([`${STOCK_DOC}/ups_r1`]);
    expect(businessWrites()).toEqual([]);
  });

  it("is idempotent and typed 404s a missing stock row", async () => {
    h.docs[`${STOCK_DOC}/ups_r2`] = {
      ...STOCK_PARK,
      status: "ignored",
      reviewedBy: "uid_first",
      reviewedAtMs: 5,
    };
    const again = await reviewUnmatchedPetpoojaStock("ups_r2", "uid_second", {
      status: "reviewed",
    });
    expect(again).toMatchObject({
      status: "ignored",
      reviewedBy: "uid_first",
      alreadyReviewed: true,
    });
    expect(h.writes).toEqual([]);

    await expect(
      reviewUnmatchedPetpoojaStock("ups_missing", "uid_reviewer", {}),
    ).rejects.toMatchObject({
      statusCode: 404,
      code: "PETPOOJA_UNMATCHED_NOT_FOUND",
    });
  });
});

describe("route: GET /petpooja/unmatched", () => {
  it("requires authentication", async () => {
    const res = await fetch(`${baseUrl}/petpooja/unmatched`);
    expect(res.status).toBe(401);
  });

  it("denies a role outside brand_owner/developer/support", async () => {
    seeded();
    h.verifyIdToken.mockResolvedValue({ uid: "uid_branch", auth_time: 1 });
    const res = await get("/petpooja/unmatched", "branch-token");
    expect(res.status).toBe(403);
  });

  it("returns open rows by default and all rows with ?status=all", async () => {
    h.docs[`${ORDER_DOC}/upo_open`] = { ...ORDER_PARK };
    h.docs[`${ORDER_DOC}/upo_done`] = { ...ORDER_PARK, status: "reviewed", reviewedBy: "x" };
    h.docs[`${STOCK_DOC}/ups_open`] = { ...STOCK_PARK };
    h.docs[`${STOCK_DOC}/ups_done`] = { ...STOCK_PARK, status: "ignored", reviewedBy: "x" };

    const openRes = await get("/petpooja/unmatched");
    expect(openRes.status).toBe(200);
    const open = await openRes.json();
    expect(Object.keys(open).sort()).toEqual(["orders", "stock"]);
    expect(open.orders.map((r: any) => r.id)).toEqual(["upo_open"]);
    expect(open.stock.map((r: any) => r.id)).toEqual(["ups_open"]);

    const allRes = await get("/petpooja/unmatched?status=all");
    expect(allRes.status).toBe(200);
    const all = await allRes.json();
    expect(all.orders.map((r: any) => r.id).sort()).toEqual(["upo_done", "upo_open"]);
    expect(all.stock.map((r: any) => r.id).sort()).toEqual(["ups_done", "ups_open"]);
  });

  it("W7-R6-F1: ?status=open still returns a fresh park behind a full reviewed window", async () => {
    // 200 reviewed rows — exactly the route's bounded read — with ids that sort
    // first. Under the old unordered read this window was consumed entirely by
    // reviewed rows and the fresh park (id sorts last) was invisible for ever.
    for (let i = 0; i < 200; i += 1) {
      const id = `upo_${String(i).padStart(4, "0")}`;
      h.docs[`${ORDER_DOC}/${id}`] = {
        ...ORDER_PARK,
        status: "reviewed",
        reviewedBy: "uid_prev",
        receivedAtMs: 1000 + i,
      };
    }
    h.docs[`${ORDER_DOC}/upo_zzz_fresh`] = {
      ...ORDER_PARK,
      status: "needs_review",
      receivedAtMs: 9_999_999,
    };

    const res = await get("/petpooja/unmatched");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.orders.map((r: any) => r.id)).toEqual(["upo_zzz_fresh"]);

    // `all` keeps newest-first ordering, so the fresh park leads there too.
    const allRes = await get("/petpooja/unmatched?status=all");
    const all = await allRes.json();
    expect(all.orders[0].id).toBe("upo_zzz_fresh");
    expect(all.orders).toHaveLength(200);
  });

  it("rejects an unknown/duplicated status filter", async () => {
    expect((await get("/petpooja/unmatched?status=bogus")).status).toBe(400);
    expect((await get("/petpooja/unmatched?status=open&status=all")).status).toBe(400);
  });
});

describe("route: POST review decisions", () => {
  it("requires authentication and the same role gate", async () => {
    const unauth = await post("/petpooja/unmatched/orders/upo_r1/review", {}, null);
    expect(unauth.status).toBe(401);

    seeded();
    h.verifyIdToken.mockResolvedValue({ uid: "uid_branch", auth_time: 1 });
    expect(
      (await post("/petpooja/unmatched/orders/upo_r1/review", {}, "branch-token")).status,
    ).toBe(403);
    expect(
      (await post("/petpooja/unmatched/stock/ups_r1/review", {}, "branch-token")).status,
    ).toBe(403);
  });

  it("reviews an order park and answers the result body", async () => {
    h.docs[`${ORDER_DOC}/upo_r1`] = { ...ORDER_PARK };
    h.docs["orders/ord_r1"] = { id: "ord_r1", status: "CONFIRMED" };

    const res = await post("/petpooja/unmatched/orders/upo_r1/review", {
      status: "ignored",
      note: "duplicate callback",
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      kind: "order",
      id: "upo_r1",
      status: "ignored",
      reviewedBy: "uid_brand",
      reviewNote: "duplicate callback",
      alreadyReviewed: false,
    });
    expect(h.docs[`${ORDER_DOC}/upo_r1`].status).toBe("ignored");
    expect(businessWrites()).toEqual([]);
  });

  it("reviews a stock park and is idempotent on a second press", async () => {
    h.docs[`${STOCK_DOC}/ups_r1`] = { ...STOCK_PARK };

    const first = await post("/petpooja/unmatched/stock/ups_r1/review", {});
    expect(first.status).toBe(200);
    expect((await first.json()).status).toBe("reviewed");

    const second = await post("/petpooja/unmatched/stock/ups_r1/review", {
      status: "ignored",
      note: "second opinion",
    });
    expect(second.status).toBe(200);
    const again = await second.json();
    expect(again).toMatchObject({
      status: "reviewed",
      reviewedBy: "uid_brand",
      alreadyReviewed: true,
    });
    expect(writesFor(`${STOCK_DOC}/ups_r1`)).toHaveLength(1);
  });

  it("answers 404 for a missing park row", async () => {
    const res = await post("/petpooja/unmatched/orders/upo_missing/review", {});
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Review item not found" });
    expect(h.writes).toEqual([]);
  });

  it("validates the body: unknown status, unknown keys and oversized notes are 400", async () => {
    h.docs[`${ORDER_DOC}/upo_r1`] = { ...ORDER_PARK };
    expect(
      (await post("/petpooja/unmatched/orders/upo_r1/review", { status: "approved" })).status,
    ).toBe(400);
    expect(
      (await post("/petpooja/unmatched/orders/upo_r1/review", { bogus: true })).status,
    ).toBe(400);
    expect(
      (await post("/petpooja/unmatched/orders/upo_r1/review", { note: "n".repeat(501) })).status,
    ).toBe(400);
    // Nothing was written for any rejected body.
    expect(h.writes).toEqual([]);
  });

  it("accepts an empty body as an acknowledge", async () => {
    h.docs[`${ORDER_DOC}/upo_r1`] = { ...ORDER_PARK };
    const res = await post("/petpooja/unmatched/orders/upo_r1/review", {});
    expect(res.status).toBe(200);
    expect((await res.json()).status).toBe("reviewed");
  });
});
