import { describe, it, expect } from "vitest";

/**
 * Repair script for regional_manager scope written before branches were derived
 * from cities. These tests pin the three things a reviewer must be able to
 * trust before it is pointed at staging:
 *
 * - PLAN never writes anything (it must be safe to run first);
 * - the plan compares the stored registry list with the branches of the
 *   assigned cities, and a city set that maps to no branch is reported as an
 *   empty (fail-closed) scope;
 * - APPLY rewrites exactly the drifted rows — and the Auth claims WITHOUT
 *   dropping the claim's other fields.
 *
 * The output is aggregate only: no uid ever appears in the report.
 */
import {
  branchIdsForCities,
  chunkValues,
  claimsMatchDerivedScope,
  normalizeCityIds,
  planRegionalBranchScope,
  runRegionalBackfill,
  resolveRuntimeConfig,
  summarizeRegionalBranchScopePlans,
} from "../scripts/backfill-regional-branch-ids.mjs";

/** In-memory Firestore/Auth double: paginated scans, doc sets, claim reads. */
function makeEnv({ docs = {}, claimsByUid = {} } = {}) {
  const store = { ...docs };
  const writes = [];
  const claimsWrites = [];
  const claims = { ...claimsByUid };

  const docRef = (colName, docId) => ({
    id: docId,
    set: async (data, options) => {
      writes.push({ path: `${colName}/${docId}`, data, options });
      const path = `${colName}/${docId}`;
      store[path] = options?.merge && store[path] ? { ...store[path], ...data } : { ...data };
    },
  });

  const collection = (colName) => {
    const query = {
      orderBy: () => query,
      limit: () => query,
      startAfter: () => query,
      doc: (docId) => docRef(colName, docId),
      get: async () => {
        const prefix = `${colName}/`;
        const docs = Object.keys(store)
          .filter((path) => path.startsWith(prefix))
          .filter((path) => !path.slice(prefix.length).includes("/"))
          .map((path) => ({ id: path.slice(prefix.length), data: () => store[path] }));
        return { docs };
      },
    };
    return query;
  };

  const db = { collection };
  const admin = {
    firestore: {
      FieldPath: { documentId: () => "__name__" },
      FieldValue: { serverTimestamp: () => "SERVER_TS" },
    },
    auth: () => ({
      getUser: async (uid) => {
        if (!(uid in claims)) {
          const err = new Error("no such user");
          err.code = "auth/user-not-found";
          throw err;
        }
        return { uid, customClaims: claims[uid] };
      },
      setCustomUserClaims: async (uid, next) => {
        claimsWrites.push({ uid, claims: next });
        claims[uid] = next;
      },
    }),
  };

  return { db, admin, store, writes, claimsWrites, claims };
}

const silent = () => {};

function seedTwoManagers() {
  return {
    "branches/branch_surat_01": { name: "Surat Adajan", city: "Surat" },
    "branches/branch_surat_02": { name: "Surat Vesu", city: "Surat" },
    "branches/branch_rajkot_01": { name: "Rajkot", city: "Rajkot" },
    // In scope because its city is assigned, but the stored list omitted it.
    "admins/uid_rm_stale": {
      role: "regional_manager",
      branchIds: ["branch_surat_01"],
      cityIds: ["Surat"],
    },
    // Already correct.
    "admins/uid_rm_ok": {
      role: "regional_manager",
      branchIds: ["branch_surat_01", "branch_surat_02"],
      cityIds: ["Surat"],
    },
    // Not this script's business.
    "admins/uid_brand": { role: "brand_owner", branchIds: [], cityIds: [] },
  };
}

describe("backfill-regional-branch-ids: pure planning", () => {
  it("normalizes city ids like the server resolver does", () => {
    expect(normalizeCityIds([" Surat ", "", "Surat", null, "Rajkot"])).toEqual([
      "Surat",
      "Rajkot",
    ]);
    expect(normalizeCityIds(undefined)).toEqual([]);
  });

  it("chunks at ten per query", () => {
    expect(chunkValues(Array.from({ length: 12 }, (_, i) => i), 10).map((c) => c.length)).toEqual([
      10, 2,
    ]);
  });

  it("maps cities to sorted, de-duplicated branch ids", () => {
    const rows = [
      { id: "b2", city: "Surat" },
      { id: "b1", city: " Surat " },
      { id: "b3", city: "Rajkot" },
      { id: "b4" },
    ];
    expect(branchIdsForCities(rows, ["Surat"])).toEqual(["b1", "b2"]);
    expect(branchIdsForCities(rows, [])).toEqual([]);
  });

  it("marks a stored scope as a mismatch and names the missing/extra links", () => {
    const plan = planRegionalBranchScope({
      index: 1,
      admin: { branchIds: ["branch_surat_01", "branch_left_city"], cityIds: ["Surat"] },
      branchRows: [
        { id: "branch_surat_01", city: "Surat" },
        { id: "branch_surat_02", city: "Surat" },
      ],
    });
    expect(plan.matches).toBe(false);
    expect(plan.expectedBranchIds).toEqual(["branch_surat_01", "branch_surat_02"]);
    expect(plan.toAdd).toEqual(["branch_surat_02"]);
    expect(plan.toRemove).toEqual(["branch_left_city"]);
  });

  it("treats a city set with no branch as an empty (fail-closed) scope", () => {
    const plan = planRegionalBranchScope({
      index: 1,
      admin: { branchIds: ["branch_surat_01"], cityIds: ["Atlantis"] },
      branchRows: [{ id: "branch_surat_01", city: "Surat" }],
    });
    expect(plan.expectedBranchIds).toEqual([]);
    expect(plan.toRemove).toEqual(["branch_surat_01"]);
  });

  it("rolls plans into aggregate counts", () => {
    const plans = [
      planRegionalBranchScope({
        index: 1,
        admin: { branchIds: ["b1"], cityIds: ["Surat"] },
        branchRows: [{ id: "b1", city: "Surat" }],
      }),
      planRegionalBranchScope({
        index: 2,
        admin: { branchIds: [], cityIds: ["Surat"] },
        branchRows: [{ id: "b1", city: "Surat" }],
      }),
      planRegionalBranchScope({
        index: 3,
        admin: { branchIds: ["b9"], cityIds: [] },
        branchRows: [],
      }),
    ];
    expect(summarizeRegionalBranchScopePlans(plans)).toEqual({
      regionalManagers: 3,
      withCityIds: 2,
      withoutCityIds: 1,
      inSync: 1,
      mismatched: 2,
      toAddBranchLinks: 1,
      toRemoveBranchLinks: 1,
    });
  });

  it("compares claim lists order-independently", () => {
    expect(claimsMatchDerivedScope({ branchIds: ["b2", "b1"] }, ["b1", "b2"])).toBe(true);
    expect(claimsMatchDerivedScope({ branchIds: ["b1"] }, ["b1", "b2"])).toBe(false);
    expect(claimsMatchDerivedScope({}, [])).toBe(true);
    expect(claimsMatchDerivedScope(undefined, ["b1"])).toBe(false);
  });
});

describe("backfill-regional-branch-ids: runtime guards", () => {
  it("refuses a live run with no project", () => {
    expect(() => resolveRuntimeConfig({ project: "", apply: false })).toThrow(/no project resolved/);
  });

  it("defaults the project only for an emulator run", () => {
    expect(
      resolveRuntimeConfig({ project: "", apply: false, emulatorHost: "127.0.0.1:8080" })
    ).toMatchObject({ resolvedProject: "demo-test", usingEmulator: true });
  });

  it("refuses --apply on burgonomics-prod without the explicit acknowledgement", () => {
    expect(() =>
      resolveRuntimeConfig({ project: "burgonomics-prod", apply: true, prodAck: false })
    ).toThrow(/i-know-this-is-prod/);
    expect(
      resolveRuntimeConfig({ project: "burgonomics-prod", apply: true, prodAck: true })
    ).toMatchObject({ resolvedProject: "burgonomics-prod" });
  });
});

describe("backfill-regional-branch-ids: plan and apply runs", () => {
  it("PLAN writes nothing and reports the drift as aggregates", async () => {
    const env = makeEnv({
      docs: seedTwoManagers(),
      claimsByUid: {
        uid_rm_stale: { role: "regional_manager", branchIds: ["branch_surat_01"], cityIds: ["Surat"] },
        uid_rm_ok: {
          role: "regional_manager",
          branchIds: ["branch_surat_01", "branch_surat_02"],
          cityIds: ["Surat"],
        },
      },
    });

    const report = await runRegionalBackfill({
      db: env.db,
      admin: env.admin,
      project: "staging",
      apply: false,
      log: silent,
    });

    expect(env.writes).toHaveLength(0);
    expect(env.claimsWrites).toHaveLength(0);
    expect(report).toMatchObject({
      mode: "plan",
      project: "staging",
      adminsScanned: 3,
      regionalManagers: 2, // the brand_owner row is not selected
      withCityIds: 2,
      withoutCityIds: 0,
      inSync: 1,
      mismatched: 1,
      toAddBranchLinks: 1,
      toRemoveBranchLinks: 0,
      claimsChecked: 2,
      claimsMismatched: 1,
      claimsUnreadable: 0,
      adminsWritten: 0,
      claimsWritten: 0,
    });
  });

  it("APPLY rewrites only the drifted registry row and keeps the other claim fields", async () => {
    const env = makeEnv({
      docs: seedTwoManagers(),
      claimsByUid: {
        uid_rm_stale: {
          role: "regional_manager",
          branchIds: ["branch_surat_01"],
          cityIds: ["Surat"],
          isStaff: true,
          isBrandAdmin: false,
        },
        uid_rm_ok: {
          role: "regional_manager",
          branchIds: ["branch_surat_02", "branch_surat_01"],
          cityIds: ["Surat"],
          isStaff: true,
          isBrandAdmin: false,
        },
      },
    });

    const report = await runRegionalBackfill({
      db: env.db,
      admin: env.admin,
      project: "staging",
      apply: true,
      log: silent,
    });

    expect(report).toMatchObject({
      mode: "apply",
      adminsWritten: 1,
      claimsWritten: 1,
      failed: 0,
    });
    // Only the stale manager's registry doc was touched.
    expect(env.writes.map((write) => write.path)).toEqual(["admins/uid_rm_stale"]);
    expect(env.store["admins/uid_rm_stale"].branchIds).toEqual([
      "branch_surat_01",
      "branch_surat_02",
    ]);
    // The in-sync manager is untouched in both documents.
    expect(env.store["admins/uid_rm_ok"].branchIds).toEqual([
      "branch_surat_01",
      "branch_surat_02",
    ]);
    expect(env.claimsWrites.map((write) => write.uid)).toEqual(["uid_rm_stale"]);
    // Claims keep role/cityIds/isStaff: only branchIds is corrected.
    expect(env.claims.uid_rm_stale).toMatchObject({
      role: "regional_manager",
      cityIds: ["Surat"],
      isStaff: true,
      isBrandAdmin: false,
      branchIds: ["branch_surat_01", "branch_surat_02"],
    });
  });

  it("APPLY fails closed to [] for a manager whose cities hold no branch", async () => {
    const env = makeEnv({
      docs: {
        "branches/branch_surat_01": { city: "Surat" },
        "admins/uid_rm_empty": {
          role: "regional_manager",
          branchIds: ["branch_surat_01"],
          cityIds: ["Atlantis"],
        },
      },
      claimsByUid: {
        uid_rm_empty: { role: "regional_manager", branchIds: ["branch_surat_01"], cityIds: ["Atlantis"] },
      },
    });

    await runRegionalBackfill({ db: env.db, admin: env.admin, project: "staging", apply: true, log: silent });

    expect(env.store["admins/uid_rm_empty"].branchIds).toEqual([]);
    expect(env.claims.uid_rm_empty.branchIds).toEqual([]);
  });

  it("counts an unreadable Auth user instead of guessing its claims", async () => {
    const env = makeEnv({
      docs: {
        "branches/branch_surat_01": { city: "Surat" },
        "admins/uid_rm_noauth": { role: "regional_manager", branchIds: [], cityIds: ["Surat"] },
      },
      claimsByUid: {}, // no Auth record at all
    });

    const report = await runRegionalBackfill({
      db: env.db,
      admin: env.admin,
      project: "staging",
      apply: false,
      log: silent,
    });

    expect(report).toMatchObject({ claimsChecked: 0, claimsUnreadable: 1, claimsMismatched: 0 });
    expect(env.writes).toHaveLength(0);
  });

  it("refuses an apply that would skip the claims write", async () => {
    const env = makeEnv({ docs: seedTwoManagers() });
    await expect(
      runRegionalBackfill({
        db: env.db,
        admin: env.admin,
        project: "staging",
        apply: true,
        claims: false,
        log: silent,
      })
    ).rejects.toThrow(/drop --no-claims/);
    expect(env.writes).toHaveLength(0);
  });
});
