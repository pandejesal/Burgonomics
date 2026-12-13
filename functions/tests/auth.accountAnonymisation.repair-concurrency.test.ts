import { describe, expect, it, vi, beforeEach } from "vitest";

/**
 * Review findings (a) + (b) on accountAnonymisation:
 *  (a) Already-marked (`piiAnonymisedAt`) orders were never repaired, so a
 *      legacy marked doc kept address / customer snapshot / item notes /
 *      receipt PII / consent. A marked order must get the same scrub patch
 *      as the marked-ticket repair path (without re-stamping the marker),
 *      and a clean marked order must settle to `{}`.
 *  (b) The ticket timeline (and order items) were written as whole arrays
 *      built from the scan snapshot, clobbering concurrent `arrayUnion`
 *      appends. The writer now rebuilds the patch from a fresh read inside
 *      a transaction immediately before writing.
 *
 * The fake models Firestore optimistic concurrency: `tx.get` snapshots the
 * doc, a queued concurrent append bumps the version after that read, the
 * commit detects contention and re-runs the transaction closure.
 */
const { store, pendingAppends, txAttempts, mockDb } = vi.hoisted(() => {
  const store = new Map<string, any>();
  const versions = new Map<string, number>();
  const pendingAppends: Array<{ path: string; apply: (doc: any) => void }> = [];
  const txAttempts = { count: 0 };
  const bump = (p: string) => versions.set(p, (versions.get(p) || 0) + 1);

  function mergeWrite(target: any, patch: Record<string, any>, mergeOn: boolean): any {
    const next = mergeOn && target ? { ...target } : {};
    for (const [k, v] of Object.entries(patch)) {
      if (v === "__DELETE__") delete next[k];
      else if (v && typeof v === "object" && !Array.isArray(v) && Object.values(v).includes("__DELETE__")) {
        const nested: Record<string, any> = { ...(next[k] || {}) };
        for (const [ik, iv] of Object.entries(v)) {
          if (iv === "__DELETE__") delete nested[ik];
          else nested[ik] = iv;
        }
        next[k] = nested;
      } else next[k] = v;
    }
    return next;
  }

  const docRef = (path: string): any => {
    const ref: any = {
      path,
      id: path.split("/").pop(),
      get: async () => ({ exists: store.has(path), data: () => store.get(path) }),
      set: async (data: any, options?: any) => {
        store.set(path, mergeWrite(store.get(path), data, !!options?.merge));
        bump(path);
      },
      delete: async () => {
        store.delete(path);
      },
      collection: (name: string) => collectionRef(`${path}/${name}`),
      listCollections: async () => [],
    };
    ref.ref = ref;
    return ref;
  };

  function collectionRef(name: string): any {
    const build = (filters: Array<[string, string, any]>): any => {
      const api: any = {
        doc: (id: string) => docRef(`${name}/${id}`),
        orderBy: () => api,
        limit: () => api,
        startAfter: () => api,
        where: (field: string, op: string, value: any) => build([...filters, [field, op, value]]),
        get: async () => {
          const docs = [...store.keys()]
            .filter((p) => p.startsWith(`${name}/`) && !p.slice(name.length + 1).includes("/"))
            .filter((p) =>
              filters.every(([field, op, value]) => {
                const current = store.get(p)?.[field];
                if (op === "array-contains") return Array.isArray(current) && current.includes(value);
                return current === value;
              })
            )
            .map((p) => {
              const ref = docRef(p);
              return { id: ref.id, path: p, data: () => store.get(p), ref };
            });
          return { docs };
        },
      };
      return api;
    };
    return build([]);
  }

  const mockDb: any = {
    collection: (name: string) => collectionRef(name),
    runTransaction: async (fn: (tx: any) => Promise<any>) => {
      for (let attempt = 0; attempt < 5; attempt++) {
        txAttempts.count += 1;
        const readVersions: Record<string, number> = {};
        const writes: Array<{ ref: any; data: any; merge?: boolean }> = [];
        const tx = {
          get: async (ref: any) => {
            const snapData = store.has(ref.path) ? structuredClone(store.get(ref.path)) : undefined;
            if (!(ref.path in readVersions)) readVersions[ref.path] = versions.get(ref.path) || 0;
            // Concurrent append lands after this read, before commit.
            const idx = pendingAppends.findIndex((a) => a.path === ref.path);
            if (idx >= 0) {
              const [append] = pendingAppends.splice(idx, 1);
              append.apply(store.get(ref.path));
              bump(ref.path);
            }
            return { exists: snapData !== undefined, data: () => snapData };
          },
          set: (ref: any, data: any, opts?: any) => writes.push({ ref, data, merge: opts?.merge }),
        };
        const result = await fn(tx);
        const contended = Object.entries(readVersions).some(([p, v]) => (versions.get(p) || 0) !== v);
        if (contended) continue; // Firestore would retry the closure.
        for (const w of writes) await w.ref.set(w.data, w.merge ? { merge: true } : undefined);
        return result;
      }
      throw new Error("mock runTransaction: contention never resolved");
    },
  };
  return { store, pendingAppends, txAttempts, mockDb };
});

vi.mock("../src/core/firebase", () => ({
  db: mockDb,
  auth: { revokeRefreshTokens: vi.fn(async () => {}) },
}));

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_SERVER_TS",
    delete: () => "__DELETE__",
    arrayUnion: (...items: any[]) => ({ __arrayUnion: items }),
    arrayRemove: (...items: any[]) => ({ __arrayRemove: items }),
  };
  const FieldPath = { documentId: () => "__name__" };
  const firestoreFn: any = vi.fn(() => mockDb);
  firestoreFn.FieldValue = FieldValue;
  firestoreFn.FieldPath = FieldPath;
  const storageFn: any = vi.fn(() => ({
    bucket: () => ({ name: "mock.firebasestorage.app", deleteFiles: vi.fn(async () => [[]]) }),
  }));
  return {
    default: { firestore: firestoreFn, FieldValue, FieldPath, storage: storageFn },
    firestore: firestoreFn,
    FieldValue,
    FieldPath,
    storage: storageFn,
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
  anonymiseDeletedUserPii,
  orderAnonymisationPatch,
  ANONYMISED_NAME,
  REDACTED_TEXT,
} from "../src/modules/auth/accountAnonymisation";

const UID = "u_repair_1";

beforeEach(() => {
  store.clear();
  pendingAppends.length = 0;
  txAttempts.count = 0;
});

describe("(a) marked legacy order is repaired", () => {
  const legacyMarked = () => ({
    piiAnonymisedAt: "LEGACY_MARKER",
    updatedAt: "LEGACY_MARKER",
    customerId: UID,
    customerName: "Ada Lovelace",
    customerPhone: "+919800000001",
    address: { line1: "1 Test Road", lat: 21.1, lng: 72.7, contactPhone: "+919800000001" },
    deliveryAddress: { line1: "1 Test Road" },
    customer: { name: "Ada Lovelace", phone: "+919800000001" },
    items: [{ id: "p1", name: "Smash Burger", price: 149, quantity: 1, notes: "no onion" }],
    customerLines: [{ id: "p1", name: "Smash Burger", price: 149, quantity: 1, note: "extra cheese" }],
    cashReceipt: { orderId: "o1", cashDuePaise: 14900, customerName: "Ada Lovelace", address: { line1: "x" } },
    whatsappOptIn: true,
    whatsappOptInAt: "2026-01-01T00:00:00.000Z",
    cancellationReason: "changed my mind, ring 9800000001",
    totals: { grandTotal: 149 },
  });

  it("pure patch: address/customer/items/receipt/consent scrubbed, marker not re-stamped", () => {
    const patch = orderAnonymisationPatch(legacyMarked(), UID);
    expect(patch.address).toEqual({});
    expect(patch.deliveryAddress).toEqual({});
    expect(patch.customer).toEqual({});
    expect(patch.items).toEqual([{ id: "p1", name: "Smash Burger", price: 149, quantity: 1 }]);
    expect(patch.customerLines).toEqual([{ id: "p1", name: "Smash Burger", price: 149, quantity: 1 }]);
    expect(patch.cashReceipt).toMatchObject({ customerName: "__DELETE__", address: "__DELETE__" });
    expect(patch.whatsappOptIn).toBe(false);
    expect(patch.whatsappOptInAt).toBe("__DELETE__");
    expect(patch.customerName).toBe("__DELETE__");
    expect(patch.cancellationReason).toBe(REDACTED_TEXT);
    expect(patch.piiAnonymisedAt).toBeUndefined();
    expect(patch.updatedAt).toBeUndefined();
  });

  it("pure patch: a clean marked order settles to {}", () => {
    expect(
      orderAnonymisationPatch(
        {
          piiAnonymisedAt: "M",
          address: {},
          customer: {},
          items: [{ id: "p1", name: "Burger", price: 1, quantity: 1 }],
          cashReceipt: { cashDuePaise: 100 },
          whatsappOptIn: false,
          totals: { grandTotal: 1 },
        },
        UID
      )
    ).toEqual({});
  });

  it("integration: marked order in store is scrubbed, marker and money preserved", async () => {
    store.set("orders/ord_legacy_marked", legacyMarked());
    const counts = await anonymiseDeletedUserPii(UID);
    const order = store.get("orders/ord_legacy_marked");
    expect(order.address).toEqual({});
    expect(order.customer).toEqual({});
    expect(order.items[0].notes).toBeUndefined();
    expect(order.customerLines[0].note).toBeUndefined();
    expect(order.cashReceipt.customerName).toBeUndefined();
    expect(order.cashReceipt.address).toBeUndefined();
    expect(order.cashReceipt.cashDuePaise).toBe(14900);
    expect(order.whatsappOptIn).toBe(false);
    expect(order.whatsappOptInAt).toBeUndefined();
    expect(order.customerName).toBeUndefined();
    expect(order.piiAnonymisedAt).toBe("LEGACY_MARKER");
    expect(counts.orders).toBe(1);
    expect(JSON.stringify(order)).not.toContain("Ada Lovelace");
  });
});

describe("(b) concurrent appends survive the scrub", () => {
  it("ticket: a staff arrayUnion reply landing mid-transaction is preserved verbatim", async () => {
    store.set("support_tickets/tkt_1", {
      customerId: UID,
      customerName: "Ada Lovelace",
      subject: "Cold food",
      status: "open",
      timeline: [
        { action: "message_added", actorId: UID, actorName: "Ada Lovelace", actorRole: "customer", message: "still cold" },
      ],
    });
    pendingAppends.push({
      path: "support_tickets/tkt_1",
      apply: (doc) =>
        doc.timeline.push({
          action: "message_added",
          actorId: "staff_1",
          actorName: "Ravi (Support)",
          actorRole: "staff",
          message: "concurrent staff reply",
        }),
    });
    const counts = await anonymiseDeletedUserPii(UID);
    const ticket = store.get("support_tickets/tkt_1");
    expect(txAttempts.count).toBeGreaterThan(1); // contention forced a retry/rebuild
    expect(ticket.timeline).toHaveLength(2);
    expect(ticket.timeline[0].actorName).toBe(ANONYMISED_NAME);
    expect(ticket.timeline[0].message).toBe(REDACTED_TEXT);
    expect(ticket.timeline[1]).toMatchObject({
      actorName: "Ravi (Support)",
      message: "concurrent staff reply",
    });
    expect(counts.tickets).toBe(1);
  });

  it("order: a concurrently appended line item is kept (and its note scrubbed)", async () => {
    store.set("orders/ord_1", {
      customerId: UID,
      customerName: "Ada Lovelace",
      items: [{ id: "p1", name: "Smash Burger", price: 149, quantity: 1, notes: "no onion" }],
      totals: { grandTotal: 248 },
    });
    pendingAppends.push({
      path: "orders/ord_1",
      apply: (doc) => doc.items.push({ id: "p2", name: "Fries", price: 99, quantity: 1, notes: "extra salt, call me" }),
    });
    await anonymiseDeletedUserPii(UID);
    const order = store.get("orders/ord_1");
    expect(order.items).toEqual([
      { id: "p1", name: "Smash Burger", price: 149, quantity: 1 },
      { id: "p2", name: "Fries", price: 99, quantity: 1 },
    ]);
    expect(order.customerName).toBeUndefined();
  });
});
