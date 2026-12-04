import { beforeEach, describe, expect, it, vi } from "vitest";
import { COUPON_OBLIGATION_HOLD_MS } from "../src/modules/coupons/couponAuthority";
import { drainCouponObligations, type GatewayCheck } from "../src/modules/coupons/couponObligationWorker";

/**
 * r5: a gateway-bound slot is held past the intent TTL until the worker proves
 * the Razorpay order is NON-CAPTURABLE. Deterministic interleaving: the provider
 * response is injected (no live calls), the clock is injected, and the release
 * is fenced on the verified binding.
 */
const h = vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  const docs = new Map<string, any>();
  const DEL = "__DEL__";
  const copy = (v: any) => (v === undefined ? undefined : structuredClone(v));
  const apply = (path: string, data: any, merge?: boolean) => {
    const next: any = merge ? { ...(docs.get(path) ?? {}), ...copy(data) } : copy(data);
    for (const [k, v] of Object.entries(next)) if (v === DEL) delete next[k];
    docs.set(path, next);
  };
  const ref = (collection: string, id: string) => ({
    id,
    path: `${collection}/${id}`,
    get: async () => ({ exists: docs.has(`${collection}/${id}`), id, data: () => copy(docs.get(`${collection}/${id}`)) }),
    set: async (data: any, o?: { merge?: boolean }) => apply(`${collection}/${id}`, data, o?.merge),
    create: async (data: any) => { if (docs.has(`${collection}/${id}`)) throw new Error("exists"); apply(`${collection}/${id}`, data, false); },
    update: async (data: any) => apply(`${collection}/${id}`, data, true),
  });
  const query = (name: string) => {
    const q: any = {
      value: undefined as any,
      after: "",
      where(_f: string, _o: string, v: any) { q.value = v; return q; },
      orderBy() { return q; },
      startAfter(a: string) { q.after = a; return q; },
      limit(n: number) {
        return { get: async () => ({ docs: [...docs.entries()]
          .filter(([p, d]) => p.startsWith(`${name}/`) && (q.value === undefined || d?.status === q.value))
          .filter(([p]) => p.slice(name.length + 1) > q.after)
          .sort(([a], [b]) => a.localeCompare(b)).slice(0, n)
          .map(([p, d]) => ({ id: p.slice(name.length + 1), data: () => copy(d) })) }) };
      },
    };
    return q;
  };
  const collection = (name: string) => ({
    doc: (id: string) => ref(name, id),
    where: (f: string, o: string, v: any) => query(name).where(f, o, v),
  });
  const db: any = {
    collection,
    runTransaction: async (cb: any) => {
      const pending: Array<() => void> = [];
      let wrote = false;
      const tx = {
        get: async (r: any) => { if (wrote) throw new Error("READ_AFTER_WRITE"); return r.get(); },
        set: (r: any, d: any, o?: any) => { wrote = true; pending.push(() => apply(r.path, d, o?.merge)); },
        create: (r: any, d: any) => { wrote = true; pending.push(() => apply(r.path, d, false)); },
        update: (r: any, d: any) => { wrote = true; pending.push(() => apply(r.path, d, true)); },
      };
      const out = await cb(tx);
      for (const w of pending) w();
      return out;
    },
  };
  return { docs, db, DEL };
});

vi.mock("../src/core/firebase", () => ({ db: h.db }));
vi.mock("firebase-admin", () => {
  const firestore: any = vi.fn(() => h.db);
  firestore.FieldValue = { serverTimestamp: () => "TS", delete: () => h.DEL, increment: (n: number) => n };
  return { default: { firestore: vi.fn(() => h.db), auth: vi.fn(() => ({})), initializeApp: vi.fn(), apps: [{ name: "mock" }] }, firestore, auth: vi.fn(() => ({})), initializeApp: vi.fn(), apps: [{ name: "mock" }] };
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

const NOW = Date.UTC(2026, 10, 23);
function seed(gateway = "rzp_abandoned") {
  const old = NOW - COUPON_OBLIGATION_HOLD_MS - 7_200_000;
  h.docs.set("coupons/R5", { code: "R5", committed: 0, reservations: {} });
  h.docs.set("coupon_customer_usage/R5__cust", { code: "R5", customerId: "cust", committed: 0, reservations: {} });
  h.docs.set("coupon_redemptions/ord", { code: "R5", orderId: "ord", customerId: "cust", status: "reserved", gatewayOrderId: gateway, version: 1, expiresAtMs: old + COUPON_OBLIGATION_HOLD_MS, paymentIntentId: "pi" });
  h.docs.set("coupon_obligations/ord", { orderId: "ord", gatewayOrderId: gateway, slotId: "ord", version: 1, code: "R5", customerId: "cust", status: "pending", createdAtMs: old });
  h.docs.set("coupon_gateway_bindings/" + gateway, { orderId: "ord", slotId: "ord", gatewayOrderId: gateway, version: 1, code: "R5", customerId: "cust" });
  h.docs.set("orders/ord", { paymentStatus: "pending", payment: { status: "pending" }, status: { code: "PLACED" } });
}

const verifier = (state: GatewayCheck["state"]): ((g: string) => Promise<GatewayCheck>) =>
  async (g) => ({ state, gatewayOrderId: g, checkedAtMs: NOW });

beforeEach(() => h.docs.clear());

describe("r5 post-TTL gateway verification", () => {
  it("releases an abandoned slot ONCE after a verified non-capturable gateway", async () => {
    seed();
    const v = verifier("non_capturable");
    const first = await drainCouponObligations(10, { nowMs: NOW, gatewayVerifier: v });
    expect(first.released).toBe(1);
    expect(h.docs.get("coupon_redemptions/ord").status).toBe("released");
    expect(h.docs.get("coupon_obligations/ord").status).toBe("released");
    const second = await drainCouponObligations(10, { nowMs: NOW, gatewayVerifier: v });
    expect(second.released).toBe(0);
  });

  it("does NOT release when a late authorised payment is found", async () => {
    seed();
    const result = await drainCouponObligations(10, { nowMs: NOW, gatewayVerifier: verifier("capturable") });
    expect(result.released).toBe(0);
    expect(result.left).toBe(1);
    expect(result.flagged).toBe(0);
    expect(h.docs.get("coupon_redemptions/ord").status).toBe("reserved");
    expect(h.docs.get("coupon_obligations/ord").status).toBe("pending");
  });

  it("keeps the hold retryable in left with conflict note when the provider errors", async () => {
    seed();
    const boom = async () => { throw new Error("provider 500"); };
    const result = await drainCouponObligations(10, { nowMs: NOW, gatewayVerifier: boom });
    expect(result.released).toBe(0);
    expect(result.left).toBe(1);
    expect(result.flagged).toBe(0);
    expect(h.docs.get("coupon_redemptions/ord").status).toBe("reserved");
  });

  it("holds without calling the provider before TTL plus the safety margin", async () => {
    seed();
    const spy = vi.fn(verifier("non_capturable"));
    const result = await drainCouponObligations(10, { nowMs: NOW - COUPON_OBLIGATION_HOLD_MS + 1_000, gatewayVerifier: spy });
    expect(spy).not.toHaveBeenCalled();
    expect(result.released).toBe(0);
  });
});

/**
 * A CONTRADICTION must leave the lane. The drainer used to count every refusal in
 * memory only (`result.flagged += 1`) and leave the obligation `pending`, so the
 * NEXT sweep retried exactly the same impossible row — for ever, with nothing but
 * a log line to show for it. Each case below is run twice: the second run must
 * find nothing left to retry.
 */
describe("obligation drainer: a contradiction becomes terminal evidence", () => {
  /** The order was captured on a gateway order the slot is not bound to. */
  const seedCapturedOnDifferentGateway = () => {
    seed("rzp_abandoned");
    h.docs.set("orders/ord", {
      paymentChannel: "razorpay",
      paymentStatus: "completed",
      payment: { status: "completed", razorpayOrderId: "rzp_other" },
      "payment.razorpayOrderId": "rzp_other",
      status: { code: "CONFIRMED" },
    });
  };

  it("flags a gateway drift instead of retrying the same mismatch every sweep", async () => {
    seedCapturedOnDifferentGateway();

    const first = await drainCouponObligations(10, { nowMs: NOW });
    expect(first.committed).toBe(0);
    expect(first.flagged).toBe(1);
    // Terminal for the lane, and the contradiction is readable by a human.
    expect(h.docs.get("coupon_obligations/ord").status).toBe("flagged");
    expect(h.docs.get("coupon_conflicts/ord")).toMatchObject({
      reason: "obligation_gateway_drift",
      state: "review",
      obligationGatewayOrderId: "rzp_abandoned",
      orderGatewayOrderId: "rzp_other",
    });
    // Usage was NOT invented: the slot is untouched.
    expect(h.docs.get("coupon_redemptions/ord").status).toBe("reserved");

    const second = await drainCouponObligations(10, { nowMs: NOW });
    expect(second.flagged).toBe(0);
    expect(second.committed).toBe(0);
  });

  it("flags a release whose fence has moved, instead of retrying the same generation", async () => {
    seed();
    // The binding generation moved on (a competing release / a re-reservation), so
    // `releaseExpiredGatewaySlot` refuses with the obligation's own version and no
    // retry of THIS row can ever succeed.
    h.docs.set("coupon_gateway_bindings/rzp_abandoned", {
      orderId: "ord", slotId: "ord", gatewayOrderId: "rzp_abandoned",
      version: 2, code: "R5", customerId: "cust",
    });

    const first = await drainCouponObligations(10, { nowMs: NOW, gatewayVerifier: verifier("non_capturable") });
    expect(first.released).toBe(0);
    expect(first.flagged).toBe(1);
    expect(h.docs.get("coupon_obligations/ord").status).toBe("flagged");
    expect(h.docs.get("coupon_conflicts/ord")).toMatchObject({
      reason: "obligation_release_mismatch",
      state: "review",
      slotId: "ord",
    });
    expect(h.docs.get("coupon_redemptions/ord").status).toBe("reserved");

    const second = await drainCouponObligations(10, { nowMs: NOW, gatewayVerifier: verifier("non_capturable") });
    expect(second.flagged).toBe(0);
  });

  it("flags a captured obligation whose coupon commit is refused, instead of throwing every sweep", async () => {
    seed();
    // The generation record is gone: the commit raises 409 COUPON_CAPTURE_BINDING.
    // Called RAW, that throw only reached the drainer's in-memory counter.
    h.docs.delete("coupon_gateway_bindings/rzp_abandoned");
    h.docs.set("orders/ord", {
      paymentChannel: "razorpay",
      paymentStatus: "completed",
      payment: { status: "completed", razorpayOrderId: "rzp_abandoned" },
      status: { code: "CONFIRMED" },
    });

    const first = await drainCouponObligations(10, { nowMs: NOW });
    expect(first.committed).toBe(0);
    expect(first.flagged).toBe(1);
    expect(h.docs.get("coupon_obligations/ord").status).toBe("flagged");
    expect(h.docs.get("coupon_conflicts/ord")).toMatchObject({
      reason: "coupon_commit_refused",
      state: "review",
    });
    expect(h.docs.get("coupon_stats/R5")?.committed ?? 0).toBe(0);

    const second = await drainCouponObligations(10, { nowMs: NOW });
    expect(second.flagged).toBe(0);
  });

  it("keeps a provider OUTAGE retryable but visible, so it is neither lost nor silent", async () => {
    seed();
    const boom = async () => { throw new Error("provider 500"); };
    await drainCouponObligations(10, { nowMs: NOW, gatewayVerifier: boom });
    // Incomplete evidence: a later tick can still release, so the hold stays...
    expect(h.docs.get("coupon_obligations/ord").status).toBe("pending");
    // ...but the fault is on record instead of living only in the return value.
    expect(h.docs.get("coupon_conflicts/ord")).toMatchObject({
      reason: "obligation_verifier_error",
      state: "review",
    });
  });
});
