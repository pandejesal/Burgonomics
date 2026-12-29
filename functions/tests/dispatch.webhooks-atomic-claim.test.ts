import { beforeEach, describe, expect, it, vi } from "vitest";
import * as crypto from "crypto";

/**
 * Atomic dedup / lease-claim regression pins for dispatch.webhooks.ts.
 *
 * The fake Firestore models optimistic-concurrency transactions:
 *  - `tx.get` records per-path read versions; `tx.set` stages writes.
 *  - On commit (synchronous, no interleaved awaits) all read versions must still
 *    match; conflicting concurrent transactions retry from fresh state.
 *  - A throwing transaction callback discards staged writes (order failure does
 *    not half-write the order), and touches ONLY disjoint doc paths concurrently
 *    (so an order-tx gate never blocks a `dispatch_webhook_events` claim).
 *
 * Only `tx.get` and `tx.set(..., { merge: true })` are exercised by the source.
 */

const h = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const versions: Record<string, number> = {};
  let orderWriteCount = 0;
  let snapshotCaptureOnOrderRef = 0;

  const control = {
    failNextOrderTx: false,
    orderTxGate: null as Promise<void> | null,
    markProcessedFailuresRemaining: 0,
  };

  const getVersion = (path: string) => versions[path] || 0;

  const applySet = (path: string, data: any, opts?: any) => {
    if (opts?.merge) {
      savedDocs[path] = { ...(savedDocs[path] || {}), ...data };
    } else {
      savedDocs[path] = { ...data };
    }
    versions[path] = getVersion(path) + 1;
    if (path.startsWith("orders/")) orderWriteCount++;
  };

  const makeRef = (path: string, id: string): any => {
    const ref: any = {
      id,
      path,
      get: vi.fn(async () => makeSnap(ref)),
      set: vi.fn(async (data: any, opts?: any) => {
        if (
          path.startsWith("dispatch_webhook_events/") &&
          data?.status === "processed" &&
          control.markProcessedFailuresRemaining > 0
        ) {
          control.markProcessedFailuresRemaining--;
          throw new Error("simulated markProcessed write failure");
        }
        applySet(path, data, opts);
      }),
    };
    return ref;
  };

  const makeSnap = (ref: any): any => {
    const path = ref.path;
    const rec = savedDocs[path] ? { ...savedDocs[path] } : undefined;
    return {
      id: ref.id,
      exists: rec !== undefined,
      data: () => rec,
      ref,
    };
  };

  const runTransaction = vi.fn(async (fn: (tx: any) => Promise<any>) => {
    for (let attempt = 0; attempt < 25; attempt++) {
      const readVersions = new Map<string, number>();
      const staged: Array<{ path: string; data: any; opts: any }> = [];
      const tx = {
        get: async (ref: any) => {
          const path = ref.path as string;
          if (path.startsWith("orders/")) {
            if (control.failNextOrderTx) {
              control.failNextOrderTx = false;
              throw new Error("simulated order transaction failure");
            }
            snapshotCaptureOnOrderRef++;
            if (control.orderTxGate) {
              await control.orderTxGate;
            }
          }
          readVersions.set(path, getVersion(path));
          return makeSnap(ref);
        },
        set: (ref: any, data: any, opts?: any) => {
          staged.push({ path: ref.path, data, opts });
        },
      };

      const result = await fn(tx);

      // Synchronous commit section: check + apply without yielding.
      let conflict = false;
      for (const [p, v] of readVersions) {
        if (getVersion(p) !== v) {
          conflict = true;
          break;
        }
      }
      if (conflict) {
        await new Promise((r) => setTimeout(r, 1));
        continue;
      }
      for (const w of staged) applySet(w.path, w.data, w.opts);
      return result;
    }
    throw new Error("transaction retry budget exhausted");
  });

  const db: any = {
    collection: (col: string) => ({
      doc: (id: string) => makeRef(`${col}/${id}`, id),
      where: () => ({ limit: () => ({ get: async () => ({ empty: true, docs: [] }) }) }),
    }),
    runTransaction,
  };

  return {
    savedDocs,
    db,
    control,
    orderWriteCount: () => orderWriteCount,
    orderTxReads: () => snapshotCaptureOnOrderRef,
    reset: () => {
      for (const k of Object.keys(savedDocs)) delete savedDocs[k];
      for (const k of Object.keys(versions)) delete versions[k];
      orderWriteCount = 0;
      snapshotCaptureOnOrderRef = 0;
      control.failNextOrderTx = false;
      control.orderTxGate = null;
      control.markProcessedFailuresRemaining = 0;
      runTransaction.mockClear();
    },
  };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (v: unknown) => [v],
  };
  const firestoreFn: any = vi.fn(() => h.db);
  firestoreFn.FieldValue = FieldValue;
  const base = {
    firestore: firestoreFn,
    auth: vi.fn(() => ({})),
    messaging: vi.fn(() => ({})),
    initializeApp: vi.fn(),
    apps: [{ name: "mock" }],
  };
  return { default: base, ...base };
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
  const actual = await importOriginal<typeof import("../src/core/errors")>();
  return { ...actual, captureErrorSnapshot: vi.fn(async () => "err_snapshot_claim") };
});
vi.mock("../src/modules/notifications/fcm.service", () => ({
  dispatchFCM: vi.fn(async () => true),
}));

import { handleDispatchWebhook } from "../src/modules/dispatch/dispatch.webhooks";
import { computeHmacSha256 } from "../src/core/security";
import { dispatchFCM } from "../src/modules/notifications/fcm.service";
import { captureErrorSnapshot } from "../src/core/errors";
import { config } from "../src/config/env";

const SECRET = "test_borzo_atomic_claim_secret";
const fcmSpy = vi.mocked(dispatchFCM);
const snapshotSpy = vi.mocked(captureErrorSnapshot);

const sig = (raw: string) => computeHmacSha256(raw, SECRET);
const borzoCall = (payload: any) => {
  const raw = JSON.stringify(payload);
  return handleDispatchWebhook("borzo", raw, sig(raw), payload);
};

function canonicalJson(raw: string): string {
  const walk = (v: any): any => {
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") {
      const out: Record<string, any> = {};
      for (const k of Object.keys(v).sort()) out[k] = walk(v[k]);
      return out;
    }
    return v;
  };
  try {
    return JSON.stringify(walk(JSON.parse(raw)));
  } catch {
    return raw;
  }
}

function parkDocPath(rawEvent: string, providerOrderId: string, rawBody: string): string {
  const hash = crypto.createHash("sha256").update(canonicalJson(rawBody)).digest("hex").slice(0, 12);
  return `dispatch_webhook_events/dwe_borzo_${rawEvent}_${providerOrderId}_${hash}`;
}

function seedBoundOrder(orderId: string, providerOrderId: string) {
  h.savedDocs[`orders/${orderId}`] = {
    branchId: "branch_1",
    status: "ready",
    deliveryStatus: "in_transit",
    dispatchProvider: "borzo",
    dispatchOrderId: providerOrderId,
  };
  h.savedDocs[`dispatch_order_map/${providerOrderId}`] = { orderId, provider: "borzo" };
}

beforeEach(() => {
  h.reset();
  fcmSpy.mockClear();
  snapshotSpy.mockClear();
  config.borzo.webhookSecret = SECRET;
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("dispatch.webhooks atomic claim with bounded lease", () => {
  it("dedups concurrent redeliveries of the same valid callback: order written once, FCM sent at most once", async () => {
    seedBoundOrder("ord_atomic_1", "BZ-ATOMIC-1");
    const payload = {
      event: "RIDER_CANCELLED",
      order_id: "BZ-ATOMIC-1",
      reason: "Rider too busy",
      timestamp: Date.now(),
    };

    const results = await Promise.all([
      borzoCall(payload),
      borzoCall(payload),
      borzoCall(payload),
      borzoCall(payload),
    ]);
    expect(results).toHaveLength(4);

    expect(h.savedDocs["orders/ord_atomic_1"].deliveryStatus).toBe("rider_cancelled");
    expect(h.orderWriteCount()).toBe(1);
    expect(fcmSpy).toHaveBeenCalledTimes(1);
    expect(fcmSpy.mock.calls[0][0]).toMatchObject({ topic: "branch_branch_1_orders" });

    // A later sequential redelivery also stays deduped once `processed`.
    await borzoCall(payload);
    expect(fcmSpy).toHaveBeenCalledTimes(1);
    expect(h.orderWriteCount()).toBe(1);
  });

  it("a concurrent duplicate arriving DURING the order transaction is acked as in-flight with no side effects", async () => {
    seedBoundOrder("ord_inflight", "BZ-INFLIGHT-1");
    let releaseGate!: () => void;
    h.control.orderTxGate = new Promise<void>((r) => (releaseGate = r));

    const payload = {
      event: "RIDER_CANCELLED",
      order_id: "BZ-INFLIGHT-1",
      reason: "Rider too busy",
      timestamp: Date.now(),
    };

    const first = borzoCall(payload);
    // Wait until delivery #1 holds the claim and is parked inside its order tx.
    for (let i = 0; i < 200 && h.orderTxReads() === 0; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(h.orderTxReads()).toBeGreaterThan(0);

    // Delivery #2 arrives while #1 is still mid-flight: must ack 200 (resolve)
    // WITHOUT sending FCM or touching the order, and without throwing.
    await expect(borzoCall(payload)).resolves.toBeUndefined();
    expect(fcmSpy).not.toHaveBeenCalled();
    expect(h.orderWriteCount()).toBe(0);

    h.control.orderTxGate = null;
    releaseGate();
    await first;

    expect(h.savedDocs["orders/ord_inflight"].deliveryStatus).toBe("rider_cancelled");
    expect(fcmSpy).toHaveBeenCalledTimes(1);
    expect(h.orderWriteCount()).toBe(1);
  });

  it("an already `processed` event acks without order writes, FCM, or snapshots", async () => {
    seedBoundOrder("ord_preprocessed", "BZ-PREPROC-1");
    const payload = {
      event: "RIDER_CANCELLED",
      order_id: "BZ-PREPROC-1",
      reason: "Rider too busy",
      timestamp: Date.now(),
    };
    const raw = JSON.stringify(payload);
    h.savedDocs[parkDocPath("RIDER_CANCELLED", "BZ-PREPROC-1", raw)] = {
      status: "processed",
      orderId: "ord_preprocessed",
    };
    const before = { ...h.savedDocs["orders/ord_preprocessed"] };

    await expect(borzoCall(payload)).resolves.toBeUndefined();

    expect(h.savedDocs["orders/ord_preprocessed"]).toEqual(before);
    expect(h.orderWriteCount()).toBe(0);
    expect(fcmSpy).not.toHaveBeenCalled();
    expect(snapshotSpy).not.toHaveBeenCalled();
  });

  it("reclaims an EXPIRED processing lease (>5 min) and acks an UNEXPIRED lease without side effects", async () => {
    seedBoundOrder("ord_lease", "BZ-LEASE-1");
    const payload = {
      event: "RIDER_CANCELLED",
      order_id: "BZ-LEASE-1",
      reason: "Rider too busy",
      timestamp: Date.now(),
    };
    const path = parkDocPath("RIDER_CANCELLED", "BZ-LEASE-1", JSON.stringify(payload));

    // Fresh unexpired lease: another worker is actively handling it -> ack, no side effects.
    h.savedDocs[path] = {
      status: "processing",
      processingStartedAtMs: Date.now() - 30 * 1000,
    };
    await expect(borzoCall(payload)).resolves.toBeUndefined();
    expect(fcmSpy).not.toHaveBeenCalled();
    expect(h.orderWriteCount()).toBe(0);

    // Expired lease (crashed worker from 6 min ago): reclaim and apply.
    h.savedDocs[path] = {
      status: "processing",
      processingStartedAtMs: Date.now() - 6 * 60 * 1000,
    };
    await expect(borzoCall(payload)).resolves.toBeUndefined();
    expect(h.savedDocs["orders/ord_lease"].deliveryStatus).toBe("rider_cancelled");
    expect(fcmSpy).toHaveBeenCalledTimes(1);
    expect(h.savedDocs[path].status).toBe("processed");
  });

  it("releases the lease when the order transaction throws, so an immediate retry succeeds and pushes FCM once", async () => {
    seedBoundOrder("ord_retry", "BZ-RETRY-1");
    const payload = {
      event: "RIDER_CANCELLED",
      order_id: "BZ-RETRY-1",
      reason: "Rider too busy",
      timestamp: Date.now(),
    };
    const path = parkDocPath("RIDER_CANCELLED", "BZ-RETRY-1", JSON.stringify(payload));

    h.control.failNextOrderTx = true;
    await expect(borzoCall(payload)).rejects.toThrow("simulated order transaction failure");

    expect(fcmSpy).not.toHaveBeenCalled();
    expect(h.savedDocs["orders/ord_retry"].deliveryStatus).toBe("in_transit");
    expect(h.savedDocs[path]).toMatchObject({ status: "failed", processingStartedAtMs: 0 });

    // Immediate retry (no 5-minute lease wait) succeeds and alerts once.
    await expect(borzoCall(payload)).resolves.toBeUndefined();
    expect(h.savedDocs["orders/ord_retry"].deliveryStatus).toBe("rider_cancelled");
    expect(h.savedDocs[path].status).toBe("processed");
    expect(fcmSpy).toHaveBeenCalledTimes(1);
  });

  it("markProcessed retries a failed write once and never throws a 5XX after order commit (even if retry also fails)", async () => {
    seedBoundOrder("ord_mp1", "BZ-MP-1");
    const p1 = {
      event: "RIDER_CANCELLED",
      order_id: "BZ-MP-1",
      reason: "Rider too busy",
      timestamp: Date.now(),
    };
    h.control.markProcessedFailuresRemaining = 1; // first set fails, retry succeeds
    const errSpy = vi.spyOn(console, "error");
    await expect(borzoCall(p1)).resolves.toBeUndefined();
    expect(h.savedDocs["orders/ord_mp1"].deliveryStatus).toBe("rider_cancelled");
    expect(fcmSpy).toHaveBeenCalledTimes(1);
    const path1 = parkDocPath("RIDER_CANCELLED", "BZ-MP-1", JSON.stringify(p1));
    expect(h.savedDocs[path1].status).toBe("processed");
    // Later redelivery dedups instead of re-sending FCM.
    await borzoCall(p1);
    expect(fcmSpy).toHaveBeenCalledTimes(1);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining(path1.slice("dispatch_webhook_events/".length)), expect.anything());

    // Both attempts fail: still resolve (order already committed + FCM sent once).
    fcmSpy.mockClear();
    seedBoundOrder("ord_mp2", "BZ-MP-2");
    const p2 = { ...p1, order_id: "BZ-MP-2", timestamp: Date.now() + 1 };
    h.control.markProcessedFailuresRemaining = 2;
    await expect(borzoCall(p2)).resolves.toBeUndefined();
    expect(h.savedDocs["orders/ord_mp2"].deliveryStatus).toBe("rider_cancelled");
    expect(fcmSpy).toHaveBeenCalledTimes(1);
  });
});

describe("parkDispatchEvent atomic park + snapshot claim", () => {
  it("concurrent unknown-event deliveries park once and call captureErrorSnapshot once", async () => {
    seedBoundOrder("ord_park", "BZ-PARK-1");
    const payload = { event: "TELEPORTED", order_id: "BZ-PARK-1", timestamp: Date.now() };

    await Promise.all([borzoCall(payload), borzoCall(payload), borzoCall(payload)]);
    await borzoCall(payload); // sequential redelivery too

    expect(snapshotSpy).toHaveBeenCalledTimes(1);
    const parkRows = Object.keys(h.savedDocs).filter((k) =>
      k.startsWith("unmatched_dispatch_events/")
    );
    expect(parkRows).toHaveLength(1);
    const dedupKey = Object.keys(h.savedDocs).find((k) =>
      k.startsWith("dispatch_webhook_events/")
    );
    expect(h.savedDocs[dedupKey!]).toMatchObject({
      status: "parked",
      parkReason: "unknown_event",
    });
  });

  it("parked retry-requested redeliveries stay status 'parked' and never re-fire captureErrorSnapshot", async () => {
    seedBoundOrder("ord_nopark", "BZ-UNMAPPED-1"); // bound to different provider id
    const payload = { event: "DELIVERED", order_id: "BZ-NOMAP-1", timestamp: Date.now() };

    const settled = await Promise.allSettled([borzoCall(payload), borzoCall(payload)]);
    for (const r of settled) {
      if (r.status === "rejected") {
        expect((r.reason as any).code).toBe("DISPATCH_WEBHOOK_RETRY");
      }
    }
    await expect(borzoCall(payload)).rejects.toMatchObject({
      code: "DISPATCH_WEBHOOK_RETRY",
    });

    expect(snapshotSpy).toHaveBeenCalledTimes(1);
    const dedupKey = Object.keys(h.savedDocs).find((k) =>
      k.startsWith("dispatch_webhook_events/")
    );
    expect(h.savedDocs[dedupKey!]).toMatchObject({
      status: "parked",
      parkReason: "no_matching_order",
    });
    expect(fcmSpy).not.toHaveBeenCalled();
  });
});
