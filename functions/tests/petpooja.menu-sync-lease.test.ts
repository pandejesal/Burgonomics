import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * #10 per-branch Petpooja menu-sync lease (`menuSyncLease`).
 *
 * The lease is the ONE owner-fenced lock every `syncPetpoojaMenu` caller
 * (hourly scheduler, staff `/petpooja/syncMenu`, vendor PUSH) goes through,
 * so two syncs for the same outlet can never interleave catalogue writes.
 * These tests pin the contract against a genuinely transactional in-memory
 * double:
 *  - a live lease refuses a second acquirer with the typed busy error;
 *  - an expired (crashed-run) lease is take-over-able;
 *  - release is owner-fenced (a slow finisher cannot clear a takeover);
 *  - a lease-store fault fails CLOSED (typed unavailable, never unguarded);
 *  - a datastore without transactions (test doubles only) bypasses narrowly.
 */
const h = vi.hoisted(() => {
  const docs: Record<string, any> = {};
  const state = { failTx: false };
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
    runTransaction: async (fn: any) => {
      if (state.failTx) throw new Error("transaction store unavailable");
      return fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
        delete: (ref: any) => ref.delete(),
      });
    },
  };
  return { docs, state, mockDb };
});
const { docs, state, mockDb } = h;

vi.mock("../src/core/firebase", () => ({ db: h.mockDb }));

import {
  acquireMenuSyncLease,
  releaseMenuSyncLease,
  menuSyncLeaseDocId,
  MenuSyncBusyError,
  MenuSyncLeaseUnavailableError,
  isMenuSyncBusyError,
  isMenuSyncLeaseUnavailableError,
  MENU_SYNC_LEASE_TTL_MS,
} from "../src/modules/petpooja/menuSyncLease";

const BRANCH = "branch_one";
const leasePath = `scheduler_locks/${menuSyncLeaseDocId(BRANCH)}`;

beforeEach(() => {
  for (const key of Object.keys(docs)) delete docs[key];
  state.failTx = false;
  if (typeof mockDb.runTransaction !== "function") {
    mockDb.runTransaction = async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
        delete: (ref: any) => ref.delete(),
      });
  }
});

describe("acquireMenuSyncLease", () => {
  it("claims a free branch lease with owner, numeric claimedAtMs and TTL", async () => {
    const before = Date.now();
    const lease = await acquireMenuSyncLease(BRANCH);
    expect(lease.bypassed).toBe(false);
    expect(lease.owner).toBeTruthy();
    expect(docs[leasePath]).toMatchObject({
      owner: lease.owner,
      ttlMs: MENU_SYNC_LEASE_TTL_MS,
      branchId: BRANCH,
    });
    expect(typeof docs[leasePath].claimedAtMs).toBe("number");
    expect(docs[leasePath].claimedAtMs).toBeGreaterThanOrEqual(before);
  });

  it("refuses a concurrent sync for the same branch with the typed busy error", async () => {
    await acquireMenuSyncLease(BRANCH);
    const err = await acquireMenuSyncLease(BRANCH).catch((e) => e);
    expect(err).toBeInstanceOf(MenuSyncBusyError);
    expect(err).toMatchObject({ code: "MENU_SYNC_BUSY", statusCode: 409, branchId: BRANCH });
    expect(isMenuSyncBusyError(err)).toBe(true);
  });

  it("still allows a sync for a DIFFERENT branch while one is leased", async () => {
    await acquireMenuSyncLease(BRANCH);
    const other = await acquireMenuSyncLease("branch_two");
    expect(other.bypassed).toBe(false);
    expect(other.owner).toBeTruthy();
  });

  it("refuses when a live lease is already stored (seeded holder)", async () => {
    docs[leasePath] = {
      owner: "someone-else",
      claimedAtMs: Date.now(),
      ttlMs: MENU_SYNC_LEASE_TTL_MS,
      branchId: BRANCH,
    };
    await expect(acquireMenuSyncLease(BRANCH)).rejects.toBeInstanceOf(MenuSyncBusyError);
    // The holder's lease is untouched.
    expect(docs[leasePath].owner).toBe("someone-else");
  });

  it("takes over an EXPIRED lease left by a crashed run", async () => {
    const ttlMs = 5_000;
    docs[leasePath] = {
      owner: "crashed-run",
      claimedAtMs: Date.now() - ttlMs - 1_000,
      ttlMs,
      branchId: BRANCH,
    };
    const lease = await acquireMenuSyncLease(BRANCH, ttlMs);
    expect(lease.bypassed).toBe(false);
    expect(lease.owner).not.toBe("crashed-run");
    expect(docs[leasePath].owner).toBe(lease.owner);
  });

  it("fails CLOSED when the lease store faults (typed unavailable, not unguarded)", async () => {
    state.failTx = true;
    const err = await acquireMenuSyncLease(BRANCH).catch((e) => e);
    expect(err).toBeInstanceOf(MenuSyncLeaseUnavailableError);
    expect(err).toMatchObject({
      code: "MENU_SYNC_LEASE_UNAVAILABLE",
      statusCode: 503,
      branchId: BRANCH,
    });
    expect(isMenuSyncLeaseUnavailableError(err)).toBe(true);
    expect(isMenuSyncBusyError(err)).toBe(false);
    expect(docs[leasePath]).toBeUndefined();
  });

  it("marker-based predicates recognise plain {code} shapes and reject others", () => {
    expect(isMenuSyncBusyError({ code: "MENU_SYNC_BUSY" })).toBe(true);
    expect(isMenuSyncBusyError(new Error("boom"))).toBe(false);
    expect(isMenuSyncBusyError(null)).toBe(false);
    expect(isMenuSyncLeaseUnavailableError({ code: "MENU_SYNC_LEASE_UNAVAILABLE" })).toBe(true);
    expect(isMenuSyncLeaseUnavailableError(undefined)).toBe(false);
  });

  it("bypasses narrowly on a datastore without runTransaction (test doubles only)", async () => {
    const real = mockDb.runTransaction;
    delete mockDb.runTransaction;
    try {
      const lease = await acquireMenuSyncLease(BRANCH);
      expect(lease).toMatchObject({ bypassed: true, owner: "" });
      await expect(releaseMenuSyncLease(lease)).resolves.toBeUndefined();
    } finally {
      mockDb.runTransaction = real;
    }
    expect(docs[leasePath]).toBeUndefined();
  });
});

describe("releaseMenuSyncLease", () => {
  it("clears the lease for its owner and frees the branch for the next sync", async () => {
    const lease = await acquireMenuSyncLease(BRANCH);
    await releaseMenuSyncLease(lease);
    expect(docs[leasePath]).toBeUndefined();

    const next = await acquireMenuSyncLease(BRANCH);
    expect(next.owner).not.toBe(lease.owner);
  });

  it("never clears another owner's lease (slow finisher after a TTL takeover)", async () => {
    const first = await acquireMenuSyncLease(BRANCH);
    // Simulate the takeover: a later sync now owns the doc.
    docs[leasePath] = { ...docs[leasePath], owner: "takeover-owner" };
    await releaseMenuSyncLease(first);
    expect(docs[leasePath]).toMatchObject({ owner: "takeover-owner" });
  });

  it("is a no-op for null/bypassed leases and never throws on a store fault", async () => {
    await expect(releaseMenuSyncLease(null)).resolves.toBeUndefined();
    await expect(
      releaseMenuSyncLease({ branchId: BRANCH, owner: "", docId: menuSyncLeaseDocId(BRANCH), bypassed: true }),
    ).resolves.toBeUndefined();

    const lease = await acquireMenuSyncLease(BRANCH);
    state.failTx = true;
    await expect(releaseMenuSyncLease(lease)).resolves.toBeUndefined();
    // The unreleased lease simply expires by TTL.
    expect(docs[leasePath].owner).toBe(lease.owner);
  });
});
