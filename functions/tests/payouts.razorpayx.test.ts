import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * RazorpayX automated franchise payouts suite (hermetic, fake transport + in-memory Firestore).
 *
 * Covers:
 *  - Fail-closed env configuration (disabled by default, missing credentials refused)
 *  - Contact + Fund Account creation, persistence to branch_secrets, re-creation on IFSC/account change
 *  - Claim-then-pay ordering (payout record created in tx BEFORE HTTP POST)
 *  - Pays outstandingPaise, NEVER netPayablePaise
 *  - Double-pay prevention on replay and on uncertain outcomes (5xx / 409 / timeout)
 *  - Definite 4xx rejection releases claim for retry; reconciliation probe resolves uncertain by ID without a new idempotency key
 *  - Refusal on stale version, incomplete statement, pending regeneration, and non-terminal refund requests
 *  - Negative outstandingPaise surfaced for manual recovery, never auto-debited
 *  - Beneficiary snapshot persisted on payout record
 *  - Webhook signature verification with separate secret (valid, invalid, wrong payments secret, empty secret) + processed/failed/reversed transitions
 *  - Scheduled worker disabled by default
 *  - Route & scheduler wiring in index.ts and markSettlementPaid still working
 */

const { savedDocs, txLog, mockDb } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const txLog: string[] = [];

  const applyWrites = (path: string, data: any, merge: boolean) => {
    const base = merge && savedDocs[path] ? { ...savedDocs[path] } : {};
    for (const [key, value] of Object.entries(data || {})) {
      if (value && typeof value === "object" && (value as any).__delete === true) {
        delete base[key];
      } else if (value && typeof value === "object" && typeof (value as any).__inc === "number") {
        base[key] = (Number(base[key]) || 0) + (value as any).__inc;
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
      create: async (data: any) => {
        if (Object.prototype.hasOwnProperty.call(savedDocs, path)) {
          const err: any = new Error("ALREADY_EXISTS");
          err.code = "already-exists";
          throw err;
        }
        applyWrites(path, data, false);
      },
      update: async (data: any) => applyWrites(path, data, true),
    };
  };

  const toMillis = (value: any): number => {
    if (value === null || value === undefined) return NaN;
    if (typeof value === "number") return value;
    if (typeof value?.toMillis === "function") return Number(value.toMillis());
    return Number(new Date(value));
  };

  const matches = (path: string, filters: any[]) => {
    const data = savedDocs[path] || {};
    return filters.every(({ field, op, value }) => {
      const actual = field.split(".").reduce((node: any, key: string) => node?.[key], data);
      if (op === "==") return actual === value;
      if (op === ">=") return toMillis(actual) >= toMillis(value);
      if (op === "<") return toMillis(actual) < toMillis(value);
      if (op === "in") return Array.isArray(value) && value.includes(actual);
      return false;
    });
  };

  const makeQuery = (col: string, filters: any[] = [], max = Infinity, after?: string): any => {
    const self: any = {
      where: (field: string, op: string, value: any) =>
        makeQuery(col, [...filters, { field, op, value }], max, after),
      orderBy: () => self,
      limit: (n: number) => makeQuery(col, filters, n, after),
      startAfter: (docOrId: any) =>
        makeQuery(
          col,
          filters,
          max,
          typeof docOrId === "string" ? docOrId : String(docOrId?.id ?? "")
        ),
      get: async () => {
        let paths = Object.keys(savedDocs)
          .filter((path) => path.startsWith(`${col}/`))
          .filter((path) => matches(path, filters))
          .sort();
        if (after) {
          paths = paths.filter((path) => path.slice(col.length + 1) > after);
        }
        const docs = paths.slice(0, max === Infinity ? undefined : max).map((path) => {
          const id = path.slice(col.length + 1);
          return { id, ref: docRef(col, id), data: () => savedDocs[path], exists: true };
        });
        return { empty: docs.length === 0, docs, size: docs.length };
      },
    };
    return self;
  };

  const mockDb: any = {
    collection: (col: string) => ({
      ...makeQuery(col),
      add: async (data: any) => {
        const id = `auto_${Object.keys(savedDocs).length}`;
        applyWrites(`${col}/${id}`, data, false);
        return { id };
      },
      doc: (id?: string) => docRef(col, id as string),
    }),
    runTransaction: async (fn: any) => {
      txLog.push("tx_begin");
      const res = await fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
        create: (ref: any, data: any) => ref.create(data),
        update: (ref: any, data: any) => ref.update(data),
      });
      txLog.push("tx_commit");
      return res;
    },
  };

  return { savedDocs, txLog, mockDb };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => ({ __inc: n }),
    delete: () => ({ __delete: true }),
    arrayUnion: (item: any) => [item],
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

import { config, assertPayoutsConfigured } from "../src/config/env";
import { classifyPayoutFailure, type RazorpayXRequest, type RazorpayXTransport } from "../src/modules/payouts/payoutClient";
import { ensureBranchFundAccount } from "../src/modules/payouts/fundAccounts";
import {
  initiateSettlementPayout,
  probeSettlementPayout,
  releaseStaleSettlementPayoutClaim,
  reconcileUncertainPayouts,
  getPayoutStatus,
  payoutErrorResponse,
  runScheduledPayoutsWorker,
  settlePayoutRecord,
  PayoutError,
} from "../src/modules/payouts/payoutService";
import { handleRazorpayXPayoutWebhook } from "../src/modules/payouts/payoutWebhook";
import {
  markSettlementPaid,
  resolveSettlementReferenceConflict,
  settlementReferenceConflictDocId,
  SETTLEMENT_PAYMENT_REFERENCES,
  SETTLEMENT_PAYMENTS,
  SETTLEMENT_STATEMENTS,
  SETTLEMENT_VERSIONS,
} from "../src/modules/settlements/settlementService";
import { settlementMonthBounds } from "../src/modules/settlements/settlementMath";

const OWNER = { uid: "u_owner", role: "brand_owner", email: "owner@burgonomics.in" };
const BRANCH_OWNER = { uid: "u_br", role: "branch_owner", branchIds: ["br_surat"] };
const BRANCH = "br_surat";
const MONTH = "2026-11";
const NOV = settlementMonthBounds(MONTH);

function enablePayoutsConfig(overrides: Partial<typeof config.razorpayX> = {}) {
  config.razorpayX.enabled = true;
  config.razorpayX.schedulerEnabled = false;
  config.razorpayX.keyId = "rzp_live_payouts_key";
  config.razorpayX.keySecret = "payouts_secret_value";
  config.razorpayX.webhookSecret = "payouts_webhook_secret_only";
  config.razorpayX.accountNumber = "2323230041626905";
  Object.assign(config.razorpayX, overrides);
}

function seedStatement(overrides: Record<string, any> = {}) {
  const id = overrides.id ?? `${BRANCH}_${MONTH}_v001`;
  const version = overrides.version ?? 1;
  savedDocs[`${SETTLEMENT_STATEMENTS}/${id}`] = {
    id,
    branchId: BRANCH,
    branchName: "Burgonomics - Surat",
    monthKey: MONTH,
    monthStartMs: NOV.startMs,
    monthEndMs: NOV.endMs,
    monthClosed: true,
    version,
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
    ...overrides,
  };
  savedDocs[`${SETTLEMENT_VERSIONS}/${BRANCH}_${MONTH}`] = {
    branchId: BRANCH,
    monthKey: MONTH,
    latestVersion: overrides.latestVersion ?? version,
  };
  return id;
}

function seedBankSecrets(overrides: Record<string, any> = {}) {
  savedDocs[`branch_secrets/${BRANCH}`] = {
    beneficiaryName: "Surat Franchise LLP",
    accountNumber: "123456789012",
    ifsc: "HDFC0001234",
    bankUpdatedAt: 1700000000000,
    bankUpdatedByUid: OWNER.uid,
    ...overrides,
  };
}

function createFakeTransport(
  handler?: (req: RazorpayXRequest, calls: RazorpayXRequest[]) => Promise<{ statusCode: number; bodyText: string }>
): { transport: RazorpayXTransport; calls: RazorpayXRequest[] } {
  const calls: RazorpayXRequest[] = [];
  let seq = 0;
  const transport: RazorpayXTransport = async (req) => {
    calls.push(req);
    if (handler) {
      return await handler(req, calls);
    }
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
          utr: null,
        }),
      };
    }
    if (req.method === "GET" && req.path.startsWith("/v1/payouts/")) {
      const id = req.path.split("/").pop() || "pout_1";
      return {
        statusCode: 200,
        bodyText: JSON.stringify({
          id,
          entity: "payout",
          status: "processed",
          utr: "UTR99887766",
        }),
      };
    }
    return { statusCode: 404, bodyText: JSON.stringify({ error: { description: "Not found" } }) };
  };
  return { transport, calls };
}

function makeMockRes() {
  const res: any = {
    statusCode: 0,
    body: null as any,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(data: any) {
      this.body = data;
      return this;
    },
  };
  return res;
}

function signPayoutWebhook(body: string): string {
  return createHmac("sha256", config.razorpayX.webhookSecret).update(body).digest("hex");
}

async function deliverPayoutWebhook(
  eventId: string,
  event: string,
  entity: Record<string, any>
) {
  const body = JSON.stringify({
    id: eventId,
    event,
    payload: { payout: { entity } },
  });
  const res = makeMockRes();
  await handleRazorpayXPayoutWebhook(
    {
      headers: {
        "x-razorpay-signature": signPayoutWebhook(body),
        "x-razorpay-event-id": eventId,
      },
      rawBody: Buffer.from(body),
      body: JSON.parse(body),
    } as any,
    res
  );
  return res;
}

/** Injects a racing write at the start of each Firestore transaction in `fn`. */
async function withTxHook<T>(hook: () => void, fn: () => Promise<T>): Promise<T> {
  const original = mockDb.runTransaction;
  mockDb.runTransaction = async (callback: any) =>
    original(async (tx: any) => {
      hook();
      return await callback(tx);
    });
  try {
    return await fn();
  } finally {
    mockDb.runTransaction = original;
  }
}

function payoutDocIds(): string[] {
  return Object.keys(savedDocs).filter((path) =>
    path.startsWith(`${SETTLEMENT_PAYMENTS}/payout_`)
  );
}

describe("RazorpayX franchise payouts", () => {
  const savedConfig = { ...config.razorpayX };

  beforeEach(() => {
    for (const k of Object.keys(savedDocs)) delete savedDocs[k];
    txLog.length = 0;
    Object.assign(config.razorpayX, savedConfig);
    config.razorpay.webhookSecret = "payments_webhook_secret";
  });

  afterEach(() => {
    Object.assign(config.razorpayX, savedConfig);
  });

  it("refuses to run unconfigured and defaults to disabled", async () => {
    expect(config.razorpayX.enabled).toBe(false);
    expect(config.razorpayX.schedulerEnabled).toBe(false);
    expect(() => assertPayoutsConfigured()).toThrow(/PAYOUTS_DISABLED/);

    config.razorpayX.enabled = true;
    config.razorpayX.keyId = "";
    config.razorpayX.keySecret = "";
    config.razorpayX.webhookSecret = "";
    config.razorpayX.accountNumber = "";
    expect(() => assertPayoutsConfigured()).toThrow(/RAZORPAYX_KEY_ID.*RAZORPAYX_KEY_SECRET.*RAZORPAYX_WEBHOOK_SECRET.*RAZORPAYX_ACCOUNT_NUMBER/);

    seedStatement();
    seedBankSecrets();
    const { transport, calls } = createFakeTransport();
    await expect(
      initiateSettlementPayout({
        statementId: `${BRANCH}_${MONTH}_v001`,
        caller: OWNER,
        transport,
      })
    ).rejects.toThrow(/missing RazorpayX payout config/);
    expect(calls.length).toBe(0);
  });

  it("creates contact & fund account in branch_secrets, reuses unchanged, and re-creates on IFSC or account change", async () => {
    enablePayoutsConfig();
    seedBankSecrets();
    const { transport, calls } = createFakeTransport();
    const { createRazorpayXPayoutClient } = await import("../src/modules/payouts/payoutClient");
    const client = createRazorpayXPayoutClient({ transport });

    // 1. Initial creation persists fundAccountId & contactId back to branch_secrets
    const first = await ensureBranchFundAccount({ branchId: BRANCH, client, now: 1000 });
    expect(first.created).toBe(true);
    expect(first.fundAccountId).toBe("fa_2");
    expect(savedDocs[`branch_secrets/${BRANCH}`].fundAccountId).toBe("fa_2");
    expect(savedDocs[`branch_secrets/${BRANCH}`].razorpayxContactId).toBe("cont_1");
    expect(calls.map((c) => c.path)).toEqual(["/v1/contacts", "/v1/fund_accounts"]);

    // 2. Unchanged bank details reuse existing fundAccountId with 0 HTTP calls
    const second = await ensureBranchFundAccount({ branchId: BRANCH, client, now: 2000 });
    expect(second.created).toBe(false);
    expect(second.fundAccountId).toBe("fa_2");
    expect(calls.length).toBe(2);

    // 3. Changing IFSC re-creates the fund account (reusing the contact)
    savedDocs[`branch_secrets/${BRANCH}`].ifsc = "ICIC0009999";
    const third = await ensureBranchFundAccount({ branchId: BRANCH, client, now: 3000 });
    expect(third.created).toBe(true);
    expect(third.recreatedReason).toBe("bank_changed");
    expect(third.fundAccountId).toBe("fa_3");
    expect(savedDocs[`branch_secrets/${BRANCH}`].fundAccountId).toBe("fa_3");
    expect(calls.length).toBe(3);

    // 4. Changing accountNumber re-creates the fund account again
    savedDocs[`branch_secrets/${BRANCH}`].accountNumber = "999888777666";
    const fourth = await ensureBranchFundAccount({ branchId: BRANCH, client, now: 4000 });
    expect(fourth.created).toBe(true);
    expect(fourth.recreatedReason).toBe("bank_changed");
    expect(fourth.fundAccountId).toBe("fa_4");
    expect(calls.length).toBe(4);
  });

  it("enforces claim-then-pay ordering: payout record is committed BEFORE POST /v1/payouts and snapshots beneficiary", async () => {
    enablePayoutsConfig();
    const stmtId = seedStatement({ netPayablePaise: 150000, outstandingPaise: 150000 });
    seedBankSecrets();

    let recordAtPostTime: any = null;
    let ledgerAtPostTime: any = null;
    const { transport, calls } = createFakeTransport(async (req) => {
      if (req.path === "/v1/contacts") {
        return { statusCode: 200, bodyText: JSON.stringify({ id: "cont_1" }) };
      }
      if (req.path === "/v1/fund_accounts") {
        return { statusCode: 200, bodyText: JSON.stringify({ id: "fa_1" }) };
      }
      if (req.path === "/v1/payouts") {
        const parsed = JSON.parse(req.body || "{}");
        recordAtPostTime = { ...savedDocs[`${SETTLEMENT_PAYMENTS}/${parsed.reference_id}`] };
        ledgerAtPostTime = { ...savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_${MONTH}`] };
        return {
          statusCode: 200,
          bodyText: JSON.stringify({
            id: "pout_claim_1",
            status: "processing",
            amount: parsed.amount,
            reference_id: parsed.reference_id,
          }),
        };
      }
      return { statusCode: 404, bodyText: "{}" };
    });

    const res = await initiateSettlementPayout({
      statementId: stmtId,
      caller: OWNER,
      transport,
      now: 1733100000000,
    });

    // Record existed with status "claimed" BEFORE POST /v1/payouts fired.
    expect(recordAtPostTime).toBeTruthy();
    expect(recordAtPostTime.status).toBe("claimed");
    expect(recordAtPostTime.amountPaise).toBe(150000);
    expect(ledgerAtPostTime.activePayoutId).toBe(recordAtPostTime.id);
    expect(ledgerAtPostTime.activePayoutStatus).toBe("claimed");

    // Idempotency header was sent on POST /v1/payouts
    const payoutCall = calls.find((c) => c.method === "POST" && c.path === "/v1/payouts");
    expect(payoutCall?.headers["X-Payout-Idempotency"]).toBe(recordAtPostTime.idempotencyKey);

    // Beneficiary snapshot persisted (masked, never raw account number)
    expect(res.payout.status).toBe("processing");
    expect(res.payout.beneficiary).toEqual({
      beneficiaryName: "Surat Franchise LLP",
      ifsc: "HDFC0001234",
      accountNumberMasked: "********9012",
      accountNumberLast4: "9012",
      fundAccountId: "fa_1",
      contactId: "cont_1",
      bankUpdatedAtMs: 1700000000000,
    });
    expect((res.payout.beneficiary as any).accountNumber).toBeUndefined();

    // Canonical 730-day retention stamp on the payout audit writer's payload.
    const payoutAudits = Object.entries(savedDocs).filter(
      ([path, data]) => path.startsWith("admin_audit_logs/") && (data as any)?.action === "payout_initiated"
    );
    expect(payoutAudits).toHaveLength(1);
    const payoutAuditRow: any = (payoutAudits[0] as any)[1];
    expect(payoutAuditRow.expiresAt).toBeInstanceOf(Date);
    const retentionMs = 730 * 24 * 60 * 60 * 1000;
    expect(payoutAuditRow.expiresAt.getTime()).toBeGreaterThan(Date.now() + retentionMs - 60_000);
    expect(payoutAuditRow.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + retentionMs);

    // Concurrent replay while a payout is still in "claimed" status (before POST /v1/payouts finishes)
    const stmtId2 = seedStatement({
      id: `${BRANCH}_2026-10_v001`,
      monthKey: "2026-10",
      netPayablePaise: 60000,
      outstandingPaise: 60000,
    });
    let replayErrDuringClaim: any = null;
    const { transport: concTransport, calls: concCalls } = createFakeTransport();
    const concRes = await initiateSettlementPayout({
      statementId: stmtId2,
      caller: OWNER,
      transport: concTransport,
      now: 1733100001000,
      onAfterClaim: async () => {
        try {
          await initiateSettlementPayout({
            statementId: stmtId2,
            caller: OWNER,
            transport: concTransport,
            now: 1733100002000,
          });
        } catch (err) {
          replayErrDuringClaim = err;
        }
      },
    });
    expect(replayErrDuringClaim).toMatchObject({ code: "PAYOUT_IN_PROGRESS", statusCode: 409 });
    expect(concCalls.filter((c) => c.path === "/v1/payouts").length).toBe(1);
    expect(concRes.payout.status).toBe("processing");
  });

  it("pays outstandingPaise rather than netPayablePaise after a partial payment", async () => {
    enablePayoutsConfig();
    // Net payable 200,000 paise; 120,000 already paid via markSettlementPaid -> 80,000 outstanding.
    const stmtId = seedStatement({
      netPayablePaise: 200000,
      priorSettledNetPaise: 120000,
      outstandingPaise: 80000,
    });
    savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_${MONTH}`] = {
      branchId: BRANCH,
      monthKey: MONTH,
      settledNetPaise: 120000,
      payments: [{ paidAtMs: 1733000000000, reference: "PARTIAL_1", settledNetPaise: 120000 }],
    };
    seedBankSecrets();

    const { transport, calls } = createFakeTransport();
    const res = await initiateSettlementPayout({
      statementId: stmtId,
      caller: OWNER,
      transport,
    });

    expect(res.payout.amountPaise).toBe(80000);
    const payoutReq = calls.find((c) => c.path === "/v1/payouts");
    expect(JSON.parse(payoutReq!.body!).amount).toBe(80000);
  });

  it("prevents double-pay on replay while in-flight and on uncertain outcome, and resolves via probe without a new idempotency key", async () => {
    enablePayoutsConfig();
    const stmtId = seedStatement({ netPayablePaise: 100000, outstandingPaise: 100000 });
    seedBankSecrets({ fundAccountId: "fa_existing", razorpayxContactId: "cont_existing" });

    // 1. Simulate a 502 uncertain gateway failure on POST /v1/payouts
    const { transport: failTransport, calls: failCalls } = createFakeTransport(async (req) => {
      if (req.path === "/v1/payouts") {
        return { statusCode: 502, bodyText: "Bad Gateway" };
      }
      return { statusCode: 200, bodyText: "{}" };
    });

    await expect(
      initiateSettlementPayout({
        statementId: stmtId,
        caller: OWNER,
        transport: failTransport,
      })
    ).rejects.toMatchObject({ code: "PAYOUT_OUTCOME_UNCERTAIN", statusCode: 503 });

    const ledger = savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_${MONTH}`];
    expect(ledger.activePayoutStatus).toBe("uncertain");
    const payoutId = ledger.activePayoutId;
    const originalIdempotencyKey = savedDocs[`${SETTLEMENT_PAYMENTS}/${payoutId}`].idempotencyKey;
    expect(failCalls.filter((c) => c.path === "/v1/payouts").length).toBe(1);

    // 2. Replaying initiateSettlementPayout MUST refuse and make ZERO POST calls (no double pay, no new key)
    const { transport: replayTransport, calls: replayCalls } = createFakeTransport();
    await expect(
      initiateSettlementPayout({
        statementId: stmtId,
        caller: OWNER,
        transport: replayTransport,
      })
    ).rejects.toMatchObject({ code: "PAYOUT_RECONCILIATION_REQUIRED", statusCode: 409 });
    expect(replayCalls.length).toBe(0);
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_${MONTH}`].payoutAttemptCount).toBe(1);

    // 3. Also test HTTP 409 classification is uncertain (must not release claim)
    expect(classifyPayoutFailure({ statusCode: 409 })).toMatchObject({
      definiteNotCreated: false,
      uncertain: true,
    });
    expect(classifyPayoutFailure({ statusCode: 400 })).toMatchObject({
      definiteNotCreated: true,
      uncertain: false,
    });
    expect(classifyPayoutFailure({ code: "ECONNREFUSED" })).toMatchObject({
      definiteNotCreated: true,
      uncertain: false,
    });

    // 4. Probe resolves when gateway payout id is recorded (e.g. from reference lookup or stored id)
    // First probe with reference_id lookup returning the created gateway payout as processed
    const { transport: probeTransport, calls: probeCalls } = createFakeTransport(async (req) => {
      if (req.method === "GET" && req.path.startsWith("/v1/payouts?")) {
        return {
          statusCode: 200,
          bodyText: JSON.stringify({
            items: [
              {
                id: "pout_found_by_ref",
                amount: 100000,
                status: "processed",
                utr: "UTR112233",
                reference_id: payoutId,
              },
            ],
          }),
        };
      }
      if (req.method === "GET" && req.path === "/v1/payouts/pout_found_by_ref") {
        return {
          statusCode: 200,
          bodyText: JSON.stringify({
            id: "pout_found_by_ref",
            amount: 100000,
            status: "processed",
            utr: "UTR112233",
          }),
        };
      }
      throw new Error(`Unexpected call ${req.method} ${req.path}`);
    });

    const probed = await probeSettlementPayout({
      payoutRecordId: payoutId,
      transport: probeTransport,
    });
    expect(probed.resolved).toBe(true);
    expect(probed.payout.status).toBe("processed");
    expect(probed.payout.idempotencyKey).toBe(originalIdempotencyKey);
    // Probe NEVER issues a POST
    expect(probeCalls.every((c) => c.method === "GET")).toBe(true);
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_${MONTH}`].settledNetPaise).toBe(100000);
    expect(savedDocs[`${SETTLEMENT_STATEMENTS}/${stmtId}`].paidStatus).toBe("paid");
    expect(savedDocs[`${SETTLEMENT_STATEMENTS}/${stmtId}`].outstandingPaise).toBe(0);

    // 5. Also verify direct probe by razorpayPayoutId when payout is in "processing"
    const stmtId2 = seedStatement({
      id: `${BRANCH}_2026-10_v001`,
      monthKey: "2026-10",
      netPayablePaise: 50000,
      outstandingPaise: 50000,
    });
    savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_2026-10`] = {
      branchId: BRANCH,
      monthKey: "2026-10",
      settledNetPaise: 0,
      activePayoutId: "payout_by_id_1",
      activePayoutStatus: "uncertain",
      payoutIds: ["payout_by_id_1"],
    };
    savedDocs[`${SETTLEMENT_PAYMENTS}/payout_by_id_1`] = {
      recordType: "payout",
      id: "payout_by_id_1",
      branchId: BRANCH,
      branchName: "Burgonomics - Surat",
      monthKey: "2026-10",
      statementId: stmtId2,
      statementVersion: 1,
      amountPaise: 50000,
      currency: "INR",
      mode: "IMPS",
      purpose: "payout",
      idempotencyKey: "pyx_fixed",
      attemptNumber: 1,
      status: "uncertain",
      razorpayPayoutId: "pout_direct_99",
      beneficiary: {
        beneficiaryName: "Surat Franchise LLP",
        ifsc: "HDFC0001234",
        accountNumberMasked: "********9012",
        accountNumberLast4: "9012",
        fundAccountId: "fa_existing",
        contactId: "cont_existing",
        bankUpdatedAtMs: null,
      },
    };
    const { transport: byIdTransport, calls: byIdCalls } = createFakeTransport(async (req) => {
      if (req.method === "GET" && req.path === "/v1/payouts/pout_direct_99") {
        return {
          statusCode: 200,
          bodyText: JSON.stringify({
            id: "pout_direct_99",
            amount: 50000,
            status: "processed",
            utr: "UTR_DIRECT_99",
          }),
        };
      }
      return { statusCode: 404, bodyText: "{}" };
    });
    const recSummary = await reconcileUncertainPayouts({ transport: byIdTransport });
    expect(recSummary).toEqual({
      scanned: 1,
      resolved: 1,
      stillPending: 0,
      failed: [],
      truncated: false,
    });
    expect(byIdCalls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /v1/payouts/pout_direct_99"]);
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/payout_by_id_1`].status).toBe("processed");
  });

  it("pages past the first 500 non-terminal records during reconciliation", async () => {
    // A single fixed limit(500) re-probed the same first 500 rows forever, so a
    // stuck payout beyond them could never resolve. The scan now pages by
    // document id.
    enablePayoutsConfig();
    for (let i = 0; i < 501; i += 1) {
      const id = `payout_page_${String(i).padStart(4, "0")}`;
      savedDocs[`${SETTLEMENT_PAYMENTS}/${id}`] = {
        id,
        recordType: "payout",
        statementId: `stmt_${i}`,
        branchId: BRANCH,
        monthKey: NOV.key,
        statementVersion: 1,
        amountPaise: 1000,
        currency: "INR",
        mode: "IMPS",
        purpose: "payout",
        idempotencyKey: `pyx_page_${i}`,
        attemptNumber: 1,
        status: "uncertain",
        razorpayPayoutId: `pout_page_${i}`,
        beneficiary: {},
        activePayoutId: id,
      };
    }
    const { transport } = createFakeTransport(async () => ({
      statusCode: 404,
      bodyText: "{}",
    }));
    const summary = await reconcileUncertainPayouts({ transport });
    expect(summary.scanned).toBe(501);
  });

  it("does not treat a month with EXACTLY the legacy scan cap of stamped orders as truncated", async () => {
    // The probe read `limit(500)` and treated a FULL page as truncation, so a
    // month with >=500 orders (a very ordinary month) blocked every payout
    // forever - even with zero refunds. limit+1 fixes the exact-cap false
    // positive.
    enablePayoutsConfig();
    seedBankSecrets({ fundAccountId: "fa_1", razorpayxContactId: "cont_1" });
    const statementId = seedStatement({ version: 21, latestVersion: 21, complete: true });
    for (let i = 0; i < 500; i += 1) {
      savedDocs[`orders/ord_cap_${i}`] = {
        id: `ord_cap_${i}`,
        branchId: BRANCH,
        createdAt: new Date(NOV.startMs + 60_000),
        settlementEffectiveAtMs: NOV.startMs + 60_000,
        status: { code: "COMPLETED" },
        paymentChannel: "razorpay",
        payment: { capturedAmountPaise: 1000 },
      };
    }
    const { transport } = createFakeTransport();
    let caught: any = null;
    try {
      await initiateSettlementPayout({ statementId, caller: OWNER, transport });
    } catch (err) {
      caught = err;
    }
    expect(caught?.code).not.toBe("PAYOUT_REFUND_NON_TERMINAL");
  });

  it("refuses stale or incomplete statements and non-terminal refund requests", async () => {
    enablePayoutsConfig();
    seedBankSecrets({ fundAccountId: "fa_1", razorpayxContactId: "cont_1" });
    const { transport, calls } = createFakeTransport();

    // 1. Stale statement (latestVersion > version)
    const staleId = seedStatement({ version: 1, latestVersion: 2 });
    await expect(
      initiateSettlementPayout({ statementId: staleId, caller: OWNER, transport })
    ).rejects.toMatchObject({ code: "PAYOUT_STATEMENT_STALE", statusCode: 409 });

    // 2. Incomplete statement
    const incompleteId = seedStatement({ version: 2, latestVersion: 2, complete: false });
    await expect(
      initiateSettlementPayout({ statementId: incompleteId, caller: OWNER, transport })
    ).rejects.toMatchObject({ code: "PAYOUT_STATEMENT_INCOMPLETE", statusCode: 409 });

    // 3. Non-terminal refund request for branch & month
    const validId = seedStatement({ version: 3, latestVersion: 3 });
    savedDocs["orders/ord_ref_1"] = {
      id: "ord_ref_1",
      branchId: BRANCH,
      settlementEffectiveAtMs: NOV.startMs + 60_000,
    };
    savedDocs["refunds/refund_cancel_ord_ref_1"] = {
      id: "refund_cancel_ord_ref_1",
      branchId: BRANCH,
      orderId: "ord_ref_1",
      status: "PENDING",
      createdAt: NOV.startMs + 60_000,
    };
    await expect(
      initiateSettlementPayout({ statementId: validId, caller: OWNER, transport })
    ).rejects.toMatchObject({ code: "PAYOUT_REFUND_NON_TERMINAL", statusCode: 409 });

    // Terminal refund in same month allows payout; non-terminal refund in DIFFERENT month also allows payout
    savedDocs["refunds/refund_cancel_ord_ref_1"].status = "COMPLETED";

    // In-month order with an active refund claim (autoRefund in flight) still blocks payout
    savedDocs["orders/ord_ref_1"].refundActiveClaim = { requestId: "req_1", claimedAt: NOV.startMs + 65_000 };
    await expect(
      initiateSettlementPayout({ statementId: validId, caller: OWNER, transport })
    ).rejects.toMatchObject({ code: "PAYOUT_REFUND_NON_TERMINAL", statusCode: 409 });
    delete savedDocs["orders/ord_ref_1"].refundActiveClaim;

    // Legacy un-stamped order (no settlementEffectiveAtMs) with an active refund
    // claim in the month must also block payout (completeness probe bypass).
    savedDocs["orders/ord_legacy_unstamped"] = {
      id: "ord_legacy_unstamped",
      branchId: BRANCH,
      createdAt: new Date(NOV.startMs + 60_000),
      paymentChannel: "razorpay",
      payment: { capturedAmountPaise: 50000 },
      refundActiveClaim: { requestId: "req_legacy", claimedAt: NOV.startMs + 65_000 },
    };
    await expect(
      initiateSettlementPayout({ statementId: validId, caller: OWNER, transport })
    ).rejects.toMatchObject({ code: "PAYOUT_REFUND_NON_TERMINAL", statusCode: 409 });
    delete savedDocs["orders/ord_legacy_unstamped"];

    // Job-keyed settlement correction with regenerationPending=true blocks payout
    savedDocs["settlement_corrections/refund-job-1"] = {
      branchId: BRANCH,
      monthKey: MONTH,
      regenerationPending: true,
    };
    await expect(
      initiateSettlementPayout({ statementId: validId, caller: OWNER, transport })
    ).rejects.toMatchObject({ code: "PAYOUT_CORRECTION_PENDING", statusCode: 409 });
    delete savedDocs["settlement_corrections/refund-job-1"];

    savedDocs["orders/ord_other_month"] = {
      id: "ord_other_month",
      branchId: BRANCH,
      settlementEffectiveAtMs: NOV.endMs + 60_000,
    };
    savedDocs["refunds/refund_cancel_ord_other_month"] = {
      id: "refund_cancel_ord_other_month",
      branchId: BRANCH,
      orderId: "ord_other_month",
      status: "PENDING",
      createdAt: NOV.endMs + 60_000,
    };
    const okRes = await initiateSettlementPayout({
      statementId: validId,
      caller: OWNER,
      transport,
    });
    expect(okRes.payout.status).toBe("processing");
    expect(calls.filter((c) => c.path === "/v1/payouts").length).toBe(1);
  });

  it("surfaces negative outstandingPaise for manual recovery without auto-debiting", async () => {
    enablePayoutsConfig();
    const negId = seedStatement({
      netPayablePaise: -45000,
      outstandingPaise: -45000,
      branchOwes: true,
    });
    seedBankSecrets({ fundAccountId: "fa_1", razorpayxContactId: "cont_1" });
    const { transport, calls } = createFakeTransport();

    await expect(
      initiateSettlementPayout({ statementId: negId, caller: OWNER, transport, now: 55555 })
    ).rejects.toMatchObject({ code: "PAYOUT_NEGATIVE_OUTSTANDING", statusCode: 409 });
    expect(calls.length).toBe(0);

    const status = await getPayoutStatus({ caller: OWNER, statementId: negId });
    expect(status.manualRecoveryRequired).toEqual({
      statementId: negId,
      branchId: BRANCH,
      monthKey: MONTH,
      outstandingPaise: -45000,
      amountOwedByBranchPaise: 45000,
      surfacedAtMs: 55555,
      reason: "negative_outstanding",
    });
  });

  it("answers a malformed monthKey with a typed 400, not a 500 (W9-R5-F4)", async () => {
    enablePayoutsConfig();
    seedStatement();
    seedBankSecrets({ fundAccountId: "fa_1", razorpayxContactId: "cont_1" });

    // `settlementMonthBounds` throws a PLAIN Error for `2026-13`. That used to
    // escape the service untyped and `payoutErrorResponse` mapped it to a 500,
    // so an operator typo on GET /settlements/payoutStatus looked like a server
    // fault. It is a QUERY error: 400 with a machine code.
    const err = await getPayoutStatus({
      caller: OWNER,
      branchId: BRANCH,
      monthKey: "2026-13",
    }).catch((e) => e);
    expect(err).toBeInstanceOf(PayoutError);
    expect(err.code).toBe("PAYOUT_QUERY_INVALID");
    expect(err.statusCode).toBe(400);
    expect(String(err.message)).toContain("monthKey");

    // The route's mapper is what the client actually sees.
    const mapped = payoutErrorResponse(err);
    expect(mapped.status).toBe(400);
    expect(mapped.body.code).toBe("PAYOUT_QUERY_INVALID");

    // A valid month is unchanged: 200 through the same service, with no
    // injected error and no Firestore failure.
    const ok = await getPayoutStatus({ caller: OWNER, branchId: BRANCH, monthKey: MONTH });
    expect(ok.branchId).toBe(BRANCH);
    expect(ok.monthKey).toBe(MONTH);
  });

  it("answers a malformed record id with a typed 400, not a 500", async () => {
    enablePayoutsConfig();
    seedStatement();
    seedBankSecrets({ fundAccountId: "fa_1", razorpayxContactId: "cont_1" });

    // A slash reaches `doc(...)`, where the Admin SDK throws an argument error
    // that the route mapped to a 500 for a caller mistake.
    for (const bad of ["a/b", "a b", "a".repeat(200), "a\u0000b"]) {
      const statusErr = await getPayoutStatus({ caller: OWNER, statementId: bad }).catch((e) => e);
      expect(statusErr).toBeInstanceOf(PayoutError);
      expect(statusErr.code).toBe("PAYOUT_ID_INVALID");
      expect(statusErr.statusCode).toBe(400);

      const releaseErr = await releaseStaleSettlementPayoutClaim({
        caller: OWNER,
        payoutId: bad,
        confirm: true,
      }).catch((e) => e);
      expect(releaseErr).toBeInstanceOf(PayoutError);
      expect(releaseErr.code).toBe("PAYOUT_ID_INVALID");
      expect(releaseErr.statusCode).toBe(400);
    }
  });

  it("verifies payout webhook signatures with its own secret and handles processed, failed, and reversed events", async () => {
    enablePayoutsConfig();
    const stmtId = seedStatement({ netPayablePaise: 90000, outstandingPaise: 90000 });
    seedBankSecrets({ fundAccountId: "fa_1", razorpayxContactId: "cont_1" });
    const { transport } = createFakeTransport();

    const initiated = await initiateSettlementPayout({
      statementId: stmtId,
      caller: OWNER,
      transport,
    });
    const payoutRecordId = initiated.payout.id;
    const gwPayoutId = initiated.payout.razorpayPayoutId!;

    const sign = (body: string, secret: string) =>
      createHmac("sha256", secret).update(body).digest("hex");

    // 1. Invalid signature -> 401
    const processedBody = JSON.stringify({
      id: "evt_proc_1",
      event: "payout.processed",
      payload: {
        payout: {
          entity: {
            id: gwPayoutId,
            amount: 90000,
            status: "processed",
            utr: "UTR_WEBHOOK_1",
            reference_id: payoutRecordId,
          },
        },
      },
    });
    const invalidRes = makeMockRes();
    await handleRazorpayXPayoutWebhook(
      {
        headers: {
          "x-razorpay-signature": sign(processedBody, config.razorpay.webhookSecret), // payments secret MUST NOT verify payouts webhook!
          "x-razorpay-event-id": "evt_proc_1",
        },
        rawBody: Buffer.from(processedBody),
        body: JSON.parse(processedBody),
      } as any,
      invalidRes
    );
    expect(invalidRes.statusCode).toBe(401);

    // 2. Empty payout webhook secret -> 401 fail closed
    const savedSecret = config.razorpayX.webhookSecret;
    config.razorpayX.webhookSecret = "";
    const emptySecretRes = makeMockRes();
    await handleRazorpayXPayoutWebhook(
      {
        headers: { "x-razorpay-signature": "anything", "x-razorpay-event-id": "evt_proc_1" },
        rawBody: Buffer.from(processedBody),
        body: JSON.parse(processedBody),
      } as any,
      emptySecretRes
    );
    expect(emptySecretRes.statusCode).toBe(401);
    config.razorpayX.webhookSecret = savedSecret;

    // 3. Valid signature for payout.processed -> settles record & statement
    const validRes = makeMockRes();
    await handleRazorpayXPayoutWebhook(
      {
        headers: {
          "x-razorpay-signature": sign(processedBody, config.razorpayX.webhookSecret),
          "x-razorpay-event-id": "evt_proc_1",
        },
        rawBody: Buffer.from(processedBody),
        body: JSON.parse(processedBody),
      } as any,
      validRes
    );
    expect(validRes.statusCode).toBe(200);
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${payoutRecordId}`].status).toBe("processed");
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_${MONTH}`].settledNetPaise).toBe(90000);
    expect(savedDocs[`${SETTLEMENT_STATEMENTS}/${stmtId}`].paidStatus).toBe("paid");

    // 4. payout.reversed after settlement -> reverses ledger & re-opens outstandingPaise
    const reversedBody = JSON.stringify({
      id: "evt_rev_1",
      event: "payout.reversed",
      payload: {
        payout: {
          entity: {
            id: gwPayoutId,
            amount: 90000,
            status: "reversed",
            reference_id: payoutRecordId,
            failure_reason: "Beneficiary bank rejected credit",
          },
        },
      },
    });
    const revRes = makeMockRes();
    await handleRazorpayXPayoutWebhook(
      {
        headers: {
          "x-razorpay-signature": sign(reversedBody, config.razorpayX.webhookSecret),
          "x-razorpay-event-id": "evt_rev_1",
        },
        rawBody: Buffer.from(reversedBody),
        body: JSON.parse(reversedBody),
      } as any,
      revRes
    );
    expect(revRes.statusCode).toBe(200);
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${payoutRecordId}`].status).toBe("reversed");
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_${MONTH}`].settledNetPaise).toBe(0);
    expect(savedDocs[`${SETTLEMENT_STATEMENTS}/${stmtId}`].paidStatus).toBe("unpaid");
    expect(savedDocs[`${SETTLEMENT_STATEMENTS}/${stmtId}`].outstandingPaise).toBe(90000);

    // 5. Re-initiating creates attempt 2, and payout.failed webhook marks it failed
    const attempt2 = await initiateSettlementPayout({
      statementId: stmtId,
      caller: OWNER,
      transport,
    });
    expect(attempt2.payout.attemptNumber).toBe(2);
    const failedBody = JSON.stringify({
      id: "evt_fail_2",
      event: "payout.failed",
      payload: {
        payout: {
          entity: {
            id: attempt2.payout.razorpayPayoutId,
            amount: 90000,
            status: "failed",
            reference_id: attempt2.payout.id,
            status_details: { description: "IMPS timeout" },
          },
        },
      },
    });
    const failRes = makeMockRes();
    await handleRazorpayXPayoutWebhook(
      {
        headers: {
          "x-razorpay-signature": sign(failedBody, config.razorpayX.webhookSecret),
          "x-razorpay-event-id": "evt_fail_2",
        },
        rawBody: Buffer.from(failedBody),
        body: JSON.parse(failedBody),
      } as any,
      failRes
    );
    expect(failRes.statusCode).toBe(200);
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${attempt2.payout.id}`].status).toBe("failed");
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_${MONTH}`].activePayoutId).toBeNull();
  });

  it("W34-R5-F1: accepts payout.updated and claims the late UTR on a terminal replay", async () => {
    enablePayoutsConfig();
    const stmtId = seedStatement({ netPayablePaise: 90000, outstandingPaise: 90000 });
    seedBankSecrets({ fundAccountId: "fa_1", razorpayxContactId: "cont_1" });
    const { transport } = createFakeTransport();

    const initiated = await initiateSettlementPayout({
      statementId: stmtId,
      caller: OWNER,
      transport,
    });
    const payoutRecordId = initiated.payout.id;
    const gwPayoutId = initiated.payout.razorpayPayoutId!;

    const sign = (body: string, secret: string) =>
      createHmac("sha256", secret).update(body).digest("hex");
    const deliver = async (eventId: string, event: string, entity: Record<string, any>) => {
      const body = JSON.stringify({
        id: eventId,
        event,
        payload: { payout: { entity } },
      });
      const res = makeMockRes();
      await handleRazorpayXPayoutWebhook(
        {
          headers: {
            "x-razorpay-signature": sign(body, config.razorpayX.webhookSecret),
            "x-razorpay-event-id": eventId,
          },
          rawBody: Buffer.from(body),
          body: JSON.parse(body),
        } as any,
        res
      );
      return res;
    };

    // The settling event carries no UTR: the gateway payout id is claimed.
    const settled = await deliver("evt_late_0", "payout.processed", {
      id: gwPayoutId,
      amount: 90000,
      status: "processed",
      utr: null,
      reference_id: payoutRecordId,
    });
    expect(settled.statusCode).toBe(200);
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${payoutRecordId}`].status).toBe("processed");
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${payoutRecordId}`].utr).toBeNull();
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_${MONTH}`].payments).toHaveLength(1);

    // payout.updated is now a HANDLED event, and its entity carries the real UTR.
    const late = await deliver("evt_late_1", "payout.updated", {
      id: gwPayoutId,
      amount: 90000,
      status: "processed",
      utr: "UTR_WEBHOOK_LATE",
      reference_id: payoutRecordId,
    });
    expect(late.statusCode).toBe(200);
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${payoutRecordId}`].utr).toBe("UTR_WEBHOOK_LATE");
    expect(savedDocs[`${SETTLEMENT_PAYMENT_REFERENCES}/UTR_WEBHOOK_LATE`]).toMatchObject({
      referenceKey: "UTR_WEBHOOK_LATE",
      branchId: BRANCH,
      monthKey: MONTH,
      payoutId: payoutRecordId,
    });
    // Still exactly one ledger credit, and no conflict was raised.
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_${MONTH}`].payments).toHaveLength(1);
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_${MONTH}`].payoutBlocked).toBeUndefined();
    expect(
      Object.keys(savedDocs).filter((p) =>
        p.startsWith("dev_error_snapshots/ops_settlement_reference_conflict_")
      )
    ).toHaveLength(0);

    // Another late delivery (new event id, same UTR) is an early no-op.
    const replay = await deliver("evt_late_2", "payout.updated", {
      id: gwPayoutId,
      amount: 90000,
      status: "processed",
      utr: "UTR_WEBHOOK_LATE",
      reference_id: payoutRecordId,
    });
    expect(replay.statusCode).toBe(200);
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_${MONTH}`].payments).toHaveLength(1);
    expect(
      Object.keys(savedDocs).filter((p) =>
        p.startsWith("dev_error_snapshots/ops_settlement_reference_conflict_")
      )
    ).toHaveLength(0);
  });

  it("W35-R5-F1: takes over an expired payout webhook claim after the TTL", async () => {
    enablePayoutsConfig();
    const stmtId = seedStatement({ netPayablePaise: 90000, outstandingPaise: 90000 });
    seedBankSecrets({ fundAccountId: "fa_1", razorpayxContactId: "cont_1" });
    const { transport } = createFakeTransport();
    const initiated = await initiateSettlementPayout({
      statementId: stmtId,
      caller: OWNER,
      transport,
    });
    const payoutRecordId = initiated.payout.id;
    const gwPayoutId = initiated.payout.razorpayPayoutId!;
    const eventId = "evt_takeover_expired";
    const auditPath = `payment_audits/aud_payout_evt_${eventId}`;
    const staleClaimedAt = Date.now() - 20 * 60 * 1000;
    savedDocs[auditPath] = {
      eventId,
      event: "payout.processed",
      claimedAt: staleClaimedAt,
      completedAt: null,
    };

    const res = await deliverPayoutWebhook(eventId, "payout.processed", {
      id: gwPayoutId,
      amount: 90000,
      status: "processed",
      utr: "UTR_TAKEOVER_OK",
      reference_id: payoutRecordId,
    });

    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({
      status: "ok",
      payoutRecordId,
      payoutStatus: "processed",
    });
    expect(savedDocs[auditPath].completedAt).toBe("MOCK_TIMESTAMP");
    expect(savedDocs[auditPath].claimedAt).toBeGreaterThan(staleClaimedAt);
    expect(savedDocs[auditPath].claimedAt).toBeGreaterThan(Date.now() - 60_000);
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${payoutRecordId}`].status).toBe("processed");
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_${MONTH}`].settledNetPaise).toBe(90000);
  });

  it("W35-R5-F1: an expired-claim takeover loser gets 500, never processes twice, and fails closed without transactions", async () => {
    enablePayoutsConfig();
    const stmtId = seedStatement({ netPayablePaise: 90000, outstandingPaise: 90000 });
    seedBankSecrets({ fundAccountId: "fa_1", razorpayxContactId: "cont_1" });
    const { transport } = createFakeTransport();
    const initiated = await initiateSettlementPayout({
      statementId: stmtId,
      caller: OWNER,
      transport,
    });
    const payoutRecordId = initiated.payout.id;
    const gwPayoutId = initiated.payout.razorpayPayoutId!;
    const staleClaimedAt = Date.now() - 20 * 60 * 1000;
    const eventId = "evt_takeover_race";
    const auditPath = `payment_audits/aud_payout_evt_${eventId}`;
    savedDocs[auditPath] = {
      eventId,
      event: "payout.processed",
      claimedAt: staleClaimedAt,
      completedAt: null,
    };
    const entity = {
      id: gwPayoutId,
      amount: 90000,
      status: "processed",
      utr: "UTR_TAKEOVER_RACE",
      reference_id: payoutRecordId,
    };

    let winnerClaimedAt = 0;
    await withTxHook(
      () => {
        // A concurrent redelivery won the takeover between our outside read
        // and our transaction: the fresh claim is what the tx re-read sees.
        winnerClaimedAt = Date.now();
        savedDocs[auditPath].claimedAt = winnerClaimedAt;
      },
      async () => {
        const res = await deliverPayoutWebhook(eventId, "payout.processed", entity);
        expect(res.statusCode).toBe(500);
        expect(res.body).toMatchObject({
          error: "Event is being processed — retry shortly",
        });
      }
    );

    expect(winnerClaimedAt).toBeGreaterThan(staleClaimedAt);
    expect(savedDocs[auditPath].claimedAt).toBe(winnerClaimedAt);
    expect(savedDocs[auditPath].completedAt).toBeNull();
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${payoutRecordId}`].status).toBe("processing");
    expect(
      Number(savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_${MONTH}`]?.settledNetPaise) || 0
    ).toBe(0);
    expect(savedDocs[`${SETTLEMENT_STATEMENTS}/${stmtId}`].paidStatus).toBe("unpaid");

    // Without transaction support the takeover cannot be compare-and-set:
    // fail closed (500 idempotency unavailable) instead of read-then-set.
    savedDocs[auditPath] = {
      eventId,
      event: "payout.processed",
      claimedAt: staleClaimedAt,
      completedAt: null,
    };
    const originalRunTransaction = mockDb.runTransaction;
    mockDb.runTransaction = undefined;
    try {
      const res = await deliverPayoutWebhook(eventId, "payout.processed", entity);
      expect(res.statusCode).toBe(500);
      expect(res.body).toMatchObject({ error: "Idempotency check unavailable" });
    } finally {
      mockDb.runTransaction = originalRunTransaction;
    }
    expect(savedDocs[auditPath].claimedAt).toBe(staleClaimedAt);
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${payoutRecordId}`].status).toBe("processing");
    expect(
      Number(savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_${MONTH}`]?.settledNetPaise) || 0
    ).toBe(0);
  });

  it("W35-R5-F1: a completed payout webhook claim still answers already_processed", async () => {
    enablePayoutsConfig();
    const stmtId = seedStatement({ netPayablePaise: 90000, outstandingPaise: 90000 });
    seedBankSecrets({ fundAccountId: "fa_1", razorpayxContactId: "cont_1" });
    const { transport } = createFakeTransport();
    const initiated = await initiateSettlementPayout({
      statementId: stmtId,
      caller: OWNER,
      transport,
    });
    const payoutRecordId = initiated.payout.id;
    const eventId = "evt_completed_claim";
    const auditPath = `payment_audits/aud_payout_evt_${eventId}`;
    savedDocs[auditPath] = {
      eventId,
      event: "payout.processed",
      claimedAt: Date.now() - 60_000,
      completedAt: 12345,
    };

    const res = await deliverPayoutWebhook(eventId, "payout.processed", {
      id: initiated.payout.razorpayPayoutId,
      amount: 90000,
      status: "processed",
      utr: "UTR_SHOULD_NOT_PROCESS",
      reference_id: payoutRecordId,
    });

    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ status: "already_processed" });
    expect(savedDocs[auditPath].completedAt).toBe(12345);
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${payoutRecordId}`].status).toBe("processing");
    expect(
      Number(savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_${MONTH}`]?.settledNetPaise) || 0
    ).toBe(0);
    expect(savedDocs[`${SETTLEMENT_PAYMENT_REFERENCES}/UTR_SHOULD_NOT_PROCESS`]).toBeUndefined();
  });

  it("W35-R5-F2: claims a late UTR with no amount on a terminal payout without re-crediting; mismatch still parks", async () => {
    enablePayoutsConfig();
    const stmtId = seedStatement({ netPayablePaise: 90000, outstandingPaise: 90000 });
    seedBankSecrets({ fundAccountId: "fa_1", razorpayxContactId: "cont_1" });
    const { transport } = createFakeTransport();
    const initiated = await initiateSettlementPayout({
      statementId: stmtId,
      caller: OWNER,
      transport,
    });
    const payoutRecordId = initiated.payout.id;
    const gwPayoutId = initiated.payout.razorpayPayoutId!;

    const settled = await deliverPayoutWebhook("evt_noamt_0", "payout.processed", {
      id: gwPayoutId,
      amount: 90000,
      status: "processed",
      utr: null,
      reference_id: payoutRecordId,
    });
    expect(settled.statusCode).toBe(200);
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${payoutRecordId}`].utr).toBeNull();
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_${MONTH}`].payments).toHaveLength(1);

    const late = await deliverPayoutWebhook("evt_noamt_1", "payout.updated", {
      id: gwPayoutId,
      status: "processed",
      utr: "UTR_LATE_NO_AMOUNT",
      reference_id: payoutRecordId,
    });
    expect(late.statusCode).toBe(200);
    expect(late.body).toMatchObject({ status: "ok", payoutStatus: "processed" });
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${payoutRecordId}`].utr).toBe(
      "UTR_LATE_NO_AMOUNT"
    );
    expect(savedDocs[`${SETTLEMENT_PAYMENT_REFERENCES}/UTR_LATE_NO_AMOUNT`]).toMatchObject({
      referenceKey: "UTR_LATE_NO_AMOUNT",
      branchId: BRANCH,
      monthKey: MONTH,
      payoutId: payoutRecordId,
    });
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_${MONTH}`].payments).toHaveLength(1);
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_${MONTH}`].settledNetPaise).toBe(90000);
    expect(savedDocs["unmatched_payments/ump_payout_evt_noamt_1"]).toBeUndefined();

    // Present-but-different amount on the same terminal shape still parks.
    const stmt2 = seedStatement({
      id: `${BRANCH}_2026-10_v001`,
      monthKey: "2026-10",
      netPayablePaise: 90000,
      outstandingPaise: 90000,
    });
    const initiated2 = await initiateSettlementPayout({
      statementId: stmt2,
      caller: OWNER,
      transport,
    });
    const settled2 = await deliverPayoutWebhook("evt_badamt_0", "payout.processed", {
      id: initiated2.payout.razorpayPayoutId,
      amount: 90000,
      status: "processed",
      utr: null,
      reference_id: initiated2.payout.id,
    });
    expect(settled2.statusCode).toBe(200);
    const badAmount = await deliverPayoutWebhook("evt_badamt_1", "payout.updated", {
      id: initiated2.payout.razorpayPayoutId,
      amount: 90001,
      status: "processed",
      utr: "UTR_BAD_AMOUNT",
      reference_id: initiated2.payout.id,
    });
    expect(badAmount.statusCode).toBe(200);
    expect(badAmount.body).toMatchObject({ status: "parked_amount_mismatch" });
    expect(savedDocs["unmatched_payments/ump_payout_evt_badamt_1"]).toMatchObject({
      reason: "payout_amount_mismatch",
      gatewayAmountPaise: 90001,
      expectedAmountPaise: 90000,
    });
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${initiated2.payout.id}`].utr).toBeNull();
    expect(savedDocs[`${SETTLEMENT_PAYMENT_REFERENCES}/UTR_BAD_AMOUNT`]).toBeUndefined();

    // Missing amount on a NON-terminal record for a processed event still parks.
    const stmt3 = seedStatement({
      id: `${BRANCH}_2026-09_v001`,
      monthKey: "2026-09",
      netPayablePaise: 90000,
      outstandingPaise: 90000,
    });
    const initiated3 = await initiateSettlementPayout({
      statementId: stmt3,
      caller: OWNER,
      transport,
    });
    const nonTerminal = await deliverPayoutWebhook("evt_nonterm_noamt", "payout.updated", {
      id: initiated3.payout.razorpayPayoutId,
      status: "processed",
      utr: "UTR_NONTERMINAL",
      reference_id: initiated3.payout.id,
    });
    expect(nonTerminal.statusCode).toBe(200);
    expect(nonTerminal.body).toMatchObject({ status: "parked_amount_mismatch" });
    expect(savedDocs["unmatched_payments/ump_payout_evt_nonterm_noamt"]).toMatchObject({
      reason: "payout_amount_mismatch",
      gatewayAmountPaise: null,
    });
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${initiated3.payout.id}`].status).toBe("processing");
    expect(savedDocs[`${SETTLEMENT_PAYMENT_REFERENCES}/UTR_NONTERMINAL`]).toBeUndefined();
  });

  it("W35-R5-F2: claims a late UTR with no amount on a REVERSED terminal payout without crediting", async () => {
    enablePayoutsConfig();
    const stmtId = seedStatement({
      id: `${BRANCH}_2026-08_v001`,
      monthKey: "2026-08",
      netPayablePaise: 90000,
      outstandingPaise: 90000,
    });
    seedBankSecrets({ fundAccountId: "fa_1", razorpayxContactId: "cont_1" });
    const { transport } = createFakeTransport();
    const initiated = await initiateSettlementPayout({
      statementId: stmtId,
      caller: OWNER,
      transport,
    });
    const payoutRecordId = initiated.payout.id;
    const gwPayoutId = initiated.payout.razorpayPayoutId!;

    const reversed = await deliverPayoutWebhook("evt_rev_noamt_0", "payout.reversed", {
      id: gwPayoutId,
      amount: 90000,
      status: "reversed",
      utr: null,
      reference_id: payoutRecordId,
    });
    expect(reversed.statusCode).toBe(200);
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${payoutRecordId}`].status).toBe("reversed");

    const late = await deliverPayoutWebhook("evt_rev_noamt_1", "payout.updated", {
      id: gwPayoutId,
      status: "processed",
      utr: "UTR_REVERSED_LATE_NO_AMOUNT",
      reference_id: payoutRecordId,
    });
    expect(late.statusCode).toBe(200);
    expect(late.body).toMatchObject({ status: "ok", payoutStatus: "reversed" });
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${payoutRecordId}`].utr).toBe(
      "UTR_REVERSED_LATE_NO_AMOUNT"
    );
    expect(
      savedDocs[`${SETTLEMENT_PAYMENT_REFERENCES}/UTR_REVERSED_LATE_NO_AMOUNT`]
    ).toMatchObject({
      referenceKey: "UTR_REVERSED_LATE_NO_AMOUNT",
      branchId: BRANCH,
      monthKey: "2026-08",
      payoutId: payoutRecordId,
    });
    const ledger = savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_2026-08`];
    expect(Number(ledger.settledNetPaise) || 0).toBe(0);
    expect(ledger.payments ?? []).toHaveLength(0);
    expect(savedDocs["unmatched_payments/ump_payout_evt_rev_noamt_1"]).toBeUndefined();
  });

  it("keeps scheduled worker disabled by default and executes when explicitly enabled", async () => {
    enablePayoutsConfig({ schedulerEnabled: false });
    seedStatement({ netPayablePaise: 50000, outstandingPaise: 50000 });
    seedBankSecrets({ fundAccountId: "fa_1", razorpayxContactId: "cont_1" });
    const { transport, calls } = createFakeTransport();

    const disabledResult = await runScheduledPayoutsWorker({
      monthKey: MONTH,
      transport,
    });
    expect(disabledResult.enabled).toBe(false);
    expect(disabledResult.skipped).toBe(true);
    expect(calls.length).toBe(0);

    // Enable scheduler explicitly -> runs payout
    config.razorpayX.schedulerEnabled = true;
    const enabledResult = await runScheduledPayoutsWorker({
      monthKey: MONTH,
      transport,
    });
    expect(enabledResult.enabled).toBe(true);
    expect(enabledResult.skipped).toBe(false);
    expect(enabledResult.inFlight).toEqual([`${BRANCH}_${MONTH}_v001`]);
    expect(calls.filter((c) => c.path === "/v1/payouts").length).toBe(1);
  });

  it("catch-up pays a LATE month whose tick was skipped (cron has no retry)", async () => {
    // The 2nd-of-month tick only looked at "the month before now". A settlement
    // that generated late, or a tick that failed, left that month's payable
    // statement stranded until a human passed an explicit monthKey. The
    // scheduled path now also revisits the two earlier months.
    enablePayoutsConfig();
    // The scheduled worker is DISABLED by default; this test exercises the
    // scheduled month-selection path.
    config.razorpayX.schedulerEnabled = true;
    seedBankSecrets({ fundAccountId: "fa_1", razorpayxContactId: "cont_1" });
    seedStatement({
      id: `${BRANCH}_2026-07_v001`,
      monthKey: "2026-07",
      monthStartMs: Date.parse("2026-06-30T18:30:00.000Z"),
      monthEndMs: Date.parse("2026-07-31T18:30:00.000Z"),
      netPayablePaise: 50000,
      outstandingPaise: 50000,
    });
    const { transport, calls } = createFakeTransport();

    // 5 Sep 2026: the scheduled target is 2026-08, which has NO statement;
    // 2026-07 must still be paid by the catch-up window.
    const result = await runScheduledPayoutsWorker({
      now: Date.parse("2026-09-05T00:00:00+05:30"),
      transport,
    });
    expect(result.monthKey).toBe("2026-08");
    expect(result.monthsAttempted).toEqual(["2026-08", "2026-07", "2026-06"]);
    expect(calls.filter((c) => c.path === "/v1/payouts").length).toBe(1);
    expect([...result.inFlight, ...result.paid]).toContain(`${BRANCH}_2026-07_v001`);
  });

  it("keeps markSettlementPaid manual rail working and enforces brand-only route/service guards", async () => {
    const stmtId = seedStatement({ netPayablePaise: 75000, outstandingPaise: 75000 });

    // Non-brand role refused on payout
    enablePayoutsConfig();
    await expect(
      initiateSettlementPayout({ statementId: stmtId, caller: BRANCH_OWNER })
    ).rejects.toMatchObject({ statusCode: 403 });

    // Manual rail still works
    const manual = await markSettlementPaid({
      statementId: stmtId,
      reference: "MANUAL_UTR_001",
      paidOn: "2026-12-05",
      caller: OWNER,
      now: Date.UTC(2026, 11, 6),
    });
    expect(manual.statement.paidStatus).toBe("paid");
    expect(manual.statement.outstandingPaise).toBe(0);
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_${MONTH}`].settledNetPaise).toBe(75000);

    // Route & scheduler wiring check in index.ts
    const indexSrc = readFileSync(resolve(__dirname, "../src/index.ts"), "utf8").replace(/\r\n/g, "\n");
    expect(indexSrc).toContain('"/settlements/payout"');
    expect(indexSrc).toContain('"/settlements/payoutStatus"');
    expect(indexSrc).toContain('"/settlements/payout/releaseStaleClaim"');
    expect(indexSrc).toContain('"/payouts/webhook"');
    expect(indexSrc).toContain("export const monthlyBranchPayouts = onSchedule(");

    // W34-R6-F3: the resolver is wired with the same brand-only guards as its
    // settlement siblings, is App Check enrolled, and is validated.
    expect(indexSrc).toContain('"/settlements/resolveReferenceConflict"');
    const resolveAt = indexSrc.indexOf('app.post(\n  "/settlements/resolveReferenceConflict"');
    expect(resolveAt).toBeGreaterThan(-1);
    const resolveBlock = indexSrc.slice(resolveAt, resolveAt + 700);
    expect(resolveBlock).toContain("requireAuth");
    expect(resolveBlock).toContain('requireRole(["brand_owner", "developer"])');
    expect(resolveBlock).toContain("validateBody(settlementResolveReferenceConflictSchema)");
    const appCheckStart = indexSrc.indexOf("app.use(\n  [");
    const appCheckEnd = indexSrc.indexOf("],\n  requireAppCheck", appCheckStart);
    expect(indexSrc.slice(appCheckStart, appCheckEnd)).toContain(
      '"/settlements/resolveReferenceConflict"'
    );
  });

  it("validates the resolver body: confirm must be true, reason and payoutId required", async () => {
    const { settlementResolveReferenceConflictSchema } = await import("../src/core/validation");
    const valid = { payoutId: "payout_1", reason: "reconciled", confirm: true };
    expect(settlementResolveReferenceConflictSchema.safeParse(valid).success).toBe(true);
    expect(
      settlementResolveReferenceConflictSchema.safeParse({ ...valid, confirm: false }).success
    ).toBe(false);
    expect(
      settlementResolveReferenceConflictSchema.safeParse({ payoutId: "payout_1", reason: "reconciled" })
        .success
    ).toBe(false);
    expect(
      settlementResolveReferenceConflictSchema.safeParse({ ...valid, reason: "" }).success
    ).toBe(false);
    expect(
      settlementResolveReferenceConflictSchema.safeParse({ ...valid, payoutId: "" }).success
    ).toBe(false);
  });

  it("re-checks refunds and corrections inside the claim transaction before writing any payout", async () => {
    enablePayoutsConfig();
    const stmtId = seedStatement();
    seedBankSecrets({ fundAccountId: "fa_1", razorpayxContactId: "cont_1" });
    const { transport, calls } = createFakeTransport();

    let refundInjected = false;
    await withTxHook(
      () => {
        if (refundInjected) return;
        refundInjected = true;
        savedDocs["refunds/refund_race"] = {
          id: "refund_race",
          branchId: BRANCH,
          monthKey: MONTH,
          status: "PENDING",
          createdAt: NOV.startMs + 1000,
        };
      },
      async () => {
        await expect(
          initiateSettlementPayout({ statementId: stmtId, caller: OWNER, transport })
        ).rejects.toMatchObject({ code: "PAYOUT_REFUND_NON_TERMINAL", statusCode: 409 });
      }
    );
    expect(refundInjected).toBe(true);
    expect(payoutDocIds()).toEqual([]);
    expect(calls.filter((c) => c.path === "/v1/payouts").length).toBe(0);

    delete savedDocs["refunds/refund_race"];
    let correctionInjected = false;
    await withTxHook(
      () => {
        if (correctionInjected) return;
        correctionInjected = true;
        savedDocs["settlement_corrections/correction_race"] = {
          branchId: BRANCH,
          monthKey: MONTH,
          status: "pending",
          regenerationPending: true,
        };
      },
      async () => {
        await expect(
          initiateSettlementPayout({ statementId: stmtId, caller: OWNER, transport })
        ).rejects.toMatchObject({ code: "PAYOUT_CORRECTION_PENDING", statusCode: 409 });
      }
    );
    expect(correctionInjected).toBe(true);
    expect(payoutDocIds()).toEqual([]);
    expect(calls.filter((c) => c.path === "/v1/payouts").length).toBe(0);
  });

  it("parks a diverged gateway amount in the probe instead of settling it", async () => {
    enablePayoutsConfig();
    const stmtId = seedStatement({ netPayablePaise: 60000, outstandingPaise: 60000 });
    seedBankSecrets({ fundAccountId: "fa_1", razorpayxContactId: "cont_1" });
    const recordId = "payout_probe_mismatch";
    savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_${MONTH}`] = {
      branchId: BRANCH,
      monthKey: MONTH,
      settledNetPaise: 0,
      activePayoutId: recordId,
      activePayoutStatus: "processing",
      payoutIds: [recordId],
    };
    savedDocs[`${SETTLEMENT_PAYMENTS}/${recordId}`] = {
      recordType: "payout",
      id: recordId,
      branchId: BRANCH,
      branchName: "Burgonomics - Surat",
      monthKey: MONTH,
      statementId: stmtId,
      statementVersion: 1,
      amountPaise: 60000,
      currency: "INR",
      mode: "IMPS",
      idempotencyKey: "pyx_probe_mismatch",
      attemptNumber: 1,
      status: "processing",
      razorpayPayoutId: "pout_mismatch",
      beneficiary: { fundAccountId: "fa_1" },
      claimedAtMs: 1733100000000,
      updatedAtMs: 1733100000000,
    };

    const { transport, calls } = createFakeTransport(async (req) => {
      if (req.method === "GET" && req.path === "/v1/payouts/pout_mismatch") {
        return {
          statusCode: 200,
          bodyText: JSON.stringify({
            id: "pout_mismatch",
            entity: "payout",
            status: "processed",
            amount: 60100,
            utr: "UTR_MISMATCH",
          }),
        };
      }
      return { statusCode: 404, bodyText: "{}" };
    });

    const outcome = await probeSettlementPayout({
      payoutRecordId: recordId,
      transport,
      now: 1733100005000,
    });

    expect(outcome.resolved).toBe(false);
    expect(outcome.probeSource).toBe("by_id");
    expect(outcome.payout.status).toBe("processing");
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${recordId}`].status).toBe("processing");
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_${MONTH}`].settledNetPaise).toBe(0);
    expect(savedDocs[`${SETTLEMENT_STATEMENTS}/${stmtId}`].paidStatus).toBe("unpaid");
    expect(outcome.payout.probeCount).toBe(1);

    const parked = Object.entries(savedDocs)
      .filter(([path]) => path.startsWith("unmatched_payments/"))
      .map(([, data]) => data);
    expect(parked).toHaveLength(1);
    expect(parked[0]).toMatchObject({
      eventId: null,
      event: "probe:by_id",
      payoutRecordId: recordId,
      razorpayPayoutId: "pout_mismatch",
      gatewayAmountPaise: 60100,
      expectedAmountPaise: 60000,
      status: "needs_review",
      reason: "payout_amount_mismatch",
    });
    expect(calls.every((c) => c.method === "GET")).toBe(true);
  });

  it.each([
    ["missing", undefined, null],
    ["string", "60000", null],
    ["wrong", 60100, 60100],
  ])(
    "fails closed on a %s amount in the createPayout sync response",
    async (_label, amount) => {
      enablePayoutsConfig();
      const stmtId = seedStatement({ netPayablePaise: 60000, outstandingPaise: 60000 });
      seedBankSecrets({ fundAccountId: "fa_1", razorpayxContactId: "cont_1" });
      const { transport, calls } = createFakeTransport(async (req) => {
        if (req.method === "POST" && req.path === "/v1/payouts") {
          const entity: any = {
            id: "pout_bad_sync",
            entity: "payout",
            status: "processed",
            utr: "UTR_BAD_SYNC",
          };
          if (amount !== undefined) entity.amount = amount;
          return { statusCode: 200, bodyText: JSON.stringify(entity) };
        }
        return { statusCode: 404, bodyText: "{}" };
      });

      await expect(
        initiateSettlementPayout({ statementId: stmtId, caller: OWNER, transport })
      ).rejects.toMatchObject({ code: "PAYOUT_AMOUNT_MISMATCH", statusCode: 503 });

      const ledger = savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_${MONTH}`];
      const payoutId = ledger.activePayoutId;
      expect(payoutId).toBeTruthy();
      const record = savedDocs[`${SETTLEMENT_PAYMENTS}/${payoutId}`];
      expect(record.status).toBe("uncertain");
      expect(String(record.failureReason)).toContain("amount");
      expect(ledger.activePayoutStatus).toBe("uncertain");
      expect(Number(ledger.settledNetPaise) || 0).toBe(0);
      expect(savedDocs[`${SETTLEMENT_STATEMENTS}/${stmtId}`].paidStatus).toBe("unpaid");
      expect(calls.filter((c) => c.path === "/v1/payouts")).toHaveLength(1);
    }
  );

  it.each([
    ["missing", undefined, null],
    ["string", "60000", null],
    ["wrong", 60100, 60100],
  ])(
    "parks a %s amount in the probe instead of settling it",
    async (label, amount, expectedParked) => {
      enablePayoutsConfig();
      const stmtId = seedStatement({ netPayablePaise: 60000, outstandingPaise: 60000 });
      seedBankSecrets({ fundAccountId: "fa_1", razorpayxContactId: "cont_1" });
      const recordId = `payout_probe_bad_${label}`;
      savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_${MONTH}`] = {
        branchId: BRANCH,
        monthKey: MONTH,
        settledNetPaise: 0,
        activePayoutId: recordId,
        activePayoutStatus: "processing",
        payoutIds: [recordId],
      };
      savedDocs[`${SETTLEMENT_PAYMENTS}/${recordId}`] = {
        recordType: "payout",
        id: recordId,
        branchId: BRANCH,
        branchName: "Burgonomics - Surat",
        monthKey: MONTH,
        statementId: stmtId,
        statementVersion: 1,
        amountPaise: 60000,
        currency: "INR",
        mode: "IMPS",
        idempotencyKey: `pyx_probe_bad_${label}`,
        attemptNumber: 1,
        status: "processing",
        razorpayPayoutId: "pout_bad",
        beneficiary: { fundAccountId: "fa_1" },
        claimedAtMs: 1733100000000,
        updatedAtMs: 1733100000000,
      };

      const { transport, calls } = createFakeTransport(async (req) => {
        if (req.method === "GET" && req.path === "/v1/payouts/pout_bad") {
          const entity: any = {
            id: "pout_bad",
            entity: "payout",
            status: "processed",
            utr: "UTR_BAD_PROBE",
          };
          if (amount !== undefined) entity.amount = amount;
          return { statusCode: 200, bodyText: JSON.stringify(entity) };
        }
        return { statusCode: 404, bodyText: "{}" };
      });

      const outcome = await probeSettlementPayout({
        payoutRecordId: recordId,
        transport,
        now: 1733100005000,
      });

      expect(outcome.resolved).toBe(false);
      expect(outcome.probeSource).toBe("by_id");
      expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${recordId}`].status).toBe("processing");
      expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_${MONTH}`].settledNetPaise).toBe(0);
      expect(savedDocs[`${SETTLEMENT_STATEMENTS}/${stmtId}`].paidStatus).toBe("unpaid");
      expect(outcome.payout.probeCount).toBe(1);

      const parked = Object.entries(savedDocs)
        .filter(([path]) => path.startsWith("unmatched_payments/"))
        .map(([, data]) => data);
      expect(parked).toHaveLength(1);
      expect(parked[0]).toMatchObject({
        eventId: null,
        event: "probe:by_id",
        payoutRecordId: recordId,
        razorpayPayoutId: "pout_bad",
        gatewayAmountPaise: expectedParked,
        expectedAmountPaise: 60000,
        status: "needs_review",
        reason: "payout_amount_mismatch",
      });
      expect(calls.every((c) => c.method === "GET")).toBe(true);
    }
  );

  it("aborts the claim when bank details change after the fund account is ensured", async () => {
    enablePayoutsConfig();
    const stmtId = seedStatement();
    seedBankSecrets({ fundAccountId: "fa_1", razorpayxContactId: "cont_1" });
    const { transport, calls } = createFakeTransport();

    let bankChanged = false;
    await withTxHook(
      () => {
        if (bankChanged) return;
        bankChanged = true;
        savedDocs[`branch_secrets/${BRANCH}`].accountNumber = "999888777666";
      },
      async () => {
        await expect(
          initiateSettlementPayout({ statementId: stmtId, caller: OWNER, transport })
        ).rejects.toMatchObject({ code: "PAYOUT_BANK_CHANGED_RETRY", statusCode: 409 });
      }
    );

    expect(bankChanged).toBe(true);
    expect(payoutDocIds()).toEqual([]);
    expect(calls.filter((c) => c.path === "/v1/payouts").length).toBe(0);
    expect(savedDocs[`branch_secrets/${BRANCH}`].fundAccountId).toBe("fa_1");
  });

  it("refuses to POST when bank details change after the claim commits", async () => {
    enablePayoutsConfig();
    const stmtId = seedStatement();
    seedBankSecrets({ fundAccountId: "fa_1", razorpayxContactId: "cont_1" });
    const { transport, calls } = createFakeTransport();

    let error: any = null;
    let mutationSucceeded = false;
    try {
      await initiateSettlementPayout({
        statementId: stmtId,
        caller: OWNER,
        transport,
        onAfterClaim: (record) => {
          // Claim is committed with fa_1; the bank changes before any POST.
          savedDocs[`branch_secrets/${BRANCH}`].accountNumber = "999888777666";
          mutationSucceeded = true;
          expect(record.beneficiary.fundAccountId).toBe("fa_1");
        },
      });
    } catch (err) {
      error = err;
    }

    expect(mutationSucceeded).toBe(true);
    expect(error).toMatchObject({ code: "PAYOUT_BANK_CHANGED_RETRY", statusCode: 409 });
    expect(calls.filter((c) => c.path === "/v1/payouts").length).toBe(0);

    const payoutIds = payoutDocIds();
    expect(payoutIds).toHaveLength(1);
    expect(savedDocs[payoutIds[0]]).toMatchObject({
      status: "failed",
      razorpayPayoutId: null,
      gatewayStatus: "rejected",
      beneficiary: { fundAccountId: "fa_1" },
    });
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_${MONTH}`].activePayoutId).toBeNull();
  });

  it("honours a signed terminal event even when the entity status is non-terminal", async () => {
    enablePayoutsConfig();
    const stmtId = seedStatement({ netPayablePaise: 70000, outstandingPaise: 70000 });
    seedBankSecrets({ fundAccountId: "fa_1", razorpayxContactId: "cont_1" });
    const { transport } = createFakeTransport();
    const initiated = await initiateSettlementPayout({
      statementId: stmtId,
      caller: OWNER,
      transport,
    });

    const body = JSON.stringify({
      id: "evt_failed_stale_entity",
      event: "payout.failed",
      payload: {
        payout: {
          entity: {
            id: initiated.payout.razorpayPayoutId,
            amount: 70000,
            status: "queued",
            reference_id: initiated.payout.id,
          },
        },
      },
    });
    const signature = createHmac("sha256", config.razorpayX.webhookSecret)
      .update(body)
      .digest("hex");
    const res = makeMockRes();
    await handleRazorpayXPayoutWebhook(
      {
        headers: {
          "x-razorpay-signature": signature,
          "x-razorpay-event-id": "evt_failed_stale_entity",
        },
        rawBody: Buffer.from(body),
        body: JSON.parse(body),
      } as any,
      res
    );

    expect(res.statusCode).toBe(200);
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${initiated.payout.id}`].status).toBe("failed");
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_${MONTH}`].activePayoutId).toBeNull();
  });

  it("releases a stale claim only when the gateway lookup covers the claim's own source account", async () => {
    enablePayoutsConfig();
    const stmtId = seedStatement();
    const now = 1733100000000;
    const last4 = config.razorpayX.accountNumber.slice(-4);
    const recordId = "payout_stale_1";
    savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_${MONTH}`] = {
      branchId: BRANCH,
      monthKey: MONTH,
      settledNetPaise: 0,
      activePayoutId: recordId,
      activePayoutStatus: "claimed",
      payoutAttemptCount: 1,
      payoutIds: [recordId],
    };
    const baseRecord = {
      recordType: "payout",
      id: recordId,
      branchId: BRANCH,
      branchName: "Burgonomics - Surat",
      monthKey: MONTH,
      statementId: stmtId,
      statementVersion: 1,
      amountPaise: 150000,
      currency: "INR",
      mode: "IMPS",
      purpose: "payout",
      idempotencyKey: "pyx_stale_claim",
      attemptNumber: 1,
      status: "claimed",
      razorpayPayoutId: null,
      beneficiary: { fundAccountId: "fa_1" },
      sourceAccountNumberLast4: last4,
      claimedAtMs: now - 31 * 60 * 1000,
      updatedAtMs: now - 31 * 60 * 1000,
    };
    savedDocs[`${SETTLEMENT_PAYMENTS}/${recordId}`] = { ...baseRecord };

    const emptyLookup = createFakeTransport(async (req) => {
      if (req.method === "GET" && req.path.startsWith("/v1/payouts?")) {
        return { statusCode: 200, bodyText: JSON.stringify({ items: [] }) };
      }
      throw new Error(`Unexpected call ${req.method} ${req.path}`);
    });

    const probed = await probeSettlementPayout({
      payoutRecordId: recordId,
      transport: emptyLookup.transport,
      now,
    });
    // NEVER auto-release: a missed listing would mint a new gateway identity
    // and pay twice. The claim stays locked and ops is paged to verify.
    expect(probed.resolved).toBe(false);
    expect(probed.probeSource).toBe("by_reference");
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${recordId}`].status).toBe("claimed");
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${recordId}`].staleClaimDetectedAtMs).toBe(now);
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_${MONTH}`].activePayoutId).toBe(recordId);
    expect(
      savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_${MONTH}`].manualRecoveryRequired
    ).toMatchObject({ reason: "stale_payout_claim", payoutId: recordId });

    // A claim made from a DIFFERENT source account cannot be proven absent by
    // a lookup against the current one: it must stay locked.
    const otherId = "payout_stale_other_account";
    savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_${MONTH}`] = {
      branchId: BRANCH,
      monthKey: MONTH,
      settledNetPaise: 0,
      activePayoutId: otherId,
      activePayoutStatus: "claimed",
      payoutAttemptCount: 2,
      payoutIds: [recordId, otherId],
    };
    savedDocs[`${SETTLEMENT_PAYMENTS}/${otherId}`] = {
      ...baseRecord,
      id: otherId,
      idempotencyKey: "pyx_stale_other",
      attemptNumber: 2,
      sourceAccountNumberLast4: "0000",
    };

    const kept = await probeSettlementPayout({
      payoutRecordId: otherId,
      transport: emptyLookup.transport,
      now,
    });
    expect(kept.resolved).toBe(false);
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${otherId}`].status).toBe("claimed");
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_${MONTH}`].activePayoutId).toBe(otherId);
  });

  it("manually releases a stale claim only for a confirmed brand caller when the re-run lookup finds nothing", async () => {
    enablePayoutsConfig();
    const stmtId = seedStatement();
    const now = 1733100000000;
    const last4 = config.razorpayX.accountNumber.slice(-4);
    const recordId = "payout_release_stale_1";
    const seedClaim = (overrides: Record<string, any> = {}) => {
      savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_${MONTH}`] = {
        branchId: BRANCH,
        monthKey: MONTH,
        settledNetPaise: 0,
        activePayoutId: recordId,
        activePayoutStatus: "claimed",
        payoutAttemptCount: 1,
        payoutIds: [recordId],
        manualRecoveryRequired: { reason: "stale_payout_claim", payoutId: recordId },
        ...overrides,
      };
      savedDocs[`${SETTLEMENT_PAYMENTS}/${recordId}`] = {
        recordType: "payout",
        id: recordId,
        branchId: BRANCH,
        branchName: "Burgonomics - Surat",
        monthKey: MONTH,
        statementId: stmtId,
        statementVersion: 1,
        amountPaise: 150000,
        currency: "INR",
        mode: "IMPS",
        purpose: "payout",
        idempotencyKey: "pyx_release_stale",
        attemptNumber: 1,
        status: "claimed",
        razorpayPayoutId: null,
        beneficiary: { fundAccountId: "fa_1" },
        sourceAccountNumberLast4: last4,
        claimedAtMs: now - 31 * 60 * 1000,
        updatedAtMs: now - 31 * 60 * 1000,
      };
    };
    const lookup = (items: any[]) =>
      createFakeTransport(async (req) => {
        if (req.method === "GET" && req.path.startsWith("/v1/payouts?")) {
          return { statusCode: 200, bodyText: JSON.stringify({ items }) };
        }
        throw new Error(`Unexpected call ${req.method} ${req.path}`);
      });

    // No confirm -> refused before any lookup; non-brand -> forbidden.
    seedClaim();
    await expect(
      releaseStaleSettlementPayoutClaim({ caller: OWNER, payoutId: recordId, transport: lookup([]).transport, now })
    ).rejects.toMatchObject({ code: "PAYOUT_STALE_CLAIM_CONFIRM_REQUIRED", statusCode: 400 });
    await expect(
      releaseStaleSettlementPayoutClaim({ caller: BRANCH_OWNER, payoutId: recordId, confirm: true, transport: lookup([]).transport, now })
    ).rejects.toMatchObject({ code: "SETTLEMENT_FORBIDDEN", statusCode: 403 });
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${recordId}`].status).toBe("claimed");

    // Gateway payout found on the re-run lookup -> refuse, lock kept.
    seedClaim();
    await expect(
      releaseStaleSettlementPayoutClaim({
        caller: OWNER,
        payoutId: recordId,
        confirm: true,
        transport: lookup([{ id: "pout_still_exists", status: "processing", amount: 150000, reference_id: recordId }]).transport,
        now,
      })
    ).rejects.toMatchObject({ code: "PAYOUT_STALE_CLAIM_GATEWAY_PAYOUT_EXISTS", statusCode: 409 });
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${recordId}`].status).toBe("claimed");
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_${MONTH}`].activePayoutId).toBe(recordId);

    // Confirmed + empty lookup -> claim failed, lock released, marker cleared, GET-only.
    seedClaim();
    const { transport, calls } = lookup([]);
    const released = await releaseStaleSettlementPayoutClaim({
      caller: OWNER,
      payoutId: recordId,
      confirm: true,
      transport,
      now,
    });
    expect(released.released).toBe(true);
    expect(released.payout.status).toBe("failed");
    expect(calls.every((c) => c.method === "GET")).toBe(true);
    const saved = savedDocs[`${SETTLEMENT_PAYMENTS}/${recordId}`];
    expect(saved.status).toBe("failed");
    expect(saved.failureReason).toContain("PAYOUT_STALE_CLAIM_NO_GATEWAY_PAYOUT");
    const ledger = savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_${MONTH}`];
    expect(ledger.activePayoutId).toBeNull();
    expect(ledger.manualRecoveryRequired).toBeUndefined();
  });

  it("does not erase a concurrently replaced stale-claim marker when releasing the claim", async () => {
    enablePayoutsConfig();
    const stmtId = seedStatement();
    const now = 1733100000000;
    const last4 = config.razorpayX.accountNumber.slice(-4);
    const recordId = "payout_release_stale_race";
    const ledgerId = `${BRANCH}_${MONTH}`;
    const ledgerPath = `${SETTLEMENT_PAYMENTS}/${ledgerId}`;
    const recordPath = `${SETTLEMENT_PAYMENTS}/${recordId}`;
    const newerMarker = {
      statementId: stmtId,
      branchId: BRANCH,
      monthKey: MONTH,
      outstandingPaise: 12345,
      amountOwedByBranchPaise: 12345,
      surfacedAtMs: now + 1,
      reason: "duplicate_payment_reference",
      payoutId: "payout_newer_hold",
      referenceKey: "UTR-NEWER",
      reference: "UTR-NEWER",
    };
    savedDocs[ledgerPath] = {
      branchId: BRANCH,
      monthKey: MONTH,
      settledNetPaise: 0,
      activePayoutId: recordId,
      activePayoutStatus: "claimed",
      payoutAttemptCount: 1,
      payoutIds: [recordId],
      manualRecoveryRequired: {
        statementId: stmtId,
        branchId: BRANCH,
        monthKey: MONTH,
        outstandingPaise: 150000,
        amountOwedByBranchPaise: 0,
        surfacedAtMs: now - 1000,
        reason: "stale_payout_claim",
        payoutId: recordId,
      },
    };
    savedDocs[recordPath] = {
      recordType: "payout",
      id: recordId,
      branchId: BRANCH,
      branchName: "Burgonomics - Surat",
      monthKey: MONTH,
      statementId: stmtId,
      statementVersion: 1,
      amountPaise: 150000,
      currency: "INR",
      mode: "IMPS",
      purpose: "payout",
      idempotencyKey: "pyx_release_stale_race",
      attemptNumber: 1,
      status: "claimed",
      razorpayPayoutId: null,
      beneficiary: { fundAccountId: "fa_1" },
      sourceAccountNumberLast4: last4,
      claimedAtMs: now - 31 * 60 * 1000,
      updatedAtMs: now - 31 * 60 * 1000,
    };
    const lookup = createFakeTransport(async (req) => {
      if (req.method === "GET" && req.path.startsWith("/v1/payouts?")) {
        return { statusCode: 200, bodyText: JSON.stringify({ items: [] }) };
      }
      throw new Error(`Unexpected call ${req.method} ${req.path}`);
    });

    // Optimistic transaction double + a ledger-read hook that simulates a
    // concurrent writer replacing the marker after the clear transaction read.
    const originalCollection = mockDb.collection;
    const originalRunTransaction = mockDb.runTransaction;
    const applyWrite = (path: string, data: any, merge: boolean) => {
      const base = merge && savedDocs[path] ? { ...savedDocs[path] } : {};
      for (const [key, value] of Object.entries(data || {})) {
        if (value && typeof value === "object" && (value as any).__delete === true) {
          delete base[key];
        } else if (value && typeof value === "object" && typeof (value as any).__inc === "number") {
          base[key] = (Number(base[key]) || 0) + (value as any).__inc;
        } else {
          base[key] = value;
        }
      }
      savedDocs[path] = base;
    };
    let injected = false;
    mockDb.collection = (col: string) => {
      const c = originalCollection(col);
      if (col !== SETTLEMENT_PAYMENTS) return c;
      return {
        ...c,
        doc: (id?: string) => {
          const d = c.doc(id);
          if (id !== ledgerId) return d;
          return {
            ...d,
            get: async () => {
              const snap = await d.get();
              const captured = snap.exists ? JSON.parse(JSON.stringify(snap.data())) : undefined;
              if (!injected && savedDocs[recordPath]?.status === "failed") {
                const current = savedDocs[ledgerPath]?.manualRecoveryRequired;
                if (current?.reason === "stale_payout_claim" && current?.payoutId === recordId) {
                  injected = true;
                  savedDocs[ledgerPath] = {
                    ...savedDocs[ledgerPath],
                    manualRecoveryRequired: newerMarker,
                  };
                }
              }
              return {
                ...snap,
                exists: snap.exists,
                data: () => (captured === undefined ? undefined : JSON.parse(JSON.stringify(captured))),
              };
            },
          };
        },
      };
    };
    mockDb.runTransaction = async (fn: any) => {
      for (let attempt = 0; attempt < 10; attempt++) {
        const reads = new Map<string, string>();
        const writes: Array<{ path: string; data: any; merge?: boolean }> = [];
        const tx = {
          get: async (ref: any) => {
            if (!reads.has(ref.path)) {
              reads.set(ref.path, JSON.stringify(savedDocs[ref.path] ?? null));
            }
            const snap = await ref.get();
            const captured = snap?.exists ? JSON.parse(JSON.stringify(snap.data())) : undefined;
            return {
              exists: !!snap?.exists,
              data: () => (captured === undefined ? undefined : JSON.parse(JSON.stringify(captured))),
              ref,
            };
          },
          set: (ref: any, data: any, opts?: any) =>
            void writes.push({ path: ref.path, data, merge: !!opts?.merge }),
          update: (ref: any, data: any) => void writes.push({ path: ref.path, data, merge: true }),
        };
        const result = await fn(tx);
        const conflicted = [...reads.entries()].some(
          ([p, v]) => JSON.stringify(savedDocs[p] ?? null) !== v
        );
        if (conflicted) continue;
        for (const w of writes) applyWrite(w.path, w.data, !!w.merge);
        return result;
      }
      const err: any = new Error("ABORTED");
      err.code = 10;
      throw err;
    };
    try {
      const released = await releaseStaleSettlementPayoutClaim({
        caller: OWNER,
        payoutId: recordId,
        confirm: true,
        transport: lookup.transport,
        now,
      });
      expect(released.released).toBe(true);
      expect(injected).toBe(true);
      expect(savedDocs[recordPath].status).toBe("failed");
      expect(savedDocs[ledgerPath].activePayoutId).toBeNull();
      expect(savedDocs[ledgerPath].manualRecoveryRequired).toEqual(newerMarker);
    } finally {
      mockDb.collection = originalCollection;
      mockDb.runTransaction = originalRunTransaction;
    }
  });

  // -------------------------------------------------------------------
  // W34-R6-F3: brand-only resolver for a duplicate-payment-reference hold
  // -------------------------------------------------------------------
  async function seedDuplicateReferenceHold(): Promise<{ stmtId: string; payoutId: string }> {
    enablePayoutsConfig();
    const stmtId = seedStatement({ netPayablePaise: 150000, outstandingPaise: 150000 });
    seedBankSecrets({ fundAccountId: "fa_1", razorpayxContactId: "cont_1" });
    const payoutId = "payout_resolve_1";
    savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_${MONTH}`] = {
      branchId: BRANCH,
      monthKey: MONTH,
      settledNetPaise: 0,
      payments: [],
      activePayoutId: payoutId,
      activePayoutStatus: "processing",
      payoutIds: [payoutId],
    };
    savedDocs[`${SETTLEMENT_PAYMENTS}/${payoutId}`] = {
      recordType: "payout",
      id: payoutId,
      branchId: BRANCH,
      branchName: "Burgonomics - Surat",
      monthKey: MONTH,
      statementId: stmtId,
      statementVersion: 1,
      amountPaise: 100000,
      currency: "INR",
      mode: "IMPS",
      purpose: "payout",
      idempotencyKey: "pyx_resolve_1",
      attemptNumber: 1,
      status: "processing",
      razorpayPayoutId: "pout_resolve_1",
      utr: null,
      failureReason: null,
      beneficiary: { fundAccountId: "fa_1" },
      sourceAccountNumberLast4: "6905",
      initiatedBy: OWNER.uid,
      initiatedByEmail: OWNER.email,
      claimedAtMs: 1000,
      updatedAtMs: 1000,
    };
    // Somebody else already owns the UTR this payout will report.
    savedDocs[`${SETTLEMENT_PAYMENT_REFERENCES}/UTR-RESOLVE`] = {
      referenceKey: "UTR-RESOLVE",
      reference: "UTR-RESOLVE",
      branchId: "br_navsari",
      monthKey: MONTH,
      statementId: "br_navsari_2026-11_v001",
      paidAtMs: 1234,
      settledNetPaise: 50000,
      recordedBy: "u_other",
    };
    // Drives the REAL conflict path: blocked ledger, marker, parked row, alert.
    await settlePayoutRecord({
      payoutRecordId: payoutId,
      razorpayPayoutId: "pout_resolve_1",
      utr: "UTR-RESOLVE",
      now: 5000,
    });
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_${MONTH}`].payoutBlocked).toBe(true);
    return { stmtId, payoutId };
  }

  it("resolves a duplicate-reference hold, audits it once, and unblocks mark-paid", async () => {
    const { stmtId, payoutId } = await seedDuplicateReferenceHold();
    const DEC_10 = Date.UTC(2026, 11, 10);

    // While blocked, a manual payment is refused.
    await expect(
      markSettlementPaid({
        statementId: stmtId,
        reference: "UTR-MANUAL-AFTER",
        paidOn: "2026-12-10",
        caller: OWNER,
        now: DEC_10,
      })
    ).rejects.toMatchObject({ code: "SETTLEMENT_PAYOUT_REVIEW_REQUIRED", statusCode: 409 });

    const reason = "Bank statement confirms one transfer; Navsari statement regenerated";
    const resolved = await resolveSettlementReferenceConflict({
      payoutId,
      reason,
      confirm: true,
      caller: OWNER,
      now: 6000,
    });
    expect(resolved).toMatchObject({
      resolved: true,
      alreadyResolved: false,
      payoutId,
      branchId: BRANCH,
      monthKey: MONTH,
      referenceKey: "UTR-RESOLVE",
      conflictDocId: settlementReferenceConflictDocId("UTR-RESOLVE", payoutId),
    });

    const ledger = savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_${MONTH}`];
    expect(ledger.payoutBlocked).toBeUndefined();
    expect(ledger.payoutBlockedReason).toBeUndefined();
    expect(ledger.manualRecoveryRequired).toBeUndefined();
    expect(savedDocs[`unmatched_payments/${resolved.conflictDocId}`]).toMatchObject({
      status: "resolved",
      resolvedPayoutId: payoutId,
      resolvedByUid: OWNER.uid,
      resolutionReason: reason,
    });

    const audits = () =>
      Object.entries(savedDocs).filter(
        ([path, data]) =>
          path.startsWith("admin_audit_logs/") &&
          (data as any)?.action === "settlement_reference_conflict_resolved"
      );
    expect(audits()).toHaveLength(1);
    expect((audits()[0][1] as any).metadata).toMatchObject({
      payoutId,
      referenceKey: "UTR-RESOLVE",
    });

    // The manual rail works again for the branch-month.
    const paid = await markSettlementPaid({
      statementId: stmtId,
      reference: "UTR-MANUAL-AFTER",
      paidOn: "2026-12-10",
      caller: OWNER,
      now: DEC_10,
    });
    expect(paid.reused).toBe(false);

    // Second resolve is an idempotent no-op: no second audit row.
    const second = await resolveSettlementReferenceConflict({
      payoutId,
      reason,
      confirm: true,
      caller: OWNER,
      now: 7000,
    });
    expect(second).toMatchObject({ resolved: false, alreadyResolved: true });
    expect(audits()).toHaveLength(1);

    // A NEW duplicate conflict blocks the branch-month again.
    savedDocs[`${SETTLEMENT_PAYMENT_REFERENCES}/UTR-RESOLVE-2`] = {
      referenceKey: "UTR-RESOLVE-2",
      branchId: "br_navsari",
      monthKey: MONTH,
      statementId: "br_navsari_2026-11_v001",
      paidAtMs: 2222,
      settledNetPaise: 1000,
      recordedBy: "u_other",
    };
    savedDocs[`${SETTLEMENT_PAYMENTS}/payout_resolve_2`] = {
      ...savedDocs[`${SETTLEMENT_PAYMENTS}/${payoutId}`],
      id: "payout_resolve_2",
      amountPaise: 1000,
      status: "processing",
      razorpayPayoutId: "pout_resolve_2",
      utr: null,
      referenceConflict: undefined,
    };
    await settlePayoutRecord({
      payoutRecordId: "payout_resolve_2",
      razorpayPayoutId: "pout_resolve_2",
      utr: "UTR-RESOLVE-2",
      now: 8000,
    });
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_${MONTH}`]).toMatchObject({
      payoutBlocked: true,
      payoutBlockedReason: "duplicate_payment_reference",
    });
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_${MONTH}`].manualRecoveryRequired).toMatchObject({
      payoutId: "payout_resolve_2",
    });
  });

  it("refuses a stale marker (another payout) and a non-brand caller", async () => {
    const { payoutId } = await seedDuplicateReferenceHold();
    // A second payout record in the same branch-month: the hold names the first.
    savedDocs[`${SETTLEMENT_PAYMENTS}/payout_resolve_other`] = {
      ...savedDocs[`${SETTLEMENT_PAYMENTS}/${payoutId}`],
      id: "payout_resolve_other",
    };

    // Unknown payout / missing confirm / empty reason are typed refusals.
    await expect(
      resolveSettlementReferenceConflict({
        payoutId: "payout_does_not_exist",
        reason: "unknown",
        confirm: true,
        caller: OWNER,
        now: 6000,
      })
    ).rejects.toMatchObject({ code: "SETTLEMENT_PAYOUT_NOT_FOUND", statusCode: 404 });
    await expect(
      resolveSettlementReferenceConflict({
        payoutId,
        reason: "not confirmed",
        confirm: false,
        caller: OWNER,
        now: 6000,
      })
    ).rejects.toMatchObject({ code: "SETTLEMENT_RESOLVE_CONFIRM_REQUIRED", statusCode: 400 });
    await expect(
      resolveSettlementReferenceConflict({
        payoutId,
        reason: "   ",
        confirm: true,
        caller: OWNER,
        now: 6000,
      })
    ).rejects.toMatchObject({ code: "SETTLEMENT_RESOLVE_REASON_REQUIRED", statusCode: 400 });

    await expect(
      resolveSettlementReferenceConflict({
        payoutId: "payout_resolve_other",
        reason: "trying to clear the wrong hold",
        confirm: true,
        caller: OWNER,
        now: 6000,
      })
    ).rejects.toMatchObject({ code: "SETTLEMENT_REFERENCE_CONFLICT_STALE", statusCode: 409 });
    // Refused means untouched: the hold still names the real payout.
    expect(savedDocs[`${SETTLEMENT_PAYMENTS}/${BRANCH}_${MONTH}`].manualRecoveryRequired).toMatchObject({
      payoutId,
      reason: "duplicate_payment_reference",
    });

    await expect(
      resolveSettlementReferenceConflict({
        payoutId,
        reason: "branch owner may not clear a money hold",
        confirm: true,
        caller: BRANCH_OWNER,
        now: 6000,
      })
    ).rejects.toMatchObject({ code: "SETTLEMENT_FORBIDDEN", statusCode: 403 });
  });

  it("refuses a payout while the duplicate hold is open, and proceeds after resolve", async () => {
    const { stmtId, payoutId } = await seedDuplicateReferenceHold();
    const { transport } = createFakeTransport();

    await expect(
      initiateSettlementPayout({ statementId: stmtId, caller: OWNER, transport })
    ).rejects.toMatchObject({ code: "PAYOUT_REVIEW_REQUIRED", statusCode: 409 });

    await resolveSettlementReferenceConflict({
      payoutId,
      reason: "reconciled with the Navsari ledger",
      confirm: true,
      caller: OWNER,
      now: 6000,
    });

    const initiated = await initiateSettlementPayout({ statementId: stmtId, caller: OWNER, transport });
    expect(initiated.payout.status).toBe("processing");
  });
});

it("resumes reconciliation after the persisted cursor instead of re-probing the head", async () => {
  // The fixed 2,000-document pass restarted at the first id every tick, so a
  // larger backlog was re-probed at the head forever and its tail never probed.
  // The walk now persists the last reached id and the next run continues after
  // it; a run that reaches the end clears the cursor (bounded wrap-around).
  enablePayoutsConfig();
  // Isolate from records an earlier case seeded (they share `savedDocs`).
  for (const key of Object.keys(savedDocs)) {
    if (key.startsWith(`${SETTLEMENT_PAYMENTS}/`) || key.startsWith("scheduler_locks/")) {
      delete savedDocs[key];
    }
  }
  for (let i = 1; i <= 6; i += 1) {
    const id = `payout_cursor_${String(i).padStart(2, "0")}`;
    savedDocs[`${SETTLEMENT_PAYMENTS}/${id}`] = {
      id,
      recordType: "payout",
      statementId: `stmt_cursor_${i}`,
      branchId: BRANCH,
      monthKey: NOV.key,
      statementVersion: 1,
      amountPaise: 1000,
      currency: "INR",
      mode: "IMPS",
      purpose: "payout",
      idempotencyKey: `pyx_cursor_${i}`,
      attemptNumber: 1,
      status: "uncertain",
      razorpayPayoutId: `pout_cursor_${i}`,
      beneficiary: {},
      activePayoutId: id,
    };
  }
  const { transport } = createFakeTransport(async () => ({
    statusCode: 404,
    bodyText: "{}",
  }));

  const first = await reconcileUncertainPayouts({ transport, maxTotal: 3, pageSize: 3 });
  expect(first.truncated).toBe(true);
  expect(first.scanned).toBe(3);
  expect(savedDocs[`scheduler_locks/payout-reconcile-cursor`].lastPayoutDocId).toBe(
    "payout_cursor_03",
  );

  const second = await reconcileUncertainPayouts({ transport, maxTotal: 10, pageSize: 10 });
  expect(second.truncated).toBe(false);
  // Only the TAIL is probed: the head is not re-read.
  expect(second.scanned).toBe(3);
  expect(savedDocs[`scheduler_locks/payout-reconcile-cursor`].lastPayoutDocId).toBe("");
});

it("M9: payout webhook rejects non-JSON Content-Type with 415 and missing rawBody with 400", async () => {
  enablePayoutsConfig();
  const body = JSON.stringify({ id: "evt_m9_1", event: "payout.processed", payload: {} });
  const sig = createHmac("sha256", config.razorpayX.webhookSecret).update(body).digest("hex");

  const nonJsonRes = makeMockRes();
  await handleRazorpayXPayoutWebhook(
    {
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-razorpay-signature": sig,
        "x-razorpay-event-id": "evt_m9_1",
      },
      rawBody: Buffer.from(body),
      body: JSON.parse(body),
    } as any,
    nonJsonRes
  );
  expect(nonJsonRes.statusCode).toBe(415);

  const missingRawRes = makeMockRes();
  await handleRazorpayXPayoutWebhook(
    {
      headers: {
        "content-type": "application/json",
        "x-razorpay-signature": sig,
        "x-razorpay-event-id": "evt_m9_2",
      },
      body: JSON.parse(body),
    } as any,
    missingRawRes
  );
  expect(missingRawRes.statusCode).toBe(400);
  expect(missingRawRes.body).toMatchObject({ code: "MISSING_RAW_BODY" });
});
