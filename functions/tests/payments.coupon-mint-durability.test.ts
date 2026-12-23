import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Review 5 findings 1 + 2 — coupon checkout durability and failed-mint
 * compensation.
 *
 * Finding 1 (claimed CRITICAL): the coupon path returns early before the
 * `payment_intents` binding is written, so verify would refuse ORDER_MISMATCH.
 * This rig proves the opposite: `checkReturn` writes the intent with
 * `tx.create` INSIDE its transaction, so a successful coupon checkout leaves a
 * readable `payment_intents/{idempotencyKey}` carrying the exact gateway order
 * id, and a failed commit exposes no order at all.
 *
 * Finding 2: a coupon slot and the `paymentStarted` fence are written before
 * the Razorpay call. A DEFINITIVE 4xx refusal must return both (no gateway order
 * exists); a timeout/network failure is ambiguous and must NOT release.
 */
const h = vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  process.env.OTP_HMAC_SECRET = "test_otp_review5_coupon";
  const DELETE = "__MOCK_FIELD_DELETE__";
  const docs = new Map<string, any>();
  const clone = (value: any) =>
    value === undefined ? undefined : structuredClone(value);

  const mergeInto = (target: any, patch: any): any => {
    const out = { ...(target && typeof target === "object" ? target : {}) };
    for (const [key, value] of Object.entries(patch)) {
      if (value === DELETE) {
        delete out[key];
      } else if (value && typeof value === "object" && !Array.isArray(value)) {
        out[key] = mergeInto(out[key], value);
      } else {
        out[key] = clone(value);
      }
    }
    return out;
  };

  const applyWrite = (path: string, data: any, merge?: boolean) => {
    docs.set(
      path,
      merge ? mergeInto(docs.get(path), data) : clone(data)
    );
  };

  const makeRef = (collection: string, id: string) => {
    const path = `${collection}/${id}`;
    const ref: any = {
      id,
      path,
      get: async () => ({
        exists: docs.has(path),
        id,
        data: () => clone(docs.get(path)),
        ref,
      }),
      set: async (data: any, options?: { merge?: boolean }) =>
        applyWrite(path, data, options?.merge),
      create: async (data: any) => {
        if (docs.has(path)) {
          const err: any = new Error("ALREADY_EXISTS: Document already exists");
          err.code = 6;
          throw err;
        }
        applyWrite(path, data, false);
      },
      update: async (data: any) => applyWrite(path, data, true),
    };
    return ref;
  };

  const readPath = (data: any, field: string) =>
    field.split(".").reduce((value: any, key) => (value == null ? undefined : value[key]), data);

  const collection = (name: string) => ({
    doc: (id: string) => makeRef(name, id),
    where: (field: string, _operator: string, value: any) => {
      const query: any = {
        limit: () => query,
        get: async () => {
          const matched = [...docs.entries()]
            .filter(([path]) => path.startsWith(`${name}/`))
            .filter(([, data]) => readPath(data, field) === value)
            .map(([path, data]) => ({
              id: path.slice(name.length + 1),
              data: () => clone(data),
              ref: makeRef(name, path.slice(name.length + 1)),
            }));
          return { empty: matched.length === 0, docs: matched };
        },
      };
      return query;
    },
  });

  const control = {
    /** When set, a transaction that writes this path prefix aborts atomically. */
    failCommitFor: null as string | null,
    gatewayCreate: null as null | (() => Promise<any>),
  };

  const runTransaction = async (callback: (tx: any) => Promise<any>) => {
    const pending: Array<{
      kind: "set" | "create" | "update";
      path: string;
      data: any;
      merge?: boolean;
    }> = [];
    let wrote = false;
    const tx: any = {
      get: async (ref: any) => {
        // Firestore forbids reading after the transaction's first write.
        if (wrote) throw new Error("FIRESTORE_READ_AFTER_WRITE");
        return ref.get();
      },
      set: (ref: any, data: any, options?: { merge?: boolean }) => {
        wrote = true;
        pending.push({ kind: "set", path: ref.path, data, merge: options?.merge });
      },
      create: (ref: any, data: any) => {
        wrote = true;
        pending.push({ kind: "create", path: ref.path, data });
      },
      update: (ref: any, data: any) => {
        wrote = true;
        pending.push({ kind: "update", path: ref.path, data });
      },
    };

    const result = await callback(tx);

    // Atomic commit: validate every create and the injected failure BEFORE any
    // write lands, so a failed transaction leaves the store untouched.
    for (const write of pending) {
      if (write.kind === "create" && docs.has(write.path)) {
        const err: any = new Error("ALREADY_EXISTS: Document already exists");
        err.code = 6;
        throw err;
      }
    }
    if (
      control.failCommitFor &&
      pending.some((write) => write.path.startsWith(control.failCommitFor as string))
    ) {
      throw new Error("SIMULATED_TRANSACTION_COMMIT_FAILURE");
    }
    for (const write of pending) {
      applyWrite(write.path, write.data, write.kind === "set" ? write.merge : true);
    }
    return result;
  };

  const reset = () => {
    docs.clear();
    control.failCommitFor = null;
    control.gatewayCreate = null;
  };

  return { docs, collection, runTransaction, control, reset, DELETE };
});

vi.mock("../src/core/firebase", () => ({
  db: { collection: h.collection, runTransaction: h.runTransaction },
}));

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_SERVER_TIMESTAMP",
    increment: (n: number) => n,
    delete: () => h.DELETE,
  };
  const firestoreFn: any = vi.fn(() => ({ collection: h.collection, runTransaction: h.runTransaction }));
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

// Project the legacy root-namespace double onto the modular subpaths the source
// imports from (see tests/helpers/firebaseAdminMock.ts).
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

import { createPaymentOrder, loadPaymentIntent } from "../src/modules/payments/razorpay.service";
import { __setRazorpayClientForTests } from "../src/modules/payments/razorpayClient";
import { couponRedemptionId } from "../src/modules/coupons/couponAuthority";
import { PAYMENT_INTENT_TTL_MS } from "../src/modules/payments/lifetimes";
import { config } from "../src/config/env";
import { serverOnlineDraft } from "./helpers/onlineDraft";
import { openStorefront } from "./helpers/storefronts";

const UID = "cust_coupon_review5";
const BRANCH = "br_coupon_review5";
const STORE = "store_coupon_review5";
const ORDER = "ord_coupon_review5";
const KEY = "idem_coupon_review5";
const COUPON = "SAVE20";
const SLOT = couponRedemptionId(ORDER);

let previousMockGateway = false;
let previousKeyId = "";
let previousKeySecret = "";

function seedOrder(overrides: Record<string, any> = {}) {
  const order = serverOnlineDraft({
    id: ORDER,
    customerId: UID,
    userId: UID,
    branchId: BRANCH,
    storeId: STORE,
    orderType: "takeaway",
    items: [{ id: "l1", productId: "p1", name: "Burger", price: 500, quantity: 1 }],
    couponCode: COUPON,
    ...overrides,
  });
  // Production-shaped draft: the fence is a boolean and starts clear.
  order.onlineDraft = { ...order.onlineDraft, paymentStarted: false };
  h.docs.set(`orders/${ORDER}`, order);
}

function request(overrides: Record<string, any> = {}) {
  return {
    orderId: ORDER,
    customerId: UID,
    idempotencyKey: KEY,
    items: [],
    orderType: "takeaway" as const,
    ...overrides,
  };
}

function seedWorld() {
  h.docs.set(`branches/${BRANCH}`, { packagingFee: 22 });
  h.docs.set(`stores/${STORE}`, openStorefront(BRANCH));
  h.docs.set("products/p1", { branchId: BRANCH, name: "Burger", price: 500, inStock: true });
  h.docs.set(`coupons/${COUPON}`, {
    code: COUPON,
    active: true,
    discountType: "percent",
    value: 20,
    maxDiscount: 200,
    minOrder: 0,
    validFromMs: null,
    validToMs: null,
    perCustomerLimit: null,
    totalCap: 100,
    branchScope: "all",
    customerScope: null,
  });
}

beforeEach(() => {
  h.reset();
  previousMockGateway = config.mock.paymentGateway;
  previousKeyId = config.razorpay.keyId;
  previousKeySecret = config.razorpay.keySecret;
  config.mock.paymentGateway = true;
  config.razorpay.keyId = "test_key_review5_coupon";
  config.razorpay.keySecret = "test_secret_review5_coupon";
  seedWorld();
  seedOrder();
});

afterEach(() => {
  __setRazorpayClientForTests(null);
  config.mock.paymentGateway = previousMockGateway;
  config.razorpay.keyId = previousKeyId;
  config.razorpay.keySecret = previousKeySecret;
});

describe("finding 1 — coupon checkout persists its gateway binding", () => {
  it("leaves a readable payment_intents doc with the exact gateway order id", async () => {
    const result = await createPaymentOrder(request());

    // ₹500 pre-GST food - ₹100 coupon = ₹400 net + 5% GST ₹20; ₹22 packaging +
    // 5% GST ₹1.10 → ₹443.10.
    expect(result.amountPaise).toBe(44_310);
    expect(result.razorpayOrderId).toMatch(/^order_mock_/);

    const intent = h.docs.get(`payment_intents/${KEY}`);
    expect(intent).toBeDefined();
    expect(intent).toMatchObject({
      razorpayOrderId: result.razorpayOrderId,
      amountPaise: 44_310,
      orderId: ORDER,
      customerId: UID,
    });
    expect(intent.couponSlot).toMatchObject({
      gatewayOrderId: result.razorpayOrderId,
      slotId: SLOT,
    });

    // The binding verifyPayment actually uses: intent discovered by gateway id.
    const discovered = await loadPaymentIntent(result.razorpayOrderId);
    expect(discovered?.orderId).toBe(ORDER);
    expect(discovered?.razorpayOrderId).toBe(result.razorpayOrderId);

    // The slot is bound to the same gateway order, atomically with the intent.
    expect(h.docs.get(`coupon_gateway_bindings/${result.razorpayOrderId}`)).toBeDefined();
    expect(h.docs.get(`coupon_redemptions/${SLOT}`)?.gatewayOrderId).toBe(
      result.razorpayOrderId
    );
  });

  it("exposes NO order when the intent transaction fails to commit", async () => {
    h.control.failCommitFor = "payment_intents/";

    const error: any = await createPaymentOrder(request()).then(
      () => null,
      (err) => err
    );

    expect(error).toBeTruthy();
    // The checkout never returned a payable order, and no half-committed
    // binding survived the failed transaction.
    expect(h.docs.has(`payment_intents/${KEY}`)).toBe(false);
    expect(
      [...h.docs.keys()].some((path) => path.startsWith("coupon_gateway_bindings/"))
    ).toBe(false);
    // The earlier reservation transaction is independent and still holds the
    // slot: this is an AMBIGUOUS persistence outcome, not a proven non-mint.
    expect(h.docs.get(`coupon_redemptions/${SLOT}`)?.status).toBe("reserved");
  });

  it("supersedes an expired intent+binding on a same-key retry after the 24h TTL", async () => {
    const first = await createPaymentOrder(request());
    // Age ONLY the intent past its TTL; the coupon slot reservation (TTL +
    // slack) is still live, so a same-key retry mints a fresh gateway order.
    h.docs.get(`payment_intents/${KEY}`).expiresAtMs = Date.now() - 1000;

    const second = await createPaymentOrder(request());

    expect(second.razorpayOrderId).not.toBe(first.razorpayOrderId);
    expect(second.amountPaise).toBe(44_310);
    const intent = h.docs.get(`payment_intents/${KEY}`);
    expect(intent.razorpayOrderId).toBe(second.razorpayOrderId);
    expect(intent.supersedes).toBe(first.razorpayOrderId);
    expect(intent.expiresAtMs).toBeGreaterThan(Date.now());
    expect(intent.couponSlot).toMatchObject({
      gatewayOrderId: second.razorpayOrderId,
      slotId: SLOT,
    });
    expect(h.docs.get(`coupon_gateway_bindings/${second.razorpayOrderId}`)).toMatchObject({
      slotId: SLOT,
      gatewayOrderId: second.razorpayOrderId,
    });
    expect(h.docs.get(`coupon_redemptions/${SLOT}`)?.gatewayOrderId).toBe(
      second.razorpayOrderId
    );
    // The RE-MINTED intent gets a fresh full TTL, so the coupon slot it is
    // priced by must not keep the first mint's expiry: otherwise the payable
    // intent outlives its hold, the slot stops counting toward the cap and a
    // later capture is only flagged after the discount was already granted.
    expect(h.docs.get(`coupon_redemptions/${SLOT}`)?.expiresAtMs).toBeGreaterThan(
      Date.now() + PAYMENT_INTENT_TTL_MS - 60_000
    );
    expect(h.docs.get(`coupon_obligations/${SLOT}`)).toMatchObject({
      gatewayOrderId: second.razorpayOrderId,
    });
    const discovered = await loadPaymentIntent(second.razorpayOrderId);
    expect(discovered?.orderId).toBe(ORDER);
  });
});

describe("finding 2 — failed-mint compensation", () => {
  function failGatewayMint(status: number, message: string) {
    config.mock.paymentGateway = false;
    h.control.gatewayCreate = async () => {
      const err: any = new Error(message);
      err.statusCode = status;
      throw err;
    };
    __setRazorpayClientForTests({
      orders: { create: () => h.control.gatewayCreate!() },
    });
  }

  it("a definitive 4xx gateway refusal releases the slot and clears the fence", async () => {
    config.mock.paymentGateway = false;
    h.control.gatewayCreate = async () => {
      const err: any = new Error("Bad Request");
      err.statusCode = 400;
      throw err;
    };
    __setRazorpayClientForTests({
      orders: { create: () => h.control.gatewayCreate!() },
    });

    const error: any = await createPaymentOrder(request()).then(
      () => null,
      (err) => err
    );

    expect(error).toMatchObject({ providerOrigin: "razorpay", gatewayStatus: 400 });

    const slot = h.docs.get(`coupon_redemptions/${SLOT}`);
    expect(slot.status).toBe("released");
    expect(slot.releaseReason).toBe("gateway_mint_refused");
    expect(h.docs.get(`coupon_obligations/${SLOT}`).status).toBe("released");
    expect(
      h.docs.get(`coupon_stats/${COUPON}`)?.reservations?.[SLOT]
    ).toBeUndefined();

    // The payment-started fence is cleared, not left blocking draft retirement.
    expect(h.docs.get(`orders/${ORDER}`).onlineDraft.paymentStarted).toBe(false);

    const audits = [...h.docs.keys()].filter((path) =>
      path.startsWith("payment_audits/aud_mint_")
    );
    expect(audits).toHaveLength(1);
    expect(h.docs.get(audits[0])).toMatchObject({
      orderId: ORDER,
      action: "coupon_released_after_gateway_refusal",
      gatewayStatus: 400,
      fenceCleared: true,
      reason: "gateway_mint_refused",
    });
    expect(h.docs.has(`payment_intents/${KEY}`)).toBe(false);
  });

  it.each([408, 429])(
    "a %i gateway failure is ambiguous: the slot and fence are retained for retry/TTL",
    async (status) => {
      failGatewayMint(status, `Gateway ${status}`);

      const error: any = await createPaymentOrder(request()).then(
        () => null,
        (err) => err
      );

      // The route still sees a provider-origin refusal (fixed 503 surface), but
      // neither code proves the order was not created server-side.
      expect(error).toMatchObject({ providerOrigin: "razorpay", gatewayStatus: status });

      expect(h.docs.get(`coupon_redemptions/${SLOT}`)?.status).toBe("reserved");
      expect(h.docs.get(`coupon_obligations/${SLOT}`)?.status).not.toBe("released");
      expect(h.docs.get(`orders/${ORDER}`).onlineDraft.paymentStarted).toBe(true);
      expect(
        [...h.docs.keys()].filter((path) => path.startsWith("payment_audits/aud_mint_"))
      ).toHaveLength(0);
      expect(h.docs.has(`payment_intents/${KEY}`)).toBe(false);
    }
  );

  it("a 403 refusal is definitive (authorization failed before any write) and releases", async () => {
    failGatewayMint(403, "Forbidden");

    const error: any = await createPaymentOrder(request()).then(
      () => null,
      (err) => err
    );

    expect(error).toMatchObject({ providerOrigin: "razorpay", gatewayStatus: 403 });
    expect(h.docs.get(`coupon_redemptions/${SLOT}`)?.status).toBe("released");
    expect(h.docs.get(`coupon_redemptions/${SLOT}`)?.releaseReason).toBe("gateway_mint_refused");
    expect(h.docs.get(`orders/${ORDER}`).onlineDraft.paymentStarted).toBe(false);
    expect(
      [...h.docs.keys()].filter((path) => path.startsWith("payment_audits/aud_mint_"))
    ).toHaveLength(1);
  });

  it("an ambiguous timeout does NOT release the slot or clear the fence", async () => {
    config.mock.paymentGateway = false;
    h.control.gatewayCreate = async () => {
      throw new Error("ETIMEDOUT");
    };
    __setRazorpayClientForTests({
      orders: { create: () => h.control.gatewayCreate!() },
    });

    const error: any = await createPaymentOrder(request()).then(
      () => null,
      (err) => err
    );

    expect(error).toBeTruthy();
    expect(error.providerOrigin).toBeUndefined();
    expect(error.gatewayStatus).toBeUndefined();

    // The gateway may have created the order: the slot stays held for retry/TTL.
    expect(h.docs.get(`coupon_redemptions/${SLOT}`)?.status).toBe("reserved");
    expect(h.docs.get(`orders/${ORDER}`).onlineDraft.paymentStarted).toBe(true);
    expect(
      [...h.docs.keys()].filter((path) => path.startsWith("payment_audits/aud_mint_"))
    ).toHaveLength(0);
    expect(h.docs.has(`payment_intents/${KEY}`)).toBe(false);
  });

  it("a 5xx gateway failure is ambiguous and does NOT release", async () => {
    config.mock.paymentGateway = false;
    h.control.gatewayCreate = async () => {
      const err: any = new Error("Internal Server Error");
      err.statusCode = 500;
      throw err;
    };
    __setRazorpayClientForTests({
      orders: { create: () => h.control.gatewayCreate!() },
    });

    const error: any = await createPaymentOrder(request()).then(
      () => null,
      (err) => err
    );

    expect(error).toMatchObject({ providerOrigin: "razorpay", gatewayStatus: 500 });
    // 5xx may have created the order: never release on an ambiguous outcome.
    expect(h.docs.get(`coupon_redemptions/${SLOT}`)?.status).toBe("reserved");
    expect(h.docs.get(`orders/${ORDER}`).onlineDraft.paymentStarted).toBe(true);
    expect(
      [...h.docs.keys()].filter((path) => path.startsWith("payment_audits/aud_mint_"))
    ).toHaveLength(0);
  });
});
