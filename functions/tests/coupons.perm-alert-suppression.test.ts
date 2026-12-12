import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  const docs = new Map<string, any>();
  const failReads = new Map<string, any>();
  const failWrites = new Map<string, any>();
  const copy = (v: any) => (v === undefined ? undefined : structuredClone(v));
  const apply = (path: string, data: any, merge?: boolean) => {
    if (failWrites.has(path)) throw failWrites.get(path);
    const next: any = merge ? { ...(docs.get(path) ?? {}), ...copy(data) } : copy(data);
    docs.set(path, next);
  };
  const ref = (collection: string, id: string) => {
    const path = `${collection}/${id}`;
    return {
      id,
      path,
      get: async () => {
        if (failReads.has(path)) throw failReads.get(path);
        return { exists: docs.has(path), id, data: () => copy(docs.get(path)) };
      },
      set: async (data: any, o?: { merge?: boolean }) => apply(path, data, o?.merge),
      update: async (data: any) => apply(path, data, true),
    };
  };
  const query = (name: string) => {
    const q: any = {
      value: undefined as any,
      after: "",
      where(_f: string, _o: string, v: any) {
        q.value = v;
        return q;
      },
      orderBy() {
        return q;
      },
      startAfter(a: string) {
        q.after = a;
        return q;
      },
      limit(n: number) {
        return {
          get: async () => ({
            docs: [...docs.entries()]
              .filter(([p, d]) => p.startsWith(`${name}/`) && (q.value === undefined || d?.status === q.value))
              .filter(([p]) => p.slice(name.length + 1) > q.after)
              .sort(([a], [b]) => a.localeCompare(b))
              .slice(0, n)
              .map(([p, d]) => ({ id: p.slice(name.length + 1), data: () => copy(d) })),
          }),
        };
      },
    };
    return q;
  };
  const db: any = {
    collection: (name: string) => ({
      doc: (id: string) => ref(name, id),
      where: (f: string, o: string, v: any) => query(name).where(f, o, v),
    }),
    runTransaction: async (cb: any) => {
      const pending: Array<() => void> = [];
      const tx = {
        get: async (r: any) => r.get(),
        set: (r: any, d: any, o?: any) => pending.push(() => apply(r.path, d, o?.merge)),
        update: (r: any, d: any) => pending.push(() => apply(r.path, d, true)),
      };
      const out = await cb(tx);
      for (const w of pending) w();
      return out;
    },
  };
  return { docs, failReads, failWrites, db };
});

vi.mock("../src/core/firebase", () => ({ db: h.db }));

vi.mock("firebase-admin", () => {
  const firestore: any = vi.fn(() => h.db);
  firestore.FieldValue = {
    serverTimestamp: () => "TS",
    delete: () => "__DEL__",
    increment: (n: number) => n,
  };
  return {
    default: {
      firestore: vi.fn(() => h.db),
      auth: vi.fn(() => ({})),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore,
    auth: vi.fn(() => ({})),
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

import { config } from "../src/config/env";
import { drainCouponObligations } from "../src/modules/coupons/couponObligationWorker";

const NOW = Date.UTC(2026, 10, 24);

describe("MEDIUM 3: permanent coupon commit alert dispatch suppression via real captureErrorSnapshot", () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls: number;
  let savedAlerts: any;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeAll(() => {
    globalThis.fetch = vi.fn(async () => new Response("ok", { status: 200 })) as any;
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  beforeEach(() => {
    h.docs.clear();
    h.failReads.clear();
    h.failWrites.clear();
    fetchCalls = 0;
    vi.mocked(globalThis.fetch).mockImplementation(async () => {
      fetchCalls += 1;
      return new Response("ok", { status: 200 });
    });
    savedAlerts = { ...config.alerts };
    config.alerts.slackWebhookUrl = "https://hooks.slack.test/services/T00/B00/COUPON";
    config.alerts.discordWebhookUrl = "";
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    config.alerts.slackWebhookUrl = savedAlerts.slackWebhookUrl;
    config.alerts.discordWebhookUrl = savedAlerts.discordWebhookUrl;
    errorSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it("forces both coupon_redemptions and coupon_conflicts reads to fail for two ticks -> writes deterministic snapshotId and dispatches ONE alert total", async () => {
    const gateway = "rzp_real_perm_alert";
    h.docs.set("coupon_obligations/ord_real_perm_1", {
      orderId: "ord_real_perm_1",
      gatewayOrderId: gateway,
      slotId: "ord_real_perm_1",
      version: 1,
      code: "SAVE20",
      customerId: "cust_1",
      status: "pending",
      createdAtMs: NOW - 60_000,
    });
    h.docs.set("orders/ord_real_perm_1", {
      paymentChannel: "razorpay",
      paymentStatus: "completed",
      payment: { status: "completed", razorpayOrderId: gateway },
      status: { code: "CONFIRMED" },
    });
    h.failReads.set(
      "coupon_redemptions/ord_real_perm_1",
      Object.assign(new Error("PERMISSION_DENIED"), { code: 7 })
    );
    h.failReads.set(
      "coupon_conflicts/ord_real_perm_1",
      Object.assign(new Error("UNAVAILABLE"), { code: 14 })
    );
    h.failWrites.set(
      "coupon_obligations/ord_real_perm_1",
      Object.assign(new Error("PERMISSION_DENIED"), { code: 7 })
    );

    await drainCouponObligations(10, { nowMs: NOW });
    expect(h.docs.get("dev_error_snapshots/err_coupon_commit_perm_ord_real_perm_1")).toMatchObject({
      id: "err_coupon_commit_perm_ord_real_perm_1",
      orderId: "ord_real_perm_1",
      severity: "high",
    });

    // Tick 2 within 10m TTL: snapshot doc still written deterministically, alert dispatch skipped.
    h.docs.delete("dev_error_snapshots/err_coupon_commit_perm_ord_real_perm_1");
    await drainCouponObligations(10, { nowMs: NOW + 60_000 });
    expect(h.docs.get("dev_error_snapshots/err_coupon_commit_perm_ord_real_perm_1")).toMatchObject({
      id: "err_coupon_commit_perm_ord_real_perm_1",
      orderId: "ord_real_perm_1",
      severity: "high",
    });
    expect(fetchCalls).toBe(1);
  });
});

describe("HIGH+MEDIUM: release-failure alert suppression via real captureErrorSnapshot", () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls: number;
  let savedAlerts: any;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeAll(() => {
    globalThis.fetch = vi.fn(async () => new Response("ok", { status: 200 })) as any;
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  beforeEach(() => {
    h.docs.clear();
    h.failReads.clear();
    h.failWrites.clear();
    fetchCalls = 0;
    vi.mocked(globalThis.fetch).mockImplementation(async () => {
      fetchCalls += 1;
      return new Response("ok", { status: 200 });
    });
    savedAlerts = { ...config.alerts };
    config.alerts.slackWebhookUrl = "https://hooks.slack.test/services/T00/B00/COUPON_REL";
    config.alerts.discordWebhookUrl = "";
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    config.alerts.slackWebhookUrl = savedAlerts.slackWebhookUrl;
    config.alerts.discordWebhookUrl = savedAlerts.discordWebhookUrl;
    errorSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it("(a,b,c) first release failure alerts once, suppresses within TTL even when coupon_conflicts read fails, and re-alerts once after TTL", async () => {
    h.docs.set("coupon_obligations/ord_real_rel_perm_1", {
      orderId: "ord_real_rel_perm_1",
      code: "SAVE20",
      customerId: "cust_1",
      status: "pending",
      createdAtMs: NOW - 60_000,
    });
    h.docs.set("orders/ord_real_rel_perm_1", {
      paymentStatus: "cancelled",
      status: { code: "CANCELLED" },
    });
    h.failReads.set(
      "coupon_redemptions/ord_real_rel_perm_1",
      Object.assign(new Error("FAILED_PRECONDITION"), { code: 9 })
    );
    h.failReads.set(
      "coupon_conflicts/ord_real_rel_perm_1",
      Object.assign(new Error("UNAVAILABLE"), { code: 14 })
    );

    // (c) First tick with no prior state -> dispatches ONE alert.
    const tick1 = await drainCouponObligations(10, { nowMs: NOW });
    expect(tick1.left).toBe(1);
    expect(tick1.flagged).toBe(0);
    expect(h.docs.get("coupon_obligations/ord_real_rel_perm_1").status).toBe("pending");
    expect(fetchCalls).toBe(1);

    // (a) Second tick inside 10m TTL while BOTH release and coupon_conflicts read fail -> STILL ONE alert total.
    const tick2 = await drainCouponObligations(10, { nowMs: NOW + 60_000 });
    expect(tick2.left).toBe(1);
    expect(tick2.flagged).toBe(0);
    expect(h.docs.get("coupon_obligations/ord_real_rel_perm_1").status).toBe("pending");
    expect(fetchCalls).toBe(1);

    // (b) Advance clock past 10m TTL -> dispatches ONE new alert on next tick, then suppresses again within new window.
    // The shared alert dedupe reads wall-clock Date.now(); move it with the
    // worker's injected clock so the TTL boundary is actually crossed.
    const clock = vi.spyOn(Date, "now").mockReturnValue(NOW + 10 * 60 * 1000 + 1);
    const tick3 = await drainCouponObligations(10, { nowMs: NOW + 10 * 60 * 1000 + 1 });
    clock.mockRestore();
    expect(tick3.left).toBe(1);
    expect(h.docs.get("coupon_obligations/ord_real_rel_perm_1").status).toBe("pending");
    expect(fetchCalls).toBe(2);

    const tick4 = await drainCouponObligations(10, { nowMs: NOW + 10 * 60 * 1000 + 30_000 });
    expect(tick4.left).toBe(1);
    expect(fetchCalls).toBe(2);
  });

  it("suppresses via persisted releaseAlertedAtMs within TTL even on cold in-memory map, then re-alerts and advances timestamp past TTL", async () => {
    h.docs.set("coupon_obligations/ord_real_rel_persisted_1", {
      orderId: "ord_real_rel_persisted_1",
      code: "SAVE20",
      customerId: "cust_1",
      status: "pending",
      createdAtMs: NOW - 120_000,
    });
    h.docs.set("coupon_conflicts/ord_real_rel_persisted_1", {
      orderId: "ord_real_rel_persisted_1",
      reason: "obligation_release_failed",
      code: "SAVE20",
      customerId: "cust_1",
      releaseAlertedAtMs: NOW - 60_000,
    });
    h.docs.set("orders/ord_real_rel_persisted_1", {
      paymentStatus: "cancelled",
      status: { code: "CANCELLED" },
    });
    h.failReads.set(
      "coupon_redemptions/ord_real_rel_persisted_1",
      Object.assign(new Error("FAILED_PRECONDITION"), { code: 9 })
    );

    // Inside TTL relative to persisted releaseAlertedAtMs -> suppressed (0 dispatches), timestamp not slid forward.
    const tickInside = await drainCouponObligations(10, { nowMs: NOW });
    expect(tickInside.left).toBe(1);
    expect(fetchCalls).toBe(0);
    expect(h.docs.get("coupon_conflicts/ord_real_rel_persisted_1")?.releaseAlertedAtMs).toBe(
      NOW - 60_000
    );

    // Past TTL relative to persisted releaseAlertedAtMs -> dispatches 1 alert and advances releaseAlertedAtMs.
    const pastTtlMs = NOW - 60_000 + 10 * 60 * 1000 + 1;
    const tickPast = await drainCouponObligations(10, { nowMs: pastTtlMs });
    expect(tickPast.left).toBe(1);
    expect(fetchCalls).toBe(1);
    expect(h.docs.get("coupon_conflicts/ord_real_rel_persisted_1")?.releaseAlertedAtMs).toBe(
      pastTtlMs
    );
  });
});
