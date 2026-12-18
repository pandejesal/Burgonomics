import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * W8-R6-F2 (P2) — a scan fault must not mint a random alert document per tick.
 *
 * `readScanPage` / `readPendingFollowUpPage` used to call `captureErrorSnapshot`
 * with `severity: "high"` and NO snapshot id. A single persistent
 * index/rules/credential fault therefore produced a NEW random `err_<ts>_<rand>`
 * document — and a developer page — for every lane on every tick (five lanes
 * every five minutes, for ever).
 *
 * The fix classifies the Firestore status exactly like
 * `petpooja.scheduler.captureScanFaultSnapshot`:
 *  - PERMANENT (3/7/9/16) -> HIGH with the deterministic per-lane id
 *    `capture_recovery_scan_perm_<lane>` (one document per lane, one page);
 *  - TRANSIENT (4/10/13/14) / unknown -> log-only, no snapshot and no page.
 *
 * The fake `captureErrorSnapshot` below dedupes by snapshot id exactly like the
 * real writer (same document id), so "one fault, one snapshot across ticks" is
 * proven at the identity level rather than by call count.
 */
const { mockDb, snapshots, control } = vi.hoisted(() => {
  const snapshots = new Map<string, any>();
  const control: any = {
    /** Numeric gRPC status the fake query throws, or null for a healthy read. */
    ordersFault: 9 as number | null,
    pendingFault: 14 as number | null,
  };

  const query = (lane: string): any => {
    const q: any = {
      where: () => q,
      orderBy: () => q,
      startAfter: () => q,
      limit: () => q,
      get: async () => {
        const code = lane === "orders" ? control.ordersFault : control.pendingFault;
        if (code !== null) {
          const err: any = new Error(
            lane === "orders"
              ? "FAILED_PRECONDITION: the query requires an index"
              : "UNAVAILABLE: datastore unavailable"
          );
          err.code = code;
          throw err;
        }
        return { empty: true, size: 0, docs: [] };
      },
    };
    return q;
  };

  const mockDb: any = {
    collection: (name: string) => {
      if (name === "scheduler_locks") {
        return {
          doc: () => ({
            get: async () => ({ exists: false, data: () => undefined }),
            set: async () => undefined,
          }),
        };
      }
      return query(name);
    },
    runTransaction: async (fn: any) =>
      fn({
        get: async () => ({ exists: false, data: () => undefined }),
        set: () => undefined,
        update: () => undefined,
      }),
  };

  return { mockDb, snapshots, control };
});

vi.mock("../src/core/firebase", () => ({ db: mockDb }));

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TS",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
    delete: () => "MOCK_DELETE",
  };
  const firestoreFn: any = vi.fn(() => mockDb);
  firestoreFn.FieldValue = FieldValue;
  firestoreFn.FieldPath = { documentId: () => "__name__" };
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

vi.mock("../src/core/errors", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    captureErrorSnapshot: vi.fn(async (snapshot: any, opts?: any) => {
      // The real writer keys the document by the explicit snapshot id; a null id
      // would mint a fresh random document per call (the bug).
      const id = opts?.snapshotId ?? `err_random_${snapshots.size}`;
      snapshots.set(id, { ...snapshot, __snapshotId: opts?.snapshotId ?? null });
      return id;
    }),
  };
});

import { recoverStuckCaptureFulfilments } from "../src/modules/payments/captureRecovery";

const ORDER_LANES = [
  "refund_failed",
  "refund_pending",
  "refund_exhausted",
  "checking",
  "fulfillable",
];

beforeEach(() => {
  snapshots.clear();
  control.ordersFault = 9;
  control.pendingFault = 14;
});

describe("capture recovery scan faults — classified and deduped", () => {
  it("one persistent index fault yields ONE high snapshot per lane across ticks", async () => {
    const first = await recoverStuckCaptureFulfilments();
    expect(first.scanned).toBe(0);
    expect(first.failed).toBe(0);

    // Five order lanes -> five deterministic ids (a random id would give five
    // new documents PER TICK, which is the flood this fix removes).
    expect([...snapshots.keys()].sort()).toEqual(
      ORDER_LANES.map((lane) => `capture_recovery_scan_perm_${lane}`).sort()
    );
    for (const snap of snapshots.values()) {
      expect(snap.severity).toBe("high");
      expect(snap.context).toMatchObject({ errorClass: "permanent", errorCode: 9 });
    }

    const second = await recoverStuckCaptureFulfilments();
    expect(second.scanned).toBe(0);
    // Same identities: no new documents on the next tick.
    expect(snapshots.size).toBe(ORDER_LANES.length);
  });

  it("a TRANSIENT scan fault is log-only: no snapshot, no page, lane retried next tick", async () => {
    control.ordersFault = 14; // UNAVAILABLE
    control.pendingFault = 14;

    const stats = await recoverStuckCaptureFulfilments();

    expect(stats.scanned).toBe(0);
    expect(stats.failed).toBe(0);
    expect(snapshots.size).toBe(0);

    // A second transient tick still writes nothing.
    await recoverStuckCaptureFulfilments();
    expect(snapshots.size).toBe(0);
  });

  it("alarms the pending follow-up lane once, under its own deterministic id", async () => {
    control.ordersFault = 7; // PERMISSION_DENIED on the order lanes
    control.pendingFault = 9; // FAILED_PRECONDITION on the follow-up scan

    await recoverStuckCaptureFulfilments();
    await recoverStuckCaptureFulfilments();

    expect(snapshots.has("capture_recovery_scan_perm_pending_followups")).toBe(true);
    expect(snapshots.size).toBe(ORDER_LANES.length + 1);
  });

  it("recovers normally once the fault clears (no snapshot when the read succeeds)", async () => {
    control.ordersFault = null;
    control.pendingFault = null;

    const stats = await recoverStuckCaptureFulfilments();

    expect(stats.scanned).toBe(0);
    expect(snapshots.size).toBe(0);
  });
});
