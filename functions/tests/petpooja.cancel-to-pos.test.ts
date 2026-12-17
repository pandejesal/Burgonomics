import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from "vitest";

/**
 * POS CANCELLATION â€” Petpooja "Update Order Status" (status "-1").
 *
 * The defect (audit 2026-11-20, pos-crm.md "Update Order Status (cancel only)"):
 * the vendor API was sandbox-proven but NOTHING in the app called it, so a
 * cancelled order stayed live in the kitchen queue and the kitchen cooked food
 * nobody would collect.
 *
 * Pinned here, against the REAL module (only Firestore, the network and the
 * branch alert are faked):
 *   - an order that was never pushed is NEVER cancelled at the POS, and the
 *     refusal is recorded (`not_pushed`) rather than left ambiguous;
 *   - a pushed order is cancelled exactly once, with the request body proven in
 *     the sandbox on 2026-11-20 (restID / orderID / clientorderID /
 *     cancelReason / status "-1");
 *   - a replay of the same cancellation sends nothing (terminal outcome);
 *   - a cancel that arrives while a KOT push owns the lease is DEFERRED, not
 *     raced â€” the worker sends it once the push has settled;
 *   - a vendor failure retries on the shared 5/10/20/40-minute curve, and a
 *     not-yet-due row is not re-sent;
 *   - the retry budget is the KOT budget: exhaustion dead-letters with
 *     `kotCancelFailed` and a branch alert (never a silent drop);
 *   - an unlinked outlet blocks configuration, alerts, and does not retry;
 *   - `PETPOOJA_ENABLED=false` sends nothing and keeps the intent queued.
 */

const h = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const state = { enabled: true };
  const fcm: Array<Record<string, any>> = [];
  const snapshots: Array<Record<string, any>> = [];

  // Built INSIDE vi.hoisted: the firebase-admin factory below is hoisted to the
  // top of the file, so it cannot close over a later top-level const.
  const makeRef = (path: string, id: string): any => ({
    id,
    __path: path,
    get: vi.fn(async () => ({
      id,
      exists: savedDocs[path] !== undefined,
      data: () => savedDocs[path],
      ref: makeRef(path, id),
    })),
    set: vi.fn(async (data: any, opts?: any) => {
      savedDocs[path] = opts?.merge ? { ...(savedDocs[path] || {}), ...data } : { ...data };
    }),
    update: vi.fn(async (data: any) => {
      if (savedDocs[path] === undefined) throw new Error(`No document to update: ${path}`);
      savedDocs[path] = { ...savedDocs[path], ...data };
    }),
  });

  const mockDb: any = {
    collection: (col: string) => ({
      doc: (id: string) => makeRef(`${col}/${id}`, id),
      where: (field: string, op: string, value: any) => {
        // Chainable query shim: where/orderBy/startAfter/limit in any order,
        // mirroring the paged worker scans (orderBy("__name__") + startAfter).
        const filters = [{ field, op, value }];
        let limitN = Number.POSITIVE_INFINITY;
        let cursorId: string | null = null;
        let orderField: string | null = null;
        const query: any = {
          where: (f: string, o: string, v: any) => {
            filters.push({ field: f, op: o, value: v });
            return query;
          },
          orderBy: (f: string) => {
            orderField = f;
            return query;
          },
          startAfter: (doc: any) => {
            cursorId = typeof doc === "string" ? doc : doc?.id ?? null;
            return query;
          },
          limit: (n: number) => {
            limitN = n;
            return query;
          },
          get: async () => {
            let keys = Object.keys(savedDocs)
              .filter((k) => k.startsWith(`${col}/`))
              .filter((k) =>
                filters.every(({ field: f, op: o, value: v }) => {
                  const actual = savedDocs[k]?.[f];
                  if (o === "==") return actual === v;
                  if (o === "<=") return Number(actual) <= Number(v);
                  return false;
                })
              );
            if (orderField === "__name__") keys.sort();
            if (cursorId !== null) {
              const idx = keys.findIndex((k) => k.slice(col.length + 1) === cursorId);
              keys =
                idx >= 0
                  ? keys.slice(idx + 1)
                  : keys.filter((k) => k.slice(col.length + 1) > (cursorId as string));
            }
            const docs = keys.slice(0, limitN).map((k) => {
              const id = k.slice(col.length + 1);
              return { id, exists: true, data: () => savedDocs[k], ref: makeRef(k, id) };
            });
            return { empty: docs.length === 0, docs };
          },
        };
        return query;
      },
    }),
    runTransaction: async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
        update: (ref: any, data: any) => ref.update(data),
      }),
  };

  return { savedDocs, state, fcm, snapshots, mockDb };
});

const { savedDocs, state, fcm, snapshots, mockDb } = h;

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (i: any) => [i],
    delete: () => "MOCK_DELETE",
  };
  const firestoreFn: any = vi.fn(() => h.mockDb);
  firestoreFn.FieldValue = FieldValue;
  firestoreFn.Timestamp = { fromMillis: (ms: number) => ms };
  return {
    default: { firestore: firestoreFn, auth: vi.fn(() => ({})), messaging: vi.fn(() => ({})), initializeApp: vi.fn(), apps: [{ name: "mock" }] },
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

vi.mock("../src/modules/petpooja/client", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    isPetpoojaEnabled: () => state.enabled,
  };
});

vi.mock("../src/modules/notifications/fcm.service", () => ({
  dispatchFCM: vi.fn(async (p: any) => {
    fcm.push(p);
    return true;
  }),
}));

vi.mock("../src/core/errors", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    captureErrorSnapshot: vi.fn(async (s: any) => {
      snapshots.push(s);
      return "err_test";
    }),
  };
});

import {
  requestPetpoojaOrderCancel,
  retryPendingPetpoojaOrderCancelsWorker,
  isPosCancelEligible,
  posCancelIneligibilityReason,
  planPetpoojaOrderCancel,
  readPosCancelAck,
  buildPosCancelRequestBody,
  PETPOOJA_CANCEL_CLAIM_TTL_MS,
} from "../src/modules/petpooja/orderCancel";
import { PETPOOJA_MAX_RETRY_ATTEMPTS } from "../src/modules/petpooja/retryBackoff";

const originalFetch = globalThis.fetch;
let fetchCalls: Array<{ url: string; init: any; body: any }> = [];
let fetchHandler: ((url: string, init: any) => Response) | null = null;

const json = (data: any, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const SANDBOX_ACK = {
  success: "1",
  message: "Order status updated successfully.",
  restID: "31z58ciw0h",
  clientOrderID: "ord_pushed",
  orderID: "",
  status: "-1",
};

beforeAll(() => {
  globalThis.fetch = vi.fn(async (url: any, init: any) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    fetchCalls.push({ url: String(url), init, body });
    if (fetchHandler) return fetchHandler(String(url), init);
    // The real vendor echoes the client reference and outlet it was sent;
    // keeping the canned ack static would name a DIFFERENT ticket and is now
    // correctly parked as manual_required.
    return json({
      ...SANDBOX_ACK,
      clientOrderID: body?.clientorderID || "",
      restID: body?.restID || "",
    });
  }) as any;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

beforeEach(() => {
  for (const k of Object.keys(savedDocs)) delete savedDocs[k];
  fetchCalls = [];
  fetchHandler = null;
  fcm.length = 0;
  snapshots.length = 0;
  state.enabled = true;
  savedDocs["branches/b1"] = { id: "b1", petpoojaStoreId: "31z58ciw0h" };
});

function seedOrder(id: string, extra: Record<string, any> = {}) {
  savedDocs[`orders/${id}`] = {
    id,
    branchId: "b1",
    customerId: "cust_1",
    status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
    ...extra,
  };
}

const orderOf = (id: string) => savedDocs[`orders/${id}`];

describe("POS cancel â€” eligibility comes from POS facts only", () => {
  it("refuses an order that was never pushed and records not_pushed", async () => {
    seedOrder("ord_never", { petpoojaStatus: "not_applicable" });

    const outcome = await requestPetpoojaOrderCancel({
      orderId: "ord_never",
      requestedBy: "customer:cust_1",
    });

    expect(outcome).toBe("not_pushed");
    expect(fetchCalls).toHaveLength(0);
    expect(orderOf("ord_never").petpoojaCancelStatus).toBe("not_pushed");
    expect(String(orderOf("ord_never").petpoojaCancelSkippedReason)).toMatch(/no recorded POS acceptance/);
  });

  it("refuses a dead-lettered KOT (the POS provably never got the order)", async () => {
    seedOrder("ord_dead", { petpoojaStatus: "failed", kotSyncFailed: true });

    expect(isPosCancelEligible(orderOf("ord_dead"))).toBe(false);
    expect(await requestPetpoojaOrderCancel({ orderId: "ord_dead" })).toBe("not_pushed");
    expect(fetchCalls).toHaveLength(0);
  });

  it("treats an id-less acceptance and a parked ambiguity as POS-eligible", () => {
    expect(isPosCancelEligible({ petpoojaAcceptedNoId: true })).toBe(true);
    expect(isPosCancelEligible({ petpoojaStatus: "accepted_unconfirmed" })).toBe(true);
    expect(isPosCancelEligible({ petpoojaStatus: "reconciliation_required" })).toBe(true);
    expect(isPosCancelEligible({ petpoojaStatus: "pending_retry" })).toBe(false);
  });
});

describe("POS cancel â€” exactly one vendor call, in the proven shape", () => {
  it("cancels a pushed order with the sandbox-proven body", async () => {
    seedOrder("ord_pushed", {
      petpoojaStatus: "accepted_unconfirmed",
      petpoojaAcceptedNoId: true,
    });

    const outcome = await requestPetpoojaOrderCancel({
      orderId: "ord_pushed",
      requestedBy: "customer:cust_1",
      reason: "order_cancelled",
    });

    // An accepted-no-id KOT has no POS order id, and the vendor echoes ids
    // without validating them: the ack cannot prove this ticket closed.
    expect(outcome).toBe("manual_required");
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0].url).toMatch(/\/V1\/update_order_status$/);
    expect(fetchCalls[0].init.method).toBe("POST");
    expect(fetchCalls[0].body).toMatchObject({
      restID: "31z58ciw0h",
      orderID: "",
      clientorderID: "ord_pushed",
      status: "-1",
    });
    expect(fetchCalls[0].body.cancelReason).toMatch(/customer cancellation/);
    // The uid never leaves the building.
    expect(JSON.stringify(fetchCalls[0].body)).not.toContain("cust_1");

    expect(orderOf("ord_pushed").petpoojaCancelStatus).toBe("manual_required");
    expect(orderOf("ord_pushed").petpoojaCancelSkippedReason).toMatch(/by hand/i);
    expect(orderOf("ord_pushed").kotCancelFailed).toBeUndefined();
    // manual_required is NOT a completed cancel: no completion stamp, no
    // ack-derived POS id recorded, and no stored POS id invented. Both are
    // explicit nulls in the patch (not absent), so no stale legacy value
    // can survive the merge write.
    expect(orderOf("ord_pushed").petpoojaCancelCompletedAt).toBeNull();
    expect(orderOf("ord_pushed").petpoojaCancelPosOrderId).toBeNull();
    expect(orderOf("ord_pushed").petpoojaOrderId).toBeUndefined();
  });

  it("sends the POS order id when the vendor issued one", async () => {
    seedOrder("ord_with_id", { petpoojaOrderId: "POS-9911" });

    expect(await requestPetpoojaOrderCancel({ orderId: "ord_with_id" })).toBe("cancelled");
    expect(fetchCalls[0].body.orderID).toBe("POS-9911");
    expect(fetchCalls[0].body.clientorderID).toBe("ord_with_id");
    expect(orderOf("ord_with_id").petpoojaCancelStatus).toBe("cancelled");
  });

  it("is idempotent: a replay of the same cancellation sends nothing", async () => {
    seedOrder("ord_replay", { petpoojaOrderId: "POS-REPLAY" });

    expect(await requestPetpoojaOrderCancel({ orderId: "ord_replay" })).toBe("cancelled");
    expect(await requestPetpoojaOrderCancel({ orderId: "ord_replay" })).toBe("already_cancelled");

    expect(fetchCalls).toHaveLength(1);
    expect(orderOf("ord_replay").petpoojaCancelStatus).toBe("cancelled");
  });

  it("records a contradictory acknowledgement as a failure, never as success", () => {
    expect(readPosCancelAck({ success: "0", status: "success" }).ok).toBe(false);
    expect(readPosCancelAck({ success: "1", status: "-1" }).ok).toBe(true);
    expect(readPosCancelAck({})).toMatchObject({ ok: false });
    expect(readPosCancelAck("nope")).toMatchObject({ ok: false });
  });

  it("does not accept a bare status:'success' as a cancel acknowledgement", () => {
    // The KOT path already refuses this shape; a cancel must not be the one
    // place where a status/menu-shaped body can retire a live kitchen ticket.
    expect(readPosCancelAck({ status: "success" }).ok).toBe(false);
    expect(readPosCancelAck({ status: "success", message: "Order status updated successfully." }).ok).toBe(false);
    expect(readPosCancelAck({ success: "1" }).ok).toBe(true);
    expect(readPosCancelAck({ success: true }).ok).toBe(true);
  });

  it("vetoes a success-claimed ack carrying a failure code (numeric or numeric-string)", () => {
    // Mirrors the KOT ack veto (kotAckIdentityProblem): success:"1" alongside
    // a >= 400 code/errorCode proves nothing about this ticket.
    for (const body of [
      { success: "1", code: 500 },
      { success: "1", code: "500" },
      { success: "1", errorCode: 400 },
      { success: "1", errorCode: "404" },
      { success: 1, code: 503, status: "-1" },
      { success: true, errorCode: " 500 " },
      // The vendor's REAL errorCode shape is non-numeric: Number() => NaN
      // used to slip straight past the >= 400 check. Any present errorCode
      // that is not "", "0" or 0 now vetoes.
      { success: "1", errorCode: "GN_105" },
      { success: "1", status: "-1", errorCode: "GN_105" },
      { success: "1", errorCode: "409 Conflict" },
      // Leading-integer `code` forms ("409 Conflict") also parse as failures.
      { success: "1", code: "409 Conflict" },
      { success: "1", code: "503 Service Unavailable" },
    ]) {
      const ack = readPosCancelAck(body);
      expect(ack.ok, JSON.stringify(body)).toBe(false);
      expect(ack.contradictory, JSON.stringify(body)).toBe(true);
    }
    // Non-failure codes do not veto the documented shape.
    expect(readPosCancelAck({ success: "1", status: "-1", code: 200 }).ok).toBe(true);
    expect(readPosCancelAck({ success: "1", status: "-1", code: "200" }).ok).toBe(true);
    expect(readPosCancelAck({ success: "1", errorCode: 0 }).ok).toBe(true);
    expect(readPosCancelAck({ success: "1", errorCode: "0" }).ok).toBe(true);
    expect(readPosCancelAck({ success: "1", errorCode: " 0 " }).ok).toBe(true);
    expect(readPosCancelAck({ success: "1", errorCode: "" }).ok).toBe(true);
    expect(readPosCancelAck({ success: "1", code: "200 OK" }).ok).toBe(true);
  });

  it("vetoes a success-claimed ack with a contradictory alphabetic status (any casing)", () => {
    // Documented cancel echo is status:"-1" (or none); success/error/failed
    // statuses in any casing contradict it, even beside success:"1".
    for (const status of ["success", "SUCCESS", "Success", "error", "Error", "ERROR", "failed", "Failed", "FAILED"]) {
      expect(readPosCancelAck({ success: "1", status }).ok, `status=${status}`).toBe(false);
    }
    expect(readPosCancelAck({ success: "1", status: "-1" }).ok).toBe(true);
    expect(readPosCancelAck({ success: "1" }).ok).toBe(true);
    // The refusal-with-success-status contradiction is now casing-insensitive too.
    expect(readPosCancelAck({ success: "0", status: "SUCCESS" }).ok).toBe(false);
    expect(readPosCancelAck({ success: "0", status: "Success" }).message).toMatch(/contradictory/);
    expect(readPosCancelAck({ success: "0", status: "Success" }).contradictory).toBe(true);
  });

  it("status is an ALLOWLIST: only \"-1\" (or absent) may accompany success:\"1\"", () => {
    // The old denylist (success/error/failed) let present-but-unlisted
    // statuses — "5", "0", "rejected", "failure" — return ok:true beside a
    // success flag. Every non-empty status other than "-1" now vetoes.
    for (const status of ["5", "0", "rejected", "failure", "FAILED ", 5, 0, "-2", "cancelled"]) {
      const ack = readPosCancelAck({ success: "1", status });
      expect(ack.ok, `status=${JSON.stringify(status)}`).toBe(false);
      expect(ack.contradictory, `status=${JSON.stringify(status)}`).toBe(true);
      expect(ack.message).toMatch(/contradictory/);
    }
    expect(readPosCancelAck({ success: "1", status: "-1" }).ok).toBe(true);
    expect(readPosCancelAck({ success: "1", status: -1 }).ok).toBe(true);
    expect(readPosCancelAck({ success: "1", status: " -1 " }).ok).toBe(true);
    expect(readPosCancelAck({ success: "1", status: "" }).ok).toBe(true);
    expect(readPosCancelAck({ success: "1" }).contradictory).toBeUndefined();
  });

  it("sanitizes a vendor status interpolated into the ack message (controls stripped, ~32 chars)", () => {
    const polluted = readPosCancelAck({
      success: "1",
      status: "5\r\nINJECTED-LOG-LINE\n" + "x".repeat(100),
    });
    expect(polluted.ok).toBe(false);
    expect(polluted.message).not.toMatch(/[\r\n]/);
    expect([...polluted.message].some((ch) => ch.charCodeAt(0) < 32)).toBe(false);
    // The interpolated status segment is bounded to ~32 chars.
    const match = polluted.message.match(/status "([^"]*)"/);
    expect(match).not.toBeNull();
    expect((match as RegExpMatchArray)[1].length).toBeLessThanOrEqual(32);
    expect((match as RegExpMatchArray)[1]).not.toContain("INJECTED-LOG-LINE\n");
  });

  it("builds exactly the body the sandbox accepted (no extra keys, no PII)", () => {
    const body = buildPosCancelRequestBody({
      orderId: "ord_1",
      posOrderId: "",
      restId: "31z58ciw0h",
      reason: "order_cancelled",
      credentials: { appKey: "k", appSecret: "s", accessToken: "t" },
    });
    expect(body).toEqual({
      app_key: "k",
      app_secret: "s",
      access_token: "t",
      restID: "31z58ciw0h",
      orderID: "",
      clientorderID: "ord_1",
      cancelReason: "Order cancelled — customer cancellation (Burgonomics)",
      status: "-1",
    });
  });
});

describe("POS cancel â€” races and retries", () => {
  it("defers while a KOT push owns the lease, then the worker sends exactly one cancel", async () => {
    seedOrder("ord_inflight", {
      petpoojaStatus: "processing",
      petpoojaPushClaimedAt: Date.now(),
    });

    expect(planPetpoojaOrderCancel(orderOf("ord_inflight")).kind).toBe("defer");
    const outcome = await requestPetpoojaOrderCancel({ orderId: "ord_inflight" });
    expect(outcome).toBe("deferred");
    expect(fetchCalls).toHaveLength(0);
    expect(orderOf("ord_inflight").petpoojaCancelStatus).toBe("pending");

    // The push settles: the POS accepted the ticket.
    orderOf("ord_inflight").petpoojaStatus = "accepted_unconfirmed";
    orderOf("ord_inflight").petpoojaAcceptedNoId = true;
    orderOf("ord_inflight").petpoojaPushClaimedAt = null;

    const tick = await retryPendingPetpoojaOrderCancelsWorker();
    expect(tick.manualRequiredCount).toBe(1);
    expect(fetchCalls).toHaveLength(1);
    expect(orderOf("ord_inflight").petpoojaCancelStatus).toBe("manual_required");
  });

  it("keeps deferring while the lease is younger than the claim TTL", async () => {
    seedOrder("ord_lease", {
      petpoojaAcceptedNoId: true,
      petpoojaStatus: "processing",
      petpoojaPushClaimedAt: Date.now() - (PETPOOJA_CANCEL_CLAIM_TTL_MS - 5_000),
    });

    expect(await requestPetpoojaOrderCancel({ orderId: "ord_lease" })).toBe("deferred");
    expect(fetchCalls).toHaveLength(0);
  });

  it("schedules a vendor failure on the shared backoff and does not re-send before it is due", async () => {
    seedOrder("ord_fail", { petpoojaAcceptedNoId: true });
    fetchHandler = () => json({ message: "upstream exploded" }, 500);

    expect(await requestPetpoojaOrderCancel({ orderId: "ord_fail" })).toBe("pending_retry");
    expect(fetchCalls).toHaveLength(1);
    expect(orderOf("ord_fail").petpoojaCancelStatus).toBe("pending_retry");
    expect(orderOf("ord_fail").petpoojaCancelAttemptCount).toBe(1);
    const dueIn = Number(orderOf("ord_fail").petpoojaCancelNextRetryAtMs) - Date.now();
    expect(dueIn).toBeGreaterThan(4 * 60 * 1000);
    expect(dueIn).toBeLessThanOrEqual(5 * 60 * 1000);

    // Not due yet: the worker must not burn another attempt.
    const tick = await retryPendingPetpoojaOrderCancelsWorker();
    expect(fetchCalls).toHaveLength(1);
    expect(tick.cancelledCount).toBe(0);
  });

  it("retries a due row once the backoff has elapsed", async () => {
    seedOrder("ord_due", {
      petpoojaAcceptedNoId: true,
      petpoojaCancelStatus: "pending_retry",
      petpoojaCancelAttemptCount: 1,
      petpoojaCancelNextRetryAtMs: Date.now() - 1_000,
    });

    const tick = await retryPendingPetpoojaOrderCancelsWorker();
    expect(tick.manualRequiredCount).toBe(1);
    expect(fetchCalls).toHaveLength(1);
    expect(orderOf("ord_due").petpoojaCancelStatus).toBe("manual_required");
  });

  it("dead-letters on the KOT retry budget with kotCancelFailed and a branch alert", async () => {
    seedOrder("ord_exhausted", {
      petpoojaAcceptedNoId: true,
      petpoojaCancelStatus: "pending_retry",
      petpoojaCancelAttemptCount: PETPOOJA_MAX_RETRY_ATTEMPTS,
      petpoojaCancelNextRetryAtMs: Date.now() - 1_000,
    });
    fetchHandler = () => json({ message: "still down" }, 503);

    await retryPendingPetpoojaOrderCancelsWorker();

    expect(orderOf("ord_exhausted").petpoojaCancelStatus).toBe("failed");
    expect(orderOf("ord_exhausted").kotCancelFailed).toBe(true);
    expect(orderOf("ord_exhausted").petpoojaCancelAttemptCount).toBe(
      PETPOOJA_MAX_RETRY_ATTEMPTS + 1
    );
    expect(fcm).toHaveLength(1);
    expect(fcm[0].topic).toBe("branch_b1_orders");
    expect(fcm[0].data.type).toBe("kot_cancel_failed");
    expect(snapshots.some((s) => /cancel it at the till/i.test(String(s.message)))).toBe(true);
  });

  it("worker paging: >100 not-yet-due rows cannot starve a due cancel behind them", async () => {
    // 150 future-scheduled rows seeded FIRST (the old single-page scan
    // fetched only these and stopped), then one due row behind them.
    for (let i = 0; i < 150; i++) {
      seedOrder(`ord_future_${String(i).padStart(3, "0")}`, {
        petpoojaOrderId: `POS-FUTURE-${i}`,
        petpoojaCancelStatus: "pending_retry",
        petpoojaCancelAttemptCount: 1,
        petpoojaCancelNextRetryAtMs: Date.now() + 60 * 60 * 1000,
      });
    }
    // The due row sorts AFTER every future row in __name__ order, so only a
    // scan that pages past the first 100 lane members can reach it.
    seedOrder("ord_zz_due_behind", {
      petpoojaOrderId: "POS-DUE-BEHIND",
      petpoojaCancelStatus: "pending_retry",
      petpoojaCancelAttemptCount: 1,
      petpoojaCancelNextRetryAtMs: Date.now() - 1_000,
    });

    const tick = await retryPendingPetpoojaOrderCancelsWorker();

    expect(tick.cancelledCount).toBe(1);
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0].body.clientorderID).toBe("ord_zz_due_behind");
    expect(orderOf("ord_zz_due_behind").petpoojaCancelStatus).toBe("cancelled");
    // The future rows were scanned past, not sent.
    expect(orderOf("ord_future_000").petpoojaCancelStatus).toBe("pending_retry");
    expect(orderOf("ord_future_149").petpoojaCancelStatus).toBe("pending_retry");
  });

  it("crash-loop dead-letter: a spent budget on an expired processing lease dead-letters without another POST", async () => {
    // Attempt budget is consumed at CLAIM time, so a worker crashing after
    // its final claim leaves count > MAX on a `processing` row. The worker
    // must dead-letter it (the lease is expired) instead of reclaiming and
    // POSTing forever.
    seedOrder("ord_crash_loop", {
      petpoojaOrderId: "POS-CRASH",
      petpoojaCancelStatus: "processing",
      petpoojaCancelClaimedAt: Date.now() - PETPOOJA_CANCEL_CLAIM_TTL_MS - 1_000,
      petpoojaCancelAttemptCount: PETPOOJA_MAX_RETRY_ATTEMPTS + 1,
      petpoojaCancelNextRetryAtMs: null,
    });

    const tick = await retryPendingPetpoojaOrderCancelsWorker();

    expect(tick.failedCount).toBe(1);
    expect(fetchCalls).toHaveLength(0);
    expect(orderOf("ord_crash_loop").petpoojaCancelStatus).toBe("failed");
    expect(orderOf("ord_crash_loop").kotCancelFailed).toBe(true);
    expect(fcm).toHaveLength(1);
  });

  it("stale-lease takeover consumes budget once (no double-count on the failure write)", async () => {
    seedOrder("ord_takeover", {
      petpoojaAcceptedNoId: true,
      petpoojaCancelStatus: "processing",
      petpoojaCancelClaimedAt: Date.now() - PETPOOJA_CANCEL_CLAIM_TTL_MS - 1_000,
      petpoojaCancelAttemptCount: 1,
      petpoojaCancelNextRetryAtMs: null,
    });
    fetchHandler = () => json({ message: "still down" }, 503);

    const tick = await retryPendingPetpoojaOrderCancelsWorker();

    expect(fetchCalls).toHaveLength(1);
    expect(orderOf("ord_takeover").petpoojaCancelStatus).toBe("pending_retry");
    // Claim takeover 1 -> 2; the failure write reads (not re-increments) it.
    expect(orderOf("ord_takeover").petpoojaCancelAttemptCount).toBe(2);
    expect(tick.failedCount).toBe(0);
  });

  it("blocks configuration on an unlinked outlet: no call, no retry, one alert", async () => {
    delete savedDocs["branches/b1"];
    savedDocs["branches/b1"] = { id: "b1" };
    seedOrder("ord_unlinked", { petpoojaAcceptedNoId: true });

    expect(await requestPetpoojaOrderCancel({ orderId: "ord_unlinked" })).toBe(
      "blocked_configuration"
    );
    expect(fetchCalls).toHaveLength(0);
    expect(orderOf("ord_unlinked").petpoojaCancelStatus).toBe("blocked_configuration");
    expect(orderOf("ord_unlinked").petpoojaCancelNextRetryAtMs).toBeNull();
    expect(fcm).toHaveLength(1);
  });

  it("in strict mode a legacy-only branches field blocks the cancel: no POST (#2)", async () => {
    // branches/b1 carries ONLY the legacy field (seeded in beforeEach);
    // strict mode must suppress it inside the loader — the caller must not
    // re-read it directly and POST a cancel to the stale outlet.
    seedOrder("ord_strict_legacy", { petpoojaAcceptedNoId: true });
    vi.stubEnv("BRANCH_SECRETS_STRICT", "true");
    let outcome: string;
    try {
      outcome = await requestPetpoojaOrderCancel({ orderId: "ord_strict_legacy" });
    } finally {
      vi.unstubAllEnvs();
    }
    expect(outcome).toBe("blocked_configuration");
    expect(fetchCalls).toHaveLength(0);
    expect(orderOf("ord_strict_legacy").petpoojaCancelStatus).toBe("blocked_configuration");
  });
});

describe("POS cancel â€” disabled bridge", () => {
  it("records the intent and sends nothing while PETPOOJA_ENABLED=false, then resumes", async () => {
    seedOrder("ord_disabled", { petpoojaAcceptedNoId: true });
    state.enabled = false;

    expect(await requestPetpoojaOrderCancel({ orderId: "ord_disabled" })).toBe("disabled");
    expect(fetchCalls).toHaveLength(0);
    expect(orderOf("ord_disabled").petpoojaCancelStatus).toBe("pending");

    // The worker is a no-op while disabled: no scan, no claim, no POST.
    const idle = await retryPendingPetpoojaOrderCancelsWorker();
    expect(idle.cancelledCount).toBe(0);
    expect(fetchCalls).toHaveLength(0);

    state.enabled = true;
    const tick = await retryPendingPetpoojaOrderCancelsWorker();
    expect(tick.manualRequiredCount).toBe(1);
    expect(fetchCalls).toHaveLength(1);
    expect(orderOf("ord_disabled").petpoojaCancelStatus).toBe("manual_required");
  });
});

/**
 * IDENTITY (audit 2026-12-14) — a `success:"1"` cancel ack must be bound to
 * the ticket we sent. The vendor echoes ids without validating them, so a
 * crossed/stale ack could mark the WRONG ticket cancelled while the real
 * kitchen ticket stayed live.
 *
 * Conditional-on-present: an omitted echo is not evidence either way. A
 * present contradiction is terminal `manual_required` with an alert, never
 * `cancelled`.
 */
describe("POS cancel — the acknowledgement must identify the ticket", () => {
  const REST = "31z58ciw0h";
  const ackBody = (extra: Record<string, any> = {}) => ({
    success: "1",
    message: "Order status updated successfully.",
    restID: REST,
    orderID: "",
    ...extra,
  });

  it("CONTROL: matching echoed ids still record cancelled", async () => {
    seedOrder("ord_match", { petpoojaOrderId: "POS-MATCH" });
    fetchHandler = () =>
      json(
        ackBody({
          clientOrderID: "ord_match",
          orderID: "POS-MATCH",
        })
      );

    expect(await requestPetpoojaOrderCancel({ orderId: "ord_match" })).toBe("cancelled");
    expect(orderOf("ord_match").petpoojaCancelStatus).toBe("cancelled");
    // The genuine cancelled path still stamps completion and the ack POS id.
    expect(orderOf("ord_match").petpoojaCancelCompletedAt).toBeDefined();
    expect(orderOf("ord_match").petpoojaCancelPosOrderId).toBe("POS-MATCH");
  });

  it("CONTROL: a case-only echo difference still records cancelled", async () => {
    seedOrder("ord_case_echo", { petpoojaOrderId: "POS-CASE" });
    fetchHandler = () =>
      json(
        ackBody({
          clientOrderID: "ORD_CASE_ECHO",
          orderID: "pos-case",
          restID: REST.toUpperCase(),
        })
      );

    expect(await requestPetpoojaOrderCancel({ orderId: "ord_case_echo" })).toBe("cancelled");
    expect(orderOf("ord_case_echo").petpoojaCancelStatus).toBe("cancelled");
  });

  it("a mismatched echoed POS order id goes manual_required, never cancelled", async () => {
    seedOrder("ord_mismatch_pos", { petpoojaOrderId: "POS-1" });
    fetchHandler = () =>
      json(ackBody({ clientOrderID: "ord_mismatch_pos", orderID: "POS-OTHER" }));

    expect(await requestPetpoojaOrderCancel({ orderId: "ord_mismatch_pos" })).toBe(
      "manual_required"
    );
    expect(orderOf("ord_mismatch_pos").petpoojaCancelStatus).toBe("manual_required");
    expect(String(orderOf("ord_mismatch_pos").petpoojaCancelSkippedReason)).toMatch(/by hand/i);
    // The mismatched ack POS id is NOT recorded anywhere, and the stored
    // POS id / prior error are untouched; the completion fields are
    // explicitly nulled (never a completion stamp).
    expect(orderOf("ord_mismatch_pos").petpoojaOrderId).toBe("POS-1");
    expect(orderOf("ord_mismatch_pos").petpoojaCancelPosOrderId).toBeNull();
    expect(orderOf("ord_mismatch_pos").petpoojaCancelCompletedAt).toBeNull();
    expect(fcm).toHaveLength(1);
    expect(fcm[0].data.type).toBe("kot_cancel_failed");
  });

  it("manual_required patch preserves prior safe error/ids and writes no completion fields", async () => {
    seedOrder("ord_manual_patch", {
      petpoojaOrderId: "POS-KEEP",
      lastPetpoojaCancelError: "earlier timeout",
      // Stale legacy completion fields from an earlier lifecycle: the patch
      // must NULL them explicitly under merge, not merely omit them.
      petpoojaCancelPosOrderId: "POS-PRIOR-SNAPSHOT",
      petpoojaCancelCompletedAt: "STALE-COMPLETION-TS",
    });
    fetchHandler = () =>
      json(ackBody({ clientOrderID: "ord_manual_patch", orderID: "POS-OTHER" }));

    expect(await requestPetpoojaOrderCancel({ orderId: "ord_manual_patch" })).toBe(
      "manual_required"
    );
    const order = orderOf("ord_manual_patch");
    expect(order.petpoojaCancelStatus).toBe("manual_required");
    expect(order.petpoojaOrderId).toBe("POS-KEEP");
    expect(order.petpoojaCancelPosOrderId).toBeNull();
    expect(order.lastPetpoojaCancelError).toBe("earlier timeout");
    expect(order.petpoojaCancelCompletedAt).toBeNull();
    expect(order.petpoojaCancelClaimedAt).toBeNull();
    expect(order.petpoojaCancelNextRetryAtMs).toBeNull();
  });

  it("a vetoed success ack (failure code / contradictory status) is manual_required + alert, never cancelled/retried", async () => {
    seedOrder("ord_veto_code", { petpoojaOrderId: "POS-VETO" });
    fetchHandler = () =>
      json(
        ackBody({
          clientOrderID: "ord_veto_code",
          orderID: "POS-VETO",
          code: 500,
        })
      );

    // A contradictory ack is DETERMINISTIC: re-POSTing would re-elicit it.
    // The row parks manual_required immediately (terminal), pages the
    // branch, and is never recorded cancelled — no completion stamp and no
    // recorded cancel POS id (both explicitly nulled).
    expect(await requestPetpoojaOrderCancel({ orderId: "ord_veto_code" })).toBe("manual_required");
    expect(orderOf("ord_veto_code").petpoojaCancelStatus).toBe("manual_required");
    expect(orderOf("ord_veto_code").petpoojaCancelCompletedAt).toBeNull();
    expect(orderOf("ord_veto_code").petpoojaCancelPosOrderId).toBeNull();
    expect(orderOf("ord_veto_code").petpoojaOrderId).toBe("POS-VETO");
    expect(orderOf("ord_veto_code").petpoojaCancelAttemptCount).toBe(1);
    expect(fcm).toHaveLength(1);
    expect(fcm[0].data.type).toBe("kot_cancel_failed");
    expect(snapshots.some((s) => s.severity === "high")).toBe(true);

    // Terminal: a replay sends nothing further.
    expect(await requestPetpoojaOrderCancel({ orderId: "ord_veto_code" })).toBe("manual_required");
    expect(fetchCalls).toHaveLength(1);

    // The vendor's real non-numeric errorCode vetoes the same way.
    seedOrder("ord_veto_gn", { petpoojaOrderId: "POS-VETO-GN" });
    fetchHandler = () =>
      json(
        ackBody({
          clientOrderID: "ord_veto_gn",
          orderID: "POS-VETO-GN",
          errorCode: "GN_105",
        })
      );
    expect(await requestPetpoojaOrderCancel({ orderId: "ord_veto_gn" })).toBe("manual_required");
    expect(orderOf("ord_veto_gn").petpoojaCancelStatus).toBe("manual_required");

    seedOrder("ord_veto_status", { petpoojaOrderId: "POS-VETO-2" });
    fetchHandler = () =>
      json(
        ackBody({
          clientOrderID: "ord_veto_status",
          orderID: "POS-VETO-2",
          status: "FAILED",
        })
      );

    expect(await requestPetpoojaOrderCancel({ orderId: "ord_veto_status" })).toBe("manual_required");
    expect(orderOf("ord_veto_status").petpoojaCancelStatus).toBe("manual_required");
    expect(orderOf("ord_veto_status").petpoojaCancelCompletedAt).toBeNull();
    // One immediate branch alert per vetoed order (3 vetoes above).
    expect(fcm).toHaveLength(3);
  });

  it("a mismatched echoed clientOrderID goes manual_required", async () => {
    seedOrder("ord_mismatch_client", { petpoojaOrderId: "POS-2" });
    fetchHandler = () =>
      json(ackBody({ clientOrderID: "ord_someone_else", orderID: "POS-2" }));

    expect(await requestPetpoojaOrderCancel({ orderId: "ord_mismatch_client" })).toBe(
      "manual_required"
    );
    expect(orderOf("ord_mismatch_client").petpoojaCancelStatus).toBe("manual_required");
  });

  it("a mismatched echoed restID goes manual_required", async () => {
    seedOrder("ord_mismatch_rest", { petpoojaOrderId: "POS-3" });
    fetchHandler = () =>
      json(
        ackBody({
          clientOrderID: "ord_mismatch_rest",
          orderID: "POS-3",
          restID: "another_outlet",
        })
      );

    expect(await requestPetpoojaOrderCancel({ orderId: "ord_mismatch_rest" })).toBe(
      "manual_required"
    );
    expect(orderOf("ord_mismatch_rest").petpoojaCancelStatus).toBe("manual_required");
  });

  it("no stored POS id + our client id echoed as orderID is NOT proof", async () => {
    seedOrder("ord_echo_client", {
      petpoojaAcceptedNoId: true,
      petpoojaStatus: "accepted_unconfirmed",
    });
    fetchHandler = () =>
      json(
        ackBody({
          clientOrderID: "ord_echo_client",
          orderID: "ord_echo_client",
        })
      );

    expect(await requestPetpoojaOrderCancel({ orderId: "ord_echo_client" })).toBe(
      "manual_required"
    );
    expect(orderOf("ord_echo_client").petpoojaCancelStatus).toBe("manual_required");
  });

  it("no stored POS id + empty echo keeps today's manual_required behaviour", async () => {
    seedOrder("ord_empty_echo", {
      petpoojaAcceptedNoId: true,
      petpoojaStatus: "accepted_unconfirmed",
    });
    fetchHandler = () => json(ackBody({ clientOrderID: "", orderID: "" }));

    expect(await requestPetpoojaOrderCancel({ orderId: "ord_empty_echo" })).toBe(
      "manual_required"
    );
    expect(orderOf("ord_empty_echo").petpoojaCancelStatus).toBe("manual_required");
  });
});

/**
 * W5-R6-F3: `petpoojaStatus` is canonical and `petpoojaSyncStatus` its mirror,
 * but legacy/partial rows (or a crashed mirror write) carry only ONE of them.
 * Reading the canonical field alone judged a mirror-only
 * `reconciliation_required` / `synced` / `accepted_unconfirmed` row as "never
 * pushed", recorded `not_pushed` and left a refunded order cooking in the
 * kitchen. Both functions now read both spellings, and the audit copy reports
 * the mirror truth instead of `(none)`.
 */
describe("POS cancel — mirror-only POS status snapshots", () => {
  it.each(["synced", "accepted_unconfirmed", "reconciliation_required"])(
    "decides SEND for a mirror-only %s row",
    (status) => {
      const order = { status: { code: "CANCELLED" }, petpoojaSyncStatus: status };
      expect(isPosCancelEligible(order)).toBe(true);
      expect(planPetpoojaOrderCancel(order)).toEqual({ kind: "send", posOrderId: "" });
    }
  );

  it("still skips a mirror-only pending_retry row (the KOT never reached the POS)", () => {
    const order = { status: { code: "CANCELLED" }, petpoojaSyncStatus: "pending_retry" };
    expect(isPosCancelEligible(order)).toBe(false);
    const decision = planPetpoojaOrderCancel(order);
    expect(decision.kind).toBe("skip");
    if (decision.kind === "skip") {
      expect(decision.reason).toMatch(/pending_retry/);
      expect(decision.reason).toMatch(/retires a closed order without a POST/);
    }
  });

  it("reports the mirror spelling in the audit copy instead of '(none)'", () => {
    expect(
      posCancelIneligibilityReason({ petpoojaSyncStatus: "blocked_configuration" })
    ).toMatch(/blocked on configuration/);
    expect(posCancelIneligibilityReason({ petpoojaSyncStatus: "failed" })).toMatch(
      /dead-lettered/
    );
    // W6-R6-F2: the audit copy names the FIELD that carries the status. A
    // mirror-only row must not be reported under an empty canonical label.
    expect(posCancelIneligibilityReason({ petpoojaSyncStatus: "processing" })).toBe(
      "no recorded POS acceptance (petpoojaSyncStatus=processing)"
    );
    expect(posCancelIneligibilityReason({ petpoojaStatus: "unknown_state" })).toBe(
      "no recorded POS acceptance (petpoojaStatus=unknown_state)"
    );
    // Canonical + mirror disagreement is shown as one token per field.
    expect(
      posCancelIneligibilityReason({
        petpoojaStatus: "processing",
        petpoojaSyncStatus: "processing",
      })
    ).toBe(
      "no recorded POS acceptance (petpoojaStatus=processing, petpoojaSyncStatus=processing)"
    );
    expect(posCancelIneligibilityReason({})).toBe(
      "no recorded POS acceptance ((none))"
    );
  });

  it("POSTs the cancel for a mirror-only synced row end to end", async () => {
    seedOrder("ord_mirror_synced", { petpoojaSyncStatus: "synced" });

    // No stored POS id: the identity guard still parks the ack as
    // manual_required, but the REQUEST must go out (that is the fix).
    expect(await requestPetpoojaOrderCancel({ orderId: "ord_mirror_synced" })).toBe(
      "manual_required"
    );
    expect(fetchCalls).toHaveLength(1);
    expect(orderOf("ord_mirror_synced").petpoojaCancelStatus).toBe("manual_required");
  });

  it("never POSTs for a mirror-only pending_retry row and records not_pushed", async () => {
    seedOrder("ord_mirror_queued", { petpoojaSyncStatus: "pending_retry" });

    expect(await requestPetpoojaOrderCancel({ orderId: "ord_mirror_queued" })).toBe(
      "not_pushed"
    );
    expect(fetchCalls).toHaveLength(0);
    expect(orderOf("ord_mirror_queued").petpoojaCancelStatus).toBe("not_pushed");
    expect(orderOf("ord_mirror_queued").petpoojaCancelSkippedReason).toMatch(
      /pending_retry/
    );
  });

  // ── W6-R6-F2: mirror-only `processing` is not a not_pushed dead end ────────
  // The push claim writes `processing` to BOTH spellings, but a legacy/partial
  // row can carry it in the mirror alone. Reading the canonical field only
  // judged such a row never-pushed: it was recorded `not_pushed` (terminal)
  // while the POS may have held the ticket — and no scheduler lane repairs a
  // mirror-only row (the crash lane scans `petpoojaStatus == "processing"`).
  it("sends the idempotent cancel for a mirror-only processing row with a dead push lease", async () => {
    seedOrder("ord_mirror_processing", {
      petpoojaSyncStatus: "processing",
      petpoojaPushClaimedAt: Date.now() - (PETPOOJA_CANCEL_CLAIM_TTL_MS + 60_000),
    });

    // The expired lease means the POST is settled: the obligation is REACHABLE
    // by a send instead of being dead-ended as `not_pushed`.
    expect(planPetpoojaOrderCancel(orderOf("ord_mirror_processing"))).toEqual({
      kind: "send",
      posOrderId: "",
    });

    const outcome = await requestPetpoojaOrderCancel({ orderId: "ord_mirror_processing" });

    // The POST goes out. No stored POS id means the ack cannot be bound to a
    // ticket, so the honest terminal answer is manual_required + a staff page.
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0].body).toMatchObject({
      orderID: "",
      clientorderID: "ord_mirror_processing",
      status: "-1",
    });
    expect(outcome).toBe("manual_required");
    const order = orderOf("ord_mirror_processing");
    expect(order.petpoojaCancelStatus).toBe("manual_required");
    expect(order.petpoojaCancelStatus).not.toBe("not_pushed");
    // The recorded reason is the identity handoff, never a "never pushed" skip.
    expect(String(order.petpoojaCancelSkippedReason)).toMatch(/by hand/i);
    expect(String(order.petpoojaCancelSkippedReason)).not.toMatch(/no recorded POS acceptance/);
  });

  it("sends for a mirror-only processing row that carries no claim field at all", async () => {
    seedOrder("ord_mirror_processing_bare", { petpoojaSyncStatus: "processing" });

    expect(planPetpoojaOrderCancel(orderOf("ord_mirror_processing_bare"))).toEqual({
      kind: "send",
      posOrderId: "",
    });
    await requestPetpoojaOrderCancel({ orderId: "ord_mirror_processing_bare" });

    expect(fetchCalls).toHaveLength(1);
    expect(orderOf("ord_mirror_processing_bare").petpoojaCancelStatus).not.toBe(
      "not_pushed"
    );
  });

  it("defers a mirror-only processing row while the push lease is LIVE, then sends once it expires", async () => {
    seedOrder("ord_mirror_processing_live", {
      petpoojaSyncStatus: "processing",
      petpoojaPushClaimedAt: Date.now(),
    });

    expect(planPetpoojaOrderCancel(orderOf("ord_mirror_processing_live"))).toEqual({
      kind: "defer",
      reason: "KOT push lease is live",
    });

    const outcome = await requestPetpoojaOrderCancel({
      orderId: "ord_mirror_processing_live",
    });
    expect(outcome).toBe("deferred");
    expect(fetchCalls).toHaveLength(0);
    const deferred = orderOf("ord_mirror_processing_live");
    expect(deferred.petpoojaCancelStatus).toBe("pending");
    // The defer writes the INTENT, never `not_pushed`.
    expect(deferred.petpoojaCancelSkippedReason).toBeUndefined();

    // Bounded defer: once the lease expires the worker sends exactly one cancel
    // (the defer is never permanent, so the row terminates).
    deferred.petpoojaPushClaimedAt = Date.now() - (PETPOOJA_CANCEL_CLAIM_TTL_MS + 60_000);
    const tick = await retryPendingPetpoojaOrderCancelsWorker();
    expect(fetchCalls).toHaveLength(1);
    expect(tick.manualRequiredCount).toBe(1);
    expect(orderOf("ord_mirror_processing_live").petpoojaCancelStatus).not.toBe(
      "not_pushed"
    );
  });

  it("leaves CANONICAL processing behaviour unchanged (defer; the crash lane owns it)", () => {
    // No marker, no lease: the scheduler's crash lane repairs a canonical row,
    // so the cancel keeps deferring exactly as before.
    expect(
      planPetpoojaOrderCancel({ status: { code: "CANCELLED" }, petpoojaStatus: "processing" })
    ).toEqual({
      kind: "defer",
      reason: "KOT push in flight (petpoojaStatus=processing)",
    });
    // A concurrent mirror value does not override a NON-EMPTY canonical field.
    expect(
      planPetpoojaOrderCancel({
        status: { code: "CANCELLED" },
        petpoojaStatus: "pending_retry",
        petpoojaSyncStatus: "processing",
      }).kind
    ).toBe("skip");
    // Marker + live lease still defers; marker + dead lease proceeds.
    expect(
      planPetpoojaOrderCancel({
        status: { code: "CANCELLED" },
        petpoojaStatus: "processing",
        petpoojaAcceptedNoId: true,
        petpoojaPushClaimedAt: Date.now(),
      }).kind
    ).toBe("defer");
    expect(
      planPetpoojaOrderCancel({
        status: { code: "CANCELLED" },
        petpoojaStatus: "processing",
        petpoojaAcceptedNoId: true,
        petpoojaPushClaimedAt: Date.now() - (PETPOOJA_CANCEL_CLAIM_TTL_MS + 60_000),
      })
    ).toEqual({ kind: "send", posOrderId: "" });
  });
});
