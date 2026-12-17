import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";

// Finding 4 (duplicate-KOT race) + finding 9 (petpoojaClock timezone)
// regressions. Generic Firestore mock with real-ish get/set/transaction
// semantics over an in-memory `savedDocs` map.
const { mockDb, savedDocs } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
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
  const mockDb: any = {
    collection: (col: string) => ({ doc: (id: string) => docRef(col, id) }),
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

import { pushOrderToPetpooja, petpoojaClock } from "../src/modules/petpooja/orderPush";
import { config } from "../src/config/env";

describe("Petpooja KOT push — duplicate-push race (finding 4)", () => {
  let prevMock: boolean;
  const fetchMock = vi.fn();

  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    prevMock = config.mock.petpoojaPos;
    config.mock.petpoojaPos = false; // live path — the POS POST is stubbed
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    savedDocs["branches/branch_k1"] = {
      petpoojaStoreId: "res_k1",
      // H2 fixture — captured Petpooja tax catalogue (no builder default).
      petpoojaTaxes: [
        { id: "3928", name: "CGST", rate: 2.5 },
        { id: "3929", name: "SGST", rate: 2.5 },
      ],
    };
    // POS-11: POS lines are priced from the catalog (branch-scoped doc id).
    savedDocs["products/prod_branch_k1_7765862"] = {
      id: "prod_branch_k1_7765862",
      branchId: "branch_k1",
      name: "Burger",
      petpoojaItemId: "7765862",
      price: 199,
      inStock: true,
      petpoojaItemTaxIds: ["3928", "3929"],
      petpoojaTaxInclusive: false,
      petpoojaTaxUnsupported: false,
      petpoojaGstType: "goods",
    };
    savedDocs["orders/kot_1"] = {
      id: "kot_1",
      fulfillment: "takeaway",
      payment: { method: "cod" },
      branchId: "branch_k1",
      customerName: "Test Customer",
      customerPhone: "+919825000001",
      items: [{ id: "itm_1", productId: "prod_branch_k1_7765862", petpoojaItemId: "7765862", name: "Burger", price: 199, quantity: 1 }],
      // New-model (ex-GST) order: carries the pricing engine's exclusive stamp
      // (a legacy row without taxModel is GST-inclusive by definition).
      pricing: { taxModel: "exclusive", taxInclusive: false, grandTotal: 208.95, gst: 9.95 },
      status: "pending",
    };
  });

  afterEach(() => {
    config.mock.petpoojaPos = prevMock;
    vi.unstubAllGlobals();
  });

  const posAck = () => ({
    ok: true,
    status: 200,
    json: async () => ({ success: "1", petpooja_order_id: "pp_ack_1" }),
  });

  it("never reads an acceptance out of an HTTP failure", async () => {
    // Regression for a FABRICATED SUCCESS. The ack classifier inspects only the
    // JSON body, so an HTTP failure whose body still carried success:"1" - a
    // gateway/proxy error page, a WAF interstitial, a half-broken 5xx - was
    // recorded as petpoojaStatus "synced" + kotPrinted:true with the push claim
    // released, so the retry worker would never look at an order that never
    // reached the POS. Every mock in this file previously omitted `ok`, which is
    // exactly why the gap was invisible: the code never asked.
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 502,
      statusText: "Bad Gateway",
      json: async () => ({ success: "1", message: "Your order is saved.", orderID: "" }),
    });
    const pushed = await pushOrderToPetpooja("kot_1");
    expect(pushed).toBe(false);
    expect(savedDocs["orders/kot_1"].petpoojaOrderId).toBeUndefined();
    expect(savedDocs["orders/kot_1"].petpoojaAcceptedNoId).toBeUndefined();
    // CLASS A — was `pending_retry`. Astra Finding 1: an HTTP failure does not
    // prove the POS refused, so this parks for reconciliation and is never
    // re-POSTed. The no-fabricated-success assertions above are unchanged.
    expect(savedDocs["orders/kot_1"].petpoojaStatus).toBe("reconciliation_required");
    expect(savedDocs["orders/kot_1"].petpoojaAmbiguousProcessing).toBe(true);
    // lastPetpoojaError keeps the status, never the raw body.
    expect(String(savedDocs["orders/kot_1"].lastPetpoojaError)).toContain("502");
  });

  it("dedupes on petpoojaOrderId presence even when status is NOT synced", async () => {
    // Legacy corruption: a successful push later overwritten to pending_retry
    // by the old catch path. The KOT is AT the kitchen — never re-push.
    savedDocs["orders/kot_1"].petpoojaOrderId = "pp_old_1";
    savedDocs["orders/kot_1"].petpoojaStatus = "pending_retry";

    const pushed = await pushOrderToPetpooja("kot_1");
    expect(pushed).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    // W2-R6-F1 ORACLE CORRECTION (approved): the marker is never regressed and
    // no KOT is re-sent, but the corrupted status is no longer LEFT corrupted.
    // This row was stranded by exactly that corruption (`pending_retry` with an
    // acceptance marker: the retry lane re-reads it forever and the dedupe never
    // settles it), so the dedupe now records the canonical acceptance status
    // (`synced`, the POS id is present) and releases the claims.
    expect(savedDocs["orders/kot_1"].petpoojaStatus).toBe("synced");
    expect(savedDocs["orders/kot_1"].petpoojaSyncStatus).toBe("synced");
    expect(savedDocs["orders/kot_1"].petpoojaOrderId).toBe("pp_old_1");
  });

  it("yields to an in-flight push (live claim) instead of double-POSTing", async () => {
    savedDocs["orders/kot_1"].petpoojaPushClaimedAt = Date.now();

    const pushed = await pushOrderToPetpooja("kot_1");
    expect(pushed).toBe(false); // owner will complete or park — busy is not confirmed success
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("an EXPIRED unresolved claim is parked, not taken over — no second POST (Astra F2)", async () => {
    // CLASS A — the old oracle here asserted a STALE claim was TAKEN OVER and
    // pushed once ("takes over a STALE claim (crashed pusher) and pushes once").
    // That is the unsafe contract Astra Finding 2 identified: an expired
    // `petpoojaPushClaimedAt` proves only that the previous sender stopped
    // WRITING, never that it stopped SENDING. The POS may already hold the KOT
    // (accepted, process died before recording it), so renewing the lease and
    // POSTing again duplicates the kitchen ticket. The case is kept and the
    // no-duplicate-KOT intent is unchanged; the expectation now follows the safe
    // contract — park for reconciliation and send nothing.
    savedDocs["orders/kot_1"].petpoojaPushClaimedAt = Date.now() - 11 * 60 * 1000;
    fetchMock.mockResolvedValueOnce(posAck());

    const pushed = await pushOrderToPetpooja("kot_1");
    expect(pushed).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    const doc = savedDocs["orders/kot_1"];
    expect(doc.petpoojaStatus).toBe("reconciliation_required");
    expect(doc.petpoojaSyncStatus).toBe("reconciliation_required");
    expect(doc.petpoojaAmbiguousProcessing).toBe(true);
    expect(doc.kotSyncFailed).toBe(true);
    // No retry-budget burn: the outcome is unknown, not a failed attempt.
    expect(doc.petpoojaRetryCount).toBeUndefined();
    // No acceptance was invented from the expired lease.
    expect(doc.petpoojaOrderId).toBeUndefined();
    expect(doc.petpoojaAcceptedNoId).toBeUndefined();
    expect(doc.kotPrinted).toBeUndefined();
  });

  it("a racing winner's success survives OUR failure — no pending_retry regression", async () => {
    // The POS POST "lands" for a concurrent caller (they write the synced
    // marker) and then OUR call fails — the guarded catch must keep synced.
    fetchMock.mockImplementationOnce(async () => {
      savedDocs["orders/kot_1"].petpoojaOrderId = "pp_racer_1";
      savedDocs["orders/kot_1"].petpoojaStatus = "synced";
      throw new Error("socket hang up after send");
    });

    const pushed = await pushOrderToPetpooja("kot_1");
    expect(pushed).toBe(true);
    expect(savedDocs["orders/kot_1"].petpoojaStatus).toBe("synced");
    expect(savedDocs["orders/kot_1"].petpoojaOrderId).toBe("pp_racer_1");
    expect(savedDocs["orders/kot_1"].petpoojaRetryCount).toBeUndefined();
  });

  it("parks a genuine rejection in pending_retry with a fresh count + released claim", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ success: "0", message: "invalid resID" }),
    });

    const pushed = await pushOrderToPetpooja("kot_1");
    expect(pushed).toBe(false);
    const doc = savedDocs["orders/kot_1"];
    expect(doc.petpoojaStatus).toBe("pending_retry");
    expect(doc.petpoojaRetryCount).toBe(1);
    expect(doc.lastPetpoojaError).toMatch(/invalid resID/);
    expect(doc.petpoojaPushClaimedAt).toBeNull();
    // No bogus "already pushed" marker on failure — the retry worker owns it.
    expect(doc.petpoojaOrderId).toBeUndefined();
  });

  it("an ack with an EMPTY order id is ACCEPTED — deduped, accepted_unconfirmed, and no id invented", async () => {
    // The EXACT live sandbox response, verbatim: success:"1" with all ids
    // empty. Two earlier readings of this payload were both wrong:
    //  1. invent `pp_<epoch>` + kotPrinted  → claimed an id the POS never issued.
    //  2. throw and park pending_retry       → the order HAD registered, so the
    //     retry re-POSTed it and rang the kitchen twice.
    // Proven 2026-10-17 against Petpooja's own Order List for 5439: every
    // relayed order is listed (the five deliverable scenarios with matching
    // clientOrderIDs and totals) despite this empty `orderID`. So: accepted.
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        success: "1",
        message: "Your order is saved.",
        restID: "res_k1",
        // Echoes THIS ticket's client reference and outlet. The audit
        // (2026-12-14) made a present-but-mismatching echo an ambiguous park,
        // so a captured response from another order/outlet can no longer
        // stand in as proof for this one.
        clientOrderID: "kot_1",
        orderID: "",
        code: 200,
      }),
    });

    const pushed = await pushOrderToPetpooja("kot_1");
    expect(pushed).toBe(true);

    const doc = savedDocs["orders/kot_1"];
    // POS-01: an id-less ack is accepted but NOT synced (nothing to reconcile
    // against), and it is never retried.
    expect(doc.petpoojaStatus).toBe("accepted_unconfirmed");
    expect(doc.petpoojaSyncStatus).toBe("accepted_unconfirmed");
    // Finding 5: An ack without an order ID establishes relay acceptance (kotPushedAt),
    // but does NOT manufacture physical printer evidence (kotPrinted).
    expect(doc.kotPrinted).toBeUndefined();
    expect(doc.kotPushedAt).toBeDefined();
    expect(doc.petpoojaOrderId).toBeUndefined();
    // The accepted-without-id shape is recorded explicitly, with the raw body.
    expect(doc.petpoojaAcceptedNoId).toBe(true);
    expect(doc.petpoojaAcceptedNoIdAck).toMatch(/Your order is saved/);
    expect(doc.petpoojaRetryCount).toBeUndefined();
    expect(doc.petpoojaPushClaimedAt).toBeNull();
  });

  it("echoes the POS's capitalised orderID when it does send one", async () => {
    // Petpooja spells the field `orderID` in its own responses; the old code
    // only read snake_case, so a REAL id would have been thrown away and
    // replaced by a fabricated one.
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ success: "1", message: "Your order is saved.", orderID: "PP-9911" }),
    });

    const pushed = await pushOrderToPetpooja("kot_1");
    expect(pushed).toBe(true);
    const doc = savedDocs["orders/kot_1"];
    expect(doc.petpoojaOrderId).toBe("PP-9911");
    expect(doc.petpoojaStatus).toBe("synced");
    expect(doc.kotPrinted).toBeUndefined();
    expect(doc.kotPushedAt).toBeDefined();
  });

  it("preserves genuine preexisting physical printer evidence across relay ACKs", async () => {
    savedDocs["orders/kot_1"].kotPrinted = true;
    savedDocs["orders/kot_1"].kotPrintedAt = 1600000000000;
    fetchMock.mockResolvedValueOnce(posAck());

    const pushed = await pushOrderToPetpooja("kot_1");
    expect(pushed).toBe(true);
    const doc = savedDocs["orders/kot_1"];
    expect(doc.petpoojaOrderId).toBe("pp_ack_1");
    expect(doc.petpoojaStatus).toBe("synced");
    // Preexisting physical evidence must NOT be erased or clobbered
    expect(doc.kotPrinted).toBe(true);
    expect(doc.kotPrintedAt).toBe(1600000000000);
    expect(doc.kotPushedAt).toBeDefined();
  });

  it("a second push after an accepted-no-id ack DEDUPES instead of re-POSTing", async () => {
    // The duplicate-KOT guarantee for the id-less acceptance shape: because the
    // acceptance marker is written, a replay (second Razorpay event, KDS double
    // tap, retry worker) must NOT reach the POS a second time — the first POST
    // already put the order in Petpooja's Order List.
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ success: "1", orderID: "" }),
    });
    const first = await pushOrderToPetpooja("kot_1");
    expect(first).toBe(true);
    expect(savedDocs["orders/kot_1"].petpoojaAcceptedNoId).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const replay = await pushOrderToPetpooja("kot_1");
    expect(replay).toBe(true);
    // No second POST — the kitchen is not rung twice.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(savedDocs["orders/kot_1"].petpoojaStatus).toBe("accepted_unconfirmed");
  });

  it("two truly concurrent pushes produce exactly ONE KOT POST", async () => {
    let release: (v: any) => void = () => undefined;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        })
    );

    const first = pushOrderToPetpooja("kot_1");
    // Let the first call take the claim (its tx + fetch are pending), then
    // the second caller must yield WITHOUT reaching the POS.
    await new Promise((r) => setImmediate(r));
    const second = pushOrderToPetpooja("kot_1");
    release(posAck());
    const [a, b] = await Promise.all([first, second]);

    expect(await a).toBe(true);
    expect(await b).toBe(false); // second caller yielded to busy in-flight push
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(savedDocs["orders/kot_1"].petpoojaOrderId).toBe("pp_ack_1");
  });
});

describe("petpoojaClock — IST wall-clock regardless of runtime zone (finding 9)", () => {
  it("formats a UTC instant into Asia/Kolkata date/time parts", () => {
    // 2026-01-01T10:00:00Z -> 15:30 IST same day.
    const { preorderDate, preorderTime, createdOn } = petpoojaClock(
      new Date("2026-01-01T10:00:00Z")
    );
    expect(preorderDate).toBe("2026-01-01");
    expect(preorderTime).toBe("15:30:00");
    expect(createdOn).toBe("2026-01-01 15:30:00");
  });

  it("rolls the date at IST midnight (never hour 24)", () => {
    // 2026-01-01T18:30:00Z -> 00:00 IST on 2026-01-02.
    const { preorderDate, preorderTime } = petpoojaClock(
      new Date("2026-01-01T18:30:00Z")
    );
    expect(preorderDate).toBe("2026-01-02");
    expect(preorderTime).toBe("00:00:00");
  });
});
