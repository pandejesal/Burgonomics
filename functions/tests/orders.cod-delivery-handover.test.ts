import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * F6 (integration-truth 2026-11-20, cycle 3, finding 8):
 * "A COD *delivery* order can never be handed over — `createCashOrder` mints no
 * hand-over code; only the paid-capture confirm path does."
 *
 * The owner decision of 2026-11-20 made cash on delivery a launch lane, so the
 * hand-over code has to exist at the SAME lifecycle point a paid order's does:
 * the moment the order becomes CONFIRMED. A COD order has no gateway capture to
 * mint from, so the proof is the server-owned `paymentChannel: "cash"` marker
 * plus the server-computed `cashDuePaise`.
 *
 * This suite is the RED-first contract for that fix:
 *   - COD delivery: the code is minted in the SAME write as CONFIRMED,
 *   - COD takeaway / walk-in / client-typed "cod" without the server marker,
 *   - an already-collected order is never re-minted,
 *   - the existing lockout rules still hold end to end,
 *   - the paid lane is not affected at all.
 */
const h = vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  const docs = new Map<string, any>();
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
  });
  const db: any = {
    collection: (name: string) => ({ doc: (id: string) => ref(name, id) }),
    runTransaction: async (callback: (tx: any) => Promise<any>) => {
      const pending: Array<() => void> = [];
      const result = await callback({
        get: async (reference: any) => reference.get(),
        set: (reference: any, data: any, options?: { merge?: boolean }) =>
          pending.push(() => apply(reference.path, data, options?.merge)),
        create: (reference: any, data: any) => {
          if (docs.has(reference.path)) throw new Error("already exists");
          pending.push(() => apply(reference.path, data, false));
        },
        update: (reference: any, data: any) =>
          pending.push(() => apply(reference.path, data, true)),
      });
      for (const write of pending) write();
      return result;
    },
  };
  return { docs, db, reset: () => docs.clear() };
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
    default: { firestore: vi.fn(() => h.db), auth: vi.fn(() => ({})), initializeApp: vi.fn(), apps: [{ name: "mock" }] },
    firestore,
    auth: vi.fn(() => ({})),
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
vi.mock("../src/core/errors", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/core/errors")>()),
  captureErrorSnapshot: vi.fn(async () => "hermetic_error_snapshot"),
}));

import { createCashOrder } from "../src/modules/orders/createCashOrder";
import { bumpOrderStatus } from "../src/modules/orders/orderStatus";
import { manualBranchDispatch } from "../src/modules/porter/porter.service";
import { verifyDeliveryOtp } from "../src/modules/orders/deliveryHandover.service";
import {
  computeDeliveryOtpHash,
  deriveDeliveryOtp,
  hasDeliveryOtpHash,
} from "../src/modules/orders/deliveryOtp";

const CUSTOMER = "customer_a";
const STAFF = { uid: "staff_a", role: "branch_staff", branchIds: ["branch_a"] };
const ORDER = "ord_cod_delivery_1";

beforeEach(() => {
  h.reset();
  vi.stubEnv("OTP_HMAC_SECRET", "hermetic_cod_handover_secret");
  h.docs.set("branches/branch_a", {
    name: "Surat Adajan",
    city: "Surat",
    packagingFee: 15,
    cashOnDelivery: {
      enabled: true,
      maxOrderValuePaise: 500000,
      courierCod: { enabled: true, providers: { borzo: true, shadowfax: true } },
    },
  });
  h.docs.set("products/p1", {
    name: "Paneer Makhani Burger",
    branchId: "branch_a",
    price: 100,
    inStock: true,
  });
  h.docs.set("stores/s1", { partnerBranchId: "branch_a" });
});

/**
 * A PRE-LAUNCH COD delivery, seeded as history. New payable delivery cash
 * orders are refused now, so these hand-over/status/reconciliation tests start
 * from an existing historical order instead of a forbidden new checkout. The
 * server-written cash shape is still produced by createCashOrder (takeaway),
 * then reflected to the old delivery document; no history is cancelled.
 */
async function createCodDelivery(orderId = ORDER, extra: Record<string, any> = {}) {
  await createCashOrder(CUSTOMER, {
    orderId,
    storeId: "s1",
    orderType: "takeaway",
    items: [{ productId: "p1", quantity: 1 }],
    // ₹100 pre-GST food + 5% GST ₹5 + ₹15 packaging + 5% GST ₹0.75 = ₹120.75.
    expectedTotalPaise: 12075,
  });
  const seeded = documentOf(orderId);
  h.docs.set(`orders/${orderId}`, {
    ...seeded,
    orderType: "delivery",
    fulfillment: "delivery",
    fulfillmentType: "delivery",
    deliveryAddress: { line1: "1 Main Road", lat: 21.2, lng: 72.8, city: "Surat" },
    // ₹120.75 + ₹50 delivery (untaxed) = ₹170.75 cash due.
    cashDuePaise: 17075,
    pricing: {
      ...seeded.pricing,
      grandTotal: 170.75,
      deliveryFee: 50,
      split: { ...seeded.pricing.split, totalAmountPaise: 17075 },
    },
    totals: { ...seeded.totals, grandTotal: 170.75, deliveryFee: 50 },
    total: 170.75,
    deliveryFee: 50,
    cashOnDelivery: {
      maxOrderValuePaise: seeded.cashOnDelivery?.maxOrderValuePaise ?? 500000,
      courierCod: { enabled: true, providers: { borzo: true, shadowfax: true } },
    },
    dispatchType: "manual_branch_terminal",
    ...extra,
  });
  return documentOf(orderId);
}

function documentOf(orderId = ORDER) {
  return h.docs.get(`orders/${orderId}`);
}

describe("F6: a COD delivery order gets its hand-over code at confirmation", () => {
  it("mints the v2 code in the SAME write as the kitchen accept (PLACED -> CONFIRMED)", async () => {
    await createCodDelivery();
    expect(documentOf().orderType).toBe("delivery");
    expect(documentOf().paymentChannel).toBe("cash");
    expect(hasDeliveryOtpHash(documentOf())).toBe(false);

    await bumpOrderStatus({ orderId: ORDER, status: "accepted", caller: STAFF });

    const order = documentOf();
    expect(order.status).toMatchObject({ code: "CONFIRMED", terminal: false });
    expect(order.deliveryOtpVersion).toBe(2);
    expect(order.deliveryOtpHash).toBe(
      computeDeliveryOtpHash(deriveDeliveryOtp(ORDER), ORDER, 2)
    );
    // The customer's own screen can now reopen the code.
    expect(order.deliveryOtp).toBeUndefined();
    expect(order.deliveryOtpConsumedAt).toBeUndefined();
  });

  it("durably queues the KOT in the accept transaction — and never before acceptance", async () => {
    // Walk-in cash: no queue stamp exists at creation; the SERVER cash
    // create lane stamps its own orders, this seeded walk-in does not.
    h.docs.set("orders/ord_walkin_queue", {
      customerId: "cust_walkin", branchId: "branch_a", orderType: "takeaway",
      status: { code: "PLACED", terminal: false },
      paymentMethod: "cash", paymentStatus: "pending", payment: { method: "cash", status: "pending" },
    });
    expect(h.docs.get("orders/ord_walkin_queue").petpoojaStatus).toBeUndefined();

    await bumpOrderStatus({ orderId: "ord_walkin_queue", status: "accepted", caller: STAFF });

    const walkin = h.docs.get("orders/ord_walkin_queue");
    expect(walkin.status).toMatchObject({ code: "CONFIRMED", terminal: false });
    // The accept intent is durable in the SAME write as the status, so a
    // disabled bridge / crash / failed claim in the inline trigger push
    // cannot lose the ticket: the retry worker's pending_retry scan sees it.
    expect(walkin.petpoojaStatus).toBe("pending_retry");
    expect(walkin.petpoojaSyncStatus).toBe("pending_retry");

    // Server cash orders are stamped at create and stay queued at accept.
    await createCodDelivery();
    expect(documentOf().petpoojaStatus).toBe("pending_retry");
    await bumpOrderStatus({ orderId: ORDER, status: "accepted", caller: STAFF });
    expect(documentOf().petpoojaStatus).toBe("pending_retry");
    expect(documentOf().petpoojaSyncStatus).toBe("pending_retry");

    // A gateway order's accept bump is NOT this lane: no queue stamp is
    // written here (its confirm already queued/synced the KOT).
    h.docs.set("orders/ord_gateway_queue", {
      customerId: CUSTOMER, branchId: "branch_a", orderType: "delivery",
      status: { code: "PLACED", terminal: false },
      paymentChannel: "razorpay",
      paymentMethod: "upi", paymentStatus: "completed", payment: { method: "upi", status: "completed" },
    });
    await bumpOrderStatus({ orderId: "ord_gateway_queue", status: "accepted", caller: STAFF });
    expect(h.docs.get("orders/ord_gateway_queue").petpoojaStatus).toBeUndefined();
  });

  it("is idempotent: a repeated accept never rewrites or reissues the code", async () => {
    await createCodDelivery();
    await bumpOrderStatus({ orderId: ORDER, status: "accepted", caller: STAFF });
    const first = documentOf().deliveryOtpHash;
    await bumpOrderStatus({ orderId: ORDER, status: "accepted", caller: STAFF });
    expect(documentOf().deliveryOtpHash).toBe(first);
    expect(documentOf().deliveryOtpVersion).toBe(2);
  });

  it("backfills a COD delivery confirmed before this fix on its next kitchen move", async () => {
    await createCodDelivery();
    // Simulate a pre-fix confirmation: CONFIRMED with no hand-over code.
    h.docs.set(`orders/${ORDER}`, {
      ...documentOf(),
      status: { code: "CONFIRMED", label: "Order confirmed", kind: "upcoming", terminal: false },
      dispatchType: "manual_branch_terminal",
      deliveryStatus: "dispatched",
      riderName: "In-house rider",
      riderPhone: "9999999999",
    });
    await bumpOrderStatus({ orderId: ORDER, status: "out_for_delivery", caller: STAFF });
    expect(documentOf().status.code).toBe("OUT_FOR_DELIVERY");
    expect(documentOf().deliveryOtpHash).toBe(
      computeDeliveryOtpHash(deriveDeliveryOtp(ORDER), ORDER, 2)
    );
  });

  it("leaves COD takeaway and walk-in alone, and refuses a client-typed 'cod' without the server marker", async () => {
    await createCodDelivery(ORDER, { orderType: "takeaway", deliveryQuoteId: undefined, expectedTotalPaise: 12075, address: undefined, deliveryAddress: undefined });
    await bumpOrderStatus({ orderId: ORDER, status: "accepted", caller: STAFF });
    expect(documentOf().status.code).toBe("CONFIRMED");
    expect(hasDeliveryOtpHash(documentOf())).toBe(false);

    h.docs.set("orders/ord_walkin_cod", {
      customerId: "cust_walkin", branchId: "branch_a", orderType: "takeaway",
      status: { code: "PLACED", terminal: false },
      paymentMethod: "cash", paymentStatus: "pending", payment: { method: "cash", status: "pending" },
    });
    await bumpOrderStatus({ orderId: "ord_walkin_cod", status: "accepted", caller: STAFF });
    expect(h.docs.get("orders/ord_walkin_cod").deliveryOtpHash).toBeUndefined();

    // A doc that merely CLAIMS cod is not a server cash order: no marker, no amount.
    h.docs.set("orders/ord_client_cod", {
      customerId: CUSTOMER, branchId: "branch_a", orderType: "delivery",
      status: { code: "PLACED", terminal: false },
      paymentMethod: "cod", paymentStatus: "pending", payment: { method: "cod", status: "pending" },
    });
    // A2: a client-writable `method: "cod"` is not proof of cash. The kitchen
    // gate refuses the bump outright instead of admitting a fake cash order.
    await expect(
      bumpOrderStatus({ orderId: "ord_client_cod", status: "accepted", caller: STAFF })
    ).rejects.toMatchObject({ statusCode: 409, code: "ORDER_NOT_PAID" });
    expect(h.docs.get("orders/ord_client_cod").deliveryOtpHash).toBeUndefined();
    // A refused accept queues nothing: no ticket (or worker row) for a bump
    // that never committed.
    expect(h.docs.get("orders/ord_client_cod").petpoojaStatus).toBeUndefined();
  });

  it("never mints for an already-collected or gateway-paid order", async () => {
    await createCodDelivery();
    h.docs.set(`orders/${ORDER}`, {
      ...documentOf(),
      cashCollectedPaise: 17075,
      paymentStatus: "paid",
      payment: { method: "cod", status: "completed", cashCollectedPaise: 17075 },
    });
    await bumpOrderStatus({ orderId: ORDER, status: "accepted", caller: STAFF });
    expect(documentOf().deliveryOtpHash).toBeUndefined();
  });

  it("mints at in-house dispatch when the accept came from the POS and wrote no code", async () => {
    await createCodDelivery();
    // A POS-accepted COD delivery: CONFIRMED, still no hand-over code.
    h.docs.set(`orders/${ORDER}`, {
      ...documentOf(),
      status: { code: "CONFIRMED", label: "Order confirmed", kind: "upcoming", terminal: false },
      petpoojaStatus: "synced",
    });
    await manualBranchDispatch({
      orderId: ORDER,
      riderName: "In-house rider",
      riderPhone: "9999999999",
      caller: STAFF,
    });
    const order = documentOf();
    expect(order.deliveryStatus).toBe("dispatched");
    expect(order.dispatchType).toBe("manual_branch_terminal");
    expect(order.deliveryOtpHash).toBe(
      computeDeliveryOtpHash(deriveDeliveryOtp(ORDER), ORDER, 2)
    );
    expect(order.deliveryOtpVersion).toBe(2);
  });
});

describe("F6 end to end: dispatch, lockout, then the correct code completes the COD delivery", () => {
  it("mints, locks out three wrong guesses, and marks the cash collected on the right code", async () => {
    await createCodDelivery();
    await bumpOrderStatus({ orderId: ORDER, status: "accepted", caller: STAFF });
    const code = deriveDeliveryOtp(ORDER);

    // The branch terminal assigns its in-house rider, then tells the customer
    // the food is on the way (the dispatch lanes themselves are unchanged).
    h.docs.set(`orders/${ORDER}`, {
      ...documentOf(),
      dispatchType: "manual_branch_terminal",
      deliveryStatus: "dispatched",
      riderName: "In-house rider",
      riderPhone: "9999999999",
    });
    await bumpOrderStatus({ orderId: ORDER, status: "out_for_delivery", caller: STAFF });
    const dispatched = documentOf();
    expect(dispatched.status.code).toBe("OUT_FOR_DELIVERY");
    expect(dispatched.cashCollectedPaise).toBeUndefined();

    for (const guess of ["0000", "1111"]) {
      await expect(
        verifyDeliveryOtp({ orderId: ORDER, otp: guess, caller: STAFF })
      ).rejects.toMatchObject({ code: "DELIVERY_OTP_INVALID", statusCode: 400 });
    }
    await expect(
      verifyDeliveryOtp({ orderId: ORDER, otp: "2222", caller: STAFF })
    ).rejects.toMatchObject({ code: "DELIVERY_OTP_LOCKED", statusCode: 429 });
    expect(documentOf().deliveryOtpAttempts).toBe(3);
    expect(Number(documentOf().deliveryOtpLockedUntil)).toBeGreaterThan(Date.now());
    // The correct code is refused while the lock holds (existing rule, kept).
    await expect(
      verifyDeliveryOtp({ orderId: ORDER, otp: code, caller: STAFF })
    ).rejects.toMatchObject({ code: "DELIVERY_OTP_LOCKED", statusCode: 429 });
    expect(documentOf().status.code).toBe("OUT_FOR_DELIVERY");
    expect(documentOf().cashCollectedPaise).toBeUndefined();

    // The lockout is time-based; this test only moves the clock forward.
    h.docs.set(`orders/${ORDER}`, { ...documentOf(), deliveryOtpLockedUntil: Date.now() - 1 });

    await expect(
      verifyDeliveryOtp({ orderId: ORDER, otp: code, caller: STAFF })
    ).resolves.toMatchObject({ success: true, orderId: ORDER });

    const delivered = documentOf();
    expect(delivered.status).toMatchObject({ code: "DELIVERED", terminal: true });
    expect(delivered.deliveryStatus).toBe("delivered");
    expect(delivered.cashCollectedPaise).toBe(17075);
    expect(delivered.cashCollectedAt).toBe("SERVER_TS");
    expect(delivered.paymentStatus).toBe("paid");
    expect(delivered.payment).toMatchObject({
      method: "cod",
      status: "completed",
      cashCollectedPaise: 17075,
    });
    // Cash is never dressed up as a gateway capture.
    expect(delivered.paymentChannel).toBe("cash");
    expect(delivered.payment.capturedAmountPaise).toBeUndefined();
    expect(delivered["payment.capturedAmountPaise"]).toBeUndefined();
    // The code is burnt exactly like a paid order's.
    expect(delivered.deliveryOtpHash).toBeNull();
    expect(delivered.deliveryOtpConsumedAt).toBe("SERVER_TS");
  });

  it("refuses a customer-typed code path and another outlet's staff, as before", async () => {
    await createCodDelivery();
    await bumpOrderStatus({ orderId: ORDER, status: "accepted", caller: STAFF });
    h.docs.set(`orders/${ORDER}`, {
      ...documentOf(),
      dispatchType: "manual_branch_terminal",
      deliveryStatus: "dispatched",
    });
    await bumpOrderStatus({ orderId: ORDER, status: "out_for_delivery", caller: STAFF });
    await expect(
      verifyDeliveryOtp({
        orderId: ORDER,
        otp: deriveDeliveryOtp(ORDER),
        caller: { uid: "staff_b", role: "branch_staff", branchIds: ["branch_b"] },
      })
    ).rejects.toThrow(/outside your assigned branches/);
  });
});

describe("F6 regression: the paid delivery lane is untouched", () => {
  const PAID = "ord_paid_delivery_1";

  function seedPaidDelivery() {
    h.docs.set(`orders/${PAID}`, {
      customerId: CUSTOMER,
      userId: CUSTOMER,
      branchId: "branch_a",
      orderType: "delivery",
      fulfillment: "delivery",
      status: { code: "PLACED", terminal: false },
      paymentChannel: "razorpay",
      paymentStatus: "completed",
      payment: { status: "completed", capturedAmountPaise: 15900, razorpayPaymentId: "pay_hermetic" },
      deliveryOtpHash: computeDeliveryOtpHash(deriveDeliveryOtp(PAID), PAID, 2),
      deliveryOtpVersion: 2,
    });
  }

  it("keeps the code a gateway capture minted and adds no cash fields", async () => {
    seedPaidDelivery();
    await bumpOrderStatus({ orderId: PAID, status: "accepted", caller: STAFF });
    const order = h.docs.get(`orders/${PAID}`);
    expect(order.status.code).toBe("CONFIRMED");
    expect(order.deliveryOtpHash).toBe(computeDeliveryOtpHash(deriveDeliveryOtp(PAID), PAID, 2));
    expect(order.cashCollectedPaise).toBeUndefined();
    expect(order.cashCycle).toBeUndefined();
    expect(order.paymentChannel).toBe("razorpay");
    expect(order.payment.capturedAmountPaise).toBe(15900);
  });

  it("still completes through the same hand-over and marks no cash", async () => {
    seedPaidDelivery();
    await bumpOrderStatus({ orderId: PAID, status: "accepted", caller: STAFF });
    h.docs.set(`orders/${PAID}`, {
      ...h.docs.get(`orders/${PAID}`),
      dispatchType: "manual_branch_terminal",
      deliveryStatus: "dispatched",
    });
    await bumpOrderStatus({ orderId: PAID, status: "out_for_delivery", caller: STAFF });
    await verifyDeliveryOtp({
      orderId: PAID,
      otp: deriveDeliveryOtp(PAID),
      caller: STAFF,
    });
    const order = h.docs.get(`orders/${PAID}`);
    expect(order.status).toMatchObject({ code: "DELIVERED", terminal: true });
    expect(order.cashCollectedPaise).toBeUndefined();
    expect(order.paymentStatus).toBe("completed");
    expect(order.paymentChannel).toBe("razorpay");
  });
});
