import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Provider DELIVERED (Borzo/Shadowfax/Porter/Petpooja) completing a COD cash
 * order must run the same cash hand-over settlement as the OTP lane, or the
 * sale is omitted from an already-generated month statement forever.
 */
const h = vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  process.env.OTP_HMAC_SECRET = "hermetic_provider_cash_secret";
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
  });
  const db: any = {
    collection: (name: string) => ({ doc: (id: string) => ref(name, id) }),
    runTransaction: async (callback: (tx: any) => Promise<any>) => {
      const pending: Array<() => void> = [];
      const result = await callback({
        get: async (reference: any) => reference.get(),
        set: (reference: any, data: any, options?: { merge?: boolean }) =>
          pending.push(() => apply(reference.path, data, options?.merge)),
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

import { applyProviderDeliveredCashSettlementInTx } from "../src/modules/orders/settlements/providerDeliveredCash";
import { settlementMonthKeyOf } from "../src/modules/settlements/settlementMath";

const COMPLETED_AT = Date.UTC(2026, 8, 15, 10, 0, 0); // Sep 2026

function cashOrder(extra: Record<string, any> = {}) {
  return {
    branchId: "b1",
    paymentChannel: "cash",
    paymentMethod: "cod",
    paymentStatus: "pending",
    payment: { method: "cod", status: "pending" },
    cashDuePaise: 10900,
    settlementEffectiveAtMs: Date.UTC(2026, 7, 31, 18, 20, 0),
    ...extra,
  };
}

beforeEach(() => h.reset());

describe("provider-delivered COD cash settlement helper", () => {
  it("stamps collection + flags/audits a completion after the month statement exists", async () => {
    h.docs.set("branch_settlements/b1_2026-09_v001", {
      branchId: "b1", monthKey: "2026-09", version: 1, current: true, paidAtMs: COMPLETED_AT + 5, netPayablePaise: 4200,
    });
    const result = await h.db.runTransaction((tx: any) =>
      applyProviderDeliveredCashSettlementInTx(tx, cashOrder(), "ord_pd_1", COMPLETED_AT)
    );
    expect(result.applied).toBe(true);
    expect(result.patch).toMatchObject({
      cashCollectedPaise: 10900,
      cashCollectedAtMs: COMPLETED_AT,
      cashCompletedAtMs: COMPLETED_AT,
      settlementEffectiveAtMs: COMPLETED_AT,
      paymentStatus: "paid",
    });
    expect(result.patch.receiptEvidence).toMatchObject({ kind: "cash", paise: 10900, by: "server" });
    expect(result.patch.cashCompletionAfterStatement).toMatchObject({
      orderId: "ord_pd_1", completionMonthKey: "2026-09", statementId: "b1_2026-09_v001",
    });
    expect(h.docs.get("settlement_cash_completion_audit/b1_2026-09_ord_pd_1")).toMatchObject({
      orderId: "ord_pd_1", pendingStatementVersion: true, resolvedAtMs: null,
    });
    expect(h.docs.get("settlement_versions/b1_2026-09").pendingCorrections).toMatchObject({
      ord_pd_1: { orderId: "ord_pd_1", tender: "cash", completedAtMs: COMPLETED_AT },
    });
    expect(h.docs.get("branch_settlements/b1_2026-09_v001").netPayablePaise).toBe(4200);
  });

  it("records only the pending correction when no statement exists yet", async () => {
    const result = await h.db.runTransaction((tx: any) =>
      applyProviderDeliveredCashSettlementInTx(tx, cashOrder(), "ord_pd_2", COMPLETED_AT)
    );
    expect(result.applied).toBe(true);
    expect(result.statementFlag).toBeNull();
    expect(result.patch.cashCompletionAfterStatement).toBeUndefined();
    expect(h.docs.has("settlement_cash_completion_audit/b1_2026-09_ord_pd_2")).toBe(false);
    expect(h.docs.get("settlement_versions/b1_2026-09").pendingCorrections).toMatchObject({
      ord_pd_2: { tender: "cash", completedAtMs: COMPLETED_AT, monthKey: "2026-09" },
    });
  });

  it("is first-completion gated: a repeated provider DELIVERED writes nothing new", async () => {
    const done = cashOrder({ cashCollectedPaise: 10900, cashCompletedAtMs: COMPLETED_AT, settlementEffectiveAtMs: COMPLETED_AT });
    const result = await h.db.runTransaction((tx: any) =>
      applyProviderDeliveredCashSettlementInTx(tx, done, "ord_pd_3", COMPLETED_AT + 86_400_000)
    );
    expect(result.applied).toBe(false);
    expect(result.patch).toEqual({});
    expect(h.docs.size).toBe(0);
  });

  it("leaves non-cash orders untouched", async () => {
    const online = cashOrder({ paymentChannel: "razorpay", payment: { method: "upi", status: "completed", capturedAmountPaise: 10900 } });
    const result = await h.db.runTransaction((tx: any) =>
      applyProviderDeliveredCashSettlementInTx(tx, online, "ord_pd_4", COMPLETED_AT)
    );
    expect(result.applied).toBe(false);
    expect(h.docs.size).toBe(0);
  });

  it("falls back to the server-priced bill when cashDuePaise is unstamped", async () => {
    const order = cashOrder({ cashDuePaise: undefined, pricing: { grandTotal: 109 } });
    const result = await h.db.runTransaction((tx: any) =>
      applyProviderDeliveredCashSettlementInTx(tx, order, "ord_pd_5", COMPLETED_AT)
    );
    expect(result.patch.cashCollectedPaise).toBe(10900);
    expect(settlementMonthKeyOf(result.patch.settlementEffectiveAtMs)).toBe("2026-09");
  });
});
