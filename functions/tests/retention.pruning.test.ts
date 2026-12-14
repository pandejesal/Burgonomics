import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const { captureSnapshot } = vi.hoisted(() => ({
  captureSnapshot: vi.fn(async () => "ops_snapshot"),
}));
// The retention worker pages a failed policy through captureErrorSnapshot;
// mock it so the suite stays hermetic and can assert the stable id.
vi.mock("../src/core/errors", () => ({ captureErrorSnapshot: captureSnapshot }));

import {
  RETENTION_BATCH_LIMIT,
  RETENTION_EXCLUDED,
  RETENTION_OPS_COLLECTION,
  RETENTION_POLICIES,
  isRetentionExcluded,
  pruneOperationalRetentionWorker,
  retentionFailureSnapshotId,
  type RetentionPolicy,
} from "../src/modules/ops/retention";
import { withSchedulerLock } from "../src/core/schedulerLock";

/**
 * Physical retention for replay/snapshot/quote/audit collections. The fake
 * Firestore below implements ONLY the query shape the worker uses (single-field
 * `<` + same-field orderBy + limit + cursor paging) and records every query and
 * batch commit, so the tests pin both the delete decisions and "no protected
 * collection queried".
 */
const NOW = Date.UTC(2026, 11, 8, 4, 15, 0);
const DAY = 24 * 60 * 60 * 1000;

const { lockState, lockDb } = vi.hoisted(() => {
  const lockState = { claimedAtMs: 0 };
  const snapshot = () => ({
    exists: lockState.claimedAtMs > 0,
    data: () => ({ claimedAtMs: lockState.claimedAtMs }),
  });
  const lockDb: any = {
    collection: () => ({ doc: () => ({ get: async () => snapshot() }) }),
    runTransaction: async (fn: any) =>
      fn({
        get: async () => snapshot(),
        set: (_ref: unknown, data: { claimedAtMs: number }) => {
          lockState.claimedAtMs = data.claimedAtMs;
        },
      }),
  };
  return { lockState, lockDb };
});

// The scheduler lock reads the shared client; the worker under test is always
// given an injected fake db, so this mock is used only by the lock-held case.
vi.mock("../src/core/firebase", () => ({ db: lockDb }));

function millisOf(value: unknown): number {
  if (typeof value === "number") return value;
  if (value instanceof Date) return value.getTime();
  if (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { toMillis?: unknown }).toMillis === "function"
  ) {
    return (value as { toMillis: () => number }).toMillis();
  }
  return Number.NaN;
}

interface QueryCall {
  collection: string;
  field: string;
  op: string;
  cutoff: unknown;
  orderByField: string;
  orderDirection: string;
  limit: number;
  usedCursor: boolean;
}

interface SeedDoc {
  id: string;
  data: Record<string, unknown>;
}

function createFakeFirestore(
  seed: Record<string, SeedDoc[]>,
  options: { failCollections?: ReadonlySet<string> } = {}
) {
  const store = new Map<string, Record<string, unknown>>();
  for (const [collection, docs] of Object.entries(seed)) {
    for (const doc of docs) store.set(`${collection}/${doc.id}`, doc.data);
  }
  const queryCalls: QueryCall[] = [];
  const commitSizes: number[] = [];
  const deletedPaths: string[] = [];

  function collection(name: string) {
    let field = "";
    let op = "";
    let cutoff: unknown;
    let orderByField = "";
    let orderDirection = "";
    let limit = Number.MAX_SAFE_INTEGER;
    let after: { id: string; value: number } | undefined;
    const query: any = {
      where(whereField: string, whereOp: string, whereValue: unknown) {
        field = whereField;
        op = whereOp;
        cutoff = whereValue;
        return query;
      },
      orderBy(orderField: string, direction: string) {
        orderByField = orderField;
        orderDirection = direction;
        return query;
      },
      limit(count: number) {
        limit = count;
        return query;
      },
      startAfter(cursor: any) {
        after = { id: String(cursor?.id), value: millisOf(cursor?.data?.()?.[field]) };
        return query;
      },
      async get() {
        queryCalls.push({
          collection: name,
          field,
          op,
          cutoff,
          orderByField,
          orderDirection,
          limit,
          usedCursor: after !== undefined,
        });
        if (options.failCollections?.has(name)) {
          const err: any = new Error(`segment with phone +919000000001 from ${name}`);
          err.code = "permission-denied";
          throw err;
        }
        const rows = [...store.entries()]
          .filter(([path]) => {
            const rest = path.slice(name.length + 1);
            return path.startsWith(`${name}/`) && !rest.includes("/");
          })
          .filter(([, data]) => millisOf(data[field]) < millisOf(cutoff))
          .filter(([path, data]) => {
            if (!after) return true;
            const value = millisOf(data[field]);
            const id = path.slice(name.length + 1);
            // Firestore cursors order by (field, __name__): use the same
            // tie-break so rows sharing a timestamp are never skipped.
            return value > after.value || (value === after.value && id > after.id);
          })
          .sort((a, b) => {
            const byTime = millisOf(a[1][field]) - millisOf(b[1][field]);
            return byTime !== 0 ? byTime : a[0].localeCompare(b[0]);
          })
          .slice(0, limit)
          .map(([path, data]) => {
            const id = path.slice(name.length + 1);
            const ref = { path, id };
            return { id, ref, data: () => data };
          });
        return { docs: rows, empty: rows.length === 0 };
      },
    };
    // Ops run records live on their own collection; the fake exposes the same
    // doc surface so the worker's audit trail is assertable.
    query.doc = (id: string) => {
      const path = `${name}/${id}`;
      return {
        path,
        id,
        get: async () => ({ exists: store.has(path), data: () => store.get(path) }),
        set: async (data: Record<string, unknown>, opts?: { merge?: boolean }) => {
          store.set(
            path,
            opts?.merge ? { ...(store.get(path) ?? {}), ...data } : { ...data }
          );
        },
      };
    };
    return query;
  }

  const db: any = {
    collection,
    batch() {
      const deletes: string[] = [];
      return {
        delete(ref: any) {
          deletes.push(ref.path);
        },
        async commit() {
          commitSizes.push(deletes.length);
          for (const path of deletes) {
            store.delete(path);
            deletedPaths.push(path);
          }
        },
      };
    },
  };
  return { db, store, queryCalls, commitSizes, deletedPaths };
}

/** Row values use the SAME type the real writer uses for that policy. */
function valueFor(policy: RetentionPolicy, ageDays: number): unknown {
  const at = NOW - ageDays * DAY;
  if (policy.fieldType === "epochMs") return at;
  if (policy.rowRule === "timestampObject" || policy.rowRule === "dateOrTimestamp") {
    return { toMillis: () => at };
  }
  return new Date(at);
}

function rowExtras(policy: RetentionPolicy): Record<string, unknown> {
  if (policy.rowRule === "processedWebhook") return { status: "processed" };
  if (policy.rowRule === "unboundExpiredQuote") return { usedByOrderId: null };
  return {};
}

function seedPair(policy: RetentionPolicy): SeedDoc[] {
  return [
    {
      id: "old",
      data: { [policy.field]: valueFor(policy, policy.retentionDays + 1), ...rowExtras(policy) },
    },
    {
      id: "fresh",
      data: { [policy.field]: valueFor(policy, policy.retentionDays - 1), ...rowExtras(policy) },
    },
  ];
}

function seedAllPolicies(): Record<string, SeedDoc[]> {
  return Object.assign({}, ...RETENTION_POLICIES.map((p) => ({ [p.collection]: seedPair(p) })));
}

describe("hardcoded retention allowlist", () => {
  it("pins every reviewed collection, field, age, value type and row rule", () => {
    expect(RETENTION_POLICIES).toEqual([
      { collection: "dispatch_webhook_events", field: "receivedAt", retentionDays: 30, fieldType: "timestamp", rowRule: "processedWebhook" },
      { collection: "porter_webhook_events", field: "receivedAt", retentionDays: 30, fieldType: "timestamp", rowRule: "processedWebhook" },
      { collection: "petpooja_store_status_events", field: "receivedAt", retentionDays: 90, fieldType: "timestamp", rowRule: "timestamp" },
      { collection: "pos_webhook_audits", field: "receivedAt", retentionDays: 180, fieldType: "timestamp", rowRule: "timestamp" },
      { collection: "petpooja_sync_logs", field: "createdAt", retentionDays: 180, fieldType: "timestamp", rowRule: "timestamp" },
      { collection: "delivery_fee_quotes", field: "expiresAt", retentionDays: 7, fieldType: "epochMs", rowRule: "unboundExpiredQuote" },
      { collection: "cash_checkout_attempts", field: "createdAt", retentionDays: 30, fieldType: "timestamp", rowRule: "timestampObject" },
      { collection: "online_checkout_attempts", field: "createdAt", retentionDays: 30, fieldType: "timestamp", rowRule: "timestampObject" },
      { collection: "notification_quarantine", field: "updatedAt", retentionDays: 90, fieldType: "timestamp", rowRule: "timestamp" },
      { collection: "dev_error_snapshots", field: "createdAt", retentionDays: 30, fieldType: "timestamp", rowRule: "timestamp" },
      { collection: "rate_limits", field: "expiresAt", retentionDays: 1, fieldType: "timestamp", rowRule: "dateOrTimestamp" },
    ]);
  });

  it("excludes money, identity, history and audit collections explicitly", () => {
    for (const protectedName of [
      "orders",
      "payments*",
      "refunds",
      "payment_*",
      "coin_transactions",
      "admin_audit_logs",
      "branch_settlements",
      "settlement_*",
      "account_deletion*",
      "users",
      "chats",
      "support_tickets",
      "order_ratings",
      "branches",
      "admins",
    ]) {
      expect(RETENTION_EXCLUDED, protectedName).toContain(protectedName);
    }
    for (const policy of RETENTION_POLICIES) {
      expect(isRetentionExcluded(policy.collection), policy.collection).toBe(false);
    }
    expect(isRetentionExcluded("payments_v2")).toBe(true);
    expect(isRetentionExcluded("settlement_january")).toBe(true);
    expect(isRetentionExcluded("account_deletion_requests")).toBe(true);
    expect(isRetentionExcluded("orders_archive")).toBe(false);
  });
});

describe("pruneOperationalRetentionWorker", () => {
  it("deletes only rows past each cutoff and keeps the newer ones", async () => {
    const fake = createFakeFirestore(seedAllPolicies());
    const summary = await pruneOperationalRetentionWorker({ db: fake.db, now: () => NOW });

    expect(summary.failed).toBe(0);
    expect(summary.deleted).toBe(RETENTION_POLICIES.length);
    for (const policy of RETENTION_POLICIES) {
      expect(fake.store.has(`${policy.collection}/old`), policy.collection).toBe(false);
      expect(fake.store.has(`${policy.collection}/fresh`), policy.collection).toBe(true);
    }
  });

  it("uses one field, ascending order and the reviewed batch limit with no composite query", async () => {
    const fake = createFakeFirestore(seedAllPolicies());
    await pruneOperationalRetentionWorker({ db: fake.db, now: () => NOW });

    expect(fake.queryCalls).toHaveLength(RETENTION_POLICIES.length);
    for (const call of fake.queryCalls) {
      expect(call.op).toBe("<");
      expect(call.field).toBe(call.orderByField);
      expect(call.orderDirection).toBe("asc");
      expect(call.limit).toBe(RETENTION_BATCH_LIMIT);
      expect(call.usedCursor).toBe(false);
    }
  });

  it("keeps bound and malformed quotes, and uses numeric epoch-ms expiry", async () => {
    const fake = createFakeFirestore({
      delivery_fee_quotes: [
        { id: "long_expired", data: { expiresAt: NOW - 8 * DAY, usedByOrderId: null } },
        { id: "just_expired", data: { expiresAt: NOW - 1 * DAY, usedByOrderId: null } },
        { id: "unexpired", data: { expiresAt: NOW + 60 * 60 * 1000, usedByOrderId: null } },
        { id: "bound", data: { expiresAt: NOW - 30 * DAY, usedByOrderId: "ord_bound" } },
        { id: "malformed", data: { expiresAt: "not-a-number", usedByOrderId: null } },
      ],
    });
    const summary = await pruneOperationalRetentionWorker({ db: fake.db, now: () => NOW });

    expect(summary.deleted).toBe(1);
    expect(fake.store.has("delivery_fee_quotes/long_expired")).toBe(false);
    for (const id of ["just_expired", "unexpired", "bound", "malformed"]) {
      expect(fake.store.has(`delivery_fee_quotes/${id}`), id).toBe(true);
    }
    const quoteQuery = fake.queryCalls.find((c) => c.collection === "delivery_fee_quotes");
    expect(quoteQuery?.field).toBe("expiresAt");
    expect(typeof quoteQuery?.cutoff).toBe("number");
    expect(quoteQuery?.cutoff).toBe(NOW - 7 * DAY);
  });

  it("keeps a live rate-limit window and skips epoch-ms numbers", async () => {
    const fake = createFakeFirestore({
      rate_limits: [
        { id: "stale_timestamp", data: { expiresAt: { toMillis: () => NOW - 2 * DAY } } },
        { id: "stale_date", data: { expiresAt: new Date(NOW - 2 * DAY) } },
        { id: "live", data: { expiresAt: new Date(NOW + 10 * 60 * 1000) } },
        { id: "wrong_type", data: { expiresAt: NOW - 2 * DAY } },
      ],
    });
    await pruneOperationalRetentionWorker({ db: fake.db, now: () => NOW });

    expect(fake.store.has("rate_limits/stale_timestamp")).toBe(false);
    expect(fake.store.has("rate_limits/stale_date")).toBe(false);
    expect(fake.store.has("rate_limits/live")).toBe(true);
    expect(fake.store.has("rate_limits/wrong_type")).toBe(true);
    const call = fake.queryCalls.find((c) => c.collection === "rate_limits");
    expect(call?.cutoff).toBeInstanceOf(Date);
    expect(millisOf(call?.cutoff)).toBe(NOW - DAY);
  });

  it("reaps checkout markers only when createdAt is a Firestore Timestamp", async () => {
    const old = NOW - 31 * DAY;
    const live = NOW - 29 * DAY;
    const seed: Record<string, SeedDoc[]> = {
      cash_checkout_attempts: [
        { id: "old_timestamp", data: { createdAt: { toMillis: () => old } } },
        { id: "live_timestamp", data: { createdAt: { toMillis: () => live } } },
        { id: "retire_marker", data: { actorUid: "u1", retiredOrderId: "ord_1" } },
        { id: "number_created", data: { createdAt: old } },
        { id: "date_created", data: { createdAt: new Date(old) } },
      ],
      online_checkout_attempts: [
        { id: "old_timestamp", data: { createdAt: { toMillis: () => old } } },
        { id: "retire_marker", data: { actorUid: "u1", retiredOrderId: "ord_2" } },
      ],
    };
    const fake = createFakeFirestore(seed);
    const summary = await pruneOperationalRetentionWorker({ db: fake.db, now: () => NOW });

    expect(summary.deleted).toBe(2);
    expect(fake.store.has("cash_checkout_attempts/old_timestamp")).toBe(false);
    expect(fake.store.has("online_checkout_attempts/old_timestamp")).toBe(false);
    for (const id of ["live_timestamp", "retire_marker", "number_created", "date_created"]) {
      expect(fake.store.has(`cash_checkout_attempts/${id}`), id).toBe(true);
    }
    expect(fake.store.has("online_checkout_attempts/retire_marker")).toBe(true);
  });

  it("keeps parked webhooks and pages past them to delete processed rows", async () => {
    const fake = createFakeFirestore({
      dispatch_webhook_events: [
        { id: "processed_40d", data: { receivedAt: new Date(NOW - 40 * DAY), status: "processed" } },
        { id: "parked_41d", data: { receivedAt: new Date(NOW - 41 * DAY), status: "parked" } },
        { id: "unmatched_42d", data: { receivedAt: new Date(NOW - 42 * DAY) } },
      ],
    });
    const summary = await pruneOperationalRetentionWorker({
      db: fake.db,
      now: () => NOW,
      batchLimit: 1,
    });

    expect(summary.deleted).toBe(1);
    expect(fake.store.has("dispatch_webhook_events/processed_40d")).toBe(false);
    expect(fake.store.has("dispatch_webhook_events/parked_41d")).toBe(true);
    expect(fake.store.has("dispatch_webhook_events/unmatched_42d")).toBe(true);
    const webhookQueries = fake.queryCalls.filter(
      (c) => c.collection === "dispatch_webhook_events"
    );
    // 3 non-empty pages plus the final empty page that proves the end.
    expect(webhookQueries).toHaveLength(4);
    expect(webhookQueries.slice(1).every((c) => c.usedCursor)).toBe(true);
    expect(fake.commitSizes).toEqual([1]);
  });

  it("skips quarantine rows with no updatedAt", async () => {
    const fake = createFakeFirestore({
      notification_quarantine: [
        { id: "stale", data: { updatedAt: new Date(NOW - 91 * DAY), reason: "x" } },
        { id: "never_updated", data: { reason: "x" } },
      ],
    });
    await pruneOperationalRetentionWorker({ db: fake.db, now: () => NOW });

    expect(fake.store.has("notification_quarantine/stale")).toBe(false);
    expect(fake.store.has("notification_quarantine/never_updated")).toBe(true);
  });

  it("repeats full pages in 400-row batches until the stale head is drained", async () => {
    const docs = Array.from({ length: 850 }, (_, i) => ({
      id: `row_${i}`,
      data: { receivedAt: new Date(NOW - 31 * DAY), status: "processed" },
    }));
    const fake = createFakeFirestore({ dispatch_webhook_events: docs });
    const summary = await pruneOperationalRetentionWorker({ db: fake.db, now: () => NOW });

    expect(summary.deleted).toBe(850);
    expect(fake.commitSizes).toEqual([400, 400, 50]);
    const webhookQueries = fake.queryCalls.filter(
      (c) => c.collection === "dispatch_webhook_events"
    );
    expect(webhookQueries).toHaveLength(3);
    for (const call of webhookQueries) expect(call.limit).toBe(400);
    expect(webhookQueries.slice(1).every((c) => c.usedCursor)).toBe(true);
  });

  it("stops at the per-run cap and reports truncation", async () => {
    const docs = Array.from({ length: 850 }, (_, i) => ({
      id: `row_${i}`,
      data: { receivedAt: new Date(NOW - 31 * DAY), status: "processed" },
    }));
    const fake = createFakeFirestore({ dispatch_webhook_events: docs });
    const logs: string[] = [];
    const summary = await pruneOperationalRetentionWorker({
      db: fake.db,
      now: () => NOW,
      maxDeletesPerRun: 400,
      logger: (line) => logs.push(line),
    });

    expect(summary.deleted).toBe(400);
    expect(summary.policies[0]).toMatchObject({
      collection: "dispatch_webhook_events",
      scanned: 400,
      deleted: 400,
      truncated: true,
      failed: false,
    });
    expect(logs[0]).toContain("truncated true");
    expect(fake.commitSizes).toEqual([400]);
    // Truncation is part of the auditable record, not just a log word.
    const ops = fake.store.get(`${RETENTION_OPS_COLLECTION}/${summary.runId}`) as any;
    expect(ops.policies.dispatch_webhook_events.truncated).toBe(true);
    expect(ops.truncated).toContain("dispatch_webhook_events.receivedAt");
  });

  it("shares the time budget across policies and truncates when it is spent", async () => {
    const docs = Array.from({ length: 500 }, (_, i) => ({
      id: `row_${i}`,
      data: { receivedAt: new Date(NOW - 31 * DAY), status: "processed" },
    }));
    const fake = createFakeFirestore({ dispatch_webhook_events: docs });
    let calls = 0;
    // startedAt, first cutoff and first budget check sit at NOW; the second
    // budget check (after one full batch) is past the 4-minute deadline.
    const now = () => NOW + (calls++ >= 3 ? 10 * 60 * 1000 : 0);
    const summary = await pruneOperationalRetentionWorker({ db: fake.db, now });

    expect(summary.deleted).toBe(400);
    expect(summary.policies[0].truncated).toBe(true);
    expect(summary.policies[1].truncated).toBe(true);
    expect(summary.policies[1].deleted).toBe(0);
  });

  it("isolates a failing policy and still prunes every other collection", async () => {
    captureSnapshot.mockClear();
    const failCollections = new Set(["dispatch_webhook_events"]);
    const fake = createFakeFirestore(seedAllPolicies(), { failCollections });
    const logs: string[] = [];
    const summary = await pruneOperationalRetentionWorker({
      db: fake.db,
      now: () => NOW,
      logger: (line) => logs.push(line),
    });

    expect(summary.failed).toBe(1);
    expect(summary.deleted).toBe(RETENTION_POLICIES.length - 1);
    expect(summary.policies[0]).toMatchObject({ failed: true, deleted: 0, errorCode: "permission-denied" });
    expect(summary.policies.slice(1).every((p) => p.deleted === 1 && !p.failed)).toBe(true);
    // The failed policy raises ONE stable-id snapshot; the rest of the run
    // continues and the ops record keeps the partial run auditable.
    const snapshotId = retentionFailureSnapshotId(
      "dispatch_webhook_events",
      "receivedAt"
    );
    expect(captureSnapshot).toHaveBeenCalledTimes(1);
    expect(captureSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining("dispatch_webhook_events.receivedAt"),
        context: expect.objectContaining({ errorCode: "permission-denied" }),
      }),
      expect.objectContaining({ snapshotId })
    );
    expect(summary.opsRecorded).toBe(true);
    const ops = fake.store.get(`${RETENTION_OPS_COLLECTION}/${summary.runId}`) as any;
    expect(ops).toMatchObject({ failed: 1, deleted: RETENTION_POLICIES.length - 1 });
    expect(ops.policies.dispatch_webhook_events).toMatchObject({
      failed: true,
      errorCode: "permission-denied",
      snapshotId,
    });
    expect(ops.policies.petpooja_store_status_events).toMatchObject({
      deleted: 1,
      truncated: false,
      failed: false,
    });
    // Neither the payload nor the phone number inside the thrown message is
    // allowed into a log line; only the error CODE is reported.
    expect(logs.join("\n")).not.toContain("+919000000001");
    expect(logs.join("\n")).not.toContain("secret");
  });

  it("reports every failed policy instead of throwing away the summary", async () => {
    const failCollections = new Set(RETENTION_POLICIES.map((p) => p.collection));
    const fake = createFakeFirestore({}, { failCollections });
    const summary = await pruneOperationalRetentionWorker({
      db: fake.db,
      now: () => NOW,
      logger: () => {},
    });
    // The worker stays total; the SCHEDULER is what throws (source contract
    // below), so the per-policy counts and ops record survive the failure.
    expect(summary.failed).toBe(RETENTION_POLICIES.length);
    expect(summary.policies.every((p) => p.failed)).toBe(true);
  });

  it("is idempotent: a second run with no new stale rows deletes nothing", async () => {
    const fake = createFakeFirestore(seedAllPolicies());
    const first = await pruneOperationalRetentionWorker({ db: fake.db, now: () => NOW });
    const queriesAfterFirst = fake.queryCalls.length;
    const second = await pruneOperationalRetentionWorker({ db: fake.db, now: () => NOW });

    expect(first.deleted).toBe(RETENTION_POLICIES.length);
    expect(second.deleted).toBe(0);
    expect(second.scanned).toBe(0);
    expect(fake.queryCalls.length - queriesAfterFirst).toBe(RETENTION_POLICIES.length);
  });

  it("does not run while the scheduler lock is held", async () => {
    lockState.claimedAtMs = Date.now();
    const fake = createFakeFirestore(seedAllPolicies());
    let workerCalled = false;
    const { ran, result } = await withSchedulerLock(
      "prune-operational-retention",
      12 * 60 * 60 * 1000,
      async () => {
        workerCalled = true;
        return pruneOperationalRetentionWorker({ db: fake.db, now: () => NOW });
      }
    );

    expect(ran).toBe(false);
    expect(result).toBeUndefined();
    expect(workerCalled).toBe(false);
    expect(fake.deletedPaths).toHaveLength(0);
  });

  it("never queries or deletes a protected collection", async () => {
    const protectedSeed: Record<string, SeedDoc[]> = {
      orders: [{ id: "o1", data: { createdAt: new Date(NOW - 400 * DAY) } }],
      payments_razorpay: [{ id: "p1", data: { createdAt: new Date(NOW - 400 * DAY) } }],
      settlement_january: [{ id: "s1", data: { createdAt: new Date(NOW - 400 * DAY) } }],
      account_deletion_requests: [{ id: "a1", data: { createdAt: new Date(NOW - 400 * DAY) } }],
      users: [{ id: "u1", data: { createdAt: new Date(NOW - 400 * DAY) } }],
      admin_audit_logs: [{ id: "l1", data: { createdAt: new Date(NOW - 400 * DAY) } }],
    };
    const fake = createFakeFirestore({ ...seedAllPolicies(), ...protectedSeed });
    await pruneOperationalRetentionWorker({ db: fake.db, now: () => NOW });

    for (const call of fake.queryCalls) {
      expect(isRetentionExcluded(call.collection)).toBe(false);
    }
    for (const path of fake.deletedPaths) {
      expect(isRetentionExcluded(path.split("/")[0])).toBe(false);
    }
    for (const path of Object.keys(protectedSeed)) {
      expect([...fake.store.keys()].some((p) => p.startsWith(`${path}/`))).toBe(true);
    }
  });

  it("logs only collection names, fields and counters", async () => {
    const fake = createFakeFirestore({
      dev_error_snapshots: [
        {
          id: "snap_1",
          data: { createdAt: new Date(NOW - 31 * DAY), phone: "+919000000001", payload: "SECRET_LOG_PAYLOAD" },
        },
      ],
    });
    const logs: string[] = [];
    await pruneOperationalRetentionWorker({
      db: fake.db,
      now: () => NOW,
      logger: (line) => logs.push(line),
    });

    expect(logs).toHaveLength(RETENTION_POLICIES.length);
    expect(logs.join("\n")).toContain("dev_error_snapshots.createdAt: scanned 1, deleted 1");
    expect(logs.join("\n")).not.toContain("SECRET_LOG_PAYLOAD");
    expect(logs.join("\n")).not.toContain("+919000000001");
  });
});

describe("daily scheduler wiring", () => {
  it("registers guard, scheduler lock and 04:15 IST with no existing schedule changed", () => {
    const source = readFileSync(resolve(process.cwd(), "src/index.ts"), "utf8");
    const anchor = "export const pruneOperationalRetention = onSchedule(";
    expect(source).toContain(anchor);
    const handler = source.slice(source.indexOf(anchor), source.indexOf(anchor) + 1600);
    expect(handler).toContain('schedule: "15 4 * * *"');
    expect(handler).toContain('timeZone: "Asia/Kolkata"');
    expect(handler).toContain("timeoutSeconds: 540");
    expect(handler).toContain("assertScheduledRuntime();");
    expect(handler).toContain("withSchedulerLock(");
    expect(handler).toContain('"prune-operational-retention"');
    expect(handler).toContain("12 * 60 * 60 * 1000");
    expect(handler).toContain("truncated");
    // Any failed policy fails the scheduled run loudly (mirrors settlements).
    expect(handler).toMatch(/if \(summary\.failed > 0\)/);
    expect(handler).toMatch(/throw new Error\(/);
    expect(source).toContain('schedule: "0 3 * * *", // Daily at 3:00 AM IST');
  });
});
