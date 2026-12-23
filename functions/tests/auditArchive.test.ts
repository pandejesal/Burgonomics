import { beforeEach, describe, expect, it, vi } from "vitest";

const { captureSnapshot } = vi.hoisted(() => ({
  captureSnapshot: vi.fn(async () => "ops_snapshot"),
}));

// The ops workers page failures through captureErrorSnapshot; keep the suite
// hermetic and assert the stable ids they pass.
vi.mock("../src/core/errors", () => ({ captureErrorSnapshot: captureSnapshot }));

import {
  AUDIT_AUDIT_LOG_COLLECTION,
  AUDIT_ARCHIVE_COLLECTION,
  AUDIT_LEGAL_HOLD_EXTENSION_DAYS,
  archiveAdminAuditLogsWorker,
} from "../src/modules/ops/auditArchive";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 14, 3, 30, 0);

function millisOf(value: unknown): number {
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

function createFakeDb(seed: Record<string, any>) {
  const store = new Map<string, any>();
  for (const [id, data] of Object.entries(seed)) {
    store.set(`admin_audit_logs/${id}`, { ...data });
  }
  const archiveWrites: string[] = [];
  let failArchive = false;
  const failHotReread = new Set<string>();

  function ref(name: string, id: string) {
    const path = `${name}/${id}`;
    return {
      get: async () => {
        if (name === AUDIT_AUDIT_LOG_COLLECTION && failHotReread.has(id)) {
          throw new Error("hot re-read unavailable");
        }
        return { exists: store.has(path), data: () => store.get(path) };
      },
      set: async (data: Record<string, any>, options?: { merge?: boolean }) => {
        if (name === AUDIT_ARCHIVE_COLLECTION && failArchive) {
          throw new Error("archive unavailable");
        }
        if (name === AUDIT_ARCHIVE_COLLECTION) archiveWrites.push(id);
        store.set(
          path,
          options?.merge ? { ...(store.get(path) ?? {}), ...data } : { ...data }
        );
      },
      delete: async () => {
        store.delete(path);
      },
    };
  }

  function collection(name: string): any {
    let cutoff: unknown;
    let limit = Number.MAX_SAFE_INTEGER;
    let after: any;
    const query: any = {
      doc: (id: string) => ref(name, id),
      where(_field: string, _op: string, value: unknown) {
        cutoff = value;
        return query;
      },
      orderBy() {
        return query;
      },
      limit(count: number) {
        limit = count;
        return query;
      },
      startAfter(doc: any) {
        after = doc;
        return query;
      },
      async get() {
        const rows = [...store.entries()]
          .filter(
            ([path]) =>
              path.startsWith(`${name}/`) &&
              !path.slice(name.length + 1).includes("/")
          )
          .map(([path, data]) => {
            const id = path.slice(name.length + 1);
            return { id, ref: ref(name, id), data: () => data };
          })
          .filter((doc) => millisOf(doc.data().expiresAt) < millisOf(cutoff))
          .sort(
            (a, b) => millisOf(a.data().expiresAt) - millisOf(b.data().expiresAt)
          )
          .filter((doc) => !after || doc.id > after.id)
          .slice(0, limit);
        return { docs: rows };
      },
    };
    return query;
  }

  return {
    db: { collection },
    store,
    archiveWrites,
    failArchive: (value: boolean) => {
      failArchive = value;
    },
    failHotReread: (id: string) => failHotReread.add(id),
  };
}

describe("admin audit archive and legal hold", () => {
  beforeEach(() => {
    captureSnapshot.mockClear();
  });

  it("copies before deleting, keeps unexpired rows, and extends a legal hold", async () => {
    const { db, store, archiveWrites } = createFakeDb({
      expired: { action: "refund_processed", expiresAt: new Date(NOW - DAY) },
      soon: { action: "role_assigned", expiresAt: new Date(NOW + 10 * DAY) },
      held: {
        action: "payout_changed",
        expiresAt: new Date(NOW - DAY),
        legalHold: true,
      },
      legacy: { action: "old_row" },
    });

    const summary = await archiveAdminAuditLogsWorker({
      db,
      now: () => NOW,
      logger: () => undefined,
    });

    expect(summary).toMatchObject({
      scanned: 3,
      archived: 3,
      deleted: 1,
      preArchived: 1,
      heldExtended: 1,
      skipped: 0,
      failed: 0,
    });
    expect(archiveWrites.sort()).toEqual(["expired", "held", "soon"]);
    expect(store.has("admin_audit_logs/expired")).toBe(false);
    expect(store.has("admin_audit_logs/soon")).toBe(true);
    expect(store.has("admin_audit_logs/held")).toBe(true);
    expect(store.has("admin_audit_logs/legacy")).toBe(true);
    expect(store.get("admin_audit_logs_archive/expired")).toMatchObject({
      action: "refund_processed",
      sourceId: "expired",
      legalHold: false,
    });
    // The durable copy must not inherit the hot expiry: it carries a
    // far-future archive bound and keeps the original only as evidence.
    const archive = store.get("admin_audit_logs_archive/expired");
    expect(archive.expiresAt.getTime()).toBeGreaterThan(NOW + 50 * 365 * DAY);
    expect(archive.sourceExpiresAt).toEqual(new Date(NOW - DAY));
    expect(store.get("admin_audit_logs/held").expiresAt.getTime()).toBe(
      NOW + AUDIT_LEGAL_HOLD_EXTENSION_DAYS * DAY
    );
  });

  it("extends a legal hold on observation, BEFORE the row expires", async () => {
    const { db, store } = createFakeDb({
      held: {
        action: "payout_changed",
        // Well inside the 30-day archive window but not expired yet.
        expiresAt: new Date(NOW + 10 * DAY),
        legalHold: true,
      },
    });

    const summary = await archiveAdminAuditLogsWorker({
      db,
      now: () => NOW,
      logger: () => undefined,
    });

    expect(summary.heldExtended).toBe(1);
    expect(summary.failed).toBe(0);
    expect(store.get("admin_audit_logs/held").expiresAt.getTime()).toBe(
      NOW + AUDIT_LEGAL_HOLD_EXTENSION_DAYS * DAY
    );
    // The row is archived but never deleted while held.
    expect(store.has("admin_audit_logs_archive/held")).toBe(true);
    expect(store.has("admin_audit_logs/held")).toBe(true);
  });

  it("dry-run reports what would happen without writing or deleting", async () => {
    const { db, store } = createFakeDb({
      expired: { action: "refund_processed", expiresAt: new Date(NOW - DAY) },
      held: {
        action: "payout_changed",
        expiresAt: new Date(NOW - DAY),
        legalHold: true,
      },
    });

    const summary = await archiveAdminAuditLogsWorker({
      db,
      now: () => NOW,
      dryRun: true,
      logger: () => undefined,
    });

    expect(summary).toMatchObject({
      scanned: 2,
      archived: 0,
      deleted: 0,
      wouldArchive: 2,
      wouldDelete: 1,
      dryRun: true,
    });
    expect(store.has("admin_audit_logs/expired")).toBe(true);
    expect(store.has("admin_audit_logs_archive/expired")).toBe(false);
  });

  it("alerts and fails the run when an expired row cannot be archived, keeping it hot", async () => {
    const { db, store, failArchive } = createFakeDb({
      expired: { action: "refund_processed", expiresAt: new Date(NOW - DAY) },
    });
    failArchive(true);

    await expect(
      archiveAdminAuditLogsWorker({
        db,
        now: () => NOW,
        logger: () => undefined,
      })
    ).rejects.toThrow(/expired row/);

    expect(captureSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringMatching(/could not copy/i),
      }),
      expect.objectContaining({ snapshotId: "ops_audit_archive_copy_failed" })
    );
    // No copy means no delete: the hot row (and its evidence) survives.
    expect(store.has("admin_audit_logs/expired")).toBe(true);
    expect(store.has("admin_audit_logs_archive/expired")).toBe(false);
  });

  it("does not re-copy a row already archived with a TTL-safe marker", async () => {
    const { db, archiveWrites } = createFakeDb({
      soon: { action: "role_assigned", expiresAt: new Date(NOW + 10 * DAY) },
    });
    const first = await archiveAdminAuditLogsWorker({
      db,
      now: () => NOW,
      logger: () => undefined,
    });
    expect(first.archived).toBe(1);

    const second = await archiveAdminAuditLogsWorker({
      db,
      now: () => NOW,
      logger: () => undefined,
    });
    expect(second.archived).toBe(0);
    expect(second.alreadyArchived).toBe(1);
    expect(archiveWrites).toEqual(["soon"]);
  });

  it("pages a TRUNCATED run, not just a log line", async () => {
    // The scan cap counts every row the walk touches (already-archived rows are
    // re-scanned until they expire), so a backlog over the cap can let the TTL
    // policy delete a row before its first copy. That used to be a green log.
    const { db } = createFakeDb({
      a: { action: "a", expiresAt: new Date(NOW - 3 * DAY) },
      b: { action: "b", expiresAt: new Date(NOW - 2 * DAY) },
      c: { action: "c", expiresAt: new Date(NOW - DAY) },
    });
    const summary = await archiveAdminAuditLogsWorker({
      db,
      now: () => NOW,
      maxPerRun: 1,
      logger: () => undefined,
    });
    expect(summary.truncated).toBe(true);
    expect(captureSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/scan cap/i) }),
      expect.objectContaining({ snapshotId: "ops_audit_archive_truncated" }),
    );
  });

  it("keeps the hot row when its freshness cannot be proven before delete", async () => {
    // A page snapshot is stale by the time the copy finishes; a legal hold set
    // concurrently must not race the delete. An unreadable re-read is unproven
    // staleness, so the row stays hot for the next run.
    const { db, store, failHotReread } = createFakeDb({
      expired: { action: "refund_processed", expiresAt: new Date(NOW - DAY) },
    });
    failHotReread("expired");

    const summary = await archiveAdminAuditLogsWorker({
      db,
      now: () => NOW,
      logger: () => undefined,
    });
    expect(summary.archived).toBe(1);
    expect(summary.deleted).toBe(0);
    expect(summary.skipped).toBe(1);
    expect(store.has("admin_audit_logs/expired")).toBe(true);
  });

  it("fails loudly when Firestore is unavailable", async () => {
    await expect(
      archiveAdminAuditLogsWorker({ db: {}, now: () => NOW })
    ).rejects.toThrow("Firestore unavailable");
  });
});
