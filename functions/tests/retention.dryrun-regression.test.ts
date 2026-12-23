import { describe, expect, it, vi } from "vitest";

/**
 * Regression: (1) both irreversible retention workers had no dry-run mode,
 * so there was no way to preview delete/anonymise counts without mutating;
 * (2) one malformed row (throwing Timestamp accessor / throwing data())
 * aborted the whole policy/collection and, in ageRetention, discarded the
 * already-staged batch — blocking that collection on every subsequent run.
 */
const { placeholderDb } = vi.hoisted(() => ({ placeholderDb: { collection: () => ({}) } }));

vi.mock("../src/core/firebase", () => ({
  db: placeholderDb,
  auth: { revokeRefreshTokens: vi.fn(async () => {}) },
}));

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_SERVER_TS",
    delete: () => "__DELETE__",
    increment: (n: number) => n,
  };
  const FieldPath = { documentId: () => "__name__" };
  const firestoreFn: any = vi.fn(() => placeholderDb);
  firestoreFn.FieldValue = FieldValue;
  firestoreFn.FieldPath = FieldPath;
  const storageFn: any = vi.fn(() => ({
    bucket: () => ({ name: "mock.firebasestorage.app", deleteFiles: vi.fn(async () => [[]]) }),
  }));
  return {
    default: { firestore: firestoreFn, FieldValue, FieldPath, storage: storageFn },
    firestore: firestoreFn,
    FieldValue,
    FieldPath,
    storage: storageFn,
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

import { pruneOperationalRetentionWorker } from "../src/modules/ops/retention";
import { anonymiseAgedRecordsWorker } from "../src/modules/ops/ageRetention";

const NOW = Date.UTC(2026, 11, 8, 4, 15, 0);
const DAY = 24 * 60 * 60 * 1000;
const DELETE_TOKEN = "__DELETE__";

function millisOf(value: unknown): number {
  try {
    if (typeof value === "number") return value;
    if (value instanceof Date) return value.getTime();
    if (
      value !== null &&
      typeof value === "object" &&
      typeof (value as { toMillis?: unknown }).toMillis === "function"
    ) {
      return (value as { toMillis: () => number }).toMillis();
    }
  } catch {
    return Number.NEGATIVE_INFINITY;
  }
  return Number.NaN;
}

// ---- retention fake (query shape only) ----
function createRetentionFake(seed: Record<string, Array<{ id: string; data: any }>>) {
  const store = new Map<string, any>();
  for (const [c, docs] of Object.entries(seed)) {
    for (const d of docs) store.set(`${c}/${d.id}`, d.data);
  }
  const commitSizes: number[] = [];
  function collection(name: string) {
    let field = "";
    let cutoff: unknown;
    let limit = Number.MAX_SAFE_INTEGER;
    let after: { id: string; value: number } | undefined;
    const query: any = {
      where(f: string, _op: string, v: unknown) {
        field = f;
        cutoff = v;
        return query;
      },
      orderBy() {
        return query;
      },
      limit(n: number) {
        limit = n;
        return query;
      },
      startAfter(cursor: any) {
        after = { id: String(cursor?.id), value: millisOf(cursor?.data?.()?.[field]) };
        return query;
      },
      async get() {
        const rows = [...store.entries()]
          .filter(([p]) => p.startsWith(`${name}/`) && !p.slice(name.length + 1).includes("/"))
          .filter(([, data]) => millisOf(data[field]) < millisOf(cutoff))
          .filter(([p, data]) => {
            if (!after) return true;
            const value = millisOf(data[field]);
            const id = p.slice(name.length + 1);
            return value > after.value || (value === after.value && id > after.id);
          })
          .sort((a, b) => {
            const byTime = millisOf(a[1][field]) - millisOf(b[1][field]);
            return byTime !== 0 ? byTime : a[0].localeCompare(b[0]);
          })
          .slice(0, limit)
          .map(([p, data]) => {
            const id = p.slice(name.length + 1);
            return { id, ref: { path: p, id }, data: () => data };
          });
        return { docs: rows, empty: rows.length === 0 };
      },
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
          for (const p of deletes) store.delete(p);
        },
      };
    },
  };
  return { db, store, commitSizes };
}

// ---- age-retention fake ----
function applyMerge(target: any, patch: Record<string, any>): any {
  const next = target ? { ...target } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === DELETE_TOKEN) delete next[key];
    else if (
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      Object.values(value).includes(DELETE_TOKEN)
    ) {
      const nested: Record<string, any> = { ...(next[key] || {}) };
      for (const [innerKey, innerValue] of Object.entries(value)) {
        if (innerValue === DELETE_TOKEN) delete nested[innerKey];
        else nested[innerKey] = innerValue;
      }
      next[key] = nested;
    } else next[key] = value;
  }
  return next;
}

interface AgeSeedDoc {
  id: string;
  data: any;
  throwOnData?: boolean;
}

function createAgeFake(seed: Record<string, AgeSeedDoc[]>) {
  const store = new Map<string, any>();
  for (const [c, docs] of Object.entries(seed)) {
    for (const d of docs) store.set(`${c}/${d.id}`, { ...d.data });
  }
  const commitSizes: number[] = [];
  function collection(name: string) {
    let cutoff: unknown;
    let limit = Number.MAX_SAFE_INTEGER;
    let after: { id: string; value: number } | undefined;
    const query: any = {
      doc(id: string) {
        const path = `${name}/${id}`;
        return {
          path,
          id,
          set: async (data: any, opts?: any) => {
            store.set(path, opts?.merge ? applyMerge(store.get(path), data) : { ...data });
          },
          get: async () => ({ exists: store.has(path), data: () => store.get(path) }),
        };
      },
      where(_f: string, _op: string, v: unknown) {
        cutoff = v;
        return query;
      },
      orderBy() {
        return query;
      },
      limit(n: number) {
        limit = n;
        return query;
      },
      startAfter(cursor: any) {
        after = { id: String(cursor?.id), value: millisOf(cursor?.data?.()?.createdAt) };
        return query;
      },
      async get() {
        const rows = [...store.entries()]
          .filter(([p]) => p.startsWith(`${name}/`) && !p.slice(name.length + 1).includes("/"))
          .filter(([, data]) => millisOf(data.createdAt) < millisOf(cutoff))
          .filter(([p, data]) => {
            if (!after) return true;
            const value = millisOf(data.createdAt);
            const id = p.slice(name.length + 1);
            return value > after.value || (value === after.value && id > after.id);
          })
          .sort((a, b) => {
            const byTime = millisOf(a[1].createdAt) - millisOf(b[1].createdAt);
            return byTime !== 0 ? byTime : a[0].localeCompare(b[0]);
          })
          .slice(0, limit)
          .map(([p, data]) => {
            const id = p.slice(name.length + 1);
            const seedDoc = (seed[name] ?? []).find((d) => d.id === id);
            return {
              id,
              ref: { path: p, id },
              data: seedDoc?.throwOnData
                ? () => {
                    throw new Error("poison row");
                  }
                : () => data,
            };
          });
        return { docs: rows, empty: rows.length === 0 };
      },
    };
    return query;
  }
  const db: any = {
    collection,
    batch() {
      const writes: Array<() => void> = [];
      return {
        set(ref: any, patch: any) {
          writes.push(() => store.set(ref.path, applyMerge(store.get(ref.path), patch)));
        },
        async commit() {
          commitSizes.push(writes.length);
          for (const w of writes) w();
        },
      };
    },
  };
  return { db, store, commitSizes };
}

function yearsAgo(years: number): Date {
  const d = new Date(NOW);
  d.setFullYear(d.getFullYear() - years);
  return d;
}

describe("retention dry-run", () => {
  it("counts would-deletes, deletes nothing, and a live run still works", async () => {
    const fake = createRetentionFake({
      dispatch_webhook_events: [
        { id: "processed_old", data: { receivedAt: new Date(NOW - 40 * DAY), status: "processed" } },
        { id: "parked_old", data: { receivedAt: new Date(NOW - 41 * DAY), status: "parked" } },
        { id: "processed_fresh", data: { receivedAt: new Date(NOW - DAY), status: "processed" } },
      ],
    });
    const dry = await pruneOperationalRetentionWorker({
      db: fake.db,
      now: () => NOW,
      dryRun: true,
      logger: () => {},
    });
    expect(dry.dryRun).toBe(true);
    expect(dry.deleted).toBe(0);
    expect(dry.wouldDelete).toBe(1);
    expect(fake.commitSizes).toEqual([]);
    expect(fake.store.has("dispatch_webhook_events/processed_old")).toBe(true);

    const live = await pruneOperationalRetentionWorker({
      db: fake.db,
      now: () => NOW,
      logger: () => {},
    });
    expect(live.deleted).toBe(1);
    expect(fake.store.has("dispatch_webhook_events/processed_old")).toBe(false);
    expect(fake.store.has("dispatch_webhook_events/parked_old")).toBe(true);
  });

  it("skips a row whose Timestamp accessor throws instead of failing the policy", async () => {
    const fake = createRetentionFake({
      dispatch_webhook_events: [
        {
          id: "poison",
          data: {
            receivedAt: {
              toMillis: () => {
                throw new Error("corrupt timestamp");
              },
            },
            status: "processed",
          },
        },
        { id: "processed_old", data: { receivedAt: new Date(NOW - 40 * DAY), status: "processed" } },
      ],
    });
    const summary = await pruneOperationalRetentionWorker({
      db: fake.db,
      now: () => NOW,
      logger: () => {},
    });
    expect(summary.failed).toBe(0);
    expect(summary.deleted).toBe(1);
    expect(fake.store.has("dispatch_webhook_events/poison")).toBe(true);
    expect(fake.store.has("dispatch_webhook_events/processed_old")).toBe(false);
  });
});

describe("age retention dry-run + poison row", () => {
  it("dry-run counts would-anonymise and writes nothing (no patches, no ops doc)", async () => {
    const fake = createAgeFake({
      support_tickets: [
        { id: "old_ticket", data: { createdAt: yearsAgo(4), customerName: "Ada Lovelace" } },
      ],
      orders: [
        { id: "old_order", data: { createdAt: yearsAgo(9), customerName: "Ada Lovelace" } },
      ],
    });
    const summary = await anonymiseAgedRecordsWorker({
      db: fake.db,
      now: () => NOW,
      dryRun: true,
      logger: () => {},
    });
    expect(summary.dryRun).toBe(true);
    expect(summary.anonymised).toBe(0);
    expect(summary.wouldAnonymise).toBe(2);
    expect(summary.opsRecorded).toBe(false);
    expect(fake.commitSizes).toEqual([]);
    expect(fake.store.get("support_tickets/old_ticket").customerName).toBe("Ada Lovelace");
    expect(fake.store.get("support_tickets/old_ticket").piiAnonymisedAt).toBeUndefined();
    expect([...fake.store.keys()].some((k) => k.startsWith("ops_age_retention_runs/"))).toBe(false);
    // A dry run must not own the production cursor: rows it never anonymised
    // must still be reached by the next REAL run.
    expect(fake.store.has("scheduler_locks/age-retention-cursors")).toBe(false);
  });

  it("a throwing data() row is skipped and does not discard the staged batch", async () => {
    const fake = createAgeFake({
      support_tickets: [
        {
          id: "poison",
          data: { createdAt: yearsAgo(6), customerName: "Poison Person" },
          throwOnData: true,
        },
        { id: "old_ticket", data: { createdAt: yearsAgo(4), customerName: "Ada Lovelace" } },
      ],
      orders: [],
    });
    const summary = await anonymiseAgedRecordsWorker({
      db: fake.db,
      now: () => NOW,
      logger: () => {},
    });
    expect(summary.failed).toBe(0);
    expect(summary.anonymised).toBe(1);
    expect(fake.commitSizes).toEqual([1]);
    expect(fake.store.get("support_tickets/old_ticket").piiAnonymisedAt).toBe("MOCK_SERVER_TS");
    expect(fake.store.get("support_tickets/poison").customerName).toBe("Poison Person");
  });
});
