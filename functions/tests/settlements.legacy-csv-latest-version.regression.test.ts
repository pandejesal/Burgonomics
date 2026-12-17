import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * P2 regressions:
 * 1. `settlementCsvRow` threw on a legacy statement missing `generatedAtMs` /
 *    `notes` (both fields `asStatement` accepts on a minimal doc), failing
 *    the whole CSV export. Both now default safely in both places.
 * 2. `cashCompletionAfterStatementInTx` probed hard-coded v001; it must read
 *    `latestVersion` from `settlement_versions` and probe the current statement.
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

import { SETTLEMENT_CSV_HEADERS, settlementCsv, settlementCsvRow } from "../src/modules/settlements/settlementMath";
import { asStatement } from "../src/modules/settlements/settlementService";
import { cashCompletionAfterStatementInTx } from "../src/modules/settlements/cashCompletion";
import { counterUpiCompletionAfterStatementInTx } from "../src/modules/settlements/counterUpiCompletion";

const SEP_1_0010_IST = Date.UTC(2026, 7, 31, 18, 40, 0); // 2026-09-01 00:10 IST
const fakeTx = { get: async (reference: any) => reference.get() };
const order = () => ({ branchId: "b1", settlementEffectiveAtMs: Date.UTC(2026, 7, 31, 18, 20, 0) });
/** Paid counter-UPI walk-in: the shape `isPaidCounterUpiOrder` accepts. */
const counterUpiOrder = () => ({
  branchId: "b1",
  customerId: "cust_walkin",
  paymentMethod: "upi",
  paymentStatus: "completed",
  payment: { method: "upi", status: "completed" },
  // 2026-09-01 00:09 IST: till entry and hand-over are the SAME settlement
  // month, so exactly one candidate month is probed (counter UPI never moves
  // the month key).
  settlementEffectiveAtMs: Date.UTC(2026, 7, 31, 18, 39, 0),
});

beforeEach(() => h.reset());

describe("legacy statement CSV defaults", () => {
  const legacy: any = {
    id: "b1_2026-09_v001", branchId: "b1", branchName: "B1", monthKey: "2026-09", version: 1,
    onlineCollectedPaise: 0, onlineRefundedPaise: 0, onlineNetPaise: 0, onlineOrders: 0,
    courierFeePaise: 0, brandCommissionPaise: 0, brandCommissionGstPaise: 0, platformFeePaise: 0,
    deliverySubsidyPaise: 0, cashCollectedPaise: 0, cashOrders: 0, netPayablePaise: 0,
    outstandingPaise: 0, paidStatus: "unpaid",
    // generatedAtMs and notes deliberately absent (minimal legacy doc)
  };

  it("settlementCsvRow does not throw and blanks Generated At / Note", () => {
    let row: string[] = [];
    expect(() => { row = settlementCsvRow(legacy).split(","); }).not.toThrow();
    expect(row[SETTLEMENT_CSV_HEADERS.indexOf("Generated At")]).toBe('""');
    expect(row[SETTLEMENT_CSV_HEADERS.indexOf("Note")]).toBe('""');
    expect(() => settlementCsv([legacy])).not.toThrow();
  });

  it("asStatement defaults generatedAtMs/notes on a minimal doc, and its CSV row is safe", () => {
    const statement = asStatement({ id: legacy.id, branchId: "b1", monthKey: "2026-09" });
    expect(statement).not.toBeNull();
    expect(statement!.generatedAtMs).toBe(0);
    expect(statement!.notes).toEqual([]);
    expect(() => settlementCsvRow(statement!)).not.toThrow();
    expect(settlementCsvRow(statement!).split(",")[SETTLEMENT_CSV_HEADERS.indexOf("Generated At")]).toBe('""');
  });

  it("keeps real generatedAtMs/notes when present", () => {
    const statement = asStatement({ ...legacy, generatedAtMs: SEP_1_0010_IST, notes: ["hello"] });
    expect(statement!.generatedAtMs).toBe(SEP_1_0010_IST);
    expect(statement!.notes).toEqual(["hello"]);
    const row = settlementCsvRow(statement!).split(",");
    expect(row[SETTLEMENT_CSV_HEADERS.indexOf("Generated At")]).toBe(`"${new Date(SEP_1_0010_IST).toISOString()}"`);
    expect(row[SETTLEMENT_CSV_HEADERS.indexOf("Note")]).toBe('"hello"');
  });
});

describe("cash completion after-statement probes the current version", () => {
  it("reads latestVersion from settlement_versions and flags against it", async () => {
    h.docs.set("settlement_versions/b1_2026-09", { latestVersion: 3 });
    h.docs.set("branch_settlements/b1_2026-09_v001", { id: "b1_2026-09_v001", paidAtMs: 111 });
    h.docs.set("branch_settlements/b1_2026-09_v003", { id: "b1_2026-09_v003", paidAtMs: 333 });
    const flag = await cashCompletionAfterStatementInTx(fakeTx, order(), SEP_1_0010_IST, "ord_1");
    expect(flag?.statementId).toBe("b1_2026-09_v003");
    expect(flag?.statementPaidAtMs).toBe(333);
  });

  it("falls back to v001 when no settlement_versions doc exists", async () => {
    h.docs.set("branch_settlements/b1_2026-09_v001", { id: "b1_2026-09_v001", paidAtMs: 111 });
    const flag = await cashCompletionAfterStatementInTx(fakeTx, order(), SEP_1_0010_IST, "ord_1");
    expect(flag?.statementId).toBe("b1_2026-09_v001");
  });

  it("returns null when the current version doc is missing (does not resurrect v001)", async () => {
    h.docs.set("settlement_versions/b1_2026-09", { latestVersion: 3 });
    h.docs.set("branch_settlements/b1_2026-09_v001", { id: "b1_2026-09_v001", paidAtMs: 111 });
    expect(await cashCompletionAfterStatementInTx(fakeTx, order(), SEP_1_0010_IST, "ord_1")).toBeNull();
  });
});

/**
 * W4-R5-F2: `counterUpiCompletionAfterStatementInTx` hard-coded v001, so a
 * regenerated month flagged against a superseded draft (and reported the wrong
 * paid state). It must mirror the cash twin and probe the CURRENT version.
 */
describe("counter-UPI completion after-statement probes the current version", () => {
  it("reads latestVersion (2) and flags the paid v002, not the v001 draft", async () => {
    h.docs.set("settlement_versions/b1_2026-09", { latestVersion: 2 });
    // v001 is history: still unpaid, and it must NOT be the probed statement.
    h.docs.set("branch_settlements/b1_2026-09_v001", { id: "b1_2026-09_v001", paidAtMs: 111 });
    h.docs.set("branch_settlements/b1_2026-09_v002", { id: "b1_2026-09_v002", paidAtMs: 222 });

    const flag = await counterUpiCompletionAfterStatementInTx(
      fakeTx,
      counterUpiOrder(),
      SEP_1_0010_IST,
      "ord_upi_1"
    );

    expect(flag?.statementId).toBe("b1_2026-09_v002");
    expect(flag?.statementPaidAtMs).toBe(222);
    expect(flag?.settlementMonthKey).toBe("2026-09");
  });

  it("falls back to v001 when no settlement_versions doc exists", async () => {
    h.docs.set("branch_settlements/b1_2026-09_v001", { id: "b1_2026-09_v001", paidAtMs: 111 });

    const flag = await counterUpiCompletionAfterStatementInTx(
      fakeTx,
      counterUpiOrder(),
      SEP_1_0010_IST,
      "ord_upi_1"
    );

    expect(flag?.statementId).toBe("b1_2026-09_v001");
    expect(flag?.statementPaidAtMs).toBe(111);
  });

  it("returns null when the current version doc is missing (does not resurrect v001)", async () => {
    h.docs.set("settlement_versions/b1_2026-09", { latestVersion: 2 });
    h.docs.set("branch_settlements/b1_2026-09_v001", { id: "b1_2026-09_v001", paidAtMs: 111 });

    expect(
      await counterUpiCompletionAfterStatementInTx(fakeTx, counterUpiOrder(), SEP_1_0010_IST, "ord_upi_1")
    ).toBeNull();
  });
});
