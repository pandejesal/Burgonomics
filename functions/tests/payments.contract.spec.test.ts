import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// PAYMENTS_CONTRACT_SPEC (server half) regression rig — findings 1-3.
// Generic Firestore mock: doc get/set/create/update + chained where() queries
// evaluated in-memory over `savedDocs`, so the payment-intent lookup
// (loadPaymentIntent) and the retry worker's chained where().where().limit()
// both behave like the real client. `__throwOnGet` on a doc simulates a read
// failure (fail-closed paths).
const { mockDb, savedDocs } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const matches = (data: any, filters: Array<[string, string, any]>) =>
    filters.every(([field, op, value]) => {
      const actual = data?.[field];
      if (op === "==") return actual === value;
      if (op === "<=") return typeof actual === "number" && actual <= value;
      return false;
    });
  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: vi.fn(async () => {
        if (savedDocs[path]?.__throwOnGet) {
          const err: any = new Error("Simulated Firestore read failure");
          err.code = 7;
          throw err;
        }
        // Authoritative catalog for the fixtures: the pricing engine now
        // REFUSES a line it cannot look up (no charging the client's price),
        // so the product ids used by these tests must resolve with a price and
        // explicit availability.
        if (col === "products" && !Object.prototype.hasOwnProperty.call(savedDocs, path)) {
          const catalog: Record<string, { price: number; inStock: boolean }> = {
            p1: { price: 199, inStock: true },
          };
          const entry = catalog[id];
          if (entry) {
            return { exists: true, data: () => ({ ...entry }) };
          }
        }
        return {
          exists: Object.prototype.hasOwnProperty.call(savedDocs, path),
          data: () => savedDocs[path],
        };
      }),
      set: vi.fn(async (data: any, opts?: any) => {
        savedDocs[path] =
          opts?.merge && savedDocs[path] ? { ...savedDocs[path], ...data } : data;
      }),
      create: vi.fn(async (data: any) => {
        if (Object.prototype.hasOwnProperty.call(savedDocs, path)) {
          const err: any = new Error("Document already exists");
          err.code = 6;
          throw err;
        }
        savedDocs[path] = data;
      }),
      update: vi.fn(async (data: any) => {
        savedDocs[path] = { ...(savedDocs[path] || {}), ...data };
      }),
    };
  };
  const query = (col: string) => {
    const filters: Array<[string, string, any]> = [];
    const q: any = {
      where: (f: string, op: string, v: any) => {
        filters.push([f, op, v]);
        return q;
      },
      limit: () => q,
      get: vi.fn(async () => ({
        docs: Object.keys(savedDocs)
          .filter((p) => p.startsWith(`${col}/`) && matches(savedDocs[p], filters))
          .map((p) => {
            const id = p.slice(col.length + 1);
            return { id, ref: docRef(col, id), exists: true, data: () => savedDocs[p] };
          }),
      })),
    };
    return q;
  };
  const mockDb: any = {
    collection: (col: string) => ({
      doc: (id: string) => docRef(col, id),
      where: query(col).where,
    }),
    runTransaction: vi.fn(async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
      })
    ),
  };
  return { mockDb, savedDocs };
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

import {
  createPaymentOrder,
  verifyPayment,
  __setPaymentsFetchForTests,
} from "../src/modules/payments/razorpay.service";
import * as paymentsService from "../src/modules/payments/razorpay.service";
import { __resetRazorpayClientForTests } from "../src/modules/payments/razorpayClient";
import { config } from "../src/config/env";
import { branchMonthlyFeeId, istMonthKey } from "../src/modules/payments/monthlyFee";
import { serverOnlineDraft } from "./helpers/onlineDraft";
import { openStorefront } from "./helpers/storefronts";

/** Marks this month's fixed fee as fully collected for a branch. */
function seededMonthlyFeeMet(branchId: string): void {
  const monthKey = istMonthKey();
  savedDocs[`branch_monthly_fees/${branchMonthlyFeeId(branchId, monthKey)}`] = {
    branchId,
    monthKey,
    feePaise: 250000,
    feeCollectedPaise: 250000,
    razorpayOrders: 1,
    razorpayEarnedPaise: 250000,
    razorpayRefundedPaise: 0,
  };
}

describe("PAYMENTS_CONTRACT_SPEC server regressions (findings 1-3)", () => {
  let prevMock: boolean;
  let prevKeyId: string;
  let prevKeySecret: string;
  let prevOtp: string | undefined;

  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    __setPaymentsFetchForTests(null);
    __resetRazorpayClientForTests();
    prevMock = config.mock.paymentGateway;
    prevKeyId = config.razorpay.keyId;
    prevKeySecret = config.razorpay.keySecret;
    prevOtp = process.env.OTP_HMAC_SECRET;
    // Checkout/verify suites run in the dev mock-gateway sandbox.
    config.mock.paymentGateway = true;
    process.env.OTP_HMAC_SECRET = "test_otp_contract_spec_only";
    savedDocs["branches/branch_c1"] = { razorpayAccountId: "acc_c1d2e3" };
    // A4: the live customer storefront for the branch these checkouts price.
    savedDocs["stores/store_c1"] = openStorefront("branch_c1");
    // Month-end settlement: the branch fee ledger is complete, so no per-order
    // hold is ever applied to these orders.
    seededMonthlyFeeMet("branch_c1");
  });
  afterEach(() => {
    __setPaymentsFetchForTests(null);
    __resetRazorpayClientForTests();
    config.mock.paymentGateway = prevMock;
    config.razorpay.keyId = prevKeyId;
    config.razorpay.keySecret = prevKeySecret;
    if (prevOtp === undefined) delete process.env.OTP_HMAC_SECRET;
    else process.env.OTP_HMAC_SECRET = prevOtp;
  });


  describe("Finding 1 — createPaymentOrder customerId hijack gate (spec §1)", () => {
    const basket = {
      items: [{ id: "p1", productId: "p1", name: "Burger", price: 199, quantity: 1 }],
      branchId: "branch_c1",
      orderType: "takeaway" as const,
    };

    it("refuses checkout when the order belongs to another customer (409, nothing minted)", async () => {
      savedDocs["orders/ord_victim"] = {
        id: "ord_victim",
        customerId: "cust_victim",
        status: "pending_payment",
      };
      await expect(
        createPaymentOrder({ ...basket, orderId: "ord_victim", customerId: "cust_attacker" })
      ).rejects.toMatchObject({ statusCode: 409, code: "ORDER_NOT_OWNED" });
      // The hijack dies BEFORE money: no intent, no gateway order, no stamp.
      expect(Object.keys(savedDocs).filter((p) => p.startsWith("payment_intents/"))).toEqual([]);
      expect(savedDocs["orders/ord_victim"].pricing).toBeUndefined();
    });

    it("refuses checkout for an order that does not exist (404 ghost)", async () => {
      await expect(
        createPaymentOrder({ ...basket, orderId: "ord_ghost", customerId: "cust_a" })
      ).rejects.toMatchObject({ statusCode: 404, code: "ORDER_NOT_FOUND" });
      expect(Object.keys(savedDocs).filter((p) => p.startsWith("payment_intents/"))).toEqual([]);
    });

    it("refuses a second checkout on an already-paid order (409)", async () => {
      savedDocs["orders/ord_paid"] = {
        id: "ord_paid",
        customerId: "cust_a",
        paymentStatus: "completed",
      };
      await expect(
        createPaymentOrder({ ...basket, orderId: "ord_paid", customerId: "cust_a" })
      ).rejects.toMatchObject({ statusCode: 409, code: "ORDER_ALREADY_PAID" });
    });

    it("fails closed 503 when the ownership check itself is unavailable", async () => {
      savedDocs["orders/ord_blip"] = { customerId: "cust_a", __throwOnGet: true };
      await expect(
        createPaymentOrder({ ...basket, orderId: "ord_blip", customerId: "cust_a" })
      ).rejects.toMatchObject({ statusCode: 503, code: "ORDER_VERIFY_UNAVAILABLE" });
    });

    it("owner checkout stamps server pricing on the order + intent binding", async () => {
      savedDocs["orders/ord_ok"] = serverOnlineDraft({
        id: "ord_ok",
        customerId: "cust_a",
        orderType: "takeaway",
        // PAY-15: the doc names the branch.
        branchId: "branch_c1",
        // PAY-13: the doc is the cart.
        items: [{ id: "p1", productId: "p1", name: "Burger", price: 199, quantity: 1 }],
      });
      const res = await createPaymentOrder({
        ...basket,
        orderId: "ord_ok",
        customerId: "cust_a",
        deliveryFee: 40,
        packagingFee: 15,
        idempotencyKey: "chk_contract_1",
      });
      expect(res.razorpayOrderId).toBeTruthy();
      // Spec §1: server-priced total stamped at intent time, bound to the
      // exact gateway amount.
      const order = savedDocs["orders/ord_ok"];
      expect(typeof order.pricing?.grandTotal).toBe("number");
      expect(res.amountPaise).toBe(Math.round(order.pricing.grandTotal * 100));
      // The SERVER-written intent is the authoritative binding for verify.
      expect(savedDocs["payment_intents/chk_contract_1"]).toMatchObject({
        razorpayOrderId: res.razorpayOrderId,
        orderId: "ord_ok",
        branchId: "branch_c1",
        orderType: "takeaway",
        customerId: "cust_a",
      });
      // Legacy aliases for old clients (spec §1).
      expect((res as any).orderId).toBe(res.razorpayOrderId);
      expect((res as any).amount).toBe(res.amountPaise / 100);
    });
  });

  describe("Findings 1+2 — verifyPayment owner gating (spec §2)", () => {
    const seedOrder = (id: string, customerId: string | null, orderType = "delivery") => {
      savedDocs[`orders/${id}`] = {
        id,
        branchId: "branch_c1",
        customerId,
        orderType,
        pricing: { grandTotal: 100, split: { branchTransferPaise: 9000 } },
      };
    };
    const body = (n: string) => ({
      orderId: "ord_own",
      razorpayOrderId: `rzp_own_${n}`,
      razorpayPaymentId: `pay_own_${n}`,
      razorpaySignature: "sig_valid",
    });
    /**
     * P1-F: verification now REQUIRES the durable server intent that binds this
     * gateway order to this internal order (it is also the amount authority).
     * Production writes it in createPaymentOrder; these fixtures must carry the
     * same real precondition.
     */
    const seedIntentFor = (n: string, orderId = "ord_own", amountPaise = 10000) => {
      savedDocs[`payment_intents/rzp_own_${n}`] = {
        razorpayOrderId: `rzp_own_${n}`,
        orderId,
        customerId: "cust_owner",
        branchId: "branch_c1",
        orderType: "delivery",
        amountPaise,
      };
    };

    it("owner caller gets the full payload + order summary", async () => {
      seedOrder("ord_own", "cust_owner");
      seedIntentFor("owner", "ord_own");
      const res = await verifyPayment(body("owner"), { uid: "cust_owner" });
      expect(res.ok).toBe(true);
      expect((res as any).success).toBe(true);
      expect((res as any).deliveryOtp).toMatch(/^\d{4}$/);
      expect((res as any).transfer).toBeDefined();
      expect((res as any).order).toMatchObject({ id: "ord_own", customerId: "cust_owner" });
      expect(savedDocs["orders/ord_own"].routeTransferStatus).toBeUndefined();
    });

    it("a DIFFERENT authenticated customer gets only { ok: true } — no order/OTP/transfer leak", async () => {
      seedOrder("ord_own", "cust_owner");
      seedIntentFor("attacker", "ord_own");
      const res = await verifyPayment(body("attacker"), { uid: "cust_attacker" });
      expect(res).toEqual({ ok: true });
    });

    // W23-R5-F1: ownership is the canonical resolver (orderOwnership.ts /
    // firestore.rules orderBelongsToCaller), not an OR over the two aliases.
    const seedDisagreeingOrder = () => {
      // customerId=A is canonical; userId=B is a STALE alias.
      savedDocs["orders/ord_own"] = {
        id: "ord_own",
        branchId: "branch_c1",
        customerId: "cust_owner",
        userId: "cust_stale_alias",
        orderType: "delivery",
        pricing: { grandTotal: 100, split: { branchTransferPaise: 9000 } },
      };
    };

    it("refuses the STALE userId alias of a disagreeing order (W23-R5-F1)", async () => {
      seedDisagreeingOrder();
      seedIntentFor("alias", "ord_own");
      const res = await verifyPayment(body("alias"), { uid: "cust_stale_alias" });
      // Same contract as any non-owner: verified, but no order summary, no
      // pricing and no delivery OTP.
      expect(res).toEqual({ ok: true });
    });

    it("keeps the CANONICAL customerId owner of a disagreeing order (W23-R5-F1)", async () => {
      seedDisagreeingOrder();
      seedIntentFor("canonical", "ord_own");
      const res = await verifyPayment(body("canonical"), { uid: "cust_owner" });
      expect(res.ok).toBe(true);
      expect((res as any).order).toMatchObject({ id: "ord_own", customerId: "cust_owner" });
      expect((res as any).deliveryOtp).toMatch(/^\d{4}$/);
    });

    it("keeps a legacy userId-only order owned (customerId absent)", async () => {
      // The resolver's documented fallback: userId owns ONLY while customerId
      // is absent.
      savedDocs["orders/ord_own"] = {
        id: "ord_own",
        branchId: "branch_c1",
        userId: "cust_legacy",
        orderType: "delivery",
        pricing: { grandTotal: 100, split: { branchTransferPaise: 9000 } },
      };
      seedIntentFor("legacy", "ord_own");
      const res = await verifyPayment(body("legacy"), { uid: "cust_legacy" });
      expect(res.ok).toBe(true);
      expect((res as any).order?.id).toBe("ord_own");
      expect((res as any).deliveryOtp).toMatch(/^\d{4}$/);
    });

    it("keeps the guest-migration stamp paired with the PERMANENT owner (W23-R5-F1)", async () => {
      // guestMigration rewrites customerId to the permanent uid, leaves userId
      // on the anonymous source uid and stamps that uid in originalCustomerId.
      savedDocs["orders/ord_own"] = {
        id: "ord_own",
        branchId: "branch_c1",
        customerId: "cust_permanent",
        userId: "cust_anon_source",
        originalCustomerId: "cust_anon_source",
        orderType: "delivery",
        pricing: { grandTotal: 100, split: { branchTransferPaise: 9000 } },
      };
      seedIntentFor("migrated", "ord_own");
      const res = await verifyPayment(body("migrated"), { uid: "cust_permanent" });
      expect(res.ok).toBe(true);
      expect((res as any).order?.id).toBe("ord_own");
      expect((res as any).deliveryOtp).toMatch(/^\d{4}$/);
    });

    it("the stamped anonymous SOURCE alias of a migrated order is not an owner (W23-R5-F1)", async () => {
      // The stamp proves the pairing is legitimate; it never promotes the
      // anonymous source to owner (same policy as rating/cancel W7-R5-F6).
      savedDocs["orders/ord_own"] = {
        id: "ord_own",
        branchId: "branch_c1",
        customerId: "cust_permanent",
        userId: "cust_anon_source",
        originalCustomerId: "cust_anon_source",
        orderType: "delivery",
        pricing: { grandTotal: 100, split: { branchTransferPaise: 9000 } },
      };
      seedIntentFor("anon_alias", "ord_own");
      const res = await verifyPayment(body("anon_alias"), { uid: "cust_anon_source" });
      expect(res).toEqual({ ok: true });
    });

    it("unauthenticated guest gets only { ok: true } for a registered customer's order", async () => {
      seedOrder("ord_own", "cust_owner");
      seedIntentFor("guest", "ord_own");
      const res = await verifyPayment(body("guest"), null);
      expect(res).toEqual({ ok: true });
    });

    it("unauthenticated guest with a matching guest intent gets the payload", async () => {
      seedOrder("ord_g1", "guest");
      savedDocs["payment_intents/rzp_g1"] = {
        razorpayOrderId: "rzp_g1",
        orderId: "ord_g1",
        customerId: "guest",
        branchId: "branch_c1",
        orderType: "delivery",
        amountPaise: 10000,
      };
      const res = await verifyPayment(
        {
          orderId: "ord_g1",
          razorpayOrderId: "rzp_g1",
          razorpayPaymentId: "pay_g1",
          razorpaySignature: "sig_valid",
        },
        null
      );
      expect(res.ok).toBe(true);
      expect((res as any).deliveryOtp).toMatch(/^\d{4}$/);
      expect((res as any).order?.customerId).toBe("guest");
    });

    it("resolves the internal orderId from the SERVER intent for a legacy body (no orderId)", async () => {
      seedOrder("ord_leg", "cust_leg", "takeaway");
      savedDocs["payment_intents/rzp_leg"] = {
        razorpayOrderId: "rzp_leg",
        orderId: "ord_leg",
        customerId: "cust_leg",
        branchId: "branch_c1",
        orderType: "takeaway",
        amountPaise: 10000,
      };
      const res = await verifyPayment(
        {
          razorpayOrderId: "rzp_leg",
          razorpayPaymentId: "pay_leg",
          razorpaySignature: "sig_valid",
        },
        { uid: "cust_leg" }
      );
      expect(res.ok).toBe(true);
      expect((res as any).order?.id).toBe("ord_leg");
    });

    it("rebuilds a missing order doc from the SERVER-written intent (spec §2)", async () => {
      savedDocs["payment_intents/rzp_rebuild"] = {
        razorpayOrderId: "rzp_rebuild",
        orderId: "ord_rebuild",
        customerId: "cust_re",
        branchId: "branch_c1",
        orderType: "delivery",
        amountPaise: 15000,
        pricing: { grandTotal: 150, split: { branchTransferPaise: 14250 } },
      };
      const res = await verifyPayment(
        {
          razorpayOrderId: "rzp_rebuild",
          razorpayPaymentId: "pay_re",
          razorpaySignature: "sig_valid",
        },
        { uid: "cust_re" }
      );
      expect(res.ok).toBe(true);
      expect((res as any).success).toBe(true);
      expect(savedDocs["orders/ord_rebuild"]).toMatchObject({
        customerId: "cust_re",
        branchId: "branch_c1",
      });
    });

    it("refuses to verify a ghost order with no server intent (404)", async () => {
      // P1-F: a payment with no durable intent is no longer a 404 "ghost" but a
      // hard 409 ORDER_MISMATCH — it must never be confirmed, and the refusal
      // is the same one a foreign/cheap-price capture gets (no oracle).
      await expect(
        verifyPayment(
          {
            orderId: "ord_nothing",
            razorpayOrderId: "rzp_nothing",
            razorpayPaymentId: "pay_nothing",
            razorpaySignature: "sig_valid",
          },
          { uid: "cust_a" }
        )
      ).rejects.toMatchObject({ statusCode: 409, code: "ORDER_MISMATCH" });
    });

    it("refuses a payment whose intent is bound to a DIFFERENT order (409)", async () => {
      seedOrder("ord_other", "cust_a", "takeaway");
      savedDocs["payment_intents/rzp_bound"] = {
        razorpayOrderId: "rzp_bound",
        orderId: "ord_real",
        customerId: "cust_a",
        amountPaise: 10000,
      };
      await expect(
        verifyPayment(
          {
            orderId: "ord_other",
            razorpayOrderId: "rzp_bound",
            razorpayPaymentId: "pay_bound",
            razorpaySignature: "sig_valid",
          },
          { uid: "cust_a" }
        )
      ).rejects.toMatchObject({ statusCode: 409, code: "ORDER_MISMATCH" });
    });
  });

  describe("Finding 3 — the per-order Route-transfer rail is gone", () => {
    it("no longer exports a transfer attempt or its retry worker", async () => {
      const routeTransfers = await import("../src/modules/payments/routeTransfers");
      expect("attemptRouteTransfer" in routeTransfers).toBe(false);
      expect("retryPendingRouteTransfersWorker" in routeTransfers).toBe(false);
    });

    it("no longer re-exports either symbol from razorpay.service", () => {
      expect("attemptRouteTransfer" in paymentsService).toBe(false);
      expect("retryPendingRouteTransfersWorker" in paymentsService).toBe(false);
    });

    it("registers no retryRouteTransfers scheduler tick", () => {
      // Static read: the suite never boots the functions entrypoint.
      const source = readFileSync(
        resolve(__dirname, "../src/index.ts"),
        "utf8"
      );
      expect(source).not.toMatch(/retryRouteTransfers/);
      expect(source).not.toMatch(/retry-route-transfers/);
    });
  });
});
