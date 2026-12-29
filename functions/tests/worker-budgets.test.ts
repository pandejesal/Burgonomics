import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * Worker budget & scan-bound regressions:
 *  - runScheduledPayoutsWorker: per-month statement cap fails loudly (never a
 *    silent arbitrary subset) and wall-clock budget defers unstarted payouts.
 *  - runCaptureRecoverySweep: wall-clock budget and page cap bound the sweep and
 *    return an honest summary without throwing mid-write.
 *
 * Fakes reuse the in-memory Firestore / fake RazorpayX transport pattern of
 * `payouts.razorpayx.test.ts` and `regression.capture-alert-retry.test.ts`.
 */
const { savedDocs, mockDb, control, alertSnapshots, limitsRequested } = vi.hoisted(() => {
  process.env.OTP_HMAC_SECRET = "test_otp_worker_budgets";

  const savedDocs: Record<string, any> = {};
  const alertSnapshots: Array<{ snapshot: any; opts: any }> = [];
  const limitsRequested: number[] = [];
  const control: {
    now: number;
    advanceOnPayoutPostMs: number;
    advanceOnProviderFetchMs: number;
    gateway: Record<string, any>;
  } = {
    now: Date.UTC(2026, 10, 10, 12, 0, 0),
    advanceOnPayoutPostMs: 0,
    advanceOnProviderFetchMs: 0,
    gateway: {},
  };

  const DELETE = "__field_delete__";
  const clone = (v: any) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

  const applyWrites = (path: string, data: any, merge: boolean) => {
    const base = merge && savedDocs[path] ? { ...savedDocs[path] } : {};
    for (const [key, value] of Object.entries(data || {})) {
      if (value && typeof value === "object" && (value as any).__delete === true) {
        delete base[key];
      } else if (value && typeof value === "object" && typeof (value as any).__inc === "number") {
        base[key] = (Number(base[key]) || 0) + (value as any).__inc;
      } else if (value && typeof value === "object" && Array.isArray((value as any).__union)) {
        const cur = Array.isArray(base[key]) ? base[key] : [];
        base[key] = [...new Set([...cur, ...(value as any).__union])];
      } else {
        base[key] = clone(value);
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
        ref: docRef(col, id),
        exists: Object.prototype.hasOwnProperty.call(savedDocs, path),
        data: () => clone(savedDocs[path]),
      }),
      set: async (data: any, opts?: any) => applyWrites(path, data, !!opts?.merge),
      create: async (data: any) => {
        if (Object.prototype.hasOwnProperty.call(savedDocs, path)) {
          throw new Error(`ALREADY_EXISTS: ${path}`);
        }
        applyWrites(path, data, false);
      },
      update: async (data: any) => applyWrites(path, data, true),
      delete: async () => {
        delete savedDocs[path];
      },
    };
  };

  const toMillis = (value: any): number => {
    if (value === null || value === undefined) return NaN;
    if (typeof value === "number") return value;
    if (typeof value?.toMillis === "function") return Number(value.toMillis());
    return Number(new Date(value));
  };
  const getByPath = (obj: any, field: string) =>
    Object.prototype.hasOwnProperty.call(obj || {}, field)
      ? obj[field]
      : field.split(".").reduce((node: any, key: string) => node?.[key], obj);

  const matches = (data: any, filters: any[]) =>
    filters.every(({ field, op, value }) => {
      const actual = getByPath(data, field);
      if (op === "==") return actual === value;
      if (op === ">=") return toMillis(actual) >= toMillis(value);
      if (op === "<=") return toMillis(actual) <= toMillis(value);
      if (op === "<") return toMillis(actual) < toMillis(value);
      if (op === ">") return toMillis(actual) > toMillis(value);
      if (op === "in") return Array.isArray(value) && value.includes(actual);
      return false;
    });

  const makeQuery = (
    col: string,
    filters: any[] = [],
    max = Infinity,
    after?: string,
    sortField?: string,
    sortDir: "asc" | "desc" = "asc"
  ): any => {
    const self: any = {
      where: (field: string, op: string, value: any) =>
        makeQuery(col, [...filters, { field, op, value }], max, after, sortField, sortDir),
      orderBy: (field: any, dir?: "asc" | "desc") => {
        const name =
          typeof field === "string"
            ? field
            : field?.segments?.join(".") || "__name__";
        return makeQuery(col, filters, max, after, name, dir === "desc" ? "desc" : "asc");
      },
      limit: (n: number) => {
        limitsRequested.push(n);
        return makeQuery(col, filters, n, after, sortField, sortDir);
      },
      startAfter: (docOrId: any) =>
        makeQuery(
          col,
          filters,
          max,
          typeof docOrId === "string" ? docOrId : String(docOrId?.id ?? ""),
          sortField,
          sortDir
        ),
      count: () => ({
        get: async () => ({
          data: () => ({
            count: Object.keys(savedDocs)
              .filter((p) => p.startsWith(`${col}/`))
              .map((p) => savedDocs[p])
              .filter((d) => matches(d, filters)).length,
          }),
        }),
      }),
      get: async () => {
        const paths = Object.keys(savedDocs)
          .filter((path) => path.startsWith(`${col}/`))
          .filter((path) => matches(savedDocs[path] || {}, filters))
          .sort((a, b) => {
            if (sortField && sortField !== "__name__" && sortField !== "id") {
              const va = toMillis(getByPath(savedDocs[a], sortField));
              const vb = toMillis(getByPath(savedDocs[b], sortField));
              const na = Number.isFinite(va) ? va : 0;
              const nb = Number.isFinite(vb) ? vb : 0;
              if (na !== nb) return sortDir === "desc" ? nb - na : na - nb;
            }
            const ida = a.slice(col.length + 1);
            const idb = b.slice(col.length + 1);
            return ida < idb ? -1 : ida > idb ? 1 : 0;
          });
        let pagePaths = paths;
        if (after) {
          const idx = paths.findIndex((p) => p.slice(col.length + 1) === after);
          pagePaths = idx >= 0 ? paths.slice(idx + 1) : paths.filter((p) => p.slice(col.length + 1) > after);
        }
        const selected = pagePaths.slice(0, max === Infinity ? undefined : max);
        const docs = selected.map((path) => {
          const id = path.slice(col.length + 1);
          return { id, ref: docRef(col, id), data: () => clone(savedDocs[path]), exists: true };
        });
        return { empty: docs.length === 0, docs, size: docs.length };
      },
    };
    return self;
  };

  const mockDb: any = {
    collection: (col: string) => ({
      ...makeQuery(col),
      doc: (id?: string) => docRef(col, id || `auto_${Object.keys(savedDocs).length}`),
      add: async (data: any) => {
        const id = `auto_${Object.keys(savedDocs).length}`;
        applyWrites(`${col}/${id}`, data, false);
        return { id };
      },
    }),
    runTransaction: async (fn: any) => {
      const pending: Array<() => void> = [];
      const tx = {
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) =>
          void pending.push(() => applyWrites(ref.path, data, !!opts?.merge)),
        update: (ref: any, data: any) => void pending.push(() => applyWrites(ref.path, data, true)),
        create: (ref: any, data: any) =>
          void pending.push(() => {
            if (!Object.prototype.hasOwnProperty.call(savedDocs, ref.path)) applyWrites(ref.path, data, false);
          }),
        delete: (ref: any) =>
          void pending.push(() => {
            delete savedDocs[ref.path];
          }),
      };
      const result = await fn(tx);
      for (const write of pending) write();
      return result;
    },
  };

  return { savedDocs, mockDb, control, alertSnapshots, limitsRequested };
});

vi.mock("../src/core/firebase", () => ({ db: mockDb }));

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => ({ __inc: n }),
    delete: () => ({ __delete: true }),
    arrayUnion: (i: any) => ({ __union: [i] }),
  };
  class FieldPath {
    segments: string[];
    constructor(...segments: string[]) {
      this.segments = segments;
    }
    static documentId() {
      return new FieldPath("__name__");
    }
  }
  const f: any = vi.fn(() => mockDb);
  f.FieldValue = FieldValue;
  f.FieldPath = FieldPath;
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

vi.mock("../src/core/errors", async (io) => ({
  ...(await io<any>()),
  captureErrorSnapshot: vi.fn(async (snapshot: any, opts: any) => {
    alertSnapshots.push({ snapshot, opts });
    return "snap_budget_test";
  }),
}));

vi.mock("../src/modules/payments/razorpayClient", () => ({
  getRazorpayClient: () => ({
    payments: {
      fetch: vi.fn(async (id: string) => {
        if (control.advanceOnProviderFetchMs) control.now += control.advanceOnProviderFetchMs;
        return control.gateway[id] ?? null;
      }),
    },
  }),
  getRazorpayKeyId: () => "rzp_test_worker_budgets",
}));

import { config } from "../src/config/env";
import type { RazorpayXRequest, RazorpayXTransport } from "../src/modules/payouts/payoutClient";
import {
  PayoutError,
  runScheduledPayoutsWorker,
} from "../src/modules/payouts/payoutService";
import {
  runCaptureRecoverySweep,
} from "../src/modules/payments/settlementCaptureRecovery";
import {
  SETTLEMENT_PAYMENTS,
  SETTLEMENT_STATEMENTS,
  SETTLEMENT_VERSIONS,
} from "../src/modules/settlements/settlementService";
import { settlementMonthBounds } from "../src/modules/settlements/settlementMath";

const MONTH = "2026-11";
const NOV = settlementMonthBounds(MONTH);
const HOUR_MS = 3_600_000;

function enablePayoutScheduler() {
  config.razorpayX.enabled = true;
  config.razorpayX.schedulerEnabled = true;
  config.razorpayX.keyId = "rzp_live_payouts_key";
  config.razorpayX.keySecret = "payouts_secret_value";
  config.razorpayX.webhookSecret = "payouts_webhook_secret_only";
  config.razorpayX.accountNumber = "2323230041626905";
}

function seedStatement(branchId: string, overrides: Record<string, any> = {}) {
  const version = overrides.version ?? 1;
  const id = overrides.id ?? `${branchId}_${MONTH}_v001`;
  savedDocs[`${SETTLEMENT_STATEMENTS}/${id}`] = {
    id,
    branchId,
    branchName: `Branch ${branchId}`,
    monthKey: MONTH,
    monthStartMs: NOV.startMs,
    monthEndMs: NOV.endMs,
    monthClosed: true,
    version,
    currency: "INR",
    netPayablePaise: 50000,
    priorSettledNetPaise: 0,
    outstandingPaise: 50000,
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
  savedDocs[`${SETTLEMENT_VERSIONS}/${branchId}_${MONTH}`] = {
    branchId,
    monthKey: MONTH,
    latestVersion: overrides.latestVersion ?? version,
  };
  savedDocs[`branch_secrets/${branchId}`] = {
    beneficiaryName: `${branchId} Franchise LLP`,
    accountNumber: "123456789012",
    ifsc: "HDFC0001234",
    bankUpdatedAt: 1700000000000,
    bankUpdatedByUid: "u_owner",
  };
  return id;
}

function createFakeTransport(): { transport: RazorpayXTransport; calls: RazorpayXRequest[] } {
  const calls: RazorpayXRequest[] = [];
  let seq = 0;
  const transport: RazorpayXTransport = async (req) => {
    calls.push(req);
    seq += 1;
    if (req.method === "POST" && req.path === "/v1/contacts") {
      return { statusCode: 200, bodyText: JSON.stringify({ id: `cont_${seq}`, entity: "contact" }) };
    }
    if (req.method === "POST" && req.path === "/v1/fund_accounts") {
      return { statusCode: 200, bodyText: JSON.stringify({ id: `fa_${seq}`, entity: "fund_account" }) };
    }
    if (req.method === "POST" && req.path === "/v1/payouts") {
      const parsed = JSON.parse(req.body || "{}");
      if (control.advanceOnPayoutPostMs) control.now += control.advanceOnPayoutPostMs;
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
        bodyText: JSON.stringify({ id, entity: "payout", status: "processing", utr: null }),
      };
    }
    return { statusCode: 404, bodyText: JSON.stringify({ error: { description: "Not found" } }) };
  };
  return { transport, calls };
}

function seedStaleOrder(index: number): string {
  const orderId = `ord_${String(index).padStart(4, "0")}`;
  const paymentId = `pay_budget_${index}`;
  const createdAt = control.now - 3 * HOUR_MS + index; // monotonic with id order
  savedDocs[`orders/${orderId}`] = {
    id: orderId,
    branchId: "br_cap",
    createdAt,
    paymentChannel: "razorpay",
    paymentStatus: "pending",
    payment: { razorpayPaymentId: paymentId, status: "pending" },
    settlementCaptureState: "unknown",
    settlementCaptureUnresolved: true,
  };
  control.gateway[paymentId] = {
    id: paymentId,
    status: "authorized",
    captured: false,
    created_at: Math.floor(createdAt / 1000),
  };
  return orderId;
}

const payoutPostCount = (calls: RazorpayXRequest[]) =>
  calls.filter((c) => c.method === "POST" && c.path === "/v1/payouts").length;

const openIssueCount = () =>
  Object.keys(savedDocs).filter(
    (k) => k.startsWith("settlement_capture_issues/") && savedDocs[k]?.status === "open"
  ).length;

describe("worker budgets and scan bounds", () => {
  const savedConfig = { ...config.razorpayX };

  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    for (const key of Object.keys(control.gateway)) delete control.gateway[key];
    alertSnapshots.length = 0;
    limitsRequested.length = 0;
    control.now = Date.UTC(2026, 10, 10, 12, 0, 0);
    control.advanceOnPayoutPostMs = 0;
    control.advanceOnProviderFetchMs = 0;
    Object.assign(config.razorpayX, savedConfig);
    vi.spyOn(Date, "now").mockImplementation(() => control.now);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Object.assign(config.razorpayX, savedConfig);
  });

  it("payout worker completes every statement when well inside the deadline budget", async () => {
    enablePayoutScheduler();
    const ids = ["br_a", "br_b", "br_c"].map((b) => seedStatement(b));
    const { transport, calls } = createFakeTransport();

    const result = await runScheduledPayoutsWorker({ monthKey: MONTH, db: mockDb, transport });

    expect(payoutPostCount(calls)).toBe(3);
    expect([...result.paid, ...result.inFlight].sort()).toEqual([...ids].sort());
    expect(result.deferred).toBe(0);
    expect(result.budgetExhausted).toBe(false);
    // .limit(MAX_STATEMENT_SCAN + 1) is applied to the statement scan
    expect(limitsRequested).toContain(501);
  });

  it("payout worker stops cleanly at its deadline before initiating further payouts and records deferred", async () => {
    enablePayoutScheduler();
    const ids = ["br_a", "br_b", "br_c", "br_d"].map((b) => seedStatement(b));
    const { transport, calls } = createFakeTransport();
    // Each started payout advances wall clock by 4 min: payout 1 leaves 4 min
    // (< 7 min, starts payout 2); payout 2 pushes elapsed to 8 min (> 7 min,
    // defers payouts 3 and 4).
    control.advanceOnPayoutPostMs = 4 * 60_000;

    const result = await runScheduledPayoutsWorker({ monthKey: MONTH, db: mockDb, transport });

    expect(payoutPostCount(calls)).toBe(2);
    expect(result.paid.length + result.inFlight.length).toBe(2);
    expect(result.deferred).toBe(2);
    expect(result.budgetExhausted).toBe(true);
    expect(result.failed).toEqual([]);

    // The payouts already initiated finished cleanly (claim + HTTP + status update committed).
    const payoutRecords = Object.keys(savedDocs).filter(
      (k) => k.startsWith(`${SETTLEMENT_PAYMENTS}/payout_`) && savedDocs[k]?.recordType === "payout"
    );
    expect(payoutRecords.length).toBe(2);
  });

  it("payout worker refuses to start on budget already exhausted before the first payout", async () => {
    enablePayoutScheduler();
    seedStatement("br_a");
    seedStatement("br_b");
    const { transport, calls } = createFakeTransport();
    // Advance clock during reconciliation's cursor write by wrapping set once.
    control.advanceOnPayoutPostMs = 0;
    // Burn > 7 min before first initiateSettlementPayout via a tiny query wrapper.
    const origCollection = mockDb.collection;
    let burned = false;
    mockDb.collection = (col: string) => {
      const c = origCollection(col);
      if (col === SETTLEMENT_STATEMENTS && !burned) {
        burned = true;
        control.now += 8 * 60_000;
      }
      return c;
    };
    try {
      const result = await runScheduledPayoutsWorker({ monthKey: MONTH, db: mockDb, transport });
      expect(payoutPostCount(calls)).toBe(0);
      expect(result.paid).toEqual([]);
      expect(result.inFlight).toEqual([]);
      expect(result.deferred).toBe(2);
      expect(result.budgetExhausted).toBe(true);
    } finally {
      mockDb.collection = origCollection;
    }
  });

  it("payout statement scan cap throws a typed PayoutError and pays nothing when a month exceeds 500 docs", async () => {
    enablePayoutScheduler();
    for (let i = 0; i < 501; i += 1) {
      seedStatement(`br_${String(i).padStart(4, "0")}`);
    }
    const { transport, calls } = createFakeTransport();

    let caught: unknown;
    try {
      await runScheduledPayoutsWorker({ monthKey: MONTH, db: mockDb, transport });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(PayoutError);
    expect((caught as PayoutError).code).toBe("PAYOUT_STATEMENT_SCAN_TRUNCATED");
    expect(payoutPostCount(calls)).toBe(0);
    expect(limitsRequested).toContain(501);
  });

  it("capture recovery sweep behaves identically on a small backlog and returns a clean summary", async () => {
    const o1 = seedStaleOrder(0);
    const o2 = seedStaleOrder(1);
    // One lightweight regenerationPending row exercises the retry lane cleanly.
    savedDocs["settlement_capture_issues/retry_only_1"] = {
      orderId: "retry_only_1",
      regenerationPending: true,
    };

    const summary = await runCaptureRecoverySweep();

    expect(summary).toEqual({
      budgetExhausted: false,
      deferred: 0,
      pagesScanned: 1,
      retriesAttempted: 1,
    });
    expect(alertSnapshots).toHaveLength(2);
    for (const id of [o1, o2]) {
      const issue = savedDocs[`settlement_capture_issues/${id}`];
      expect(issue).toMatchObject({ status: "open", attempts: 1 });
      expect(typeof issue.lastAlertedAtMs).toBe("number");
    }

    // Second immediate sweep is TTL-gated just as before.
    const second = await runCaptureRecoverySweep();
    expect(second.budgetExhausted).toBe(false);
    expect(alertSnapshots).toHaveLength(2);
  });

  it("capture recovery sweep stops at the hard page cap (5 pages of 50) and flags budgetExhausted without throwing", async () => {
    for (let i = 0; i < 300; i += 1) seedStaleOrder(i);

    const summary = await runCaptureRecoverySweep();

    expect(summary.pagesScanned).toBe(5);
    expect(summary.budgetExhausted).toBe(true);
    // Exactly 5 pages x 50 orders were examined and opened; page 6 untouched.
    expect(openIssueCount()).toBe(250);
    expect(savedDocs["settlement_capture_issues/ord_0249"]).toBeDefined();
    expect(savedDocs["settlement_capture_issues/ord_0250"]).toBeUndefined();
  });

  it("capture recovery sweep stops on wall-clock budget mid-page without abandoning in-flight writes", async () => {
    for (let i = 0; i < 60; i += 1) seedStaleOrder(i);
    // Each provider fetch advances wall clock by 125s: after 2 fetches elapsed
    // is 250s (> 240s budget), so doc 3 is never started.
    control.advanceOnProviderFetchMs = 125_000;

    const summary = await runCaptureRecoverySweep();

    expect(summary.budgetExhausted).toBe(true);
    expect(summary.pagesScanned).toBe(1);
    // 48 known unprocessed rows left on page 1 (page 2's 10 rows were never read).
    expect(summary.deferred).toBe(48);
    expect(openIssueCount()).toBe(2);
    // Both completed issues were fully written and stamped (no half-finished write).
    for (const id of ["ord_0000", "ord_0001"]) {
      const issue = savedDocs[`settlement_capture_issues/${id}`];
      expect(issue).toMatchObject({ status: "open", attempts: 1 });
      expect(typeof issue.lastAlertedAtMs).toBe("number");
    }
    expect(savedDocs["settlement_capture_issues/ord_0002"]).toBeUndefined();
  });
});
