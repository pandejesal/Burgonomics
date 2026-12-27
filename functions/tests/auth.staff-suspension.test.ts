import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * F06 — "Suspend" used to be a bare client write (`users/{uid}.active`) that
 * NO authorization path consulted: `requireRole` admitted on the token claim
 * alone and Firestore's `hasRole` read only `admins/{uid}`. A suspended
 * operator therefore kept every role-gated API route and every branch read.
 *
 * This suite pins the authoritative server writer:
 *   POST /auth/suspendStaff  ->  setStaffActive(body, caller)
 *
 * Safety properties asserted here (all inside ONE transaction):
 *   - the actor is re-read from `admins/{uid}` AND `users/{uid}` and must be
 *     an ACTIVE brand owner/developer (a stale client claim suspends nobody);
 *   - self-suspension is refused;
 *   - the target must exist and must be staff;
 *   - the audit row is committed with the state change, never after it;
 *   - repeating the stored value is a no-op with no duplicate audit row;
 *   - refresh-token revocation is secondary and never fails the suspension.
 *
 * Only the datastore + Admin-Auth boundaries are stubbed.
 */

const { mockDb, mockAuth, mockMessaging, savedDocs, auditWrites, authCalls, topicCalls, state } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const auditWrites: any[] = [];
  const authCalls: Array<{ fn: string; uid: string }> = [];
  const topicCalls: Array<{ token: string; topic: string }> = [];
  const state = { throwOnRevoke: false, reactivateAfterCommit: null as string | null };
  let seq = 0;

  const applyPatch = (path: string, data: Record<string, any>) => {
    if (savedDocs[path] === undefined) throw new Error(`No document: ${path}`);
    const next: any = { ...savedDocs[path] };
    for (const [key, value] of Object.entries(data)) {
      if (value && typeof value === "object" && (value as any).__op === "arrayRemove") {
        next[key] = (next[key] || []).filter(
          (item: unknown) => !(value as any).vals.includes(item)
        );
      } else {
        next[key] = value;
      }
    }
    savedDocs[path] = next;
  };

  const makeRef = (path: string) => ({
    __path: path,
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

  const mockDb: any = {
    collection: (col: string) => ({
      doc: (id?: string) => makeRef(`${col}/${id ?? `auto_${++seq}`}`),
      add: async (d: any) => {
        auditWrites.push(d);
        return { id: `log_${auditWrites.length}` };
      },
      where: (field: string, op: string, value: unknown) => {
        const query: any = {
          limit: () => query,
          get: async () => {
            const prefix = `${col}/`;
            const matched = Object.keys(savedDocs)
              .filter((p) => p.startsWith(prefix) && !p.slice(prefix.length).includes("/"))
              .filter((p) =>
                op === "array-contains"
                  ? Array.isArray(savedDocs[p][field]) && savedDocs[p][field].includes(value)
                  : savedDocs[p][field] === value
              );
            return {
              docs: matched.map((p) => ({
                id: p.slice(prefix.length),
                data: () => savedDocs[p],
                ref: makeRef(p),
              })),
              size: matched.length,
            };
          },
        };
        return query;
      },
    }),
    runTransaction: async (fn: any) => {
      const result = await fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, d: any, o?: any) => ref.set(d, o),
        update: (ref: any, d: any) => ref.update(d),
        create: (ref: any, d: any) => ref.create(d),
        delete: (ref: any) => ref.delete(),
      });
      // Simulates a concurrent reactivation landing after the suspension
      // transaction commits, before the post-commit revocation re-check.
      if (state.reactivateAfterCommit) {
        const path = state.reactivateAfterCommit;
        if (savedDocs[path]) savedDocs[path] = { ...savedDocs[path], active: true };
        state.reactivateAfterCommit = null;
      }
      return result;
    },
  };

  // Admin-Auth seam: revocation is secondary, so a failure must be observable
  // AND survivable (the suspension still commits).
  const mockAuth = {
    revokeRefreshTokens: vi.fn(async (uid: string) => {
      authCalls.push({ fn: "revokeRefreshTokens", uid });
      if (state.throwOnRevoke) throw new Error("admin sdk down");
    }),
  };

  const mockMessaging = {
    unsubscribeFromTopic: vi.fn(async (token: string, topic: string) => {
      topicCalls.push({ token, topic });
      return { failureCount: 0, successCount: 1 };
    }),
  };

  return { mockDb, mockAuth, mockMessaging, savedDocs, auditWrites, authCalls, topicCalls, state };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (i: any) => i,
    arrayRemove: (...vals: unknown[]) => ({ __op: "arrayRemove", vals }),
    delete: () => "MOCK_DELETE",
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

vi.mock("../src/core/firebase", () => ({
  db: mockDb,
  auth: mockAuth,
  messaging: mockMessaging,
}));

import { setStaffActive } from "../src/modules/auth/staffSuspension";

const ACTOR = "brand_owner_1";
const TARGET = "staff_1";
const BRAND_CALLER = {
  uid: ACTOR,
  role: "brand_owner",
  isBrandAdmin: true,
  email: "brand@fixture.test",
} as any;

describe("F06 setStaffActive — authoritative, atomic, audited", () => {
  beforeEach(() => {
    for (const k of Object.keys(savedDocs)) delete savedDocs[k];
    auditWrites.length = 0;
    authCalls.length = 0;
    topicCalls.length = 0;
    mockMessaging.unsubscribeFromTopic.mockClear();
    state.throwOnRevoke = false;
    state.reactivateAfterCommit = null;
    savedDocs[`admins/${ACTOR}`] = { role: "brand_owner" };
    savedDocs[`users/${ACTOR}`] = { role: "brand_owner", active: true };
    savedDocs[`users/${TARGET}`] = { role: "branch_staff", active: true, branchIds: ["b1"] };
  });

  it("suspends a staff member and writes the audit row in the SAME transaction", async () => {
    const res = await setStaffActive(
      { targetUid: TARGET, active: false, reason: "left the company" },
      BRAND_CALLER
    );
    expect(res).toMatchObject({ success: true, targetUid: TARGET, active: false, changed: true });
    expect(savedDocs[`users/${TARGET}`].active).toBe(false);
    expect(auditWrites).toHaveLength(1);
    expect(auditWrites[0]).toMatchObject({
      action: "staff_suspended",
      targetId: TARGET,
      actorUid: ACTOR,
    });
    // Canonical 730-day retention stamp on every audit writer's payload.
    expect(auditWrites[0].expiresAt).toBeInstanceOf(Date);
    const retentionMs = 730 * 24 * 60 * 60 * 1000;
    expect(auditWrites[0].expiresAt.getTime()).toBeGreaterThan(Date.now() + retentionMs - 60_000);
    expect(auditWrites[0].expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + retentionMs);
  });

  it("reactivates and audits the opposite action", async () => {
    savedDocs[`users/${TARGET}`].active = false;
    const res = await setStaffActive({ targetUid: TARGET, active: true }, BRAND_CALLER);
    expect(res.active).toBe(true);
    expect(auditWrites[0].action).toBe("staff_reactivated");
  });

  it("denies SELF-suspension", async () => {
    await expect(
      setStaffActive({ targetUid: ACTOR, active: false }, BRAND_CALLER)
    ).rejects.toMatchObject({ statusCode: 403, code: "SELF_SUSPENSION_DENIED" });
    expect(savedDocs[`users/${ACTOR}`].active).toBe(true);
    expect(auditWrites).toHaveLength(0);
  });

  it("denies a non-brand actor even with a stale client claim", async () => {
    savedDocs[`admins/${ACTOR}`] = { role: "branch_owner" };
    await expect(
      setStaffActive({ targetUid: TARGET, active: false }, BRAND_CALLER)
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(savedDocs[`users/${TARGET}`].active).toBe(true);
    expect(auditWrites).toHaveLength(0);
  });

  it("denies a caller with no verified caller object at all", async () => {
    await expect(
      setStaffActive({ targetUid: TARGET, active: false }, undefined)
    ).rejects.toMatchObject({ statusCode: 401 });
    expect(savedDocs[`users/${TARGET}`].active).toBe(true);
  });

  it("denies an already-suspended actor (concurrent cross-suspension cannot consume the last actor)", async () => {
    savedDocs[`users/${ACTOR}`].active = false;
    await expect(
      setStaffActive({ targetUid: TARGET, active: false }, BRAND_CALLER)
    ).rejects.toMatchObject({ statusCode: 403, code: "ACTOR_SUSPENDED" });
    expect(savedDocs[`users/${TARGET}`].active).toBe(true);
  });

  it("denies an actor marked suspended in admins/{uid} even when users/{uid}.active is stale true", async () => {
    savedDocs[`admins/${ACTOR}`].active = false;
    savedDocs[`users/${ACTOR}`].active = true;
    await expect(
      setStaffActive({ targetUid: TARGET, active: false }, BRAND_CALLER)
    ).rejects.toMatchObject({ statusCode: 403, code: "ACTOR_SUSPENDED" });
    expect(savedDocs[`users/${TARGET}`].active).toBe(true);
    expect(auditWrites).toHaveLength(0);
  });

  it("denies a missing target profile (fail closed, no partial state)", async () => {
    delete savedDocs[`users/${TARGET}`];
    await expect(
      setStaffActive({ targetUid: TARGET, active: false }, BRAND_CALLER)
    ).rejects.toMatchObject({ statusCode: 404, code: "TARGET_PROFILE_MISSING" });
    expect(auditWrites).toHaveLength(0);
  });

  it("refuses to suspend a customer account (staff only)", async () => {
    savedDocs[`users/${TARGET}`] = { role: "customer", active: true };
    await expect(
      setStaffActive({ targetUid: TARGET, active: false }, BRAND_CALLER)
    ).rejects.toMatchObject({ statusCode: 409, code: "TARGET_NOT_STAFF" });
    expect(auditWrites).toHaveLength(0);
  });

  it("is idempotent: repeating the same value writes no second audit row but still retries revocation", async () => {
    savedDocs[`users/${TARGET}`].active = false;
    const res = await setStaffActive({ targetUid: TARGET, active: false }, BRAND_CALLER);
    expect(res.changed).toBe(false);
    expect(auditWrites).toHaveLength(0);
    // A failed revocation used to be a one-shot chance: the idempotent retry
    // (changed:false) skipped revokeRefreshTokens forever. Every suspension
    // call now re-attempts it; revocation is idempotent and harmless.
    expect(authCalls).toHaveLength(1);
    expect(authCalls[0].fn).toBe("revokeRefreshTokens");
  });

  it("never fails the suspension when token revocation throws, but reports it honestly", async () => {
    state.throwOnRevoke = true;
    const res = await setStaffActive({ targetUid: TARGET, active: false }, BRAND_CALLER);
    expect(res.success).toBe(true);
    expect(savedDocs[`users/${TARGET}`].active).toBe(false);
    expect(auditWrites).toHaveLength(1);
    // Not a silent warning: the caller sees the failed revocation.
    expect(res.revocation.status).toBe("failed");
    expect(res.warnings.some((w) => w.startsWith("refresh_token_revocation_failed"))).toBe(true);
  });

  it("refuses with a typed 409 when the users profile and admins registry disagree", async () => {
    savedDocs[`admins/${TARGET}`] = { role: "branch_owner", branchIds: ["b1"] };

    await expect(
      setStaffActive({ targetUid: TARGET, active: false }, BRAND_CALLER)
    ).rejects.toMatchObject({ statusCode: 409, code: "TARGET_ROLE_DIVERGENCE" });

    // Neither authority was acted on.
    expect(savedDocs[`users/${TARGET}`].active).toBe(true);
    expect(savedDocs[`admins/${TARGET}`].active).toBeUndefined();
    expect(auditWrites).toHaveLength(0);
  });

  it("mirrors the active flag into the admins registry the middleware reads", async () => {
    savedDocs[`admins/${TARGET}`] = { role: "branch_staff", branchIds: ["b1"] };

    await setStaffActive({ targetUid: TARGET, active: false }, BRAND_CALLER);
    expect(savedDocs[`admins/${TARGET}`].active).toBe(false);

    await setStaffActive({ targetUid: TARGET, active: true }, BRAND_CALLER);
    expect(savedDocs[`admins/${TARGET}`].active).toBe(true);
  });

  it("does not revoke when a reactivation landed after the transaction", async () => {
    state.reactivateAfterCommit = `users/${TARGET}`;

    const res = await setStaffActive({ targetUid: TARGET, active: false }, BRAND_CALLER);

    expect(res.revocation.status).toBe("skipped");
    expect(authCalls).toHaveLength(0);
    // The concurrent reactivation is the surviving state.
    expect(savedDocs[`users/${TARGET}`].active).toBe(true);
  });

  it("releases the suspended operator's device topics and detaches the token", async () => {
    savedDocs[`admins/${TARGET}`] = { role: "branch_staff", branchIds: ["b1"] };
    savedDocs["device_tokens/tok_1"] = { userId: TARGET };
    savedDocs[`users/${TARGET}`].fcmTokens = ["tok_1"];

    const res = await setStaffActive({ targetUid: TARGET, active: false }, BRAND_CALLER);

    expect(res.notificationCleanup.removedTokens).toBe(1);
    expect(savedDocs["device_tokens/tok_1"]).toBeUndefined();
    expect(savedDocs[`users/${TARGET}`].fcmTokens).toEqual([]);
    // branch_staff never held the cross-branch tickets_escalated audience
    // (brand/support/regional only) — only its branch topics are released.
    expect(topicCalls.map((c) => c.topic).sort()).toEqual([
      "branch_b1_orders",
      "branch_b1_tickets",
    ]);
  });

  it.each(["branchId", "assignedStoreId"])(
    "releases legacy %s branch topics and detaches the token on suspension",
    async (legacyField) => {
      savedDocs[`admins/${TARGET}`] = { role: "branch_staff", [legacyField]: "b1" };
      savedDocs[`users/${TARGET}`] = { role: "branch_staff", active: true, [legacyField]: "b1" };
      savedDocs["device_tokens/tok_1"] = { userId: TARGET };
      savedDocs[`users/${TARGET}`].fcmTokens = ["tok_1"];

      const res = await setStaffActive({ targetUid: TARGET, active: false }, BRAND_CALLER);

      expect(res.notificationCleanup.removedTokens).toBe(1);
      expect(res.notificationCleanup.releasedTopics.sort()).toEqual([
        "branch_b1_orders",
        "branch_b1_tickets",
      ]);
      expect(savedDocs["device_tokens/tok_1"]).toBeUndefined();
      expect(savedDocs[`users/${TARGET}`].fcmTokens).toEqual([]);
      expect(topicCalls.map((c) => c.topic).sort()).toEqual([
        "branch_b1_orders",
        "branch_b1_tickets",
      ]);
    }
  );

  it("ignores stale legacy singular fields when an authoritative branchIds array is present", async () => {
    savedDocs[`admins/${TARGET}`] = {
      role: "branch_staff",
      branchIds: ["b1"],
      branchId: "b2",
    };
    savedDocs[`users/${TARGET}`] = {
      role: "branch_staff",
      active: true,
      branchIds: ["b1"],
      branchId: "b2",
      fcmTokens: ["tok_1"],
    };
    savedDocs["device_tokens/tok_1"] = { userId: TARGET };

    const res = await setStaffActive({ targetUid: TARGET, active: false }, BRAND_CALLER);

    expect(res.notificationCleanup.removedTokens).toBe(1);
    expect(res.notificationCleanup.releasedTopics.sort()).toEqual([
      "branch_b1_orders",
      "branch_b1_tickets",
    ]);
    expect(savedDocs["device_tokens/tok_1"]).toBeUndefined();
  });

  it("does not touch role, branchIds or claims while changing active", async () => {
    await setStaffActive({ targetUid: TARGET, active: false }, BRAND_CALLER);
    expect(savedDocs[`users/${TARGET}`].role).toBe("branch_staff");
    expect(savedDocs[`users/${TARGET}`].branchIds).toEqual(["b1"]);
    expect(savedDocs[`users/${TARGET}`].active).toBe(false);
  });

  it("rejects an actorUid smuggled through the request body (strict schema)", async () => {
    await expect(
      setStaffActive({ targetUid: TARGET, active: false, actorUid: "someone_else" }, BRAND_CALLER)
    ).rejects.toThrow();
    expect(savedDocs[`users/${TARGET}`].active).toBe(true);
  });
});
