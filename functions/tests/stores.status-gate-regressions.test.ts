import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Regressions for the store gate in `storeStatus.ts`:
 *
 *  1. POS reopen — a Petpooja-sourced `storeStatusOverride` is a POS-owned
 *     marker, not a staff close. `staffCloseOverrideInForce` must not report
 *     it as staff-closed, or the Petpooja handler refuses its own reopen
 *     forever. (The POS close still shut the gate via `isOpen: false`.)
 *  2. Deleted branch — `setStaffStoreStatus` re-reads the branch inside its
 *     transaction; if the branch was deleted since resolution the call must
 *     fail closed instead of resurrecting a partial branch document via the
 *     merge write (the same fail-closed rule as a deleted storefront).
 */

const { mockDb, savedDocs, writeLog, setMockDoc, failPrivateQuery } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const writeLog: string[] = [];
  const failPrivateQuery = { value: false };

  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: vi.fn(async () => {
        if (failPrivateQuery.value && col === "admin_stores_private") {
          throw new Error("private unavailable");
        }
        return {
        exists: Object.prototype.hasOwnProperty.call(savedDocs, path),
        data: () =>
          savedDocs[path] ? JSON.parse(JSON.stringify(savedDocs[path])) : undefined,
        ref: docRef(col, id),
        };
      }),
      set: vi.fn(async (data: any, opts?: any) => {
        writeLog.push(`set ${path}`);
        savedDocs[path] =
          opts?.merge && savedDocs[path] ? { ...savedDocs[path], ...data } : { ...data };
      }),
      update: vi.fn(async (data: any) => {
        writeLog.push(`update ${path}`);
        savedDocs[path] = { ...(savedDocs[path] ?? {}), ...data };
      }),
    };
  };

  const mockDb: any = {
    collection: (col: string) => ({
      doc: (id: string) => docRef(col, id),
      where: (field: string, _op: string, val: any) => ({
        limit: () => ({
          get: async () => {
            if (failPrivateQuery.value && col === "admin_stores_private") {
              throw new Error("private unavailable");
            }
            const matched = Object.entries(savedDocs)
              .filter(([p]) => p.startsWith(`${col}/`))
              .map(([p, data]) => ({
                id: p.slice(col.length + 1),
                ref: docRef(col, p.slice(col.length + 1)),
                exists: true,
                data: () => JSON.parse(JSON.stringify(data)),
              }))
              .filter((d) => d.data()[field] === val);
            return { docs: matched, empty: matched.length === 0 };
          },
        }),
      }),
    }),
    runTransaction: vi.fn(async (fn: any) =>
      fn({
        get: async (ref: any) => ref.get(),
        set: async (ref: any, data: any, opts?: any) => ref.set(data, opts),
        update: async (ref: any, data: any) => ref.update(data),
      })
    ),
  };

  const setMockDoc = (path: string, data: Record<string, any>) => {
    savedDocs[path] = JSON.parse(JSON.stringify(data));
  };

  return { mockDb, savedDocs, writeLog, setMockDoc, failPrivateQuery };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
    delete: () => "MOCK_DELETE",
  };
  const firestoreFn: any = vi.fn(() => mockDb);
  firestoreFn.FieldValue = FieldValue;
  return {
    default: {
      firestore: firestoreFn,
      auth: vi.fn(() => ({})),
      messaging: vi.fn(() => ({})),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore: firestoreFn,
    auth: vi.fn(() => ({})),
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

import {
  resolveStorefrontForBranch,
  setStaffStoreStatus,
  staffCloseOverrideInForce,
  storefrontStillLinkedToBranchOrRest,
} from "../src/modules/stores/storeStatus";
import { isStorefrontOpen } from "../src/modules/payments/outletStatus";

const REST = "res_regression";
const BRANCH = "branch_regression";
const STORE = "store_regression";

const brandCaller: any = {
  uid: "uid_brand",
  role: "brand_owner",
  isBrandAdmin: true,
  branchIds: [] as string[],
};

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  writeLog.length = 0;
  failPrivateQuery.value = false;
  setMockDoc(`branches/${BRANCH}`, {
    id: BRANCH,
    name: "Regression Outlet",
    petpoojaStoreId: REST,
    active: true,
    acceptingOrdersStatus: "open",
  });
  setMockDoc(`stores/${STORE}`, {
    id: STORE,
    name: "Regression Outlet",
    partnerBranchId: BRANCH,
    petpoojaRestId: REST,
    isOpen: true,
  });
});

describe("staffCloseOverrideInForce — POS-owned markers are not staff closes", () => {
  it("a petpooja-sourced marker on the storefront does not block a POS reopen", () => {
    expect(
      staffCloseOverrideInForce(
        { storeStatusOverride: true, storeStatusSource: "petpooja", isOpen: false },
        { acceptingOrdersStatus: "closed", storeStatusSource: "petpooja" }
      )
    ).toBe(false);
  });

  it("a petpooja marker on the branch alone is likewise POS-owned", () => {
    expect(
      staffCloseOverrideInForce({}, { storeStatusOverride: true, storeStatusSource: "petpooja" })
    ).toBe(false);
  });

  it("a genuine staff marker still blocks, on either document", () => {
    expect(
      staffCloseOverrideInForce(
        { storeStatusOverride: true, storeStatusSource: "manual" },
        { storeStatusSource: "petpooja" }
      )
    ).toBe(true);
    expect(
      staffCloseOverrideInForce(
        { storeStatusOverride: true, storeStatusSource: "petpooja" },
        { storeStatusOverride: true, storeStatusSource: "manual" }
      )
    ).toBe(true);
  });

  it("a marker with no recorded source stays staff (fail closed for legacy stamps)", () => {
    expect(staffCloseOverrideInForce({ storeStatusOverride: true }, null)).toBe(true);
  });

  it("no marker anywhere is not a staff close", () => {
    expect(staffCloseOverrideInForce({ storeStatusOverride: false }, {})).toBe(false);
    expect(staffCloseOverrideInForce(null, undefined)).toBe(false);
  });
});

describe("setStaffStoreStatus — a deleted branch is not resurrected", () => {
  it("fails closed and writes nothing when the branch was deleted after resolution", async () => {
    const original = mockDb.runTransaction;
    mockDb.runTransaction = vi.fn(async (fn: any) => {
      delete savedDocs[`branches/${BRANCH}`];
      return original(fn);
    });
    writeLog.length = 0;
    try {
      await expect(
        setStaffStoreStatus({ branchId: BRANCH, status: "closed", caller: brandCaller })
      ).rejects.toThrow(/branch no longer exists/);
    } finally {
      mockDb.runTransaction = original;
    }
    expect(savedDocs[`branches/${BRANCH}`]).toBeUndefined();
    expect(savedDocs[`stores/${STORE}`].isOpen).toBe(true);
    expect(writeLog).toEqual([]);
  });

  it("control: a staff close on a live branch still lands gate + override", async () => {
    await setStaffStoreStatus({ branchId: BRANCH, status: "closed", caller: brandCaller });
    expect(savedDocs[`stores/${STORE}`]).toMatchObject({
      isOpen: false,
      storeStatusOverride: true,
      storeStatusSource: "manual",
    });
    expect(savedDocs[`branches/${BRANCH}`]).toMatchObject({
      acceptingOrdersStatus: "closed",
      storeStatusOverride: true,
    });
  });
});

describe("setStaffStoreStatus — strict mode suppresses the legacy branches field (#2)", () => {
  it("refuses when only the legacy branches petpoojaStoreId links the storefront", async () => {
    // Storefront linked ONLY by its outlet code (no partnerBranchId), and
    // the branch carries ONLY the legacy field — no branch_secrets doc.
    // Non-strict, the loader's alerted legacy read resolves REST; strict
    // mode suppresses it, so resolution finds no storefront and refuses
    // without writing anything.
    savedDocs[`stores/${STORE}`] = { id: STORE, name: "Regression Outlet", petpoojaRestId: REST, isOpen: true };
    writeLog.length = 0;

    vi.stubEnv("BRANCH_SECRETS_STRICT", "true");
    try {
      await expect(
        setStaffStoreStatus({ branchId: BRANCH, status: "closed", caller: brandCaller })
      ).rejects.toThrow(/not linked to a storefront/);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(savedDocs[`stores/${STORE}`].isOpen).toBe(true);
    expect(writeLog).toEqual([]);

    // Control (non-strict): the loader legacy read resolves the same
    // fixture and the staff close lands.
    await setStaffStoreStatus({ branchId: BRANCH, status: "closed", caller: brandCaller });
    expect(savedDocs[`stores/${STORE}`]).toMatchObject({
      isOpen: false,
      storeStatusOverride: true,
    });
  });
});

describe("resolveStorefrontForBranch — private hits are validated, public claimants unioned (#15)", () => {
  it("a stale private copy does not flip the old branch after a public relink", async () => {
    // The store was relinked (fresh public doc); the private copy still says
    // the OLD branch/rest. Resolving the old pair must not find it.
    savedDocs[`admin_stores_private/${STORE}`] = {
      partnerBranchId: BRANCH,
      petpoojaRestId: REST,
    };
    savedDocs[`stores/${STORE}`] = {
      id: STORE,
      name: "Relinked Outlet",
      partnerBranchId: "branch_new",
      petpoojaRestId: "rest_new",
      isOpen: true,
    };

    await expect(resolveStorefrontForBranch(BRANCH, REST)).resolves.toEqual({
      match: null,
      ambiguous: false,
    });
    await expect(
      resolveStorefrontForBranch("branch_new", "rest_new")
    ).resolves.toMatchObject({ ambiguous: false, match: { storeId: STORE } });
  });

  it("a private hit plus a second public claimant is ambiguous, never guessed", async () => {
    savedDocs[`admin_stores_private/${STORE}`] = {
      partnerBranchId: BRANCH,
      petpoojaRestId: REST,
    };
    savedDocs[`stores/store_other`] = {
      id: "store_other",
      partnerBranchId: BRANCH,
      petpoojaRestId: "rest_other",
      isOpen: true,
    };

    await expect(resolveStorefrontForBranch(BRANCH, REST)).resolves.toEqual({
      match: null,
      ambiguous: true,
    });
  });

  it("an explicit public clear kills the private claim via that field", async () => {
    savedDocs[`admin_stores_private/${STORE}`] = {
      partnerBranchId: BRANCH,
      petpoojaRestId: REST,
    };
    savedDocs[`stores/${STORE}`] = {
      id: STORE,
      name: "Unlinked Outlet",
      partnerBranchId: "",
      petpoojaRestId: "",
      isOpen: true,
    };

    await expect(resolveStorefrontForBranch(BRANCH, REST)).resolves.toEqual({
      match: null,
      ambiguous: false,
    });
  });
});

describe("resolveStorefrontForBranch — cross-collection ambiguity, explicit clear, private failures", () => {
  it("two distinct claimants split across stores/admin_stores is ambiguous, never first-found", async () => {
    // The default fixture's `stores/${STORE}` claims the branch; a DIFFERENT
    // id claiming it in `admin_stores` must not be hidden behind the first
    // collection's valid match.
    setMockDoc("admin_stores/store_admin_claimant", {
      id: "store_admin_claimant",
      partnerBranchId: BRANCH,
      petpoojaRestId: REST,
      isOpen: true,
    });
    await expect(resolveStorefrontForBranch(BRANCH, REST)).resolves.toEqual({
      match: null,
      ambiguous: true,
    });
  });

  it("the same store id mirrored in both collections dedupes (stores copy wins)", async () => {
    setMockDoc(`admin_stores/${STORE}`, {
      id: STORE,
      partnerBranchId: BRANCH,
      petpoojaRestId: REST,
      isOpen: false,
    });
    const resolved = await resolveStorefrontForBranch(BRANCH, REST);
    expect(resolved.ambiguous).toBe(false);
    expect(resolved.match?.storeId).toBe(STORE);
    expect(resolved.match?.collection).toBe("stores");
  });

  it("an invalid `stores` copy suppresses the same-id `admin_stores` mirror (stores precedence)", async () => {
    // `stores` is what customers read; its explicit clear must not be
    // resurrected by a still-valid mirror in `admin_stores` for the same id.
    savedDocs[`stores/${STORE}`] = {
      id: STORE,
      partnerBranchId: "",
      petpoojaRestId: REST,
      isOpen: true,
    };
    setMockDoc(`admin_stores/${STORE}`, {
      id: STORE,
      partnerBranchId: BRANCH,
      petpoojaRestId: REST,
      isOpen: true,
    });
    await expect(resolveStorefrontForBranch(BRANCH, REST)).resolves.toEqual({
      match: null,
      ambiguous: false,
    });
  });

  it("an explicit public branch clear kills the candidate even when the rest still matches", async () => {
    savedDocs[`admin_stores_private/${STORE}`] = {
      partnerBranchId: BRANCH,
      petpoojaRestId: REST,
    };
    for (const cleared of ["", null]) {
      savedDocs[`stores/${STORE}`] = {
        id: STORE,
        name: "Cleared Outlet",
        partnerBranchId: cleared,
        petpoojaRestId: REST,
        isOpen: true,
      };
      await expect(resolveStorefrontForBranch(BRANCH, REST)).resolves.toEqual({
        match: null,
        ambiguous: false,
      });
      await expect(
        storefrontStillLinkedToBranchOrRest(
          STORE,
          savedDocs[`stores/${STORE}`],
          BRANCH,
          REST
        )
      ).resolves.toBe(false);
    }
  });

  it("a private-collection failure propagates instead of hiding claims", async () => {
    failPrivateQuery.value = true;
    await expect(resolveStorefrontForBranch(BRANCH, REST)).rejects.toThrow(
      /Private outlet lookup failed/
    );
    await expect(
      storefrontStillLinkedToBranchOrRest(STORE, savedDocs[`stores/${STORE}`], BRANCH, REST)
    ).rejects.toThrow(/Private outlet lookup failed/);
  });
});

describe("setStaffStoreStatus — a relink mid-transaction is refused (#15)", () => {
  it("fails closed and writes nothing when the storefront is relinked after resolution", async () => {
    const original = mockDb.runTransaction;
    mockDb.runTransaction = vi.fn(async (fn: any) => {
      savedDocs[`stores/${STORE}`] = {
        ...savedDocs[`stores/${STORE}`],
        partnerBranchId: "branch_somewhere_else",
      };
      return original(fn);
    });
    writeLog.length = 0;
    try {
      await expect(
        setStaffStoreStatus({ branchId: BRANCH, status: "closed", caller: brandCaller })
      ).rejects.toThrow(/no longer linked/);
    } finally {
      mockDb.runTransaction = original;
    }
    expect(savedDocs[`stores/${STORE}`].isOpen).toBe(true);
    expect(writeLog).toEqual([]);
  });
});

describe("isStorefrontOpen — legacy POS-sourced markers are not staff closes (#15)", () => {
  it("a petpooja-sourced marker does not hold a reopened outlet closed", () => {
    expect(
      isStorefrontOpen({
        isOpen: true,
        storeStatusOverride: true,
        storeStatusSource: "petpooja",
      })
    ).toBe(true);
  });

  it("staff-sourced and unsourced markers still close the gate", () => {
    expect(
      isStorefrontOpen({
        isOpen: true,
        storeStatusOverride: true,
        storeStatusSource: "manual",
      })
    ).toBe(false);
    expect(isStorefrontOpen({ isOpen: true, storeStatusOverride: true })).toBe(false);
  });
});
