import { describe, it, expect, vi, beforeEach } from "vitest";

// Finding 5 regressions: item86ingSync's Petpooja status webhook must never
// rewind a TERMINAL order (DELIVERED/CANCELLED), must dedupe replays by event
// id inside a freshness window, and must park at most ONE POS-cancel refund
// request per order even under concurrent replays.
const { mockDb, savedDocs } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  let autoId = 0;
  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: vi.fn(async () => ({
        exists: Object.prototype.hasOwnProperty.call(savedDocs, path),
        data: () => savedDocs[path],
        ref: docRef(col, id),
      })),
      set: vi.fn(async (data: any, opts?: any) => {
        savedDocs[path] =
          opts?.merge && savedDocs[path] ? { ...savedDocs[path], ...data } : data;
      }),
    };
  };
  const query = (col: string) => {
    const filters: Array<[string, string, any]> = [];
    const q: any = {
      where: (f: string, op: string, v: any) => {
        filters.push([f, op, v]);
        return q;
      },
      limit: () => q,
      get: vi.fn(async () => {
        const docs = Object.keys(savedDocs)
          .filter(
            (p) =>
              p.startsWith(`${col}/`) &&
              filters.every(([f, op, v]) =>
                op === "==" ? savedDocs[p]?.[f] === v : false
              )
          )
          .map((p) => {
            const id = p.slice(col.length + 1);
            return { id, ref: docRef(col, id), exists: true, data: () => savedDocs[p] };
          });
        return { docs, empty: docs.length === 0 };
      }),
    };
    return q;
  };
  const mockDb: any = {
    collection: (col: string) => ({
      doc: (id?: string) => docRef(col, id || `auto_${++autoId}`),
      where: query(col).where,
    }),
    runTransaction: vi.fn(async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
      })
    ),
  };
  return { mockDb, savedDocs };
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
  handlePetpoojaWebhook as handlePetpoojaWebhookVerified,
  resolveBranchIdForRestId,
} from "../src/modules/petpooja/item86ingSync";

// Default-deny (2026-10-28): the production handler writes canonical order
// state ONLY for an explicit verified auth context (`authenticated: true`).
// The regressions below target terminal/replay/resolution behaviour, so they
// opt into that trusted path here. The default-deny matrix (omitted, empty and
// malformed auth) has its own suite:
// tests/petpooja.webhook-auth-default-deny.test.ts.
const handlePetpoojaWebhook = (
  payload: any,
  auth?: { authenticated?: boolean }
) => handlePetpoojaWebhookVerified(payload, auth ?? { authenticated: true });

const seedDelivered = (id: string, extra: Record<string, any> = {}) => {
  savedDocs["branches/branch_t1"] = { petpoojaStoreId: "31z58ciw0h", name: "HL Road" };
  savedDocs[`orders/${id}`] = {
    id,
    branchId: "branch_t1",
    status: { code: "DELIVERED", label: "Delivered", kind: "completed", terminal: true },
    payment: { razorpayPaymentId: "pay_t1" },
    ...extra,
  };
};

const seedInProgress = (id: string, extra: Record<string, any> = {}) => {
  savedDocs["branches/branch_t1"] = { petpoojaStoreId: "31z58ciw0h", name: "HL Road" };
  savedDocs[`orders/${id}`] = {
    id,
    branchId: "branch_t1",
    status: { code: "CONFIRMED", label: "Order confirmed", kind: "upcoming", terminal: false },
    payment: { razorpayPaymentId: "pay_t1" },
    ...extra,
  };
};

const refundDocs = () =>
  Object.keys(savedDocs).filter((p) => p.startsWith("refunds/"));

describe("Petpooja status webhook — terminal-state guard (finding 5)", () => {
  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  });

  it("settles a COD cash order on authenticated POS DELIVERED (status 10)", async () => {
    seedInProgress("ord_cod_pos", {
      paymentChannel: "cash",
      paymentMethod: "cod",
      paymentStatus: "pending",
      payment: { method: "cod", status: "pending" },
      cashDuePaise: 10900,
      settlementEffectiveAtMs: Date.now() - 86_400_000,
    });
    await handlePetpoojaWebhook({ restID: "31z58ciw0h", order_id: "ord_cod_pos", status: 10 });
    const doc = savedDocs["orders/ord_cod_pos"];
    expect(doc.status).toMatchObject({ code: "DELIVERED", terminal: true });
    expect(doc.cashCollectedPaise).toBe(10900);
    expect(doc.paymentStatus).toBe("paid");
    expect(typeof doc.cashCompletedAtMs).toBe("number");
    expect(doc.settlementEffectiveAtMs).toBe(doc.cashCompletedAtMs);
    expect(doc.receiptEvidence).toMatchObject({ kind: "cash", paise: 10900, by: "server" });
  });

  it("ignores a late 'accepted' after DELIVERED — no rewind", async () => {
    seedDelivered("ord_1");
    await handlePetpoojaWebhook({ restID: "31z58ciw0h", order_id: "ord_1", status: 2 });
    expect(savedDocs["orders/ord_1"].status).toMatchObject({ code: "DELIVERED", terminal: true });
    // No side-channel rewrite either: kitchen status marker stays absent.
    expect(savedDocs["orders/ord_1"].petpoojaKitchenStatus).toBeUndefined();
  });

  it("ignores a late CANCELLED after DELIVERED — no refund parked, no money movement", async () => {
    seedDelivered("ord_2");
    await handlePetpoojaWebhook({ restID: "31z58ciw0h", order_id: "ord_2", status: -1, cancel_reason: "late replay" });
    expect(savedDocs["orders/ord_2"].status).toMatchObject({ code: "DELIVERED" });
    expect(refundDocs()).toEqual([]);
    expect(savedDocs["orders/ord_2"].payment?.refundStatus).toBeUndefined();
  });

  it("honors legacy bare-string terminal statuses too", async () => {
    savedDocs["orders/ord_3"] = {
      id: "ord_3",
      branchId: "branch_t1",
      status: "DELIVERED",
      payment: { razorpayPaymentId: "pay_t3" },
    };
    await handlePetpoojaWebhook({ restID: "31z58ciw0h", order_id: "ord_3", status: -1 });
    expect(savedDocs["orders/ord_3"].status).toBe("DELIVERED");
    expect(refundDocs()).toEqual([]);
  });

  it("still parks a refund request for a LEGITIMATE kitchen cancel (non-terminal order)", async () => {
    seedInProgress("ord_4");
    await handlePetpoojaWebhook({ restID: "31z58ciw0h", order_id: "ord_4", status: -1, cancel_reason: "item 86ed" });
    expect(savedDocs["orders/ord_4"].status).toMatchObject({ code: "CANCELLED", terminal: true });
    expect(refundDocs()).toEqual(["refunds/refund_pos_cancel_ord_4"]);
    expect(savedDocs["refunds/refund_pos_cancel_ord_4"]).toMatchObject({
      orderId: "ord_4",
      status: "PENDING",
      reason: "POS_CANCELLED",
    });
    expect(savedDocs["orders/ord_4"].payment?.refundStatus).toBe("PENDING_APPROVAL");
  });

  it("parks exactly ONE refund doc under CONCURRENT replayed cancels", async () => {
    seedInProgress("ord_5");
    await Promise.all([
      handlePetpoojaWebhook({ restID: "31z58ciw0h", order_id: "ord_5", status: -1 }),
      handlePetpoojaWebhook({ restID: "31z58ciw0h", order_id: "ord_5", status: -1 }),
    ]);
    expect(refundDocs()).toEqual(["refunds/refund_pos_cancel_ord_5"]);
  });
});

describe("Petpooja status webhook — event-id replay defense (finding 5)", () => {
  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  });

  it("dedupes a redelivered event id inside the 15-min freshness window", async () => {
    seedInProgress("ord_r1");
    await handlePetpoojaWebhook({ restID: "31z58ciw0h", order_id: "ord_r1", status: 5, id: "evt_100" });
    expect(savedDocs["orders/ord_r1"].status).toMatchObject({ code: "READY_FOR_PICKUP" });
    expect(savedDocs["orders/ord_r1"].petpoojaKitchenStatus).toBe(5);

    // Redelivery of the SAME event: no re-apply (status/kitchen marker frozen).
    savedDocs["orders/ord_r1"].petpoojaKitchenStatus = "tampered";
    await handlePetpoojaWebhook({ restID: "31z58ciw0h", order_id: "ord_r1", status: 2, id: "evt_100" });
    expect(savedDocs["orders/ord_r1"].petpoojaKitchenStatus).toBe("tampered");
    expect(savedDocs["orders/ord_r1"].status).toMatchObject({ code: "READY_FOR_PICKUP" });
  });

  it("applies a same-id event OUTSIDE the freshness window (marker is bounded)", async () => {
    seedInProgress("ord_r2");
    savedDocs["orders/ord_r2"].petpoojaWebhookEventId = "evt_200";
    savedDocs["orders/ord_r2"].petpoojaWebhookReceivedAtMs = Date.now() - 16 * 60 * 1000;
    await handlePetpoojaWebhook({ restID: "31z58ciw0h", order_id: "ord_r2", status: 5, id: "evt_200" });
    expect(savedDocs["orders/ord_r2"].status).toMatchObject({ code: "READY_FOR_PICKUP" });
  });

  it("applies distinct event ids in sequence (no false dedupe)", async () => {
    seedInProgress("ord_r3");
    await handlePetpoojaWebhook({ restID: "31z58ciw0h", order_id: "ord_r3", status: 5, id: "evt_a" });
    await handlePetpoojaWebhook({ restID: "31z58ciw0h", order_id: "ord_r3", status: 10, id: "evt_b" });
    expect(savedDocs["orders/ord_r3"].status).toMatchObject({ code: "DELIVERED", terminal: true });
    expect(savedDocs["orders/ord_r3"].petpoojaWebhookEventId).toBe("evt_b");
  });
});

// Petpooja's Configuration page points BOTH "Get Store Status" and "Update
// Store Status" at /petpooja/webhook, but those payloads carry no order id
// ({"restID":"...","status":"1"}), so the order-lifecycle path threw and the
// endpoint answered HTTP 500 — which Petpooja reads as a broken webhook and
// retries or disables. Store-status pings must be recognised, not error.
describe("handlePetpoojaWebhook — store-status pings", () => {
  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  });

  it("accepts a store-status payload instead of throwing", async () => {
    // The exact shape Petpooja's Configuration page sends. Used to be HTTP 500
    // {"error":"Missing order_id in Petpooja status webhook payload"}.
    await expect(
      handlePetpoojaWebhook({ restID: "31z58ciw0h", status: "1" })
    ).resolves.toBeUndefined();
  });

  it("records the ping so the status encoding can be confirmed from real traffic", async () => {
    await handlePetpoojaWebhook({ restID: "31z58ciw0h", status: "1" });
    const rec = savedDocs["petpooja_store_status_events/ss_31z58ciw0h"];
    expect(rec).toBeDefined();
    expect(rec.restId).toBe("31z58ciw0h");
    expect(rec.rawStatus).toBe("1");
    // Unlinked outlet: recorded with branchId null, nothing mutated.
    expect(rec.branchId).toBeNull();
  });

  it("resolves the branch once the outlet IS linked", async () => {
    savedDocs["branches/hl-road"] = { petpoojaStoreId: "31z58ciw0h", name: "HL Road" };
    await handlePetpoojaWebhook({ restID: "31z58ciw0h", status: "1" });
    expect(savedDocs["petpooja_store_status_events/ss_31z58ciw0h"].branchId).toBe("hl-road");
  });

  it("does NOT mutate branch ordering state on an unverified encoding", async () => {
    savedDocs["branches/hl-road"] = {
      petpoojaStoreId: "31z58ciw0h",
      acceptingOrdersStatus: "open",
      status: "active",
    };
    await handlePetpoojaWebhook({ restID: "31z58ciw0h", status: "0" });
    // A guessed encoding must not close a live outlet.
    expect(savedDocs["branches/hl-road"].acceptingOrdersStatus).toBe("open");
    expect(savedDocs["branches/hl-road"].status).toBe("active");
  });

  it("still fails loudly when NO order id and NO store-status shape is present", async () => {
    // The guard is narrow: an unidentifiable payload must not silently pass.
    await expect(handlePetpoojaWebhook({ unrelated: true })).rejects.toThrow(
      /Missing order_id/
    );
  });

  it("never shadows a real order event that also carries restID + status", async () => {
    // Order events carry restID and status too, so the store-status branch must
    // only be reachable when there is NO order id. The order path parks an
    // unknown order for review, which proves the event went the order way.
    await handlePetpoojaWebhook({ order_id: "ord_ss", restID: "31z58ciw0h", status: 2 });
    expect(savedDocs["unmatched_petpooja_orders/upo_ord_ss"]).toBeDefined();
  });
});

// The documented order-status callback carries `orderID` as a CLIENT reference
// (vendor blueprint); it is treated as a POS id only when a branch-scoped
// petpoojaOrderId lookup proves it. Before this, the key was never read, nothing
// in the codebase was keyed on `petpoojaOrderId`, and such a payload was
// swallowed by the store-status branch — so a genuine Accept/Reject could never
// reach the order it referred to. The cases below pin BOTH readings: proven POS
// ids still resolve, and unproven ids never become petpoojaOrderId.
describe("handlePetpoojaWebhook — POS-assigned order id (only when proven)", () => {
  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  });

  it("records an unproven callback id without claiming it as the POS id, and promotes out of pending_retry", async () => {
    savedDocs["branches/branch_t1"] = { petpoojaStoreId: "31z58ciw0h", name: "HL Road" };
    // The outbound relay parks an order here when save_order echoes orderID:"".
    savedDocs["orders/ord_pos"] = {
      id: "ord_pos",
      branchId: "branch_t1",
      petpoojaStatus: "pending_retry",
      petpoojaSyncStatus: "pending_retry",
      status: { code: "PENDING", label: "Pending", kind: "upcoming", terminal: false },
    };
    await handlePetpoojaWebhook({
      order_id: "ord_pos",
      restID: "31z58ciw0h",
      orderID: "PP-9001",
      status: "Accept",
    });
    const doc = savedDocs["orders/ord_pos"];
    expect(doc.status).toMatchObject({ code: "CONFIRMED" });
    expect(doc.petpoojaKitchenStatus).toBe("Accept");
    // The documented callback `orderID` is a CLIENT id. With no POS-issued id
    // proven, it must not be promoted onto petpoojaOrderId (that would fabricate
    // provenance and poison the outbound dedupe). It is kept for visibility and
    // the order is marked accepted-no-id truthfully.
    expect(doc.petpoojaOrderId).toBeUndefined();
    expect(doc.petpoojaCallbackOrderId).toBe("PP-9001");
    expect(doc.petpoojaAcceptedNoId).toBe(true);
    // Promoted, or the retry worker would keep re-pushing an accepted order.
    expect(doc.petpoojaStatus).toBe("synced");
    expect(doc.petpoojaSyncStatus).toBe("synced");
    // An order event must never be recorded as a store-status ping.
    expect(savedDocs["petpooja_store_status_events/ss_31z58ciw0h"]).toBeUndefined();
  });

  it("promotes an accepted_unconfirmed order to synced when an authenticated callback proves its POS id", async () => {
    savedDocs["branches/branch_t1"] = { petpoojaStoreId: "31z58ciw0h", name: "HL Road" };
    savedDocs["orders/ord_promote"] = {
      id: "ord_promote",
      branchId: "branch_t1",
      petpoojaOrderId: "PP-PROMOTE-1",
      petpoojaAcceptedNoId: true,
      petpoojaStatus: "accepted_unconfirmed",
      petpoojaSyncStatus: "accepted_unconfirmed",
      status: { code: "PENDING", label: "Pending", kind: "upcoming", terminal: false },
    };
    await handlePetpoojaWebhook({
      restID: "31z58ciw0h",
      orderID: "PP-PROMOTE-1",
      status: "Accept",
    });
    const doc = savedDocs["orders/ord_promote"];
    // The new accepted_unconfirmed state must not block the genuine
    // post-acceptance promotion path.
    expect(doc.petpoojaStatus).toBe("synced");
    expect(doc.petpoojaSyncStatus).toBe("synced");
    expect(doc.petpoojaOrderId).toBe("PP-PROMOTE-1");
  });

  it("stamps an authenticated explicit POS id onto an accepted_unconfirmed order and syncs it", async () => {
    savedDocs["branches/branch_t1"] = { petpoojaStoreId: "31z58ciw0h", name: "HL Road" };
    savedDocs["orders/ord_promote2"] = {
      id: "ord_promote2",
      branchId: "branch_t1",
      petpoojaAcceptedNoId: true,
      petpoojaStatus: "accepted_unconfirmed",
      petpoojaSyncStatus: "accepted_unconfirmed",
      status: { code: "PENDING", label: "Pending", kind: "upcoming", terminal: false },
    };
    await handlePetpoojaWebhook({
      order_id: "ord_promote2",
      restID: "31z58ciw0h",
      petpooja_order_id: "PP-EXPLICIT-2",
      status: "Accept",
    });
    const doc = savedDocs["orders/ord_promote2"];
    expect(doc.petpoojaOrderId).toBe("PP-EXPLICIT-2");
    expect(doc.petpoojaStatus).toBe("synced");
    expect(doc.petpoojaSyncStatus).toBe("synced");
  });

  it("resolves an order from the POS id alone, with no client reference in the payload", async () => {
    savedDocs["branches/branch_t1"] = { petpoojaStoreId: "31z58ciw0h", name: "HL Road" };
    savedDocs["orders/ord_bypos"] = {
      id: "ord_bypos",
      branchId: "branch_t1",
      petpoojaOrderId: "PP-9002",
      petpoojaStatus: "synced",
      status: { code: "PENDING", label: "Pending", kind: "upcoming", terminal: false },
    };
    // No order_id / clientOrderID at all — the shape that used to be swallowed.
    await handlePetpoojaWebhook({
      restID: "31z58ciw0h",
      orderID: "PP-9002",
      status: "Accept",
    });
    const doc = savedDocs["orders/ord_bypos"];
    expect(doc.status).toMatchObject({ code: "CONFIRMED" });
    expect(doc.petpoojaKitchenStatus).toBe("Accept");
    expect(doc.petpoojaOrderId).toBe("PP-9002");
    expect(savedDocs["petpooja_store_status_events/ss_31z58ciw0h"]).toBeUndefined();
  });

  it("refuses a POS id matching only an order outside the restID's branch", async () => {
    savedDocs["branches/branch_t2"] = { petpoojaStoreId: "31z58ciw0h" };
    savedDocs["orders/ord_other"] = {
      id: "ord_other",
      branchId: "branch_t1",
      petpoojaOrderId: "PP-9003",
      status: { code: "PENDING", label: "Pending", kind: "upcoming", terminal: false },
    };
    await handlePetpoojaWebhook({
      restID: "31z58ciw0h",
      orderID: "PP-9003",
      status: "Accept",
    });
    // The wrong branch's order must not be touched...
    expect(savedDocs["orders/ord_other"].petpoojaKitchenStatus).toBeUndefined();
    // ...and the event is parked for review instead.
    expect(savedDocs["unmatched_petpooja_orders/upo_PP-9003"]).toBeDefined();
  });

  it("parks an unknown POS-shaped id rather than rejecting the callback", async () => {
    await handlePetpoojaWebhook({
      restID: "31z58ciw0h",
      orderID: "PP-9999",
      status: "Accept",
    });
    const parked = savedDocs["unmatched_petpooja_orders/upo_PP-9999"];
    expect(parked).toMatchObject({ status: "needs_review" });
    // Unproven ids are not labelled POS ids in the review queue.
    expect(parked.posOrderId).toBeNull();
    expect(parked.callbackOrderId).toBe("PP-9999");
  });

  // ---- Untrusted (no verified credential) callers ----
  // The middleware now 401s every order callback that arrives without the
  // static bearer token, so these exercise the handler's own default-deny
  // (second line of defence: a wiring bug or a direct call must not write).

  it("refuses an untrusted bare POS id — no restID means no outlet scoping", async () => {
    savedDocs["branches/branch_t1"] = { petpoojaStoreId: "31z58ciw0h" };
    savedDocs["orders/ord_bare"] = {
      id: "ord_bare",
      branchId: "branch_t1",
      petpoojaOrderId: "PP-9004",
      status: { code: "PENDING", label: "Pending", kind: "upcoming", terminal: false },
    };
    await handlePetpoojaWebhook({ orderID: "PP-9004", status: "Accept" }, { authenticated: false });
    // The order must be untouched, and the claim parked instead.
    expect(savedDocs["orders/ord_bare"].petpoojaKitchenStatus).toBeUndefined();
    expect(savedDocs["unmatched_petpooja_orders/upo_PP-9004"]).toBeDefined();
  });

  it("does not let an untrusted callback write ANY canonical order state", async () => {
    savedDocs["branches/branch_t1"] = { petpoojaStoreId: "31z58ciw0h" };
    savedDocs["orders/ord_untrusted"] = {
      id: "ord_untrusted",
      branchId: "branch_t1",
      petpoojaStatus: "pending_retry",
      petpoojaSyncStatus: "pending_retry",
      status: { code: "PENDING", label: "Pending", kind: "upcoming", terminal: false },
    };
    await handlePetpoojaWebhook(
      { order_id: "ord_untrusted", restID: "31z58ciw0h", orderID: "PP-9005", status: "Accept" },
      { authenticated: false }
    );
    const doc = savedDocs["orders/ord_untrusted"];
    // Default-deny: an unverified caller cannot change canonical status...
    expect(doc.status).toMatchObject({ code: "PENDING" });
    expect(doc.petpoojaKitchenStatus).toBeUndefined();
    // ...nor sync state (the retry worker and outbound dedupe key off these)...
    expect(doc.petpoojaOrderId).toBeUndefined();
    expect(doc.petpoojaStatus).toBe("pending_retry");
    expect(doc.petpoojaSyncStatus).toBe("pending_retry");
    // ...and its claim is only recorded in the review queue.
    expect(doc.petpoojaCallbackOrderId).toBeUndefined();
    expect(savedDocs["unmatched_petpooja_orders/upo_ord_untrusted"]).toMatchObject({
      status: "needs_review",
      trusted: false,
    });
  });

  it("refuses an untrusted callback whose restID is not the order's branch", async () => {
    savedDocs["branches/branch_t2"] = { petpoojaStoreId: "31z58ciw0h" };
    savedDocs["orders/ord_z"] = {
      id: "ord_z",
      branchId: "branch_t1",
      status: { code: "PENDING", label: "Pending", kind: "upcoming", terminal: false },
    };
    await handlePetpoojaWebhook(
      { order_id: "ord_z", restID: "31z58ciw0h", status: "Cancel" },
      { authenticated: false }
    );
    expect(savedDocs["orders/ord_z"].status).toMatchObject({ code: "PENDING" });
    expect(savedDocs["orders/ord_z"].petpoojaKitchenStatus).toBeUndefined();
    expect(savedDocs["unmatched_petpooja_orders/upo_ord_z"]).toBeDefined();
  });

  it("does not promote a Reject to a synced state even when credentialed", async () => {
    savedDocs["branches/branch_t1"] = { petpoojaStoreId: "31z58ciw0h" };
    savedDocs["orders/ord_reject"] = {
      id: "ord_reject",
      branchId: "branch_t1",
      petpoojaStatus: "pending_retry",
      status: { code: "PENDING", label: "Pending", kind: "upcoming", terminal: false },
    };
    await handlePetpoojaWebhook(
      { order_id: "ord_reject", restID: "31z58ciw0h", orderID: "PP-9007", status: "Reject" }
    );
    const doc = savedDocs["orders/ord_reject"];
    // The POS refused the KOT: no id, no "synced".
    expect(doc.petpoojaOrderId).toBeUndefined();
    expect(doc.petpoojaStatus).toBe("pending_retry");
  });
});

// Documented contract (vendor Apiary V2.1, order-callback-request-response):
// the callback carries `orderID` = "Unique client order id which is used to
// update order status at client side". It is therefore OUR reference, not the
// POS-issued id. These cases pin the client-ref-first resolution, the branch
// contradiction park, and the provenance rule that a client ref never becomes
// petpoojaOrderId.
describe("handlePetpoojaWebhook — documented client-ref callback (orderID only)", () => {
  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  });

  const seedLinkedOrder = (id: string, extra: Record<string, any> = {}) => {
    savedDocs["branches/branch_t1"] = { petpoojaStoreId: "31z58ciw0h", name: "HL Road" };
    savedDocs[`orders/${id}`] = {
      id,
      branchId: "branch_t1",
      petpoojaStatus: "pending_retry",
      petpoojaSyncStatus: "pending_retry",
      status: { code: "PENDING", label: "Pending", kind: "upcoming", terminal: false },
      ...extra,
    };
  };

  it("resolves the documented shape and records acceptance without inventing a POS id", async () => {
    seedLinkedOrder("ord_cb1");
    await handlePetpoojaWebhook({ restID: "31z58ciw0h", orderID: "ord_cb1", status: "5" });
    const doc = savedDocs["orders/ord_cb1"];
    expect(doc.status).toMatchObject({ code: "READY_FOR_PICKUP" });
    expect(doc.petpoojaKitchenStatus).toBe("5");
    // Truthful provenance: no POS id was issued, so none is claimed.
    expect(doc.petpoojaOrderId).toBeUndefined();
    expect(doc.petpoojaAcceptedNoId).toBe(true);
    expect(doc.petpoojaAcceptedNoIdSource).toBe("callback_client_ref");
    expect(doc.petpoojaCallbackClientRef).toBe("ord_cb1");
    // Promoted out of pending_retry so the retry worker cannot duplicate a KOT.
    expect(doc.petpoojaStatus).toBe("synced");
    expect(doc.petpoojaSyncStatus).toBe("synced");
    expect(savedDocs["unmatched_petpooja_orders/upo_ord_cb1"]).toBeUndefined();
  });

  it("PARKS a client reference that contradicts the callback's outlet and does not fall back to the POS path", async () => {
    savedDocs["branches/branch_t1"] = { petpoojaStoreId: "31z58ciw0h" };
    savedDocs["branches/branch_t2"] = { petpoojaStoreId: "OTHER-REST" };
    // The client ref names branch_t1's order ...
    savedDocs["orders/ord_cb2"] = {
      id: "ord_cb2",
      branchId: "branch_t1",
      status: { code: "PENDING", label: "Pending", kind: "upcoming", terminal: false },
    };
    // ... while a POS-shaped lookup under the callback's outlet WOULD match this
    // decoy. A contradiction must park, never retry the POS path and apply here.
    savedDocs["orders/ord_decoy"] = {
      id: "ord_decoy",
      branchId: "branch_t2",
      petpoojaOrderId: "ord_cb2",
      status: { code: "PENDING", label: "Pending", kind: "upcoming", terminal: false },
    };
    await handlePetpoojaWebhook({ restID: "OTHER-REST", orderID: "ord_cb2", status: "5" });
    expect(savedDocs["orders/ord_cb2"].status).toMatchObject({ code: "PENDING" });
    expect(savedDocs["orders/ord_cb2"].petpoojaKitchenStatus).toBeUndefined();
    expect(savedDocs["orders/ord_decoy"].status).toMatchObject({ code: "PENDING" });
    expect(savedDocs["orders/ord_decoy"].petpoojaKitchenStatus).toBeUndefined();
    expect(savedDocs["unmatched_petpooja_orders/upo_ord_cb2"].reason).toMatch(
      /outside callback outlet/
    );
  });

  it("parks a documented client ref when restID is missing or unlinked", async () => {
    seedLinkedOrder("ord_cb3");
    await handlePetpoojaWebhook({ restID: "UNLINKED-REST", orderID: "ord_cb3", status: "5" });
    expect(savedDocs["orders/ord_cb3"].status).toMatchObject({ code: "PENDING" });
    expect(savedDocs["orders/ord_cb3"].petpoojaKitchenStatus).toBeUndefined();
    expect(savedDocs["unmatched_petpooja_orders/upo_ord_cb3"]).toBeDefined();
  });

  it("parks an unknown client ref without touching any order", async () => {
    savedDocs["branches/branch_t1"] = { petpoojaStoreId: "31z58ciw0h" };
    await handlePetpoojaWebhook({ restID: "31z58ciw0h", orderID: "does_not_exist", status: "5" });
    expect(savedDocs["unmatched_petpooja_orders/upo_does_not_exist"]).toMatchObject({
      callbackOrderId: "does_not_exist",
      status: "needs_review",
    });
  });

  it("refuses an untrusted client-ref callback: no status change, no sync promotion", async () => {
    seedLinkedOrder("ord_cb5");
    await handlePetpoojaWebhook(
      { restID: "31z58ciw0h", orderID: "ord_cb5", status: "5" },
      { authenticated: false }
    );
    const doc = savedDocs["orders/ord_cb5"];
    // Default-deny: no canonical status change ...
    expect(doc.status).toMatchObject({ code: "PENDING" });
    expect(doc.petpoojaKitchenStatus).toBeUndefined();
    // ... no retry/dedupe state, no acceptance claim on the order doc.
    expect(doc.petpoojaOrderId).toBeUndefined();
    expect(doc.petpoojaAcceptedNoId).toBeUndefined();
    expect(doc.petpoojaStatus).toBe("pending_retry");
    expect(doc.petpoojaSyncStatus).toBe("pending_retry");
    expect(doc.petpoojaCallbackClientRef).toBeUndefined();
    // The event is recorded as a hint row for review instead.
    expect(savedDocs["unmatched_petpooja_orders/upo_ord_cb5"]).toMatchObject({
      status: "needs_review",
      trusted: false,
      callbackOrderId: "ord_cb5",
    });
  });

  it("keeps the genuine POS-id fallback working when the callback carries a proven POS id", async () => {
    savedDocs["branches/branch_t1"] = { petpoojaStoreId: "31z58ciw0h" };
    savedDocs["orders/ord_pos2"] = {
      id: "ord_pos2",
      branchId: "branch_t1",
      petpoojaOrderId: "PP-9100",
      petpoojaStatus: "synced",
      status: { code: "PENDING", label: "Pending", kind: "upcoming", terminal: false },
    };
    await handlePetpoojaWebhook({ restID: "31z58ciw0h", orderID: "PP-9100", status: "Accept" });
    const doc = savedDocs["orders/ord_pos2"];
    expect(doc.status).toMatchObject({ code: "CONFIRMED" });
    expect(doc.petpoojaOrderId).toBe("PP-9100");
    expect(doc.petpoojaCallbackClientRef).toBeUndefined();
  });

  it("parks conflicting client refs instead of choosing one", async () => {
    savedDocs["branches/branch_t1"] = { petpoojaStoreId: "31z58ciw0h" };
    savedDocs["orders/ord_legit"] = {
      id: "ord_legit",
      branchId: "branch_t1",
      status: { code: "PENDING", label: "Pending", kind: "upcoming", terminal: false },
    };
    savedDocs["orders/ord_other"] = {
      id: "ord_other",
      branchId: "branch_t1",
      status: { code: "PENDING", label: "Pending", kind: "upcoming", terminal: false },
    };
    await handlePetpoojaWebhook({
      order_id: "ord_legit",
      restID: "31z58ciw0h",
      orderID: "ord_other",
      status: "5",
    });
    expect(savedDocs["orders/ord_legit"].status).toMatchObject({ code: "PENDING" });
    expect(savedDocs["orders/ord_legit"].petpoojaKitchenStatus).toBeUndefined();
    expect(savedDocs["orders/ord_other"].status).toMatchObject({ code: "PENDING" });
    expect(savedDocs["unmatched_petpooja_orders/upo_ord_legit"].reason).toMatch(
      /conflicting client refs/
    );
  });

  it("parks a credentialed legacy client ref whose claimed outlet does not resolve", async () => {
    seedLinkedOrder("ord_cb7");
    await handlePetpoojaWebhook({ order_id: "ord_cb7", restID: "NOPE-999", status: "5" });
    expect(savedDocs["orders/ord_cb7"].status).toMatchObject({ code: "PENDING" });
    expect(savedDocs["orders/ord_cb7"].petpoojaKitchenStatus).toBeUndefined();
    expect(savedDocs["unmatched_petpooja_orders/upo_ord_cb7"].reason).toMatch(
      /did not resolve to a linked branch/
    );
  });

  it("parks a documented client ref with no restID at all (no unscoped lookup)", async () => {
    seedLinkedOrder("ord_cb8");
    await handlePetpoojaWebhook({ orderID: "ord_cb8", status: "5" });
    expect(savedDocs["orders/ord_cb8"].status).toMatchObject({ code: "PENDING" });
    expect(savedDocs["unmatched_petpooja_orders/upo_ord_cb8"]).toBeDefined();
  });

  it("does not overwrite a proven POS id with a second claimed id in the same payload", async () => {
    savedDocs["branches/branch_t1"] = { petpoojaStoreId: "31z58ciw0h" };
    savedDocs["orders/ord_ab"] = {
      id: "ord_ab",
      branchId: "branch_t1",
      petpoojaOrderId: "PP-A",
      petpoojaStatus: "synced",
      status: { code: "PENDING", label: "Pending", kind: "upcoming", terminal: false },
    };
    await handlePetpoojaWebhook({
      restID: "31z58ciw0h",
      orderID: "PP-A",
      petpooja_order_id: "PP-B",
      status: "Accept",
    });
    const doc = savedDocs["orders/ord_ab"];
    // The lookup proved PP-A; the explicit PP-B is only a claim and must not win.
    expect(doc.petpoojaOrderId).toBe("PP-A");
    expect(doc.status).toMatchObject({ code: "CONFIRMED" });
  });

  it("does not mark accepted-no-id on an order that already holds a proven POS id, and preserves the push ack", async () => {
    savedDocs["branches/branch_t1"] = { petpoojaStoreId: "31z58ciw0h" };
    savedDocs["orders/ord_hasid"] = {
      id: "ord_hasid",
      branchId: "branch_t1",
      petpoojaOrderId: "PP-1",
      petpoojaStatus: "synced",
      petpoojaAcceptedNoIdAck: '{"success":"1"}',
      status: { code: "PENDING", label: "Pending", kind: "upcoming", terminal: false },
    };
    await handlePetpoojaWebhook({ restID: "31z58ciw0h", orderID: "ord_hasid", status: "5" });
    const doc = savedDocs["orders/ord_hasid"];
    expect(doc.status).toMatchObject({ code: "READY_FOR_PICKUP" });
    expect(doc.petpoojaAcceptedNoId).toBeUndefined();
    expect(doc.petpoojaAcceptedNoIdAck).toBe('{"success":"1"}');
  });

  it("does not reuse an unproven callback id as a later POS lookup key", async () => {
    seedLinkedOrder("ord_taught");
    await handlePetpoojaWebhook({
      order_id: "ord_taught",
      restID: "31z58ciw0h",
      orderID: "PP-7",
      status: "Accept",
    });
    expect(savedDocs["orders/ord_taught"].petpoojaOrderId).toBeUndefined();
    expect(savedDocs["orders/ord_taught"].petpoojaCallbackOrderId).toBe("PP-7");
    // A later POS-id-only event carrying the unproven value must park: it was
    // never proven to be a POS id, so it cannot become a lookup key.
    await handlePetpoojaWebhook({ restID: "31z58ciw0h", orderID: "PP-7", status: "5" });
    expect(savedDocs["orders/ord_taught"].status).toMatchObject({ code: "CONFIRMED" });
    expect(savedDocs["unmatched_petpooja_orders/upo_PP-7"]).toBeDefined();
  });
});

describe("handlePetpoojaWebhook — caller-controlled parked fields (POS-03c)", () => {
  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    savedDocs["branches/branch_t1"] = { petpoojaStoreId: "31z58ciw0h" };
    savedDocs["orders/ord_refuse"] = {
      id: "ord_refuse",
      branchId: "branch_t1",
      status: { code: "CONFIRMED", label: "Order confirmed", kind: "upcoming", terminal: false },
    };
  });

  const parkKeys = () =>
    Object.keys(savedDocs).filter((p) => p.startsWith("unmatched_petpooja_orders/"));

  const expectBounded = (value: any, max = 200) => {
    expect(typeof value).toBe("string");
    expect(value.length).toBeLessThanOrEqual(max);
  };

  it("bounds the unknown-order park and its doc id", async () => {
    const longRef = `unknown_${"z".repeat(3000)}`;
    await handlePetpoojaWebhook({
      order_id: longRef,
      orderID: `PP-${"y".repeat(3000)}`,
      restID: "31z58ciw0h",
      status: `s`.repeat(3000),
    });
    const keys = parkKeys();
    expect(keys).toHaveLength(1);
    expect(keys[0].length).toBeLessThanOrEqual("unmatched_petpooja_orders/upo_".length + 200);
    const park = savedDocs[keys[0]];
    expectBounded(park.orderId);
    expectBounded(park.callbackOrderId);
    expectBounded(park.rawStatus);
    expectBounded(park.restId);
  });

  it("bounds the refused-untrusted park and its doc id", async () => {
    await handlePetpoojaWebhook(
      {
        order_id: "ord_refuse",
        orderID: `PP-${"y".repeat(3000)}`,
        status: `s`.repeat(3000),
      },
      { authenticated: false }
    );
    const keys = parkKeys();
    expect(keys).toHaveLength(1);
    const park = savedDocs[keys[0]];
    expect(park.reason).toBeUndefined; // refused park has no reason field
    expectBounded(park.orderId);
    expectBounded(park.callbackOrderId);
    expectBounded(park.rawStatus);
    expect(park.restId).toBeNull();
  });

  it("bounds the store-status event fields and doc id", async () => {
    const longRestId = `R${"r".repeat(3000)}`;
    await handlePetpoojaWebhook({ restID: longRestId, status: `s`.repeat(3000) });
    const keys = Object.keys(savedDocs).filter((p) =>
      p.startsWith("petpooja_store_status_events/")
    );
    expect(keys).toHaveLength(1);
    expect(keys[0].length).toBeLessThanOrEqual(
      "petpooja_store_status_events/ss_".length + 200
    );
    const event = savedDocs[keys[0]];
    expectBounded(event.restId);
    expectBounded(event.rawStatus);
  });

  it("keeps truncated park reasons bounded (POS-03d)", async () => {
    const longRestId = `R${"r".repeat(3000)}`;
    await handlePetpoojaWebhook({ order_id: "ord_reason", restID: longRestId, status: "5" });
    const keys = parkKeys();
    expect(keys).toHaveLength(1);
    const park = savedDocs[keys[0]];
    expect(park.reason).toContain("did not resolve to a linked branch");
    expect(park.reason.length).toBeLessThanOrEqual(300);
    expect(park.reason).not.toContain("r".repeat(500));
  });

  it("keeps long refs that differ only after the cap as two parks (POS-03d)", async () => {
    const prefix = "p".repeat(200);
    const refA = `${prefix}${"A".repeat(2800)}`;
    const refB = `${prefix}${"B".repeat(2800)}`;
    await handlePetpoojaWebhook({ order_id: refA, restID: "31z58ciw0h", status: "5" });
    await handlePetpoojaWebhook({ order_id: refB, restID: "31z58ciw0h", status: "5" });
    expect(parkKeys()).toHaveLength(2);
  });

  it("keeps the plain doc id for a short ref (POS-03d)", async () => {
    await handlePetpoojaWebhook({
      order_id: "ord_unknown_short",
      restID: "31z58ciw0h",
      status: "5",
    });
    expect(savedDocs["unmatched_petpooja_orders/upo_ord_unknown_short"]).toBeDefined();
  });
});

describe("handlePetpoojaWebhook — untrusted terminal status (POS-03)", () => {
  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    savedDocs["branches/branch_t1"] = { petpoojaStoreId: "31z58ciw0h" };
  });

  const seedLive = (id: string) => {
    savedDocs[`orders/${id}`] = {
      id,
      branchId: "branch_t1",
      payment: { razorpayPaymentId: "pay_pos3" },
      status: { code: "CONFIRMED", label: "Order confirmed", kind: "upcoming", terminal: false },
    };
  };

  it("parks a shape-admitted CANCELLED and leaves the order untouched", async () => {
    seedLive("ord_pos3_cancel");
    await handlePetpoojaWebhook(
      { order_id: "ord_pos3_cancel", restID: "31z58ciw0h", status: -1, cancel_reason: "forged" },
      { authenticated: false }
    );
    const doc = savedDocs["orders/ord_pos3_cancel"];
    expect(doc.status).toMatchObject({ code: "CONFIRMED", terminal: false });
    expect(doc.cancelledAt).toBeUndefined();
    expect(doc.cancellationReason).toBeUndefined();
    expect(doc.petpoojaKitchenStatus).toBeUndefined();
    expect(refundDocs()).toEqual([]);
    expect(savedDocs["unmatched_petpooja_orders/upo_ord_pos3_cancel"]).toMatchObject({
      orderId: "ord_pos3_cancel",
      status: "needs_review",
      reason: "untrusted_terminal_status",
    });
  });

  it("parks a shape-admitted DELIVERED instead of closing the order", async () => {
    seedLive("ord_pos3_delivered");
    await handlePetpoojaWebhook(
      { order_id: "ord_pos3_delivered", restID: "31z58ciw0h", status: 10 },
      { authenticated: false }
    );
    expect(savedDocs["orders/ord_pos3_delivered"].status).toMatchObject({ code: "CONFIRMED" });
    expect(savedDocs["unmatched_petpooja_orders/upo_ord_pos3_delivered"]).toMatchObject({
      reason: "untrusted_terminal_status",
    });
  });

  it("still applies an authenticated CANCELLED and parks its refund request", async () => {
    seedLive("ord_pos3_auth");
    await handlePetpoojaWebhook({
      order_id: "ord_pos3_auth",
      restID: "31z58ciw0h",
      status: -1,
      cancel_reason: "kitchen closed",
    });
    const doc = savedDocs["orders/ord_pos3_auth"];
    expect(doc.status).toMatchObject({ code: "CANCELLED", terminal: true });
    expect(doc.cancelledAt).toBe("MOCK_TIMESTAMP");
    expect(doc.cancellationReason).toBe("kitchen closed");
    expect(refundDocs()).toEqual(["refunds/refund_pos_cancel_ord_pos3_auth"]);
  });

  it("bounds every caller-controlled string in the parked record (POS-03b)", async () => {
    seedLive("ord_pos3_long");
    // Padding is whitespace, not "x": status matching is now exact-token
    // (no substring heuristic), so "CANCELLEDxxxx…" would correctly map to
    // `unknown`. Trailing spaces are trimmed by normalization, keeping this
    // a legitimate CANCELLED terminal token with an over-long raw value.
    const longStatus = `CANCELLED${" ".repeat(5000)}`;
    const longOrderID = `PP-${"y".repeat(5000)}`;
    await handlePetpoojaWebhook(
      {
        order_id: "ord_pos3_long",
        restID: "31z58ciw0h",
        orderID: longOrderID,
        status: longStatus,
      },
      { authenticated: false }
    );
    const park = savedDocs["unmatched_petpooja_orders/upo_ord_pos3_long"];
    // The oversized orderID is not a valid doc-id candidate (isSafeDocId
    // length limit), so the event parks early as unsafe_order_id; every
    // caller-controlled field in the review record is still bounded below.
    expect(park.reason).toMatch(/^unsafe_order_id\b/);
    expect(typeof park.rawStatus).toBe("string");
    expect(park.rawStatus.startsWith("CANCELLED")).toBe(true);
    expect(park.rawStatus.length).toBeLessThanOrEqual(200);
    expect(park.callbackOrderId.length).toBeLessThanOrEqual(200);
    expect(park.orderId.length).toBeLessThanOrEqual(200);
    // The order itself still gets no terminal write.
    expect(savedDocs["orders/ord_pos3_long"].status).toMatchObject({ code: "CONFIRMED" });
  });
});

// Tenant-scope (#3): a legacy client ref (`order_id`) with NO resolvable
// outlet scope must park for review — even on a direct trusted call — rather
// than resolving and applying unscoped. That unscoped path let a global-token
// holder cancel/refund or mark delivered + COD cash-collected any branch's
// order. The documented `orderID`/POS paths already failed closed.
describe("handlePetpoojaWebhook — unscoped legacy client refs park (tenant scope)", () => {
  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    savedDocs["branches/branch_t1"] = { petpoojaStoreId: "31z58ciw0h", name: "HL Road" };
  });

  it("parks an unscoped legacy CANCEL — no order mutation, no refund row", async () => {
    savedDocs["orders/ord_unscoped_cancel"] = {
      id: "ord_unscoped_cancel",
      branchId: "branch_t1",
      payment: { razorpayPaymentId: "pay_unscoped", amount: 10000 },
      status: { code: "CONFIRMED", label: "Order confirmed", kind: "upcoming", terminal: false },
    };
    await handlePetpoojaWebhook({ order_id: "ord_unscoped_cancel", status: -1, cancel_reason: "forged" });
    const doc = savedDocs["orders/ord_unscoped_cancel"];
    expect(doc.status).toMatchObject({ code: "CONFIRMED", terminal: false });
    expect(doc.petpoojaKitchenStatus).toBeUndefined();
    expect(doc.cancelledAt).toBeUndefined();
    expect(refundDocs()).toEqual([]);
    expect(savedDocs["unmatched_petpooja_orders/upo_ord_unscoped_cancel"]).toMatchObject({
      status: "needs_review",
    });
    expect(savedDocs["unmatched_petpooja_orders/upo_ord_unscoped_cancel"].reason).toMatch(
      /no resolvable outlet scope/
    );
  });

  it("parks an unscoped legacy DELIVERED — no COD cash settlement", async () => {
    savedDocs["orders/ord_unscoped_cod"] = {
      id: "ord_unscoped_cod",
      branchId: "branch_t1",
      paymentChannel: "cash",
      paymentMethod: "cod",
      paymentStatus: "pending",
      payment: { method: "cod", status: "pending" },
      cashDuePaise: 10900,
      status: { code: "CONFIRMED", label: "Order confirmed", kind: "upcoming", terminal: false },
    };
    await handlePetpoojaWebhook({ order_id: "ord_unscoped_cod", status: 10 });
    const doc = savedDocs["orders/ord_unscoped_cod"];
    expect(doc.status).toMatchObject({ code: "CONFIRMED", terminal: false });
    expect(doc.cashCollectedPaise).toBeUndefined();
    expect(doc.paymentStatus).toBe("pending");
    expect(savedDocs["unmatched_petpooja_orders/upo_ord_unscoped_cod"]).toMatchObject({
      status: "needs_review",
    });
    expect(savedDocs["unmatched_petpooja_orders/upo_ord_unscoped_cod"].reason).toMatch(
      /no resolvable outlet scope/
    );
  });

  it("parks an unscoped legacy clientOrderID ref as well", async () => {
    savedDocs["orders/ord_unscoped_alias"] = {
      id: "ord_unscoped_alias",
      branchId: "branch_t1",
      status: { code: "PENDING", label: "Pending", kind: "upcoming", terminal: false },
    };
    await handlePetpoojaWebhook({ clientOrderID: "ord_unscoped_alias", status: "Accept" });
    expect(savedDocs["orders/ord_unscoped_alias"].status).toMatchObject({ code: "PENDING" });
    expect(savedDocs["orders/ord_unscoped_alias"].petpoojaKitchenStatus).toBeUndefined();
    expect(savedDocs["unmatched_petpooja_orders/upo_ord_unscoped_alias"]).toBeDefined();
  });
});

// Numeric restID (#4d): a finite numeric restID must resolve exactly like its
// string form in the order handler and in resolveBranchIdForRestId (the
// branch lookup only accepts strings).
describe("numeric restID resolves like its string form", () => {
  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    savedDocs["branches/branch_num"] = { petpoojaStoreId: "12345", name: "Numeric Outlet" };
    savedDocs["orders/ord_num"] = {
      id: "ord_num",
      branchId: "branch_num",
      status: { code: "PENDING", label: "Pending", kind: "upcoming", terminal: false },
    };
  });

  it("resolveBranchIdForRestId(12345) === resolveBranchIdForRestId('12345')", async () => {
    expect(await resolveBranchIdForRestId(12345 as any)).toBe("branch_num");
    expect(await resolveBranchIdForRestId("12345")).toBe("branch_num");
    expect(await resolveBranchIdForRestId(" 12345 ")).toBe("branch_num");
  });

  it("applies a legacy order callback carrying a numeric restID", async () => {
    await handlePetpoojaWebhook({ restID: 12345, order_id: "ord_num", status: "Accept" });
    const doc = savedDocs["orders/ord_num"];
    expect(doc.status).toMatchObject({ code: "CONFIRMED" });
    expect(doc.petpoojaKitchenStatus).toBe("Accept");
    expect(savedDocs["unmatched_petpooja_orders/upo_ord_num"]).toBeUndefined();
  });
});
