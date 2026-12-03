import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * NOTIFICATION-TRUTH lane, finding 1 (storage half).
 *
 * The storage layer already records `delivery: "no_devices"`, but nothing proved
 * it end to end through `dispatchFCM`. This suite uses the REAL multicast
 * primitive (no mock of fcmClient) so a zero-token recipient must:
 *   - return `delivered: false` (never a false success),
 *   - still persist the inbox row,
 *   - stamp that row `delivery: "no_devices"`.
 *
 * HONESTY LIMIT: in-process document store, no provider SDK, no network.
 */
const h = vi.hoisted(() => {
  const docs = new Map<string, any>();
  const copy = (value: any) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

  const apply = (path: string, data: any) => {
    const base = docs.get(path);
    const out: any = base && typeof base === "object" ? { ...base } : {};
    for (const [key, value] of Object.entries(data)) {
      if (value === "DELETE") delete out[key];
      else out[key] = copy(value);
    }
    docs.set(path, out);
  };

  const docRef = (path: string, id: string): any => {
    const self: any = {
      id,
      path,
      get: async () => ({ exists: docs.has(path), id, ref: self, data: () => copy(docs.get(path)) }),
      set: async (data: any, options?: { merge?: boolean }) => {
        if (options?.merge) apply(path, data);
        else docs.set(path, copy(data));
      },
      update: async (data: any) => apply(path, data),
      delete: async () => void docs.delete(path),
      collection: (sub: string) => colRef(`${path}/${sub}`),
    };
    return self;
  };

  const matches = (value: any, op: string, expected: any) => {
    if (op === "==") return value === expected;
    if (op === "<") return typeof value === "number" && value < expected;
    throw new Error(`unsupported operator ${op}`);
  };

  const query = (prefix: string, clauses: Array<{ field: string; op: string; value: any }>) => {
    const needle = `${prefix}/`;
    const found = [...docs.entries()]
      .filter(([key]) => key.startsWith(needle) && !key.slice(needle.length).includes("/"))
      .filter(([, value]) =>
        clauses.every((clause) => matches(value?.[clause.field], clause.op, clause.value))
      )
      .map(([key, value]) => ({
        id: key.slice(needle.length),
        ref: docRef(prefix, key.slice(needle.length)),
        data: () => copy(value),
      }));
    return { docs: found, size: found.length, empty: found.length === 0 };
  };

  const colRef = (path: string): any => ({
    doc: (id?: string) => {
      const docId = id || `mock_${Math.random().toString(36).slice(2, 8)}`;
      return docRef(`${path}/${docId}`, docId);
    },
    where: (field: string, op: string, value: any) => {
      const clauses = [{ field, op, value }];
      const chain: any = {
        where: (f: string, o: string, v: any) => {
          clauses.push({ field: f, op: o, value: v });
          return chain;
        },
        limit: (_n: number) => ({ get: async () => query(path, clauses) }),
        get: async () => query(path, clauses),
      };
      return chain;
    },
  });

  const db: any = {
    collection: (name: string) => colRef(name),
    getAll: async (...refs: any[]) =>
      refs.map((ref: any) => ({ id: ref.id, exists: docs.has(ref.path), data: () => copy(docs.get(ref.path)) })),
  };

  return { docs, db, reset: () => docs.clear() };
});

vi.mock("../src/core/firebase", () => ({ db: h.db, messaging: {} }));
vi.mock("firebase-admin", () => (
  {
    firestore: {
      FieldValue: {
        serverTimestamp: () => "UNIT_TIMESTAMP",
        increment: (n: number) => n,
        arrayRemove: (...tokens: string[]) => ({ remove: tokens }),
        delete: () => "DELETE",
      },
    },
  }
));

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

import { dispatchFCMWithReport } from "../src/modules/notifications/fcm.service";

beforeEach(() => {
  // The production branch is the only one that reaches the storage layer (the
  // test branch short-circuits), so exercise the real code path.
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("VITEST", "");
  h.reset();
  h.docs.set("users/cust_zero", { fcmTokens: [] });
});

describe("dispatchFCM with a zero-device recipient", () => {
  it("reports no delivery, persists the inbox row, and records no_devices", async () => {
    const report = await dispatchFCMWithReport({
      recipientUid: "cust_zero",
      title: "Order Confirmed!",
      body: "We have your order.",
      data: { type: "order_confirmed", orderId: "ord_zero_1" },
      purpose: "orderUpdates",
    });

    expect(report.delivered).toBe(false);
    expect(report.successCount).toBe(0);
    expect(report.inboxPersisted).toBe(true);

    const inbox = [...h.docs.entries()].filter(([key]) =>
      key.startsWith("users/cust_zero/notifications/")
    );
    expect(inbox).toHaveLength(1);
    const [, row] = inbox[0];
    expect(row.delivery).toBe("no_devices");
    expect(row.targetId).toBe("ord_zero_1");
    expect(row.purpose).toBe("orderUpdates");
  });
});
