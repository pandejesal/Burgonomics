import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * C6 (session 20261129, customer-logic verification, Medium): the delivery
 * minimum is enforced where the server prices the basket.
 *
 * The Rs 149 delivery minimum lived only in the customer app's `/payment`
 * preflight. The primary path - cart -> /checkout -> createPaymentOrder ->
 * Razorpay - never checked it, and neither did the server, so a Rs 99 delivery
 * basket was priced, charged and dispatched.
 *
 * Pinned here:
 *  - a delivery basket whose server-priced FOOD subtotal is below the minimum
 *    is refused with a typed 400 MIN_ORDER before any pricing stamp, coupon
 *    reservation or gateway order;
 *  - the storefront's `pricing.minOrderAmount` overrides the default;
 *  - takeaway has no minimum;
 *  - a basket at or above the minimum still goes through.
 *
 * Same in-memory harness as payments.delivery-quote.test.ts: no network, no
 * Firestore, no gateway.
 */

const { mockDb, savedDocs } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};

  const docRef = (col: string, id: string): any => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: async () => {
        if (Object.prototype.hasOwnProperty.call(savedDocs, path)) {
          return {
            exists: true,
            data: () => savedDocs[path],
            ref: { id, path },
          };
        }
        if (col === "products") {
          const catalog: Record<string, { price: number; inStock: boolean }> = {
            p1: { price: 199, inStock: true },
            p_small: { price: 99, inStock: true },
          };
          const entry = catalog[id];
          if (entry) {
            return {
              exists: true,
              data: () => ({ ...entry }),
              ref: { id, path },
            };
          }
        }
        return { exists: false, data: () => undefined, ref: { id, path } };
      },
      set: async (data: any, opts?: any) => {
        savedDocs[path] =
          opts?.merge && savedDocs[path]
            ? { ...savedDocs[path], ...data }
            : data;
      },
      create: async (data: any) => {
        if (Object.prototype.hasOwnProperty.call(savedDocs, path)) {
          const err: any = new Error("Document already exists");
          err.code = 6;
          throw err;
        }
        savedDocs[path] = data;
      },
      update: async (data: any) => {
        savedDocs[path] = { ...(savedDocs[path] || {}), ...data };
      },
    };
  };

  const mockDb: any = {
    collection: (col: string) => ({
      doc: (id: string) => docRef(col, id),
      where: (field: string, _op: string, value: any) => {
        const query: any = {
          limit: () => query,
          get: async () => {
            const docs = Object.keys(savedDocs)
              .filter((k) => k.startsWith(`${col}/`))
              .filter((k) => savedDocs[k]?.[field] === value)
              .map((k) => {
                const id = k.split("/")[1];
                return { id, data: () => savedDocs[k], ref: docRef(col, id) };
              });
            return { empty: docs.length === 0, docs };
          },
        };
        return query;
      },
    }),
    runTransaction: async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
        create: (ref: any, data: any) => ref.create(data),
        update: (ref: any, data: any) => ref.set(data, { merge: true }),
      }),
  };

  return { mockDb, savedDocs };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => n,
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

import { createPaymentOrder } from "../src/modules/payments/razorpay.service";
import { clearBranchPricingCache } from "../src/modules/payments/branchPricing";
import {
  assertDeliveryMinimum,
  DELIVERY_MIN_ORDER_AMOUNT,
  resolveDeliveryMinimum,
} from "../src/modules/payments/deliveryMinimum";
import { config } from "../src/config/env";
import { serverOnlineDraft } from "./helpers/onlineDraft";
import { openStorefront } from "./helpers/storefronts";

const ORDER_ID = "ord_min_1";
const UID = "uid_buyer_min";
const BRANCH = "branch_demo";
const DROP = { lat: 23.0338, lng: 72.5262 };

let savedMock: any = {};

const smallLine = {
  id: "l1",
  productId: "p_small",
  name: "Fries",
  price: 99,
  quantity: 1,
};
const bigLine = {
  id: "l1",
  productId: "p1",
  name: "Burger",
  price: 199,
  quantity: 1,
};

function seed(
  orderType: "delivery" | "takeaway",
  line: Record<string, any>,
  extra = {},
) {
  savedDocs[`orders/${ORDER_ID}`] = serverOnlineDraft({
    id: ORDER_ID,
    branchId: BRANCH,
    customerId: UID,
    userId: UID,
    orderType,
    items: [line],
    ...(orderType === "delivery"
      ? {
          deliveryAddress: { lat: DROP.lat, lng: DROP.lng },
          deliveryQuoteId: "dfq_min_1",
        }
      : {}),
    ...extra,
  });
}

function params(orderType: "delivery" | "takeaway", line: Record<string, any>) {
  return {
    orderId: ORDER_ID,
    items: [line],
    branchId: BRANCH,
    orderType,
    customerId: UID,
    ...(orderType === "delivery" ? { deliveryQuoteId: "dfq_min_1" } : {}),
  };
}

beforeEach(() => {
  savedMock = { ...config.mock };
  config.mock.paymentGateway = true;
  for (const k of Object.keys(savedDocs)) delete savedDocs[k];
  savedDocs[`branches/${BRANCH}`] = {
    name: "Burgonomics Demo",
    coordinates: { lat: 23.0225, lng: 72.5714 },
    packagingFee: 15,
  };
  // A4: the branch's live customer storefront (its `pricing.minOrderAmount`
  // override is read from this document in one of the cases below).
  savedDocs["stores/store_demo"] = openStorefront(BRANCH);
  savedDocs["delivery_fee_quotes/dfq_min_1"] = {
    uid: UID,
    branchId: BRANCH,
    storeId: "demo",
    dropLat: DROP.lat,
    dropLng: DROP.lng,
    fee: 40,
    provider: "borzo",
    providerQuoteId: "QTE-MIN-1",
    createdAt: "MOCK_TIMESTAMP",
    createdAtMs: Date.now() - 1000,
    expiresAt: Date.now() + 5 * 60_000,
    usedByOrderId: null,
  };
  clearBranchPricingCache();
});

afterEach(() => {
  config.mock = { ...savedMock };
});

describe("delivery minimum rule (mirrors the customer app's checkMinimumOrder)", () => {
  it("defaults to Rs 149 and honours a positive storefront override", () => {
    expect(DELIVERY_MIN_ORDER_AMOUNT).toBe(149);
    expect(resolveDeliveryMinimum(undefined)).toBe(149);
    expect(resolveDeliveryMinimum(0)).toBe(149);
    expect(resolveDeliveryMinimum(-5)).toBe(149);
    expect(resolveDeliveryMinimum("abc")).toBe(149);
    expect(resolveDeliveryMinimum(99.9)).toBe(99);
  });

  it("refuses only delivery, and only below the minimum (148.99 vs 149.00)", () => {
    expect(() =>
      assertDeliveryMinimum({ orderType: "delivery", foodSubtotal: 148.99 }),
    ).toThrow(/minimum order/);
    expect(() =>
      assertDeliveryMinimum({ orderType: "delivery", foodSubtotal: 149 }),
    ).not.toThrow();
    expect(() =>
      assertDeliveryMinimum({ orderType: "takeaway", foodSubtotal: 1 }),
    ).not.toThrow();
    expect(() =>
      assertDeliveryMinimum({ orderType: "dinein", foodSubtotal: 1 }),
    ).not.toThrow();
  });
});

describe("createPaymentOrder enforces the delivery minimum (C6)", () => {
  it("refuses a Rs 99 delivery basket with 400 MIN_ORDER and stamps nothing", async () => {
    seed("delivery", smallLine);
    const err: any = await createPaymentOrder(
      params("delivery", smallLine) as any,
    ).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.statusCode).toBe(400);
    expect(err.code).toBe("MIN_ORDER");
    expect(err.message).toContain("₹50");
    expect(err.message).toContain("₹149");
    // Refused before the pricing stamp and before any gateway order.
    expect(savedDocs[`orders/${ORDER_ID}`].pricing).toBeUndefined();
    expect(
      Object.keys(savedDocs).some((k) => k.startsWith("payment_intents/")),
    ).toBe(false);
  });

  it("still charges a Rs 199 delivery basket", async () => {
    seed("delivery", bigLine);
    const res: any = await createPaymentOrder(
      params("delivery", bigLine) as any,
    );
    expect(res.pricing.foodSubtotal).toBe(199);
    expect(res.amountPaise).toBeGreaterThan(0);
  });

  it("does not apply a minimum to takeaway (Rs 99 goes through)", async () => {
    seed("takeaway", smallLine);
    const res: any = await createPaymentOrder(
      params("takeaway", smallLine) as any,
    );
    expect(res.pricing.foodSubtotal).toBe(99);
  });

  it("uses the storefront's pricing.minOrderAmount override", async () => {
    savedDocs["stores/store_low_min"] = {
      partnerBranchId: BRANCH,
      isOpen: true,
      pricing: { minOrderAmount: 99 },
    };
    seed("delivery", smallLine, { storeId: "store_low_min" });
    const res: any = await createPaymentOrder(
      params("delivery", smallLine) as any,
    );
    expect(res.pricing.foodSubtotal).toBe(99);
  });
});
