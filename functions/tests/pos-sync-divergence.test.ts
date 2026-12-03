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
  productId: "prod_paneer",
  wantInStock: false,
  lastError: "petpooja 503",
};

beforeEach(() => {
  for (const key of Object.keys(docs)) delete docs[key];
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
    });
    expect(docs[DOC_PATH]).toEqual({
      branchId: BRANCH,
      itemId: "pp_paneer",
      productId: "prod_paneer",
      wantInStock: false,
      attempts: 0,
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

    const result = await reportPosSyncDivergence(
      { ...baseReport, wantInStock: true, lastError: "petpooja 500" },
      OWN_STAFF,
    );

    expect(result).toMatchObject({ wantInStock: true, attempts: 0, reused: false });
    expect(docs[DOC_PATH]).toMatchObject({ wantInStock: true, lastError: "petpooja 500", attempts: 0 });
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
    await expect(
      reportPosSyncDivergence({ ...baseReport, branchId: "branch_two" }, OTHER_STAFF),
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
    expect(Object.keys(docs)).toEqual([]);
  });

  it("refuses a doc-id collision instead of folding one outlet into another", async () => {
    // `a_b` + `c` and `a` + `b_c` both derive the row id `a_b_c`.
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
