import { describe, expect, it } from "vitest";
import {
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

  function ref(name: string, id: string) {
    const path = `${name}/${id}`;
    return {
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
  };
}

describe("admin audit archive and legal hold", () => {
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
    expect(store.get("admin_audit_logs/held").expiresAt.getTime()).toBe(
      NOW + AUDIT_LEGAL_HOLD_EXTENSION_DAYS * DAY
    );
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

  it("never deletes a hot row when the archive write fails", async () => {
    const { db, store, failArchive } = createFakeDb({
      expired: { action: "refund_processed", expiresAt: new Date(NOW - DAY) },
    });
    failArchive(true);

    const summary = await archiveAdminAuditLogsWorker({
      db,
      now: () => NOW,
      logger: () => undefined,
    });

    expect(summary.failed).toBe(1);
    expect(summary.deleted).toBe(0);
    expect(store.has("admin_audit_logs/expired")).toBe(true);
    expect(store.has("admin_audit_logs_archive/expired")).toBe(false);
  });

  it("fails loudly when Firestore is unavailable", async () => {
    await expect(
      archiveAdminAuditLogsWorker({ db: {}, now: () => NOW })
    ).rejects.toThrow("Firestore unavailable");
  });
});
