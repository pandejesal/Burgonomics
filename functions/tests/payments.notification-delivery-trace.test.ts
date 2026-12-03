import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * NOTIFICATION-TRUTH lane, finding 4.
 *
 * `payment_failed` / `refund_processed` / `refund_failed` pushes returned a void
 * outcome and only logged a warning. If FCM was down the money record was right
 * but nobody could tell the customer was never told.
 *
 * This suite drives the REAL webhook handler and the REAL notification core
 * (only `core/firebase` is an in-process store) with a customer who has no
 * device token, and requires BOTH:
 *   - the inbox row (the fallback channel), and
 *   - an operator-visible snapshot saying zero devices were reached.
 *
 * HONESTY LIMIT: in-process document store, no provider SDK, no network.
 */
const h = vi.hoisted(() => {
  process.env.OTP_HMAC_SECRET = "test_otp_notification_truth";
  const docs = new Map<string, any>();
  const snapshots: Array<{ snapshot: any; opts: any }> = [];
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
      create: async (data: any) => {
        if (docs.has(path)) {
          const error: any = new Error("ALREADY_EXISTS");
          error.code = 6;
          throw error;
        }
        docs.set(path, copy(data));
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

  const query = (prefix: string, clauses: Array<{ field: string; op: string; value: any }>, max?: number) => {
    const needle = `${prefix}/`;
    let found = [...docs.entries()]
      .filter(([key]) => key.startsWith(needle) && !key.slice(needle.length).includes("/"))
      .filter(([, value]) =>
        clauses.every((clause) => matches(value?.[clause.field], clause.op, clause.value))
      )
      .map(([key, value]) => ({
        id: key.slice(needle.length),
        ref: docRef(key, key.slice(needle.length)),
        data: () => copy(value),
      }));
    if (typeof max === "number") found = found.slice(0, max);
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
        limit: (n: number) => ({ get: async () => query(path, clauses, n) }),
        get: async () => query(path, clauses),
      };
      return chain;
    },
  });

  const db: any = {
    collection: (name: string) => colRef(name),
    getAll: async (...refs: any[]) =>
      refs.map((ref: any) => ({ id: ref.id, exists: docs.has(ref.path), data: () => copy(docs.get(ref.path)) })),
    runTransaction: async (callback: (tx: any) => Promise<any>) => {
      const pending: Array<() => void> = [];
      const result = await callback({
        get: async (reference: any) => reference.get(),
        set: (reference: any, data: any, options?: { merge?: boolean }) =>
          pending.push(() => (options?.merge ? apply(reference.path, data) : docs.set(reference.path, copy(data)))),
        update: (reference: any, data: any) => pending.push(() => apply(reference.path, data)),
        delete: (reference: any) => pending.push(() => docs.delete(reference.path)),
      });
      for (const write of pending) write();
      return result;
    },
  };

  return { docs, db, snapshots, reset: () => docs.clear() };
});

vi.mock("../src/core/firebase", () => ({ db: h.db, auth: {}, messaging: {} }));
vi.mock("firebase-admin", () => {
  const firestore: any = () => h.db;
  firestore.FieldValue = {
    serverTimestamp: () => "SERVER_TS",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
    arrayRemove: (...items: any[]) => ({ remove: items }),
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

vi.mock("../src/core/errors", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/core/errors")>()),
  captureErrorSnapshot: vi.fn(async (snapshot: any, opts?: any) => {
    h.snapshots.push({ snapshot, opts });
    return "mock_snapshot";
  }),
}));

import { handleRazorpayWebhook } from "../src/modules/payments/webhookHandler";
import { config } from "../src/config/env";

function mockReqRes(payload: any) {
  const req: any = { headers: {}, body: payload };
  let statusCode = 0;
  let body: any = null;
  const res: any = {
    status: (code: number) => {
      statusCode = code;
      return { json: (obj: any) => void (body = obj) };
    },
  };
  return { req, res, out: () => ({ statusCode, body }) };
}

const failedEvent = (eventId: string, orderId: string, paymentId: string) => ({
  id: eventId,
  event: "payment.failed",
  payload: {
    payment: {
      entity: { id: paymentId, amount: 25000, currency: "INR", notes: { orderId } },
    },
  },
});

let previousMockGateway: boolean;

beforeEach(() => {
  h.reset();
  h.snapshots.length = 0;
  // The storage branch of the multicast primitive (which records `no_devices`)
  // is the only one that runs outside the test short-circuit. `BURGONOMICS_ENV`
  // keeps the zero-mock payment guard honest: this is NOT a declared production
  // process, only the notification storage path is being exercised.
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("VITEST", "");
  vi.stubEnv("BURGONOMICS_ENV", "dev");
  previousMockGateway = config.mock.paymentGateway;
  config.mock.paymentGateway = true;
  h.docs.set("users/cust_zero", { fcmTokens: [] });
});

afterEach(() => {
  config.mock.paymentGateway = previousMockGateway;
});

describe("payment.failed with a zero-device customer", () => {
  it("writes the inbox fallback AND an operator-visible zero-delivery snapshot", async () => {
    h.docs.set("orders/order_truth_fail", {
      id: "order_truth_fail",
      customerId: "cust_zero",
      paymentStatus: "pending",
      payment: { method: "online", status: "pending" },
    });

    const call = mockReqRes(failedEvent("evt_truth_fail", "order_truth_fail", "pay_truth_fail"));
    await handleRazorpayWebhook(call.req, call.res);

    expect(call.out().statusCode).toBe(200);

    const inbox = [...h.docs.entries()].filter(([key]) =>
      key.startsWith("users/cust_zero/notifications/")
    );
    expect(inbox).toHaveLength(1);
    const [, row] = inbox[0];
    expect(row.targetId).toBe("order_truth_fail");
    expect(row.purpose).toBe("orderUpdates");
    expect(row.delivery).toBe("no_devices");

    const deliverySnapshot = h.snapshots.find((entry) =>
      String(entry.snapshot.message).includes("payment_failed notice for order order_truth_fail reached zero devices")
    );
    expect(deliverySnapshot).toBeDefined();
    expect(deliverySnapshot?.snapshot.source).toBe("payments");
    expect(deliverySnapshot?.snapshot.severity).toBe("medium");
  });
});
