import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `support` is brand-global for tickets/topics/order reads but was still scoped
 * by assertOrderBranchAccess, so a support agent's full refund failed AFTER
 * resolveTicket had claimed the resolution lease (empty branchIds vs any
 * order). The guard now treats support as global and NOTHING else changes.
 */
const { savedDocs, mockDb } = vi.hoisted(() => {
  process.env.OTP_HMAC_SECRET = "test_otp_support_refund_scope";
  const savedDocs: Record<string, any> = {};

  const docRef = (col: string, id: string): any => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: async () => ({
        exists: Object.prototype.hasOwnProperty.call(savedDocs, path),
        data: () => savedDocs[path],
      }),
      set: async (data: any, opts?: any) => {
        savedDocs[path] = opts?.merge && savedDocs[path] ? { ...savedDocs[path], ...data } : data;
      },
      create: async (data: any) => {
        savedDocs[path] = data;
      },
      update: async (data: any) => {
        savedDocs[path] = { ...(savedDocs[path] || {}), ...data };
      },
    };
  };

  const query = (col: string): any => {
    const filters: Array<[string, any]> = [];
    const q: any = {
      where: (field: string, _op: string, value: any) => {
        filters.push([field, value]);
        return q;
      },
      orderBy: () => q,
      limit: () => q,
      get: async () => {
        const get = (obj: any, path: string) =>
          path.split(".").reduce((value, key) => (value == null ? undefined : value[key]), obj);
        const docs = Object.keys(savedDocs)
          .filter((path) => path.startsWith(`${col}/`))
          .filter((path) => filters.every(([field, value]) => get(savedDocs[path], field) === value))
          .map((path) => {
            const id = path.slice(col.length + 1);
            return { id, ref: docRef(col, id), exists: true, data: () => savedDocs[path] };
          });
        return { docs, empty: docs.length === 0 };
      },
    };
    return q;
  };

  const mockDb: any = {
    collection: (col: string) => ({ ...query(col), doc: (id: string) => docRef(col, id) }),
    runTransaction: async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
        create: (ref: any, data: any) => ref.create(data),
        update: (ref: any, data: any) => ref.update(data),
      }),
  };
  return { savedDocs, mockDb };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_SERVER_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
    delete: () => "MOCK_DELETE",
  };
  const firestoreFn: any = vi.fn(() => mockDb);
  firestoreFn.FieldValue = FieldValue;
  return {
    default: {
      firestore: firestoreFn,
      auth: vi.fn(() => ({})),
      messaging: vi.fn(() => ({})),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore: firestoreFn,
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

import { assertOrderBranchAccess } from "../src/core/middleware";
import { resolveTicket } from "../src/modules/tickets/tickets.service";
import { config } from "../src/config/env";

const SUPPORT = { uid: "support_1", role: "support", branchIds: [], email: "help@example.com" };
const BRANCH_STAFF = {
  uid: "till_2",
  role: "branch_staff",
  branchIds: ["branch_other"],
  email: "till@example.com",
};

const orderDoc = () => ({
  id: "ord_support_refund",
  customerId: "cust_support",
  branchId: "branch_support",
  pricing: { grandTotal: 300 },
  payment: { method: "online", status: "completed", razorpayPaymentId: "pay_support_refund" },
  status: { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true },
});

const ticketDoc = () => ({
  ticketNumber: "TICK-SUPPORT-REFUND",
  customerId: "cust_support",
  branchId: "branch_support",
  orderId: "ord_support_refund",
  status: "open",
  timeline: [],
});

let previousMock: boolean;

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  previousMock = config.mock.paymentGateway;
  config.mock.paymentGateway = true;
  savedDocs["orders/ord_support_refund"] = orderDoc();
});

afterEach(() => {
  config.mock.paymentGateway = previousMock;
});

describe("assertOrderBranchAccess role matrix", () => {
  it("support with empty branchIds passes any resolvable order", async () => {
    await expect(assertOrderBranchAccess(SUPPORT, orderDoc())).resolves.toBe("branch_support");
  });

  it("branch_staff stays scoped to the assigned branches", async () => {
    await expect(assertOrderBranchAccess(BRANCH_STAFF, orderDoc())).rejects.toThrow(
      /outside your assigned branches/
    );
  });

  it("support still fails closed on an unresolvable order", async () => {
    await expect(assertOrderBranchAccess(SUPPORT, { store: { id: "no_mapping_support" } })).rejects.toThrow(
      /no resolvable branch/
    );
  });

  it("anonymous callers are still refused", async () => {
    await expect(assertOrderBranchAccess(undefined, orderDoc())).rejects.toThrow(/Unauthorized/);
  });
});

describe("ticket-resolve full refund", () => {
  it("support completes the whole refund with an empty branch list", async () => {
    savedDocs["support_tickets/tkt_support_refund"] = ticketDoc();

    const result: any = await resolveTicket({
      ticketId: "tkt_support_refund",
      resolvedBy: "support_1",
      action: "full_refund",
      notes: "customer declined the order",
      caller: SUPPORT,
    });

    expect(result.success).toBe(true);
    expect(result.resolution.refundResult).toBeTruthy();
    expect(savedDocs["support_tickets/tkt_support_refund"].status).toBe("resolved");
    // The gateway test lane posts a fixed ₹100 refund; what matters here is
    // that money actually moved past the branch guard.
    expect(savedDocs["orders/ord_support_refund"].refundedTotalPaise).toBeGreaterThan(0);
  });

  it("a branch_staff caller outside the order branch is still refused", async () => {
    savedDocs["support_tickets/tkt_support_refund"] = ticketDoc();

    await expect(
      resolveTicket({
        ticketId: "tkt_support_refund",
        resolvedBy: "till_2",
        action: "full_refund",
        notes: "trying a foreign branch",
        caller: BRANCH_STAFF,
      })
    ).rejects.toThrow(/outside your assigned branches/);

    expect(savedDocs["support_tickets/tkt_support_refund"].status).toBe("open");
    expect(savedDocs["orders/ord_support_refund"].refundedTotalPaise).toBeUndefined();
  });
});
