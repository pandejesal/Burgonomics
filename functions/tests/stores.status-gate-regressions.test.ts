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

const { mockDb, savedDocs, writeLog, setMockDoc } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const writeLog: string[] = [];

  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: vi.fn(async () => ({
        exists: Object.prototype.hasOwnProperty.call(savedDocs, path),
        data: () =>
          savedDocs[path] ? JSON.parse(JSON.stringify(savedDocs[path])) : undefined,
        ref: docRef(col, id),
      })),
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

  return { mockDb, savedDocs, writeLog, setMockDoc };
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
  setStaffStoreStatus,
  staffCloseOverrideInForce,
} from "../src/modules/stores/storeStatus";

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
