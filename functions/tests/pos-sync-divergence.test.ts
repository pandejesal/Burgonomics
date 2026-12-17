import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * POS-stock divergence ledger — server-owned record, no mocks of the behaviour
 * under test (only Firestore/Admin are faked).
 *
 * Why the collection exists: a failed Petpooja stock push used to be recorded in
 * the Partner app's localStorage, so only the device that happened to make the
 * failed call ever showed the disagreement. The record now lives in
 * `pos_sync_divergences`, keyed `{branchId}_{itemId}`, written by two routes and
 * read by every device at the outlet.
 *
 * The properties pinned here are the ones a retry depends on:
 *  - `itemId` is the PETPOOJA id (the retry target), `productId` is decoration;
 *  - writes are IDEMPOTENT (a replayed report changes nothing and counts no
 *    extra attempt, because apiRequest retries and two devices can see one
 *    failure);
 *  - `attempts` counts FAILED RETRIES only, using the `attemptedAtMs` watermark
 *    so an out-of-order or replayed report cannot inflate it;
 *  - clearing is idempotent (an already-cleared row is a success, since every
 *    device retries independently);
 *  - branch authorization is the same boundary /petpooja/pushStock uses, and a
 *    doc-id collision across outlets is REFUSED instead of merged.
 */
const h = vi.hoisted(() => {
  const docs: Record<string, any> = {};
  const makeRef = (path: string, id: string): any => ({
    id,
    path,
    get: vi.fn(async () => ({
      id,
      exists: docs[path] !== undefined,
      data: () => docs[path],
      ref: makeRef(path, id),
    })),
    set: vi.fn(async (data: any, opts?: any) => {
      docs[path] = opts?.merge ? { ...(docs[path] || {}), ...data } : { ...data };
    }),
    delete: vi.fn(async () => {
      delete docs[path];
    }),
  });
  const mockDb: any = {
    collection: (col: string) => ({ doc: (id: string) => makeRef(`${col}/${id}`, id) }),
    runTransaction: async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
        delete: (ref: any) => ref.delete(),
      }),
  };
  return { docs, mockDb };
});
const { docs, mockDb } = h;

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "SERVER_TS",
    delete: () => "DELETE_SENTINEL",
  };
  const firestoreFn: any = vi.fn(() => h.mockDb);
  firestoreFn.FieldValue = FieldValue;
  firestoreFn.Timestamp = { fromMillis: (ms: number) => ({ toMillis: () => ms }) };
  return {
    default: { firestore: firestoreFn, auth: vi.fn(), messaging: vi.fn(), initializeApp: vi.fn(), apps: [{ name: "mock" }] },
    firestore: firestoreFn,
    auth: vi.fn(),
    messaging: vi.fn(),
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

vi.mock("../src/core/firebase", () => ({ db: h.mockDb }));

import {
  POS_SYNC_DIVERGENCE_COLLECTION,
  reportPosSyncDivergence,
  resolvePosSyncDivergence,
  posSyncDivergenceDocId,
} from "../src/modules/petpooja/posSyncDivergence";

const BRANCH = "branch_one";
const DOC_PATH = `${POS_SYNC_DIVERGENCE_COLLECTION}/${BRANCH}_pp_paneer`;

const OWN_STAFF = { uid: "uid_staff", role: "branch_staff", branchIds: [BRANCH] };
const OTHER_STAFF = { uid: "uid_other", role: "branch_staff", branchIds: ["branch_two"] };
const BRAND = { uid: "uid_brand", role: "brand_owner", branchIds: [] };

const baseReport = {
  branchId: BRANCH,
  itemId: "pp_paneer",
  productId: `prod_${BRANCH}_pp_paneer`,
  wantInStock: false,
  lastError: "petpooja 503",
};

/**
 * #16 server-side validation: a report is only accepted against the real
 * canonical product (`prod_{branchId}_{itemId}`) whose availability asserts
 * the reported want. Seed helper mirrors that doc; `setProductInStock`
 * simulates the local toggle landing before a re-targeted report.
 */
function seedProduct(branchId: string, itemId: string, inStock: boolean, extra: any = {}) {
  docs[`products/prod_${branchId}_${itemId}`] = {
    branchId,
    petpoojaItemId: itemId,
    inStock,
    isAvailable: inStock,
    available: inStock,
    ...extra,
  };
}
function setProductInStock(branchId: string, itemId: string, inStock: boolean) {
  const path = `products/prod_${branchId}_${itemId}`;
  docs[path] = { ...docs[path], inStock, isAvailable: inStock, available: inStock };
}

beforeEach(() => {
  for (const key of Object.keys(docs)) delete docs[key];
  seedProduct(BRANCH, "pp_paneer", false);
});

describe("reporting a divergence", () => {
  it("creates one row keyed by outlet + POS item, with server timestamps", async () => {
    const result = await reportPosSyncDivergence(baseReport, OWN_STAFF);

    expect(result).toEqual({
      branchId: BRANCH,
      itemId: "pp_paneer",
      wantInStock: false,
      attempts: 0,
      created: true,
      reused: false,
      generation: 1,
    });
    expect(docs[DOC_PATH]).toEqual({
      branchId: BRANCH,
      itemId: "pp_paneer",
      productId: `prod_${BRANCH}_pp_paneer`,
      wantInStock: false,
      attempts: 0,
      generation: 1,
      lastError: "petpooja 503",
      createdAt: "SERVER_TS",
      updatedAt: "SERVER_TS",
    });
    expect(posSyncDivergenceDocId(BRANCH, "pp_paneer")).toBe(`${BRANCH}_pp_paneer`);
  });

  it("is idempotent: an identical replay writes nothing", async () => {
    await reportPosSyncDivergence(baseReport, OWN_STAFF);
    const afterFirst = { ...docs[DOC_PATH] };

    const replay = await reportPosSyncDivergence(baseReport, OWN_STAFF);

    expect(replay).toMatchObject({ created: false, reused: true, attempts: 0 });
    // No new updatedAt: a replay must not re-drive the outlet's listeners.
    expect(docs[DOC_PATH]).toEqual(afterFirst);
  });

  it("re-targets an existing row when the wanted state changes, keeping the count", async () => {
    await reportPosSyncDivergence(baseReport, OWN_STAFF);

    // The re-list toggle landed locally before its push failed (#16: the
    // server-derived want now asserts `true`), and the generation bumps —
    // only a want change increments it.
    setProductInStock(BRANCH, "pp_paneer", true);
    const result = await reportPosSyncDivergence(
      { ...baseReport, wantInStock: true, lastError: "petpooja 500" },
      OWN_STAFF,
    );

    expect(result).toMatchObject({ wantInStock: true, attempts: 0, reused: false, generation: 2 });
    expect(docs[DOC_PATH]).toMatchObject({
      wantInStock: true,
      lastError: "petpooja 500",
      attempts: 0,
      generation: 2,
    });
  });

  it("counts a failed retry once, using the attempt watermark", async () => {
    await reportPosSyncDivergence(baseReport, OWN_STAFF);

    const first = await reportPosSyncDivergence(
      { ...baseReport, lastError: "still down", attemptedAtMs: 1_700_000_000_000 },
      OWN_STAFF,
    );
    expect(first.attempts).toBe(1);

    // The same failed press replayed (apiRequest retry, second device seeing the
    // same failure) must NOT count a second attempt.
    const replay = await reportPosSyncDivergence(
      { ...baseReport, lastError: "still down", attemptedAtMs: 1_700_000_000_000 },
      OWN_STAFF,
    );
    expect(replay.attempts).toBe(1);
    expect(replay.reused).toBe(true);

    // A genuinely newer failure does count.
    const second = await reportPosSyncDivergence(
      { ...baseReport, lastError: "still down", attemptedAtMs: 1_700_000_060_000 },
      OWN_STAFF,
    );
    expect(second.attempts).toBe(2);
    expect(docs[DOC_PATH].lastAttemptAtMs).toBe(1_700_000_060_000);
  });

  it("ignores an out-of-order attempt from another device", async () => {
    await reportPosSyncDivergence(
      { ...baseReport, attemptedAtMs: 1_700_000_060_000 },
      OWN_STAFF,
    );

    const stale = await reportPosSyncDivergence(
      { ...baseReport, attemptedAtMs: 1_700_000_000_000 },
      OWN_STAFF,
    );

    expect(stale.attempts).toBe(1);
  });

  it("bounds the vendor text kept for staff", async () => {
    await reportPosSyncDivergence({ ...baseReport, lastError: "x".repeat(500) }, OWN_STAFF);

    const stored = docs[DOC_PATH].lastError as string;
    expect(stored).toHaveLength(300);
  });

  it("keeps the previous reason when a retry fails without a message", async () => {
    await reportPosSyncDivergence(baseReport, OWN_STAFF);

    await reportPosSyncDivergence({ ...baseReport, attemptedAtMs: 1_700_000_000_000 }, OWN_STAFF);

    expect(docs[DOC_PATH].lastError).toBe("petpooja 503");
    expect(docs[DOC_PATH].attempts).toBe(1);
  });
});

describe("authorization and identity", () => {
  it("refuses a caller acting on an outlet outside its branches", async () => {
    // other-outlet staff cannot report on THIS branch …
    await expect(reportPosSyncDivergence(baseReport, OTHER_STAFF)).rejects.toThrow(
      /outside your assigned branches/,
    );
    expect(docs[DOC_PATH]).toBeUndefined();

    // … while a report for the outlet it DOES own is accepted.
    seedProduct("branch_two", "pp_paneer", false);
    await expect(
      reportPosSyncDivergence(
        { ...baseReport, branchId: "branch_two", productId: "prod_branch_two_pp_paneer" },
        OTHER_STAFF,
      ),
    ).resolves.toMatchObject({ branchId: "branch_two" });
  });

  it("lets a brand admin act on any outlet", async () => {
    await expect(reportPosSyncDivergence(baseReport, BRAND)).resolves.toMatchObject({
      branchId: BRANCH,
    });
  });

  it("refuses an identifier that cannot be a doc-id component", async () => {
    await expect(
      reportPosSyncDivergence({ ...baseReport, itemId: "pp/paneer" }, OWN_STAFF),
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      reportPosSyncDivergence({ ...baseReport, branchId: "" }, OWN_STAFF),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(
      Object.keys(docs).filter((k) => k.startsWith(`${POS_SYNC_DIVERGENCE_COLLECTION}/`)),
    ).toEqual([]);
  });

  it("refuses a doc-id collision instead of folding one outlet into another", async () => {
    // `a_b` + `c` and `a` + `b_c` both derive the row id `a_b_c`.
    seedProduct("a_b", "c", false);
    await reportPosSyncDivergence(
      { branchId: "a_b", itemId: "c", wantInStock: false },
      { uid: "uid_b", role: "brand_owner", branchIds: [] },
    );

    await expect(
      reportPosSyncDivergence(
        { branchId: "a", itemId: "b_c", wantInStock: true },
        { uid: "uid_b", role: "brand_owner", branchIds: [] },
      ),
    ).rejects.toMatchObject({ statusCode: 409, code: "POS_DIVERGENCE_ID_COLLISION" });

    // The first outlet's row is untouched — its retry target still stands.
    expect(docs[`${POS_SYNC_DIVERGENCE_COLLECTION}/a_b_c`]).toMatchObject({
      branchId: "a_b",
      itemId: "c",
      wantInStock: false,
    });
  });
});

describe("resolving a divergence", () => {
  it("deletes the row after the POS accepted the push", async () => {
    await reportPosSyncDivergence(baseReport, OWN_STAFF);

    const result = await resolvePosSyncDivergence(
      { branchId: BRANCH, itemId: "pp_paneer" },
      OWN_STAFF,
    );

    expect(result).toEqual({ branchId: BRANCH, itemId: "pp_paneer", cleared: true });
    expect(docs[DOC_PATH]).toBeUndefined();
  });

  it("treats an already-cleared row as a success (every device clears it)", async () => {
    const result = await resolvePosSyncDivergence(
      { branchId: BRANCH, itemId: "pp_paneer" },
      OWN_STAFF,
    );

    expect(result).toEqual({ branchId: BRANCH, itemId: "pp_paneer", cleared: false });
  });

  it("refuses to clear another outlet's row reached through a colliding id", async () => {
    seedProduct("a_b", "c", false);
    await reportPosSyncDivergence(
      { branchId: "a_b", itemId: "c", wantInStock: false },
      { uid: "uid_b", role: "brand_owner", branchIds: [] },
    );

    await expect(
      resolvePosSyncDivergence(
        { branchId: "a", itemId: "b_c" },
        { uid: "uid_b", role: "brand_owner", branchIds: [] },
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(docs[`${POS_SYNC_DIVERGENCE_COLLECTION}/a_b_c`]).toBeDefined();
  });

  it("refuses a caller outside the outlet's branches", async () => {
    await expect(
      resolvePosSyncDivergence({ branchId: BRANCH, itemId: "pp_paneer" }, OTHER_STAFF),
    ).rejects.toThrow(/outside your assigned branches/);
  });
});

describe("server-side product validation (#16)", () => {
  it("rejects a report for an unknown POS item and writes nothing", async () => {
    await expect(
      reportPosSyncDivergence(
        { branchId: BRANCH, itemId: "nope", wantInStock: false },
        OWN_STAFF,
      ),
    ).rejects.toMatchObject({ statusCode: 400, code: "POS_DIVERGENCE_UNKNOWN_PRODUCT" });
    expect(docs[`${POS_SYNC_DIVERGENCE_COLLECTION}/${BRANCH}_nope`]).toBeUndefined();
  });

  it("rejects a want that contradicts the product's asserted availability", async () => {
    // Seeded product asserts inStock:false; a forged/stale `want:true` report
    // describes a toggle that has not landed.
    await expect(
      reportPosSyncDivergence({ ...baseReport, wantInStock: true }, OWN_STAFF),
    ).rejects.toMatchObject({ statusCode: 409, code: "POS_DIVERGENCE_PRODUCT_MISMATCH" });
    expect(docs[DOC_PATH]).toBeUndefined();
  });

  it("rejects a report naming another branch's product", async () => {
    seedProduct(BRANCH, "pp_other", false, { branchId: "branch_two" });
    await expect(
      reportPosSyncDivergence(
        { branchId: BRANCH, itemId: "pp_other", wantInStock: false },
        OWN_STAFF,
      ),
    ).rejects.toMatchObject({ statusCode: 409, code: "POS_DIVERGENCE_PRODUCT_MISMATCH" });
    expect(docs[`${POS_SYNC_DIVERGENCE_COLLECTION}/${BRANCH}_pp_other`]).toBeUndefined();
  });

  it("rejects a client productId that does not match the derived canonical doc", async () => {
    await expect(
      reportPosSyncDivergence({ ...baseReport, productId: "prod_somewhere_else" }, OWN_STAFF),
    ).rejects.toMatchObject({ statusCode: 409, code: "POS_DIVERGENCE_PRODUCT_MISMATCH" });
    expect(docs[DOC_PATH]).toBeUndefined();
  });

  it("derives the stored productId when the client omits it", async () => {
    const { productId: _omit, ...withoutProduct } = baseReport;
    const result = await reportPosSyncDivergence(withoutProduct, OWN_STAFF);
    expect(result).toMatchObject({ created: true });
    expect(docs[DOC_PATH].productId).toBe(`prod_${BRANCH}_pp_paneer`);
  });

  it("clamps a far-future attemptedAtMs to server-now instead of poisoning the watermark", async () => {
    await reportPosSyncDivergence(baseReport, OWN_STAFF);
    const before = Date.now();
    const result = await reportPosSyncDivergence(
      { ...baseReport, attemptedAtMs: before + 24 * 60 * 60 * 1000 },
      OWN_STAFF,
    );
    expect(result.attempts).toBe(1);
    expect(docs[DOC_PATH].lastAttemptAtMs).toBeLessThanOrEqual(Date.now() + 1000);
    expect(docs[DOC_PATH].lastAttemptAtMs).toBeGreaterThanOrEqual(before - 1000);
  });
});

describe("CAS resolve on want/generation (#16)", () => {
  it("refuses a stale-generation resolve and keeps the newer row", async () => {
    await reportPosSyncDivergence(baseReport, OWN_STAFF); // want false, gen 1
    setProductInStock(BRANCH, "pp_paneer", true);
    await reportPosSyncDivergence({ ...baseReport, wantInStock: true }, OWN_STAFF); // gen 2

    const stale = await resolvePosSyncDivergence(
      { branchId: BRANCH, itemId: "pp_paneer", generation: 1 },
      OWN_STAFF,
    );
    expect(stale).toMatchObject({
      cleared: false,
      stale: true,
      wantInStock: true,
      generation: 2,
    });
    expect(docs[DOC_PATH]).toMatchObject({ wantInStock: true, generation: 2 });
  });

  it("refuses a wrong-want resolve but clears with the matching want+generation", async () => {
    await reportPosSyncDivergence(baseReport, OWN_STAFF); // want false, gen 1

    const wrongWant = await resolvePosSyncDivergence(
      { branchId: BRANCH, itemId: "pp_paneer", wantInStock: true, generation: 1 },
      OWN_STAFF,
    );
    expect(wrongWant).toMatchObject({ cleared: false, stale: true, wantInStock: false, generation: 1 });
    expect(docs[DOC_PATH]).toBeDefined();

    const cleared = await resolvePosSyncDivergence(
      { branchId: BRANCH, itemId: "pp_paneer", wantInStock: false, generation: 1 },
      OWN_STAFF,
    );
    expect(cleared).toMatchObject({ cleared: true });
    expect(docs[DOC_PATH]).toBeUndefined();
  });

  it("rejects a malformed CAS generation", async () => {
    await expect(
      resolvePosSyncDivergence(
        { branchId: BRANCH, itemId: "pp_paneer", generation: 0 },
        OWN_STAFF,
      ),
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      resolvePosSyncDivergence(
        { branchId: BRANCH, itemId: "pp_paneer", generation: 1.5 },
        OWN_STAFF,
      ),
    ).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe("#3 product validation inside the write transaction (race)", () => {
  /**
   * Wrap the mock transaction so the product toggle lands exactly when the
   * TRANSACTION reads the product — i.e. after any out-of-transaction read
   * would have happened, but before the divergence write commits. If
   * validation ran outside the transaction (the old shape), neither flip
   * below could affect the outcome; inside, both are judged at commit time.
   */
  function flipProductOnTxRead(inStock: boolean) {
    const original = mockDb.runTransaction;
    mockDb.runTransaction = async (fn: any) =>
      original(async (tx: any) =>
        fn({
          get: async (ref: any) => {
            if (String(ref?.path || "").startsWith("products/")) {
              setProductInStock(BRANCH, "pp_paneer", inStock);
            }
            return tx.get(ref);
          },
          set: (ref: any, data: any, opts: any) => tx.set(ref, data, opts),
          delete: (ref: any) => tx.delete(ref),
        })
      );
    return () => {
      mockDb.runTransaction = original;
    };
  }

  it("rejects a stale want when the toggle lands before the transaction reads the product", async () => {
    await reportPosSyncDivergence(baseReport, OWN_STAFF); // gen 1, want false; product false
    const restore = flipProductOnTxRead(true);
    try {
      await expect(
        reportPosSyncDivergence(
          { ...baseReport, attemptedAtMs: 1_700_000_100_000 },
          OWN_STAFF,
        ),
      ).rejects.toMatchObject({ statusCode: 409, code: "POS_DIVERGENCE_PRODUCT_MISMATCH" });
    } finally {
      restore();
    }
    // Nothing persisted: the stale report neither retargeted the row nor
    // counted an attempt nor bumped the generation.
    expect(docs[DOC_PATH]).toMatchObject({ wantInStock: false, generation: 1, attempts: 0 });
  });

  it("accepts a report that only becomes correct at transaction-read time", async () => {
    // Product asserts false here; an out-of-transaction validation would
    // reject want:true. The toggle lands inside the transaction instead.
    const restore = flipProductOnTxRead(true);
    let result: any;
    try {
      result = await reportPosSyncDivergence(
        { ...baseReport, wantInStock: true },
        OWN_STAFF,
      );
    } finally {
      restore();
    }
    expect(result).toMatchObject({ wantInStock: true, created: true, generation: 1 });
    expect(docs[DOC_PATH]).toMatchObject({ wantInStock: true, generation: 1 });
  });
});
