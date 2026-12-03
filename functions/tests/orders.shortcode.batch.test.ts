import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Short-code reservation is a batched read (perf finding #1).
 *
 * `planShortCodeReservation` runs inside every order-create transaction and used
 * to walk its candidate list with ONE `tx.get()` per candidate — up to
 * `SHORT_CODE_MAX_CANDIDATES` sequential round trips inside the transaction,
 * which also widens the invalidation/retry window on the hottest write path.
 * It now issues a single `tx.getAll(...)`.
 *
 * The behaviour that must NOT change is pinned here as literals and as counts:
 *   - the same code for the same order id (the candidates are pinned below),
 *   - the same collision walk (existing claim by ANOTHER order -> next
 *     candidate, existing claim by THIS order -> keep it, no write),
 *   - the same typed 503 when every candidate is taken,
 *   - one batched read instead of N sequential reads, and the identical answer
 *     on a datastore shim that only exposes `get`.
 */

const h = vi.hoisted(() => {
  /** `shorts/{reservationId}` -> stored reservation document. */
  const docs = new Map<string, any>();
  const counters = { getAll: 0, get: 0, create: 0 };
  /** The ref paths handed to each `getAll`, in call order. */
  const getAllBatches: string[][] = [];
  const created: Array<{ path: string; data: any }> = [];

  const snapshotOf = (path: string, ref: any) => ({
    exists: docs.has(path),
    id: ref.id,
    data: () => docs.get(path),
    ref,
  });

  const makeRef = (collection: string, id: string) => {
    const path = `${collection}/${id}`;
    const ref: any = { id, path };
    ref.get = async () => {
      counters.get += 1;
      return snapshotOf(path, ref);
    };
    ref.create = (data: any) => {
      counters.create += 1;
      if (docs.has(path)) {
        const err: any = new Error("Document already exists");
        err.code = 6;
        throw err;
      }
      docs.set(path, data);
      created.push({ path, data });
    };
    return ref;
  };

  const db: any = {
    collection: (collection: string) => ({ doc: (id: string) => makeRef(collection, id) }),
  };

  /**
   * Transaction shim. `batch: true` models the real Admin SDK (it exposes
   * `getAll`); `batch: false` models the unit-test shims elsewhere in this suite
   * that only expose `get`, which is the documented degradation path.
   */
  const makeTx = (options: { batch: boolean }) => {
    const tx: any = {};
    if (options.batch) {
      tx.getAll = async (...refs: any[]) => {
        counters.getAll += 1;
        getAllBatches.push(refs.map((ref) => ref.path));
        return refs.map((ref) => snapshotOf(ref.path, ref));
      };
    }
    tx.get = async (ref: any) => {
      counters.get += 1;
      return snapshotOf(ref.path, ref);
    };
    tx.create = (ref: any, data: any) => ref.create(data);
    return tx;
  };

  const reset = () => {
    docs.clear();
    counters.getAll = 0;
    counters.get = 0;
    counters.create = 0;
    getAllBatches.length = 0;
    created.length = 0;
  };

  return { docs, counters, getAllBatches, created, db, makeTx, reset };
});

vi.mock("../src/core/firebase", () => ({ db: h.db }));

vi.mock("firebase-admin", () => {
  const firestore: any = { FieldValue: { serverTimestamp: () => "MOCK_TIMESTAMP" } };
  return {
    default: { firestore: { FieldValue: { serverTimestamp: () => "MOCK_TIMESTAMP" } } },
    firestore,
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

import {
  planShortCodeReservation,
  reserveShortCodeInTransaction,
  shortCodeCandidates,
  SHORT_CODE_MAX_CANDIDATES,
} from "../src/modules/orders/shortCode";

const ORDER_ID = "ord_perf_1";
const BRANCH_ID = "branch_a";

/** The exact candidates for ORDER_ID, captured before this change. */
const PINNED_CANDIDATES = [
  "BG-VJ4LJD",
  "BG-B8JBRT",
  "BG-BCF896",
  "BG-UDWT6C",
  "BG-7HD4F8",
  "BG-AFE273",
  "BG-VMXUX4",
  "BG-938E26",
];

/** `shorts/{code}` is keyed by the code without its prefix. */
const reservationPath = (code: string) => `shorts/${code.slice(3)}`;

function claim(code: string, ownerOrderId: string) {
  h.docs.set(reservationPath(code), {
    code,
    orderId: ownerOrderId,
    createdAt: "MOCK_TIMESTAMP",
  });
}

const batchedTx = () => h.makeTx({ batch: true });
const legacyGetOnlyTx = () => h.makeTx({ batch: false });

beforeEach(() => h.reset());

describe("short codes are derived exactly as before", () => {
  it("returns the pinned candidate list for the fixture order", () => {
    expect(shortCodeCandidates(ORDER_ID)).toEqual(PINNED_CANDIDATES);
    expect(shortCodeCandidates(ORDER_ID)).toHaveLength(SHORT_CODE_MAX_CANDIDATES);
  });

  it("takes the first candidate for a fresh order and claims it in the caller's transaction", async () => {
    const tx = batchedTx();
    const plan = await planShortCodeReservation(tx, ORDER_ID, { branchId: BRANCH_ID });

    expect(plan.code).toBe(PINNED_CANDIDATES[0]);
    expect(plan.code).toMatch(/^BG-[2-9A-HJ-NP-Z]{6}$/);
    expect(plan.code).toHaveLength(9);

    plan.reserve();
    expect(h.docs.get(reservationPath(PINNED_CANDIDATES[0]))).toEqual({
      code: PINNED_CANDIDATES[0],
      orderId: ORDER_ID,
      branchId: BRANCH_ID,
      createdAt: "MOCK_TIMESTAMP",
    });
    // The convenience wrapper writes the same claim and returns the same code.
    expect(h.created).toHaveLength(1);
  });

  it("returns the same code through the convenience wrapper", async () => {
    const code = await reserveShortCodeInTransaction(batchedTx(), ORDER_ID, {
      branchId: BRANCH_ID,
    });
    expect(code).toBe(PINNED_CANDIDATES[0]);
    expect(h.created.map((entry) => entry.path)).toEqual([
      reservationPath(PINNED_CANDIDATES[0]),
    ]);
  });

  it("omits branchId from the claim when the caller names none", async () => {
    const plan = await planShortCodeReservation(batchedTx(), ORDER_ID);
    plan.reserve();
    expect(h.docs.get(reservationPath(plan.code))).not.toHaveProperty("branchId");
  });
});

describe("collision retry is unchanged", () => {
  it("moves to the next candidate when the first is claimed by ANOTHER order", async () => {
    claim(PINNED_CANDIDATES[0], "ord_someone_else");

    const plan = await planShortCodeReservation(batchedTx(), ORDER_ID, {
      branchId: BRANCH_ID,
    });

    expect(plan.code).toBe(PINNED_CANDIDATES[1]);
    plan.reserve();
    expect(h.docs.get(reservationPath(PINNED_CANDIDATES[1]))?.orderId).toBe(ORDER_ID);
    // The other order's claim is untouched.
    expect(h.docs.get(reservationPath(PINNED_CANDIDATES[0]))?.orderId).toBe(
      "ord_someone_else"
    );
  });

  it("skips a run of foreign claims and takes the first free candidate", async () => {
    for (const code of PINNED_CANDIDATES.slice(0, 3)) claim(code, `ord_other_${code}`);

    const plan = await planShortCodeReservation(batchedTx(), ORDER_ID);
    expect(plan.code).toBe(PINNED_CANDIDATES[3]);
  });

  it("keeps its OWN earlier claim on a retried create and writes nothing", async () => {
    claim(PINNED_CANDIDATES[0], ORDER_ID);

    const plan = await planShortCodeReservation(batchedTx(), ORDER_ID, {
      branchId: BRANCH_ID,
    });

    expect(plan.code).toBe(PINNED_CANDIDATES[0]);
    plan.reserve(); // idempotent replay: the claim already exists
    expect(h.counters.create).toBe(0);
    expect(h.created).toHaveLength(0);
    expect(h.docs.get(reservationPath(PINNED_CANDIDATES[0]))?.orderId).toBe(ORDER_ID);
  });

  it("refuses with the same typed 503 when every candidate is taken", async () => {
    for (const code of PINNED_CANDIDATES) claim(code, `ord_other_${code}`);

    const attempt = planShortCodeReservation(batchedTx(), ORDER_ID);

    await expect(attempt).rejects.toMatchObject({
      code: "SHORT_CODE_UNAVAILABLE",
      statusCode: 503,
      message: "No unique order code is available right now.",
    });
    await expect(attempt).rejects.toBeInstanceOf(Error);
  });

  it("refuses an order id-less call with the pre-existing error", async () => {
    await expect(planShortCodeReservation(batchedTx(), "")).rejects.toThrow(
      "A short code needs an order id"
    );
  });
});

describe("the candidate set is read in ONE batched round trip", () => {
  it("issues a single getAll for every candidate and never a per-candidate get", async () => {
    await planShortCodeReservation(batchedTx(), ORDER_ID);

    expect(h.counters.getAll).toBe(1);
    expect(h.getAllBatches).toHaveLength(1);
    expect(h.getAllBatches[0]).toEqual(PINNED_CANDIDATES.map(reservationPath));
    // The N sequential reads are gone: this is the regression the test exists
    // for (before the change this was 0 getAll and 8 get).
    expect(h.counters.get).toBe(0);
  });

  it("still batches when the first candidates are taken", async () => {
    claim(PINNED_CANDIDATES[0], "ord_someone_else");
    claim(PINNED_CANDIDATES[1], "ord_someone_else");

    const plan = await planShortCodeReservation(batchedTx(), ORDER_ID);

    expect(plan.code).toBe(PINNED_CANDIDATES[2]);
    expect(h.counters.getAll).toBe(1);
    expect(h.counters.get).toBe(0);
  });
});

describe("datastore shims without getAll keep the old contract", () => {
  it("falls back to one read per candidate and returns the same code", async () => {
    const plan = await planShortCodeReservation(legacyGetOnlyTx(), ORDER_ID, {
      branchId: BRANCH_ID,
    });

    expect(plan.code).toBe(PINNED_CANDIDATES[0]);
    expect(h.counters.getAll).toBe(0);
    expect(h.counters.get).toBe(SHORT_CODE_MAX_CANDIDATES);
  });

  it("keeps the collision walk on the fallback path", async () => {
    claim(PINNED_CANDIDATES[0], "ord_someone_else");

    const plan = await planShortCodeReservation(legacyGetOnlyTx(), ORDER_ID);
    expect(plan.code).toBe(PINNED_CANDIDATES[1]);
  });

  it("keeps the typed refusal on the fallback path", async () => {
    for (const code of PINNED_CANDIDATES) claim(code, `ord_other_${code}`);

    await expect(planShortCodeReservation(legacyGetOnlyTx(), ORDER_ID)).rejects.toMatchObject({
      code: "SHORT_CODE_UNAVAILABLE",
      statusCode: 503,
    });
  });
});
