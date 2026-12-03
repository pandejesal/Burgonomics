import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * NOTIFICATION-TRUTH review, finding 1.
 *
 * Failing closed is only safe if the miss is PROVEN. The old arm wrote a
 * `medium` snapshot through the SAME broken store: `captureErrorSnapshot` skips
 * the write when the datastore is unusable and swallows write failures, and a
 * medium snapshot has no alert lane. Net: no receipt, no snapshot row, no alert,
 * event consumed, customer never told.
 *
 * This suite uses the REAL `captureErrorSnapshot` (no core/errors mock) against
 * a datastore where BOTH `order_notification_receipts` and `dev_error_snapshots`
 * throw, with no developer-alert channel configured, and requires the trigger to
 * REJECT so Firestore redelivers the event.
 *
 * HONESTY LIMIT: in-process store, mocked FCM transport, no network.
 */
const h = vi.hoisted(() => {
  // Hoisted so config/env (imported transitively) sees them before it loads.
  process.env.SLACK_DEV_WEBHOOK_URL = "";
  process.env.DISCORD_DEV_WEBHOOK_URL = "";

  const docs = new Map<string, any>();
  const brokenCollections = new Set<string>(["order_notification_receipts", "dev_error_snapshots"]);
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

  const docRef = (collection: string, path: string, id: string): any => {
    const assertWritable = () => {
      if (brokenCollections.has(collection)) {
        throw new Error(`${collection} is unavailable`);
      }
    };
    const self: any = {
      id,
      path,
      get: async () => ({ exists: docs.has(path), id, ref: self, data: () => copy(docs.get(path)) }),
      set: async (data: any, options?: { merge?: boolean }) => {
        assertWritable();
        if (options?.merge) apply(path, data);
        else docs.set(path, copy(data));
      },
      create: async (data: any) => {
        assertWritable();
        if (docs.has(path)) throw new Error("ALREADY_EXISTS");
        docs.set(path, copy(data));
      },
      update: async (data: any) => {
        assertWritable();
        apply(path, data);
      },
      delete: async () => void docs.delete(path),
      collection: (sub: string) => colRef(sub, `${path}/${sub}`),
    };
    return self;
  };

  const colRef = (collection: string, path: string): any => ({
    doc: (id?: string) => {
      const docId = id || `mock_${Math.random().toString(36).slice(2, 8)}`;
      return docRef(collection, `${path}/${docId}`, docId);
    },
    where: () => {
      const empty = { docs: [], size: 0, empty: true };
      const chain: any = {
        where: () => chain,
        orderBy: () => chain,
        limit: () => ({ get: async () => empty }),
        get: async () => empty,
      };
      return chain;
    },
  });

  const db: any = {
    collection: (name: string) => colRef(name, name),
    getAll: async (...refs: any[]) =>
      refs.map((ref: any) => ({ id: ref.id, exists: docs.has(ref.path), data: () => copy(docs.get(ref.path)) })),
    // The receipt store is down: the admission claim cannot be written.
    runTransaction: async () => {
      throw new Error("order_notification_receipts is unavailable");
    },
  };

  return { docs, db, brokenCollections, reset: () => docs.clear() };
});

const sends = vi.hoisted(() => ({ staff: [] as any[], customer: [] as any[] }));

vi.mock("../src/core/firebase", () => ({ db: h.db, auth: {}, messaging: {} }));
vi.mock("firebase-admin", () => {
  const firestore: any = () => h.db;
  firestore.FieldValue = {
    serverTimestamp: () => "SERVER_TS",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
    delete: () => "DELETE",
  };
  return {
    default: { firestore, auth: () => ({}), messaging: () => ({}), initializeApp: () => undefined, apps: [{ name: "mock" }] },
    firestore,
    auth: () => ({}),
    messaging: () => ({}),
    initializeApp: () => undefined,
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

vi.mock("../src/modules/notifications/fcmClient", () => ({
  sendFcmMessage: vi.fn(async (message: any) => {
    sends.staff.push(message);
    return true;
  }),
  sendMulticastFcm: vi.fn(async (tokens: string[], payload: any, uid?: string) => {
    sends.customer.push({ tokens, payload, uid });
    return { successCount: tokens.length, failureCount: 0, prunedTokens: [] };
  }),
  writeCustomerInboxDoc: vi.fn(async () => true),
  getUnreadCount: vi.fn(async () => 0),
  pushToCustomer: vi.fn(async () => undefined),
}));

vi.mock("../src/modules/petpooja/orderPush", () => ({
  pushKotForServerCashOrderOnCreate: vi.fn(async () => null),
  pushKotForCashOrderOnAccept: vi.fn(async () => null),
  pushOrderToPetpooja: vi.fn(async () => true),
  isCashOrPayAtStoreOrder: vi.fn(() => false),
  isCashKotAcceptTransition: vi.fn(() => false),
  isServerAuthorisedCashOrder: vi.fn(() => false),
}));

// NOTE: `../src/core/errors` is deliberately NOT mocked — the failure this test
// covers lives inside the real `captureErrorSnapshot`.
import { onOrderCreatedNotificationTrigger } from "../src/modules/notifications/triggers";

const PLACED = { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false };

const cashOrder = (orderId: string) => ({
  id: orderId,
  orderId,
  shortCode: "BG-PROOF",
  branchId: "branch_a",
  customerId: "cust_cash",
  userId: "cust_cash",
  fulfillment: "takeaway",
  status: PLACED,
  paymentMethod: "cod",
  paymentStatus: "pending",
  payment: { method: "cod", label: "Pay at Store", status: "pending" },
  paymentChannel: "cash",
  cashDuePaise: 45000,
  totals: { grandTotal: 450 },
  pricing: { grandTotal: 450 },
});

async function runCreateTrigger(order: any) {
  await (onOrderCreatedNotificationTrigger as any).run({
    data: { data: () => ({ ...order }) },
    params: { orderId: order.orderId },
  });
}

beforeEach(() => {
  h.reset();
  sends.staff.length = 0;
  sends.customer.length = 0;
  h.docs.set("users/cust_cash", { fcmTokens: ["tok_cash"] });
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

describe("customer fail-closed arm when the datastore is down", () => {
  it("rejects the trigger (redelivery) instead of silently consuming the event", async () => {
    const order = cashOrder("ord_proof_down");

    await expect(runCreateTrigger(order)).rejects.toBeTruthy();

    // Fail closed: the customer was NOT pushed...
    expect(sends.customer).toHaveLength(0);
    // ...and there is no receipt for the sweeper to latch onto (the store is
    // down), which is exactly why the redelivery is the only recovery path.
    expect([...h.docs.keys()].filter((key) => key.includes("__customer_confirmed"))).toHaveLength(0);
    // The kitchen still fails OPEN (a duplicate chime beats a silent kitchen),
    // and it keeps its claim unsent for the sweep instead of deleting it.
    expect(sends.staff).toHaveLength(1);
  });
});
