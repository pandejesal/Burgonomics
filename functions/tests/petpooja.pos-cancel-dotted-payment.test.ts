import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Legacy literal-dotted payment shape on POS reject/cancel (`status: "-1"`):
 *
 * Merge-set writers stored the capture proof as a TOP-LEVEL field literally
 * named `"payment.razorpayPaymentId"` (dots in the field NAME), with NO nested
 * `payment` map. The POS cancel refund gate previously read only
 * `freshOrderData.payment?.razorpayPaymentId`, so an authenticated POS cancel
 * CANCELLED the order and returned 200 while silently dropping the customer's
 * refund obligation.
 *
 * Fixed contract pinned here (product policy preserved — POS cancel parks a
 * PENDING row for manual staff approval, NEVER auto-refunds to the gateway):
 *   • nested and dotted-literal payment ids resolve to the SAME payment id;
 *   • `refunds/refund_pos_cancel_<orderId>` is written with `status: "PENDING"`,
 *     `gatewayStatus: "awaiting_approval"`, `ownership: "machine"`;
 *   • NESTED `payment.refundStatus: "PENDING_APPROVAL"` is stamped on the order
 *     (the field path `refundRequests.ts:477` reads), and the row is visible in
 *     `listRefundsForStaff`;
 *   • already-refunded markers (top-level / nested / literal-dotted
 *     `refundStatus` or `payment.refunded`) never double-park a row;
 *   • COD orders without a captured Razorpay payment id park nothing.
 */

const { mockDb, savedDocs } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  let autoId = 0;

  const mergeValue = (target: any, patch: any): any => {
    if (
      patch &&
      typeof patch === "object" &&
      !Array.isArray(patch) &&
      target &&
      typeof target === "object" &&
      !Array.isArray(target)
    ) {
      const out: Record<string, any> = { ...target };
      for (const [k, v] of Object.entries(patch)) {
        out[k] = mergeValue(out[k], v);
      }
      return out;
    }
    return patch;
  };

  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: vi.fn(async () => ({
        exists: Object.prototype.hasOwnProperty.call(savedDocs, path),
        id,
        data: () => savedDocs[path],
        ref: docRef(col, id),
      })),
      set: vi.fn(async (data: any, opts?: any) => {
        savedDocs[path] =
          opts?.merge && savedDocs[path]
            ? mergeValue(savedDocs[path], data)
            : data;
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
      orderBy: () => q,
      startAfter: () => q,
      limit: () => q,
      get: vi.fn(async () => {
        const docs = Object.keys(savedDocs)
          .filter(
            (p) =>
              p.startsWith(`${col}/`) &&
              filters.every(([f, op, v]) =>
                op === "==" ? savedDocs[p]?.[f] === v : false
              )
          )
          .map((p) => {
            const id = p.slice(col.length + 1);
            return {
              id,
              ref: docRef(col, id),
              exists: true,
              data: () => savedDocs[p],
            };
          });
        return { docs, empty: docs.length === 0 };
      }),
    };
    return q;
  };

  const mockDb: any = {
    collection: (col: string) => ({
      doc: (id?: string) => docRef(col, id || `auto_${++autoId}`),
      where: query(col).where,
      orderBy: query(col).orderBy,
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
  handlePetpoojaWebhookDetailed,
  handlePetpoojaWebhook as handleVerified,
} from "../src/modules/petpooja/item86ingSync";
import { listRefundsForStaff } from "../src/modules/payments/refundRequests";

const REST = "31z58ciw0h";

const handlePetpoojaWebhook = (payload: any) =>
  handleVerified(payload, { authenticated: true });

const refundDocs = () =>
  Object.keys(savedDocs).filter((p) => p.startsWith("refunds/"));

const BRAND_CALLER = {
  uid: "brand_admin_1",
  role: "brand_owner",
  isBrandAdmin: true,
} as any;

function seedOrder(orderId: string, extra: Record<string, any>) {
  savedDocs[`orders/${orderId}`] = {
    id: orderId,
    branchId: "branch_t1",
    status: {
      code: "CONFIRMED",
      label: "Order confirmed",
      kind: "upcoming",
      terminal: false,
    },
    paymentChannel: "razorpay",
    paymentStatus: "completed",
    pricing: { grandTotal: 250 },
    ...extra,
  };
}

describe("Petpooja POS cancel (-1) — legacy dotted payment storage shape", () => {
  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    savedDocs["branches/branch_t1"] = {
      petpoojaStoreId: REST,
      name: "HL Road",
    };
  });

  it("parks a PENDING refund row and stamps nested payment.refundStatus for a dotted-only payment id", async () => {
    seedOrder("ord_dotted_only", {
      "payment.razorpayPaymentId": "pay_123",
      "payment.capturedAmountPaise": 25000,
      // Deliberately NO nested `payment` map at all.
    });

    const detailed = await handlePetpoojaWebhookDetailed(
      { restID: REST, order_id: "ord_dotted_only", status: -1 },
      { authenticated: true }
    );

    expect(detailed.outcome).toBe("applied");
    const order = savedDocs["orders/ord_dotted_only"];
    expect(order.status).toMatchObject({ code: "CANCELLED", terminal: true });

    // Canonical machine row, amount taken from server capture paise.
    expect(savedDocs["refunds/refund_pos_cancel_ord_dotted_only"]).toMatchObject({
      id: "refund_pos_cancel_ord_dotted_only",
      orderId: "ord_dotted_only",
      branchId: "branch_t1",
      paymentId: "pay_123",
      razorpayPaymentId: "pay_123",
      amountPaise: 25000,
      currency: "INR",
      reason: "POS_CANCELLED",
      status: "PENDING",
      gatewayStatus: "awaiting_approval",
      source: "petpooja_pos_cancel",
      ownership: "machine",
    });

    // NESTED `payment.refundStatus` — the field path `refundRequests.ts:477`
    // reads — and the literal dotted payment id is left untouched.
    expect(order.payment?.refundStatus).toBe("PENDING_APPROVAL");
    expect(order["payment.razorpayPaymentId"]).toBe("pay_123");

    // The staff refund queue lists the parked row as PENDING for manual approval.
    const listed = await listRefundsForStaff({
      caller: BRAND_CALLER,
      status: "PENDING",
    });
    expect(listed.refunds.map((r) => r.id)).toContain(
      "refund_pos_cancel_ord_dotted_only"
    );
  });

  it("falls back to pricing.grandTotal when a dotted-only order has no capture paise or payment.amount", async () => {
    seedOrder("ord_dotted_total", {
      "payment.razorpayPaymentId": "pay_dotted_total",
    });

    await handlePetpoojaWebhook({
      restID: REST,
      order_id: "ord_dotted_total",
      status: -1,
    });

    expect(
      savedDocs["refunds/refund_pos_cancel_ord_dotted_total"]
    ).toMatchObject({
      paymentId: "pay_dotted_total",
      amountPaise: 25000,
      status: "PENDING",
      gatewayStatus: "awaiting_approval",
    });
    expect(savedDocs["orders/ord_dotted_total"].payment.refundStatus).toBe(
      "PENDING_APPROVAL"
    );
  });

  it("trims a whitespace-padded dotted payment id and treats a blank one as COD/unpaid", async () => {
    seedOrder("ord_dotted_ws", {
      "payment.razorpayPaymentId": "  pay_ws_1  ",
      "payment.capturedAmountPaise": 12000,
    });
    seedOrder("ord_dotted_blank", {
      "payment.razorpayPaymentId": "   ",
    });

    await handlePetpoojaWebhook({ restID: REST, order_id: "ord_dotted_ws", status: -1 });
    await handlePetpoojaWebhook({ restID: REST, order_id: "ord_dotted_blank", status: -1 });

    expect(
      savedDocs["refunds/refund_pos_cancel_ord_dotted_ws"]
    ).toMatchObject({ paymentId: "pay_ws_1", razorpayPaymentId: "pay_ws_1" });
    expect(
      savedDocs["refunds/refund_pos_cancel_ord_dotted_blank"]
    ).toBeUndefined();
    expect(savedDocs["orders/ord_dotted_blank"].status.code).toBe("CANCELLED");
  });

  it("uses the exact same resolution on the no-transaction fallback path", async () => {
    seedOrder("ord_dotted_notx", {
      "payment.razorpayPaymentId": "pay_notx_1",
      "payment.capturedAmountPaise": 9900,
    });

    const savedTx = mockDb.runTransaction;
    delete mockDb.runTransaction;
    try {
      await handlePetpoojaWebhook({
        restID: REST,
        order_id: "ord_dotted_notx",
        status: -1,
      });
    } finally {
      mockDb.runTransaction = savedTx;
    }

    expect(savedDocs["refunds/refund_pos_cancel_ord_dotted_notx"]).toMatchObject({
      paymentId: "pay_notx_1",
      amountPaise: 9900,
      status: "PENDING",
      ownership: "machine",
    });
    expect(savedDocs["orders/ord_dotted_notx"].payment.refundStatus).toBe(
      "PENDING_APPROVAL"
    );
  });

  it("keeps normal nested payment.razorpayPaymentId orders behaving identically (no regression)", async () => {
    seedOrder("ord_nested", {
      payment: { razorpayPaymentId: "pay_nested_1", amount: 49900 },
    });

    await handlePetpoojaWebhook({
      restID: REST,
      order_id: "ord_nested",
      status: -1,
    });

    expect(savedDocs["orders/ord_nested"].status).toMatchObject({
      code: "CANCELLED",
      terminal: true,
    });
    expect(savedDocs["refunds/refund_pos_cancel_ord_nested"]).toMatchObject({
      id: "refund_pos_cancel_ord_nested",
      paymentId: "pay_nested_1",
      razorpayPaymentId: "pay_nested_1",
      amountPaise: 49900,
      status: "PENDING",
      gatewayStatus: "awaiting_approval",
      ownership: "machine",
    });
    expect(savedDocs["orders/ord_nested"].payment).toMatchObject({
      razorpayPaymentId: "pay_nested_1",
      amount: 49900,
      refundStatus: "PENDING_APPROVAL",
    });
    expect(refundDocs()).toEqual(["refunds/refund_pos_cancel_ord_nested"]);
  });

  it.each([
    ["top-level refundStatus (canonical lowercase)", { refundStatus: "refunded" }],
    ["top-level refundStatus (uppercase)", { refundStatus: "REFUNDED" }],
    [
      "nested payment.refundStatus",
      { payment: { refundStatus: "refunded" } },
    ],
    [
      "literal dotted 'payment.refundStatus'",
      { "payment.refundStatus": "refunded" },
    ],
  ])(
    "does NOT double-park a refund row on an already-refunded legacy order: %s",
    async (_label, refundMarker) => {
      seedOrder("ord_already_refunded", {
        "payment.razorpayPaymentId": "pay_refunded_1",
        "payment.capturedAmountPaise": 25000,
        ...refundMarker,
      });

      await handlePetpoojaWebhook({
        restID: REST,
        order_id: "ord_already_refunded",
        status: -1,
      });

      expect(savedDocs["orders/ord_already_refunded"].status.code).toBe(
        "CANCELLED"
      );
      expect(refundDocs()).toEqual([]);
      expect(
        savedDocs["orders/ord_already_refunded"].payment?.refundStatus
      ).not.toBe("PENDING_APPROVAL");
    }
  );

  it("does NOT double-park when the full-refund boolean marker payment.refunded is set beside a dotted id", async () => {
    seedOrder("ord_payment_refunded", {
      "payment.razorpayPaymentId": "pay_ref_bool",
      payment: { refunded: true },
    });

    await handlePetpoojaWebhook({
      restID: REST,
      order_id: "ord_payment_refunded",
      status: -1,
    });

    expect(refundDocs()).toEqual([]);
  });

  it("cancels a COD legacy order without a Razorpay payment id and parks NO refund row", async () => {
    seedOrder("ord_cod_legacy", {
      paymentChannel: "cash",
      paymentStatus: "pending",
      "payment.method": "cash",
      pricing: { grandTotal: 320 },
      // No `payment.razorpayPaymentId` in any storage shape.
    });

    await handlePetpoojaWebhook({
      restID: REST,
      order_id: "ord_cod_legacy",
      status: -1,
    });

    expect(savedDocs["orders/ord_cod_legacy"].status).toMatchObject({
      code: "CANCELLED",
      terminal: true,
    });
    expect(refundDocs()).toEqual([]);
    expect(
      savedDocs["orders/ord_cod_legacy"].payment?.refundStatus
    ).toBeUndefined();
  });
});
