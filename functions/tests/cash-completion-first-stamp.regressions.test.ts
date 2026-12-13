import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Regression: cashCompletionAfterStatementInTx must honour the same
 * first-completion/instant contract as the pending-correction lane, and an
 * empty doc-id argument must fall back to body ids instead of minting a
 * flag keyed by "" (one shared `branch_month_` audit doc for every order).
 */
const h = vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  const docs = new Map<string, any>();
  const copy = (value: any) => (value === undefined ? undefined : structuredClone(value));
  const ref = (collection: string, id: string) => ({
    id,
    path: `${collection}/${id}`,
    get: async () => ({
      exists: docs.has(`${collection}/${id}`),
      id,
      data: () => copy(docs.get(`${collection}/${id}`)),
      ref: ref(collection, id),
    }),
  });
  const db: any = { collection: (name: string) => ({ doc: (id: string) => ref(name, id) }) };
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

import {
  cashCompletionAfterStatementInTx,
  cashCompletionAuditRef,
  cashCompletionPendingCorrectionInTx,
} from "../src/modules/settlements/cashCompletion";

const SEP_1_0010_IST = Date.UTC(2026, 7, 31, 18, 40, 0);
const SEP_2_0010_IST = Date.UTC(2026, 8, 1, 18, 40, 0);
const fakeTx = { get: async (reference: any) => reference.get() };

function order(extra: Record<string, any> = {}) {
  return { branchId: "b1", settlementEffectiveAtMs: Date.UTC(2026, 7, 31, 18, 20, 0), ...extra };
}

beforeEach(() => {
  h.reset();
  h.docs.set("branch_settlements/b1_2026-09_v001", {
    id: "b1_2026-09_v001", branchId: "b1", monthKey: "2026-09", version: 1, current: true,
  });
});

describe("cash completion after-statement first-stamp regressions", () => {
  it("still flags a genuine first completion after the statement", async () => {
    const flag = await cashCompletionAfterStatementInTx(fakeTx, order(), SEP_1_0010_IST, "ord_first");
    expect(flag).toMatchObject({ orderId: "ord_first", completionMonthKey: "2026-09" });
    expect(cashCompletionAuditRef(flag!).path).toBe("settlement_cash_completion_audit/b1_2026-09_ord_first");
  });

  it("returns null for a repeated completion instead of minting a later-month flag", async () => {
    const done = order({ cashCompletedAtMs: SEP_1_0010_IST });
    expect(await cashCompletionAfterStatementInTx(fakeTx, done, SEP_2_0010_IST, "ord_first")).toBeNull();
    const legacyCollected = order({ cashCollectedPaise: 10900 });
    expect(await cashCompletionAfterStatementInTx(fakeTx, legacyCollected, SEP_1_0010_IST, "ord_first")).toBeNull();
  });

  it("returns null for a non-instant completedAtMs", async () => {
    expect(await cashCompletionAfterStatementInTx(fakeTx, order(), SEP_1_0010_IST + 0.5, "ord_first")).toBeNull();
    expect(await cashCompletionAfterStatementInTx(fakeTx, order(), NaN, "ord_first")).toBeNull();
  });

  it("falls back to body ids when the doc-id argument is empty/blank", async () => {
    const flag = await cashCompletionAfterStatementInTx(fakeTx, order({ id: "ord_body" }), SEP_1_0010_IST, "  ");
    expect(flag?.orderId).toBe("ord_body");
    const pending = await cashCompletionPendingCorrectionInTx(fakeTx, order({ orderId: "ord_body2" }), SEP_1_0010_IST, "");
    expect(pending?.orderId).toBe("ord_body2");
  });

  it("returns null when no order id exists anywhere (no shared empty audit doc)", async () => {
    expect(await cashCompletionAfterStatementInTx(fakeTx, order(), SEP_1_0010_IST, "")).toBeNull();
    expect(await cashCompletionAfterStatementInTx(fakeTx, order({ id: " ", orderId: "" }), SEP_1_0010_IST, undefined)).toBeNull();
    expect(await cashCompletionPendingCorrectionInTx(fakeTx, order(), SEP_1_0010_IST, "")).toBeNull();
  });
});
