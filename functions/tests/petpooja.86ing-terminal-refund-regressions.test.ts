import { describe, it, expect, vi, beforeEach } from "vitest";

// Regressions for item86ingSync's order-status webhook:
// 1. Terminal guard must cover the canonical terminal vocabulary
//    (orderStatus.bumpStatus / orderPush.deriveTerminalStatusCodes):
//    CANCELED spelling, REFUNDED/FAILED codes, kind "failed", and a
//    top-level `terminal: true` stamp — a late POS callback must never
//    rewind such an order or park a refund on it.
// 2. The POS-cancel refund row must carry the canonical machine-row
//    fields (ownership/source/paymentId/currency/gatewayStatus) that
//    refundRequests.disposeRefundRequest and the alert claim key on;
//    without `ownership: "machine"` a branch-scoped operator could
//    reject a machine-cut refund meant to be brand-only.
const { mockDb, savedDocs } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  let autoId = 0;
  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: vi.fn(async () => ({
        exists: Object.prototype.hasOwnProperty.call(savedDocs, path),
        data: () => savedDocs[path],
        ref: docRef(col, id),
      })),
      set: vi.fn(async (data: any, opts?: any) => {
        savedDocs[path] =
          opts?.merge && savedDocs[path] ? { ...savedDocs[path], ...data } : data;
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
            return { id, ref: docRef(col, id), exists: true, data: () => savedDocs[p] };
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

import { handlePetpoojaWebhook as handleVerified } from "../src/modules/petpooja/item86ingSync";

const handlePetpoojaWebhook = (payload: any) =>
  handleVerified(payload, { authenticated: true });

const refundDocs = () =>
  Object.keys(savedDocs).filter((p) => p.startsWith("refunds/"));

describe("Petpooja webhook — canonical terminal vocabulary", () => {
  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  });

  it.each([
    ["bare-string CANCELED (US spelling)", { status: "CANCELED" }],
    ["bare-string REFUNDED", { status: "REFUNDED" }],
    [
      "FAILED code with kind failed",
      { status: { code: "FAILED", label: "Failed", kind: "failed", terminal: true } },
    ],
    [
      "FAILED code with no kind/terminal flag",
      { status: { code: "FAILED", label: "Failed" } },
    ],
    [
      "top-level terminal stamp over a live-looking status",
      {
        status: { code: "CONFIRMED", label: "Order confirmed", kind: "upcoming", terminal: false },
        terminal: true,
      },
    ],
  ])("ignores a late POS cancel for %s — no rewind, no refund row", async (_label, extra) => {
    savedDocs["branches/branch_t1"] = { petpoojaStoreId: "31z58ciw0h", name: "HL Road" };
    savedDocs[`orders/ord_term`] = {
      id: "ord_term",
      branchId: "branch_t1",
      payment: { razorpayPaymentId: "pay_term", amount: 10000 },
      ...extra,
    };
    await handlePetpoojaWebhook({ restID: "31z58ciw0h", order_id: "ord_term", status: -1 });
    expect(savedDocs["orders/ord_term"]).toMatchObject(extra);
    expect(savedDocs["orders/ord_term"].petpoojaKitchenStatus).toBeUndefined();
    expect(savedDocs["orders/ord_term"].cancelledAt).toBeUndefined();
    expect(refundDocs()).toEqual([]);
  });
});

describe("Petpooja webhook — POS-cancel refund row shape", () => {
  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  });

  it("stamps the canonical machine-row fields on a legitimate cancel", async () => {
    savedDocs["branches/branch_t1"] = { petpoojaStoreId: "31z58ciw0h", name: "HL Road" };
    savedDocs["orders/ord_rf1"] = {
      id: "ord_rf1",
      branchId: "branch_t1",
      status: { code: "CONFIRMED", label: "Order confirmed", kind: "upcoming", terminal: false },
      payment: { razorpayPaymentId: "pay_rf1", amount: 49900 },
    };
    await handlePetpoojaWebhook({ restID: "31z58ciw0h", order_id: "ord_rf1", status: -1, cancel_reason: "86ed" });
    expect(savedDocs["orders/ord_rf1"].status).toMatchObject({ code: "CANCELLED", terminal: true });
    expect(savedDocs["refunds/refund_pos_cancel_ord_rf1"]).toMatchObject({
      id: "refund_pos_cancel_ord_rf1",
      orderId: "ord_rf1",
      branchId: "branch_t1",
      paymentId: "pay_rf1",
      razorpayPaymentId: "pay_rf1",
      amountPaise: 49900,
      currency: "INR",
      reason: "POS_CANCELLED",
      status: "PENDING",
      source: "petpooja_pos_cancel",
      ownership: "machine",
      processedBy: null,
      gatewayStatus: "awaiting_approval",
      alertAttempts: 0,
    });
  });

  it("marks an amount-unknown refund row awaiting_amount_reconciliation", async () => {
    savedDocs["branches/branch_t1"] = { petpoojaStoreId: "31z58ciw0h", name: "HL Road" };
    savedDocs["orders/ord_rf2"] = {
      id: "ord_rf2",
      branchId: "branch_t1",
      status: { code: "CONFIRMED", label: "Order confirmed", kind: "upcoming", terminal: false },
      payment: { razorpayPaymentId: "pay_rf2" },
    };
    await handlePetpoojaWebhook({ restID: "31z58ciw0h", order_id: "ord_rf2", status: -1 });
    expect(savedDocs["refunds/refund_pos_cancel_ord_rf2"]).toMatchObject({
      id: "refund_pos_cancel_ord_rf2",
      paymentId: "pay_rf2",
      amountPaise: null,
      ownership: "machine",
      gatewayStatus: "awaiting_amount_reconciliation",
    });
  });
});
