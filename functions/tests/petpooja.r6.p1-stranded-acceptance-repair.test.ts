import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * W2-R6-F1 - an accepted POS row can be permanently stranded in `processing`.
 *
 * `pushOrderToPetpooja` answers a replay from the acceptance marker
 * (`petpoojaOrderId` / `petpoojaAcceptedNoId`) WITHOUT writing the canonical
 * acceptance status, and the scheduler's crash lane skipped every row
 * `hasRecordedPosAcceptance` reported as accepted. So a row whose marker landed
 * while its status stayed `pending_retry` (or was claimed into `processing` by
 * the scheduler before the POST answered "already pushed") belonged to NO lane:
 *   - the retry lane only claims `pending_retry`,
 *   - the crash lane only repairs stale rows it is allowed to touch, and it
 *     refused accepted rows outright, and
 *   - no POST ever happens again because the marker dedupes.
 *
 * The fix makes the acceptance dedupe SELF-HEALING: when a marker is present
 * but the recorded status is not an acceptance/terminal state, the canonical
 * acceptance status is written (with an id -> `synced`, id-less ->
 * `accepted_unconfirmed`) and the stale claims are released. The crash lane
 * performs the same repair inside its transaction instead of answering
 * "skipped".
 */
const { savedDocs, mockDb, errorSnapshots } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};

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
        savedDocs[path] =
          opts?.merge && savedDocs[path] ? { ...savedDocs[path], ...data } : { ...data };
      }),
      update: vi.fn(async (data: any) => {
        if (!savedDocs[path]) throw new Error(`Document ${path} does not exist`);
        savedDocs[path] = { ...savedDocs[path], ...data };
      }),
    };
  };

  const query = (
    col: string,
    filters: Array<{ field: string; value: any }>,
    order: { field: string; dir: "asc" | "desc" } | null,
    cursorId: string | null,
    limitCount: number | null
  ): any => ({
    where: (field: string, _op: string, value: any) =>
      query(col, [...filters, { field, value }], order, cursorId, limitCount),
    orderBy: (field: string, dir: "asc" | "desc" = "asc") =>
      query(col, filters, { field, dir }, cursorId, limitCount),
    startAfter: (doc: any) =>
      query(
        col,
        filters,
        order,
        typeof doc === "string" ? doc : doc?.id,
        limitCount
      ),
    limit: (n: number) => query(col, filters, order, cursorId, n),
    get: async () => {
      let rows = Object.entries(savedDocs)
        .filter(([p]) => p.startsWith(`${col}/`))
        .map(([p, data]) => ({
          id: p.slice(col.length + 1),
          data: data as any,
          ref: docRef(col, p.slice(col.length + 1)),
        }))
        .filter((row) => filters.every((f) => row.data[f.field] === f.value));
      if (order && order.field !== "__name__") {
        // FIRESTORE SEMANTICS: a doc without the ordered field is not indexed
        // for that order and is therefore ABSENT from the result set.
        rows = rows.filter(
          (row) => row.data[order.field] !== undefined && row.data[order.field] !== null
        );
        rows = rows.sort((a, b) => {
          const va = a.data[order.field] ?? 0;
          const vb = b.data[order.field] ?? 0;
          return order.dir === "desc" ? vb - va : va - vb;
        });
      } else if (order) {
        rows = rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      }
      if (cursorId) {
        const at = rows.findIndex((r) => r.id === cursorId);
        if (at >= 0) rows = rows.slice(at + 1);
      }
      if (typeof limitCount === "number") rows = rows.slice(0, limitCount);
      return {
        docs: rows.map((r) => ({ id: r.id, ref: r.ref, data: () => ({ ...r.data }) })),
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
    runTransaction: vi.fn(async (fn: any) => {
      const tx = {
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
        update: (ref: any, data: any) => ref.update(data),
      };
      return fn(tx);
    }),
  };

  const errorSnapshots: any[] = [];
  return { savedDocs, mockDb, errorSnapshots };
});

vi.mock("firebase-functions/logger", () => ({
  error: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  log: vi.fn(),
}));

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
    delete: () => "MOCK_DELETE",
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

vi.mock("../src/modules/petpooja/client", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, isPetpoojaEnabled: () => true };
});

vi.mock("../src/modules/notifications/fcm.service", () => ({
  dispatchFCM: vi.fn(async () => true),
}));

vi.mock("../src/core/errors", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    captureErrorSnapshot: vi.fn(async (snapshot: any) => {
      errorSnapshots.push(snapshot);
      return "err";
    }),
  };
});

import { retryPendingPetpoojaOrdersWorker } from "../src/modules/petpooja/petpooja.scheduler";
import {
  pushOrderToPetpooja,
  strandedAcceptanceRepairPatch,
} from "../src/modules/petpooja/orderPush";
import { dispatchFCM } from "../src/modules/notifications/fcm.service";
import { config } from "../src/config/env";

const MINUTE = 60_000;

function seedAcceptedOrder(id: string, overrides: Record<string, any> = {}) {
  savedDocs[`orders/${id}`] = {
    id,
    paymentChannel: "cash",
    payment: { method: "cod" },
    branchId: "branch_r6",
    status: "pending",
    createdAt: 1_000,
    ...overrides,
  };
  return savedDocs[`orders/${id}`];
}

describe("W2-R6-F1 - acceptance dedupe is self-healing (no stranded processing row)", () => {
  let fetchMock: any;

  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    errorSnapshots.length = 0;
    vi.mocked(dispatchFCM).mockClear();
    vi.mocked(dispatchFCM).mockResolvedValue(true as never);
    fetchMock = vi.fn(async () => {
      throw new Error("the POS must never be contacted for an accepted row");
    });
    vi.stubGlobal("fetch", fetchMock);
    config.mock.petpoojaPos = false;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("a pending_retry row carrying a POS id is repaired to synced, never claimed into processing", async () => {
    seedAcceptedOrder("ord_stranded_id", {
      petpoojaStatus: "pending_retry",
      petpoojaSyncStatus: "pending_retry",
      petpoojaRetryCount: 0,
      petpoojaNextRetryAtMs: Date.now() - MINUTE,
      petpoojaOrderId: "pp_existing_123",
    });

    const first = await retryPendingPetpoojaOrdersWorker();
    expect(first.retriedCount).toBe(0);
    expect(first.failedCount).toBe(0);

    const doc = savedDocs["orders/ord_stranded_id"];
    expect(doc.petpoojaStatus).toBe("synced");
    expect(doc.petpoojaSyncStatus).toBe("synced");
    expect(doc.petpoojaOrderId).toBe("pp_existing_123");
    expect(doc.petpoojaClaimedAt).toBeNull();
    expect(doc.petpoojaPushClaimedAt).toBeNull();
    expect(doc.petpoojaNextRetryAtMs).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    // Second tick: the row belongs to NO lane any more - no claim, no push, no
    // dead-letter, no alert.
    const second = await retryPendingPetpoojaOrdersWorker();
    expect(second.retriedCount).toBe(0);
    expect(second.failedCount).toBe(0);
    expect(savedDocs["orders/ord_stranded_id"].petpoojaStatus).toBe("synced");
    expect(savedDocs["orders/ord_stranded_id"].kotSyncFailed).toBeUndefined();
    expect(vi.mocked(dispatchFCM).mock.calls).toHaveLength(0);
    expect(errorSnapshots).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("the crash lane repairs an id-less acceptance stuck in processing (accepted_unconfirmed, claims released)", async () => {
    const now = Date.now();
    seedAcceptedOrder("ord_stranded_no_id", {
      petpoojaStatus: "processing",
      petpoojaSyncStatus: "processing",
      petpoojaAcceptedNoId: true,
      petpoojaClaimedAt: now - 15 * MINUTE,
      petpoojaPushClaimedAt: now - 15 * MINUTE,
    });

    const first = await retryPendingPetpoojaOrdersWorker();
    expect(first.failedCount).toBe(0);

    const doc = savedDocs["orders/ord_stranded_no_id"];
    expect(doc.petpoojaStatus).toBe("accepted_unconfirmed");
    expect(doc.petpoojaSyncStatus).toBe("accepted_unconfirmed");
    expect(doc.petpoojaAcceptedNoId).toBe(true);
    expect(doc.petpoojaClaimedAt).toBeNull();
    expect(doc.petpoojaPushClaimedAt).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    // Second tick: nothing left to quarantine, page or re-send.
    const second = await retryPendingPetpoojaOrdersWorker();
    expect(second.failedCount).toBe(0);
    expect(savedDocs["orders/ord_stranded_no_id"].petpoojaStatus).toBe(
      "accepted_unconfirmed"
    );
    expect(vi.mocked(dispatchFCM).mock.calls).toHaveLength(0);
    expect(errorSnapshots).toHaveLength(0);
  });

  it("a direct push of an accepted row records the canonical status instead of a bare 'already pushed'", async () => {
    seedAcceptedOrder("ord_direct_dedupe", {
      petpoojaStatus: "pending_retry",
      petpoojaSyncStatus: "pending_retry",
      petpoojaNextRetryAtMs: Date.now() - MINUTE,
      petpoojaOrderId: "pp_direct_456",
      petpoojaClaimedAt: Date.now() - 5 * MINUTE,
      petpoojaPushClaimedAt: Date.now() - 5 * MINUTE,
    });

    const pushed = await pushOrderToPetpooja("ord_direct_dedupe");
    expect(pushed).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();

    const doc = savedDocs["orders/ord_direct_dedupe"];
    expect(doc.petpoojaStatus).toBe("synced");
    expect(doc.petpoojaSyncStatus).toBe("synced");
    expect(doc.petpoojaClaimedAt).toBeNull();
    expect(doc.petpoojaPushClaimedAt).toBeNull();
    expect(doc.petpoojaOrderId).toBe("pp_direct_456");
    expect(doc.petpoojaAcceptanceRepairedAt).toBe("MOCK_TIMESTAMP");
  });

  it("does NOT rewrite a deliberate reconciliation park that also carries a marker", async () => {
    seedAcceptedOrder("ord_parked", {
      petpoojaStatus: "reconciliation_required",
      petpoojaSyncStatus: "reconciliation_required",
      petpoojaOrderId: "pp_parked_789",
      petpoojaAmbiguousProcessing: true,
      kotSyncFailed: true,
    });

    await retryPendingPetpoojaOrdersWorker();

    const doc = savedDocs["orders/ord_parked"];
    expect(doc.petpoojaStatus).toBe("reconciliation_required");
    expect(doc.petpoojaAmbiguousProcessing).toBe(true);
    expect(doc.kotSyncFailed).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("repairs an exhausted row whose POS acceptance was already recorded instead of leaving it pending_retry", async () => {
    // W16-R6-F3: retry budget spent AND a recorded POS acceptance (the id) on a
    // row still spelled pending_retry. The dead-letter pass used to answer a
    // bare "skipped" for it: no lane would ever write the acceptance, and the
    // row sat in pending_retry forever (or paged nobody).
    const claimedAt = Date.now() - 30 * MINUTE;
    seedAcceptedOrder("ord_exhausted_accepted", {
      petpoojaStatus: "pending_retry",
      petpoojaSyncStatus: "pending_retry",
      petpoojaRetryCount: 99,
      petpoojaNextRetryAtMs: Date.now() - MINUTE,
      petpoojaOrderId: "pp_exhausted_1",
      petpoojaClaimedAt: claimedAt,
      petpoojaPushClaimedAt: claimedAt,
    });

    const tick = await retryPendingPetpoojaOrdersWorker();
    expect(tick.retriedCount).toBe(0);
    expect(tick.failedCount).toBe(0);

    const doc = savedDocs["orders/ord_exhausted_accepted"];
    // Canonical acceptance state recorded, stale claims released.
    expect(doc.petpoojaStatus).toBe("synced");
    expect(doc.petpoojaSyncStatus).toBe("synced");
    expect(doc.petpoojaClaimedAt).toBeNull();
    expect(doc.petpoojaPushClaimedAt).toBeNull();
    expect(doc.petpoojaNextRetryAtMs).toBeNull();
    expect(doc.petpoojaAcceptanceRepairedAt).toBe("MOCK_TIMESTAMP");
    // Not dead-lettered: no kotSyncFailed flag and no manual-entry alert.
    expect(doc.kotSyncFailed).toBeUndefined();
    expect(vi.mocked(dispatchFCM).mock.calls).toHaveLength(0);
    expect(errorSnapshots).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("W3-R6-F1 - the acceptance repair consults BOTH status spellings", () => {
  let fetchMock: any;

  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    errorSnapshots.length = 0;
    vi.mocked(dispatchFCM).mockClear();
    vi.mocked(dispatchFCM).mockResolvedValue(true as never);
    fetchMock = vi.fn(async () => {
      throw new Error("the POS must never be contacted for an accepted row");
    });
    vi.stubGlobal("fetch", fetchMock);
    config.mock.petpoojaPos = false;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns null for an id-less acceptance whose manual park lives on petpoojaSyncStatus alone", () => {
    // `petpoojaStatus` is absent entirely; the operator-visible park is on the
    // sibling spelling. Repairing from `petpoojaStatus` only used to overwrite
    // it with `accepted_unconfirmed` and null every claim.
    expect(
      strandedAcceptanceRepairPatch({
        petpoojaAcceptedNoId: true,
        petpoojaSyncStatus: "reconciliation_required",
      })
    ).toBeNull();
  });

  it("returns null for a dead-lettered row (syncStatus failed + kotSyncFailed)", () => {
    expect(
      strandedAcceptanceRepairPatch({
        petpoojaOrderId: "pp_1",
        petpoojaSyncStatus: "failed",
        kotSyncFailed: true,
      })
    ).toBeNull();
  });

  it("returns null when the ambiguous-processing flag stands alone (neither status set)", () => {
    expect(
      strandedAcceptanceRepairPatch({
        petpoojaOrderId: "pp_2",
        petpoojaAmbiguousProcessing: true,
      })
    ).toBeNull();
  });

  it("still repairs a processing row whose only acceptance fact is the marker", () => {
    const patch = strandedAcceptanceRepairPatch({
      petpoojaAcceptedNoId: true,
      petpoojaStatus: "processing",
    });
    expect(patch).not.toBeNull();
    expect(patch).toMatchObject({
      petpoojaStatus: "accepted_unconfirmed",
      petpoojaSyncStatus: "accepted_unconfirmed",
      petpoojaClaimedAt: null,
      petpoojaPushClaimedAt: null,
      petpoojaNextRetryAtMs: null,
      petpoojaAcceptanceRepairedAt: "MOCK_TIMESTAMP",
    });
  });

  it("the crash lane leaves a syncStatus-only park intact (no status rewrite, no claim nulling)", async () => {
    const now = Date.now();
    // Reachable by the crash lane (stale `processing` claim) while the park is
    // recorded on `petpoojaSyncStatus` only — the shape the old repair mangled.
    seedAcceptedOrder("ord_sync_only_park", {
      petpoojaStatus: "processing",
      petpoojaSyncStatus: "reconciliation_required",
      petpoojaOrderId: "pp_sync_only",
      petpoojaClaimedAt: now - 15 * MINUTE,
      petpoojaPushClaimedAt: now - 15 * MINUTE,
    });

    const tick = await retryPendingPetpoojaOrdersWorker();
    expect(tick.failedCount).toBe(0);

    const doc = savedDocs["orders/ord_sync_only_park"];
    expect(doc.petpoojaStatus).toBe("processing");
    expect(doc.petpoojaSyncStatus).toBe("reconciliation_required");
    expect(doc.petpoojaAcceptanceRepairedAt).toBeUndefined();
    expect(doc.petpoojaClaimedAt).toBe(now - 15 * MINUTE);
    expect(doc.petpoojaPushClaimedAt).toBe(now - 15 * MINUTE);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
