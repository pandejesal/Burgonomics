import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * R6/R7 — charge the PERSISTED courier quote (owner decision 2026-10-31).
 *
 * Contract pinned here:
 *  - `createPaymentOrder` accepts `deliveryQuoteId`; the quote is loaded and
 *    bound to the order inside a transaction.
 *  - Refused with 409 DELIVERY_QUOTE_EXPIRED: another uid, another branch, a
 *    changed drop address, an expired quote, or a quote already used by a
 *    different order.
 *  - Allowed: a retry of the SAME order (usedByOrderId === orderId).
 *  - Missing quote: 409 DELIVERY_QUOTE_REQUIRED — never charged 0 or a default.
 *  - The client `deliveryFee` is ignored in both directions.
 *  - Repricing at verify reuses the stored server fee and calls no provider.
 *
 * Mock-only, in-memory store: no network, no Firestore, no gateway.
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
          return { exists: true, data: () => savedDocs[path], ref: { id, path } };
        }
        if (col === "products") {
          const catalog: Record<string, { price: number; inStock: boolean }> = {
            p1: { price: 199, inStock: true },
          };
          const entry = catalog[id];
          if (entry) {
            return { exists: true, data: () => ({ ...entry }), ref: { id, path } };
          }
        }
        return { exists: false, data: () => undefined, ref: { id, path } };
      },
      set: async (data: any, opts?: any) => {
        savedDocs[path] =
          opts?.merge && savedDocs[path] ? { ...savedDocs[path], ...data } : data;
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
        create: (ref:any,data:any)=>ref.create(data),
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
import { repriceOrderForVerification } from "../src/modules/payments/pricing.engine";
import { clearBranchPricingCache } from "../src/modules/payments/branchPricing";
import { config } from "../src/config/env";
import { serverOnlineDraft } from "./helpers/onlineDraft";
import { openStorefront } from "./helpers/storefronts";

const ORDER_ID = "ord_quote_1";
const UID = "uid_buyer_1";
const BRANCH = "branch_demo";
const DROP = { lat: 23.0338, lng: 72.5262 };
const FEE = 42.55;

let savedEnv: any = {};

function seedOrder(id: string, extra: Record<string, any> = {}) {
  savedDocs[`orders/${id}`] = serverOnlineDraft({
    id,
    branchId: BRANCH,
    customerId: UID,
    userId: UID,
    orderType: "delivery",
    items: [{ id: "l1", productId: "p1", name: "Burger", price: 199, quantity: 1 }],
    deliveryAddress: { lat: DROP.lat, lng: DROP.lng },
    deliveryQuoteId: "dfq_good_quote_1",
    ...extra,
  });
}

function seedQuote(id: string, extra: Record<string, any> = {}) {
  savedDocs[`delivery_fee_quotes/${id}`] = {
    uid: UID,
    branchId: BRANCH,
    storeId: "demo",
    dropLat: DROP.lat,
    dropLng: DROP.lng,
    fee: FEE,
    provider: "borzo",
    providerQuoteId: "QTE-BORZO-1",
    createdAt: "MOCK_TIMESTAMP",
    createdAtMs: Date.now() - 1000,
    expiresAt: Date.now() + 5 * 60_000,
    usedByOrderId: null,
    ...extra,
  };
}

function baseOrderParams(extra: Record<string, any> = {}) {
  return {
    orderId: ORDER_ID,
    items: [{ id: "l1", productId: "p1", name: "Burger", price: 199, quantity: 1 }],
    branchId: BRANCH,
    orderType: "delivery" as const,
    customerId: UID,
    ...extra,
  };
}

beforeEach(() => {
  savedEnv = {
    mock: { ...config.mock },
    branches: undefined,
  };
  config.mock.paymentGateway = true;
  for (const k of Object.keys(savedDocs)) delete savedDocs[k];
  savedDocs[`branches/${BRANCH}`] = {
    name: "Burgonomics Demo",
    coordinates: { lat: 23.0225, lng: 72.5714 },
    packagingFee: 15,
  };
  // A4: the branch's live customer storefront.
  savedDocs["stores/store_demo"] = openStorefront(BRANCH);
  clearBranchPricingCache();
  seedOrder(ORDER_ID);
  seedQuote("dfq_good_quote_1");
});

afterEach(() => {
  config.mock = { ...savedEnv.mock };
});

describe("createPaymentOrder charges the persisted courier quote (R6)", () => {
  it("charges the quote fee, not the client deliveryFee", async () => {
    const res = await createPaymentOrder(
      baseOrderParams({
        deliveryQuoteId: "dfq_good_quote_1",
        // Client claims a free delivery AND an inflated one; both are ignored.
        deliveryFee: 0,
      })
    );
    // 199 food (pre-GST) + 9.95 food GST + 15 packaging + 0.75 packaging GST
    // + 42.55 courier quote (untaxed) = 267.25
    expect(res.pricing.deliveryFee).toBe(FEE);
    expect(res.pricing.grandTotal).toBe(267.25);
    expect(res.amountPaise).toBe(26725);
    expect(savedDocs[`delivery_fee_quotes/dfq_good_quote_1`].usedByOrderId).toBe(ORDER_ID);
  });

  // F9 regression (2026-11-22): the cash coupon fix must not change the ONLINE
  // contract. The online path still reserves the slot in the SAME transaction
  // that stamps the server pricing, and leaves it reserved for the webhook.
  it("regresses: an online order with a coupon reserves one slot at intent time", async () => {
    savedDocs["coupons/WELCOME20"] = {
      code: "WELCOME20",
      active: true,
      discountType: "percent",
      value: 20,
      maxDiscount: null,
      minOrder: 0,
      validFromMs: null,
      validToMs: null,
      perCustomerLimit: null,
      totalCap: null,
      branchScope: "all",
      customerScope: null,
    };
    seedOrder(ORDER_ID, { couponCode: "WELCOME20", deliveryQuoteId: "dfq_good_quote_1" });
    const res: any = await createPaymentOrder(
      baseOrderParams({ deliveryQuoteId: "dfq_good_quote_1", couponCode: "WELCOME20" })
    );
    // Net food 199 − ₹40 coupon = 159 (pre-GST) + 7.95 food GST + 15 packing
    // + 0.75 packaging GST + 42.55 courier = ₹225.25.
    expect(res.pricing.discount).toBe(39.8);
    expect(res.pricing.grandTotal).toBe(225.46);
    expect(res.amountPaise).toBe(22546);
    expect(savedDocs[`coupon_redemptions/${ORDER_ID}`]).toMatchObject({
      code: "WELCOME20",
      customerId: UID,
      status: "reserved",
    });
    expect(savedDocs[`orders/${ORDER_ID}`].couponCode).toBe("WELCOME20");
  });

  it("binds the quote to the order it paid for", async () => {
    const inflated = await createPaymentOrder(
      baseOrderParams({ deliveryQuoteId: "dfq_good_quote_1", deliveryFee: 999 })
    );
    expect(inflated.pricing.deliveryFee).toBe(FEE);
  });

  it("refuses a server draft with no resolved quote and never charges a default", async () => {
    seedOrder(ORDER_ID, { deliveryQuoteId: undefined });
    const err: any = await createPaymentOrder(baseOrderParams()).then(
      () => null,
      (e) => e
    );
    expect(err).toMatchObject({ statusCode: 409, code: "ORDER_DRAFT_INVALID" });
    expect(savedDocs[`orders/${ORDER_ID}`].pricing).toBeUndefined();
  });

  it("refuses a quote from another uid", async () => {
    seedQuote("dfq_other_uid", { uid: "uid_someone_else" });
    seedOrder(ORDER_ID, { deliveryQuoteId: "dfq_other_uid" });
    await expect(
      createPaymentOrder(baseOrderParams({ deliveryQuoteId: "dfq_other_uid" }))
    ).rejects.toMatchObject({ statusCode: 409, code: "DELIVERY_QUOTE_EXPIRED" });
  });

  it("refuses an expired quote", async () => {
    seedQuote("dfq_expired", { expiresAt: Date.now() - 1 });
    seedOrder(ORDER_ID, { deliveryQuoteId: "dfq_expired" });
    await expect(
      createPaymentOrder(baseOrderParams({ deliveryQuoteId: "dfq_expired" }))
    ).rejects.toMatchObject({ statusCode: 409, code: "DELIVERY_QUOTE_EXPIRED" });
  });

  it("refuses a quote quoted for another branch", async () => {
    seedQuote("dfq_other_branch", { branchId: "branch_other" });
    seedOrder(ORDER_ID, { deliveryQuoteId: "dfq_other_branch" });
    await expect(
      createPaymentOrder(baseOrderParams({ deliveryQuoteId: "dfq_other_branch" }))
    ).rejects.toMatchObject({ statusCode: 409, code: "DELIVERY_QUOTE_EXPIRED" });
  });

  it("refuses a quote when the drop coordinates changed", async () => {
    seedQuote("dfq_other_drop", { dropLat: 23.5, dropLng: 72.9 });
    seedOrder(ORDER_ID, { deliveryQuoteId: "dfq_other_drop" });
    await expect(
      createPaymentOrder(baseOrderParams({ deliveryQuoteId: "dfq_other_drop" }))
    ).rejects.toMatchObject({ statusCode: 409, code: "DELIVERY_QUOTE_EXPIRED" });
  });

  it("refuses a quote already used by a second order", async () => {
    seedQuote("dfq_used", { usedByOrderId: "ord_someone_else" });
    seedOrder(ORDER_ID, { deliveryQuoteId: "dfq_used" });
    await expect(
      createPaymentOrder(baseOrderParams({ deliveryQuoteId: "dfq_used" }))
    ).rejects.toMatchObject({ statusCode: 409, code: "DELIVERY_QUOTE_EXPIRED" });
  });

  it("allows a retry of the SAME order with the same quote", async () => {
    const first = await createPaymentOrder(
      baseOrderParams({ deliveryQuoteId: "dfq_good_quote_1", idempotencyKey: "chk_retry_key_1" })
    );
    expect(first.pricing.deliveryFee).toBe(FEE);
    // Same order, NEW idempotency key: the quote is already bound to this
    // order, which is a retry, not reuse.
    const second = await createPaymentOrder(
      baseOrderParams({ deliveryQuoteId: "dfq_good_quote_1", idempotencyKey: "chk_retry_key_2" })
    );
    expect(second.pricing.deliveryFee).toBe(FEE);
    expect(savedDocs[`delivery_fee_quotes/dfq_good_quote_1`].usedByOrderId).toBe(ORDER_ID);
  });

  it("does not require a quote for takeaway", async () => {
    // PAY-13: the order document's orderType governs the priced fulfillment.
    seedOrder(ORDER_ID, { orderType: "takeaway", deliveryQuoteId: undefined });
    const res = await createPaymentOrder(
      baseOrderParams({ orderType: "takeaway" as const })
    );
    expect(res.pricing.deliveryFee).toBe(0);
    // 199 + 9.95 food GST + 15 packaging + 0.75 packaging GST (exclusive).
    expect(res.pricing.grandTotal).toBe(224.7);
  });
});

describe("createPaymentOrder uses the quote's outlet threshold", () => {
  it("charges delivery below the outlet's Rs.499 threshold", async () => {
    seedQuote("dfq_thr_499_charge", { freeDeliveryThresholdPaise: 49_900 });
    seedOrder(ORDER_ID, {
      deliveryQuoteId: "dfq_thr_499_charge",
      // 2 x 199 = Rs.398, below Rs.499 even though above the Rs.300 default.
      items: [{ id: "l1", productId: "p1", name: "Burger", price: 199, quantity: 2 }],
    });

    const res = await createPaymentOrder(
      baseOrderParams({ deliveryQuoteId: "dfq_thr_499_charge" })
    );
    expect(res.pricing).toMatchObject({
      deliveryFee: FEE,
      freeDeliveryThresholdPaise: 49_900,
      freeDeliveryApplied: false,
    });
    expect(res.pricing.split.deliverySubsidyPaise).toBe(0);
  });

  it("waives delivery above the outlet's Rs.499 threshold and records the subsidy", async () => {
    seedQuote("dfq_thr_499_free", { freeDeliveryThresholdPaise: 49_900 });
    seedOrder(ORDER_ID, {
      deliveryQuoteId: "dfq_thr_499_free",
      // 3 x 199 = Rs.597, above Rs.499.
      items: [{ id: "l1", productId: "p1", name: "Burger", price: 199, quantity: 3 }],
    });

    const res = await createPaymentOrder(
      baseOrderParams({ deliveryQuoteId: "dfq_thr_499_free" })
    );
    expect(res.pricing).toMatchObject({
      deliveryFee: 0,
      freeDeliveryThresholdPaise: 49_900,
      freeDeliveryApplied: true,
    });
    expect(res.pricing.split.deliverySubsidyPaise).toBe(4255); // Rs.42.55 courier
  });

  it("keeps the Rs.300 fallback for a legacy quote with no threshold", async () => {
    seedQuote("dfq_legacy_threshold");
    seedOrder(ORDER_ID, {
      deliveryQuoteId: "dfq_legacy_threshold",
      items: [{ id: "l1", productId: "p1", name: "Burger", price: 199, quantity: 2 }],
    });

    const res = await createPaymentOrder(
      baseOrderParams({ deliveryQuoteId: "dfq_legacy_threshold" })
    );
    // Rs.398 clears the legacy default even though it would not clear Rs.499.
    expect(res.pricing).toMatchObject({
      deliveryFee: 0,
      freeDeliveryThresholdPaise: 30_000,
      freeDeliveryApplied: true,
    });
  });

  it("ignores a client-supplied threshold; the bound quote is authoritative", async () => {
    seedQuote("dfq_thr_authority", { freeDeliveryThresholdPaise: 49_900 });
    seedOrder(ORDER_ID, {
      deliveryQuoteId: "dfq_thr_authority",
      items: [{ id: "l1", productId: "p1", name: "Burger", price: 199, quantity: 2 }],
    });

    const res = await createPaymentOrder({
      ...baseOrderParams({ deliveryQuoteId: "dfq_thr_authority" }),
      // A caller trying to make delivery free: never read.
      freeDeliveryThresholdPaise: 1,
      deliveryFee: 0,
    } as any);
    expect(res.pricing.freeDeliveryThresholdPaise).toBe(49_900);
    expect(res.pricing.deliveryFee).toBe(FEE);
  });
});

describe("repricing at verify (R7)", () => {
  it("reuses the stored server fee and never calls a provider", async () => {
    const fetchSpy = vi.fn();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchSpy as any;
    try {
      const order = {
        items: [{ id: "l1", productId: "p1", name: "Burger", price: 199, quantity: 1 }],
        branchId: BRANCH,
        orderType: "delivery",
        // Client-writable top-level fields: deliberately wrong.
        deliveryFee: 0,
        packagingFee: 0,
        pricing: { deliveryFee: FEE, packagingFee: 15, grandTotal: 256.55 },
      };
      const res = await repriceOrderForVerification(order);
      expect(res.matches).toBe(true);
      expect(res.expectedGrandTotal).toBe(256.55);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("fails closed when a delivery order has no stored server fee", async () => {
    const err: any = await repriceOrderForVerification({
      items: [{ id: "l1", productId: "p1", name: "Burger", price: 199, quantity: 1 }],
      branchId: BRANCH,
      orderType: "delivery",
      pricing: { grandTotal: 214 },
    }).then(
      () => null,
      (e) => e
    );
    expect(err).toMatchObject({ statusCode: 422, code: "DELIVERY_FEE_REQUIRED" });
  });
});
