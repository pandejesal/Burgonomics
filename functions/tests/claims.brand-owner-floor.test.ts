import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Brand-owner tier protection & last-active-brand_owner floor.
 *
 * Pins two holes closed in `claimsManager.ts` and `staffSuspension.ts`:
 *  1. A `developer` caller could demote/revoke/suspend an EXISTING `brand_owner`
 *     because `assertBrandTierCeiling` only inspected the NEW target role.
 *  2. Demoting/revoking/suspending the last active `brand_owner` locked the brand
 *     out of ever minting another `brand_owner` (`assertBrandTierCeiling` refuses
 *     a surviving `developer` from granting that role).
 *
 * The in-memory Firestore double implements OPTIMISTIC-CONCURRENCY transactions:
 *   - `tx.get` snapshots doc data + records doc versions, and records collection
 *     versions for query reads (single-field equality `where` + `limit`);
 *   - writes are STAGED until commit, never applied mid-transaction;
 *   - commit applies all staged writes atomically ONLY if every read doc/collection
 *     version is unchanged, otherwise retries the callback from scratch.
 *   - async yields inside `tx.get` force genuinely interleaved transactions so
 *     concurrent cross-demotion / cross-suspension tests exercise the race.
 */

const { mockDb, mockAuth, mockMessaging, savedDocs, customClaimsRecord, state, txStats } =
  vi.hoisted(() => {
    const savedDocs: Record<string, any> = {};
    const customClaimsRecord: Record<string, any> = {};
    const state = {
      throwOnRevoke: false,
      /**
       * Simulated query-index skew/partial-page omission: uids omitted from the
       * `admins where role == brand_owner` result set (fail-closed floor tests).
       */
      omitFromOwnerQuery: new Set<string>(),
    };
    const txStats = { committed: 0, retried: 0 };
    const docVersions: Record<string, number> = {};
    const colVersions: Record<string, number> = {};
    let seq = 0;

    const clone = (v: any): any => {
      if (v === undefined) return undefined;
      return JSON.parse(JSON.stringify(v, (_k, val) => (val === undefined ? null : val)));
    };

    const resolvePatch = (base: Record<string, any>, patch: Record<string, any>, merge: boolean) => {
      const out: Record<string, any> = merge ? { ...base } : {};
      for (const [k, v] of Object.entries(patch || {})) {
        if (v && typeof v === "object" && (v as any).__fv === "delete") {
          delete out[k];
        } else if (v && typeof v === "object" && (v as any).__fv === "arrayRemove") {
          const arr = Array.isArray(out[k]) ? out[k] : [];
          out[k] = arr.filter((item: unknown) => !(v as any).vals.includes(item));
        } else {
          out[k] = v;
        }
      }
      return out;
    };

    const bumpVersion = (path: string) => {
      docVersions[path] = (docVersions[path] ?? 0) + 1;
      const col = path.split("/")[0];
      colVersions[col] = (colVersions[col] ?? 0) + 1;
    };

    const applyWrite = (type: string, path: string, data?: any, opts?: any) => {
      if (type === "set") {
        savedDocs[path] = resolvePatch(savedDocs[path] ?? {}, data, !!opts?.merge);
      } else if (type === "update") {
        if (savedDocs[path] === undefined) throw new Error(`No document: ${path}`);
        savedDocs[path] = resolvePatch(savedDocs[path], data, true);
      } else if (type === "delete") {
        delete savedDocs[path];
      } else if (type === "create") {
        if (savedDocs[path] !== undefined) {
          const err: any = new Error("6 ALREADY_EXISTS");
          err.code = 6;
          throw err;
        }
        savedDocs[path] = resolvePatch({}, data, false);
      }
      bumpVersion(path);
    };

    const matchesFilters = (col: string, path: string, data: any, filters: Array<[string, string, any]>) => {
      if (col === "admins" && filters.some(([f]) => f === "role") && state.omitFromOwnerQuery.size > 0) {
        const id = path.slice("admins/".length);
        if (state.omitFromOwnerQuery.has(id)) return false;
      }
      return filters.every(([field, op, value]) => {
        const cur = data?.[field];
        if (op === "array-contains") return Array.isArray(cur) && cur.includes(value);
        if (op === "in") return Array.isArray(value) && value.includes(cur);
        return cur === value;
      });
    };

    const buildQuery = (
      col: string,
      filters: Array<[string, string, any]> = [],
      max = Infinity
    ): any => {
      const q: any = {
        __isQuery: true,
        __col: col,
        __filters: filters,
        __limit: max,
        where: (field: string, op: string, value: any) =>
          buildQuery(col, [...filters, [field, op, value]], max),
        limit: (n: number) => buildQuery(col, filters, n),
      };
      q.get = async () => {
        const prefix = `${col}/`;
        const paths = Object.keys(savedDocs)
          .filter((p) => p.startsWith(prefix) && !p.slice(prefix.length).includes("/"))
          .filter((p) => matchesFilters(col, p, savedDocs[p], filters))
          .sort()
          .slice(0, max === Infinity ? undefined : max);
        const docs = paths.map((p) => {
          const snapshotData = clone(savedDocs[p]);
          return {
            id: p.slice(prefix.length),
            ref: makeRef(p),
            exists: true,
            data: () => clone(snapshotData),
          };
        });
        return { docs, empty: docs.length === 0, size: docs.length };
      };
      return q;
    };

    const makeRef = (path: string): any => ({
      __path: path,
      id: path.split("/").pop()!,
      get: async () => {
        const exists = savedDocs[path] !== undefined;
        const snapData = exists ? clone(savedDocs[path]) : undefined;
        return { exists, id: path.split("/").pop(), ref: makeRef(path), data: () => snapData };
      },
      set: async (d: any, o?: any) => applyWrite("set", path, d, o),
      update: async (d: any) => applyWrite("update", path, d),
      create: async (d: any) => applyWrite("create", path, d),
      delete: async () => applyWrite("delete", path),
    });

    const mockDb: any = {
      collection: (col: string) => ({
        ...buildQuery(col),
        doc: (id?: string) => makeRef(`${col}/${id ?? `auto_${++seq}`}`),
        add: async (d: any) => {
          const path = `${col}/auto_${++seq}`;
          applyWrite("set", path, d, false);
          return { id: path.split("/")[1] };
        },
      }),
      batch: () => {
        const ops: Array<() => void> = [];
        return {
          update: (ref: any, data: any) => ops.push(() => applyWrite("update", ref.__path, data)),
          set: (ref: any, data: any, opts?: any) =>
            ops.push(() => applyWrite("set", ref.__path, data, opts)),
          delete: (ref: any) => ops.push(() => applyWrite("delete", ref.__path)),
          commit: async () => {
            for (const op of ops) op();
          },
        };
      },
      runTransaction: async (fn: any) => {
        const MAX_ATTEMPTS = 12;
        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
          const readVersions = new Map<string, number>();
          const readCols = new Map<string, number>();
          const staged: Array<{ type: string; path: string; data?: any; opts?: any }> = [];

          const tx = {
            get: async (refOrQuery: any) => {
              // Yield so concurrently invoked transactions genuinely overlap
              // between their first and last reads (before either commits).
              await new Promise((resolve) => setTimeout(resolve, 2));

              if (refOrQuery?.__isQuery) {
                const col = refOrQuery.__col as string;
                if (!readCols.has(col)) readCols.set(col, colVersions[col] ?? 0);
                const prefix = `${col}/`;
                const paths = Object.keys(savedDocs)
                  .filter((p) => p.startsWith(prefix) && !p.slice(prefix.length).includes("/"))
                  .filter((p) =>
                    matchesFilters(col, p, savedDocs[p], refOrQuery.__filters)
                  )
                  .sort()
                  .slice(0, refOrQuery.__limit);
                const docs = paths.map((p) => {
                  const snapData = clone(savedDocs[p]);
                  return {
                    id: p.slice(prefix.length),
                    ref: makeRef(p),
                    exists: true,
                    data: () => clone(snapData),
                  };
                });
                return { docs, empty: docs.length === 0, size: docs.length };
              }

              const path = refOrQuery.__path as string;
              if (!readVersions.has(path)) readVersions.set(path, docVersions[path] ?? 0);
              const exists = savedDocs[path] !== undefined;
              const snapData = exists ? clone(savedDocs[path]) : undefined;
              return { exists, id: path.split("/").pop(), ref: refOrQuery, data: () => snapData };
            },
            set: (ref: any, data: any, opts?: any) =>
              staged.push({ type: "set", path: ref.__path, data, opts }),
            update: (ref: any, data: any) =>
              staged.push({ type: "update", path: ref.__path, data }),
            create: (ref: any, data: any) =>
              staged.push({ type: "create", path: ref.__path, data }),
            delete: (ref: any) => staged.push({ type: "delete", path: ref.__path }),
          };

          const result = await fn(tx);

          // --- atomic commit section (NO await between validation & apply) ---
          let conflict = false;
          for (const [path, v] of readVersions) {
            if ((docVersions[path] ?? 0) !== v) {
              conflict = true;
              break;
            }
          }
          if (!conflict) {
            for (const [col, v] of readCols) {
              if ((colVersions[col] ?? 0) !== v) {
                conflict = true;
                break;
              }
            }
          }
          if (!conflict) {
            for (const w of staged) applyWrite(w.type, w.path, w.data, w.opts);
            txStats.committed += 1;
            return result;
          }
          txStats.retried += 1;
        }
        throw new Error("Transaction max retries exceeded under contention");
      },
    };

    const mockAuth = {
      getUser: vi.fn(async (uid: string) => ({
        uid,
        customClaims: customClaimsRecord[uid],
      })),
      setCustomUserClaims: vi.fn(async (uid: string, claims: any) => {
        customClaimsRecord[uid] = claims;
      }),
      revokeRefreshTokens: vi.fn(async (_uid: string) => {
        if (state.throwOnRevoke) throw new Error("revoke unavailable");
      }),
    };

    const mockMessaging = {
      unsubscribeFromTopic: vi.fn(async () => ({ failureCount: 0, successCount: 1 })),
    };

    return { mockDb, mockAuth, mockMessaging, savedDocs, customClaimsRecord, state, txStats };
  });

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (i: any) => [i],
    arrayRemove: (...vals: any[]) => ({ __fv: "arrayRemove", vals }),
    delete: () => ({ __fv: "delete" }),
  };
  const firestoreFn: any = vi.fn(() => mockDb);
  firestoreFn.FieldValue = FieldValue;
  return {
    default: {
      firestore: firestoreFn,
      auth: vi.fn(() => mockAuth),
      messaging: vi.fn(() => mockMessaging),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore: firestoreFn,
    auth: vi.fn(() => mockAuth),
    messaging: vi.fn(() => mockMessaging),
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

vi.mock("../src/core/firebase", () => ({
  db: mockDb,
  auth: mockAuth,
  messaging: mockMessaging,
}));

vi.mock("../src/modules/audit/auditLog", () => ({
  writeAuditLog: vi.fn(async () => true),
  adminAuditLogExpiresAt: () => new Date(Date.now() + 730 * 24 * 60 * 60 * 1000),
}));

import {
  setUserCustomClaims,
  assignUserRole,
  revokeUserRole,
  CANNOT_REMOVE_LAST_BRAND_OWNER,
} from "../src/modules/auth/claimsManager";
import { setStaffActive } from "../src/modules/auth/staffSuspension";
import { writeAuditLog } from "../src/modules/audit/auditLog";

const DEV_ACTOR = "dev_1";
const BO_A = "bo_a";
const BO_B = "bo_b";
const BO_C = "bo_c";

const tokenFor = (uid: string, role: string) =>
  ({ uid, role, isBrandAdmin: role === "brand_owner" || role === "developer", email: `${uid}@test.fx` }) as any;

function seedOwner(uid: string, opts?: { active?: boolean; adminActive?: boolean }) {
  const active = opts?.active ?? true;
  savedDocs[`admins/${uid}`] = { role: "brand_owner" };
  if (opts?.adminActive !== undefined) savedDocs[`admins/${uid}`].active = opts.adminActive;
  savedDocs[`users/${uid}`] = { role: "brand_owner", active };
  customClaimsRecord[uid] = {
    role: "brand_owner",
    branchIds: [],
    cityIds: [],
    isStaff: true,
    isBrandAdmin: true,
  };
}

function seedDeveloperActor() {
  savedDocs[`admins/${DEV_ACTOR}`] = { role: "developer" };
  savedDocs[`users/${DEV_ACTOR}`] = { role: "developer", active: true };
  customClaimsRecord[DEV_ACTOR] = {
    role: "developer",
    branchIds: [],
    cityIds: [],
    isStaff: true,
    isBrandAdmin: true,
  };
}

function seedStaff(uid: string, role: string, active = true) {
  savedDocs[`admins/${uid}`] = { role };
  savedDocs[`users/${uid}`] = { role, active, branchIds: ["b1"] };
  customClaimsRecord[uid] = {
    role,
    branchIds: ["b1"],
    cityIds: [],
    isStaff: role !== "customer",
    isBrandAdmin: role === "brand_owner" || role === "developer",
  };
}

function activeBrandOwnerUids(): string[] {
  const uids = new Set<string>();
  for (const key of Object.keys(savedDocs)) {
    if (!key.startsWith("admins/")) continue;
    const uid = key.slice("admins/".length);
    const admin = savedDocs[`admins/${uid}`];
    const profile = savedDocs[`users/${uid}`];
    if (
      admin?.role === "brand_owner" &&
      admin.active !== false &&
      profile?.role === "brand_owner" &&
      profile.active === true
    ) {
      uids.add(uid);
    }
  }
  return [...uids].sort();
}

function expectLastOwnerConflict(err: any) {
  expect(err).toMatchObject({ statusCode: 409, code: CANNOT_REMOVE_LAST_BRAND_OWNER });
  return true;
}

describe("Brand-owner existing-target ceiling & last-active-brand_owner floor", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const k of Object.keys(savedDocs)) delete savedDocs[k];
    for (const k of Object.keys(customClaimsRecord)) delete customClaimsRecord[k];
    state.throwOnRevoke = false;
    state.omitFromOwnerQuery.clear();
    txStats.committed = 0;
    txStats.retried = 0;

    // Only the developer actor is seeded by default; tests seed the exact set of
    // active/inactive brand_owners each scenario requires.
    seedDeveloperActor();
  });

  describe("1. Developer cannot act on an existing brand_owner (403)", () => {
    it("developer demoting or revoking an existing brand_owner gets 403; registry, profile and claims untouched", async () => {
      seedOwner(BO_A); // second owner exists — ceiling must block regardless of floor
      const target = "owner_victim";
      seedOwner(target);
      const adminBefore = JSON.stringify(savedDocs[`admins/${target}`]);
      const userBefore = JSON.stringify(savedDocs[`users/${target}`]);

      for (const newRole of ["customer", "branch_staff", "developer"]) {
        await expect(
          setUserCustomClaims(
            { targetUid: target, role: newRole, branchIds: [], cityIds: [] },
            tokenFor(DEV_ACTOR, "developer")
          )
        ).rejects.toMatchObject({ statusCode: 403 });

        await expect(
          assignUserRole(tokenFor(DEV_ACTOR, "developer"), { targetUid: target, role: newRole })
        ).rejects.toMatchObject({ statusCode: 403 });
      }

      await expect(
        revokeUserRole(tokenFor(DEV_ACTOR, "developer"), target)
      ).rejects.toThrow(/Permission denied/);
      await expect(
        revokeUserRole(tokenFor(DEV_ACTOR, "developer"), target)
      ).rejects.toMatchObject({ statusCode: 403 });

      expect(JSON.stringify(savedDocs[`admins/${target}`])).toBe(adminBefore);
      expect(JSON.stringify(savedDocs[`users/${target}`])).toBe(userBefore);
      expect(customClaimsRecord[target].role).toBe("brand_owner");
      expect(mockAuth.setCustomUserClaims).not.toHaveBeenCalled();
      expect(mockAuth.revokeRefreshTokens).not.toHaveBeenCalled();
      expect(writeAuditLog).not.toHaveBeenCalled();
    });

    it("developer cannot edit brand_owner scope even when new role stays brand_owner, and still cannot mint new brand_owner", async () => {
      seedOwner(BO_A);
      await expect(
        setUserCustomClaims(
          { targetUid: BO_A, role: "brand_owner", branchIds: ["b9"], cityIds: [] },
          tokenFor(DEV_ACTOR, "developer")
        )
      ).rejects.toMatchObject({ statusCode: 403 });

      // First-time grant of brand_owner by developer is ALSO still blocked by tier ceiling.
      await expect(
        setUserCustomClaims(
          { targetUid: "fresh_target", role: "brand_owner", branchIds: [], cityIds: [] },
          tokenFor(DEV_ACTOR, "developer")
        )
      ).rejects.toMatchObject({ statusCode: 403 });
      expect(savedDocs["admins/fresh_target"]).toBeUndefined();
    });

    it("developer cannot suspend an existing brand_owner via setStaffActive even when another brand_owner exists", async () => {
      const target = "owner_to_suspend";
      seedOwner(BO_A); // another active brand_owner exists
      seedOwner(target); // target is a second active brand_owner

      await expect(
        setStaffActive(
          { targetUid: target, active: false },
          tokenFor(DEV_ACTOR, "developer")
        )
      ).rejects.toMatchObject({ statusCode: 403, code: "FORBIDDEN" });

      expect(savedDocs[`users/${target}`].active).toBe(true);
      expect(savedDocs[`admins/${target}`].active).toBeUndefined();
      expect(Object.keys(savedDocs).filter((k) => k.startsWith("admin_audit_logs/"))).toHaveLength(0);
      expect(mockAuth.revokeRefreshTokens).not.toHaveBeenCalled();
    });

    it("a suspended developer (stale token claims developer) cannot demote a brand_owner", async () => {
      seedOwner("owner_stale");
      savedDocs[`users/${DEV_ACTOR}`].active = false;
      await expect(
        revokeUserRole(tokenFor(DEV_ACTOR, "developer"), "owner_stale")
      ).rejects.toMatchObject({ statusCode: 403 });
      expect(savedDocs["admins/owner_stale"].role).toBe("brand_owner");
    });
  });

  describe("2. Brand-owner caller CAN demote/revoke/suspend another brand_owner when another active owner remains", () => {
    it("revokes another brand_owner to customer when caller itself remains an active owner", async () => {
      seedOwner(BO_A);
      seedOwner(BO_B);
      const res = await revokeUserRole(tokenFor(BO_A, "brand_owner"), BO_B);
      expect(res.success).toBe(true);
      expect(res.role).toBe("customer");
      expect(savedDocs[`admins/${BO_B}`]).toBeUndefined();
      expect(savedDocs[`users/${BO_B}`].role).toBe("customer");
      expect(customClaimsRecord[BO_B].role).toBe("customer");
      expect(activeBrandOwnerUids()).toEqual([BO_A]);
    });

    it("demotes another brand_owner to branch_staff via assignUserRole when second active owner exists", async () => {
      seedOwner(BO_A);
      seedOwner(BO_B);
      const res = await assignUserRole(tokenFor(BO_A, "brand_owner"), {
        targetUid: BO_B,
        role: "branch_staff",
        branchIds: ["b2"],
      });
      expect(res.role).toBe("branch_staff");
      expect(savedDocs[`admins/${BO_B}`].role).toBe("branch_staff");
      expect(savedDocs[`users/${BO_B}`].role).toBe("branch_staff");
      expect(activeBrandOwnerUids()).toEqual([BO_A]);
    });

    it("suspends another brand_owner via setStaffActive when another active brand_owner remains", async () => {
      seedOwner(BO_A);
      seedOwner(BO_B);
      const res = await setStaffActive(
        { targetUid: BO_B, active: false },
        tokenFor(BO_A, "brand_owner")
      );
      expect(res).toMatchObject({ success: true, changed: true, active: false });
      expect(savedDocs[`users/${BO_B}`].active).toBe(false);
      expect(savedDocs[`admins/${BO_B}`].active).toBe(false);
      expect(activeBrandOwnerUids()).toEqual([BO_A]);

      // And once reactivated, both count again.
      await setStaffActive({ targetUid: BO_B, active: true }, tokenFor(BO_A, "brand_owner"));
      expect(activeBrandOwnerUids()).toEqual([BO_A, BO_B]);
    });

    it("demoting an ALREADY-suspended/inactive brand_owner succeeds even when only one active owner exists", async () => {
      seedOwner(BO_A);
      seedOwner(BO_B, { active: false });
      expect(activeBrandOwnerUids()).toEqual([BO_A]);
      const res = await revokeUserRole(tokenFor(BO_A, "brand_owner"), BO_B);
      expect(res.role).toBe("customer");
      expect(savedDocs[`admins/${BO_B}`]).toBeUndefined();
      expect(activeBrandOwnerUids()).toEqual([BO_A]);
    });
  });

  describe("3. Last-active-brand_owner floor (409, atomic, no side effects)", () => {
    it("brand_owner actor demoting/revoking the SOLE active brand_owner target -> 409 with zero partial state", async () => {
      // Target is the ONLY active brand_owner in the store. The legacy caller's
      // token claims brand_owner (and passes assertCallerStillBrandAuthorized via
      // its admins row + users role with no active:false), so it reaches the floor,
      // but its own profile lacks `active: true` so it is NOT a surviving ACTIVE owner.
      const target = "sole_active_bo";
      seedOwner(target);
      savedDocs["admins/legacy_bo_caller"] = { role: "brand_owner" };
      savedDocs["users/legacy_bo_caller"] = { role: "brand_owner" };
      customClaimsRecord["legacy_bo_caller"] = { role: "brand_owner" };

      const adminBefore = JSON.stringify(savedDocs[`admins/${target}`]);
      const userBefore = JSON.stringify(savedDocs[`users/${target}`]);

      await expect(
        revokeUserRole(tokenFor("legacy_bo_caller", "brand_owner"), target)
      ).rejects.toSatisfy(expectLastOwnerConflict);

      await expect(
        assignUserRole(tokenFor("legacy_bo_caller", "brand_owner"), {
          targetUid: target,
          role: "branch_owner",
          branchIds: [],
        })
      ).rejects.toSatisfy(expectLastOwnerConflict);

      await expect(
        setUserCustomClaims(
          { targetUid: target, role: "developer", branchIds: [], cityIds: [] },
          tokenFor("legacy_bo_caller", "brand_owner")
        )
      ).rejects.toSatisfy(expectLastOwnerConflict);

      expect(JSON.stringify(savedDocs[`admins/${target}`])).toBe(adminBefore);
      expect(JSON.stringify(savedDocs[`users/${target}`])).toBe(userBefore);
      expect(customClaimsRecord[target].role).toBe("brand_owner");
      expect(mockAuth.setCustomUserClaims).not.toHaveBeenCalled();
      expect(mockAuth.revokeRefreshTokens).not.toHaveBeenCalled();
      expect(writeAuditLog).not.toHaveBeenCalled();
      expect(activeBrandOwnerUids()).toEqual([target]);
    });

    it("a SUSPENDED or inactive other brand_owner does NOT satisfy the floor", async () => {
      seedOwner(BO_B); // active target
      // Legacy caller passes assertCallerStillBrandAuthorized? A suspended owner
      // cannot act at all (403). So use a non-active legacy caller whose admins row
      // exists and whose users row is absent, plus suspended other owners in store.
      savedDocs["admins/legacy_caller_2"] = { role: "brand_owner" };
      // users/legacy_caller_2 intentionally absent: assertCallerStillBrandAuthorized
      // allows missing users doc, and the floor does NOT count it as active.
      seedOwner(BO_C, { active: false }); // suspended in users mirror
      seedOwner("bo_admin_inactive", { adminActive: false }); // flagged active:false in admins

      await expect(
        revokeUserRole(tokenFor("legacy_caller_2", "brand_owner"), BO_B)
      ).rejects.toSatisfy(expectLastOwnerConflict);

      expect(savedDocs[`admins/${BO_B}`].role).toBe("brand_owner");
      expect(activeBrandOwnerUids()).toEqual([BO_B]);
    });

    it("self-change remains blocked by the existing self-guard before the floor", async () => {
      seedOwner(BO_A);
      await expect(
        revokeUserRole(tokenFor(BO_A, "brand_owner"), BO_A)
      ).rejects.toThrow(/cannot change your own role/);
      await expect(
        setStaffActive({ targetUid: BO_A, active: false }, tokenFor(BO_A, "brand_owner"))
      ).rejects.toMatchObject({ statusCode: 403, code: "SELF_SUSPENSION_DENIED" });
      expect(activeBrandOwnerUids()).toEqual([BO_A]);
    });

    it("setStaffActive suspending a brand_owner fails closed with 409 when the floor query cannot verify another surviving owner", async () => {
      seedOwner(BO_A); // actor
      const target = "target_bo_suspend";
      seedOwner(target); // second owner (target)
      // Simulate index/page skew where the surviving-owner query view omits the
      // actor's own row: the target is the last VERIFIABLE active brand_owner in
      // that snapshot view. Floor must fail closed (409), not assume safety.
      state.omitFromOwnerQuery.add(BO_A);

      await expect(
        setStaffActive(
          { targetUid: target, active: false },
          tokenFor(BO_A, "brand_owner")
        )
      ).rejects.toSatisfy(expectLastOwnerConflict);

      expect(savedDocs[`users/${target}`].active).toBe(true);
      expect(savedDocs[`admins/${target}`].active).toBeUndefined();
      expect(Object.keys(savedDocs).filter((k) => k.startsWith("admin_audit_logs/"))).toHaveLength(0);
      expect(mockAuth.revokeRefreshTokens).not.toHaveBeenCalled();

      // Once the skew clears, the exact same suspension succeeds.
      state.omitFromOwnerQuery.clear();
      const ok = await setStaffActive(
        { targetUid: target, active: false },
        tokenFor(BO_A, "brand_owner")
      );
      expect(ok.changed).toBe(true);
      expect(savedDocs[`users/${target}`].active).toBe(false);
    });

    it("setStaffActive for a doc-ref-only tx.get mock (tx.get returns non-query snapshot) falls back to query.get()", async () => {
      seedOwner(BO_A);
      seedOwner(BO_B);
      // Wrap runTransaction so tx.get only supports DocumentReference (throws/returns doc
      // shape on Query) -> exercises the fallback branch before writes.
      const origRunTx = mockDb.runTransaction;
      mockDb.runTransaction = async (fn: any) => {
        return origRunTx(async (tx: any) => {
          return fn({
            ...tx,
            get: (ref: any) => {
              if (ref?.__isQuery) {
                // Simulate a doc-only shim returning a non-QuerySnapshot shape.
                return Promise.resolve({ exists: false, data: () => undefined });
              }
              return tx.get(ref);
            },
          });
        });
      };
      try {
        const res = await setStaffActive(
          { targetUid: BO_B, active: false },
          tokenFor(BO_A, "brand_owner")
        );
        expect(res.success).toBe(true);
        expect(savedDocs[`users/${BO_B}`].active).toBe(false);
      } finally {
        mockDb.runTransaction = origRunTx;
      }
    });

    it("non-brand staff (branch_staff, branch_owner, developer, support) demote/suspend paths still work unchanged for brand_owner caller", async () => {
      seedOwner(BO_A);
      seedStaff("staff_branch", "branch_staff");
      seedStaff("staff_bo", "branch_owner");
      seedStaff("staff_dev", "developer");
      seedStaff("staff_dev_2", "developer");
      seedStaff("staff_support", "support");

      // brand_owner caller revoking a developer (not brand_owner) is allowed (floor N/A).
      const revokeDev = await revokeUserRole(tokenFor(BO_A, "brand_owner"), "staff_dev");
      expect(revokeDev.role).toBe("customer");
      expect(savedDocs["admins/staff_dev"]).toBeUndefined();

      // brand_owner caller demoting branch_staff -> support works.
      const demoteStaff = await assignUserRole(tokenFor(BO_A, "brand_owner"), {
        targetUid: "staff_branch",
        role: "support",
        branchIds: [],
        cityIds: [],
      });
      expect(demoteStaff.role).toBe("support");

      // Suspending branch_owner, support, developer by brand_owner caller works unchanged.
      for (const uid of ["staff_bo", "staff_support", "staff_dev_2"]) {
        const res = await setStaffActive(
          { targetUid: uid, active: false },
          tokenFor(BO_A, "brand_owner")
        );
        expect(res.success).toBe(true);
        expect(res.active).toBe(false);
      }
      expect(activeBrandOwnerUids()).toEqual([BO_A]);
    });
  });

  describe("4. Concurrent / interleaved operations cannot race past the floor", () => {
    it("two brand_owners revoking each other to customer concurrently: at least one active brand_owner survives", async () => {
      seedOwner(BO_A);
      seedOwner(BO_B);
      expect(activeBrandOwnerUids()).toEqual([BO_A, BO_B]);

      const [r1, r2] = await Promise.allSettled([
        revokeUserRole(tokenFor(BO_A, "brand_owner"), BO_B),
        revokeUserRole(tokenFor(BO_B, "brand_owner"), BO_A),
      ]);

      const rejected = [r1, r2].filter((r) => r.status === "rejected");
      expect(rejected).toHaveLength(1);
      for (const r of rejected) {
        if (r.status === "rejected") {
          expect([403, 409]).toContain(r.reason?.statusCode);
        }
      }
      expect(activeBrandOwnerUids()).toHaveLength(1);
      expect(txStats.committed).toBeGreaterThanOrEqual(1);
    });

    it("two brand_owners cross-demoting each other to developer concurrently still leave >=1 brand_owner", async () => {
      seedOwner(BO_A);
      seedOwner(BO_B);

      const results = await Promise.allSettled([
        setUserCustomClaims(
          { targetUid: BO_B, role: "developer", branchIds: [], cityIds: [] },
          tokenFor(BO_A, "brand_owner")
        ),
        setUserCustomClaims(
          { targetUid: BO_A, role: "developer", branchIds: [], cityIds: [] },
          tokenFor(BO_B, "brand_owner")
        ),
      ]);

      // Without transactional floor check, BOTH could commit from stale snapshots
      // and leave 0 brand_owners (only 2 developers) -> permanent lockout.
      expect(activeBrandOwnerUids().length).toBeGreaterThanOrEqual(1);
      expect(results.filter((r) => r.status === "rejected").length).toBeGreaterThanOrEqual(1);
      // Prove the transactions genuinely overlapped and collided on read versions
      // (i.e. the floor was exercised on a retry, not by serial scheduling luck).
      expect(txStats.retried).toBeGreaterThan(0);
    });

    it("two brand_owners cross-suspending each other concurrently via setStaffActive: >=1 active brand_owner survives", async () => {
      seedOwner(BO_A);
      seedOwner(BO_B);

      const results = await Promise.allSettled([
        setStaffActive({ targetUid: BO_B, active: false }, tokenFor(BO_A, "brand_owner")),
        setStaffActive({ targetUid: BO_A, active: false }, tokenFor(BO_B, "brand_owner")),
      ]);

      const rejected = results.filter((r) => r.status === "rejected");
      expect(rejected.length).toBeGreaterThanOrEqual(1);
      for (const r of rejected) {
        if (r.status === "rejected") {
          expect([403, 409]).toContain(r.reason?.statusCode);
        }
      }
      expect(activeBrandOwnerUids()).toHaveLength(1);
    });

    it("concurrent demote of BO_A + suspend of BO_B (two owners, two callers) never drops active count below 1", async () => {
      seedOwner(BO_A);
      seedOwner(BO_B);
      // Third token holder (brand_owner in admins, non-active profile) tries to
      // demote BO_A at the exact same time BO_A suspends BO_B. Both operations
      // reduce active brand_owner count and target DIFFERENT owners — neither is
      // a self-change. The transactional floor must stop the second one.
      savedDocs["admins/legacy_bo_caller"] = { role: "brand_owner" };
      savedDocs["users/legacy_bo_caller"] = { role: "brand_owner" };

      const results = await Promise.allSettled([
        revokeUserRole(tokenFor("legacy_bo_caller", "brand_owner"), BO_A),
        setStaffActive({ targetUid: BO_B, active: false }, tokenFor(BO_A, "brand_owner")),
      ]);

      expect(activeBrandOwnerUids().length).toBeGreaterThanOrEqual(1);
      expect(results.filter((r) => r.status === "rejected").length).toBeGreaterThanOrEqual(1);
    });
  });
});
