import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

/**
 * Contract fix (1): a customer confirmation whose push fails must never burn
 * its exactly-once lease, or the redelivery writes a DUPLICATE inbox row.
 *
 * The old path called `sendMulticastFcm(..., { critical: true })`: the shared
 * sender persisted the inbox row FIRST and then threw on the zero-delivery
 * outcome, so the throw discarded the honest report. The catch returned
 * `{ delivered: false, inboxPersisted: false }`, the caller released the
 * lease, and a redelivered event claimed again — a second inbox row for one
 * confirmation.
 *
 * These tests drive the REAL status-change handler and the REAL multicast
 * sender (production env, mocked transport) against an in-memory Firestore
 * fake: a failing transport with a registered token must leave exactly ONE
 * inbox row, report `inboxPersisted: true`, keep the lease (marked sent via
 * `inbox_only`, never released), and a second trigger run must not duplicate
 * the row or re-send. The zero-token path is pinned unchanged.
 */
const h = vi.hoisted(() => {
  const docs = new Map<string, any>();
  /** Inbox rows, keyed `${uid}/${ref}`. */
  const inbox = new Map<string, any>();
  /** device_tokens ledger: token -> owner record. */
  const owners = new Map<string, any>();
  /** users/{uid}/device_prefs docs. */
  const prefDocs = new Map<string, any>();
  const fcmCalls: any[] = [];
  let prefsShouldThrow = false;
  let transportShouldThrow = false;
  let inboxQueryShouldThrow = false;

  const copy = (value: any) => (value === undefined ? undefined : structuredClone(value));
  const apply = (path: string, data: any, merge?: boolean) => {
    if (merge && docs.get(path) && typeof docs.get(path) === "object") {
      docs.set(path, { ...docs.get(path), ...copy(data) });
    } else {
      docs.set(path, copy(data));
    }
  };

  function notificationsSub(uid: string, filters: Array<[string, string, any]> = []) {
    const matches = (row: any) =>
      filters.every(([field, op, value]) => (op === "==" ? row?.[field] === value : false));
    const api: any = {
      doc: (ref: string) => ({
        set: async (row: any) => {
          inbox.set(`${uid}/${ref}`, copy(row));
        },
        update: async (patch: any) => {
          const current = inbox.get(`${uid}/${ref}`) || {};
          inbox.set(`${uid}/${ref}`, { ...current, ...copy(patch) });
        },
      }),
      where: (field: string, op: string, value: any) =>
        notificationsSub(uid, [...filters, [field, op, value]]),
      limit: (_n: number) => ({ get: async () => {
        if (inboxQueryShouldThrow) throw new Error("unit inbox query unavailable");
        const rows = [...inbox.entries()]
          .filter(([key]) => key.startsWith(`${uid}/`))
          .map(([key, row]) => ({ id: key.split("/")[1], data: () => copy(row) }))
          .filter((doc) => matches(doc.data()));
        return { docs: rows, empty: rows.length === 0, size: rows.length };
      } }),
    };
    return api;
  }

  const ref = (collection: string, id: string) => {
    const path = `${collection}/${id}`;
    const self: any = {
      id,
      path,
      get: async () => ({ exists: docs.has(path), id, ref: self, data: () => copy(docs.get(path)) }),
      set: async (data: any, options?: { merge?: boolean }) => apply(path, data, options?.merge),
      create: async (data: any) => {
        if (docs.has(path)) throw new Error(`already exists: ${path}`);
        apply(path, data, false);
      },
      delete: async () => {
        docs.delete(path);
      },
      update: async (data: any) => apply(path, data, true),
      collection: (sub: string) => {
        if (collection === "users" && sub === "notifications") return notificationsSub(id);
        if (collection === "users" && sub === "device_prefs") {
          return {
            limit: (_n: number) => ({
              get: async () => {
                if (prefsShouldThrow) throw new Error("unit prefs store unavailable");
                const rows = [...prefDocs.entries()]
                  .filter(([key]) => key.startsWith(`${id}/`))
                  .map(([key, data]) => ({ id: key.split("/")[1], data: () => copy(data) }));
                return { docs: rows, size: rows.length };
              },
            }),
          };
        }
        throw new Error(`unexpected subcollection: ${collection}/${sub}`);
      },
    };
    return self;
  };

  const db: any = {
    collection: (name: string) => {
      if (name === "device_tokens") {
        return { doc: (id: string) => ({ id, path: `device_tokens/${id}` }) };
      }
      if (
        name === "users" ||
        name === "order_notification_receipts" ||
        name === "dev_error_snapshots" ||
        name === "notification_quarantine" ||
        name === "admin_audit_logs"
      ) {
        return { doc: (id: string) => ref(name, id) };
      }
      throw new Error(`unexpected collection: ${name}`);
    },
    getAll: async (...refs: any[]) =>
      refs.map((r: any) => ({ id: r.id, exists: owners.has(r.id), data: () => copy(owners.get(r.id) || {}) })),
    runTransaction: async (callback: (tx: any) => Promise<any>) => {
      const pending: Array<() => void> = [];
      const result = await callback({
        get: async (reference: any) => reference.get(),
        set: (reference: any, data: any, options?: { merge?: boolean }) =>
          pending.push(() => apply(reference.path, data, options?.merge)),
        create: (reference: any, data: any) =>
          pending.push(() => {
            if (docs.has(reference.path)) throw new Error(`already exists: ${reference.path}`);
            apply(reference.path, data, false);
          }),
        delete: (reference: any) => pending.push(() => docs.delete(reference.path)),
        update: (reference: any, data: any) => pending.push(() => apply(reference.path, data, true)),
      });
      for (const write of pending) write();
      return result;
    },
  };

  const messaging = {
    send: vi.fn(async () => "unit_message_id"),
    sendEachForMulticast: vi.fn(async (payload: any) => {
      fcmCalls.push(payload);
      if (transportShouldThrow) throw new Error("unit transport down");
      return {
        successCount: 0,
        failureCount: payload.tokens.length,
        responses: payload.tokens.map(() => ({ success: false, error: { code: "unit-unavailable" } })),
      };
    }),
  };

  return {
    docs,
    inbox,
    owners,
    prefDocs,
    fcmCalls,
    db,
    messaging,
    setPrefsShouldThrow: (value: boolean) => {
      prefsShouldThrow = value;
    },
    setTransportShouldThrow: (value: boolean) => {
      transportShouldThrow = value;
    },
    setInboxQueryShouldThrow: (value: boolean) => {
      inboxQueryShouldThrow = value;
    },
    inboxRowsFor: (uid: string) =>
      [...inbox.entries()].filter(([key]) => key.startsWith(`${uid}/`)),
  };
});

vi.mock("../src/core/firebase", () => ({ db: h.db, auth: {}, messaging: h.messaging }));
vi.mock("firebase-admin", () => {
  const firestore: any = vi.fn(() => h.db);
  firestore.FieldValue = {
    serverTimestamp: () => "SERVER_TS",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
    arrayRemove: (...tokens: string[]) => ({ remove: tokens }),
    delete: () => "DELETE",
  };
  firestore.FieldPath = { documentId: () => "__name__" };
  return {
    default: { firestore, auth: vi.fn(() => ({})), messaging: vi.fn(() => ({})), initializeApp: vi.fn(), apps: [{ name: "mock" }] },
    firestore, auth: vi.fn(() => ({})), messaging: vi.fn(() => ({})), initializeApp: vi.fn(), apps: [{ name: "mock" }],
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

// The kitchen chime is out of scope here: it always "succeeds" so only the
// customer confirmation path exercises the failing transport. The multicast
// sender under test stays REAL, with one per-test seam: `lateThrow` faults it
// AFTER the real send persisted the inbox row, proving the caller never burns
// a lease a row already covers.
const senderCtl = vi.hoisted(() => ({ lateThrow: false }));

vi.mock("../src/modules/notifications/fcmClient", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    sendFcmMessage: vi.fn(async () => true),
    sendMulticastFcm: async (...args: any[]) => {
      const result = await (actual.sendMulticastFcm as any)(...args);
      if (senderCtl.lateThrow) throw new Error("unit late sender fault");
      return result;
    },
  };
});

vi.mock("../src/modules/petpooja/orderPush", () => ({
  pushKotForServerCashOrderOnCreate: vi.fn(async () => null),
  pushKotForCashOrderOnAccept: vi.fn(async () => null),
  pushOrderToPetpooja: vi.fn(async () => true),
  isCashOrPayAtStoreOrder: vi.fn(() => false),
  isCashKotAcceptTransition: vi.fn(() => false),
  isServerAuthorisedCashOrder: vi.fn(() => false),
}));

vi.mock("../src/core/errors", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, captureErrorSnapshot: vi.fn(async () => "snap") };
});

import { handleOrderStatusChanged } from "../src/modules/notifications/triggers";

const PLACED = { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false };
const CONFIRMED = { code: "CONFIRMED", label: "Order confirmed", kind: "upcoming", terminal: false };

const UID = "cust_online";
const TOKEN = "tok_online_unit";
const ORDER_ID = "ord_draft_1";

const onlineDraft = (over: Record<string, any> = {}) => ({
  id: ORDER_ID,
  orderId: ORDER_ID,
  shortCode: "BG-DRAFT1",
  branchId: "branch_a",
  customerId: UID,
  userId: UID,
  fulfillment: "delivery",
  status: PLACED,
  paymentMethod: "online",
  paymentStatus: "pending",
  payment: { method: "online", label: "Pay Online", status: "pending" },
  totals: { grandTotal: 450 },
  pricing: { grandTotal: 450 },
  ...over,
});

const captured = () => ({
  ...onlineDraft(),
  status: CONFIRMED,
  paymentStatus: "completed",
  paymentChannel: "razorpay",
  payment: { method: "online", status: "completed", razorpayPaymentId: "pay_1", capturedAmountPaise: 45000 },
});

const receiptPath = `order_notification_receipts/${ORDER_ID}__customer_confirmed`;

beforeEach(() => {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("VITEST", "");
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  h.docs.clear();
  h.inbox.clear();
  h.owners.clear();
  h.prefDocs.clear();
  h.fcmCalls.length = 0;
  h.setPrefsShouldThrow(false);
  h.setTransportShouldThrow(false);
  h.setInboxQueryShouldThrow(false);
  senderCtl.lateThrow = false;
  h.docs.set(`users/${UID}`, { fcmTokens: [TOKEN] });
  h.owners.set(TOKEN, { userId: UID, installationId: "inst_1" });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("customer confirmation survives a failing transport without duplicating", () => {
  it("transport fails with a token present -> one inbox row, lease retained, no duplicate on retry", async () => {
    const before = onlineDraft();
    const after = captured();

    await handleOrderStatusChanged(ORDER_ID, before, after);

    // Exactly one inbox row: the honest inbox_only outcome, not a silent miss.
    expect(h.inboxRowsFor(UID)).toHaveLength(1);
    // The lease was NOT released: it is marked sent (inbox covers the
    // customer) so a redelivery cannot claim again.
    const receipt = h.docs.get(receiptPath);
    expect(receipt).toBeDefined();
    expect(receipt.sentAtMs).toBeDefined();
    expect(receipt.deliveredVia).toBe("inbox_only");

    // A redelivered capture event finds the sent receipt and stays silent:
    // no second push attempt, no second inbox row.
    await handleOrderStatusChanged(ORDER_ID, before, after);
    expect(h.fcmCalls).toHaveLength(1);
    expect(h.inboxRowsFor(UID)).toHaveLength(1);
  });

  it("a transport THROW after the inbox write still keeps the single row and the lease", async () => {
    h.setTransportShouldThrow(true);
    const before = onlineDraft();
    const after = captured();

    await handleOrderStatusChanged(ORDER_ID, before, after);
    await handleOrderStatusChanged(ORDER_ID, before, after);

    expect(h.inboxRowsFor(UID)).toHaveLength(1);
    const receipt = h.docs.get(receiptPath);
    expect(receipt).toBeDefined();
    expect(receipt?.deliveredVia).toBe("inbox_only");
  });

  it("a sender fault after the inbox write never burns the lease either", async () => {
    // The real sender persisted the row, then faulted: the report says
    // nothing was kept, but the caller must find the row before releasing.
    senderCtl.lateThrow = true;
    const before = onlineDraft();
    const after = captured();

    await handleOrderStatusChanged(ORDER_ID, before, after);
    await handleOrderStatusChanged(ORDER_ID, before, after);

    expect(h.inboxRowsFor(UID)).toHaveLength(1);
    const receipt = h.docs.get(receiptPath);
    expect(receipt).toBeDefined();
    expect(receipt?.deliveredVia).toBe("inbox_only");
  });

  it("unreadable inbox evidence does not mark the admission notice sent and keeps the lease", async () => {
    // The sender faulted AFTER persisting its row (so the report says no inbox
    // row was kept); the follow-up inbox evidence query then fails too.
    // Unknown evidence must NOT be treated as "found" (the old catch returned
    // true, stamping sentAtMs and losing the notification forever) and must
    // not release the lease either: the claimed lease stays for the sweep.
    h.setInboxQueryShouldThrow(true);
    senderCtl.lateThrow = true;
    const before = onlineDraft();
    const after = captured();

    await handleOrderStatusChanged(ORDER_ID, before, after);

    const receipt = h.docs.get(receiptPath);
    expect(receipt).toBeDefined();
    expect(receipt.sentAtMs).toBeUndefined();
    expect(receipt.deliveredVia).toBeUndefined();
    expect(receipt.leaseUntilMs).toEqual(expect.any(Number));
    // Exactly the one row the sender persisted; nothing was released or
    // double-written, and no delivery proof was claimed.
    expect(h.inboxRowsFor(UID)).toHaveLength(1);
  });

  it("zero tokens still lands in the inbox with no transport call (unchanged)", async () => {
    h.docs.set(`users/${UID}`, { fcmTokens: [] });
    const before = onlineDraft();
    const after = captured();

    await handleOrderStatusChanged(ORDER_ID, before, after);

    expect(h.fcmCalls).toHaveLength(0);
    expect(h.inboxRowsFor(UID)).toHaveLength(1);
    expect(h.docs.get(receiptPath)?.deliveredVia).toBe("inbox_only");
  });
});
