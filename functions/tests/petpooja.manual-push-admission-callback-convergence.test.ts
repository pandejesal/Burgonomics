import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * #7 + #29 — manual-push payment admission and ambiguous-KOT convergence.
 *
 * A. A caller-present (staff) `pushOrderToPetpooja` must refuse orders with no
 *    server-confirmed payment or staff acceptance, inside the claim
 *    transaction, with a typed 409 and NO write — so a later payment confirm
 *    still queues normally. Paid / server-cash / staff-accepted orders still
 *    push exactly once.
 * B. A trusted Petpooja status callback that proves acceptance settles the
 *    ambiguity park in the same write: flags cleared, a covered (`printed`)
 *    resolution bound to the acceptance generation, no resolver prompt left,
 *    and a staff retry afterwards cannot POST a second KOT.
 * C. The ambiguous-POST staff-retry lane is transactional: a concurrent
 *    `printed` landing first wins, and the losing retry is refused instead of
 *    overwriting the accepted row back to `pending_retry`.
 */
const { mockDb, savedDocs, txHooks } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  let autoId = 0;
  const txHooks: { beforeTxGet?: (path: string) => Promise<void> | void } = {};

  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: vi.fn(async () => ({
        exists: Object.prototype.hasOwnProperty.call(savedDocs, path),
        id,
        data: () => savedDocs[path],
        ref: docRef(col, id),
      })),
      set: vi.fn(async (data: any, opts?: any) => {
        savedDocs[path] =
          opts?.merge && savedDocs[path] ? { ...savedDocs[path], ...data } : data;
      }),
    };
  };

  const collection = (col: string) => {
    const filters: Array<[string, string, any]> = [];
    const q: any = {
      where: (f: string, op: string, v: any) => {
        filters.push([f, op, v]);
        return q;
      },
      orderBy: () => q,
      limit: () => q,
      startAfter: () => q,
      get: async () => {
        const docs = Object.keys(savedDocs)
          .filter(
            (p) =>
              p.startsWith(`${col}/`) &&
              filters.every(([f, op, v]) => (op === "==" ? savedDocs[p]?.[f] === v : false))
          )
          .map((p) => {
            const id = p.slice(col.length + 1);
            return { id, ref: docRef(col, id), exists: true, data: () => savedDocs[p] };
          });
        return { docs, empty: docs.length === 0 };
      },
      doc: (id?: string) => docRef(col, id || `auto_${++autoId}`),
    };
    return q;
  };

  const mockDb: any = {
    collection,
    getAll: async (...refs: any[]) => Promise.all(refs.map((r: any) => r.get())),
    runTransaction: vi.fn(async (fn: any) =>
      fn({
        get: async (ref: any) => {
          if (ref?.path && txHooks.beforeTxGet) await txHooks.beforeTxGet(ref.path);
          return ref.get();
        },
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
      })
    ),
  };
  return { mockDb, savedDocs, txHooks };
});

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

// The source now imports the modular subpath entrypoints, so project the
// legacy root-namespace double above onto each of them.
// See tests/helpers/firebaseAdminMock.ts for the pass-through rules.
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

import {
  pushOrderToPetpooja,
  queueOrderForPetpoojaRetry,
  resolvePetpoojaKotAmbiguity,
} from "../src/modules/petpooja/orderPush";
import { handlePetpoojaWebhook } from "../src/modules/petpooja/item86ingSync";
import { retryPendingPetpoojaOrdersWorker } from "../src/modules/petpooja/petpooja.scheduler";
import { config } from "../src/config/env";

const BRANCH = "branch_adm_1";
const REST_ID = "res_adm_1";
const staff = { uid: "staff_adm_1", role: "branch_staff", branchIds: [BRANCH] };
const fetchMock = vi.fn();
let prevMock: boolean;

function seedBranchAndCatalog() {
  savedDocs[`branches/${BRANCH}`] = {
    petpoojaStoreId: REST_ID,
    petpoojaTaxes: [
      { id: "3928", name: "CGST", rate: 2.5 },
      { id: "3929", name: "SGST", rate: 2.5 },
    ],
  };
  savedDocs[`branch_secrets/${BRANCH}`] = { petpoojaStoreId: REST_ID };
  savedDocs[`products/prod_${BRANCH}_7765862`] = {
    id: `prod_${BRANCH}_7765862`,
    branchId: BRANCH,
    name: "Burger",
    petpoojaItemId: "7765862",
    price: 199,
    inStock: true,
    petpoojaTaxInclusive: false,
  };
}

function baseOrder(id: string, extra: Record<string, any> = {}) {
  savedDocs[`orders/${id}`] = {
    id,
    branchId: BRANCH,
    customerId: "cust_adm_1",
    userId: "cust_adm_1",
    fulfillment: "takeaway",
    customerName: "Admission Customer",
    customerPhone: "+919825000001",
    items: [
      {
        id: "itm_1",
        productId: `prod_${BRANCH}_7765862`,
        petpoojaItemId: "7765862",
        name: "Burger",
        price: 199,
        quantity: 1,
      },
    ],
    // New-model (ex-GST) order: the pricing engine's exclusive stamp. A legacy
    // row without taxModel is GST-inclusive by definition and could not
    // reconcile to a total that includes added GST.
    pricing: { taxModel: "exclusive", taxInclusive: false, grandTotal: 208.95, gst: 9.95 },
    status: { code: "PLACED", label: "Placed", kind: "upcoming", terminal: false },
    ...extra,
  };
}

const posAck = (orderId: string) => ({
  ok: true,
  status: 200,
  json: async () => ({
    success: "1",
    message: "Your order is saved.",
    restID: REST_ID,
    clientOrderID: orderId,
    orderID: "pp_adm_1",
    code: 200,
  }),
});

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  txHooks.beforeTxGet = undefined;
  prevMock = config.mock.petpoojaPos;
  config.mock.petpoojaPos = false;
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  seedBranchAndCatalog();
});

afterEach(() => {
  config.mock.petpoojaPos = prevMock;
  vi.unstubAllGlobals();
});

describe("A — manual push kitchen admission (#7)", () => {
  it("unpaid online draft: 409 ORDER_NOT_PAID, no write, and a later confirm still queues and pushes once", async () => {
    baseOrder("ord_unpaid_online", {
      paymentMethod: "online",
      paymentStatus: "pending",
      payment: { method: "online", status: "pending" },
    });

    const err: any = await pushOrderToPetpooja("ord_unpaid_online", staff as any).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe("ORDER_NOT_PAID");
    expect(err.statusCode).toBe(409);
    expect(fetchMock).not.toHaveBeenCalled();

    const untouched = savedDocs["orders/ord_unpaid_online"];
    // No claim, no processing status, no park: the row is exactly as seeded.
    expect(untouched.petpoojaStatus).toBeUndefined();
    expect(untouched.petpoojaPushClaimedAt).toBeUndefined();
    expect(untouched.petpoojaAmbiguousProcessing).toBeUndefined();
    expect(untouched.kotSyncFailed).toBeUndefined();

    // The payment then confirms (server capture marker + durable queue stamp,
    // the webhook/verify lane): the earlier refusal must not block it.
    Object.assign(untouched, {
      paymentChannel: "razorpay",
      paymentStatus: "completed",
      payment: { method: "online", status: "completed" },
    });
    expect(await queueOrderForPetpoojaRetry("ord_unpaid_online")).toBe(true);
    expect(savedDocs["orders/ord_unpaid_online"].petpoojaStatus).toBe("pending_retry");

    fetchMock.mockResolvedValueOnce(posAck("ord_unpaid_online"));
    expect(await pushOrderToPetpooja("ord_unpaid_online", staff as any)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(savedDocs["orders/ord_unpaid_online"].petpoojaStatus).toBe("synced");

    // Replay dedupes: still exactly one POST.
    expect(await pushOrderToPetpooja("ord_unpaid_online", staff as any)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("unpaid cash PLACED and PLACED walk-in cash: both refused 409 with no write", async () => {
    baseOrder("ord_unpaid_cash", {
      paymentMethod: "cod",
      paymentStatus: "pending",
      payment: { method: "cod", status: "pending" },
    });
    baseOrder("ord_walkin_placed", {
      customerId: "cust_walkin",
      userId: "cust_walkin",
      walkInActorUid: "staff_adm_1",
      paymentMethod: "cod",
      paymentStatus: "pending",
      payment: { method: "cod", status: "pending" },
    });

    for (const id of ["ord_unpaid_cash", "ord_walkin_placed"]) {
      const err: any = await pushOrderToPetpooja(id, staff as any).catch((e) => e);
      expect(err.code).toBe("ORDER_NOT_PAID");
      expect(err.statusCode).toBe(409);
      expect(savedDocs[`orders/${id}`].petpoojaStatus).toBeUndefined();
      expect(savedDocs[`orders/${id}`].petpoojaPushClaimedAt).toBeUndefined();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("server-cash (born admitted) still pushes", async () => {
    baseOrder("ord_server_cash", {
      paymentChannel: "cash",
      paymentMethod: "cod",
      paymentStatus: "pending",
      payment: { method: "cod", status: "pending" },
    });
    fetchMock.mockResolvedValueOnce(posAck("ord_server_cash"));
    expect(await pushOrderToPetpooja("ord_server_cash", staff as any)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(savedDocs["orders/ord_server_cash"].petpoojaStatus).toBe("synced");
  });

  it("staff-accepted cash order (departed PLACED) still pushes manually", async () => {
    baseOrder("ord_cod_accepted", {
      paymentMethod: "cod",
      paymentStatus: "completed",
      payment: { method: "cod", status: "completed" },
      status: { code: "PREPARING", label: "Preparing", kind: "in_progress", terminal: false },
    });
    fetchMock.mockResolvedValueOnce(posAck("ord_cod_accepted"));
    expect(await pushOrderToPetpooja("ord_cod_accepted", staff as any)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("paid counter-UPI walk-in after acceptance still pushes manually", async () => {
    baseOrder("ord_walkin_upi_accepted", {
      customerId: "cust_walkin",
      userId: "cust_walkin",
      walkInActorUid: "staff_adm_1",
      paymentMethod: "upi",
      paymentStatus: "completed",
      payment: { method: "upi", status: "completed" },
      status: { code: "PREPARING", label: "Preparing", kind: "in_progress", terminal: false },
    });
    fetchMock.mockResolvedValueOnce(posAck("ord_walkin_upi_accepted"));
    expect(await pushOrderToPetpooja("ord_walkin_upi_accepted", staff as any)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("claim ordering: a lazy-loaded unpaid order with a stale claim is refused BEFORE any park write", async () => {
    const staleClaimAt = Date.now() - 20 * 60 * 1000;
    baseOrder("ord_unpaid_stale_claim", {
      paymentMethod: "online",
      paymentStatus: "pending",
      payment: { method: "online", status: "pending" },
      petpoojaPushClaimedAt: staleClaimAt,
    });

    const err: any = await pushOrderToPetpooja("ord_unpaid_stale_claim", staff as any).catch(
      (e) => e
    );
    expect(err.code).toBe("ORDER_NOT_PAID");
    expect(err.statusCode).toBe(409);
    const untouched = savedDocs["orders/ord_unpaid_stale_claim"];
    // No unresolved-claim quarantine committed, no claim overwritten.
    expect(untouched.petpoojaStatus).toBeUndefined();
    expect(untouched.petpoojaAmbiguousProcessing).toBeUndefined();
    expect(untouched.petpoojaPushClaimedAt).toBe(staleClaimAt);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("claim ordering: an unadmitted terminal queued row is refused BEFORE terminal retirement", async () => {
    baseOrder("ord_unpaid_terminal_queued", {
      paymentMethod: "online",
      paymentStatus: "pending",
      payment: { method: "online", status: "pending" },
      status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
      petpoojaStatus: "pending_retry",
      petpoojaSyncStatus: "pending_retry",
    });

    const err: any = await pushOrderToPetpooja(
      "ord_unpaid_terminal_queued",
      staff as any
    ).catch((e) => e);
    expect(err.code).toBe("ORDER_NOT_PAID");
    // The retirement patch was NOT committed by this caller-present push.
    expect(savedDocs["orders/ord_unpaid_terminal_queued"].petpoojaStatus).toBe("pending_retry");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("scheduler defense: a queued UNPAID row is never POSTed caller-less; a legacy capture is", async () => {
    baseOrder("ord_sched_unpaid", {
      paymentMethod: "online",
      paymentStatus: "pending",
      payment: { method: "online", status: "pending" },
      petpoojaStatus: "pending_retry",
      petpoojaSyncStatus: "pending_retry",
      createdAt: "MOCK_TIMESTAMP",
    });
    const tick1 = await retryPendingPetpoojaOrdersWorker();
    expect(tick1.retriedCount).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(savedDocs["orders/ord_sched_unpaid"].petpoojaStatus).toBe("pending_retry");

    // Admitted capture (server razorpay marker): the caller-less worker
    // pushes it exactly once. (The markerless legacy-capture carve-out is
    // pinned at the queue layer in payments.pos-sync-queue.test.ts.)
    baseOrder("ord_sched_legacy", {
      paymentChannel: "razorpay",
      paymentMethod: "online",
      paymentStatus: "completed",
      payment: { method: "online", status: "completed" },
      status: { code: "CONFIRMED", label: "Order confirmed", kind: "upcoming", terminal: false },
      petpoojaStatus: "pending_retry",
      petpoojaSyncStatus: "pending_retry",
      createdAt: "MOCK_TIMESTAMP",
    });
    fetchMock.mockResolvedValueOnce(posAck("ord_sched_legacy"));
    const tick2 = await retryPendingPetpoojaOrdersWorker();
    expect(tick2.retriedCount).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(savedDocs["orders/ord_sched_legacy"].petpoojaStatus).toBe("synced");
  });
});

describe("B — callback-proved acceptance converges the ambiguity (#29)", () => {
  function seedAmbiguousPark(id: string, extra: Record<string, any> = {}) {
    baseOrder(id, {
      paymentChannel: "razorpay",
      paymentMethod: "online",
      paymentStatus: "completed",
      payment: { method: "online", status: "completed" },
      status: { code: "CONFIRMED", label: "Order confirmed", kind: "upcoming", terminal: false },
      petpoojaStatus: "reconciliation_required",
      petpoojaSyncStatus: "reconciliation_required",
      petpoojaAmbiguousProcessing: true,
      petpoojaAcceptedUnrecorded: true,
      kotSyncFailed: true,
      petpoojaNextRetryAtMs: 12345,
      lastPetpoojaError: "socket hang up after send",
      ...extra,
    });
  }

  it("client-ref callback acceptance clears the park, records covered resolution, and staff retry cannot re-POST", async () => {
    seedAmbiguousPark("ord_cb_noid");

    await handlePetpoojaWebhook(
      { restID: REST_ID, orderID: "ord_cb_noid", status: 2 },
      { authenticated: true }
    );

    const doc = savedDocs["orders/ord_cb_noid"];
    expect(doc.petpoojaStatus).toBe("synced");
    expect(doc.petpoojaSyncStatus).toBe("synced");
    expect(doc.petpoojaAcceptedNoId).toBe(true);
    expect(doc.petpoojaAmbiguousProcessing).toBe(false);
    expect(doc.kotSyncFailed).toBe(false);
    expect(doc.petpoojaAcceptedUnrecorded).toBe(false);
    expect(doc.petpoojaNextRetryAtMs).toBeNull();
    expect(doc.lastPetpoojaError).toBeNull();
    expect(doc.petpoojaResolution).toBe("printed");
    expect(doc.petpoojaResolutionSource).toBe("petpooja_status_callback");
    expect(doc.petpoojaResolvedGeneration).toBe(doc.petpoojaAcceptanceGeneration);
    // POS acceptance is not physical printer evidence: none is manufactured.
    expect(doc.kotPrinted).toBeUndefined();

    // Staff "send again" is refused as a conflicting resolution — no POST.
    await expect(
      resolvePetpoojaKotAmbiguity("ord_cb_noid", "retry", staff as any)
    ).rejects.toThrow(/already resolved as "printed"/);
    expect(fetchMock).not.toHaveBeenCalled();

    // Replaying the covered `printed` decision is a no-op, and a manual push
    // dedupes on the recorded acceptance. Still no vendor call.
    const replayed = await resolvePetpoojaKotAmbiguity("ord_cb_noid", "printed", staff as any);
    expect(replayed).toMatchObject({ resolved: "printed", reused: true, pushed: false });
    expect(await pushOrderToPetpooja("ord_cb_noid", staff as any)).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("explicit POS-id callback upgrade also clears the park and binds the existing generation", async () => {
    seedAmbiguousPark("ord_cb_id", {
      petpoojaStatus: "accepted_unconfirmed",
      petpoojaSyncStatus: "accepted_unconfirmed",
      petpoojaAcceptedNoId: true,
      petpoojaAcceptanceGeneration: 3,
    });

    await handlePetpoojaWebhook(
      { restID: REST_ID, orderID: "ord_cb_id", petpooja_order_id: "pp_cb_1", status: 2 },
      { authenticated: true }
    );

    const doc = savedDocs["orders/ord_cb_id"];
    expect(doc.petpoojaOrderId).toBe("pp_cb_1");
    expect(doc.petpoojaStatus).toBe("synced");
    expect(doc.petpoojaAmbiguousProcessing).toBe(false);
    expect(doc.kotSyncFailed).toBe(false);
    expect(doc.petpoojaAcceptedUnrecorded).toBe(false);
    expect(doc.petpoojaNextRetryAtMs).toBeNull();
    expect(doc.lastPetpoojaError).toBeNull();
    expect(doc.petpoojaResolution).toBe("printed");
    expect(doc.petpoojaResolutionSource).toBe("petpooja_status_callback");
    expect(doc.petpoojaAcceptanceGeneration).toBe(3);
    expect(doc.petpoojaResolvedGeneration).toBe(3);
  });

  it("mirror-only accepted_unconfirmed: a credentialed callback still binds its explicit POS id (W20-R6-02)", async () => {
    // A legacy/partial row may carry the acceptance on `petpoojaSyncStatus`
    // alone. Reading only the canonical field made it look never-accepted, so
    // the explicit POS id the callback proved was refused.
    baseOrder("ord_cb_mirror_only", {
      paymentChannel: "razorpay",
      paymentMethod: "online",
      paymentStatus: "completed",
      payment: { method: "online", status: "completed" },
      status: { code: "CONFIRMED", label: "Order confirmed", kind: "upcoming", terminal: false },
      // Canonical spelling deliberately absent.
      petpoojaSyncStatus: "accepted_unconfirmed",
      petpoojaAcceptedNoId: true,
    });

    await handlePetpoojaWebhook(
      { restID: REST_ID, orderID: "ord_cb_mirror_only", petpooja_order_id: "pp_mirror_1", status: 2 },
      { authenticated: true }
    );

    const doc = savedDocs["orders/ord_cb_mirror_only"];
    expect(doc.petpoojaOrderId).toBe("pp_mirror_1");
    expect(doc.petpoojaStatus).toBe("synced");
    expect(doc.petpoojaSyncStatus).toBe("synced");
  });

  it("canonical processing row with a stale accepted_unconfirmed mirror does NOT bind the POS id (W20-R6-02)", async () => {
    // The canonical spelling wins: a stale mirror must not re-open a row whose
    // real status is `processing`, so the explicit id is only a claim here.
    baseOrder("ord_cb_stale_mirror", {
      paymentChannel: "razorpay",
      paymentMethod: "online",
      paymentStatus: "completed",
      payment: { method: "online", status: "completed" },
      status: { code: "CONFIRMED", label: "Order confirmed", kind: "upcoming", terminal: false },
      petpoojaStatus: "processing",
      petpoojaSyncStatus: "accepted_unconfirmed",
      petpoojaAcceptedNoId: true,
    });

    await handlePetpoojaWebhook(
      { restID: REST_ID, orderID: "ord_cb_stale_mirror", petpooja_order_id: "pp_stale_1", status: 2 },
      { authenticated: true }
    );

    expect(savedDocs["orders/ord_cb_stale_mirror"].petpoojaOrderId).toBeUndefined();
  });

  it("same-POS-id park (parkAcceptedUnrecorded shape) converges on a trusted callback proving the stored id", async () => {
    // parkAcceptedUnrecorded wrote the POS id itself plus the park flags when
    // the acceptance write failed. A callback proving that SAME id must
    // settle the flags — requiring a different id left them live forever.
    seedAmbiguousPark("ord_cb_same_id", {
      petpoojaOrderId: "pp_same_1",
      petpoojaAcceptanceGeneration: 2,
    });

    await handlePetpoojaWebhook(
      { restID: REST_ID, orderID: "ord_cb_same_id", petpooja_order_id: "pp_same_1", status: 2 },
      { authenticated: true }
    );

    const doc = savedDocs["orders/ord_cb_same_id"];
    expect(doc.petpoojaOrderId).toBe("pp_same_1");
    expect(doc.petpoojaStatus).toBe("synced");
    expect(doc.petpoojaSyncStatus).toBe("synced");
    expect(doc.petpoojaAmbiguousProcessing).toBe(false);
    expect(doc.kotSyncFailed).toBe(false);
    expect(doc.petpoojaAcceptedUnrecorded).toBe(false);
    expect(doc.petpoojaNextRetryAtMs).toBeNull();
    expect(doc.lastPetpoojaError).toBeNull();
    expect(doc.petpoojaResolution).toBe("printed");
    expect(doc.petpoojaResolutionSource).toBe("petpooja_status_callback");
    expect(doc.petpoojaAcceptanceGeneration).toBe(2);
    expect(doc.petpoojaResolvedGeneration).toBe(2);
  });
});

describe("C — ambiguous-retry lane is transactional (#29)", () => {
  it("a concurrent printed landing first wins: the retry lane is refused and does not overwrite the accepted row", async () => {
    baseOrder("ord_race_printed", {
      paymentMethod: "cod",
      paymentStatus: "completed",
      payment: { method: "cod", status: "completed" },
      status: "accepted",
      petpoojaStatus: "reconciliation_required",
      petpoojaSyncStatus: "reconciliation_required",
      petpoojaAmbiguousProcessing: true,
      kotSyncFailed: true,
      lastPetpoojaError: "fetch failed",
    });

    // Simulate the other instance's `printed` transaction committing after
    // this instance's pre-read but before its retry-lane transaction reads.
    let injected = false;
    txHooks.beforeTxGet = async (path: string) => {
      if (path === "orders/ord_race_printed" && !injected) {
        injected = true;
        Object.assign(savedDocs["orders/ord_race_printed"], {
          petpoojaStatus: "synced",
          petpoojaSyncStatus: "synced",
          petpoojaAcceptedNoId: true,
          petpoojaResolution: "printed",
          petpoojaResolvedGeneration: 0,
          petpoojaAcceptanceGeneration: 0,
          petpoojaResolvedBy: "staff_other_instance",
          kotPrinted: true,
          kotPrintedSource: "staff_confirmed",
          petpoojaAmbiguousProcessing: false,
          kotSyncFailed: false,
          lastPetpoojaError: null,
        });
      }
    };

    await expect(
      resolvePetpoojaKotAmbiguity("ord_race_printed", "retry", staff as any)
    ).rejects.toThrow(/already resolved as "printed"/);

    const doc = savedDocs["orders/ord_race_printed"];
    // The accepted row is untouched: no pending_retry overwrite, no POST.
    expect(doc.petpoojaStatus).toBe("synced");
    expect(doc.petpoojaResolution).toBe("printed");
    expect(doc.kotPrinted).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("E — print-after-retry race on the ambiguous lane", () => {
  it("a staff retry authorises exactly one push: a racing printed cannot overwrite it", async () => {
    baseOrder("ord_print_after_retry", {
      paymentChannel: "razorpay",
      paymentMethod: "online",
      paymentStatus: "completed",
      payment: { method: "online", status: "completed" },
      status: { code: "CONFIRMED", label: "Order confirmed", kind: "upcoming", terminal: false },
      petpoojaStatus: "reconciliation_required",
      petpoojaSyncStatus: "reconciliation_required",
      petpoojaAmbiguousProcessing: true,
      kotSyncFailed: true,
      lastPetpoojaError: "fetch failed",
    });

    const retried = await resolvePetpoojaKotAmbiguity(
      "ord_print_after_retry",
      "retry",
      staff as any
    );
    expect(retried).toMatchObject({ resolved: "retry", pushed: false });
    const afterRetry = savedDocs["orders/ord_print_after_retry"];
    expect(afterRetry.petpoojaStatus).toBe("pending_retry");
    expect(afterRetry.petpoojaRetryCoversNextAcceptance).toBe(true);
    expect(afterRetry.petpoojaResolveRetryAt).toEqual(expect.any(Number));

    // The racing printed press loses: the retry decision stands, the row
    // stays queued for the worker, and no ticket is fabricated as printed.
    await expect(
      resolvePetpoojaKotAmbiguity("ord_print_after_retry", "printed", staff as any)
    ).rejects.toThrow(/already resolved as "retry"/);

    const doc = savedDocs["orders/ord_print_after_retry"];
    expect(doc.petpoojaStatus).toBe("pending_retry");
    expect(doc.petpoojaResolution).toBe("retry");
    expect(doc.kotPrinted).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("ticket truth — nameless catalog options park structurally", () => {
  function seedCatalogWithOptions() {
    savedDocs[`products/prod_${BRANCH}_7765862`] = {
      id: `prod_${BRANCH}_7765862`,
      branchId: BRANCH,
      name: "Burger",
      petpoojaItemId: "7765862",
      price: 199,
      inStock: true,
      petpoojaTaxInclusive: false,
      customizations: [
        {
          id: "g_addon",
          kind: "addon",
          name: "Extras",
          posGroupId: 42,
          minSelections: 0,
          maxSelections: 2,
          options: [{ id: "opt_nameless", price: 25, isAvailable: true }],
        },
        {
          id: "g_var",
          kind: "variation",
          name: "Size",
          // Optional here so the ADD-ON test (no variation selected) reaches
          // the nameless-option gap instead of a required-group refusal.
          minSelections: 0,
          maxSelections: 1,
          options: [
            {
              id: "var_nameless",
              posItemId: "7765862",
              posVariationId: "9001",
              absolutePrice: 249,
              price: 0,
              isAvailable: true,
            },
          ],
        },
      ],
    };
  }

  it("a nameless catalog ADD-ON parks instead of printing the client selection name", async () => {
    seedCatalogWithOptions();
    baseOrder("ord_nameless_addon", {
      paymentChannel: "razorpay",
      paymentMethod: "online",
      paymentStatus: "completed",
      payment: { method: "online", status: "completed" },
      status: { code: "CONFIRMED", label: "Order confirmed", kind: "upcoming", terminal: false },
    });
    savedDocs["orders/ord_nameless_addon"].items[0].modifiers = [
      { id: "opt_nameless", name: "ClientNamedCheese\nInjected", price: 25 },
    ];

    expect(await pushOrderToPetpooja("ord_nameless_addon")).toBe(false);
    const doc = savedDocs["orders/ord_nameless_addon"];
    expect(doc.petpoojaStatus).toBe("blocked_configuration");
    expect(String(doc.lastPetpoojaError)).toContain("no catalog option name");
    expect(String(doc.lastPetpoojaError)).not.toMatch(/[\r\n]/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a nameless catalog VARIATION parks instead of printing the client selection name", async () => {
    seedCatalogWithOptions();
    baseOrder("ord_nameless_variation", {
      paymentChannel: "razorpay",
      paymentMethod: "online",
      paymentStatus: "completed",
      payment: { method: "online", status: "completed" },
      status: { code: "CONFIRMED", label: "Order confirmed", kind: "upcoming", terminal: false },
    });
    savedDocs["orders/ord_nameless_variation"].items[0].customizations = [
      { id: "var_nameless", name: "ClientNamedLarge" },
    ];

    expect(await pushOrderToPetpooja("ord_nameless_variation")).toBe(false);
    const doc = savedDocs["orders/ord_nameless_variation"];
    expect(doc.petpoojaStatus).toBe("blocked_configuration");
    expect(String(doc.lastPetpoojaError)).toContain("no catalog option name");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("ticket truth — unpriced COD repricing keeps the customer for scoped coupons", () => {
  it("a customer-scoped coupon discount survives repricing (total is not inflated)", async () => {
    seedBranchAndCatalog();
    // The catalog's captured tax flag is metadata now (classification is the
    // order's persisted pricing), and this order is deliberately UNPRICED, so
    // the push re-prices it: the engine's exclusive grandTotal (GST ADDED on
    // the net food) is exactly the KOT total the builder composes.
    savedDocs[`products/prod_${BRANCH}_7765862`].petpoojaTaxInclusive = true;
    savedDocs["coupons/ADM20"] = {
      code: "ADM20",
      active: true,
      discountType: "percent",
      value: 20,
      maxDiscount: 200,
      minOrder: 0,
      validFromMs: null,
      validToMs: null,
      perCustomerLimit: null,
      totalCap: null,
      branchScope: [BRANCH],
      customerScope: ["cust_adm_1"],
    };
    // Server-cash (admitted), deliberately UNPRICED: pricing is recomputed
    // at push time from the catalog + this order's coupon.
    baseOrder("ord_unpriced_coupon", {
      paymentChannel: "cash",
      paymentMethod: "cod",
      paymentStatus: "pending",
      payment: { method: "cod", status: "pending" },
      couponCode: "ADM20",
      pricing: undefined,
    });

    fetchMock.mockResolvedValueOnce(posAck("ord_unpriced_coupon"));
    expect(await pushOrderToPetpooja("ord_unpriced_coupon")).toBe(true);

    const doc = savedDocs["orders/ord_unpriced_coupon"];
    // 20% of the 199 catalog base was discounted: had customerId been
    // dropped, the customer-scoped evaluation would have discounted 0 and
    // inflated the KOT/grand total back to the undiscounted figure.
    expect(Number(doc.pricing.discount)).toBeGreaterThan(0);
    expect(Number(doc.pricing.discount)).toBeCloseTo(40, 0);
    expect(Number(doc.pricing.grandTotal)).toBeLessThan(199);
    expect(doc.petpoojaStatus).toBe("synced");
  });
});
