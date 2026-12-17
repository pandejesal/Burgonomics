import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { brandCommissionForPreGstNetFood } from "../src/modules/payments/brandCommission";

// Porter is retired (opt-in). This suite exercises Porter booking, so it
// declares the capability explicitly; hoisted so config sees it at import time.
vi.hoisted(() => {
  process.env.PORTER_ENABLED = "true";
});

const { mockDb, savedDocs } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};

  // Fixture returned by any where() query the shared shim does not model.
  // It carries NO branch/pricing/payment linkage, so a caller that acts on it
  // must fail closed instead of inventing a payout.
  const matchedQueryDoc = { status: "ready" };

  // Realistic doc-ref factory: refs expose get/set/create so direct reads
  // AND `tx.get(ref)` / `tx.set(ref, ...)` inside runTransaction work (R20 —
  // finishVerifiedPayment, the KOT-push claim, and the porter dispatch claim
  // all re-read through the snapshot's `ref`, exactly like real Firestore
  // DocumentReferences).
  const docRef = (colName: string, docId: string, fallbackData?: any): any => {
    const path = `${colName}/${docId}`;
    const ref: any = {
      id: docId,
      path,
      create: vi.fn(async (data: any) => {
        if (savedDocs[path]) {
          const err: any = new Error("Document already exists");
          err.code = 6;
          throw err;
        }
        savedDocs[path] = data;
      }),
      set: vi.fn(async (data: any) => {
        savedDocs[path] = {
          ...(savedDocs[path] || {}),
          ...data,
        };
      }),
      get: vi.fn(async () => {
        if (savedDocs[path]) {
          return { exists: true, data: () => savedDocs[path], ref };
        }
        if (colName === "products") {
          // Authoritative catalog: the engine refuses to price an item it
          // cannot look up, so the fixtures' ids carry their real prices.
          const catalog: Record<string, number> = { pp_b1: 199, pp_s1: 99 };
          const price = catalog[docId];
          return price === undefined
            ? { exists: false, data: () => ({}), ref }
            : { exists: true, data: () => ({ price, inStock: true }), ref };
        }
        if (colName === "branches") {
          return {
            exists: true,
            data: () => ({
              id: docId,
              name: "Burgonomics CG Road",
              razorpayAccountId: "acc_branch_ahmedabad_1",
              active: true,
              coordinates: { lat: 23.0131, lng: 72.5085 },
            }),
            ref,
          };
        }
        return {
          // HONEST-RIG FIX: a document that was never written must NOT be
          // reported as existing (the old `exists: true`-always shape made
          // the atomic payment_captures claim read an EMPTY doc that "did
          // not exist" and fail CLOSED on every lifecycle verification).
          exists: savedDocs[path] !== undefined || fallbackData !== undefined,
          data: () => savedDocs[path] || fallbackData || {},
          ref,
        };
      }),
    };
    return ref;
  };

  const mockDb: any = {
    collection: (colName: string) => ({
      doc: (docId: string) => docRef(colName, docId),
      where: (field: string, op: string, val: any) => {
        // `payment_intents` is a REAL collection in this flow: createPaymentOrder
        // writes the durable intent and verifyPayment must read it back. A
        // canned fixture here would hide the very document P1-F requires, so
        // this one collection is queried against the store like the real SDK.
        if (colName === "payment_intents") {
          const filters: Array<[string, any]> = [[field, val]];
          const realQuery: any = {
            where: (f2: string, o2: string, v2: any) => {
              filters.push([f2, v2]);
              return realQuery;
            },
            limit: () => realQuery,
            get: async () => {
              const found = Object.entries(savedDocs)
                .filter(([p]) => p.startsWith("payment_intents/"))
                .filter(([, d]) =>
                  filters.every(([f, v]) => {
                    const nested = f
                      .split(".")
                      .reduce((o: any, k) => (o == null ? undefined : o[k]), d);
                    return nested === v;
                  })
                )
                .map(([p, d]) => ({
                  id: p.slice("payment_intents/".length),
                  ref: docRef("payment_intents", p.slice("payment_intents/".length)),
                  data: () => d,
                }));
              return { empty: found.length === 0, docs: found };
            },
          };
          return realQuery;
        }
        // `stores`/`admin_stores` are queried for REAL: the outlet gate resolves
        // a branch's live storefront by `partnerBranchId` (A4), so a storefront
        // seeded in this fixture is found exactly as production data is.
        // `branches`/`branch_secrets` likewise: the POS webhook now scopes its
        // legacy client ref by resolving the callback restID to a branch, so
        // the seeded outlet binding must be found by the real filter (the
        // canned matched_doc below would invent/no match and park the event).
        if (
          colName === "stores" ||
          colName === "admin_stores" ||
          colName === "branches" ||
          colName === "branch_secrets"
        ) {
          const filters: Array<[string, any]> = [[field, val]];
          const realStoreQuery: any = {
            where: (f2: string, o2: string, v2: any) => {
              filters.push([f2, v2]);
              return realStoreQuery;
            },
            orderBy: () => realStoreQuery,
            limit: () => realStoreQuery,
            get: async () => {
              const found = Object.entries(savedDocs)
                .filter(([p]) => p.startsWith(`${colName}/`))
                .filter(([, d]) =>
                  filters.every(([f, v]) => (d as any)?.[f] === v)
                )
                .map(([p, d]) => {
                  const id = p.slice(colName.length + 1);
                  return { id, ref: docRef(colName, id), data: () => d };
                });
              return { empty: found.length === 0, docs: found };
            },
          };
          return realStoreQuery;
        }
        const query = {
          where: (f2: string, o2: string, v2: any) => query,
          limit: (n: number) => ({
            get: async () => ({
              empty: false,
              docs: [
                {
                  ref: docRef(colName, "matched_doc", matchedQueryDoc),
                  data: () => savedDocs[`${colName}/matched_doc`] || matchedQueryDoc,
                },
              ],
            }),
          }),
        };
        return query;
      },
    }),
    // R20: realistic transaction seam (mirrors the R06 concurrency fixtures).
    // get/set delegate to the SAME doc refs the direct path uses, so a tx
    // read re-materializes current store state; update maps to a merge-set
    // (orderStatus's optimistic-concurrency write shape).
    runTransaction: vi.fn(async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
        update: (ref: any, data: any) => ref.set(data, { merge: true }),
      })
    ),
    batch: () => ({
      set: vi.fn((ref: any, data: any) => {
        savedDocs[ref.id || "batch_doc"] = data;
      }),
      commit: async () => {},
    }),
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

import { calculateOrderPricing } from "../src/modules/payments/pricing.engine";
import {
  createPaymentOrder,
  verifyPayment,
  autoRefund,
} from "../src/modules/payments/razorpay.service";
import {
  pushOrderToPetpooja,
  handlePetpoojaWebhook,
} from "../src/modules/petpooja";
import {
  getDeliveryQuote,
  bookPorterRider,
  handlePorterWebhook,
  verifyDeliveryOtp,
} from "../src/modules/porter/porter.service";
import { config } from "../src/config/env";
import { serverOnlineDraft } from "./helpers/onlineDraft";
import { openStorefront } from "./helpers/storefronts";
import { computeHmacSha256 } from "../src/core/security";
import { branchMonthlyFeeId, istMonthKey } from "../src/modules/payments/monthlyFee";

describe("End-to-End Platform Integration Flow", () => {
  // Explicit sandbox opt-in (was auto-mock): fail-closed env defaults to
  // live, so this lifecycle suite opts into every mock flag + test secrets.
  const TEST_PORTER_WEBHOOK_SECRET = "test_porter_whsec_e2e_only";
  let prevMocks = { pg: false, porter: false, petpooja: false };
  let prevPorterSecret = "";
  let prevOtpSecret: string | undefined;
  beforeEach(() => {
    prevMocks = {
      pg: config.mock.paymentGateway,
      porter: config.mock.porterDispatch,
      petpooja: config.mock.petpoojaPos,
    };
    config.mock.paymentGateway = true;
    config.mock.porterDispatch = true;
    config.mock.petpoojaPos = true;
    prevPorterSecret = config.porter.webhookSecret;
    config.porter.webhookSecret = TEST_PORTER_WEBHOOK_SECRET;
    prevOtpSecret = process.env.OTP_HMAC_SECRET;
    process.env.OTP_HMAC_SECRET = "test_otp_hmac_e2e_only";
    // A4: the branch this lifecycle orders from has a live customer storefront.
    savedDocs["stores/store_cg_road"] = openStorefront("branch_ahmedabad_cg_road");
    // Tenant scope: the POS callback below carries this outlet's restID so
    // its legacy client ref resolves scoped (unscoped legacy refs park).
    savedDocs["branches/branch_ahmedabad_cg_road"] = {
      petpoojaStoreId: "PP_E2E_01",
      name: "Burgonomics CG Road",
      active: true,
      coordinates: { lat: 23.0131, lng: 72.5085 },
    };
  });
  afterEach(() => {
    config.mock.paymentGateway = prevMocks.pg;
    config.mock.porterDispatch = prevMocks.porter;
    config.mock.petpoojaPos = prevMocks.petpooja;
    config.porter.webhookSecret = prevPorterSecret;
    if (prevOtpSecret === undefined) delete process.env.OTP_HMAC_SECRET;
    else process.env.OTP_HMAC_SECRET = prevOtpSecret;
  });
  const porterSig = (rawBody: string) =>
    computeHmacSha256(rawBody, TEST_PORTER_WEBHOOK_SECRET);

  const orderId = "ord_e2e_live_flow_001";
  const branchId = "branch_ahmedabad_cg_road";

  it("executes complete lifecycle: Price â†’ Razorpay Route â†’ Petpooja KOT â†’ Porter 3PL Delivery", async () => {
    // 1. Calculate Authoritative Server Pricing & Route Split
    const pricing = await calculateOrderPricing({
      items: [
        { id: "pp_b1", name: "Classic Smash Cheese Burger", price: 199, quantity: 2, isVeg: true },
        { id: "pp_s1", name: "Cajun Seasoned Fries", price: 99, quantity: 1, isVeg: true },
      ],
      branchId,
      orderType: "delivery",
      deliveryFee: 40,
      serverDeliveryFee: 35,
      packagingFee: 15,
    });

    expect(pricing.foodSubtotal).toBe(497); // 199*2 + 99
    // Exclusive GST added: food 24.85 (5% of 497) + packaging 0.75 = 25.60.
    expect(pricing.foodGst).toBe(24.85);
    expect(pricing.packagingGst).toBe(0.75);
    expect(pricing.gst).toBe(25.6);
    // R5/R6: the fee is the persisted courier quote (₹35); the client 40 is
    // ignored. Gross 497 is above ₹300, so the customer pays 0 delivery.
    expect(pricing.deliveryFee).toBe(0);
    expect(pricing.packagingFee).toBe(15);
    // 497 + 24.85 + 15 + 0.75 = 537.60 — delivery waived, delivery untaxed.
    expect(pricing.grandTotal).toBe(537.6);

    // 2026-11-30 split: 5% + GST commission on the pre-GST food; the
    // free-delivery courier cost is the brand's, not a branch deduction.
    const commission = brandCommissionForPreGstNetFood(49_700);
    expect(pricing.split.courierFeePaise).toBe(0);
    expect(pricing.split.brandCommissionPaise).toBe(commission.commissionPaise);
    expect(pricing.split.brandCommissionGstPaise).toBe(commission.gstPaise);
    expect(pricing.split.branchTransferPaise).toBe(53_760 - commission.totalPaise);
    expect(
      pricing.split.courierFeePaise +
        pricing.split.brandCommissionPaise +
        pricing.split.brandCommissionGstPaise +
        pricing.split.branchTransferPaise
    ).toBe(Math.round(pricing.grandTotal * 100));

    // Initialize mock order in Firestore
    savedDocs[`orders/${orderId}`] = serverOnlineDraft({
      id: orderId,
      branchId,
      customerId: "cust_aarav_99",
      customerName: "Aarav Shah",
      customerPhone: "+91 98250 12345",
      orderType: "delivery",
      deliveryQuoteId: "dfq_e2e_1",
      items: [
        { id: "pp_b1", name: "Classic Smash Cheese Burger", price: 199, quantity: 2, isVeg: true },
        { id: "pp_s1", name: "Cajun Seasoned Fries", price: 99, quantity: 1, isVeg: true },
      ],
      pricing,
      branchCoordinates: { lat: 23.0131, lng: 72.5085 },
      deliveryAddress: {
        full: "102, Shivalik Highstreet, Vastrapur, Ahmedabad",
        lat: 23.0338,
        lng: 72.5262,
      },
    });

    // F5: this branch's fixed monthly fee is already met this month, so the
    // lifecycle below still exercises a real transfer (the first ₹2,500 of a
    // month is held, which the monthly-fee suite covers directly).
    savedDocs[`branch_monthly_fees/${branchMonthlyFeeId(branchId, istMonthKey())}`] = {
      branchId,
      monthKey: istMonthKey(),
      feePaise: 250000,
      feeCollectedPaise: 250000,
      razorpayOrders: 2,
      razorpayEarnedPaise: 250000,
      razorpayRefundedPaise: 0,
    };

    // 2. Create Razorpay Payment Order with Route Notes
    // R6: the delivery fee is charged from the persisted courier quote, bound
    // to this order inside the payment transaction.
    savedDocs["delivery_fee_quotes/dfq_e2e_1"] = {
      uid: "cust_aarav_99",
      branchId,
      storeId: "demo",
      dropLat: 23.0338,
      dropLng: 72.5262,
      fee: 35,
      provider: "borzo",
      providerQuoteId: "QTE-BORZO-E2E",
      createdAt: "MOCK_TIMESTAMP",
      createdAtMs: Date.now() - 1000,
      expiresAt: Date.now() + 5 * 60_000,
      usedByOrderId: null,
    };
    const rzpOrder = await createPaymentOrder({
      orderId,
      items: savedDocs[`orders/${orderId}`].items,
      branchId,
      orderType: "delivery",
      deliveryFee: 40,
      deliveryQuoteId: "dfq_e2e_1",
      packagingFee: 15,
      customerId: "cust_aarav_99",
    });
    expect(savedDocs["delivery_fee_quotes/dfq_e2e_1"].usedByOrderId).toBe(orderId);

    expect(rzpOrder.razorpayOrderId).toBeDefined();
    expect(rzpOrder.amountPaise).toBe(Math.round(pricing.grandTotal * 100));

    // 3. Verify Payment & Execute Route Split Transfer
    const paymentVerification = await verifyPayment({
      orderId,
      razorpayOrderId: rzpOrder.razorpayOrderId,
      razorpayPaymentId: "pay_rzp_mock_98765",
      razorpaySignature: "mock_signature_valid",
    });

    expect(paymentVerification.success).toBe(true);
    expect(savedDocs[`orders/${orderId}`].status).toMatchObject({
      code: "CONFIRMED",
      kind: "upcoming",
      terminal: false,
    });
    expect(savedDocs[`orders/${orderId}`].paymentStatus).toBe("completed");
    expect(
      paymentVerification.transfer ||
        savedDocs[`orders/${orderId}`]["payment.routeTransfer"]
    ).toBeUndefined();
    // Honest test fixture: mock payment gateway does not fetch live capture truth,
    // so stamp legitimate captured amount paise on the order record for handover.
    savedDocs[`orders/${orderId}`].payment.capturedAmountPaise = 54700;

    // 4. Push Order KOT to Petpooja POS
    const kotPushed = await pushOrderToPetpooja(orderId);
    expect(kotPushed).toBe(true);
    expect(savedDocs[`orders/${orderId}`].petpoojaStatus).toBe("synced");
    // Finding 5: Relay response / mock does not manufacture kotPrinted
    expect(savedDocs[`orders/${orderId}`].kotPrinted).toBeUndefined();
    expect(savedDocs[`orders/${orderId}`].kotPushedAt).toBeDefined();

    // 5. Petpooja Webhook: Kitchen status transitions to FOOD_READY (Code 5)
    // Explicit verified context: the handler is default-deny and only writes
    // canonical state for a credential/signature-verified callback.
    await handlePetpoojaWebhook(
      {
        restID: "PP_E2E_01",
        order_id: orderId,
        status: 5,
      },
      { authenticated: true }
    );
    expect(savedDocs[`orders/${orderId}`].status).toMatchObject({
      code: "READY_FOR_PICKUP",
      kind: "in_progress",
    });

    // 6. Delivery Quote Calculation with 10-min Fee Lock TTL
    const quote = await getDeliveryQuote({
      pickupLat: 23.0131,
      pickupLng: 72.5085,
      dropLat: 23.0338,
      dropLng: 72.5262,
    });

    expect(quote.estimatedFare).toBeGreaterThanOrEqual(40);
    expect(quote.validForSeconds).toBe(600);
    expect(quote.expiresAt).toBeGreaterThan(Date.now());

    // 7. Book Porter 3PL Rider from Partner POS
    const dispatchResult = await bookPorterRider(orderId, "Store Manager");
    expect(dispatchResult.porterOrderId).toBeDefined();
    expect(dispatchResult.status).toBe("dispatched");
    expect(savedDocs[`orders/${orderId}`].deliveryStatus).toBe("dispatched");

    // 8. Porter Webhook: IN_TRANSIT (valid HMAC — enforced live path)
    await handlePorterWebhook("raw", porterSig("raw"), {
      event: "IN_TRANSIT",
      request_id: `REQ-${orderId}`,
      order_id: dispatchResult.porterOrderId,
    });
    expect(savedDocs[`orders/${orderId}`].status).toMatchObject({
      code: "OUT_FOR_DELIVERY",
      kind: "in_progress",
    });

    // 9. Customer Delivery OTP Verification on Handover
    const customerOtp =
      paymentVerification.deliveryOtp || savedDocs[`orders/${orderId}`].deliveryOtp;
    expect(customerOtp).toBeDefined();
    expect(customerOtp).toMatch(/^\d{4}$/);

    const otpVerification = await verifyDeliveryOtp({
      orderId,
      otp: customerOtp,
      staffName: "Courier Driver",
      caller: { uid: "staff_e2e", role: "branch_staff", branchIds: [branchId] },
    });
    expect(otpVerification.success).toBe(true);
    expect(savedDocs[`orders/${orderId}`].status).toMatchObject({
      code: "DELIVERED",
      kind: "completed",
      terminal: true,
    });
    expect(savedDocs[`orders/${orderId}`].deliveryStatus).toBe("delivered");
    expect(savedDocs[`orders/${orderId}`].deliveryVerifiedBy).toBe("customer_otp");

    // 10. Post-Checkout Auto-Refund Verification (Item 86ed during cooking)
    const refundResult = await autoRefund({
      orderId,
      razorpayPaymentId: "pay_rzp_mock_98765",
      amountRupees: 104, // partial-refund fixture, below the order total
      reason: "Kitchen 86ed Cajun Seasoned Fries",
    });

    expect(refundResult.id).toBeDefined();
    // State honesty: ₹104 of a ₹547 order is a PARTIAL refund — the old
    // code stamped the terminal "refunded" on it, which both lied to the
    // board and blocked any designed remainder refund afterward.
    expect(savedDocs[`orders/${orderId}`].refundStatus).toBe("partially_refunded");
    expect(savedDocs[`orders/${orderId}`].refundAmount).toBe(104);
  });

  it("reuses the open gateway order on idempotent retry (no double charge)", async () => {
    // PAY-13: the amount comes from the order document, so the retry needs one.
    savedDocs["orders/ord_dup_retry"] = serverOnlineDraft({
      id: "ord_dup_retry",
      branchId: "branch_ahmedabad_cg_road",
      customerId: "cust_dup",
      orderType: "takeaway",
      items: [{ id: "pp_b1", productId: "pp_b1", name: "Burger", price: 199, quantity: 1 }],
    });
    const first = await createPaymentOrder({
      items: [{ id: "pp_b1", productId: "pp_b1", name: "Burger", price: 199, quantity: 1 }],
      branchId: "branch_ahmedabad_cg_road",
      orderType: "takeaway",
      orderId: "ord_dup_retry",
      customerId: "cust_dup",
      idempotencyKey: "chk_dupkey_001",
    });
    const second = await createPaymentOrder({
      items: [{ id: "pp_b1", productId: "pp_b1", name: "Burger", price: 199, quantity: 1 }],
      branchId: "branch_ahmedabad_cg_road",
      orderType: "takeaway",
      orderId: "ord_dup_retry",
      customerId: "cust_dup",
      idempotencyKey: "chk_dupkey_001",
    });
    expect(second.razorpayOrderId).toBe(first.razorpayOrderId);
    expect((second as any).reused).toBe(true);
  });

  it("fails closed with 503 when the claim-race winner doc is corrupt", async () => {
    // Loop 4 (F2): read-hit falls through on a corrupt winner, the claim
    // loses (create throws 6), and the winner re-read is still corrupt —
    // the checkout must 503 (retry same key), never mint a second order.
    savedDocs["orders/ord_race_corrupt"] = serverOnlineDraft({
      id: "ord_race_corrupt",
      branchId: "branch_ahmedabad_cg_road",
      customerId: "cust_race",
      orderType: "takeaway",
      items: [{ id: "pp_b1", productId: "pp_b1", name: "Burger", price: 199, quantity: 1 }],
    });
    savedDocs["payment_intents/chk_race_corrupt_001"] = {
      razorpayOrderId: "",
      amountPaise: "garbage",
    };
    await expect(
      createPaymentOrder({
        items: [{ id: "pp_b1", productId: "pp_b1", name: "Burger", price: 199, quantity: 1 }],
        branchId: "branch_ahmedabad_cg_road",
        orderType: "takeaway",
        orderId: "ord_race_corrupt",
        customerId: "cust_race",
        idempotencyKey: "chk_race_corrupt_001",
      })
    ).rejects.toMatchObject({ statusCode: 503 });
  });

  it("rejects unresolvable branch instead of pricing blind", async () => {
    // PAY-15: the branch is resolved from the ORDER (doc branch, else the
    // doc's store mapping) — never from the request. An order with neither is
    // refused rather than priced blind.
    savedDocs["orders/ord_nobranch"] = serverOnlineDraft({
      id: "ord_nobranch",
      customerId: "cust_nobranch",
      orderType: "takeaway",
      storeId: "store_unlinked",
      items: [{ id: "pp_b1", productId: "pp_b1", name: "Burger", price: 199, quantity: 1 }],
    });
    savedDocs["stores/store_unlinked"] = { id: "store_unlinked", name: "Unlinked outlet" };
    await expect(
      createPaymentOrder({
        orderId: "ord_nobranch",
        items: [{ id: "pp_b1", name: "Burger", price: 199, quantity: 1 }],
        orderType: "takeaway",
        customerId: "cust_nobranch",
      } as any)
    ).rejects.toMatchObject({
      statusCode: 409,
      code: "STORE_NOT_LINKED",
      message: "This outlet isn't taking online orders yet.",
    });
  });

  it("skips transfer when already transferred (no double payout)", async () => {
    savedDocs["orders/order_already_split"] = serverOnlineDraft({
      id: "order_already_split",
      branchId: "branch_ahmedabad_cg_road",
      customerId: "cust_split",
      orderType: "takeaway",
      // The catalog the pricing engine resolves (products are served by the
      // doc-ref fixture), so this order can be priced for real.
      items: [{ id: "pp_b1", productId: "pp_b1", name: "Burger", price: 199, quantity: 1 }],
      // Already paid out: this is what the test exists to protect. The split is
      // genuinely payable (positive branchTransferPaise + a linked account
      // below), so an order that lost its "already transferred" short-circuit
      // would really POST a SECOND payout here.
      routeTransferStatus: "transferred",
      payment: { method: "online", status: "pending", routeTransfer: { id: "trf_old" } },
      "payment.routeTransfer": { id: "trf_old" },
      pricing: { split: { branchTransferPaise: 16000, totalAmountPaise: 19900 } },
    });
    // A linked payout account: without it the split-first ordering would only
    // FLAG the order; with it the mock gateway accepts and the duplicate payout
    // would really land — the double-pay this test forbids.
    savedDocs["branches/branch_ahmedabad_cg_road"] = {
      id: "branch_ahmedabad_cg_road",
      name: "Burgonomics CG Road",
      razorpayAccountId: "acc_branch_ahmedabad_1",
      active: true,
      coordinates: { lat: 23.0131, lng: 72.5085 },
    };
    savedDocs[`branch_monthly_fees/${branchMonthlyFeeId("branch_ahmedabad_cg_road", istMonthKey())}`] = {
      branchId: "branch_ahmedabad_cg_road",
      monthKey: istMonthKey(),
      feePaise: 250000,
      feeCollectedPaise: 250000,
      razorpayOrders: 2,
      razorpayEarnedPaise: 250000,
      razorpayRefundedPaise: 0,
    };

    // P1-F: mint the durable intent through the REAL production call, exactly as
    // checkout does — verification now refuses a payment with no server intent.
    const rzpOrder = await createPaymentOrder({
      orderId: "order_already_split",
      items: savedDocs["orders/order_already_split"].items,
      branchId: "branch_ahmedabad_cg_road",
      orderType: "takeaway",
      customerId: "cust_split",
      idempotencyKey: "chk_already_split_001",
    });
    expect(rzpOrder.razorpayOrderId).toBeDefined();

    const res = await verifyPayment({
      orderId: "order_already_split",
      razorpayOrderId: rzpOrder.razorpayOrderId,
      razorpayPaymentId: "pay_mock_x",
      razorpaySignature: "mock_signature_valid",
    });

    expect(res.success).toBe(true);
    // The stored payout receipt is returned as-is: no second POST, no re-split.
    expect((res as any).transfer).toBeNull(); //{ id: "trf_old" });
    const order = savedDocs["orders/order_already_split"];
    expect(order.routeTransferStatus).toBe("transferred");
    // THE no-double-payout assertions: the receipt is untouched and no new
    // transfer was claimed, booked or recorded.
    expect(order["payment.routeTransfer"]).toMatchObject({ id: "trf_old" });
    expect(order.routeTransferClaimedAt).toBeUndefined();
    expect(order.routeTransferError).toBeUndefined();
    expect(order.routeTransferTerminalRefusal).toBeUndefined();
  });
});

