import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Cash/UPI stamp lanes gate on the terminal status meta. That meta must be
 * derived from the transactional (fresh) snapshot, not the pre-transaction
 * read: a fulfillment correction landing between the two reads must not
 * write DELIVERED, skip the counter-UPI completion stamp (the sale would
 * never become settlement-countable), or stamp counter cash through the
 * COD lane without its counter_handover evidence.
 */
const h = vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  process.env.OTP_HMAC_SECRET = "hermetic_fresh_meta_secret";
  const docs = new Map<string, any>();
  // Simulated concurrent correction: applied on the FIRST transactional
  // read of the order, i.e. after bumpOrderStatus's pre-read already ran.
  const corrections = new Map<string, Record<string, any>>();
  const copy = (value: any) => (value === undefined ? undefined : structuredClone(value));
  const apply = (path: string, data: any, merge?: boolean) => {
    docs.set(path, merge ? { ...(docs.get(path) ?? {}), ...copy(data) } : copy(data));
  };
  const ref = (collection: string, id: string) => ({
    id,
    path: `${collection}/${id}`,
    get: async () => ({
      exists: docs.has(`${collection}/${id}`),
      id,
      data: () => copy(docs.get(`${collection}/${id}`)),
      ref: ref(collection, id),
    }),
    set: async (data: any, options?: { merge?: boolean }) => apply(`${collection}/${id}`, data, options?.merge),
    update: async (data: any) => apply(`${collection}/${id}`, data, true),
    create: async (data: any) => {
      const path = `${collection}/${id}`;
      if (docs.has(path)) throw new Error("already exists");
      apply(path, data, false);
    },
  });
  const db: any = {
    collection: (name: string) => ({ doc: (id: string) => ref(name, id) }),
    runTransaction: async (callback: (tx: any) => Promise<any>) => {
      const pending: Array<() => void> = [];
      const result = await callback({
        get: async (reference: any) => {
          const correction = corrections.get(reference.path);
          if (correction) {
            corrections.delete(reference.path);
            docs.set(reference.path, { ...docs.get(reference.path), ...correction });
          }
          return reference.get();
        },
        set: (reference: any, data: any, options?: { merge?: boolean }) =>
          pending.push(() => apply(reference.path, data, options?.merge)),
        create: (reference: any, data: any) => pending.push(() => {
          if (docs.has(reference.path)) throw new Error("already exists");
          apply(reference.path, data, false);
        }),
        update: (reference: any, data: any) => pending.push(() => apply(reference.path, data, true)),
      });
      for (const write of pending) write();
      return result;
    },
  };
  return { docs, corrections, db, reset: () => { docs.clear(); corrections.clear(); } };
});

vi.mock("../src/core/firebase", () => ({ db: h.db }));
vi.mock("firebase-admin", () => {
  const firestore: any = vi.fn(() => h.db);
  firestore.FieldValue = {
    serverTimestamp: () => "SERVER_TS",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
    delete: () => "DELETE",
  };
  return {
    default: { firestore, auth: vi.fn(() => ({})), messaging: vi.fn(() => ({})), initializeApp: vi.fn(), apps: [{ name: "mock" }] },
    firestore,
    auth: vi.fn(() => ({})),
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
vi.mock("../src/core/errors", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/core/errors")>()),
  captureErrorSnapshot: vi.fn(async () => "hermetic_error_snapshot"),
}));

import { bumpOrderStatus } from "../src/modules/orders/orderStatus";

const NOW = Date.UTC(2026, 8, 1, 18, 40, 0);
const ENTRY_MS = Date.UTC(2026, 7, 31, 18, 20, 0);
const TAKEAWAY = { orderType: "takeaway", fulfillment: "takeaway", fulfillmentType: "takeaway" };

beforeEach(() => {
  h.reset();
  vi.spyOn(Date, "now").mockReturnValue(NOW);
});
afterEach(() => vi.restoreAllMocks());

describe("cash/UPI stamps keyed on the fresh snapshot meta", () => {
  it("stamps counter-UPI completion when fulfillment corrects to takeaway inside the transaction", async () => {
    // Pre-read sees no fulfillment fields (defaults to delivery/DELIVERED);
    // the transactional snapshot carries the takeaway correction.
    h.docs.set("orders/ord_upi", {
      branchId: "b1",
      customerId: "cust_walkin",
      status: { code: "READY_FOR_PICKUP", terminal: false },
      paymentMethod: "upi",
      paymentStatus: "completed",
      payment: { method: "upi", status: "completed" },
      counterUpiCollectedPaise: 10900,
      pricing: { grandTotal: 109 },
      settlementEffectiveAtMs: ENTRY_MS,
    });
    h.corrections.set("orders/ord_upi", TAKEAWAY);

    await bumpOrderStatus({ orderId: "ord_upi", status: "delivered" });

    const o = h.docs.get("orders/ord_upi");
    expect(o.status.code).toBe("PICKED_UP");
    expect(o.counterUpiCompletedAtMs).toBe(NOW);
    expect(o.settlementEffectiveAtMs).toBe(ENTRY_MS);
    expect(o).not.toHaveProperty("cashCollectedPaise");
  });

  it("stamps counter cash with counter_handover evidence, not via the COD lane", async () => {
    h.docs.set("orders/ord_cash", {
      branchId: "b1",
      customerId: "cust_1",
      status: { code: "READY_FOR_PICKUP", terminal: false },
      paymentChannel: "cash",
      paymentMethod: "cod",
      paymentStatus: "pending",
      payment: { method: "cod", status: "pending" },
      cashDuePaise: 10900,
      pricing: { grandTotal: 109 },
      settlementEffectiveAtMs: ENTRY_MS,
    });
    h.corrections.set("orders/ord_cash", TAKEAWAY);

    await bumpOrderStatus({ orderId: "ord_cash", status: "delivered" });

    const o = h.docs.get("orders/ord_cash");
    expect(o.status.code).toBe("PICKED_UP");
    expect(o.cashCollectedPaise).toBe(10900);
    expect(o.cashCompletedAtMs).toBe(NOW);
    expect(o.receiptEvidence).toMatchObject({ kind: "cash", paise: 10900, source: "counter_handover", handover: "PICKED_UP" });
  });
});
