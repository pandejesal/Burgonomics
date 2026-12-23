import { describe, it, expect, vi, beforeEach } from "vitest";

// SEC-02: account deletion must erase the customer profile, its address data
// and the user's device tokens, while order documents are retained for
// accounting. Every delete is guarded so one failure cannot skip the rest.
const { mockDb, store, control, calls } = vi.hoisted(() => {
  const store = new Map<string, any>();
  const calls: string[] = [];
  const control = {
    failRecursivePath: "",
    failDeletePath: "",
    failUnsubscribe: false,
    unsubscribeCalls: [] as string[],
  };

  const subcollectionNames = (parentPath: string): string[] => {
    const names = new Set<string>();
    for (const p of store.keys()) {
      if (!p.startsWith(`${parentPath}/`)) continue;
      const rest = p.slice(parentPath.length + 1);
      const [name, ...tail] = rest.split("/");
      if (tail.length > 0) names.add(name);
    }
    return [...names];
  };

  /**
   * Chainable collection/query fake. SEC-11's anonymisation step queries
   * `orders` (equality on customerId/userId), `delivery_fee_quotes` (uid),
   * `support_tickets` (customerId) and `chats` (array-contains participantIds)
   * with `.limit()`, `.orderBy()` and `.startAfter()`, so the fake must model
   * those no-ops instead of throwing (a throw would mark the run incomplete).
   */
  function queryRef(path: string, filters: Array<[string, any]> = []) {
    const api: any = {
      path,
      doc: (id: string) => makeDoc(`${path}/${id}`),
      orderBy: () => api,
      limit: () => api,
      startAfter: () => api,
      where: (field: string, _op: string, value: any) =>
        queryRef(path, [...filters, [field, value]]),
      get: async () => {
        const docs = [...store.keys()]
          .filter((p) => {
            if (!p.startsWith(`${path}/`)) return false;
            return !p.slice(path.length + 1).includes("/");
          })
          .filter((p) => filters.every(([field, value]) => store.get(p)?.[field] === value))
          .map((p) => {
            const ref = makeDoc(p);
            return { ...ref, id: p.slice(path.length + 1), ref };
          });
        return { docs };
      },
    };
    return api;
  }

  function collectionRef(path: string) {
    return queryRef(path);
  }

  function applySet(path: string, data: any, options?: any) {
    const next = options?.merge && store.get(path) ? { ...store.get(path) } : {};
    for (const [k, v] of Object.entries(data)) {
      if (v === "MOCK_DELETE") delete next[k];
      else next[k] = v;
    }
    store.set(path, next);
  }

  function makeDoc(path: string) {
    return {
      path,
      get: async () => ({ exists: store.has(path), data: () => store.get(path) }),
      set: async (data: any, options?: any) => {
        applySet(path, data, options);
      },
      update: async (data: any) => {
        applySet(path, data, { merge: true });
      },
      delete: async () => {
        if (control.failDeletePath && control.failDeletePath === path) {
          throw new Error("simulated delete failure");
        }
        store.delete(path);
      },
      collection: (name: string) => collectionRef(`${path}/${name}`),
      listCollections: async () => subcollectionNames(path).map((n) => collectionRef(`${path}/${n}`)),
    };
  }

  const mockDb: any = {
    collection: (name: string) => collectionRef(name),
    batch: () => {
      const ops: Array<() => void> = [];
      return {
        delete: (ref: any) => ops.push(() => store.delete(ref.path)),
        set: (ref: any, data: any, options?: any) => {
          ops.push(() => applySet(ref.path, data, options));
        },
        commit: async () => {
          for (const op of ops) op();
        },
      };
    },
    recursiveDelete: async (ref: any) => {
      if (control.failRecursivePath === ref.path) throw new Error(`cannot delete ${ref.path}`);
      calls.push(ref.path);
      for (const p of [...store.keys()]) {
        if (p === ref.path || p.startsWith(`${ref.path}/`)) store.delete(p);
      }
    },
    // `unregisterDeviceToken` (the owner-gated detach the topic release uses)
    // runs its ownership compare + delete in one transaction; the fake must
    // model that surface or a successful release cannot detach the row.
    runTransaction: async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        delete: (ref: any) => ref.delete?.(),
        set: (ref: any, data: any, options?: any) => ref.set?.(data, options),
        update: (ref: any, data: any) => ref.update?.(data),
      }),
  };

  return { mockDb, store, control, calls };
});

vi.mock("../src/core/firebase", () => ({
  db: mockDb,
  auth: { revokeRefreshTokens: vi.fn(async () => {}) },
  // The cleanup path reaches FCM through this module; without it a vitest
  // access throws ("No messaging export") and every release reports failed.
  messaging: {
    unsubscribeFromTopic: async (token: string, topic: string) => {
      control.unsubscribeCalls.push(`${token}:${topic}`);
      return control.failUnsubscribe
        ? { failureCount: 1, successCount: 0 }
        : { failureCount: 0, successCount: 1 };
    },
  },
}));

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_SERVER_TIMESTAMP",
    delete: () => "MOCK_DELETE",
  };
  // SEC-11's anonymisation pages orders with an orderBy on the document id.
  const FieldPath = { documentId: () => "__name__" };
  const firestoreFn: any = vi.fn(() => mockDb);
  firestoreFn.FieldValue = FieldValue;
  firestoreFn.FieldPath = FieldPath;
  // Account erasure now also deletes support-evidence/{uid}/** from Cloud
  // Storage (evidenceStorage.ts). This suite is about the Firestore deletes, so
  // Storage is an empty prefix: a no-op SUCCESS, not a mocked "everything
  // worked" branch — `deleteFiles` really is asked, and really returns nothing.
  const storageFn: any = vi.fn(() => ({
    bucket: () => ({ name: "mock.firebasestorage.app", deleteFiles: vi.fn(async () => [[]]) }),
  }));
  // FCM topic release seam: the cleanup path asks FCM to unsubscribe the
  // deleted staff account's recorded topics. `control.failUnsubscribe` makes
  // that call fail so the retry path (persisted scope) can be exercised.
  const messagingObj = {
    unsubscribeFromTopic: vi.fn(async (_token: string, topic: string) => {
      control.unsubscribeCalls.push(topic);
      return control.failUnsubscribe
        ? { failureCount: 1, successCount: 0 }
        : { failureCount: 0, successCount: 1 };
    }),
  };
  return {
    default: {
      firestore: firestoreFn,
      auth: vi.fn(() => ({ revokeRefreshTokens: vi.fn(async () => {}) })),
      messaging: vi.fn(() => messagingObj),
      storage: storageFn,
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore: firestoreFn,
    FieldValue,
    FieldPath,
    auth: vi.fn(() => ({ revokeRefreshTokens: vi.fn(async () => {}) })),
    messaging: vi.fn(() => messagingObj),
    storage: storageFn,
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

import { onUserDeletedCleanup } from "../src/modules/auth/triggers";

const seed = () => {
  store.clear();
  calls.length = 0;
  control.failRecursivePath = "";
  store.set("users/u1", {
    phone: "+919800000001",
    email: "a@example.com",
    name: "Ada",
    addresses: [{ line1: "1 Test Road" }],
    fcmTokens: ["tok_1"],
    role: "customer",
  });
  store.set("users/u1/addresses/a1", { line1: "1 Test Road" });
  store.set("users/u1/notifications/n1", { title: "hello" });
  store.set("customers/u1", {
    phone: "+919800000001",
    email: "a@example.com",
    name: "Ada",
    addresses: [{ line1: "1 Test Road" }],
    loyaltyPoints: 10,
  });
  store.set("customers/u1/addresses/a1", { line1: "1 Test Road" });
  store.set("customers/u1/deviceTokens/tok_1", { token: "tok_1" });
  store.set("device_tokens/tok_1", { userId: "u1", token: "tok_1" });
  store.set("device_tokens/tok_2", { userId: "other", token: "tok_2" });
  store.set("orders/ord_1", { customerId: "u1", pricing: { grandTotal: 500 } });
};

describe("onUserDeletedCleanup PII erasure (SEC-02)", () => {
  beforeEach(seed);

  it("erases the customers profile and its subcollections but retains orders", async () => {
    await expect(onUserDeletedCleanup("u1", { email: "a@example.com", phone: "+919800000001" })).resolves.toBe(true);
    expect(store.has("customers/u1")).toBe(false);
    expect(store.has("customers/u1/addresses/a1")).toBe(false);
    expect(store.has("customers/u1/deviceTokens/tok_1")).toBe(false);
    // Tax/accounting records are deliberately kept.
    expect(store.get("orders/ord_1")).toMatchObject({ customerId: "u1" });
  });

  it("strips the retained user profile and its address/notification data", async () => {
    await onUserDeletedCleanup("u1", { email: "a@example.com", phone: "+919800000001" });
    const user = store.get("users/u1");
    expect(user.isDeleted).toBe(true);
    expect(user.phone).toBeUndefined();
    expect(user.email).toBeUndefined();
    expect(user.addresses).toEqual([]);
    expect(user.fcmTokens).toBeUndefined();
    expect(store.has("users/u1/addresses/a1")).toBe(false);
    expect(store.has("users/u1/notifications/n1")).toBe(false);
  });

  it("detaches only the deleted user's device tokens", async () => {
    await onUserDeletedCleanup("u1", { email: "a@example.com", phone: "+919800000001" });
    expect(store.has("device_tokens/tok_1")).toBe(false);
    expect(store.has("device_tokens/tok_2")).toBe(true);
  });

  it("releases a deleted staff account's recorded topics on a retry from the persisted scope", async () => {
    // The cleanup batch destroys admins/{uid} + users.role in the same run, so
    // a retry after a failed unsubscribe could no longer read the scope:
    // the release was skipped and the token rows deleted, leaving live branch
    // subscriptions on a deleted operator's phone with no handle left.
    store.clear();
    control.unsubscribeCalls.length = 0;
    control.failUnsubscribe = true;
    store.set("admins/u_staff", { role: "branch_owner", branchIds: ["b1"] });
    store.set("users/u_staff", { role: "branch_owner", branchIds: ["b1"] });
    store.set("device_tokens/tok_staff", {
      userId: "u_staff",
      token: "tok_staff",
      topics: ["branch_b1_orders"],
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(onUserDeletedCleanup("u_staff", { email: null, phone: null })).resolves.toBe(false);
    // The rows survive a failed release so a retry can still reach them...
    expect(store.has("device_tokens/tok_staff")).toBe(true);
    // ...and the scope is durable for that retry.
    expect(store.get("account_pii_anonymisation/u_staff").pendingTopicReleaseScope).toMatchObject({
      role: "branch_owner",
      branchIds: ["b1"],
    });

    control.failUnsubscribe = false;
    await onUserDeletedCleanup("u_staff", { email: null, phone: null });
    expect(store.has("device_tokens/tok_staff")).toBe(false);
    expect(
      store.get("account_pii_anonymisation/u_staff").pendingTopicReleaseScope,
    ).toBeUndefined();
    // The retry released the recorded topic even though admins/users are gone.
    expect(control.unsubscribeCalls).toContain("tok_staff:branch_b1_orders");
    warn.mockRestore();
  });

  it("is idempotent", async () => {
    await expect(onUserDeletedCleanup("u1", { email: "a@example.com", phone: "+919800000001" })).resolves.toBe(true);
    await expect(onUserDeletedCleanup("u1", { email: "a@example.com", phone: "+919800000001" })).resolves.toBe(true);
  });

  it("logs a partial failure and still runs the remaining deletes", async () => {
    control.failRecursivePath = "customers/u1";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(onUserDeletedCleanup("u1", { email: "a@example.com", phone: "+919800000001" })).resolves.toBe(false);
    // The failed customer tree is the only thing left behind...
    expect(store.has("customers/u1")).toBe(true);
    // ...while the other erasures still happened.
    expect(store.has("device_tokens/tok_1")).toBe(false);
    expect(store.has("users/u1/addresses/a1")).toBe(false);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("never logs the device-token id when one token delete fails (I1)", async () => {
    // `device_tokens` uses the raw FCM token as the document id, so the old
    // `cannot delete device token ${doc.id}` warning wrote a live push
    // credential into the logs on every transient failure.
    control.failDeletePath = "device_tokens/tok_1";
    const warns: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation((...a: unknown[]) => {
      warns.push(a.map(String).join(" "));
    });
    await expect(onUserDeletedCleanup("u1", { email: "a@example.com", phone: "+919800000001" })).resolves.toBe(false);
    expect(warns.length).toBeGreaterThan(0);
    expect(warns.every((w) => !w.includes("tok_1"))).toBe(true);
    expect(warns.some((w) => w.includes("device token"))).toBe(true);
    warn.mockRestore();
  });
});
