import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Regression: a staff role/scope change must revoke chat participation that the
 * new scope no longer justifies. Firestore chat rules trust `participantIds`
 * membership for read/write, so a branch_owner(branchA) reassigned to
 * branch_staff(branchB) (or a brand_owner scoped to one branch) kept access to
 * the old branch channel until the uid was removed from its participantIds.
 * Legitimate DMs (and DM-shaped docs with a branchId payload) must survive a
 * staff reassignment; a demotion to customer keeps the full chat cleanup.
 */
const { mockDb, mockAuth, savedDocs, customClaimsRecord, auditWrites } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const customClaimsRecord: Record<string, any> = {};
  const auditWrites: any[] = [];
  let seq = 0;

  const applyPatch = (path: string, data: Record<string, any>) => {
    if (savedDocs[path] === undefined) throw new Error(`No document: ${path}`);
    const next: any = { ...savedDocs[path] };
    for (const [key, value] of Object.entries(data)) {
      if (value && typeof value === "object" && (value as any).__op === "arrayRemove") {
        const vals = Array.isArray((value as any).vals) ? (value as any).vals : [(value as any).val];
        next[key] = (Array.isArray(next[key]) ? next[key] : []).filter(
          (item: unknown) => !vals.includes(item)
        );
      } else {
        next[key] = value;
      }
    }
    savedDocs[path] = next;
  };

  const makeRef = (path: string) => ({
    __path: path,
    path,
    id: path.split("/").pop()!,
    get: vi.fn(async () => ({
      exists: savedDocs[path] !== undefined,
      data: () => savedDocs[path],
      ref: makeRef(path),
    })),
    set: vi.fn(async (d: any, o?: any) => {
      const next: any = o?.merge ? { ...(savedDocs[path] || {}), ...d } : { ...d };
      savedDocs[path] = next;
      if (path.startsWith("admin_audit_logs/")) auditWrites.push(next);
    }),
    update: vi.fn(async (d: any) => applyPatch(path, d)),
    create: vi.fn(async (d: any) => {
      if (savedDocs[path] !== undefined) throw new Error("ALREADY_EXISTS");
      savedDocs[path] = { ...d };
    }),
    delete: vi.fn(async () => {
      delete savedDocs[path];
    }),
  });

  const queryFor = (col: string) => {
    const build = (filters: Array<[string, string, any]>): any => {
      const api: any = {
        where: (field: string, op: string, value: unknown) =>
          build([...filters, [field, op, value]]),
        limit: () => api,
        get: async () => {
          const prefix = `${col}/`;
          const matched = Object.keys(savedDocs)
            .filter((p) => p.startsWith(prefix) && !p.slice(prefix.length).includes("/"))
            .filter((p) =>
              filters.every(([field, op, value]) => {
                const current = savedDocs[p]?.[field];
                if (op === "array-contains") return Array.isArray(current) && current.includes(value);
                return current === value;
              })
            );
          return {
            docs: matched.map((p) => ({
              id: p.slice(prefix.length),
              data: () => savedDocs[p],
              ref: makeRef(p),
            })),
            size: matched.length,
            empty: matched.length === 0,
          };
        },
      };
      return api;
    };
    return build([]);
  };

  const mockDb: any = {
    collection: (col: string) => ({
      ...queryFor(col),
      doc: (id?: string) => makeRef(`${col}/${id ?? `auto_${++seq}`}`),
      add: async (d: any) => {
        if (col === "admin_audit_logs") auditWrites.push(d);
        return { id: `log_${++seq}` };
      },
    }),
    batch: () => {
      const ops: Array<() => void> = [];
      return {
        update: (ref: any, data: any) => ops.push(() => applyPatch(ref.__path ?? ref.path, data)),
        set: (ref: any, data: any, opts?: any) =>
          ops.push(() => {
            const path = ref.__path ?? ref.path;
            savedDocs[path] = opts?.merge ? { ...(savedDocs[path] || {}), ...data } : { ...data };
          }),
        delete: (ref: any) => ops.push(() => delete savedDocs[ref.__path ?? ref.path]),
        commit: async () => {
          for (const op of ops) op();
        },
      };
    },
    runTransaction: async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, d: any, o?: any) => ref.set(d, o),
        update: (ref: any, d: any) => ref.update(d),
        create: (ref: any, d: any) => ref.create(d),
        delete: (ref: any) => ref.delete(),
      }),
  };

  const mockAuth = {
    getUser: vi.fn(async (uid: string) => ({ uid, customClaims: customClaimsRecord[uid] })),
    setCustomUserClaims: vi.fn(async (uid: string, claims: any) => {
      customClaimsRecord[uid] = claims;
    }),
    revokeRefreshTokens: vi.fn(async (_uid: string) => undefined),
  };

  return { mockDb, mockAuth, savedDocs, customClaimsRecord, auditWrites };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    arrayRemove: (...vals: any[]) => ({ __op: "arrayRemove", vals }),
    delete: () => "MOCK_DELETE",
    increment: (n: number) => n,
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

vi.mock("../src/core/firebase", () => ({
  db: mockDb,
  auth: mockAuth,
  messaging: {},
}));
vi.mock("../src/modules/audit/auditLog", () => ({
  writeAuditLog: vi.fn(async () => true),
  adminAuditLogExpiresAt: () => new Date(),
}));

import { setUserCustomClaims } from "../src/modules/auth/claimsManager";

const TARGET = "staff_reassigned";
const BRAND_CALLER = {
  uid: "brand_1",
  role: "brand_owner",
  isBrandAdmin: true,
  email: "brand@example.fx",
} as any;

function seedStaff(role: string, branchIds: string[]): void {
  savedDocs["admins/brand_1"] = { role: "brand_owner", branchIds: [], cityIds: [] };
  savedDocs["users/brand_1"] = { role: "brand_owner", active: true };
  savedDocs[`admins/${TARGET}`] = { role, branchIds, cityIds: [] };
  savedDocs[`users/${TARGET}`] = { role, branchIds, cityIds: [], active: true };
}

function seedChats(): void {
  savedDocs["chats/channel_branch_a"] = {
    type: "branch_channel",
    branchId: "branch_a",
    participantIds: ["branch_a", TARGET, "other_staff", "support_team"],
    participantNames: { [TARGET]: "Staff" },
  };
  savedDocs["chats/channel_branch_b"] = {
    type: "branch_channel",
    branchId: "branch_b",
    participantIds: ["branch_b", TARGET, "support_team"],
    participantNames: { [TARGET]: "Staff" },
  };
  savedDocs[`chats/dm_target_customer`] = {
    type: "direct_dm",
    participantIds: [TARGET, "cust_1"],
    participantNames: { [TARGET]: "Staff", cust_1: "Customer" },
  };
  // A DM-shaped doc carrying a branchId payload is NOT a branch channel
  // (rules bind channels to channel_<branchId> ids only); preserve it.
  savedDocs[`chats/dm_branch_payload`] = {
    type: "direct_dm",
    branchId: "branch_a",
    participantIds: [TARGET, "cust_2"],
  };
}

describe("claimsManager staff chat participation revocation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    for (const key of Object.keys(customClaimsRecord)) delete customClaimsRecord[key];
    auditWrites.length = 0;
  });

  it("branch_owner(branch_a) -> branch_staff(branch_b) leaves branch_a channel but keeps branch_b and DMs", async () => {
    seedStaff("branch_owner", ["branch_a"]);
    seedChats();

    const result = await setUserCustomClaims(
      {
        targetUid: TARGET,
        role: "branch_staff",
        branchIds: ["branch_b"],
        cityIds: [],
      },
      BRAND_CALLER
    );
    expect(result.success).toBe(true);

    expect(savedDocs["chats/channel_branch_a"].participantIds).toEqual([
      "branch_a",
      "other_staff",
      "support_team",
    ]);
    expect(savedDocs["chats/channel_branch_b"].participantIds).toContain(TARGET);
    expect(savedDocs["chats/dm_target_customer"].participantIds).toContain(TARGET);
    expect(savedDocs["chats/dm_branch_payload"].participantIds).toContain(TARGET);
  });

  it("a scope-only change (branch_staff branch_a -> branch_staff branch_b) revokes the old channel", async () => {
    seedStaff("branch_staff", ["branch_a"]);
    seedChats();

    await setUserCustomClaims(
      {
        targetUid: TARGET,
        role: "branch_staff",
        branchIds: ["branch_b"],
        cityIds: [],
      },
      BRAND_CALLER
    );

    expect(savedDocs["chats/channel_branch_a"].participantIds).not.toContain(TARGET);
    expect(savedDocs["chats/channel_branch_b"].participantIds).toContain(TARGET);
    expect(savedDocs["chats/dm_target_customer"].participantIds).toContain(TARGET);
  });

  it("brand_owner scoped down to one branch loses branch channels outside the new scope", async () => {
    seedStaff("brand_owner", []);
    seedChats();

    await setUserCustomClaims(
      {
        targetUid: TARGET,
        role: "branch_staff",
        branchIds: ["branch_b"],
        cityIds: [],
      },
      BRAND_CALLER
    );

    expect(savedDocs["chats/channel_branch_a"].participantIds).not.toContain(TARGET);
    expect(savedDocs["chats/channel_branch_b"].participantIds).toContain(TARGET);
    expect(savedDocs["chats/dm_target_customer"].participantIds).toContain(TARGET);
  });

  it("a demotion to customer keeps the full cleanup across channels and DMs", async () => {
    seedStaff("branch_owner", ["branch_a", "branch_b"]);
    seedChats();

    await setUserCustomClaims(
      {
        targetUid: TARGET,
        role: "customer",
        branchIds: [],
        cityIds: [],
      },
      BRAND_CALLER
    );

    for (const path of [
      "chats/channel_branch_a",
      "chats/channel_branch_b",
      `chats/dm_target_customer`,
      `chats/dm_branch_payload`,
    ]) {
      expect(savedDocs[path].participantIds).not.toContain(TARGET);
    }
    // Other members were never touched.
    expect(savedDocs["chats/channel_branch_a"].participantIds).toContain("other_staff");
  });

  it("promotion to brand_owner retains all branch-channel memberships", async () => {
    seedStaff("branch_staff", ["branch_b"]);
    seedChats();

    await setUserCustomClaims(
      {
        targetUid: TARGET,
        role: "brand_owner",
        branchIds: [],
        cityIds: [],
      },
      BRAND_CALLER
    );

    expect(savedDocs["chats/channel_branch_a"].participantIds).toContain(TARGET);
    expect(savedDocs["chats/channel_branch_b"].participantIds).toContain(TARGET);
    expect(savedDocs["chats/dm_target_customer"].participantIds).toContain(TARGET);
  });

  it.each(["branchId", "assignedStoreId"])(
    "reassignment releases branch chats and topics for a legacy %s registry row",
    async (legacyField) => {
      savedDocs["admins/brand_1"] = { role: "brand_owner", branchIds: [], cityIds: [] };
      savedDocs["users/brand_1"] = { role: "brand_owner", active: true };
      savedDocs[`admins/${TARGET}`] = {
        role: "branch_owner",
        [legacyField]: "branch_a",
        cityIds: [],
      };
      savedDocs[`users/${TARGET}`] = {
        role: "branch_owner",
        active: true,
        [legacyField]: "branch_a",
        cityIds: [],
      };
      seedChats();

      const result = await setUserCustomClaims(
        {
          targetUid: TARGET,
          role: "branch_staff",
          branchIds: ["branch_b"],
          cityIds: [],
        },
        BRAND_CALLER
      );

      expect(savedDocs["chats/channel_branch_a"].participantIds).not.toContain(TARGET);
      expect(savedDocs["chats/channel_branch_b"].participantIds).toContain(TARGET);
      expect(savedDocs["chats/dm_target_customer"].participantIds).toContain(TARGET);
      expect(result.notificationCleanup?.releasedTopics).toEqual(
        expect.arrayContaining(["branch_branch_a_orders", "branch_branch_a_tickets"])
      );
    }
  );

  it("treats an authoritative branchIds array as final over stale singular fields", async () => {
    seedStaff("branch_staff", ["branch_a"]);
    // A stale legacy field names branch_b, but the present array is authoritative.
    savedDocs[`admins/${TARGET}`].branchId = "branch_b";
    savedDocs[`users/${TARGET}`].branchId = "branch_b";
    seedChats();

    await setUserCustomClaims(
      {
        targetUid: TARGET,
        role: "branch_staff",
        branchIds: ["branch_a"],
        cityIds: [],
      },
      BRAND_CALLER
    );

    // No scope change: branch_b must NOT be treated as a previous scope and
    // stripped from the channel merely because the stale singular field names it.
    expect(savedDocs["chats/channel_branch_b"].participantIds).toContain(TARGET);
    expect(savedDocs["chats/channel_branch_a"].participantIds).toContain(TARGET);
  });
});
