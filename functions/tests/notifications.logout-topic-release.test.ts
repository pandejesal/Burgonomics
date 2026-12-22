/**
 * Logout must release the FCM topic subscriptions the token actually holds.
 *
 * FCM keeps topic membership on the device token, not on `device_tokens/{token}`.
 * Deleting that ledger row without unsubscribing left a logged-out phone
 * receiving a branch's KOT/ticket fan-out with no server-side handle left to
 * release it (and a later account signing in on the same install inherited the
 * subscriptions). The row now records what `/notifications/subscribe` granted,
 * and the owner-gated detach releases exactly that recorded set.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";

const h = vi.hoisted(() => {
  const tokens = new Map<string, Record<string, unknown>>();
  const users = new Map<string, Record<string, unknown>>();
  const unsubscribed: Array<[string, string]> = [];
  const failureCommitted: string[] = [];

  const tokenSnap = (id: string) => {
    const doc = tokens.get(id);
    return doc
      ? { exists: true, data: () => ({ ...doc }) }
      : { exists: false, data: () => ({}) };
  };

  const tokenRef = (id: string): any => ({
    __tokenId: id,
    get: async () => tokenSnap(id),
    __delete: () => {
      tokens.delete(id);
      failureCommitted.push(`delete:${id}`);
    },
  });

  const userQuery = (value: string): any => {
    const run = async () => {
      const docs = [...users.entries()]
        .filter(([, user]) => (user.fcmTokens as string[] | undefined)?.includes(value))
        .map(([id]) => ({
          ref: {
            __userId: id,
            update: async (patch: Record<string, unknown>) => {
              const current = users.get(id) ?? {};
              const remove = (patch.fcmTokens as { vals?: string[] } | undefined)?.vals ?? [];
              users.set(id, {
                ...current,
                fcmTokens: ((current.fcmTokens as string[]) ?? []).filter(
                  (entry) => !remove.includes(entry),
                ),
              });
            },
          },
        }));
      return { docs, size: docs.length };
    };
    return { limit: () => ({ __get: run }), __get: run };
  };

  const fakeDb = {
    runTransaction: async (fn: (tx: any) => Promise<unknown>) => {
      const buffered: Array<() => void> = [];
      const result = await fn({
        get: async (target: any) =>
          typeof target?.__get === "function"
            ? target.__get()
            : typeof target?.get === "function"
              ? target.get()
              : tokenSnap(target?.__tokenId),
        delete: (ref: any) => buffered.push(() => ref.__delete()),
        update: (ref: any, patch: Record<string, unknown>) =>
          buffered.push(() => ref.update(patch)),
        set: (ref: any, patch: Record<string, unknown>) =>
          buffered.push(() => ref.update?.(patch)),
      });
      for (const apply of buffered) apply();
      return result;
    },
    collection(name: string) {
      return {
        doc: (id: string) => {
          if (name === "device_tokens") return tokenRef(id);
          return {
            __userId: id,
            get: async () => ({
              exists: users.has(id),
              data: () => ({ ...(users.get(id) ?? {}) }),
            }),
            update: async (patch: Record<string, unknown>) => {
              users.set(id, { ...(users.get(id) ?? {}), ...patch });
            },
          };
        },
        where: (_field: string, _op: string, value: string) => userQuery(value),
        create: () => undefined,
      };
    },
  };

  return { tokens, users, unsubscribed, fakeDb };
});

vi.mock("../src/core/firebase", () => ({
  db: h.fakeDb,
  messaging: {
    unsubscribeFromTopic: async (token: string, topic: string) => {
      h.unsubscribed.push([token, topic]);
      return { failureCount: 0, successCount: 1 };
    },
  },
}));
vi.mock("firebase-admin", () => ({
  firestore: {
    FieldValue: {
      serverTimestamp: () => "SERVER_TS",
      arrayRemove: (...vals: string[]) => ({ __op: "arrayRemove", vals }),
    },
  },
}));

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

import { unregisterDeviceToken } from "../src/modules/notifications/unregisterToken";

const TOKEN = "tkn_logouttopicrelease00000";
const OWNER = "user_owner";
const STRANGER = "user_stranger";

beforeEach(() => {
  h.tokens.clear();
  h.users.clear();
  h.unsubscribed.length = 0;
});

describe("logout releases the recorded topic subscriptions", () => {
  it("unsubscribes every tracked topic and ignores entries outside the vocabulary", async () => {
    h.tokens.set(TOKEN, {
      userId: OWNER,
      topics: [
        "branch_branch_a_orders",
        "branch_branch_b_tickets",
        "tickets_escalated",
        "not_ours_to_unsubscribe",
      ],
    });
    const result = await unregisterDeviceToken({ token: TOKEN, uid: OWNER });
    expect(result.success).toBe(true);
    expect(h.tokens.has(TOKEN)).toBe(false);
    expect(h.unsubscribed).toEqual([
      [TOKEN, "branch_branch_a_orders"],
      [TOKEN, "branch_branch_b_tickets"],
      [TOKEN, "tickets_escalated"],
    ]);
  });

  it("does not touch FCM when a caller already released the topics", async () => {
    h.tokens.set(TOKEN, { userId: OWNER, topics: ["branch_branch_a_orders"] });
    await unregisterDeviceToken({ token: TOKEN, uid: OWNER, releaseTopics: false });
    expect(h.tokens.has(TOKEN)).toBe(false);
    expect(h.unsubscribed).toEqual([]);
  });

  it("a foreign caller releases nothing and deletes nothing", async () => {
    h.tokens.set(TOKEN, { userId: OWNER, topics: ["branch_branch_a_orders"] });
    const result = await unregisterDeviceToken({ token: TOKEN, uid: STRANGER });
    expect(result.success).toBe(true);
    expect(result.removedFromUsers).toBe(0);
    expect(h.tokens.has(TOKEN)).toBe(true);
    expect(h.unsubscribed).toEqual([]);
  });
});
