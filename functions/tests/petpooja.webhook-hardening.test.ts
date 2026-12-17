import { describe, it, expect, vi, beforeEach } from "vitest";

// #18 inbound order-webhook hardening: typed detailed outcomes, transient
// lookup failures -> retryable 503 (not parked 200), park-write failures ->
// retryable with an out-of-try snapshot, terminal conflicts parked, legacy
// branchSecrets-outcome fix, POS-originated cancel retirement, and the
// unmatched-orders drainer list helper.
const { mockDb, savedDocs, failures } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  // Fault-injection keys: `get:<path>`, `query:<collection>`, `set:<collection>`.
  const failures = new Map<string, Error>();
  let autoId = 0;
  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: vi.fn(async () => {
        const fail = failures.get(`get:${path}`);
        if (fail) throw fail;
        return {
          exists: Object.prototype.hasOwnProperty.call(savedDocs, path),
          id,
          data: () => savedDocs[path],
          ref: docRef(col, id),
        };
      }),
      set: vi.fn(async (data: any, opts?: any) => {
        const fail = failures.get(`set:${col}`);
        if (fail) throw fail;
        savedDocs[path] =
          opts?.merge && savedDocs[path] ? { ...savedDocs[path], ...data } : data;
      }),
      update: vi.fn(async (data: any) => {
        savedDocs[path] = { ...(savedDocs[path] || {}), ...data };
      }),
      delete: vi.fn(async () => {
        delete savedDocs[path];
      }),
    };
  };
  const makeQuery = (col: string) => {
    const filters: Array<[string, string, any]> = [];
    let lim = Infinity;
    const q: any = {
      where: (f: string, op: string, v: any) => {
        filters.push([f, op, v]);
        return q;
      },
      limit: (n: number) => {
        lim = n;
        return q;
      },
      orderBy: () => q,
      startAfter: () => q,
      get: vi.fn(async () => {
        const fail = failures.get(`query:${col}`);
        if (fail) throw fail;
        const docs = Object.keys(savedDocs)
          .filter(
            (p) =>
              p.startsWith(`${col}/`) &&
              filters.every(([f, op, v]) =>
                op === "==" ? savedDocs[p]?.[f] === v : false
              )
          )
          .sort()
          .slice(0, lim)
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
      where: makeQuery(col).where,
      limit: (n: number) => makeQuery(col).limit(n),
      get: () => makeQuery(col).get(),
    }),
    runTransaction: vi.fn(async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
        update: (ref: any, data: any, opts?: any) =>
          typeof ref.update === "function" ? ref.update(data, opts) : ref.set(data, opts),
        delete: (ref: any) => ref.delete(),
      })
    ),
  };
  return { mockDb, savedDocs, failures };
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
  handlePetpoojaWebhookDetailed,
  handlePetpoojaWebhook,
  isPetpoojaWebhookRetryableError,
  listUnmatchedPetpoojaOrders,
  orderWebhookAuditOutcome,
} from "../src/modules/petpooja/item86ingSync";
import { loadBranchSecretsOutcome } from "../src/modules/branches/branchSecrets";

const trusted = { authenticated: true };
const unavailable = () =>
  Object.assign(new Error("backend unavailable"), { code: "UNAVAILABLE" });

const seedBranch = () => {
  savedDocs["branches/branch_h1"] = { petpoojaStoreId: "RESTH1", name: "Hardening" };
};
const seedInProgress = (id: string, extra: Record<string, any> = {}) => {
  seedBranch();
  savedDocs[`orders/${id}`] = {
    id,
    branchId: "branch_h1",
    status: { code: "CONFIRMED", label: "Order confirmed", kind: "upcoming", terminal: false },
    payment: { razorpayPaymentId: "pay_h1" },
    ...extra,
  };
};
const parkKeys = () =>
  Object.keys(savedDocs).filter((p) => p.startsWith("unmatched_petpooja_orders/"));

describe("Petpooja order webhook — detailed outcomes (#18)", () => {
  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    failures.clear();
  });

  it("applied: returns the typed outcome and maps to audit ok", async () => {
    seedInProgress("ord_h1");
    const res = await handlePetpoojaWebhookDetailed(
      { restID: "RESTH1", order_id: "ord_h1", status: 5 },
      trusted
    );
    expect(res.outcome).toBe("applied");
    expect(res.orderId).toBe("ord_h1");
    expect(res.branchId).toBe("branch_h1");
    expect(res.reply).toBeUndefined();
    expect(orderWebhookAuditOutcome(res)).toBe("ok");
    expect(savedDocs["orders/ord_h1"].status).toMatchObject({ code: "READY_FOR_PICKUP" });
  });

  it("legacy wrapper keeps the void contract for order events", async () => {
    seedInProgress("ord_h1b");
    const reply = await handlePetpoojaWebhook(
      { restID: "RESTH1", order_id: "ord_h1b", status: 5 },
      trusted
    );
    expect(reply).toBeUndefined();
    expect(savedDocs["orders/ord_h1b"].status).toMatchObject({ code: "READY_FOR_PICKUP" });
  });

  it("replay-suppressed: an exact redelivery inside the window is replay_ignored", async () => {
    seedInProgress("ord_h2");
    const payload = { restID: "RESTH1", order_id: "ord_h2", status: 5 };
    expect((await handlePetpoojaWebhookDetailed(payload, trusted)).outcome).toBe("applied");
    const again = await handlePetpoojaWebhookDetailed(payload, trusted);
    expect(again.outcome).toBe("replay_ignored");
    expect(orderWebhookAuditOutcome(again)).toBe("replay_ignored");
  });

  it("parked: definitive unknown order parks with bounded history; a later event appends, not overwrites", async () => {
    seedBranch();
    const first = await handlePetpoojaWebhookDetailed(
      { restID: "RESTH1", order_id: "ord_missing", status: 5 },
      trusted
    );
    expect(first.outcome).toBe("parked");
    expect(first.parkDocId).toBe("upo_ord_missing");
    const path = "unmatched_petpooja_orders/upo_ord_missing";
    expect(savedDocs[path]).toMatchObject({
      orderId: "ord_missing",
      status: "needs_review",
      trusted: true,
      type: "parked",
    });
    expect(savedDocs[path].history).toHaveLength(1);
    expect(savedDocs[path].history[0].rawStatus).toBe("5");

    const second = await handlePetpoojaWebhookDetailed(
      { restID: "RESTH1", order_id: "ord_missing", status: 10 },
      trusted
    );
    expect(second.outcome).toBe("parked");
    expect(savedDocs[path].history).toHaveLength(2);
    expect(savedDocs[path].history[0].rawStatus).toBe("5");
    expect(savedDocs[path].history[1].rawStatus).toBe("10");
    expect(savedDocs[path].rawStatus).toBe("10");
  });

  it("terminal_conflict: POS Delivered after our CANCELLED parks and leaves the order untouched", async () => {
    seedInProgress("ord_h3", {
      status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
    });
    const res = await handlePetpoojaWebhookDetailed(
      { restID: "RESTH1", order_id: "ord_h3", status: 10 },
      trusted
    );
    expect(res.outcome).toBe("terminal_conflict");
    expect(orderWebhookAuditOutcome(res)).toBe("terminal_conflict");
    expect(savedDocs["orders/ord_h3"].status).toMatchObject({ code: "CANCELLED" });
    expect(savedDocs["orders/ord_h3"].petpoojaKitchenStatus).toBeUndefined();
    const park = savedDocs["unmatched_petpooja_orders/upo_ord_h3"];
    expect(park).toMatchObject({ type: "terminal_conflict", trusted: true });
    expect(String(park.reason)).toContain("terminal_conflict");
    expect(park.history[0].type).toBe("terminal_conflict");
  });

  it("untrusted_parked: an unverified callback never touches canonical state", async () => {
    seedInProgress("ord_h4");
    const res = await handlePetpoojaWebhookDetailed(
      { restID: "RESTH1", order_id: "ord_h4", status: -1 },
      {}
    );
    expect(res.outcome).toBe("untrusted_parked");
    expect(savedDocs["orders/ord_h4"].status).toMatchObject({ code: "CONFIRMED" });
    expect(savedDocs["orders/ord_h4"].petpoojaKitchenStatus).toBeUndefined();
    expect(savedDocs["unmatched_petpooja_orders/upo_ord_h4"]).toMatchObject({
      trusted: false,
      reason: "untrusted_terminal_status",
    });
    expect(parkKeys()).toEqual(["unmatched_petpooja_orders/upo_ord_h4"]);
  });
});

describe("Petpooja order webhook — transient lookup failures are retryable (#18)", () => {
  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    failures.clear();
  });

  it("transient branch-read fault throws a typed 503 instead of parking as unlinked", async () => {
    seedInProgress("ord_h5");
    failures.set("query:branch_secrets", unavailable());
    failures.set("query:branches", unavailable());
    let caught: any = null;
    try {
      await handlePetpoojaWebhookDetailed(
        { restID: "RESTH1", order_id: "ord_h5", status: 5 },
        trusted
      );
    } catch (err: any) {
      caught = err;
    }
    expect(caught).not.toBeNull();
    expect(isPetpoojaWebhookRetryableError(caught)).toBe(true);
    expect(caught).toMatchObject({ code: "PETPOOJA_LOOKUP_UNAVAILABLE", httpStatus: 503 });
    expect(savedDocs["orders/ord_h5"].petpoojaKitchenStatus).toBeUndefined();
    expect(parkKeys()).toEqual([]);
  });

  it("transient POS-id read fault throws a typed 503 instead of parking as not-found", async () => {
    seedInProgress("ord_h6", { petpoojaOrderId: "POS-H6" });
    failures.set("query:orders", unavailable());
    let caught: any = null;
    try {
      await handlePetpoojaWebhookDetailed(
        { restID: "RESTH1", orderID: "POS-H6", status: 5 },
        trusted
      );
    } catch (err: any) {
      caught = err;
    }
    expect(caught).not.toBeNull();
    expect(isPetpoojaWebhookRetryableError(caught)).toBe(true);
    expect(caught).toMatchObject({ code: "PETPOOJA_LOOKUP_UNAVAILABLE", httpStatus: 503 });
    expect(savedDocs["orders/ord_h6"].petpoojaKitchenStatus).toBeUndefined();
  });

  it("definitive POS no-match still parks (200-path), never throws", async () => {
    seedBranch();
    const res = await handlePetpoojaWebhookDetailed(
      { restID: "RESTH1", orderID: "POS-NONE", status: 5 },
      trusted
    );
    expect(res.outcome).toBe("parked");
    expect(res.callbackOrderId).toBe("POS-NONE");
    expect(parkKeys()).toEqual(["unmatched_petpooja_orders/upo_POS-NONE"]);
  });
});

describe("Petpooja order webhook — park write failures (#18)", () => {
  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    failures.clear();
  });

  it("throws retryable 503 and captures a snapshot outside the failed write", async () => {
    seedBranch();
    failures.set("set:unmatched_petpooja_orders", unavailable());
    let caught: any = null;
    try {
      await handlePetpoojaWebhookDetailed(
        { restID: "RESTH1", order_id: "ord_parkfail", status: 5 },
        trusted
      );
    } catch (err: any) {
      caught = err;
    }
    expect(caught).not.toBeNull();
    expect(isPetpoojaWebhookRetryableError(caught)).toBe(true);
    expect(caught).toMatchObject({ code: "PETPOOJA_PARK_FAILED", httpStatus: 503 });
    const snapshots = Object.keys(savedDocs).filter((p) =>
      p.startsWith("dev_error_snapshots/")
    );
    expect(snapshots.length).toBeGreaterThan(0);
    const messages = snapshots.map((p) => String(savedDocs[p]?.message || ""));
    expect(messages.some((m) => m.includes("park write failed"))).toBe(true);
  });
});

describe("POS-originated cancel retirement (#18)", () => {
  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    failures.clear();
  });

  it("retires a pending outbound cancel intent in the same applied POS cancel", async () => {
    seedInProgress("ord_h7", {
      petpoojaCancelStatus: "pending",
      petpoojaCancelClaimedAt: Date.now(),
    });
    const res = await handlePetpoojaWebhookDetailed(
      { restID: "RESTH1", order_id: "ord_h7", status: -1, cancel_reason: "86ed at POS" },
      trusted
    );
    expect(res.outcome).toBe("applied");
    const order = savedDocs["orders/ord_h7"];
    expect(order.status).toMatchObject({ code: "CANCELLED" });
    expect(order.petpoojaCancelStatus).toBe("pos_originated");
    expect(String(order.petpoojaCancelSkippedReason)).toContain("POS");
    expect(order.petpoojaCancelClaimedAt).toBeNull();
  });
});

describe("branchSecrets legacy-outcome fix (#18 review #2)", () => {
  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    failures.clear();
  });

  it("legacy fallback success is ok:true even when the canonical read failed", async () => {
    failures.set("get:branch_secrets/b_leg", unavailable());
    savedDocs["branches/b_leg"] = { petpoojaStoreId: "RESTLEG" };
    const outcome = await loadBranchSecretsOutcome("b_leg");
    expect(outcome).toMatchObject({
      ok: true,
      source: "branches_legacy",
      secrets: { petpoojaStoreId: "RESTLEG" },
    });
  });

  it("canonical failure with no legacy binding stays ok:false (answer unknown)", async () => {
    failures.set("get:branch_secrets/b_none", unavailable());
    const outcome = await loadBranchSecretsOutcome("b_none");
    expect(outcome).toMatchObject({ ok: false, reason: "read_failed" });
  });
});

describe("unmatched orders drainer helper (#18)", () => {
  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    failures.clear();
  });

  it("lists bounded review rows", async () => {
    savedDocs["unmatched_petpooja_orders/upo_a"] = { orderId: "a", status: "needs_review" };
    savedDocs["unmatched_petpooja_orders/upo_b"] = { orderId: "b", status: "needs_review" };
    const rows = await listUnmatchedPetpoojaOrders(10);
    expect(rows.map((r) => r.id).sort()).toEqual(["upo_a", "upo_b"]);
    expect(rows[0].data.status).toBe("needs_review");
  });
});
