import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `createPaymentOrder` read budget (perf finding #2) + the gates that must not
 * move for it.
 *
 * The checkout minted a payable gateway order while reading the outlet TWICE:
 * the F2 gate (`stores/{storeId}` + `branches/{branchId}`) ran once before the
 * intent lookup and then again, with identical arguments and a discarded
 * result, immediately before the mint. That second pair was pure overhead on
 * the hottest money path — a reused intent can be hours old, so re-gating is
 * meaningful there and `checkReturn` still does it, but on a FRESH checkout the
 * gate had already run milliseconds earlier in the same request.
 *
 * Pinned here:
 *   - the storefront document is read exactly ONCE per fresh checkout,
 *   - the ORDER document is still read twice: the ownership/paid/terminal gate
 *     and the in-transaction fence read that detects a concurrent retire. That
 *     is the read that stops one customer paying for another's order, and it
 *     must never be served from the earlier snapshot,
 *   - a non-owner is refused before any outlet read or gateway mint,
 *   - a tampered request body (cheaper price, different item, fake totals,
 *     fake packaging fee) does not move the amount: the STORED order is priced.
 */

const h = vi.hoisted(() => {
  const docs: Record<string, any> = {};
  /** Path -> number of `get()` calls (plain and in-transaction). */
  const reads: Record<string, number> = {};
  const writes: string[] = [];

  const has = (path: string) => Object.prototype.hasOwnProperty.call(docs, path);

  const snapshotOf = (path: string, ref: any) => ({
    exists: has(path),
    id: ref.id,
    data: () => docs[path],
    ref,
  });

  const makeRef = (collection: string, id: string) => {
    const path = `${collection}/${id}`;
    const ref: any = {
      id,
      path,
      get: async () => {
        reads[path] = (reads[path] ?? 0) + 1;
        return snapshotOf(path, ref);
      },
      set: async (data: any, options?: { merge?: boolean }) => {
        writes.push(path);
        docs[path] = options?.merge && has(path) ? { ...docs[path], ...data } : data;
      },
      create: async (data: any) => {
        writes.push(path);
        if (has(path)) {
          const err: any = new Error("Document already exists");
          err.code = 6;
          throw err;
        }
        docs[path] = data;
      },
      update: async (data: any) => {
        writes.push(path);
        docs[path] = { ...(docs[path] ?? {}), ...data };
      },
    };
    return ref;
  };

  const collection = (name: string) => ({
    doc: (id: string) => makeRef(name, id),
    where: (field: string, _operator: string, value: any) => {
      const query: any = {
        limit: () => query,
        get: async () => {
          const matched = Object.keys(docs)
            .filter((path) => path.startsWith(`${name}/`))
            .filter((path) => docs[path]?.[field] === value)
            .map((path) => ({ id: path.slice(name.length + 1), data: () => docs[path] }));
          return { empty: matched.length === 0, docs: matched };
        },
      };
      return query;
    },
  });

  const db: any = {
    collection,
    runTransaction: async (callback: (tx: any) => Promise<any>) => {
      const pending: Array<() => void> = [];
      let wrote = false;
      const tx: any = {
        get: async (ref: any) => {
          // Firestore forbids a read after the transaction's first write.
          if (wrote) throw new Error("FIRESTORE_READ_AFTER_WRITE");
          return ref.get();
        },
        set: (ref: any, data: any, options?: any) => {
          wrote = true;
          pending.push(() => ref.set(data, options));
        },
        create: (ref: any, data: any) => {
          wrote = true;
          pending.push(() => ref.create(data));
        },
        update: (ref: any, data: any) => {
          wrote = true;
          pending.push(() => ref.update(data));
        },
      };
      const result = await callback(tx);
      for (const commit of pending) await commit();
      return result;
    },
  };

  const reset = () => {
    for (const path of Object.keys(docs)) delete docs[path];
    for (const path of Object.keys(reads)) delete reads[path];
    writes.length = 0;
  };

  return { docs, reads, writes, db, reset };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (amount: number) => amount,
    delete: () => "MOCK_DELETE",
  };
  const firestoreFn: any = vi.fn(() => h.db);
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
import { config } from "../src/config/env";
import { serverOnlineDraft } from "./helpers/onlineDraft";
import { openStorefront } from "./helpers/storefronts";

const UID = "cust_reads";
const OTHER_UID = "cust_someone_else";
const BRANCH = "branch_a";
const STORE = "store_live";
const ORDER_ID = "ord_reads";
const STOREFRONT_PATH = `stores/${STORE}`;
const BRANCH_PATH = `branches/${BRANCH}`;
const ORDER_PATH = `orders/${ORDER_ID}`;

let previousMockGateway: boolean;

/** A production-shaped draft: `paymentStarted` is a boolean, so the intent
 *  transaction takes its in-transaction order read (the fence). */
function seedOrder(overrides: Record<string, any> = {}) {
  const order = serverOnlineDraft({
    id: ORDER_ID,
    customerId: UID,
    userId: UID,
    orderType: "takeaway",
    branchId: BRANCH,
    storeId: STORE,
    items: [{ id: "l1", productId: "p1", name: "Burger", price: 500, quantity: 1 }],
    ...overrides,
  });
  order.onlineDraft = { ...order.onlineDraft, paymentStarted: false };
  h.docs[ORDER_PATH] = order;
  return order;
}

function request(overrides: Record<string, any> = {}) {
  return {
    orderId: ORDER_ID,
    items: [{ id: "l1", productId: "p1", name: "Burger", price: 500, quantity: 1 }],
    orderType: "takeaway" as const,
    customerId: UID,
    ...overrides,
  };
}

beforeEach(() => {
  h.reset();
  previousMockGateway = config.mock.paymentGateway;
  config.mock.paymentGateway = true;
  h.docs[BRANCH_PATH] = { packagingFee: 22, royaltyPercentage: 20 };
  h.docs[STOREFRONT_PATH] = openStorefront(BRANCH);
  h.docs["products/p1"] = {
    branchId: BRANCH,
    name: "Burger",
    price: 500,
    inStock: true,
  };
  clearBranchPricingCache();
});

afterEach(() => {
  config.mock.paymentGateway = previousMockGateway;
});

describe("a fresh checkout reads the outlet once", () => {
  it("reads stores/{id} once and branches/{id} once before the mint", async () => {
    seedOrder();

    const result = await createPaymentOrder(request({ idempotencyKey: "k_reads" }));

    // Server-priced amount: 500 food + 25.00 food GST + 22 packaging + 1.10.
    expect(result.pricing.foodSubtotal).toBe(500);
    expect(result.pricing.packagingFee).toBe(22);
    expect(result.pricing.grandTotal).toBe(548.1);
    expect(result.amountPaise).toBe(54_810);

    // The duplicate outlet gate is gone: the storefront document — which only
    // the outlet gate reads — is fetched ONCE (before the change: 2).
    expect(h.reads[STOREFRONT_PATH]).toBe(1);
    // One gate read + one pricing read (cache cleared per test), not two gates.
    expect(h.reads[BRANCH_PATH]).toBe(2);
  });

  it("still reads the ORDER document twice: the ownership gate and the in-transaction fence", async () => {
    seedOrder();

    await createPaymentOrder(request({ idempotencyKey: "k_reads_order" }));

    // assertPayableOrderDoc (owner/paid/terminal/draft) + the fence read inside
    // the pricing-stamp transaction. Neither may be served from the other's
    // snapshot: the first decides whether we may price at all, the second is
    // what fails the commit when the draft was retired or re-minted meanwhile.
    expect(h.reads[ORDER_PATH]).toBe(2);
    expect(h.docs[ORDER_PATH].pricing.grandTotal).toBe(548.1);
    expect(h.docs[ORDER_PATH].onlineDraft.paymentStarted).toBe(true);
  });
});

describe("the ownership and amount gates did not move", () => {
  it("refuses another customer's order before any outlet read or mint", async () => {
    seedOrder();

    await expect(
      createPaymentOrder(request({ customerId: OTHER_UID, idempotencyKey: "k_owner" }))
    ).rejects.toMatchObject({ code: "ORDER_NOT_OWNED", statusCode: 409 });

    expect(h.reads[STOREFRONT_PATH]).toBeUndefined();
    expect(h.reads[BRANCH_PATH]).toBeUndefined();
    expect(h.docs["payment_intents/k_owner"]).toBeUndefined();
    expect(h.docs[ORDER_PATH].pricing).toBeUndefined();
  });

  it("keeps a guest from paying an order that names a customer", async () => {
    seedOrder({ customerId: UID });

    await expect(
      createPaymentOrder(request({ customerId: "guest", idempotencyKey: "k_guest" }))
    ).rejects.toMatchObject({ code: "ORDER_NOT_OWNED" });
  });

  it("refuses an already-paid order and mints nothing", async () => {
    seedOrder({ paymentStatus: "completed", payment: { method: "online", status: "completed" } });

    await expect(
      createPaymentOrder(request({ idempotencyKey: "k_paid" }))
    ).rejects.toMatchObject({ code: "ORDER_ALREADY_PAID", statusCode: 409 });
    expect(h.docs["payment_intents/k_paid"]).toBeUndefined();
  });

  it("prices the STORED order even when the body claims cheaper lines and fake totals", async () => {
    seedOrder();

    const result = await createPaymentOrder(
      request({
        idempotencyKey: "k_tampered",
        // Every one of these used to be money if the request were priced.
        items: [{ id: "l1", productId: "p_cheap", name: "Free burger", price: 1, quantity: 1 }],
        packagingFee: 0,
        deliveryFee: 0,
        amountPaise: 1,
        grandTotal: 1,
        pricing: { grandTotal: 1, foodSubtotal: 1 },
      })
    );

    expect(result.amountPaise).toBe(54_810);
    expect(result.pricing.foodSubtotal).toBe(500);
    expect(result.pricing.packagingFee).toBe(22);
    const intent = h.docs["payment_intents/k_tampered"];
    expect(intent.amountPaise).toBe(54_810);
    expect(intent.pricing.grandTotal).toBe(548.1);
    expect(h.docs[ORDER_PATH].pricing.grandTotal).toBe(548.1);
  });

  it("refuses a closed outlet and mints nothing", async () => {
    seedOrder();
    h.docs[STOREFRONT_PATH] = openStorefront(BRANCH, { isOpen: false });

    await expect(
      createPaymentOrder(request({ idempotencyKey: "k_closed" }))
    ).rejects.toMatchObject({ code: "STORE_CLOSED", statusCode: 409 });
    expect(h.docs["payment_intents/k_closed"]).toBeUndefined();
    expect(h.docs[ORDER_PATH].pricing).toBeUndefined();
  });

  it("reuses an open intent for the same key instead of minting a second order", async () => {
    seedOrder();

    const first = await createPaymentOrder(request({ idempotencyKey: "k_reuse" }));
    const second = await createPaymentOrder(request({ idempotencyKey: "k_reuse" }));

    expect(second.razorpayOrderId).toBe(first.razorpayOrderId);
    expect(second.amountPaise).toBe(54_810);
    expect(
      Object.keys(h.docs).filter((path) => path.startsWith("payment_intents/"))
    ).toHaveLength(1);
  });

  it("still re-gates a REUSED intent: a store that closed after the mint is refused", async () => {
    seedOrder();

    const first = await createPaymentOrder(request({ idempotencyKey: "k_reuse_closed" }));
    // Handing back a live intent is the one place where re-reading the outlet
    // genuinely buys freshness: the intent can sit payable for its whole TTL.
    h.docs[STOREFRONT_PATH] = openStorefront(BRANCH, { isOpen: false });

    await expect(
      createPaymentOrder(request({ idempotencyKey: "k_reuse_closed" }))
    ).rejects.toMatchObject({ code: "STORE_CLOSED", statusCode: 409 });
    // The already-minted gateway order is still the only one.
    expect(h.docs["payment_intents/k_reuse_closed"].razorpayOrderId).toBe(
      first.razorpayOrderId
    );
  });
});
