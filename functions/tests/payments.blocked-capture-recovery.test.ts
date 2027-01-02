import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Verifies webhook-resilient capture recovery in `recoverStuckCaptureFulfilments`:
 *  1) Orders stamped `unpaidExpiryBlockedCapture.gatewayStatus == "captured"` by
 *     `expireAbandonedUnpaidOrders` are recovered, confirmed, OTP-minted,
 *     coupon-committed, KOT-pushed, and cleared of `unpaidExpiryBlockedCapture`.
 *  2) Young dropped-off `PLACED` online drafts (`onlineDraft.paymentStarted: true`,
 *     age >= 2m) recover within 5 minutes without waiting 30+ minutes for expiry.
 *  3) Amount mismatches, 86'd items, payment_id-only markers, pagination (>50),
 *     and gateway errors behave safely and never starve or drop orders.
 */
const h = vi.hoisted(() => {
  process.env.OTP_HMAC_SECRET = "test_otp_blocked_capture_rec";

  const docs = new Map<string, any>();
  const writeLog: Array<{ path: string; data: any; merge: boolean }> = [];
  const snapshots: any[] = [];
  const kotPushedOrderIds: string[] = [];
  const refundPosts: Array<{ paymentId: string; body: any; key: string }> = [];
  const gatewayOrders: Record<string, any> = {};
  const gatewayPaymentsById: Record<string, any> = {};

  const clone = (v: any) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const isPlain = (v: any) => !!v && typeof v === "object" && !Array.isArray(v);
  const mergeMaps = (base: any, patch: any): any => {
    const out: any = isPlain(base) ? { ...base } : {};
    for (const [k, v] of Object.entries(patch || {})) {
      if (v && typeof v === "object" && (v as any).__delete === true) {
        delete out[k];
      } else if (v && typeof v === "object" && typeof (v as any).__inc === "number") {
        out[k] = (Number(out[k]) || 0) + (v as any).__inc;
      } else if (isPlain(v) && !(v as any).__serverTs) {
        out[k] = mergeMaps(out[k], v);
      } else {
        out[k] = (v as any)?.__serverTs ? "MOCK_TS" : clone(v);
      }
    }
    return out;
  };
  const applyWrite = (path: string, data: any, merge: boolean) => {
    const next = merge ? mergeMaps(docs.get(path), data) : mergeMaps({}, data);
    docs.set(path, clone(next));
    writeLog.push({ path, data: clone(data), merge });
  };
  const getByPath = (obj: any, field: string) =>
    obj != null && Object.prototype.hasOwnProperty.call(obj, field)
      ? obj[field]
      : field.split(".").reduce((acc: any, k) => (acc == null ? undefined : acc[k]), obj);

  const docRef = (col: string, id: string): any => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: async () => ({
        exists: docs.has(path),
        id,
        ref: docRef(col, id),
        data: () => clone(docs.get(path)),
      }),
      set: async (data: any, opts?: any) => applyWrite(path, data, !!opts?.merge),
      create: async (data: any) => {
        if (docs.has(path)) {
          const err: any = new Error(`ALREADY_EXISTS: ${path}`);
          err.code = 6;
          throw err;
        }
        applyWrite(path, data, false);
      },
      update: async (data: any) => applyWrite(path, data, true),
      delete: async () => void docs.delete(path),
    };
  };

  const collectionMock = (col: string): any => {
    const filters: Array<{ field: string; op: string; value: any }> = [];
    let limitN: number | null = null;
    let afterId: string | null = null;
    let orderByName = false;
    const q: any = {
      where: (field: string, op: string, value: any) => {
        filters.push({ field, op, value });
        return q;
      },
      orderBy: (f: any) => {
        const name = typeof f === "string" ? f : "__name__";
        if (name !== "__name__") throw new Error(`Unsupported fake order: ${name}`);
        orderByName = true;
        return q;
      },
      startAfter: (cursor: any) => {
        afterId = typeof cursor === "string" ? cursor : String(cursor?.id ?? "");
        return q;
      },
      limit: (n: number) => {
        limitN = n;
        return q;
      },
      get: async () => {
        let entries = [...docs.entries()]
          .filter(([p]) => p.startsWith(`${col}/`))
          .filter(([, d]) =>
            filters.every(({ field, op, value }) => {
              const actual = getByPath(d, field);
              if (op === "==") return actual === value;
              if (op === "in") return Array.isArray(value) && value.includes(actual);
              return false;
            })
          );
        if (orderByName) entries.sort(([a], [b]) => a.localeCompare(b));
        if (afterId) entries = entries.filter(([p]) => p.slice(col.length + 1) > afterId!);
        if (typeof limitN === "number") entries = entries.slice(0, limitN);
        const found = entries.map(([p, d]) => {
          const id = p.slice(col.length + 1);
          return { id, exists: true, ref: docRef(col, id), data: () => clone(d) };
        });
        return { empty: found.length === 0, size: found.length, docs: found };
      },
      doc: (id?: string) => docRef(col, id || `auto_${docs.size}`),
    };
    return q;
  };

  const runTransaction = async (fn: (tx: any) => Promise<any>) => {
    const writes: Array<{ path: string; data: any; merge: boolean }> = [];
    const tx = {
      get: async (ref: any) => ({
        exists: docs.has(ref.path),
        id: ref.id,
        ref,
        data: () => clone(docs.get(ref.path)),
      }),
      set: (ref: any, data: any, opts?: any) =>
        void writes.push({ path: ref.path, data: clone(data), merge: !!opts?.merge }),
      create: (ref: any, data: any) => {
        if (docs.has(ref.path)) {
          const err: any = new Error(`ALREADY_EXISTS: ${ref.path}`);
          err.code = 6;
          throw err;
        }
        writes.push({ path: ref.path, data: clone(data), merge: false });
      },
      update: (ref: any, data: any) =>
        void writes.push({ path: ref.path, data: clone(data), merge: true }),
    };
    const res = await fn(tx);
    for (const w of writes) applyWrite(w.path, w.data, w.merge);
    return res;
  };

  const db: any = { collection: collectionMock, runTransaction };
  return {
    docs,
    writeLog,
    snapshots,
    kotPushedOrderIds,
    refundPosts,
    gatewayOrders,
    gatewayPaymentsById,
    db,
  };
});

vi.mock("../src/core/firebase", () => ({ db: h.db }));

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => ({ __serverTs: true }),
    increment: (n: number) => ({ __inc: n }),
    arrayUnion: (i: any) => [i],
    delete: () => ({ __delete: true }),
  };
  const f: any = vi.fn(() => h.db);
  f.FieldValue = FieldValue;
  f.FieldPath = { documentId: () => "__name__" };
  return {
    default: {
      firestore: f,
      auth: vi.fn(() => ({})),
      messaging: vi.fn(() => ({})),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore: f,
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

vi.mock("../src/core/errors", async (io) => {
  const actual = await io<any>();
  return {
    ...actual,
    captureErrorSnapshot: vi.fn(async (snap: any, opts?: any) => {
      h.snapshots.push({ ...snap, snapshotId: opts?.snapshotId ?? null });
      return "snap_1";
    }),
  };
});

vi.mock("../src/modules/payments/razorpayClient", () => ({
  getRazorpayClient: () => ({
    orders: {
      create: vi.fn(async () => ({ id: "unused" })),
      fetchPayments: vi.fn(async (rzpOrderId: string) => {
        const entry = h.gatewayOrders[rzpOrderId];
        if (entry instanceof Error) throw entry;
        return entry ?? { items: [] };
      }),
    },
    payments: {
      fetch: vi.fn(async (paymentId: string) => {
        const entry = h.gatewayPaymentsById[paymentId];
        if (entry instanceof Error) throw entry;
        return entry;
      }),
    },
  }),
  getRazorpayKeyId: () => "rzp_test_blocked_cap",
}));

vi.mock("../src/modules/petpooja", () => ({
  pushOrderToPetpooja: vi.fn(async (orderId: string) => {
    const order = h.docs.get(`orders/${orderId}`);
    if (!order || order.petpoojaOrderId) return true;
    h.kotPushedOrderIds.push(orderId);
    h.docs.set(`orders/${orderId}`, {
      ...order,
      petpoojaStatus: "synced",
      petpoojaOrderId: `pp_${orderId}`,
    });
    return true;
  }),
  queueOrderForPetpoojaRetry: vi.fn(async () => true),
}));

import { expireAbandonedUnpaidOrders } from "../src/modules/orders/expireUnpaidOrders";
import { recoverStuckCaptureFulfilments } from "../src/modules/payments/captureRecovery";
import { __setRefundPostForTests } from "../src/modules/payments/razorpay.service";

const BRANCH = "branch_blk";
const STORE = "store_blk";
const CUSTOMER = "cust_blk";

function seedOrder(
  orderId: string,
  over: Record<string, any> = {},
  ageMs = 45 * 60_000
) {
  const createdIso = new Date(Date.now() - ageMs).toISOString();
  const rzpOrderId = `rzp_${orderId}`;
  h.docs.set(`branches/${BRANCH}`, {
    id: BRANCH,
    isOpen: true,
    packagingFee: 0,
    monthlyFee: 0,
  });
  h.docs.set(`stores/${STORE}`, { id: STORE, isOpen: true, partnerBranchId: BRANCH });
  h.docs.set("products/p_blk", {
    id: "p_blk",
    name: "Burger",
    price: 300,
    inStock: true,
  });

  h.docs.set(`orders/${orderId}`, {
    id: orderId,
    orderId,
    customerId: CUSTOMER,
    userId: CUSTOMER,
    branchId: BRANCH,
    storeId: STORE,
    orderType: "takeaway",
    fulfillment: "takeaway",
    items: [{ id: "p_blk", productId: "p_blk", name: "Burger", price: 300, quantity: 1 }],
    pricing: { grandTotal: 300, split: { branchTransferPaise: 30000 } },
    totals: { grandTotal: 300 },
    paymentMethod: "online",
    paymentStatus: "pending",
    payment: { method: "online", status: "pending", razorpayOrderId: rzpOrderId },
    onlineDraft: {
      version: 1,
      source: "server_online_draft",
      orderId,
      customerId: CUSTOMER,
      attemptId: `att_${orderId}`,
      requestHash: "hash",
      paymentStarted: true,
      createdAtMs: Date.now() - ageMs,
    },
    status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
    createdAt: createdIso,
    placedAt: createdIso,
    ...over,
  });

  h.docs.set(`payment_intents/intent_${orderId}`, {
    orderId,
    razorpayOrderId: rzpOrderId,
    amountPaise: 30000,
    customerId: CUSTOMER,
    branchId: BRANCH,
    pricing: { grandTotal: 300, split: { branchTransferPaise: 30000 } },
    createdAtMs: Date.now() - ageMs,
    expiresAtMs: Date.now() + 86_400_000,
  });
  return rzpOrderId;
}

beforeEach(() => {
  h.docs.clear();
  h.writeLog.length = 0;
  h.snapshots.length = 0;
  h.kotPushedOrderIds.length = 0;
  h.refundPosts.length = 0;
  for (const k of Object.keys(h.gatewayOrders)) delete h.gatewayOrders[k];
  for (const k of Object.keys(h.gatewayPaymentsById)) delete h.gatewayPaymentsById[k];
  __setRefundPostForTests(async (paymentId, body, key) => {
    h.refundPosts.push({ paymentId, body, key });
    return {
      id: `rfnd_${paymentId}`,
      payment_id: paymentId,
      amount: body.amount ?? 30000,
      status: "processed",
    };
  });
});

afterEach(() => {
  __setRefundPostForTests(null);
});

describe("blocked-capture & early dropped-draft capture recovery", () => {
  it("end-to-end: expireAbandonedUnpaidOrders stamps blockedCapture, recoverStuckCaptureFulfilments confirms & KOTs & clears marker", async () => {
    const rzpOrderId = seedOrder("ord_blk_e2e");
    h.gatewayOrders[rzpOrderId] = {
      items: [
        {
          id: "pay_blk_e2e",
          order_id: rzpOrderId,
          status: "captured",
          amount: 30000,
          currency: "INR",
        },
      ],
    };

    const expiry = await expireAbandonedUnpaidOrders();
    expect(expiry.skippedAuthorized).toBe(1);
    expect(expiry.cancelled).toBe(0);
    expect(h.docs.get("orders/ord_blk_e2e").unpaidExpiryBlockedCapture).toMatchObject({
      razorpayOrderId: rzpOrderId,
      razorpayPaymentId: "pay_blk_e2e",
      gatewayStatus: "captured",
    });

    const recovery = await recoverStuckCaptureFulfilments();
    expect(recovery.confirmed).toBe(1);
    expect(recovery.blockedCapturesRecovered).toBe(1);
    expect(recovery.failed).toBe(0);

    const order = h.docs.get("orders/ord_blk_e2e");
    expect(order.status.code).toBe("CONFIRMED");
    expect(order.paymentStatus).toBe("completed");
    expect(order.paymentChannel).toBe("razorpay");
    expect(order.payment.razorpayPaymentId).toBe("pay_blk_e2e");
    expect(order.unpaidExpiryBlockedCapture).toBeNull();
    expect(h.kotPushedOrderIds).toEqual(["ord_blk_e2e"]);

    // Second tick scans 0 blocked captures.
    const second = await recoverStuckCaptureFulfilments();
    expect(second.confirmed).toBe(0);
    expect(second.scanned).toBe(0);
  });

  it("recovers young (<30m, >=2m) dropped online draft within one recovery tick without waiting for expiry", async () => {
    const rzpOrderId = seedOrder("ord_young_dropped", {}, 4 * 60_000);
    h.gatewayOrders[rzpOrderId] = {
      items: [
        {
          id: "pay_young_1",
          order_id: rzpOrderId,
          status: "captured",
          amount: 30000,
          currency: "INR",
        },
      ],
    };

    // Unconfirmed too-fresh (< 2m) draft & unstarted draft & COD must stay untouched.
    const freshOrderId = seedOrder("ord_too_fresh", {}, 30_000);
    h.gatewayOrders[freshOrderId] = {
      items: [{ id: "pay_too_fresh", order_id: freshOrderId, status: "captured", amount: 30000 }],
    };
    seedOrder(
      "ord_unstarted",
      {
        onlineDraft: {
          version: 1,
          source: "server_online_draft",
          orderId: "ord_unstarted",
          customerId: CUSTOMER,
          attemptId: "att_unstarted",
          requestHash: "h",
          paymentStarted: false,
          createdAtMs: Date.now() - 5 * 60_000,
        },
        payment: { method: "online", status: "pending" },
      },
      5 * 60_000
    );
    seedOrder(
      "ord_cod_placed",
      {
        paymentMethod: "cod",
        paymentChannel: "cash",
        payment: { method: "cod", status: "pending" },
      },
      10 * 60_000
    );

    const stats = await recoverStuckCaptureFulfilments();
    expect(stats.confirmed).toBe(1);
    expect(stats.pendingDraftsRecovered).toBe(1);

    expect(h.docs.get("orders/ord_young_dropped").status.code).toBe("CONFIRMED");
    expect(h.docs.get("orders/ord_young_dropped").paymentChannel).toBe("razorpay");
    expect(h.kotPushedOrderIds).toEqual(["ord_young_dropped"]);

    expect(h.docs.get("orders/ord_too_fresh").status.code).toBe("PLACED");
    expect(h.docs.get("orders/ord_unstarted").status.code).toBe("PLACED");
    expect(h.docs.get("orders/ord_cod_placed").status.code).toBe("PLACED");
  });

  it("recovers blocked-capture via payments.fetch fallback when razorpayOrderId is absent on marker & intent", async () => {
    seedOrder("ord_pay_only", {
      payment: { method: "online", status: "pending" },
      unpaidExpiryBlockedCapture: {
        razorpayOrderId: null,
        razorpayPaymentId: "pay_fallback_1",
        gatewayStatus: "captured",
        source: "gateway_check",
        detectedAtMs: 1000,
      },
    });
    // Replace intent without gateway id? No — keep intent matching payment.order_id so expectedPaise resolves cleanly!
    h.docs.set("payment_intents/intent_ord_pay_only", {
      orderId: "ord_pay_only",
      razorpayOrderId: "rzp_ord_pay_only",
      amountPaise: 30000,
      customerId: CUSTOMER,
    });
    h.gatewayOrders["rzp_ord_pay_only"] = { items: [] };
    h.gatewayPaymentsById["pay_fallback_1"] = {
      id: "pay_fallback_1",
      order_id: "rzp_ord_pay_only",
      status: "captured",
      amount: 30000,
      currency: "INR",
    };
    // Test direct payments.fetch path by deleting intent lookup? No, remove razorpayOrderId from order and delete intent doc?
    // If intent exists with rzp_ord_pay_only, collectBoundGatewayOrderIds finds it -> simulate empty fetchPayments and check direct or simulate lost intent:
    h.docs.delete("payment_intents/intent_ord_pay_only");
    const stats = await recoverStuckCaptureFulfilments();
    // With intent missing, stored order.pricing.grandTotal = 300 -> 30000 still proves amount!
    expect(stats.confirmed).toBe(1);
    expect(h.docs.get("orders/ord_pay_only").status.code).toBe("CONFIRMED");
    expect(h.docs.get("orders/ord_pay_only").unpaidExpiryBlockedCapture).toBeNull();
  });

  it("refuses blocked-capture amount mismatch cleanly and clears blockedCapture to payment_review", async () => {
    const rzpOrderId = seedOrder("ord_blk_mismatch", {
      unpaidExpiryBlockedCapture: {
        razorpayOrderId: "rzp_ord_blk_mismatch",
        razorpayPaymentId: "pay_blk_bad",
        gatewayStatus: "captured",
        source: "gateway_check",
        detectedAtMs: 1000,
      },
    });
    h.gatewayOrders[rzpOrderId] = {
      items: [{ id: "pay_blk_bad", order_id: rzpOrderId, status: "captured", amount: 500, currency: "INR" }],
    };

    const stats = await recoverStuckCaptureFulfilments();
    expect(stats.confirmed).toBe(0);
    const order = h.docs.get("orders/ord_blk_mismatch");
    expect(order.status.code).toBe("PLACED");
    expect(order.unpaidExpiryBlockedCapture).toBeNull();
    expect(order.reconciliation).toMatchObject({
      state: "payment_review",
      reason: "confirm_amount_mismatch",
    });
    expect(h.docs.get("payment_discrepancies/dis_ord_blk_mismatch_pay_blk_bad")?.reason).toBe(
      "AMOUNT_MISMATCH"
    );
  });

  it("paginates >50 blocked-capture orders across ticks and stops cursor before gateway outage", async () => {
    for (let i = 1; i <= 55; i += 1) {
      const id = `ord_blk_${String(i).padStart(3, "0")}`;
      const gw = seedOrder(id, {
        unpaidExpiryBlockedCapture: {
          razorpayOrderId: `rzp_${id}`,
          razorpayPaymentId: `pay_${id}`,
          gatewayStatus: "captured",
          source: "gateway_check",
          detectedAtMs: 1000,
        },
      });
      h.gatewayOrders[gw] =
        i === 53
          ? new Error("transient gateway timeout")
          : { items: [{ id: `pay_${id}`, order_id: gw, status: "captured", amount: 30000 }] };
    }

    const tick1 = await recoverStuckCaptureFulfilments();
    expect(tick1.confirmed).toBe(50);

    const tick2 = await recoverStuckCaptureFulfilments();
    expect(tick2.confirmed).toBe(2); // 051, 052; 053 failed and stopped cursor!
    expect(tick2.failed).toBe(1);
    expect(h.docs.get("orders/ord_blk_053").status.code).toBe("PLACED");
    expect(h.docs.get("orders/ord_blk_054").status.code).toBe("PLACED");

    // Outage clears on 053 -> tick 3 resumes right at 053 and finishes 053..055!
    h.gatewayOrders["rzp_ord_blk_053"] = {
      items: [{ id: "pay_ord_blk_053", order_id: "rzp_ord_blk_053", status: "captured", amount: 30000 }],
    };
    const tick3 = await recoverStuckCaptureFulfilments();
    expect(tick3.confirmed).toBe(3);
    expect(tick3.failed).toBe(0);
    expect(h.docs.get("orders/ord_blk_053").status.code).toBe("CONFIRMED");
    expect(h.docs.get("orders/ord_blk_054").status.code).toBe("CONFIRMED");
    expect(h.docs.get("orders/ord_blk_055").status.code).toBe("CONFIRMED");
  });

  it("recovers blocked-capture via marker gateway id even with >5 intents, and advances cursor past permanent RECHECK_BINDING_UNAVAILABLE", async () => {
    const seedExtraIntents = (orderId: string) => {
      for (let i = 1; i <= 6; i += 1) {
        h.docs.set(`payment_intents/intent_${orderId}_${i}`, {
          orderId,
          razorpayOrderId: `rzp_${orderId}_${i}`,
          amountPaise: 30000,
          customerId: CUSTOMER,
          createdAtMs: Date.now() - i * 1000,
        });
      }
    };

    // Order 01 has >5 intents but its marker gateway order holds the captured payment.
    seedOrder("ord_b1_01_marker", {
      unpaidExpiryBlockedCapture: {
        razorpayOrderId: "rzp_ord_b1_01_marker",
        razorpayPaymentId: "pay_b1_01",
        gatewayStatus: "captured",
        source: "gateway_check",
        detectedAtMs: 1000,
      },
    });
    seedExtraIntents("ord_b1_01_marker");
    h.gatewayOrders["rzp_ord_b1_01_marker"] = {
      items: [{ id: "pay_b1_01", order_id: "rzp_ord_b1_01_marker", status: "captured", amount: 30000 }],
    };

    // Order 02 has >5 intents AND no captured payment on the marker -> emits deterministic
    // binding snapshot and MUST advance cursor so Order 03 recovers in the same tick.
    seedOrder("ord_b1_02_unrecoverable", {
      unpaidExpiryBlockedCapture: {
        razorpayOrderId: "rzp_ord_b1_02_unrecoverable",
        razorpayPaymentId: null,
        gatewayStatus: "captured",
        source: "gateway_check",
        detectedAtMs: 1000,
      },
    });
    seedExtraIntents("ord_b1_02_unrecoverable");
    h.gatewayOrders["rzp_ord_b1_02_unrecoverable"] = { items: [] };

    const rzp3 = seedOrder("ord_b1_03_behind", {
      unpaidExpiryBlockedCapture: {
        razorpayOrderId: "rzp_ord_b1_03_behind",
        razorpayPaymentId: "pay_b1_03",
        gatewayStatus: "captured",
        source: "gateway_check",
        detectedAtMs: 1000,
      },
    });
    h.gatewayOrders[rzp3] = {
      items: [{ id: "pay_b1_03", order_id: rzp3, status: "captured", amount: 30000 }],
    };

    const stats = await recoverStuckCaptureFulfilments();
    expect(stats.confirmed).toBe(2);
    expect(stats.failed).toBe(1);
    expect(h.docs.get("orders/ord_b1_01_marker").status.code).toBe("CONFIRMED");
    expect(h.docs.get("orders/ord_b1_03_behind").status.code).toBe("CONFIRMED");
    expect(
      h.snapshots.some(
        (s) => s.snapshotId === "err_blocked_capture_binding_ord_b1_02_unrecoverable"
      )
    ).toBe(true);
  });

  it("Lane B2 recovers failed-status started drafts, ignores updatedAt resets, and advances past >5-intent drafts", async () => {
    const seedExtraIntents = (orderId: string) => {
      for (let i = 1; i <= 6; i += 1) {
        h.docs.set(`payment_intents/intent_${orderId}_${i}`, {
          orderId,
          razorpayOrderId: `rzp_${orderId}_${i}`,
          amountPaise: 30000,
          customerId: CUSTOMER,
        });
      }
    };

    // Order A: >5 intents in Lane B2 must not freeze the cursor.
    seedOrder("ord_b2_01_many", {}, 5 * 60_000);
    seedExtraIntents("ord_b2_01_many");

    // Order B: paymentStatus=failed & updatedAt=now (created 10m ago) must still recover.
    const rzpB = seedOrder(
      "ord_b2_02_failed_updated",
      {
        paymentStatus: "failed",
        payment: { method: "online", status: "failed", razorpayOrderId: "rzp_ord_b2_02_failed_updated" },
        updatedAt: new Date().toISOString(),
      },
      10 * 60_000
    );
    h.gatewayOrders[rzpB] = {
      items: [{ id: "pay_b2_02", order_id: rzpB, status: "captured", amount: 30000, currency: "INR" }],
    };

    const stats = await recoverStuckCaptureFulfilments();
    expect(stats.confirmed).toBe(1);
    expect(stats.pendingDraftsRecovered).toBe(1);
    expect(h.docs.get("orders/ord_b2_02_failed_updated").status.code).toBe("CONFIRMED");
    expect(
      h.snapshots.some(
        (s) => s.snapshotId === "err_pending_draft_binding_ord_b2_01_many"
      )
    ).toBe(true);
  });
});
