import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A cash order's money belongs to the month of HAND-OVER, not placement.
 * Both completion lanes (counter PICKED_UP/COMPLETED and COD OTP hand-over)
 * move the single canonical `settlementEffectiveAtMs` inside the same
 * transaction that stamps `cashCollectedPaise`, so the existing settlement
 * query/index keeps working: an Aug-31 23:50 IST sale handed over Sep-1 00:10
 * IST is reported in September, not August.
 */
const h = vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  process.env.OTP_HMAC_SECRET = "hermetic_cash_completion_secret";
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
    update: async (data: any) => apply(`${collection}/${id}`, data, true),
    create: async (data: any) => {
      const path = `${collection}/${id}`;
      if (docs.has(path)) throw new Error("already exists");
      apply(path, data, false);
    },
  });
  const db: any = {
    collection: (name: string) => ({ doc: (id: string) => ref(name, id) }),
    runTransaction: async (callback: (tx: any) => Promise<any>) => {
      const pending: Array<() => void> = [];
      const result = await callback({
        get: async (reference: any) => reference.get(),
        set: (reference: any, data: any, options?: { merge?: boolean }) =>
          pending.push(() => apply(reference.path, data, options?.merge)),
        create: (reference: any, data: any) => pending.push(() => {
          if (docs.has(reference.path)) throw new Error("already exists");
          apply(reference.path, data, false);
        }),
        update: (reference: any, data: any) => pending.push(() => apply(reference.path, data, true)),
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
    default: { firestore, auth: vi.fn(() => ({})), messaging: vi.fn(() => ({})), initializeApp: vi.fn(), apps: [{ name: "mock" }] },
    firestore,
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
vi.mock("../src/core/errors", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/core/errors")>()),
  captureErrorSnapshot: vi.fn(async () => "hermetic_error_snapshot"),
}));

import { bumpOrderStatus } from "../src/modules/orders/orderStatus";
import { cashCollectedPatch, verifyDeliveryOtp } from "../src/modules/orders/deliveryHandover.service";
import { computeDeliveryOtpHash, deriveDeliveryOtp } from "../src/modules/orders/deliveryOtp";
import {
  cashCompletionPendingCorrectionInTx,
  cashCompletionSettlementPatch,
} from "../src/modules/settlements/cashCompletion";
import { counterUpiCompletionPendingCorrectionInTx } from "../src/modules/settlements/counterUpiCompletion";
import { counterCashCollectedPatch } from "../src/modules/orders/counterCash.service";
import {
  settlementMonthBounds,
  settlementMonthKeyOf,
  summarizeSettlementOrders,
} from "../src/modules/settlements/settlementMath";

const STAFF = { uid: "staff_b1", role: "branch_staff", branchIds: ["b1"], email: "staff@b1.test" };
// Asia/Kolkata: Aug-31 23:50 IST = 18:20Z; Sep-1 00:10 IST = 18:40Z on Aug-31.
const AUG_31_2350_IST = Date.UTC(2026, 7, 31, 18, 20, 0);
const SEP_1_0010_IST = Date.UTC(2026, 7, 31, 18, 40, 0);
const SEP_2_0010_IST = Date.UTC(2026, 8, 1, 18, 40, 0);
const AUG_SCOPE = { branchId: "b1", ...settlementMonthBounds("2026-08") };
const SEP_SCOPE = { branchId: "b1", ...settlementMonthBounds("2026-09") };

function seedCounter(id: string, extra: Record<string, any> = {}) {
  h.docs.set(`orders/${id}`, {
    id,
    orderId: id,
    branchId: "b1",
    orderType: "takeaway",
    customerId: "cust_1",
    paymentChannel: "cash",
    paymentMethod: "cod",
    paymentStatus: "pending",
    payment: { method: "cod", status: "pending" },
    cashDuePaise: 10900,
    pricing: { grandTotal: 109, foodSubtotal: 100, discount: 0, loyaltyDiscount: 0, deliveryFee: 0, split: { courierFeePaise: 0, deliverySubsidyPaise: 0 } },
    status: { code: "READY_FOR_PICKUP", terminal: false },
    settlementEffectiveAtMs: AUG_31_2350_IST,
    settlementCaptureState: "confirmed",
    settlementCaptureUnresolved: false,
    ...extra,
  });
  return id;
}

function seedCod(id: string, extra: Record<string, any> = {}) {
  h.docs.set(`orders/${id}`, {
    id,
    orderId: id,
    branchId: "b1",
    orderType: "delivery",
    fulfillment: "delivery",
    fulfillmentType: "delivery",
    customerId: "cust_1",
    paymentChannel: "cash",
    paymentMethod: "cod",
    paymentStatus: "pending",
    payment: { method: "cod", status: "pending" },
    cashDuePaise: 10900,
    deliveryStatus: "dispatched",
    status: { code: "OUT_FOR_DELIVERY", label: "Out for delivery", kind: "in_progress", terminal: false },
    deliveryOtpVersion: 2,
    deliveryOtpHash: computeDeliveryOtpHash(deriveDeliveryOtp(id), id, 2),
    settlementEffectiveAtMs: AUG_31_2350_IST,
    settlementCaptureState: "confirmed",
    settlementCaptureUnresolved: false,
    ...extra,
  });
  return id;
}

function orderOf(id: string) {
  return h.docs.get(`orders/${id}`);
}

beforeEach(() => {
  h.reset();
  vi.stubEnv("OTP_HMAC_SECRET", "hermetic_cash_completion_secret");
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("cash completion month settlement", () => {
  it("Aug-31 23:50 IST placement handed over Sep-1 00:10 IST lands in September", async () => {
    vi.spyOn(Date, "now").mockReturnValue(SEP_1_0010_IST);
    const id = seedCounter("ord_counter_cross_month");
    expect(settlementMonthKeyOf(orderOf(id).settlementEffectiveAtMs)).toBe("2026-08");
    await bumpOrderStatus({ orderId: id, status: "delivered", caller: STAFF });
    const completed = orderOf(id);
    expect(completed.settlementEffectiveAtMs).toBe(SEP_1_0010_IST);
    expect(completed.cashCompletedAtMs).toBe(SEP_1_0010_IST);
    expect(completed.cashCollectedAtMs).toBe(SEP_1_0010_IST);
    expect(typeof completed.settlementEffectiveAtMs).toBe("number");
    expect(typeof completed.cashCompletedAtMs).toBe("number");
    expect(completed.cashCollectedPaise).toBe(10900);
    expect(completed.receiptEvidence).toMatchObject({ paise: 10900, source: "counter_handover", staffUid: STAFF.uid, handover: "PICKED_UP" });
    expect(settlementMonthKeyOf(completed.settlementEffectiveAtMs)).toBe("2026-09");
    expect(summarizeSettlementOrders([completed], AUG_SCOPE).cashOrders).toBe(0);
    const september = summarizeSettlementOrders([completed], SEP_SCOPE);
    expect(september.cashOrders).toBe(1);
    expect(september.cashCollectedPaise).toBe(10900);
  });

  it("same-month completion keeps the same month bucket", async () => {
    vi.spyOn(Date, "now").mockReturnValue(AUG_31_2350_IST + 60_000);
    const id = seedCounter("ord_counter_same_month");
    await bumpOrderStatus({ orderId: id, status: "delivered", caller: STAFF });
    const completed = orderOf(id);
    expect(settlementMonthKeyOf(completed.settlementEffectiveAtMs)).toBe("2026-08");
    expect(summarizeSettlementOrders([completed], AUG_SCOPE).cashOrders).toBe(1);
    expect(summarizeSettlementOrders([completed], SEP_SCOPE).cashOrders).toBe(0);
  });

  it("a repeated counter hand-over with a later clock never moves stamps or double-counts", async () => {
    vi.spyOn(Date, "now").mockReturnValue(SEP_1_0010_IST);
    const id = seedCounter("ord_counter_replay");
    await bumpOrderStatus({ orderId: id, status: "delivered", caller: STAFF });
    const first = orderOf(id);
    vi.spyOn(Date, "now").mockReturnValue(SEP_2_0010_IST);
    expect(cashCompletionSettlementPatch(first, SEP_2_0010_IST)).toBeNull();
    expect(counterCashCollectedPatch(first, STAFF, "PICKED_UP", SEP_2_0010_IST)).toBeNull();
    await expect(bumpOrderStatus({ orderId: id, status: "delivered", caller: STAFF })).rejects.toBeTruthy();
    expect(orderOf(id).settlementEffectiveAtMs).toBe(first.settlementEffectiveAtMs);
    expect(orderOf(id).cashCompletedAtMs).toBe(first.cashCompletedAtMs);
    expect(orderOf(id).cashCollectedAtMs).toBe(first.cashCollectedAtMs);
    expect(summarizeSettlementOrders([orderOf(id)], SEP_SCOPE).cashCollectedPaise).toBe(10900);
  });

  it("a zero-due counter sale still stamps once with the same month key", async () => {
    vi.spyOn(Date, "now").mockReturnValue(SEP_1_0010_IST);
    const id = seedCounter("ord_counter_zero_due", { cashDuePaise: 0, pricing: { grandTotal: 0 } });
    await bumpOrderStatus({ orderId: id, status: "delivered", caller: STAFF });
    const completed = orderOf(id);
    expect(completed.cashCollectedPaise).toBe(0);
    expect(completed.settlementEffectiveAtMs).toBe(SEP_1_0010_IST);
    expect(completed.cashCompletedAtMs).toBe(SEP_1_0010_IST);
    expect(completed.cashCollectedAtMs).toBe(SEP_1_0010_IST);
    expect(completed.receiptEvidence).toMatchObject({ paise: 0, source: "counter_handover", staffUid: STAFF.uid });
    expect(counterCashCollectedPatch(completed, STAFF, "PICKED_UP", SEP_2_0010_IST)).toBeNull();
    expect(orderOf(id).settlementEffectiveAtMs).toBe(SEP_1_0010_IST);
  });

  it("COD OTP hand-over stamps numeric months once too", async () => {
    vi.spyOn(Date, "now").mockReturnValue(SEP_1_0010_IST);
    const id = seedCod("ord_cod_cross_month");
    const result = await verifyDeliveryOtp({ orderId: id, otp: deriveDeliveryOtp(id), caller: STAFF });
    expect(result.success).toBe(true);
    const completed = orderOf(id);
    expect(completed.settlementEffectiveAtMs).toBe(SEP_1_0010_IST);
    expect(completed.cashCompletedAtMs).toBe(SEP_1_0010_IST);
    expect(completed.cashCollectedAtMs).toBe(SEP_1_0010_IST);
    expect(typeof completed.settlementEffectiveAtMs).toBe("number");
    expect(settlementMonthKeyOf(completed.settlementEffectiveAtMs)).toBe("2026-09");
    expect(summarizeSettlementOrders([completed], AUG_SCOPE).cashOrders).toBe(0);
    expect(summarizeSettlementOrders([completed], SEP_SCOPE).cashOrders).toBe(1);
    expect(cashCollectedPatch(completed, SEP_2_0010_IST)).toEqual({});
    expect(cashCompletionSettlementPatch(completed, SEP_2_0010_IST)).toBeNull();
  });

  it("online hand-over leaves the gateway capture month unchanged", async () => {
    vi.spyOn(Date, "now").mockReturnValue(SEP_1_0010_IST);
    const id = seedCounter("ord_online", {
      paymentChannel: "razorpay",
      paymentMethod: "upi",
      paymentStatus: "completed",
      payment: { method: "upi", status: "completed", capturedAmountPaise: 10900 },
    });
    expect(cashCompletionSettlementPatch(orderOf(id), SEP_1_0010_IST)).toBeNull();
    expect(counterCashCollectedPatch(orderOf(id), STAFF, "PICKED_UP", SEP_1_0010_IST)).toBeNull();
    await bumpOrderStatus({ orderId: id, status: "delivered", caller: STAFF });
    expect(orderOf(id).settlementEffectiveAtMs).toBe(AUG_31_2350_IST);
    expect(orderOf(id).cashCompletedAtMs).toBeUndefined();
    expect(orderOf(id).cashCollectedAtMs).toBeUndefined();
  });

  it("a legacy cash row without a completion stamp stays in its placement month", () => {
    const id = seedCounter("ord_legacy_cash", {
      cashCollectedPaise: 10900,
      status: { code: "COMPLETED", terminal: true },
    });
    const legacy = orderOf(id);
    expect(cashCompletionSettlementPatch(legacy, SEP_1_0010_IST)).toBeNull();
    expect(settlementMonthKeyOf(legacy.settlementEffectiveAtMs)).toBe("2026-08");
    expect(summarizeSettlementOrders([legacy], AUG_SCOPE).cashOrders).toBe(1);
    expect(summarizeSettlementOrders([legacy], SEP_SCOPE).cashOrders).toBe(0);
  });

  it("a legacy row with no month stamp at all remains out of scope and is not guessed", () => {
    const id = seedCounter("ord_legacy_unstamped", {
      settlementEffectiveAtMs: undefined,
      cashCollectedPaise: 10900,
      status: { code: "COMPLETED", terminal: true },
    });
    expect(settlementMonthKeyOf(orderOf(id).settlementEffectiveAtMs)).toBe("");
    expect(summarizeSettlementOrders([orderOf(id)], AUG_SCOPE).cashOrders).toBe(0);
    expect(summarizeSettlementOrders([orderOf(id)], SEP_SCOPE).cashOrders).toBe(0);
    expect(cashCompletionSettlementPatch(orderOf(id), SEP_1_0010_IST)).toBeNull();
  });

  it("flags a completion after the month statement exists in an ops list without rewriting it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(Date, "now").mockReturnValue(SEP_1_0010_IST);
    const id = seedCounter("ord_counter_after_statement");
    h.docs.set("branch_settlements/b1_2026-09_v001", {
      id: "b1_2026-09_v001",
      branchId: "b1",
      monthKey: "2026-09",
      version: 1,
      current: true,
      paidAtMs: SEP_1_0010_IST + 1000,
      netPayablePaise: 4200,
    });
    await bumpOrderStatus({ orderId: id, status: "delivered", caller: STAFF });
    expect(orderOf(id).cashCompletionAfterStatement).toMatchObject({
      orderId: id,
      previousMonthKey: "2026-08",
      completionMonthKey: "2026-09",
      statementId: "b1_2026-09_v001",
      statementPaidAtMs: SEP_1_0010_IST + 1000,
    });
    expect(h.docs.get("settlement_cash_completion_audit/b1_2026-09_" + id)).toMatchObject({
      orderId: id,
      previousMonthKey: "2026-08",
      completionMonthKey: "2026-09",
      pendingStatementVersion: true,
      resolvedAtMs: null,
    });
    expect(h.docs.get("branch_settlements/b1_2026-09_v001").netPayablePaise).toBe(4200);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(id), expect.anything());
  });

  it("keys late-completion audits by Firestore doc id when the order body has no id", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(Date, "now").mockReturnValue(SEP_1_0010_IST);
    const first = "ord_audit_doc_id_a";
    const second = "ord_audit_doc_id_b";
    for (const id of [first, second]) {
      seedCounter(id);
      const data = { ...orderOf(id) };
      delete data.id;
      delete data.orderId;
      h.docs.set(`orders/${id}`, data);
    }
    h.docs.set("branch_settlements/b1_2026-09_v001", {
      id: "b1_2026-09_v001",
      branchId: "b1",
      monthKey: "2026-09",
      version: 1,
      current: true,
      netPayablePaise: 4200,
    });
    await bumpOrderStatus({ orderId: first, status: "delivered", caller: STAFF });
    await bumpOrderStatus({ orderId: second, status: "delivered", caller: STAFF });
    const prefix = "settlement_cash_completion_audit/b1_2026-09_";
    const auditPaths = [...h.docs.keys()].filter((path) => path.startsWith(prefix));
    expect(auditPaths).toEqual([`${prefix}${first}`, `${prefix}${second}`]);
    expect(h.docs.get(`${prefix}${first}`)).toMatchObject({ orderId: first, completionMonthKey: "2026-09" });
    expect(h.docs.get(`${prefix}${second}`)).toMatchObject({ orderId: second, completionMonthKey: "2026-09" });
    expect(orderOf(first).cashCompletionAfterStatement.orderId).toBe(first);
    expect(orderOf(second).cashCompletionAfterStatement.orderId).toBe(second);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(first), expect.anything());
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(second), expect.anything());
  });

  it("records a durable pending correction when no statement exists yet (mid-flight generation)", async () => {
    vi.spyOn(Date, "now").mockReturnValue(SEP_1_0010_IST);
    const id = seedCounter("ord_counter_midflight");
    await bumpOrderStatus({ orderId: id, status: "delivered", caller: STAFF });
    // No statement was published, so there is no after-statement flag...
    expect(orderOf(id).cashCompletionAfterStatement).toBeUndefined();
    expect(h.docs.has(`settlement_cash_completion_audit/b1_2026-09_${id}`)).toBe(false);
    // ...but the versions doc now carries the pending correction a generation
    // already in flight must abort-and-rescan on (or clear if it counted it).
    expect(h.docs.get("settlement_versions/b1_2026-09")).toMatchObject({
      branchId: "b1",
      monthKey: "2026-09",
      pendingCorrections: {
        [id]: {
          orderId: id,
          tender: "cash",
          completedAtMs: SEP_1_0010_IST,
          monthKey: "2026-09",
          previousMonthKey: "2026-08",
        },
      },
    });
  });

  it("keeps earlier pending corrections for the month when a second hand-over lands", async () => {
    vi.spyOn(Date, "now").mockReturnValue(SEP_1_0010_IST);
    const first = seedCounter("ord_pending_first");
    const second = seedCounter("ord_pending_second");
    await bumpOrderStatus({ orderId: first, status: "delivered", caller: STAFF });
    await bumpOrderStatus({ orderId: second, status: "delivered", caller: STAFF });
    const pending = h.docs.get("settlement_versions/b1_2026-09").pendingCorrections;
    expect(Object.keys(pending).sort()).toEqual([first, second]);
  });

  it("records a COD pending correction on OTP hand-over with no statement yet", async () => {
    vi.spyOn(Date, "now").mockReturnValue(SEP_1_0010_IST);
    const id = seedCod("ord_cod_midflight");
    const result = await verifyDeliveryOtp({ orderId: id, otp: deriveDeliveryOtp(id), caller: STAFF });
    expect(result.success).toBe(true);
    expect(orderOf(id).cashCompletionAfterStatement).toBeUndefined();
    expect(h.docs.get("settlement_versions/b1_2026-09").pendingCorrections).toMatchObject({
      [id]: { orderId: id, tender: "cash", completedAtMs: SEP_1_0010_IST, monthKey: "2026-09" },
    });
  });

  it("builds counter-UPI pending corrections keyed by the till-entry month", async () => {
    const order = {
      id: "ignored_doc_id_loses",
      branchId: "b1",
      customerId: "cust_walkin",
      paymentMethod: "upi",
      paymentStatus: "completed",
      payment: { method: "upi", status: "completed" },
      counterUpiCollectedPaise: 10900,
      settlementEffectiveAtMs: AUG_31_2350_IST,
    };
    const fakeTx = { get: async (reference: any) => reference.get() };
    const pending = await counterUpiCompletionPendingCorrectionInTx(fakeTx, order, SEP_1_0010_IST, "ord_upi_midflight");
    expect(pending).not.toBeNull();
    expect(pending!.ref.path).toBe("settlement_versions/b1_2026-08");
    expect(pending!.data).toMatchObject({
      branchId: "b1",
      monthKey: "2026-08",
      pendingCorrections: {
        ord_upi_midflight: {
          orderId: "ord_upi_midflight",
          tender: "counter_upi",
          completedAtMs: SEP_1_0010_IST,
          settlementMonthKey: "2026-08",
          handedOverMonthKey: "2026-09",
        },
      },
    });
    // A repeated hand-over never re-records a pending correction.
    const repeated = await counterUpiCompletionPendingCorrectionInTx(
      fakeTx,
      { ...order, counterUpiCompletedAtMs: SEP_1_0010_IST },
      SEP_2_0010_IST,
      "ord_upi_midflight"
    );
    expect(repeated).toBeNull();
    const cashRepeated = await cashCompletionPendingCorrectionInTx(
      fakeTx,
      { branchId: "b1", cashCompletedAtMs: SEP_1_0010_IST },
      SEP_2_0010_IST,
      "ord_x"
    );
    expect(cashRepeated).toBeNull();
  });
});
