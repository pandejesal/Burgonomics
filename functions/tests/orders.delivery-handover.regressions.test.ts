/**
 * Regression tests for two delivery-handover defects:
 *  1. cashCollectedPatch stamped paid/receipt/month evidence for unreadable
 *     `cashDuePaise` values (null -> 0, NaN, fractional, numeric strings)
 *     and stamped the receipt with a second clock read instead of the
 *     completion instant the settlement month moves to.
 *  2. The admins-registry fallback in verifyDeliveryOtp trusted a registry
 *     `isBrandAdmin` boolean (branch_staff -> global override), fell back to
 *     stale token branchIds when the registry row had no scope, and ignored
 *     an explicitly suspended (`active: false`) registry row.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  type Data = Record<string, unknown>;
  const docs = new Map<string, { data: Data; version: number }>();
  const writes: Array<{ path: string; data: Data }> = [];
  const copy = (data: Data) => structuredClone(data);
  const write = (path: string, data: Data, merge = true) => {
    const previous = docs.get(path);
    docs.set(path, {
      data: merge ? { ...previous?.data, ...copy(data) } : copy(data),
      version: (previous?.version ?? 0) + 1,
    });
    writes.push({ path, data: copy(data) });
  };
  const ref = (path: string) => ({
    id: path.split("/").at(-1)!,
    path,
    get: async () => {
      const data = docs.has(path) ? copy(docs.get(path)!.data) : undefined;
      return { exists: data !== undefined, id: path.split("/").at(-1)!, data: () => data, ref: ref(path) };
    },
    set: async (data: Data, options?: { merge?: boolean }) => write(path, data, options?.merge),
  });
  type Ref = ReturnType<typeof ref>;
  type Transaction = {
    get: (reference: Ref) => ReturnType<Ref["get"]>;
    set: (reference: Ref, data: Data, options?: { merge?: boolean }) => void;
  };
  const runTransaction = async <T>(callback: (transaction: Transaction) => Promise<T>): Promise<T> => {
    for (let attempt = 0; attempt < 12; attempt++) {
      const reads = new Map<string, number>();
      const pending: Array<{ reference: Ref; data: Data; merge?: boolean }> = [];
      const result = await callback({
        get: async (reference) => {
          if (pending.length) throw new Error("READ_AFTER_WRITE");
          reads.set(reference.path, docs.get(reference.path)?.version ?? -1);
          return reference.get();
        },
        set: (reference, data, options) => { pending.push({ reference, data, merge: options?.merge }); },
      });
      if ([...reads].some(([path, version]) => (docs.get(path)?.version ?? -1) !== version)) continue;
      for (const pendingWrite of pending) write(pendingWrite.reference.path, pendingWrite.data, pendingWrite.merge);
      return result;
    }
    throw new Error("Hermetic transaction retries exhausted");
  };
  const emptyQuery = {
    where: () => emptyQuery, limit: () => emptyQuery, orderBy: () => emptyQuery,
    get: async () => ({ empty: true, docs: [] }),
  };
  const db = {
    collection: (name: string) => ({ ...emptyQuery, doc: (id: string) => ref(`${name}/${id}`) }),
    runTransaction,
  };
  return {
    db, docs, writes, write,
    reset: () => { docs.clear(); writes.length = 0; },
  };
});

vi.mock("../src/core/firebase", () => ({ db: h.db, auth: {}, messaging: {} }));
vi.mock("firebase-admin", () => {
  const firestore = Object.assign(vi.fn(() => h.db), {
    FieldValue: {
      serverTimestamp: () => "HERMETIC_TIMESTAMP",
      increment: (value: number) => value,
      arrayUnion: (...values: unknown[]) => values,
      delete: () => "HERMETIC_DELETE",
    },
  });
  const admin = {
    firestore, auth: vi.fn(() => ({})), messaging: vi.fn(() => ({})),
    appCheck: vi.fn(() => ({})), apps: [{ name: "test" }], initializeApp: vi.fn(),
  };
  return { ...admin, default: admin };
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
vi.mock("../src/core/errors", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/core/errors")>()),
  captureErrorSnapshot: vi.fn(async () => "hermetic_error_snapshot"),
}));

import { mintDeliveryOtp, deriveDeliveryOtp } from "../src/modules/orders/deliveryOtp";
import { cashCollectedPatch, verifyDeliveryOtp } from "../src/modules/orders/deliveryHandover.service";

const ORDER_ID = "canonical_delivery_order";
const COMPLETED_AT = Date.UTC(2027, 0, 15, 10, 30, 0);

function seed(overrides: Record<string, unknown> = {}) {
  const minted = mintDeliveryOtp({ orderType: "delivery" }, ORDER_ID)!;
  h.write(`orders/${ORDER_ID}`, {
    customerId: "customer_a", userId: "customer_a", branchId: "branch_a", orderType: "delivery",
    paymentChannel: "razorpay", paymentStatus: "completed",
    payment: { status: "completed", capturedAmountPaise: 15900, razorpayPaymentId: "pay_hermetic" },
    status: { code: "OUT_FOR_DELIVERY", kind: "in_progress", terminal: false }, deliveryStatus: "dispatched",
    deliveryOtpHash: minted.deliveryOtpHash, deliveryOtpVersion: minted.deliveryOtpVersion,
    ...overrides,
  }, false);
  h.writes.length = 0;
  return deriveDeliveryOtp(ORDER_ID);
}

beforeEach(() => {
  vi.stubEnv("OTP_HMAC_SECRET", "hermetic_delivery_handover_secret");
  vi.clearAllMocks();
  h.reset();
});
afterEach(() => { vi.unstubAllEnvs(); });

describe("cashCollectedPatch amount gate", () => {
  it("stamps a server safe-integer due, bound to the completion instant", () => {
    const patch = cashCollectedPatch({ cashDuePaise: 10900, payment: { method: "cod", status: "pending" } }, COMPLETED_AT);
    expect(patch.cashCollectedPaise).toBe(10900);
    expect(patch.paymentStatus).toBe("paid");
    expect(patch.cashCollectedAtMs).toBe(COMPLETED_AT);
    expect(patch.settlementEffectiveAtMs).toBe(COMPLETED_AT);
    expect(patch.cashCompletedAtMs).toBe(COMPLETED_AT);
    expect(patch.receiptEvidence).toEqual({ kind: "cash", paise: 10900, stampedAtMs: COMPLETED_AT, by: "server" });
  });

  it("still stamps a real zero-due bill", () => {
    const patch = cashCollectedPatch({ cashDuePaise: 0 }, COMPLETED_AT);
    expect(patch.cashCollectedPaise).toBe(0);
    expect(patch.receiptEvidence).toMatchObject({ kind: "cash", paise: 0, stampedAtMs: COMPLETED_AT });
  });

  it.each([undefined, null, -5, 10.5, "10900", NaN])(
    "refuses to stamp due=%s (no paid/receipt/month evidence)",
    (due) => {
      expect(cashCollectedPatch({ cashDuePaise: due }, COMPLETED_AT)).toEqual({});
    },
  );
});

describe("admins-registry fallback scope", () => {
  it("admits a registry-scoped branch_staff with no token role (sanity)", async () => {
    const code = seed();
    h.write("admins/staff_registry", { role: "branch_staff", branchIds: ["branch_a"] }, false);
    h.writes.length = 0;
    expect((await verifyDeliveryOtp({ orderId: ORDER_ID, otp: code, caller: { uid: "staff_registry" } })).success).toBe(true);
  });

  it("refuses an explicitly suspended registry row even with correct scope", async () => {
    const code = seed();
    h.write("admins/staff_suspended", { role: "branch_staff", branchIds: ["branch_a"], active: false }, false);
    h.writes.length = 0;
    await expect(verifyDeliveryOtp({ orderId: ORDER_ID, otp: code, caller: { uid: "staff_suspended" } }))
      .rejects.toMatchObject({ code: "FORBIDDEN", statusCode: 403 });
    expect(h.writes).toEqual([]);
    expect(h.docs.get(`orders/${ORDER_ID}`)?.data.deliveryOtpHash).toBeTruthy();
  });

  it("ignores a registry isBrandAdmin boolean on a branch_staff row (no global override)", async () => {
    const code = seed();
    h.write("admins/staff_sneaky", { role: "branch_staff", branchIds: ["branch_other"], isBrandAdmin: true }, false);
    h.writes.length = 0;
    await expect(verifyDeliveryOtp({ orderId: ORDER_ID, otp: code, caller: { uid: "staff_sneaky" } }))
      .rejects.toThrow(/outside your assigned branches/);
    expect(h.writes).toEqual([]);
    expect(h.docs.get(`orders/${ORDER_ID}`)?.data.deliveryOtpHash).toBeTruthy();
  });

  it("does not fall back to stale token branchIds when the registry row has no scope", async () => {
    const code = seed();
    h.write("admins/staff_token_scope", { role: "branch_staff" }, false);
    h.writes.length = 0;
    await expect(verifyDeliveryOtp({
      orderId: ORDER_ID, otp: code, caller: { uid: "staff_token_scope", role: "customer", branchIds: ["branch_a"] },
    })).rejects.toThrow(/outside your assigned branches/);
    expect(h.writes).toEqual([]);
    expect(h.docs.get(`orders/${ORDER_ID}`)?.data.deliveryOtpHash).toBeTruthy();
  });
});
