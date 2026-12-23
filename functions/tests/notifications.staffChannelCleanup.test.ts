import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Suspension/demotion must also release the operator's device notification
 * channels: role/branch claims and the admins/users registry say nothing about
 * FCM topic subscriptions, which live on the device token. These tests drive
 * the REAL cleanup against an in-memory Firestore + messaging double.
 */

const h = vi.hoisted(() => {
  const docs: Record<string, any> = {};
  const unsubscribeCalls: Array<{ token: string; topic: string }> = [];
  const state = { failTopics: new Set<string>(), failTokenRead: new Set<string>() };

  const applyPatch = (path: string, data: Record<string, any>) => {
    const current = docs[path];
    if (!current) throw Object.assign(new Error("NOT_FOUND"), { code: 5 });
    const next: any = { ...current };
    for (const [key, value] of Object.entries(data)) {
      if (value && typeof value === "object" && (value as any).__op === "arrayRemove") {
        next[key] = (current[key] || []).filter(
          (item: unknown) => !(value as any).vals.includes(item)
        );
      } else {
        next[key] = value;
      }
    }
    docs[path] = next;
  };

  const makeQuery = (col: string, filters: Array<[string, string, unknown]>) => {
    const query: any = {
      limit: () => query,
      get: async () => {
        const prefix = `${col}/`;
        const matched = Object.keys(docs)
          .filter((p) => p.startsWith(prefix) && !p.slice(prefix.length).includes("/"))
          .filter((p) =>
            filters.every(([field, op, value]) =>
              op === "array-contains"
                ? Array.isArray(docs[p][field]) && docs[p][field].includes(value)
                : docs[p][field] === value
            )
          );
        return {
          docs: matched.map((p) => ({
            id: p.slice(prefix.length),
            data: () => docs[p],
            ref: {
              path: p,
              update: async (data: Record<string, any>) => applyPatch(p, data),
            },
          })),
          size: matched.length,
        };
      },
    };
    return query;
  };

  const db: any = {
    collection: (col: string) => ({
      doc: (id: string) => ({
        path: `${col}/${id}`,
        get: async () => {
          if (state.failTokenRead.has(`${col}/${id}`)) {
            throw Object.assign(new Error("unavailable"), { code: "unavailable" });
          }
          return {
            exists: docs[`${col}/${id}`] !== undefined,
            data: () => docs[`${col}/${id}`],
          };
        },
        delete: async () => {
          delete docs[`${col}/${id}`];
        },
        update: async (data: Record<string, any>) => applyPatch(`${col}/${id}`, data),
      }),
      where: (field: string, op: string, value: unknown) =>
        makeQuery(col, [[field, op, value]]),
    }),
    runTransaction: async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        delete: (ref: any) => ref.delete(),
        update: (ref: any, data: any) => ref.update(data),
      }),
  };

  const messaging = {
    unsubscribeFromTopic: vi.fn(async (token: string, topic: string) => {
      unsubscribeCalls.push({ token, topic });
      if (state.failTopics.has(topic)) throw new Error("messaging/down");
      return { failureCount: 0, successCount: 1 };
    }),
  };

  return { docs, unsubscribeCalls, state, db, messaging };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    arrayRemove: (...vals: unknown[]) => ({ __op: "arrayRemove", vals }),
    delete: () => "MOCK_DELETE",
  };
  const firestoreFn: any = vi.fn(() => h.db);
  firestoreFn.FieldValue = FieldValue;
  return {
    default: {
      firestore: firestoreFn,
      auth: vi.fn(() => ({})),
      messaging: vi.fn(() => h.messaging),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore: firestoreFn,
    auth: vi.fn(() => ({})),
    messaging: vi.fn(() => h.messaging),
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
  db: h.db,
  auth: {},
  messaging: h.messaging,
}));

import {
  releaseStaffNotificationChannels,
  staleStaffTopics,
} from "../src/modules/notifications/staffChannelCleanup";

describe("staff notification channel cleanup", () => {
  beforeEach(() => {
    for (const key of Object.keys(h.docs)) delete h.docs[key];
    h.unsubscribeCalls.length = 0;
    h.state.failTopics.clear();
    h.state.failTokenRead.clear();
    h.messaging.unsubscribeFromTopic.mockClear();
  });

  it("derives stale topics for a demotion to customer", () => {
    // tickets_escalated is brand/support/regional-scoped now, so a previous
    // branch_owner scope never justified it — only its branch topics go stale.
    expect(
      staleStaffTopics(
        { role: "branch_owner", branchIds: ["b1"] },
        { role: "customer", branchIds: ["b1"] }
      ).sort()
    ).toEqual(["branch_b1_orders", "branch_b1_tickets"]);
  });

  it("derives only the dropped branch topics on a scope reduction", () => {
    expect(
      staleStaffTopics(
        { role: "branch_owner", branchIds: ["b1", "b2"] },
        { role: "branch_owner", branchIds: ["b1"] }
      ).sort()
    ).toEqual(["branch_b2_orders", "branch_b2_tickets"]);
  });

  it("derives brand-only topics on a demotion from brand_owner", () => {
    const stale = staleStaffTopics(
      { role: "brand_owner", branchIds: [], isBrandAdmin: true },
      { role: "branch_staff", branchIds: [] }
    );
    // A demotion to branch_staff loses the whole brand tier INCLUDING the
    // cross-branch tickets_escalated audience (brand/support/regional only).
    expect(stale.sort()).toEqual(["regional_managers", "superadmins", "tickets_escalated"]);
  });

  it("unsubscribes every token from the released topics and detaches it", async () => {
    h.docs["device_tokens/tokA"] = { userId: "u1" };
    h.docs["device_tokens/tokB"] = { userId: "u1" };
    h.docs["users/u1"] = { fcmTokens: ["tokA", "tokB"] };

    const result = await releaseStaffNotificationChannels({
      uid: "u1",
      previous: { role: "branch_owner", branchIds: ["b1"] },
      next: null,
    });

    expect(result.status).toBe("succeeded");
    expect(result.matchedTokens).toBe(2);
    expect(result.removedTokens).toBe(2);
    expect(h.docs["device_tokens/tokA"]).toBeUndefined();
    expect(h.docs["device_tokens/tokB"]).toBeUndefined();
    expect(h.docs["users/u1"].fcmTokens).toEqual([]);
    // 2 branch topics x 2 tokens (branch_owner never held tickets_escalated).
    expect(h.unsubscribeCalls).toHaveLength(4);
    expect(new Set(h.unsubscribeCalls.map((c) => c.topic))).toEqual(
      new Set(["branch_b1_orders", "branch_b1_tickets"])
    );
  });

  it("keeps a tracked topic the reduced scope still justifies", async () => {
    // The ledger is a superset (a brand/support token can hold a branch topic
    // the scope diff cannot enumerate). A scope reduction from [b1,b2] to [b1]
    // must not unsubscribe b1's KOT merely because it is in the ledger.
    h.docs["device_tokens/tokA"] = {
      userId: "u1",
      topics: ["branch_b1_orders", "branch_b2_orders"],
    };
    h.docs["users/u1"] = { fcmTokens: ["tokA"] };

    const result = await releaseStaffNotificationChannels({
      uid: "u1",
      previous: { role: "branch_owner", branchIds: ["b1", "b2"] },
      next: { role: "branch_owner", branchIds: ["b1"] },
    });

    const released = h.unsubscribeCalls.map((c) => c.topic);
    expect(released).toContain("branch_b2_orders");
    expect(released).not.toContain("branch_b1_orders");
    expect(result.status).toBe("succeeded");
  });

  it("keeps branch subscriptions when the demotion target is still a brand admin", async () => {
    // A brand admin may subscribe to any branch topic (sees-all), so a branch
    // topic in the ledger remains justified even though the scope list cannot
    // enumerate it.
    h.docs["device_tokens/tokA"] = {
      userId: "u1",
      topics: ["branch_b1_orders"],
    };
    h.docs["users/u1"] = { fcmTokens: ["tokA"] };

    const result = await releaseStaffNotificationChannels({
      uid: "u1",
      previous: { role: "branch_owner", branchIds: ["b1"] },
      next: { role: "brand_owner", isBrandAdmin: true },
    });

    expect(result.status).toBe("succeeded");
    expect(result.removedTokens).toBe(0);
    expect(h.unsubscribeCalls).toHaveLength(0);
    expect(h.docs["device_tokens/tokA"]).toBeDefined();
  });

  it("is a no-op when the scope did not shrink", async () => {    h.docs["device_tokens/tokA"] = { userId: "u1" };
    const result = await releaseStaffNotificationChannels({
      uid: "u1",
      previous: { role: "branch_staff", branchIds: ["b1"] },
      next: { role: "branch_owner", branchIds: ["b1", "b2"] },
    });
    expect(result.status).toBe("skipped");
    expect(h.docs["device_tokens/tokA"]).toBeDefined();
    expect(h.unsubscribeCalls).toHaveLength(0);
  });

  it("keeps device_tokens rows when a topic unsubscribe fails so a retry can clean them", async () => {
    h.docs["device_tokens/tokA"] = { userId: "u1" };
    h.docs["device_tokens/tokB"] = { userId: "u1" };
    h.docs["users/u1"] = { fcmTokens: ["tokA", "tokB"] };
    h.state.failTopics.add("branch_b1_orders");

    const result = await releaseStaffNotificationChannels({
      uid: "u1",
      previous: { role: "branch_owner", branchIds: ["b1"] },
      next: null,
    });

    expect(result.status).toBe("failed");
    expect(result.topicUnsubscribeFailures).toBe(2);
    expect(result.removedTokens).toBe(0);
    // Unregistering a token after a failed unsubscribe made the residual FCM
    // topic subscription unreachable (no token left for a retry). Keep both
    // the ledger rows and the user's fan-out list intact.
    expect(h.docs["device_tokens/tokA"]).toBeDefined();
    expect(h.docs["device_tokens/tokB"]).toBeDefined();
    expect(h.docs["users/u1"].fcmTokens).toEqual(["tokA", "tokB"]);

    // Once FCM recovers, retry releases the topics and detaches the tokens.
    h.state.failTopics.clear();
    h.unsubscribeCalls.length = 0;
    const retried = await releaseStaffNotificationChannels({
      uid: "u1",
      previous: { role: "branch_owner", branchIds: ["b1"] },
      next: null,
    });
    expect(retried.status).toBe("succeeded");
    expect(retried.removedTokens).toBe(2);
    expect(h.docs["device_tokens/tokA"]).toBeUndefined();
    expect(h.docs["device_tokens/tokB"]).toBeUndefined();
  });

  it("does not detach a token when FCM reports a failed unsubscribe instead of throwing", async () => {
    h.docs["device_tokens/tokA"] = { userId: "u1" };
    h.docs["users/u1"] = { fcmTokens: ["tokA"] };
    h.messaging.unsubscribeFromTopic.mockImplementationOnce(async () => ({
      successCount: 0,
      failureCount: 1,
    }));

    const result = await releaseStaffNotificationChannels({
      uid: "u1",
      previous: { role: "branch_owner", branchIds: ["b1"] },
      next: null,
    });

    expect(result.status).toBe("failed");
    expect(result.topicUnsubscribeFailures).toBe(1);
    expect(result.removedTokens).toBe(0);
    expect(h.docs["device_tokens/tokA"]).toBeDefined();
  });

  it("reports a token whose detach fails without losing the others", async () => {
    h.docs["device_tokens/tokA"] = { userId: "u1" };
    h.docs["device_tokens/tokB"] = { userId: "u1" };
    h.docs["users/u1"] = { fcmTokens: ["tokA", "tokB"] };
    h.state.failTokenRead.add("device_tokens/tokA");

    const result = await releaseStaffNotificationChannels({
      uid: "u1",
      previous: { role: "branch_owner", branchIds: ["b1"] },
      next: null,
    });

    expect(result.status).toBe("failed");
    expect(result.tokenRemovalFailures).toBe(1);
    expect(result.removedTokens).toBe(1);
    expect(h.docs["device_tokens/tokA"]).toBeDefined();
    expect(h.docs["device_tokens/tokB"]).toBeUndefined();
  });
});
