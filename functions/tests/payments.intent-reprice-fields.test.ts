import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * P2: the intent-time re-price used to write ONLY `pricing`.
 *
 * `createOnlineDraft` persists the priced bill in several shapes at once:
 * `pricing`/`totals`, the flat `subtotal`/`tax`/`deliveryFee`/`total` mirrors
 * and `onlineDraftReceipt.amountPaise`. `createPaymentOrder` re-prices the order
 * (catalog/config may have moved since the draft) and merged only `pricing`, so
 * the gateway charged the NEW total while every legacy copy kept the OLD one.
 * Downstream readers still prefer those copies (notifications KOT total,
 * Shadowfax order_value, cash evidence), so the order could be cooked,
 * dispatched and settled against a bill nobody paid.
 *
 * Pinned here: one transaction updates pricing, totals, every flat mirror and
 * the draft receipt together, and a downstream reader resolves the new amount.
 */

const { savedDocs, mockDb } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};

  const assertNoUndefined = (value: any, fieldPath: string): void => {
    if (value === undefined) {
      throw new Error(`Cannot use "undefined" as a Firestore value (found in field "${fieldPath}")`);
    }
    if (value && typeof value === "object" && !Array.isArray(value)) {
      for (const [k, v] of Object.entries(value)) assertNoUndefined(v, fieldPath ? `${fieldPath}.${k}` : k);
    }
    if (Array.isArray(value)) value.forEach((v, i) => assertNoUndefined(v, `${fieldPath}[${i}]`));
  };

  const docRef = (col: string, id: string): any => {
    const path = `${col}/${id}`;
    // Firestore `set(..., { merge: true })` merges nested maps recursively
    // (arrays and scalars replace). A shallow spread would hide exactly the
    // residue this suite exists to catch: an alias left inside `pricing`.
    const mergeInto = (existing: any, incoming: any): any => {
      if (
        existing === null ||
        existing === undefined ||
        typeof existing !== "object" ||
        Array.isArray(existing) ||
        incoming === null ||
        typeof incoming !== "object" ||
        Array.isArray(incoming)
      ) {
        return incoming;
      }
      const out: any = { ...existing };
      for (const [key, value] of Object.entries(incoming)) {
        out[key] = mergeInto(existing[key], value);
      }
      return out;
    };
    const ref: any = {
      id,
      path,
      get: async () => {
        if (Object.prototype.hasOwnProperty.call(savedDocs, path)) {
          return { exists: true, id, data: () => savedDocs[path], ref };
        }
        return { exists: false, id, data: () => undefined, ref };
      },
      set: async (data: any, opts?: any) => {
        assertNoUndefined(data, "");
        savedDocs[path] =
          opts?.merge && savedDocs[path] ? mergeInto(savedDocs[path], data) : data;
      },
      create: async (data: any) => {
        assertNoUndefined(data, "");
        if (Object.prototype.hasOwnProperty.call(savedDocs, path)) {
          const err: any = new Error("ALREADY_EXISTS: Document already exists");
          err.code = 6;
          throw err;
        }
        savedDocs[path] = data;
      },
      update: async (data: any) => {
        assertNoUndefined(data, "");
        savedDocs[path] = { ...(savedDocs[path] || {}), ...data };
      },
    };
    return ref;
  };

  const mockDb: any = {
    collection: (col: string) => ({
      doc: (id: string) => docRef(col, id),
      where: (field: string, _op: string, value: any) => ({
        limit: () => ({
          get: async () => {
            const read = (obj: any, p: string) =>
              p.split(".").reduce((o, k) => (o == null ? undefined : o[k]), obj);
            const docs = Object.keys(savedDocs)
              .filter((p) => p.startsWith(`${col}/`) && read(savedDocs[p], field) === value)
              .map((p) => {
                const id = p.slice(col.length + 1);
                return { id, ref: docRef(col, id), exists: true, data: () => savedDocs[p] };
              });
            return { empty: docs.length === 0, size: docs.length, docs };
          },
        }),
      }),
    }),
    runTransaction: async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
      }),
  };

  return { savedDocs, mockDb };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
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

import { createPaymentOrder } from "../src/modules/payments/razorpay.service";
import { resolveCashAmount } from "../src/modules/settlements/cashEvidence";
import { config } from "../src/config/env";
import { serverOnlineDraft } from "./helpers/onlineDraft";
import { openStorefront } from "./helpers/storefronts";

const UID = "cust_fields";
const BRANCH = "branch_fields";
const ORDER = "ord_fields";
const ATTEMPT = "attempt_fields";

const items = [{ id: "l1", productId: "p1", name: "Burger", price: 199, quantity: 1 }];

function draftPricing() {
  return {
    taxModel: "exclusive",
    taxInclusive: false,
    foodSubtotal: 150,
    packagingFee: 10,
    deliveryFee: 0,
    gst: 8,
    foodGst: 7.5,
    packagingGst: 0.5,
    cgst: 4,
    sgst: 4,
    lineSnapshots: [],
    discount: 20,
    loyaltyDiscount: 0,
    grandTotal: 148,
    pricingDegraded: false,
    freeDeliveryApplied: false,
    freeDeliveryThresholdPaise: 30000,
    split: {
      courierFeePaise: 0,
      courierCostPaise: 0,
      deliverySubsidyPaise: 0,
      brandCommissionPaise: 7.5,
      brandCommissionGstPaise: 1.35,
      branchTransferPaise: 13915,
      totalAmountPaise: 14800,
    },
  };
}

function seedDraft(extra: Record<string, any> = {}): void {
  const stale = draftPricing();
  // The draft persists `pricing`/`totals` in the customer-totals shape (server
  // breakdown + aliases), not the bare breakdown.
  const staleTotals = {
    ...stale,
    subtotal: stale.foodSubtotal,
    itemDiscount: 0,
    promoDiscount: stale.discount,
    taxes: stale.gst,
    gstRate: 0.05,
    packingFee: stale.packagingFee,
    currency: "INR",
  };
  const order = serverOnlineDraft({
    id: ORDER,
    orderId: ORDER,
    customerId: UID,
    branchId: BRANCH,
    orderType: "takeaway",
    items,
    // The draft-time bill (old catalog/config).
    pricing: staleTotals,
    totals: staleTotals,
    subtotal: stale.foodSubtotal,
    tax: stale.gst,
    deliveryFee: stale.deliveryFee,
    total: stale.grandTotal,
    onlineDraftReceipt: {
      orderId: ORDER,
      attemptId: ATTEMPT,
      replayed: false,
      amountPaise: Math.round(stale.grandTotal * 100),
      totals: staleTotals,
      status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
    },
    ...extra,
  });
  // Production drafts always carry the fence field; seeding it exercises the
  // live read inside the stamp transaction.
  order.onlineDraft.paymentStarted = false;
  savedDocs[`orders/${ORDER}`] = order;
}

let prevMock: boolean;

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  prevMock = config.mock.paymentGateway;
  config.mock.paymentGateway = true;

  savedDocs[`branches/${BRANCH}`] = { razorpayAccountId: "acc_fields", packagingFee: 15 };
  savedDocs["stores/store_fields"] = openStorefront(BRANCH);
  savedDocs["products/p1"] = { price: 199, inStock: true };
  seedDraft();
});

afterEach(() => {
  config.mock.paymentGateway = prevMock;
});

describe("createPaymentOrder re-price keeps every copy of the bill in sync", () => {
  it("updates pricing, totals, flat mirrors and the draft receipt in one stamp", async () => {
    const res = await createPaymentOrder({
      orderId: ORDER,
      items,
      branchId: BRANCH,
      orderType: "takeaway",
      customerId: UID,
      idempotencyKey: "k_fields",
    });

    // 199 food + 15 packaging + 5% GST on both = 224.70 (the catalog moved
    // from the draft's 150 to 199).
    expect(res.pricing.grandTotal).toBe(224.7);
    expect(res.amountPaise).toBe(22470);

    const order = savedDocs[`orders/${ORDER}`];
    // pricing is the authoritative re-price...
    expect(order.pricing.grandTotal).toBe(224.7);
    expect(order.pricing.foodSubtotal).toBe(199);
    // ...and it is written in the FULL customer-totals shape, so the merge
    // overwrites the draft-time aliases instead of leaving them behind.
    expect(order.pricing.subtotal).toBe(order.pricing.foodSubtotal);
    expect(order.pricing.taxes).toBe(order.pricing.gst);
    expect(order.pricing.promoDiscount).toBe(order.pricing.discount);
    expect(order.pricing.packingFee).toBe(order.pricing.packagingFee);
    expect(order.pricing.currency).toBe("INR");
    expect(order.pricing.subtotal).toBe(199);
    expect(order.pricing.taxes).toBe(10.7);
    expect(order.pricing.promoDiscount).toBe(0);
    expect(order.pricing.packingFee).toBe(15);
    // ...and totals is the customer-facing projection of the SAME bill.
    expect(order.totals.grandTotal).toBe(order.pricing.grandTotal);
    expect(order.totals.foodSubtotal).toBe(order.pricing.foodSubtotal);
    expect(order.totals.subtotal).toBe(order.pricing.foodSubtotal);
    expect(order.totals.promoDiscount).toBe(order.pricing.discount);
    expect(order.totals.taxes).toBe(order.pricing.gst);
    expect(order.totals.packingFee).toBe(order.pricing.packagingFee);
    expect(order.totals.gstRate).toBe(0.05);
    expect(order.totals.currency).toBe("INR");
    // Flat mirrors stay rupees and agree with the breakdown.
    expect(order.subtotal).toBe(order.pricing.foodSubtotal);
    expect(order.tax).toBe(order.pricing.gst);
    expect(order.deliveryFee).toBe(order.pricing.deliveryFee);
    expect(order.total).toBe(order.pricing.grandTotal);
    // Receipt money is integer paise and matches the gateway amount.
    expect(order.onlineDraftReceipt.amountPaise).toBe(res.amountPaise);
    expect(order.onlineDraftReceipt.amountPaise).toBe(Math.round(order.pricing.grandTotal * 100));
    expect(order.onlineDraftReceipt.totals.grandTotal).toBe(order.pricing.grandTotal);
    expect(order.onlineDraftReceipt.totals.subtotal).toBe(order.pricing.foodSubtotal);
    // Identity/status fields survive the refresh.
    expect(order.onlineDraftReceipt.orderId).toBe(ORDER);
    expect(order.onlineDraftReceipt.attemptId).toBe(ATTEMPT);
    expect(order.onlineDraftReceipt.status).toMatchObject({ code: "PLACED", terminal: false });
  });

  it("a downstream reader resolves the re-priced amount, not the draft-time total", async () => {
    await createPaymentOrder({
      orderId: ORDER,
      items,
      branchId: BRANCH,
      orderType: "takeaway",
      customerId: UID,
      idempotencyKey: "k_fields_reader",
    });
    const order = savedDocs[`orders/${ORDER}`];
    // Settlement/cash evidence prefers the split's charged paise. It must be
    // the NEW bill, never the 17325 the draft was written with.
    expect(resolveCashAmount(order)).toMatchObject({
      paise: 22470,
      ambiguous: false,
      source: "split_paise",
    });
    // The notification/KOT fallback chain resolves the same number.
    expect(order.totals?.grandTotal || order.pricing?.grandTotal || order.total).toBe(224.7);
  });

  it("refreshes a draft promo snapshot to the discount actually stamped", async () => {
    // A promo copy left on the order from the draft (the customer-facing
    // `{ code, discount }` createOnlineDraft writes). This re-price applies no
    // coupon, so the stale 20 cannot outlive the stamped bill.
    seedDraft({ promo: { code: "QA20", discount: 20, label: "Draft coupon" } });

    await createPaymentOrder({
      orderId: ORDER,
      items,
      branchId: BRANCH,
      orderType: "takeaway",
      customerId: UID,
      idempotencyKey: "k_fields_promo",
    });

    const order = savedDocs[`orders/${ORDER}`];
    expect(order.pricing.discount).toBe(0);
    expect(order.promo.discount).toBe(order.pricing.discount);
    // Firestore's merge keeps the untouched promo fields.
    expect(order.promo).toMatchObject({ code: "QA20", label: "Draft coupon" });
  });
});
