import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * The Firestore rules scope a regional_manager by `admins/{uid}.branchIds`
 * (`regionalOrderRead`). Those branches must therefore describe the operator's
 * assigned cities, not whatever branch list a client sent. Provisioning used to
 * copy the client list straight through — the partner UI hardcoded
 * `['branch_surat_01']` and hid the branch picker — so the registry scope and
 * the assigned city disagreed and regional reads were denied or incomplete.
 *
 * These tests pin the server-side derivation: cityIds in, branchIds out,
 * claims + `admins` registry + `users` mirror in lockstep, and a fail-closed
 * refusal when the request names branches the cities cannot justify.
 */
const { mockDb, mockAuth, savedDocs, customClaimsRecord, revokedTokens, branchQueries, control } =
  vi.hoisted(() => {
    const savedDocs: Record<string, any> = {};
    const customClaimsRecord: Record<string, any> = {};
    const revokedTokens: string[] = [];
    /** Every `branches` query the resolver issued: field + the values asked for. */
    const branchQueries: Array<{ field: string; op: string; values: any[] }> = [];
    const control = { failBranchQuery: false };

    const pathOf = (colName: string, docId: string) => `${colName}/${docId}`;

    const docRef = (colName: string, docId: string) => ({
      id: docId,
      get: vi.fn(async () => {
        const path = pathOf(colName, docId);
        return {
          exists: savedDocs[path] !== undefined,
          data: () => savedDocs[path] || {},
        };
      }),
      set: vi.fn(async (data: any, options?: any) => {
        const path = pathOf(colName, docId);
        savedDocs[path] =
          options?.merge && savedDocs[path] ? { ...savedDocs[path], ...data } : data;
      }),
      create: vi.fn(async (data: any) => {
        const path = pathOf(colName, docId);
        if (savedDocs[path] !== undefined) {
          const err: any = new Error("6 ALREADY_EXISTS: Document already exists");
          err.code = 6;
          throw err;
        }
        savedDocs[path] = data;
      }),
      delete: vi.fn(async () => {
        delete savedDocs[pathOf(colName, docId)];
      }),
    });

    const mockDb = {
      collection: (colName: string) => ({
        doc: (docId: string) => docRef(colName, docId),
        // Only the shape `regionalScope` uses: where(field, "in", values).
        where: (field: string, op: string, value: any) => {
          const values = Array.isArray(value) ? value : [value];
          branchQueries.push({ field, op, values });
          return {
            get: vi.fn(async () => {
              if (control.failBranchQuery) {
                throw new Error("13 INTERNAL: Firestore read failed");
              }
              const prefix = `${colName}/`;
              const docs = Object.keys(savedDocs)
                .filter((path) => path.startsWith(prefix))
                .filter((path) => !path.slice(prefix.length).includes("/"))
                .filter((path) => {
                  const data = savedDocs[path] || {};
                  return op === "in"
                    ? values.includes(data[field])
                    : data[field] === values[0];
                })
                .map((path) => {
                  const id = path.slice(prefix.length);
                  return { id, data: () => savedDocs[path] };
                });
              return { docs, empty: docs.length === 0, size: docs.length };
            }),
          };
        },
      }),
    };

    const mockAuth = {
      setCustomUserClaims: vi.fn(async (uid: string, claims: any) => {
        customClaimsRecord[uid] = claims;
      }),
      revokeRefreshTokens: vi.fn(async (uid: string) => {
        revokedTokens.push(uid);
      }),
    };

    return { mockDb, mockAuth, savedDocs, customClaimsRecord, revokedTokens, branchQueries, control };
  });

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_SERVER_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
  };
  const firestoreFn: any = vi.fn(() => mockDb);
  firestoreFn.FieldValue = FieldValue;
  return {
    default: {
      firestore: firestoreFn,
      auth: vi.fn(() => mockAuth),
      messaging: vi.fn(() => ({})),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore: firestoreFn,
    auth: vi.fn(() => mockAuth),
    messaging: vi.fn(() => ({})),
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

import { setUserCustomClaims } from "../src/modules/auth/claimsManager";
import {
  branchIdsForCities,
  chunkValues,
  normalizeScopeIds,
  resolveRegionalManagerBranchIds,
  CITY_QUERY_CHUNK_SIZE,
  REGIONAL_BRANCH_SCOPE_CONTRADICTION,
  REGIONAL_BRANCH_SCOPE_UNAVAILABLE,
} from "../src/modules/auth/regionalScope";

const BRAND_CALLER: any = { uid: "brand_1", role: "brand_owner", isBrandAdmin: true };

/** Two Surat outlets, one Rajkot outlet, one branch with no city at all. */
function seedBranches() {
  savedDocs["branches/branch_surat_01"] = { name: "Surat Adajan", city: "Surat" };
  savedDocs["branches/branch_surat_02"] = { name: "Surat Vesu", city: "Surat" };
  savedDocs["branches/branch_rajkot_01"] = { name: "Rajkot Yagnik Road", city: "Rajkot" };
  savedDocs["branches/branch_nocity"] = { name: "Unmapped outlet" };
}

const SURAT_BRANCHES = ["branch_surat_01", "branch_surat_02"];

describe("regional_manager scope is derived server-side from cityIds", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    for (const key of Object.keys(customClaimsRecord)) delete customClaimsRecord[key];
    revokedTokens.length = 0;
    branchQueries.length = 0;
    control.failBranchQuery = false;
    seedBranches();
  });

  it("derives branchIds from the assigned cities and ignores a client-supplied list", async () => {
    const uid = "usr_rm_derive";
    const result = await setUserCustomClaims(
      {
        targetUid: uid,
        role: "regional_manager",
        // The stale partner UI default / a forged list: neither may survive.
        branchIds: ["branch_rajkot_01"],
        cityIds: ["Surat"],
      },
      BRAND_CALLER
    );

    expect(result.claims.branchIds).toEqual(SURAT_BRANCHES);
    // Claims, registry and profile mirror are the same list — the rules read
    // the registry, requireRole's fallback reads the registry, the client reads
    // the token, and they must never disagree again.
    expect(customClaimsRecord[uid].branchIds).toEqual(SURAT_BRANCHES);
    expect(savedDocs[`admins/${uid}`].branchIds).toEqual(SURAT_BRANCHES);
    expect(savedDocs[`users/${uid}`].branchIds).toEqual(SURAT_BRANCHES);
    expect(savedDocs[`admins/${uid}`].cityIds).toEqual(["Surat"]);
    // Exactly one lookup, on the city field.
    expect(branchQueries).toHaveLength(1);
    expect(branchQueries[0]).toMatchObject({ field: "city", op: "in", values: ["Surat"] });
  });

  it("unions several cities and excludes every other branch", async () => {
    const uid = "usr_rm_multi";
    const result = await setUserCustomClaims(
      { targetUid: uid, role: "regional_manager", branchIds: [], cityIds: ["Surat", "Rajkot"] },
      BRAND_CALLER
    );

    expect(result.claims.branchIds).toEqual([
      "branch_rajkot_01",
      "branch_surat_01",
      "branch_surat_02",
    ]);
    // branch_nocity is in no assigned city and must stay out of the scope.
    expect(result.claims.branchIds).not.toContain("branch_nocity");
  });

  it("fails closed to [] when no city is assigned", async () => {
    const uid = "usr_rm_nocity";
    const result = await setUserCustomClaims(
      { targetUid: uid, role: "regional_manager", branchIds: [], cityIds: [] },
      BRAND_CALLER
    );

    expect(result.claims.branchIds).toEqual([]);
    expect(savedDocs[`admins/${uid}`].branchIds).toEqual([]);
    expect(savedDocs[`users/${uid}`].branchIds).toEqual([]);
    expect(branchQueries).toHaveLength(0);
  });

  it("fails closed to [] when the assigned cities hold no branch", async () => {
    const uid = "usr_rm_unknown_city";
    const result = await setUserCustomClaims(
      { targetUid: uid, role: "regional_manager", branchIds: [], cityIds: ["Atlantis"] },
      BRAND_CALLER
    );

    expect(result.claims.branchIds).toEqual([]);
    expect(savedDocs[`admins/${uid}`].branchIds).toEqual([]);
  });

  // The bug scenario itself: a client that believes in a branch list while the
  // cities justify none. Silently provisioning `[]` would look like success and
  // leave a manager who can read nothing; the request is refused instead, and
  // NOTHING is minted.
  it("refuses branches named for cities that map to no branch (400, nothing minted)", async () => {
    const uid = "usr_rm_contradiction";

    await expect(
      setUserCustomClaims(
        { targetUid: uid, role: "regional_manager", branchIds: ["branch_surat_01"], cityIds: [] },
        BRAND_CALLER
      )
    ).rejects.toMatchObject({
      statusCode: 400,
      code: REGIONAL_BRANCH_SCOPE_CONTRADICTION,
    });

    expect(mockAuth.setCustomUserClaims).not.toHaveBeenCalled();
    expect(customClaimsRecord[uid]).toBeUndefined();
    expect(savedDocs[`users/${uid}`]).toBeUndefined();
    expect(savedDocs[`admins/${uid}`]).toBeUndefined();
  });

  it("refuses branches named for an unknown city", async () => {
    await expect(
      setUserCustomClaims(
        {
          targetUid: "usr_rm_contradiction_2",
          role: "regional_manager",
          branchIds: ["branch_surat_01"],
          cityIds: ["Atlantis"],
        },
        BRAND_CALLER
      )
    ).rejects.toMatchObject({ statusCode: 400, code: REGIONAL_BRANCH_SCOPE_CONTRADICTION });
  });

  it("chunks city lists at ten values per query", async () => {
    const cities = Array.from({ length: 12 }, (_, index) => `City${String(index + 1).padStart(2, "0")}`);
    savedDocs["branches/branch_city01"] = { city: "City01" };
    savedDocs["branches/branch_city12"] = { city: "City12" };

    const branchIds = await resolveRegionalManagerBranchIds({ cityIds: cities });

    expect(branchIds).toEqual(["branch_city01", "branch_city12"]);
    expect(CITY_QUERY_CHUNK_SIZE).toBe(10);
    expect(branchQueries).toHaveLength(2);
    for (const query of branchQueries) expect(query.values.length).toBeLessThanOrEqual(10);
  });

  // A Firestore failure must never be reported as "this manager has no
  // branches": that silently strips access and looks like a successful edit.
  it("keeps a scope read failure a 503 and writes no claims", async () => {
    control.failBranchQuery = true;
    const uid = "usr_rm_read_fail";

    await expect(
      setUserCustomClaims(
        { targetUid: uid, role: "regional_manager", branchIds: [], cityIds: ["Surat"] },
        BRAND_CALLER
      )
    ).rejects.toMatchObject({
      statusCode: 503,
      code: REGIONAL_BRANCH_SCOPE_UNAVAILABLE,
    });

    expect(mockAuth.setCustomUserClaims).not.toHaveBeenCalled();
    expect(savedDocs[`admins/${uid}`]).toBeUndefined();
    expect(savedDocs[`users/${uid}`]).toBeUndefined();
  });

  it("re-derives from the stored cities when a role edit omits them", async () => {
    const uid = "usr_rm_stored_scope";
    savedDocs[`users/${uid}`] = {
      role: "regional_manager",
      branchIds: ["branch_surat_01"], // stale/partial registry-style list
      cityIds: ["Surat", "Rajkot"],
    };

    const result = await setUserCustomClaims(
      { targetUid: uid, role: "regional_manager", branchIds: ["branch_surat_01"] },
      BRAND_CALLER
    );

    expect(result.claims.cityIds).toEqual(["Surat", "Rajkot"]);
    expect(result.claims.branchIds).toEqual([
      "branch_rajkot_01",
      "branch_surat_01",
      "branch_surat_02",
    ]);
    expect(savedDocs[`admins/${uid}`].branchIds).toEqual(result.claims.branchIds);
  });

  it("still clears the scope with explicit empty arrays", async () => {
    const uid = "usr_rm_clear";
    savedDocs[`admins/${uid}`] = {
      role: "regional_manager",
      branchIds: ["branch_surat_01"],
      cityIds: ["Surat"],
    };

    const result = await setUserCustomClaims(
      { targetUid: uid, role: "regional_manager", branchIds: [], cityIds: [] },
      BRAND_CALLER
    );

    expect(result.claims.branchIds).toEqual([]);
    expect(result.claims.cityIds).toEqual([]);
    expect(savedDocs[`admins/${uid}`].branchIds).toEqual([]);
  });

  // Non-regional roles keep their shipped semantics: an explicit list is the
  // scope (a branch_owner of one outlet), and no branch lookup is issued.
  it("leaves branch_owner / branch_staff / support scopes untouched", async () => {
    const branchOwner = await setUserCustomClaims(
      {
        targetUid: "usr_bo_1",
        role: "branch_owner",
        branchIds: ["branch_surat_01"],
        cityIds: ["Surat"],
      },
      BRAND_CALLER
    );
    expect(branchOwner.claims.branchIds).toEqual(["branch_surat_01"]);

    const branchStaff = await setUserCustomClaims(
      { targetUid: "usr_bs_1", role: "branch_staff", branchIds: ["branch_rajkot_01"] },
      BRAND_CALLER
    );
    expect(branchStaff.claims.branchIds).toEqual(["branch_rajkot_01"]);

    const support = await setUserCustomClaims(
      { targetUid: "usr_sup_1", role: "support", branchIds: [], cityIds: ["Surat"] },
      BRAND_CALLER
    );
    expect(support.claims.branchIds).toEqual([]);
    expect(branchQueries).toHaveLength(0);
  });
});

describe("regionalScope pure helpers", () => {
  it("normalizes ids: trims, drops blanks, de-duplicates, keeps order", () => {
    expect(normalizeScopeIds([" Surat ", "", "Surat", null, "Rajkot"])).toEqual([
      "Surat",
      "Rajkot",
    ]);
    expect(normalizeScopeIds(undefined)).toEqual([]);
  });

  it("chunks without losing or duplicating values", () => {
    expect(chunkValues([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunkValues([], 10)).toEqual([]);
    expect(() => chunkValues([1], 0)).toThrow(/positive chunk size/);
  });

  it("selects branch ids by exact, trimmed city and sorts the result", () => {
    const rows = [
      { id: "b2", city: " Surat " },
      { id: "b1", city: "Surat" },
      { id: "b3", city: "Rajkot" },
      { id: "b4" },
      { id: "b5", city: "surat" },
    ];
    expect(branchIdsForCities(rows, ["Surat"])).toEqual(["b1", "b2"]);
    expect(branchIdsForCities(rows, [])).toEqual([]);
  });
});
