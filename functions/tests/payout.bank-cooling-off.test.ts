import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 24-hour bank-account-change cooling-off on automated RazorpayX payouts.
 *
 * Covers:
 *  - Recent `bankUpdatedAt` refuses before Contact / Fund Account / payout HTTP
 *    calls and before any payout claim row is written, mapped to HTTP 409 +
 *    `BANK_CHANGE_COOLING_OFF` by `payoutErrorResponse` (used by POST /settlements/payout).
 *  - Timestamp (`toMillis`), `{ seconds }`, `{ _seconds }`, numeric and Date forms.
 *  - In-transaction re-check catches a bank edit committed between pre-check and claim.
 *  - 25h-old change and legacy docs with NO `bankUpdatedAt` are NOT blocked.
 *  - `writeBranchBankDetails` stamps/clears fundAccountId only on an actual change;
 *    an identical re-save preserves `bankUpdatedAt`, `fundAccountId` and actor stamp.
 */

const { savedDocs, mockDb } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};

  const applyWrites = (path: string, data: any, merge: boolean) => {
    const base = merge && savedDocs[path] ? { ...savedDocs[path] } : {};
    for (const [key, value] of Object.entries(data || {})) {
      if (value && typeof value === "object" && (value as any).__delete === true) {
        delete base[key];
      } else {
        base[key] = value;
      }
    }
    savedDocs[path] = base;
  };

  const docRef = (col: string, id: string): any => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: async () => ({
        id,
        exists: Object.prototype.hasOwnProperty.call(savedDocs, path),
        data: () => savedDocs[path],
      }),
      set: async (data: any, opts?: any) => applyWrites(path, data, !!opts?.merge),
      update: async (data: any) => applyWrites(path, data, true),
      create: async (data: any) => {
        if (Object.prototype.hasOwnProperty.call(savedDocs, path)) {
          throw new Error(`ALREADY_EXISTS: ${path}`);
        }
        applyWrites(path, data, false);
      },
    };
  };

  const makeQuery = (col: string, filters: any[] = [], max = Infinity): any => ({
    where: (field: string, op: string, value: any) =>
      makeQuery(col, [...filters, { field, op, value }], max),
    orderBy: () => makeQuery(col, filters, max),
    limit: (n: number) => makeQuery(col, filters, n),
    startAfter: () => makeQuery(col, filters, max),
    get: async () => {
      const paths = Object.keys(savedDocs)
        .filter((path) => path.startsWith(`${col}/`))
        .filter((path) =>
          filters.every(({ field, op, value }) => {
            const actual = (savedDocs[path] || {})[field];
            if (op === "==") return actual === value;
            if (op === ">=") return actual >= value;
            if (op === "<") return actual < value;
            if (op === "in") return Array.isArray(value) && value.includes(actual);
            return false;
          })
        )
        .slice(0, max === Infinity ? undefined : max);
      const docs = paths.map((path) => ({
        id: path.slice(col.length + 1),
        ref: docRef(col, path.slice(col.length + 1)),
        data: () => savedDocs[path],
        exists: true,
      }));
      return { empty: docs.length === 0, docs, size: docs.length };
    },
  });

  const mockDb: any = {
    collection: (col: string) => ({
      ...makeQuery(col),
      add: async (data: any) => {
        const id = `auto_${Object.keys(savedDocs).length + 1}`;
        applyWrites(`${col}/${id}`, data, false);
        return { id };
      },
      doc: (id?: string) => docRef(col, id as string),
    }),
    runTransaction: async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
        create: (ref: any, data: any) => ref.create(data),
        update: (ref: any, data: any) => ref.update(data),
      }),
  };

  return { savedDocs, mockDb };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => ({ __inc: n }),
    delete: () => ({ __delete: true }),
    arrayUnion: (item: any) => [item],
  };
  const FieldPath = { documentId: () => "__name__" };
  const firestoreFn: any = vi.fn(() => mockDb);
  firestoreFn.FieldValue = FieldValue;
  firestoreFn.FieldPath = FieldPath;
  const authFn: any = vi.fn(() => ({}));
  authFn.FieldValue = FieldValue;
  return {
    default: {
      firestore: firestoreFn,
      auth: authFn,
      messaging: vi.fn(() => ({})),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
      credential: { cert: vi.fn() },
    },
    firestore: firestoreFn,
    FieldValue,
    FieldPath,
    auth: authFn,
    messaging: vi.fn(() => ({})),
    initializeApp: vi.fn(),
    apps: [{ name: "mock" }],
    credential: { cert: vi.fn() },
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

import { config } from "../src/config/env";
import {
  initiateSettlementPayout,
  payoutErrorResponse,
  PAYOUT_BANK_CHANGE_COOLING_OFF_MS,
} from "../src/modules/payouts/payoutService";
import { writeBranchBankDetails } from "../src/modules/branches/branchSecrets";
import type {
  RazorpayXRequest,
  RazorpayXTransport,
} from "../src/modules/payouts/payoutClient";
import {
  SETTLEMENT_PAYMENTS,
  SETTLEMENT_STATEMENTS,
  SETTLEMENT_VERSIONS,
} from "../src/modules/settlements/settlementService";
import { settlementMonthBounds } from "../src/modules/settlements/settlementMath";

const OWNER = { uid: "u_owner", role: "brand_owner", email: "owner@burgonomics.in" };
const BRANCH = "br_cool";
const MONTH = "2026-11";
const NOW = Date.UTC(2026, 11, 15, 12, 0, 0);
const HOUR_MS = 60 * 60 * 1000;
const BANK = {
  beneficiaryName: "Surat Franchise LLP",
  accountNumber: "123456789012",
  ifsc: "HDFC0001234",
};

function enablePayoutsConfig() {
  config.razorpayX.enabled = true;
  config.razorpayX.schedulerEnabled = false;
  config.razorpayX.keyId = "rzp_live_payouts_key";
  config.razorpayX.keySecret = "payouts_secret_value";
  config.razorpayX.webhookSecret = "payouts_webhook_secret_only";
  config.razorpayX.accountNumber = "2323230041626905";
}

function seedStatement(): string {
  const id = `${BRANCH}_${MONTH}_v001`;
  const bounds = settlementMonthBounds(MONTH);
  savedDocs[`${SETTLEMENT_STATEMENTS}/${id}`] = {
    id,
    branchId: BRANCH,
    branchName: "Burgonomics - Surat",
    monthKey: MONTH,
    monthStartMs: bounds.startMs,
    monthEndMs: bounds.endMs,
    monthClosed: true,
    version: 1,
    currency: "INR",
    netPayablePaise: 150000,
    priorSettledNetPaise: 0,
    outstandingPaise: 150000,
    paidStatus: "unpaid",
    paidAtMs: null,
    paymentReference: null,
    payments: [],
    ledgerSchema: 1,
    current: true,
    complete: true,
    ordersTruncated: false,
    unresolvedTruncated: false,
    unresolvedCaptures: 0,
    refundEvidenceMissingOrders: 0,
    cashAmountAmbiguousOrders: 0,
  };
  savedDocs[`${SETTLEMENT_VERSIONS}/${BRANCH}_${MONTH}`] = {
    branchId: BRANCH,
    monthKey: MONTH,
    latestVersion: 1,
  };
  return id;
}

function seedBankSecrets(extra: Record<string, any>) {
  savedDocs[`branch_secrets/${BRANCH}`] = {
    ...BANK,
    bankUpdatedByUid: OWNER.uid,
    ...extra,
  };
}

function createFakeTransport(): {
  transport: RazorpayXTransport;
  calls: RazorpayXRequest[];
} {
  const calls: RazorpayXRequest[] = [];
  let seq = 0;
  const transport: RazorpayXTransport = async (req) => {
    calls.push(req);
    seq += 1;
    if (req.method === "POST" && req.path === "/v1/contacts") {
      return {
        statusCode: 200,
        bodyText: JSON.stringify({ id: `cont_${seq}`, entity: "contact" }),
      };
    }
    if (req.method === "POST" && req.path === "/v1/fund_accounts") {
      return {
        statusCode: 200,
        bodyText: JSON.stringify({ id: `fa_${seq}`, entity: "fund_account" }),
      };
    }
    if (req.method === "POST" && req.path === "/v1/payouts") {
      const parsed = JSON.parse(req.body || "{}");
      return {
        statusCode: 200,
        bodyText: JSON.stringify({
          id: `pout_${seq}`,
          entity: "payout",
          amount: parsed.amount,
          currency: "INR",
          status: "processing",
          reference_id: parsed.reference_id,
        }),
      };
    }
    return { statusCode: 404, bodyText: JSON.stringify({ error: { description: "Not found" } }) };
  };
  return { transport, calls };
}

function payoutRecordDocs(): Record<string, any>[] {
  return Object.keys(savedDocs)
    .filter(
      (key) =>
        key.startsWith(`${SETTLEMENT_PAYMENTS}/payout_`) &&
        savedDocs[key]?.recordType === "payout"
    )
    .map((key) => savedDocs[key]);
}

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  enablePayoutsConfig();
});

describe("PAYOUT_BANK_CHANGE_COOLING_OFF_MS", () => {
  it("is exactly 24 hours", () => {
    expect(PAYOUT_BANK_CHANGE_COOLING_OFF_MS).toBe(24 * 60 * 60 * 1000);
  });
});

describe("initiateSettlementPayout bank-change cooling-off", () => {
  const timestampShapes: Array<[string, (ms: number) => unknown]> = [
    ["Firestore Timestamp-like", (ms) => ({ toMillis: () => ms })],
    ["{ seconds }", (ms) => ({ seconds: Math.floor(ms / 1000) })],
    ["{ _seconds }", (ms) => ({ _seconds: Math.floor(ms / 1000) })],
    ["numeric epoch ms", (ms) => ms],
    ["Date", (ms) => new Date(ms)],
  ];

  for (const [label, wrap] of timestampShapes) {
    it(`blocks when bankUpdatedAt was 1 hour ago (${label}) with ZERO RazorpayX calls and NO payout ledger row`, async () => {
      const statementId = seedStatement();
      const updatedAtMs = NOW - 1 * HOUR_MS;
      seedBankSecrets({ bankUpdatedAt: wrap(updatedAtMs) });
      const { transport, calls } = createFakeTransport();

      const err = await initiateSettlementPayout({
        statementId,
        caller: OWNER,
        transport,
        db: mockDb,
        now: NOW,
      }).catch((e) => e);

      expect(err).toMatchObject({
        code: "BANK_CHANGE_COOLING_OFF",
        statusCode: 409,
      });
      expect(err.message).toMatch(/Payout blocked for 24 hours after bank account change/);
      expect(err.message).toMatch(/23\.0 h remaining/);
      expect(calls).toHaveLength(0);
      expect(payoutRecordDocs()).toHaveLength(0);
      expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_${MONTH}`]).toBeUndefined();

      // POST /settlements/payout in src/index.ts delegates to payoutErrorResponse.
      const mapped = payoutErrorResponse(err);
      expect(mapped.status).toBe(409);
      expect(mapped.body.code).toBe("BANK_CHANGE_COOLING_OFF");
      expect(mapped.body.error).toContain("Payout blocked for 24 hours");
    });
  }

  it("re-checks cooling-off inside the claim transaction if a bank edit lands after pre-check", async () => {
    const statementId = seedStatement();
    seedBankSecrets({
      bankUpdatedAt: NOW - 25 * HOUR_MS,
      fundAccountId: "fa_existing",
      razorpayxContactId: "cont_existing",
      bankUpdatedAtSyncedMs: NOW - 25 * HOUR_MS,
      lastSyncedBankUpdatedAtMs: NOW - 25 * HOUR_MS,
    });
    const { transport, calls } = createFakeTransport();

    const racingDb = {
      ...mockDb,
      runTransaction: async (fn: any) => {
        // A bank edit commits after the pre-check / fund-account step, before claim.
        savedDocs[`branch_secrets/${BRANCH}`] = {
          ...savedDocs[`branch_secrets/${BRANCH}`],
          bankUpdatedAt: NOW - 5 * 60 * 1000,
        };
        return mockDb.runTransaction(fn);
      },
    };

    await expect(
      initiateSettlementPayout({
        statementId,
        caller: OWNER,
        transport,
        db: racingDb,
        now: NOW,
      })
    ).rejects.toMatchObject({ code: "BANK_CHANGE_COOLING_OFF", statusCode: 409 });

    expect(calls.filter((c) => c.path === "/v1/payouts")).toHaveLength(0);
    expect(payoutRecordDocs()).toHaveLength(0);
  });

  it("allows payout when bankUpdatedAt was 25 hours ago", async () => {
    const statementId = seedStatement();
    seedBankSecrets({ bankUpdatedAt: NOW - 25 * HOUR_MS });
    const { transport, calls } = createFakeTransport();

    const result = await initiateSettlementPayout({
      statementId,
      caller: OWNER,
      transport,
      db: mockDb,
      now: NOW,
    });

    expect(result.reused).toBe(false);
    expect(result.payout.razorpayPayoutId).toBeTruthy();
    expect(calls.filter((c) => c.path === "/v1/payouts")).toHaveLength(1);
    expect(payoutRecordDocs()).toHaveLength(1);
  });

  it("allows payout on a legacy branch_secrets doc with NO bankUpdatedAt", async () => {
    const statementId = seedStatement();
    seedBankSecrets({ bankUpdatedAt: undefined });
    delete savedDocs[`branch_secrets/${BRANCH}`].bankUpdatedAt;
    const { transport, calls } = createFakeTransport();

    const result = await initiateSettlementPayout({
      statementId,
      caller: OWNER,
      transport,
      db: mockDb,
      now: NOW,
    });

    expect(result.payout.razorpayPayoutId).toBeTruthy();
    expect(calls.filter((c) => c.path === "/v1/payouts")).toHaveLength(1);
  });
});

describe("writeBranchBankDetails change detection", () => {
  const input = {
    beneficiaryName: "Surat Franchise LLP",
    accountNumber: "123456789012",
    ifsc: "HDFC0001234",
  };

  it("stamps bankUpdatedAt and bankUpdatedByUid on first save (with normalized IFSC)", async () => {
    await writeBranchBankDetails(
      BRANCH,
      { ...input, ifsc: "  hdfc0001234  ", accountNumber: " 123456789012 " },
      OWNER.uid
    );
    const stored = savedDocs[`branch_secrets/${BRANCH}`];
    expect(stored).toMatchObject({
      beneficiaryName: input.beneficiaryName,
      accountNumber: input.accountNumber,
      ifsc: input.ifsc,
      bankUpdatedAt: "MOCK_TIMESTAMP",
      bankUpdatedByUid: OWNER.uid,
    });
    expect("fundAccountId" in stored).toBe(false);
  });

  it("preserves bankUpdatedAt, fundAccountId and bankUpdatedByUid on an identical re-save", async () => {
    const originalStamp = { toMillis: () => NOW - 2 * HOUR_MS };
    savedDocs[`branch_secrets/${BRANCH}`] = {
      ...input,
      fundAccountId: "fa_keep_me",
      bankUpdatedAt: originalStamp,
      bankUpdatedByUid: "u_original_actor",
      petpoojaStoreId: "PP_42",
    };

    await writeBranchBankDetails(
      BRANCH,
      { ...input, ifsc: "hdfc0001234" },
      "u_different_actor"
    );

    const stored = savedDocs[`branch_secrets/${BRANCH}`];
    expect(stored.bankUpdatedAt).toBe(originalStamp);
    expect(stored.fundAccountId).toBe("fa_keep_me");
    expect(stored.bankUpdatedByUid).toBe("u_original_actor");
    expect(stored.petpoojaStoreId).toBe("PP_42");
  });

  it("refreshes bankUpdatedAt and deletes fundAccountId when accountNumber, IFSC or beneficiary changes", async () => {
    savedDocs[`branch_secrets/${BRANCH}`] = {
      ...input,
      fundAccountId: "fa_old_1",
      bankUpdatedAt: NOW - 2 * HOUR_MS,
      bankUpdatedByUid: OWNER.uid,
    };

    await writeBranchBankDetails(
      BRANCH,
      { ...input, accountNumber: "999999999999" },
      "u_actor_2"
    );
    let stored = savedDocs[`branch_secrets/${BRANCH}`];
    expect(stored.accountNumber).toBe("999999999999");
    expect(stored.bankUpdatedAt).toBe("MOCK_TIMESTAMP");
    expect(stored.bankUpdatedByUid).toBe("u_actor_2");
    expect("fundAccountId" in stored).toBe(false);

    // Simulate a fund account being created, then an IFSC change clears it too.
    stored.fundAccountId = "fa_new_2";
    stored.bankUpdatedAt = NOW - 25 * HOUR_MS;
    await writeBranchBankDetails(BRANCH, { ...input, ifsc: "ICIC0009999", accountNumber: "999999999999" }, OWNER.uid);
    stored = savedDocs[`branch_secrets/${BRANCH}`];
    expect(stored.bankUpdatedAt).toBe("MOCK_TIMESTAMP");
    expect("fundAccountId" in stored).toBe(false);

    stored.fundAccountId = "fa_new_3";
    stored.bankUpdatedAt = NOW - 25 * HOUR_MS;
    await writeBranchBankDetails(
      BRANCH,
      { beneficiaryName: "New Beneficiary Pvt Ltd", accountNumber: "999999999999", ifsc: "ICIC0009999" },
      OWNER.uid
    );
    stored = savedDocs[`branch_secrets/${BRANCH}`];
    expect(stored.bankUpdatedAt).toBe("MOCK_TIMESTAMP");
    expect("fundAccountId" in stored).toBe(false);
  });
});
