import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * W1-R6-F1 — POS-originated cancel side-effect obligations must not sit in
 * `pending` forever.
 *
 * Before this suite:
 *   - a failing obligation rewrote `status: "pending"` on every tick, with no
 *     attempt cap, no snapshot and no alert — nobody ever learned that the
 *     coupon / courier / coin cleanup never completed;
 *   - `posCancelAttempts` was incremented and never read;
 *   - the drain scanned `where(status == lane).limit(100)` with no ordering and
 *     no cursor, so obligations behind the first 100 were never reached;
 *   - `retryPendingPetpoojaOrderCancelsWorker` discarded the drain's counts.
 *
 * This suite pins the fixes: a bounded attempt budget that dead-letters once
 * (one deduped snapshot + one branch alert, then a terminal `failed` lane that
 * refuses further claims), and `__name__`-ordered paging with a persisted
 * cursor so a 101-row lane is fully drained in one tick.
 */
const h = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const state = {
    couponFails: false,
    snapshots: [] as any[],
    fcm: [] as any[],
    cursorWrites: [] as Array<{ path: string; cursorId: string }>,
  };

  const docRef = (col: string, id: string): any => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: vi.fn(async () => ({
        id,
        exists: savedDocs[path] !== undefined,
        data: () => (savedDocs[path] ? { ...savedDocs[path] } : undefined),
        ref: docRef(col, id),
      })),
      set: vi.fn(async (data: any, opts?: any) => {
        if (col === "scheduler_locks" && data && "cursorId" in data) {
          state.cursorWrites.push({ path, cursorId: String(data.cursorId ?? "") });
        }
        savedDocs[path] =
          opts?.merge && savedDocs[path] ? { ...savedDocs[path], ...data } : { ...data };
      }),
    };
  };

  const query = (
    col: string,
    filters: Array<{ field: string; value: any }>,
    orderField: string | null,
    cursorId: string | null,
    limitCount: number | null
  ): any => ({
    where: (field: string, _op: string, value: any) =>
      query(col, [...filters, { field, value }], orderField, cursorId, limitCount),
    orderBy: (field: string, _dir?: string) =>
      query(col, filters, field, cursorId, limitCount),
    startAfter: (doc: any) =>
      query(
        col,
        filters,
        orderField,
        typeof doc === "string" ? doc : doc?.id,
        limitCount
      ),
    limit: (n: number) => query(col, filters, orderField, cursorId, n),
    get: async () => {
      let rows = Object.entries(savedDocs)
        .filter(([p]) => p.startsWith(`${col}/`))
        .map(([p, data]) => ({ id: p.slice(col.length + 1), data, ref: docRef(col, p.slice(col.length + 1)) }))
        .filter((row) => filters.every((f) => row.data[f.field] === f.value));
      if (orderField) {
        // Firestore's `__name__` order is the document-id order.
        rows = rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      }
      if (cursorId) {
        const at = rows.findIndex((r) => r.id === cursorId);
        if (at >= 0) rows = rows.slice(at + 1);
      }
      if (typeof limitCount === "number") rows = rows.slice(0, limitCount);
      return {
        docs: rows.map((r) => ({ ...r, data: () => r.data })),
        empty: rows.length === 0,
      };
    },
  });

  const mockDb: any = {
    collection: (col: string) => ({
      doc: (id: string) => docRef(col, id),
      where: (field: string, _op: string, value: any) =>
        query(col, [{ field, value }], null, null, null),
    }),
    runTransaction: async (fn: any) => {
      const tx = {
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
      };
      return fn(tx);
    },
  };

  return { savedDocs, state, mockDb };
});
const { savedDocs, state, mockDb } = h;

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TS",
    increment: (n: number) => n,
    arrayUnion: (i: any) => [i],
    delete: () => "MOCK_DELETE",
  };
  const firestoreFn: any = vi.fn(() => h.mockDb);
  firestoreFn.FieldValue = FieldValue;
  firestoreFn.Timestamp = { fromMillis: (ms: number) => ms };
  return {
    default: {
      firestore: firestoreFn,
      auth: vi.fn(),
      messaging: vi.fn(),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore: firestoreFn,
    auth: vi.fn(),
    messaging: vi.fn(),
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

vi.mock("firebase-functions/logger", () => ({
  error: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  log: vi.fn(),
}));

vi.mock("../src/core/errors", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    captureErrorSnapshot: vi.fn(async (snapshot: any, opts?: any) => {
      h.state.snapshots.push({ snapshot, opts });
      return "err";
    }),
  };
});

vi.mock("../src/modules/notifications/fcm.service", () => ({
  dispatchFCM: vi.fn(async (msg: any) => {
    h.state.fcm.push(msg);
    return true;
  }),
}));

// The obligation's own work is exercised end-to-end; only the shared cancel
// side effects are stubbed so each drain can be made to fail or succeed.
vi.mock("../src/modules/orders/cancelSideEffects", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    applyCancelSideEffects: vi.fn(async () => ({
      providerCancelAttempted: false,
      coinsRestored: "noop",
      couponReleased: h.state.couponFails ? "failed" : "released",
    })),
  };
});

import {
  enqueuePosCancelSideEffects,
  processPendingPosCancelSideEffects,
  processPosCancelSideEffectObligation,
  POS_CANCEL_SIDE_EFFECT_COLLECTION,
  POS_SIDE_EFFECT_MAX_ATTEMPTS,
} from "../src/modules/petpooja/cancelSideEffectsObligation";
import { captureErrorSnapshot } from "../src/core/errors";
import { dispatchFCM } from "../src/modules/notifications/fcm.service";

const COL = POS_CANCEL_SIDE_EFFECT_COLLECTION;

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  state.couponFails = false;
  state.snapshots = [];
  state.fcm = [];
  state.cursorWrites = [];
  vi.mocked(captureErrorSnapshot).mockClear();
  vi.mocked(dispatchFCM).mockClear();
});

describe("W1-R6-F1 — bounded attempts dead-letter a failing obligation", () => {
  it("after N failed drains: status failed, ONE deduped snapshot, ONE branch alert, then terminal", async () => {
    await enqueuePosCancelSideEffects("ord_dl", "branch_dl");
    state.couponFails = true;

    for (let attempt = 1; attempt < POS_SIDE_EFFECT_MAX_ATTEMPTS; attempt++) {
      expect(await processPosCancelSideEffectObligation("ord_dl")).toBe("retry");
      expect(savedDocs[`${COL}/pcs_ord_dl`].status).toBe("pending");
    }

    // The attempt budget is spent: this drain dead-letters instead of writing
    // `pending` for the Nth time.
    expect(await processPosCancelSideEffectObligation("ord_dl")).toBe("failed");
    const obligation = savedDocs[`${COL}/pcs_ord_dl`];
    expect(obligation.status).toBe("failed");
    expect(obligation.attempts).toBe(POS_SIDE_EFFECT_MAX_ATTEMPTS);
    expect(obligation.lastError).toContain("coupon_release");
    expect(obligation.claimToken).toBeNull();

    // Exactly one deduped snapshot for this obligation …
    const snapshots = vi
      .mocked(captureErrorSnapshot)
      .mock.calls.filter(([snap]) => String((snap as any)?.message || "").includes("ord_dl"));
    expect(snapshots).toHaveLength(1);
    expect((snapshots[0][1] as any)?.snapshotId).toBe("pos_cancel_side_effect_failed_ord_dl");
    // … and exactly one branch alert.
    expect(vi.mocked(dispatchFCM).mock.calls).toHaveLength(1);
    const alert = vi.mocked(dispatchFCM).mock.calls[0][0] as any;
    expect(alert.topic).toBe("branch_branch_dl_orders");
    expect(alert.data).toMatchObject({ type: "pos_cancel_side_effect_failed", orderId: "ord_dl" });
    expect(obligation.posSideEffectDeadLetterAlertAt).toBeTypeOf("number");

    // Terminal lane: no further claim, no re-alert, no re-snapshot.
    expect(await processPosCancelSideEffectObligation("ord_dl")).toBe("skipped");
    expect(vi.mocked(dispatchFCM).mock.calls).toHaveLength(1);
    expect(savedDocs[`${COL}/pcs_ord_dl`].status).toBe("failed");
  });

  it("a dead-lettered obligation is not re-opened by a replayed callback", async () => {
    savedDocs[`${COL}/pcs_ord_replay`] = {
      orderId: "ord_replay",
      branchId: "branch_x",
      status: "failed",
      attempts: POS_SIDE_EFFECT_MAX_ATTEMPTS,
    };
    await enqueuePosCancelSideEffects("ord_replay", "branch_x");
    expect(savedDocs[`${COL}/pcs_ord_replay`].status).toBe("failed");
    expect(savedDocs[`${COL}/pcs_ord_replay`].attempts).toBe(POS_SIDE_EFFECT_MAX_ATTEMPTS);
  });
});

describe("W1-R6-F1 — lane paging reaches rows behind the first page", () => {
  it("drains 101 pending obligations in one tick (cursor paging, newest reached)", async () => {
    for (let i = 0; i < 101; i++) {
      const orderId = `ord_pg_${String(i).padStart(3, "0")}`;
      savedDocs[`${COL}/pcs_${orderId}`] = {
        orderId,
        branchId: "branch_pg",
        type: "pos_originated_cancel",
        status: "pending",
        attempts: 0,
      };
    }

    const res = await processPendingPosCancelSideEffects();

    expect(res.ran).toBe(101);
    expect(res.failed).toBe(0);
    // The 101st document (last in `__name__` order) is the one the old
    // unordered `.limit(100)` scan could never reach.
    expect(savedDocs[`${COL}/pcs_ord_pg_100`].status).toBe("done");
    expect(savedDocs[`${COL}/pcs_ord_pg_000`].status).toBe("done");
  });

  it("happy path: a successful drain completes the obligation with no alert", async () => {
    await enqueuePosCancelSideEffects("ord_ok", "branch_ok");
    expect(await processPosCancelSideEffectObligation("ord_ok")).toBe("ran");
    expect(savedDocs[`${COL}/pcs_ord_ok`].status).toBe("done");
    expect(savedDocs[`${COL}/pcs_ord_ok`].posCancelStatus).toBe("completed");
    expect(vi.mocked(captureErrorSnapshot).mock.calls).toHaveLength(0);
    expect(vi.mocked(dispatchFCM).mock.calls).toHaveLength(0);
  });
});
