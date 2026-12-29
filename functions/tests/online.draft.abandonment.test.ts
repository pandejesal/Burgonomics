import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * F1 — abandoned / failed / sweep-cancelled online draft retirement.
 *
 * Money-safety contract pinned here:
 *  - `paymentStatus: "failed"` (gateway `payment.failed` webhook evidence) can be
 *    RETIRED and CLOSED (`CANCELLED`), even with `paymentStarted: true` and an
 *    already-minted Razorpay order, so a customer whose card failed can change
 *    items and order again;
 *  - an order already in terminal CANCELLED/EXPIRED (e.g. the 30-min sweep) can
 *    be fenced/retired idempotently without rewriting its terminal reason and
 *    is NEVER reused for a new total;
 *  - an unchanged retry of a still-open `failed` draft keeps its original total
 *    and gateway-order reuse semantics (`paymentRecovery` / failed retry);
 *  - a PLACED/pending draft with `paymentStarted` (no gateway failure), or a
 *    `failed` draft carrying ANY capture/payment-id/reconciliation/live-verify
 *    marker, refuses retirement with `DRAFT_PAYMENT_IN_PROGRESS` and stays open.
 */
const h = vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  const docs = new Map<string, any>();
  const copy = (value: any) => (value === undefined ? undefined : structuredClone(value));
  const apply = (path: string, data: any, merge = false) =>
    docs.set(path, merge ? { ...(docs.get(path) ?? {}), ...copy(data) } : copy(data));
  const ref = (collection: string, id: string) => {
    const path = `${collection}/${id}`;
    return {
      id,
      path,
      get: async () => ({ exists: docs.has(path), id, data: () => copy(docs.get(path)) }),
      set: async (data: any, options?: { merge?: boolean }) => apply(path, data, options?.merge),
      create: async (data: any) => {
        if (docs.has(path)) throw new Error("already exists");
        apply(path, data);
      },
      update: async (data: any) => apply(path, data, true),
    };
  };
  const collection = (name: string) => ({
    doc: (id: string) => ({
      ...ref(name, id),
      collection: (child: string) => collection(`${name}/${id}/${child}`),
    }),
  });
  let tail: Promise<unknown> = Promise.resolve();
  const db: any = {
    collection,
    runTransaction: (callback: (tx: any) => Promise<any>) => {
      const run = tail.then(async () => {
        const pending: Array<() => void> = [];
        let wrote = false;
        const result = await callback({
          get: async (reference: any) => {
            if (wrote) throw new Error("FIRESTORE_READ_AFTER_WRITE");
            return reference.get();
          },
          set: (reference: any, data: any, options?: { merge?: boolean }) => {
            wrote = true;
            pending.push(() => apply(reference.path, data, options?.merge));
          },
          create: (reference: any, data: any) => {
            wrote = true;
            pending.push(() => {
              if (docs.has(reference.path)) throw new Error("already exists");
              apply(reference.path, data);
            });
          },
          update: (reference: any, data: any) => {
            wrote = true;
            pending.push(() => apply(reference.path, data, true));
          },
        });
        for (const write of pending) write();
        return result;
      });
      tail = run.catch(() => undefined);
      return run;
    },
  };
  let mintCounter = 0;
  const gatewayCreate = vi.fn(async () => ({ id: `rzp_order_ab_${++mintCounter}` }));
  const gatewayCancel = vi.fn(async () => ({}));
  return { docs, db, gatewayCreate, gatewayCancel, resetCounter: () => { mintCounter = 0; } };
});

vi.mock("../src/core/firebase", () => ({ db: h.db }));
vi.mock("firebase-admin", () => {
  const firestore: any = vi.fn(() => h.db);
  firestore.FieldValue = {
    serverTimestamp: () => "SERVER_TS",
    increment: (n: number) => n,
    arrayUnion: (v: any) => [v],
    delete: () => "DELETE",
  };
  return {
    default: { firestore, auth: vi.fn(() => ({})), messaging: vi.fn(() => ({})), initializeApp: vi.fn(), apps: [{ name: "mock" }] },
    firestore, auth: vi.fn(() => ({})), messaging: vi.fn(() => ({})), initializeApp: vi.fn(), apps: [{ name: "mock" }],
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
  getRazorpayClient: () => ({
    orders: { create: h.gatewayCreate, cancel: h.gatewayCancel, fetchPayments: async () => ({ items: [] }) },
  }),
  getRazorpayKeyId: () => "rzp_live_unittest",
}));

import {
  createOnlineDraft,
  retireOnlineDraft,
} from "../src/modules/orders/createOnlineDraft";
import { createPaymentOrder } from "../src/modules/payments/razorpay.service";
import { config } from "../src/config/env";

const CUSTOMER = "customer_failed_abandon";

function draftInput(orderId: string, attemptId: string, qty = 1, extra: Record<string, any> = {}) {
  return {
    orderId,
    attemptId,
    storeId: "s1",
    orderType: "takeaway",
    items: [{ productId: "p1", quantity: qty }],
    ...extra,
  };
}

/** Exact shape the payment.failed webhook commits (webhookHandler.ts). */
function applyGatewayFailedWebhook(orderId: string, failedPaymentId = "pay_failed_1") {
  const prior = h.docs.get(`orders/${orderId}`);
  h.docs.set(`orders/${orderId}`, {
    ...prior,
    paymentStatus: "failed",
    "payment.status": "failed",
    payment: {
      ...prior.payment,
      status: "failed",
      lastFailedPaymentId: failedPaymentId,
      failedAt: "SERVER_TS",
    },
    updatedAt: "SERVER_TS",
  });
}

beforeEach(() => {
  h.docs.clear();
  h.gatewayCreate.mockClear();
  h.gatewayCancel.mockClear();
  h.resetCounter();
  config.mock.paymentGateway = false;
  config.razorpay.keyId = "rzp_live_unittest";
  config.razorpay.keySecret = "live_secret_unittest";
  h.docs.set("branches/branch_a", { name: "Surat", packagingFee: 15 });
  h.docs.set("products/p1", { name: "Burger", branchId: "branch_a", price: 100, inStock: true });
  h.docs.set("stores/s1", { id: "s1", name: "Demo", partnerBranchId: "branch_a", isOpen: true, pickupEtaMinutes: 17, etaMinutes: 45 });
});

describe("retiring a failed / abandoned online draft (F1)", () => {
  it("closes a payment.failed draft after paymentStarted:true, releases its quote, never cancels at Razorpay, and lets a changed checkout order fresh", async () => {
    const orderId = "ord_failed_close_1";
    const attemptId = "attempt_failed_close_1";
    h.docs.set(`users/${CUSTOMER}/addresses/addr_1`, { lat: 21.2, lng: 72.8, line1: "1 Main" });
    h.docs.set("delivery_fee_quotes/dfq_fail_1", {
      uid: CUSTOMER, branchId: "branch_a", dropLat: 21.2, dropLng: 72.8,
      fee: 50, expiresAt: Date.now() + 600_000, usedByOrderId: null,
    });
    const created = await createOnlineDraft(CUSTOMER, draftInput(orderId, attemptId, 2, {
      orderType: "delivery", addressId: "addr_1", deliveryQuoteId: "dfq_fail_1",
    }));
    expect(created.replayed).toBe(false);
    const firstAmount = created.amountPaise;

    // Payment started (Razorpay gateway order minted), then card failed via webhook.
    await createPaymentOrder({ orderId, customerId: CUSTOMER, orderType: "delivery", items: [], idempotencyKey: "pay_fail_key_1" });
    expect(h.docs.get(`orders/${orderId}`).onlineDraft.paymentStarted).toBe(true);
    applyGatewayFailedWebhook(orderId);

    // While still open & failed, unchanged replay is NOT locked out of retrying.
    const replay = await createOnlineDraft(CUSTOMER, draftInput(orderId, attemptId, 2, {
      orderType: "delivery", addressId: "addr_1", deliveryQuoteId: "dfq_fail_1",
    }));
    expect(replay).toMatchObject({ replayed: true, amountPaise: firstAmount, orderId });

    // Explicit retirement (e.g. customer changed items / abandoned failed payment) succeeds.
    const retired = await retireOnlineDraft(CUSTOMER, { operation: "retire", orderId, attemptId });
    expect(retired).toMatchObject({ retired: true, orderId, attemptId });
    const closed = h.docs.get(`orders/${orderId}`);
    expect(closed.status).toEqual({ code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true });
    expect(closed.cancellationReason).toBe("checkout_draft_replaced");
    expect(h.docs.get("delivery_fee_quotes/dfq_fail_1").usedByOrderId).toBeNull();
    // Never touches Razorpay order cancellation (gateway order expires on its own).
    expect(h.gatewayCancel).not.toHaveBeenCalled();

    // The closed order can NEVER mint another payment or be replayed for a new total.
    await expect(createPaymentOrder({ orderId, customerId: CUSTOMER, orderType: "delivery", items: [] } as any))
      .rejects.toMatchObject({ statusCode: 409 });
    await expect(createOnlineDraft(CUSTOMER, draftInput(orderId, attemptId, 5, {
      orderType: "delivery", addressId: "addr_1", deliveryQuoteId: "dfq_fail_1",
    }))).rejects.toMatchObject({ code: "DRAFT_RETIRED" });

    // A fresh draft with changed items + fresh quote succeeds at the NEW total.
    h.docs.set("delivery_fee_quotes/dfq_fail_2", {
      uid: CUSTOMER, branchId: "branch_a", dropLat: 21.2, dropLng: 72.8,
      fee: 50, expiresAt: Date.now() + 600_000, usedByOrderId: null,
    });
    const fresh = await createOnlineDraft(CUSTOMER, draftInput("ord_failed_close_2", "attempt_failed_close_2", 1, {
      orderType: "delivery", addressId: "addr_1", deliveryQuoteId: "dfq_fail_2",
    }));
    expect(fresh.replayed).toBe(false);
    expect(fresh.orderId).toBe("ord_failed_close_2");
    expect(fresh.amountPaise).toBeLessThan(firstAmount);

    // Repeating retire is idempotent (attempt marker fences late retries).
    await expect(retireOnlineDraft(CUSTOMER, { operation: "retire", orderId, attemptId }))
      .resolves.toMatchObject({ retired: true });
  });

  it("retires an already sweep-CANCELLED draft without rewriting its reason, and never replays it for a new total", async () => {
    const orderId = "ord_swept_1";
    const attemptId = "attempt_swept_1";
    await createOnlineDraft(CUSTOMER, draftInput(orderId, attemptId, 1));
    // Simulate the 30-min expiry sweep cancelling the PLACED draft and stamping payment failed.
    const prior = h.docs.get(`orders/${orderId}`);
    h.docs.set(`orders/${orderId}`, {
      ...prior,
      status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
      cancellationReason: "payment_not_completed",
      cancellationOrigin: "expiry_sweep",
      paymentStatus: "failed",
      "payment.status": "failed",
      payment: { ...prior.payment, status: "failed" },
      onlineDraft: { ...prior.onlineDraft, paymentStarted: true },
    });

    await expect(retireOnlineDraft(CUSTOMER, { operation: "retire", orderId, attemptId }))
      .resolves.toMatchObject({ retired: true, orderId, attemptId });
    const after = h.docs.get(`orders/${orderId}`);
    expect(after.status).toMatchObject({ code: "CANCELLED", terminal: true });
    expect(after.cancellationReason).toBe("payment_not_completed");
    expect(after.cancellationOrigin).toBe("expiry_sweep");

    // Same attempt create is refused (not replayed, never minted under old receipt).
    await expect(createOnlineDraft(CUSTOMER, draftInput(orderId, attemptId, 1)))
      .rejects.toMatchObject({ statusCode: 409, code: "DRAFT_RETIRED" });

    // Even BEFORE explicit retire, a sweep-cancelled draft cannot be replayed as PLACED.
    const orderId2 = "ord_swept_2";
    const attemptId2 = "attempt_swept_2";
    await createOnlineDraft(CUSTOMER, draftInput(orderId2, attemptId2, 1));
    const prior2 = h.docs.get(`orders/${orderId2}`);
    h.docs.set(`orders/${orderId2}`, {
      ...prior2,
      status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
      paymentStatus: "failed",
    });
    await expect(createOnlineDraft(CUSTOMER, draftInput(orderId2, attemptId2, 3)))
      .rejects.toMatchObject({ statusCode: 409, code: "IDEMPOTENCY_CONFLICT" });
    await expect(createOnlineDraft(CUSTOMER, draftInput(orderId2, attemptId2, 1)))
      .rejects.toMatchObject({ statusCode: 409, code: "ORDER_DRAFT_INVALID" });
  });

  it("retires an EXPIRED terminal draft that is proven unpaid", async () => {
    const orderId = "ord_expired_1";
    const attemptId = "attempt_expired_1";
    await createOnlineDraft(CUSTOMER, draftInput(orderId, attemptId, 1));
    const prior = h.docs.get(`orders/${orderId}`);
    h.docs.set(`orders/${orderId}`, {
      ...prior,
      status: { code: "EXPIRED", label: "Expired", kind: "cancelled", terminal: true },
    });
    await expect(retireOnlineDraft(CUSTOMER, { operation: "retire", orderId, attemptId }))
      .resolves.toMatchObject({ retired: true });
  });

  it("keeps DRAFT_PAYMENT_IN_PROGRESS for a paymentStarted PLACED/pending draft with no gateway failure", async () => {
    const orderId = "ord_inprog_1";
    const attemptId = "attempt_inprog_1";
    await createOnlineDraft(CUSTOMER, draftInput(orderId, attemptId, 1));
    await createPaymentOrder({ orderId, customerId: CUSTOMER, orderType: "takeaway", items: [], idempotencyKey: "pay_inprog_1" });
    const before = h.docs.get(`orders/${orderId}`);
    expect(before.paymentStatus).toBe("pending");
    expect(before.onlineDraft.paymentStarted).toBe(true);

    await expect(retireOnlineDraft(CUSTOMER, { operation: "retire", orderId, attemptId }))
      .rejects.toMatchObject({ statusCode: 409, code: "DRAFT_PAYMENT_IN_PROGRESS" });
    expect(h.docs.get(`orders/${orderId}`)).toEqual(before);
    expect(h.docs.get(`orders/${orderId}`).status.code).toBe("PLACED");
  });

  it.each([
    ["captured amount", { payment: { capturedAmountPaise: 12075 } }],
    ["razorpay payment id", { payment: { razorpayPaymentId: "pay_captured_late" } }],
    ["server payment channel", { paymentChannel: "razorpay" }],
    ["reconciliation review park", { reconciliation: { state: "payment_review" } }],
    ["fresh in-flight verify marker", { paymentAttempt: { status: "verifying", startedAt: Date.now() } }],
    ["held/awaiting capture status", { paymentStatus: "awaiting_capture" }],
  ])("refuses to retire a paymentStatus=failed draft carrying money/ambiguity evidence (%s)", async (_label, patch) => {
    const orderId = `ord_failed_guard_${Math.random().toString(36).slice(2, 8)}`;
    const attemptId = `attempt_${orderId}`;
    await createOnlineDraft(CUSTOMER, draftInput(orderId, attemptId, 1));
    applyGatewayFailedWebhook(orderId);
    const prior = h.docs.get(`orders/${orderId}`);
    h.docs.set(`orders/${orderId}`, {
      ...prior,
      ...patch,
      payment: patch.payment ? { ...prior.payment, ...patch.payment } : prior.payment,
    });
    const snapshot = h.docs.get(`orders/${orderId}`);
    await expect(retireOnlineDraft(CUSTOMER, { operation: "retire", orderId, attemptId }))
      .rejects.toMatchObject({ statusCode: 409, code: "DRAFT_PAYMENT_IN_PROGRESS" });
    expect(h.docs.get(`orders/${orderId}`)).toEqual(snapshot);
    expect(h.docs.get(`orders/${orderId}`).status.code).toBe("PLACED");
  });

  it("never retires a PAID/completed draft (ORDER_DRAFT_INVALID, no status change)", async () => {
    const orderId = "ord_paid_no_retire";
    const attemptId = "attempt_paid_no_retire";
    await createOnlineDraft(CUSTOMER, draftInput(orderId, attemptId, 1));
    const prior = h.docs.get(`orders/${orderId}`);
    h.docs.set(`orders/${orderId}`, {
      ...prior,
      paymentStatus: "completed",
      status: { code: "CONFIRMED", label: "Confirmed", kind: "in_progress", terminal: false },
      paymentChannel: "razorpay",
      payment: { ...prior.payment, status: "completed", razorpayPaymentId: "pay_ok", capturedAmountPaise: 12075 },
    });
    await expect(retireOnlineDraft(CUSTOMER, { operation: "retire", orderId, attemptId }))
      .rejects.toMatchObject({ statusCode: 409, code: "ORDER_DRAFT_INVALID" });
    expect(h.docs.get(`orders/${orderId}`).status.code).toBe("CONFIRMED");
  });
});
