import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";

/**
 * KOT queue durability: every lane that confirms/accepts an order stamps the
 * guarded `pending_retry` queue fields in the SAME transaction, so a
 * disabled bridge, a crash before the inline push, or a failed push-claim
 * transaction can no longer strand a paid/cash order with no
 * `petpoojaStatus` for the retry worker to find.
 *
 * This suite pins:
 *   - the pure shared helper's guards (never overwrites acceptance, park,
 *     processing, dead-letter or not-applicable rows) and the webhook
 *     handler's re-export of it;
 *   - the durable queue helper used by the claim-failure path;
 *   - a push-claim transaction failure throws the typed retryable
 *     `PETPOOJA_CLAIM_UNAVAILABLE` (503) instead of a silent `false`, with
 *     `queuedForRetry` saying whether the queue stamp actually landed;
 *   - a disabled bridge leaves a pre-stamped queue row untouched for the
 *     retry worker (no claim, no POST, no relabel);
 *   - inline push on an already-stamped order still sends exactly one KOT.
 *
 * Lane-level stamps (verify confirm, server cash create, staff accept) are
 * pinned in razorpay.service.test.ts, cash.cod-lifecycle.test.ts and
 * orders.cod-delivery-handover.test.ts respectively.
 */
const { mockDb, savedDocs, hooks } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const hooks = {
    txCalls: 0,
    failTxCalls: new Set<number>(),
  };

  const docRef = (col: string, id: string): any => {
    const path = `${col}/${id}`;
    const ref: any = {
      id,
      path,
      get: vi.fn(async () => ({
        exists: Object.prototype.hasOwnProperty.call(savedDocs, path),
        id,
        data: () => savedDocs[path],
        ref,
      })),
      set: vi.fn(async (data: any, opts?: any) => {
        savedDocs[path] =
          opts?.merge && savedDocs[path] ? { ...savedDocs[path], ...data } : { ...data };
      }),
      update: vi.fn(async (data: any) => {
        savedDocs[path] = { ...(savedDocs[path] || {}), ...data };
      }),
    };
    return ref;
  };

  const mockDb: any = {
    collection: (col: string) => ({ doc: (id: string) => docRef(col, id) }),
    runTransaction: vi.fn(async (fn: any) => {
      hooks.txCalls++;
      if (hooks.failTxCalls.has(hooks.txCalls)) {
        throw new Error("simulated claim transaction contention");
      }
      return fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
        update: (ref: any, data: any) => ref.update(data),
      });
    }),
  };
  return { mockDb, savedDocs, hooks };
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
  posSyncQueueFields,
  isCashOrPayAtStoreOrder,
  isPaidCounterUpiWalkIn,
} from "../src/modules/payments/posSyncQueue";
import { webhookConfirmPosSyncFields } from "../src/modules/payments/webhookHandler";
import {
  pushOrderToPetpooja,
  queueOrderForPetpoojaRetry,
  PetpoojaClaimUnavailableError,
} from "../src/modules/petpooja/orderPush";
import { config } from "../src/config/env";

const QUEUED = { petpoojaStatus: "pending_retry", petpoojaSyncStatus: "pending_retry" };

describe("posSyncQueueFields — the shared guarded queue stamp", () => {
  it("queues a bare confirmed order on both status fields", () => {
    expect(posSyncQueueFields({})).toEqual(QUEUED);
    expect(posSyncQueueFields({ status: { code: "CONFIRMED" } })).toEqual(QUEUED);
    // Already queued stays queued (idempotent re-stamp).
    expect(posSyncQueueFields({ petpoojaStatus: "pending_retry" })).toEqual(QUEUED);
  });

  it("never overwrites acceptance, park, in-flight or dead-letter rows", () => {
    expect(posSyncQueueFields({ petpoojaOrderId: "pp_1" })).toEqual({});
    expect(posSyncQueueFields({ petpoojaAcceptedNoId: true })).toEqual({});
    expect(posSyncQueueFields({ petpoojaAmbiguousProcessing: true })).toEqual({});
    // W5-R6-F2: BOTH spellings decide. Legacy/partial rows carry only one, so a
    // settled `petpoojaSyncStatus` beside a missing canonical field must still
    // refuse the stamp (otherwise the row is dragged back into the retry lane).
    for (const field of ["petpoojaStatus", "petpoojaSyncStatus"]) {
      for (const status of [
        "processing",
        "synced",
        "reconciliation_required",
        "blocked_configuration",
        "pending_configuration",
        "failed",
        "not_applicable",
        "accepted_unconfirmed",
      ]) {
        expect(posSyncQueueFields({ [field]: status }), `${field}=${status}`).toEqual({});
      }
    }
    // A settled MIRROR status outranks a canonical `pending_retry`: settling is
    // the newer knowledge, and requeueing a parked/accepted row is the hazard.
    expect(
      posSyncQueueFields({ petpoojaStatus: "pending_retry", petpoojaSyncStatus: "synced" })
    ).toEqual({});
    expect(
      posSyncQueueFields({
        petpoojaStatus: "pending_retry",
        petpoojaSyncStatus: "reconciliation_required",
      })
    ).toEqual({});
    // A mirror-only queued row re-stamps idempotently (still the retry lane).
    expect(posSyncQueueFields({ petpoojaSyncStatus: "pending_retry" })).toEqual(QUEUED);
    expect(posSyncQueueFields(null)).toEqual({});
    expect(posSyncQueueFields(undefined)).toEqual({});
    expect(posSyncQueueFields("order")).toEqual({});
  });

  it("is the exact export the webhook handler has always provided", () => {
    expect(webhookConfirmPosSyncFields).toBe(posSyncQueueFields);
    expect(webhookConfirmPosSyncFields({})).toEqual(QUEUED);
    expect(webhookConfirmPosSyncFields({ petpoojaStatus: "synced" })).toEqual({});
  });

  it("shares the cash / paid-counter-UPI classification with orderPush", () => {
    expect(isCashOrPayAtStoreOrder({ payment: { method: "cod" } })).toBe(true);
    expect(isCashOrPayAtStoreOrder({ paymentMethod: "cash" })).toBe(true);
    expect(isCashOrPayAtStoreOrder({ payment: { method: "upi" } })).toBe(false);
    const paidWalkIn = {
      customerId: "cust_walkin",
      userId: "cust_walkin",
      walkInActorUid: "staff_1",
      paymentMethod: "upi",
      paymentStatus: "completed",
      payment: { method: "upi", status: "completed" },
    };
    expect(isPaidCounterUpiWalkIn(paidWalkIn)).toBe(true);
    expect(isPaidCounterUpiWalkIn({ ...paidWalkIn, paymentStatus: "pending" })).toBe(false);
    expect(isPaidCounterUpiWalkIn({ ...paidWalkIn, customerId: "cust_other" })).toBe(false);
  });
});

describe("KOT queue durability — push claim failure and durable queue", () => {
  const status = (code: string) => ({ code, label: code, kind: "upcoming", terminal: false });
  const fetchMock = vi.fn();
  let prevMock: boolean;
  let prevEnabled: boolean;

  function seedPushableOrder(id: string, extra: Record<string, any> = {}) {
    savedDocs[`orders/${id}`] = {
      id,
      fulfillment: "takeaway",
      branchId: "branch_a",
      customerName: "Queue Customer",
      customerPhone: "+919825000011",
      items: [{ id: "itm_1", name: "Burger", price: 199, quantity: 1 }],
      pricing: { grandTotal: 199, gst: 9.95 },
      // Server-cash marker: born admitted, so the admission-gated durable
      // queue accepts it (an unmarked PLACED cod draft must NOT queue).
      paymentChannel: "cash",
      payment: { method: "cod", status: "pending" },
      status: status("PLACED"),
      ...extra,
    };
  }

  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    hooks.txCalls = 0;
    hooks.failTxCalls.clear();
    prevMock = config.mock.petpoojaPos;
    prevEnabled = config.petpooja.enabled;
    config.mock.petpoojaPos = false; // live path — the POS POST is stubbed
    config.petpooja.enabled = true;
    fetchMock.mockReset();
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ success: "1", petpooja_order_id: "pp_queue_1" }),
      text: async () => JSON.stringify({ success: "1", petpooja_order_id: "pp_queue_1" }),
    });
    vi.stubGlobal("fetch", fetchMock);
    savedDocs["branches/branch_a"] = {
      petpoojaStoreId: "res_a",
      petpoojaTaxes: [
        { id: "3928", name: "CGST", rate: 2.5 },
        { id: "3929", name: "SGST", rate: 2.5 },
      ],
    };
    savedDocs["products/itm_1"] = {
      id: "itm_1",
      branchId: "branch_a",
      name: "Burger",
      price: 199,
      inStock: true,
      petpoojaItemId: "7765862",
    };
  });

  afterEach(() => {
    config.mock.petpoojaPos = prevMock;
    config.petpooja.enabled = prevEnabled;
    vi.unstubAllGlobals();
  });

  it("queueOrderForPetpoojaRetry stamps a bare order and refuses owned rows", async () => {
    seedPushableOrder("ord_bare");
    await expect(queueOrderForPetpoojaRetry("ord_bare")).resolves.toBe(true);
    expect(savedDocs["orders/ord_bare"]).toMatchObject(QUEUED);

    seedPushableOrder("ord_synced", {
      petpoojaStatus: "synced",
      petpoojaSyncStatus: "synced",
      petpoojaOrderId: "pp_existing",
    });
    await expect(queueOrderForPetpoojaRetry("ord_synced")).resolves.toBe(false);
    expect(savedDocs["orders/ord_synced"].petpoojaStatus).toBe("synced");

    seedPushableOrder("ord_cancelled", {
      status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
    });
    await expect(queueOrderForPetpoojaRetry("ord_cancelled")).resolves.toBe(false);
    expect(savedDocs["orders/ord_cancelled"].petpoojaStatus).toBeUndefined();

    await expect(queueOrderForPetpoojaRetry("ord_missing")).resolves.toBe(false);
  });

  it("queueOrderForPetpoojaRetry refuses unadmitted orders (no pending_retry stamp)", async () => {
    // PLACED unpaid cash draft: no server marker, no capture, not accepted.
    seedPushableOrder("ord_unpaid_draft", { paymentChannel: undefined });
    await expect(queueOrderForPetpoojaRetry("ord_unpaid_draft")).resolves.toBe(false);
    expect(savedDocs["orders/ord_unpaid_draft"].petpoojaStatus).toBeUndefined();

    // PLACED unpaid online draft.
    seedPushableOrder("ord_unpaid_online", {
      paymentChannel: undefined,
      paymentMethod: "online",
      paymentStatus: "pending",
      payment: { method: "online", status: "pending" },
    });
    await expect(queueOrderForPetpoojaRetry("ord_unpaid_online")).resolves.toBe(false);
    expect(savedDocs["orders/ord_unpaid_online"].petpoojaStatus).toBeUndefined();

    // Legacy capture carve-out (server lane): paid status, no channel marker.
    seedPushableOrder("ord_legacy_capture", {
      paymentChannel: undefined,
      paymentMethod: "online",
      paymentStatus: "completed",
      payment: { method: "online", status: "completed" },
      status: status("CONFIRMED"),
    });
    await expect(queueOrderForPetpoojaRetry("ord_legacy_capture")).resolves.toBe(true);
    expect(savedDocs["orders/ord_legacy_capture"]).toMatchObject(QUEUED);

    // Caller-present (manual staff) queueing is strict: the same legacy
    // capture shape does NOT queue for a manual caller without the marker.
    seedPushableOrder("ord_legacy_manual", {
      paymentChannel: undefined,
      paymentMethod: "online",
      paymentStatus: "completed",
      payment: { method: "online", status: "completed" },
      status: status("CONFIRMED"),
    });
    const staff = { uid: "staff_q", role: "branch_staff", branchIds: ["branch_a"] } as any;
    await expect(queueOrderForPetpoojaRetry("ord_legacy_manual", staff)).resolves.toBe(false);
    expect(savedDocs["orders/ord_legacy_manual"].petpoojaStatus).toBeUndefined();
  });

  it("a failed push-claim transaction throws the typed retryable error and leaves the order queued", async () => {
    // As the stamped lanes leave it: queued before the inline push.
    seedPushableOrder("ord_claim_fail", { ...QUEUED });
    hooks.failTxCalls.add(1); // the push claim; the queue re-check is tx #2

    const caught: any = await pushOrderToPetpooja("ord_claim_fail").catch((e) => e);

    expect(caught).toBeInstanceOf(PetpoojaClaimUnavailableError);
    expect(caught.code).toBe("PETPOOJA_CLAIM_UNAVAILABLE");
    expect(caught.statusCode).toBe(503);
    expect(caught.queuedForRetry).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    // Nothing was claimed or sent, and the retry worker can still see it.
    const order = savedDocs["orders/ord_claim_fail"];
    expect(order).toMatchObject(QUEUED);
    expect(order.petpoojaPushClaimedAt).toBeUndefined();
    expect(order.petpoojaOrderId).toBeUndefined();
  });

  it("a failed push-claim on a never-queued order queues it durably before throwing", async () => {
    seedPushableOrder("ord_claim_fail_bare");
    hooks.failTxCalls.add(1);

    const caught: any = await pushOrderToPetpooja("ord_claim_fail_bare").catch((e) => e);

    expect(caught?.code).toBe("PETPOOJA_CLAIM_UNAVAILABLE");
    expect(caught?.queuedForRetry).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(savedDocs["orders/ord_claim_fail_bare"]).toMatchObject(QUEUED);
  });

  it("a failed push-claim against a processing-owned row does not overwrite it", async () => {
    seedPushableOrder("ord_claim_processing", {
      petpoojaStatus: "processing",
      petpoojaSyncStatus: "processing",
    });
    hooks.failTxCalls.add(1);

    const caught: any = await pushOrderToPetpooja("ord_claim_processing").catch((e) => e);

    expect(caught?.code).toBe("PETPOOJA_CLAIM_UNAVAILABLE");
    // The scheduler's thrown-push release owns a `processing` row; claiming
    // a queue write here would be a lie and a clobber.
    expect(caught?.queuedForRetry).toBe(false);
    expect(savedDocs["orders/ord_claim_processing"].petpoojaStatus).toBe("processing");
  });

  it("disabled bridge: a pre-stamped queue row is left exactly as queued", async () => {
    config.petpooja.enabled = false;
    seedPushableOrder("ord_disabled_queue", { ...QUEUED });

    const caught: any = await pushOrderToPetpooja("ord_disabled_queue").catch((e) => e);

    expect(caught?.code).toBe("PETPOOJA_DISABLED");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(hooks.txCalls).toBe(0);
    expect(savedDocs["orders/ord_disabled_queue"]).toMatchObject(QUEUED);
  });

  it("inline push on a stamped order sends exactly one KOT (replay dedupes)", async () => {
    seedPushableOrder("ord_stamped_push", { ...QUEUED });

    await expect(pushOrderToPetpooja("ord_stamped_push")).resolves.toBe(true);
    await expect(pushOrderToPetpooja("ord_stamped_push")).resolves.toBe(true);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(savedDocs["orders/ord_stamped_push"].petpoojaOrderId).toBe("pp_queue_1");
    expect(savedDocs["orders/ord_stamped_push"].petpoojaStatus).toBe("synced");
  });
});
