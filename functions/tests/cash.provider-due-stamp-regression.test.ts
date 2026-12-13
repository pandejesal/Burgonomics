import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Regression: provider COD settlement due-amount handling.
 * 1) cashEvidence must never coerce booleans/arrays/blank strings into money
 *    (Number(true)===1, Number([])===0) — corrupt fields are ambiguous.
 * 2) A provider completion whose due came from the pricing fallback must
 *    stamp `cashDuePaise` on the completed order (counter-lane parity), and
 *    the after-statement flag must reach the patch even without `tx.set`.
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
import { resolveCashAmount } from "../src/modules/settlements/cashEvidence";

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

describe("cashEvidence amount coercion (regression)", () => {
  it("never reads a boolean grandTotal as money", () => {
    expect(resolveCashAmount({ pricing: { grandTotal: true } })).toMatchObject({
      paise: null,
      ambiguous: true,
    });
  });

  it("never reads an array grandTotal as a zero-due bill", () => {
    expect(resolveCashAmount({ pricing: { grandTotal: [] } })).toMatchObject({
      paise: null,
      ambiguous: true,
    });
  });

  it("never reads a blank-string stamp as a legitimate zero", () => {
    expect(
      resolveCashAmount({ cashCollectedPaise: " ", pricing: { grandTotal: 109 } })
    ).toMatchObject({ paise: 10900, source: "pricing_rupees" });
  });

  it("still reads a genuine numeric-string amount", () => {
    expect(resolveCashAmount({ pricing: { grandTotal: "109" } })).toMatchObject({
      paise: 10900,
      source: "pricing_rupees",
    });
  });
});

describe("provider-delivered COD due stamp (regression)", () => {
  it("stamps cashDuePaise when the due came from the pricing fallback", async () => {
    const order = cashOrder({ cashDuePaise: undefined, pricing: { grandTotal: 109 } });
    const result = await h.db.runTransaction((tx: any) =>
      applyProviderDeliveredCashSettlementInTx(tx, order, "ord_reg_1", COMPLETED_AT)
    );
    expect(result.applied).toBe(true);
    expect(result.patch.cashCollectedPaise).toBe(10900);
    expect(result.patch.cashDuePaise).toBe(10900);
  });

  it("keeps the after-statement flag on the patch even when tx.set is absent", async () => {
    h.docs.set("branch_settlements/b1_2026-09_v001", {
      branchId: "b1", monthKey: "2026-09", version: 1, current: true, paidAtMs: COMPLETED_AT + 5,
    });
    const txWithoutSet: any = { get: async (reference: any) => reference.get() };
    const result = await applyProviderDeliveredCashSettlementInTx(txWithoutSet, cashOrder(), "ord_reg_2", COMPLETED_AT);
    expect(result.applied).toBe(true);
    expect(result.patch.cashCompletionAfterStatement).toMatchObject({
      orderId: "ord_reg_2",
      completionMonthKey: "2026-09",
      statementId: "b1_2026-09_v001",
    });
  });
});
