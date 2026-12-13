import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Guest/ownerless recipients and the per-send token cap, exercised through
// the REAL fcmClient send path (production env, so no transport stub).
// Firebase + messaging are in-memory; quarantine is spied at the sendGate
// boundary so the refusal is observable without audit/snapshot fan-out.
const h = vi.hoisted(() => {
  const owners = new Map<string, string | undefined>();
  const profiles = new Map<string, string[]>();
  const inbox: Array<{ uid: string; payload: Record<string, unknown> }> = [];
  const updates: Array<{ uid: string; payload: Record<string, any> }> = [];
  const deletions: string[] = [];
  const quarantine = vi.fn(async () => "nq_unit_guest");
  const update = vi.fn(async (uid: string, payload: Record<string, any>) => {
    updates.push({ uid, payload });
    const removed: string[] = payload?.fcmTokens?.remove ?? [];
    profiles.set(uid, (profiles.get(uid) || []).filter((t) => !removed.includes(t)));
  });
  const getAll = vi.fn(async (...refs: Array<{ id: string }>) =>
    refs.map(({ id }) => ({
      id,
      exists: owners.has(id),
      data: () => ({ userId: owners.get(id) }),
    })),
  );
  const send = vi.fn(async ({ tokens }: { tokens: string[] }) => ({
    successCount: tokens.length,
    failureCount: 0,
    responses: tokens.map(() => ({ success: true })),
  }));
  const deviceTokenDoc = (id: string) => ({
    id,
    path: `device_tokens/${id}`,
    get: async () => ({ exists: owners.has(id), data: () => ({ userId: owners.get(id) }) }),
    delete: vi.fn(async () => {
      deletions.push(id);
      owners.delete(id);
    }),
  });
  const db = {
    getAll,
    collection(name: string) {
      if (name === "device_tokens") {
        return { doc: (id: string) => deviceTokenDoc(id) };
      }
      if (name !== "users") throw new Error(`Unexpected test collection: ${name}`);
      return {
        doc(uid: string) {
          return {
            get: async () => ({ exists: true, data: () => ({ fcmTokens: profiles.get(uid) || [] }) }),
            update: (payload: Record<string, any>) => update(uid, payload),
            collection(child: string) {
              if (child === "notifications") {
                return {
                  doc: () => ({
                    set: async (payload: Record<string, unknown>) => {
                      inbox.push({ uid, payload });
                    },
                    update: async () => undefined,
                  }),
                };
              }
              if (child === "device_prefs") {
                return { limit: () => ({ get: async () => ({ docs: [] }) }) };
              }
              throw new Error("Unexpected child collection");
            },
          };
        },
      };
    },
  };
  return { owners, profiles, inbox, updates, deletions, quarantine, update, getAll, send, db };
});

vi.mock("../src/core/firebase", () => ({
  db: h.db,
  messaging: { sendEachForMulticast: h.send },
}));
vi.mock("firebase-admin", () => ({
  firestore: {
    FieldValue: {
      serverTimestamp: () => "UNIT_TIMESTAMP",
      arrayRemove: (...tokens: string[]) => ({ remove: tokens }),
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

vi.mock("../src/modules/notifications/sendGate", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return { ...actual, quarantineSendFailure: h.quarantine };
});

import {
  MAX_TOKENS_PER_SEND,
  persistInboxDoc,
  pushToCustomer,
  sendMulticastFcm,
  writeCustomerInboxDoc,
} from "../src/modules/notifications/fcmClient";

const A = "unit_user_a";
const B = "unit_user_b";
const payload = { notification: { title: "Order update", body: "Your order is ready." } };

beforeEach(() => {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("VITEST", "");
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  h.owners.clear();
  h.profiles.clear();
  h.inbox.length = 0;
  h.updates.length = 0;
  h.deletions.length = 0;
  h.update.mockClear();
  h.getAll.mockClear();
  h.send.mockClear();
  h.quarantine.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("guest/ownerless recipients never write an unreadable inbox row", () => {
  it("customer multicast to cust_walkin quarantines and sends nothing", async () => {
    h.owners.set("unit_walkin_token", "cust_walkin");
    const result = await sendMulticastFcm(["unit_walkin_token"], payload, "cust_walkin", {
      purpose: "orderUpdates",
    });
    expect(result).toMatchObject({ successCount: 0, failureCount: 1, inboxPersisted: false });
    expect(h.inbox).toEqual([]);
    expect(h.send).not.toHaveBeenCalled();
    expect(h.quarantine).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: "customer_recipient_missing",
        recipientUid: "cust_walkin",
        source: "sendMulticastFcm",
      }),
    );
  });

  it("critical customer multicast to a guest recipient throws instead of writing", async () => {
    await expect(
      sendMulticastFcm(["unit_walkin_token"], payload, "guest_abc123", {
        purpose: "orderUpdates",
        critical: true,
      }),
    ).rejects.toThrow(/guest\/ownerless/i);
    expect(h.inbox).toEqual([]);
    expect(h.send).not.toHaveBeenCalled();
  });

  it("persistInboxDoc and the legacy writer refuse guest ids at the chokepoint", async () => {
    const direct = await persistInboxDoc({
      recipientUid: "anonymous",
      title: "Order update",
      body: "Ready",
      purpose: "orderUpdates",
      data: {},
    });
    expect(direct.persisted).toBe(false);
    expect(await writeCustomerInboxDoc("guest_abc123", "Hi", "Body", {})).toBe(false);
    expect(h.inbox).toEqual([]);
    expect(h.quarantine).toHaveBeenCalledWith(
      expect.objectContaining({ recipientUid: "anonymous", source: "persistInboxDoc" }),
    );
  });

  it("pushToCustomer to a walk-in sentinel reports missing_recipient, no inbox, no send", async () => {
    const report = await pushToCustomer("cust_walkin", "Order update", "Ready.", {}, {
      purpose: "orderUpdates",
      badge: 1,
    });
    expect(report).toMatchObject({ attempted: false, inboxPersisted: false, reason: "missing_recipient" });
    expect(h.inbox).toEqual([]);
    expect(h.send).not.toHaveBeenCalled();
  });

  it("a real account recipient is unaffected", async () => {
    h.owners.set("unit_owned", A);
    const result = await sendMulticastFcm(["unit_owned"], payload, A, { purpose: "orderUpdates" });
    expect(result).toMatchObject({ successCount: 1, failureCount: 0 });
    expect(h.inbox).toHaveLength(1);
    expect(h.inbox[0].uid).toBe(A);
    expect(h.quarantine).not.toHaveBeenCalled();
  });
});

describe("per-send token cap", () => {
  it("attempts at most MAX_TOKENS_PER_SEND and counts the overflow as failures", async () => {
    const tokens = Array.from({ length: MAX_TOKENS_PER_SEND + 5 }, (_, i) => `unit_cap_${i}`);
    tokens.forEach((t) => h.owners.set(t, A));
    const result = await sendMulticastFcm(tokens, payload, A, { purpose: "orderUpdates" });
    expect(result.successCount).toBe(MAX_TOKENS_PER_SEND);
    expect(result.failureCount).toBe(5);
    expect(h.send.mock.calls.map((args) => args[0].tokens.length)).toEqual([500, 500, 500, 500]);
    expect(h.getAll.mock.calls.map((args) => args.length)).toEqual([500, 500, 500, 500]);
  });

  it("dedupes before capping so repeats do not consume the budget", async () => {
    const tokens = Array.from({ length: MAX_TOKENS_PER_SEND }, (_, i) => `unit_dup_${i}`);
    tokens.forEach((t) => h.owners.set(t, A));
    const result = await sendMulticastFcm([...tokens, ...tokens.slice(0, 10)], payload, A, {
      purpose: "orderUpdates",
    });
    expect(result).toMatchObject({ successCount: MAX_TOKENS_PER_SEND, failureCount: 0 });
  });
});

describe("prune re-verifies ledger ownership at delete time", () => {
  it("deletes a still-owned dead token but spares one rebound mid-send", async () => {
    h.owners.set("unit_dead", A);
    h.owners.set("unit_rebound", A);
    h.profiles.set(A, ["unit_dead", "unit_rebound"]);
    h.send.mockImplementationOnce(async ({ tokens }: { tokens: string[] }) => {
      // The rebound lands between the ownership read and the prune.
      h.owners.set("unit_rebound", B);
      return {
        successCount: 0,
        failureCount: tokens.length,
        responses: tokens.map(() => ({
          success: false,
          error: { code: "messaging/registration-token-not-registered" },
        })),
      };
    });
    const result = await sendMulticastFcm(["unit_dead", "unit_rebound"], payload, A, {
      purpose: "orderUpdates",
    });
    expect(result.prunedTokens).toEqual(["unit_dead", "unit_rebound"]);
    // Profile scrub is addressed to A's doc only; ledger delete is re-proved.
    expect(h.profiles.get(A)).toEqual([]);
    expect(h.deletions).toEqual(["unit_dead"]);
    expect(h.owners.get("unit_rebound")).toBe(B);
  });
});
