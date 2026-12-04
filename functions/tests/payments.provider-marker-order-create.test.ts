import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * ORDER-CREATE MARKER — the Razorpay SDK's `orders.create` failure.
 *
 * `classifyRefundFailure` already reads the provider's HTTP status from
 * `statusCode ?? status ?? response.status`. The order-create wrapper only
 * read `statusCode`, so an SDK error carrying `status` (or
 * `response.status`) was left unmarked and the route echoed the provider's
 * text. This pins the same precedence at the order-create seam: the wrapped
 * error is provider-origin with the provider's status, and NEVER gains a
 * `statusCode` (the route's status mapping stays untouched).
 */

const h = vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  const savedDocs: Record<string, any> = {};

  const docRef = (collection: string, id: string): any => {
    const path = `${collection}/${id}`;
    return {
      id,
      path,
      get: async () => ({
        exists: Object.prototype.hasOwnProperty.call(savedDocs, path),
        data: () => savedDocs[path],
      }),
      set: async (data: any, options?: { merge?: boolean }) => {
        savedDocs[path] = options?.merge && savedDocs[path] ? { ...savedDocs[path], ...data } : data;
      },
      create: async (data: any) => {
        if (Object.prototype.hasOwnProperty.call(savedDocs, path)) throw new Error("already exists");
        savedDocs[path] = data;
      },
    };
  };

  const db: any = {
    collection: (collection: string) => ({ doc: (id: string) => docRef(collection, id) }),
    runTransaction: async (callback: any) =>
      callback({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, options?: any) => ref.set(data, options),
      }),
  };
  const gatewayCreate = vi.fn(async () => ({ id: "rzp_order_marker" }));

  return { savedDocs, db, gatewayCreate };
});

vi.mock("../src/core/firebase", () => ({ db: h.db }));

vi.mock("firebase-admin", () => {
  const firestore: any = vi.fn(() => h.db);
  firestore.FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (value: unknown) => value,
    arrayRemove: (value: unknown) => value,
    delete: () => "MOCK_DELETE",
  };
  return {
    default: {
      firestore,
      auth: vi.fn(() => ({})),
      messaging: vi.fn(() => ({})),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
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

vi.mock("../src/modules/payments/razorpayClient", () => ({
  getRazorpayClient: () => ({ orders: { create: h.gatewayCreate } }),
  getRazorpayKeyId: () => "rzp_live_unittest",
}));

import { createPaymentOrder } from "../src/modules/payments/razorpay.service";
import { config } from "../src/config/env";
import { serverOnlineDraft } from "./helpers/onlineDraft";
import { openStorefront } from "./helpers/storefronts";

const BRANCH = "branch_marker";
const ORDER = "ord_marker_create";
const CUSTOMER = "guest";

let previousMock: boolean;
let previousKeyId: string;
let previousKeySecret: string;

beforeEach(() => {
  for (const key of Object.keys(h.savedDocs)) delete h.savedDocs[key];
  h.gatewayCreate.mockClear();

  previousMock = config.mock.paymentGateway;
  previousKeyId = config.razorpay.keyId;
  previousKeySecret = config.razorpay.keySecret;
  config.mock.paymentGateway = false;
  config.razorpay.keyId = "rzp_live_unittest";
  config.razorpay.keySecret = "live_secret_unittest";

  h.savedDocs[`branches/${BRANCH}`] = { packagingFee: 15 };
  h.savedDocs["stores/store_marker"] = openStorefront(BRANCH);
  h.savedDocs["products/prod_marker"] = { price: 199, inStock: true };
  h.savedDocs[`orders/${ORDER}`] = serverOnlineDraft({
    id: ORDER,
    customerId: CUSTOMER,
    branchId: BRANCH,
    storeId: "store_marker",
    orderType: "takeaway",
    items: [{ id: "line_marker", productId: "prod_marker", name: "Burger", price: 199, quantity: 1 }],
  });
});

afterEach(() => {
  config.mock.paymentGateway = previousMock;
  config.razorpay.keyId = previousKeyId;
  config.razorpay.keySecret = previousKeySecret;
});

describe("order-create marks an SDK error whose status is not statusCode", () => {
  it("a thrown { status: 400 } is marked from status with no statusCode copied", async () => {
    // The SDK's order-create failure shape: `status`, no `statusCode`.
    h.gatewayCreate.mockImplementationOnce(async () => {
      throw { message: "Bad request", status: 400 };
    });

    const err: any = await createPaymentOrder({
      orderId: ORDER,
      items: [{ id: "line_marker", productId: "prod_marker", price: 199, quantity: 1 }],
      branchId: BRANCH,
      storeId: "store_marker",
      orderType: "takeaway",
      customerId: CUSTOMER,
      idempotencyKey: "marker_order_key_1",
    } as any).then(
      () => null,
      (thrown) => thrown
    );

    expect(err).not.toBeNull();
    expect(h.gatewayCreate).toHaveBeenCalledTimes(1);
    expect(err.providerOrigin).toBe("razorpay");
    expect(err.gatewayStatus).toBe(400);
    expect(err.statusCode).toBeUndefined();
    // The provider text stays on the wrapped error for the server log.
    expect(err.message).toContain("Bad request");
  });
});
