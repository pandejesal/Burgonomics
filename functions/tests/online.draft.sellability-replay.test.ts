import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Regression tests for two online-draft defects:
 * 1. Sellability ignored the availability triplet siblings — a staff 86
 *    recorded as `inStock:true, isAvailable:false` (or `available:false`)
 *    was still sold.
 * 2. Replay fingerprint treated semantically-empty optionals as identity:
 *    `tipAmount:0` vs omitted, and coupon-code case, made the same attempt
 *    409 as IDEMPOTENCY_CONFLICT instead of replaying. Drafts fingerprinted
 *    by the pre-normalisation hash still replay in identical shape.
 */
const h = vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  const docs = new Map<string, any>();
  const copy = (value: any) => value === undefined ? undefined : structuredClone(value);
  const apply = (path: string, data: any, merge = false) =>
    docs.set(path, merge ? { ...(docs.get(path) ?? {}), ...copy(data) } : copy(data));
  const ref = (collection: string, id: string) => {
    const path = `${collection}/${id}`;
    return {
      id, path,
      get: async () => ({ exists: docs.has(path), id, data: () => copy(docs.get(path)) }),
      set: async (data: any, options?: { merge?: boolean }) => apply(path, data, options?.merge),
      create: async (data: any) => {
        if (docs.has(path)) throw new Error("already exists");
        apply(path, data);
      },
    };
  };
  const collection = (name: string) => ({
    doc: (id: string) => ({ ...ref(name, id), collection: (child: string) => collection(`${name}/${id}/${child}`) }),
  });
  let tail: Promise<unknown> = Promise.resolve();
  const db: any = {
    collection,
    runTransaction: (callback: (tx: any) => Promise<any>) => {
      const run = tail.then(async () => {
        const pending: Array<() => void> = [];
        let wrote = false;
        const result = await callback({
          get: async (reference: any) => {
            if (wrote) throw new Error("FIRESTORE_READ_AFTER_WRITE");
            return reference.get();
          },
          set: (reference: any, data: any, options?: { merge?: boolean }) => {
            wrote = true;
            pending.push(() => apply(reference.path, data, options?.merge));
          },
          create: (reference: any, data: any) => {
            wrote = true;
            pending.push(() => {
              if (docs.has(reference.path)) throw new Error("already exists");
              apply(reference.path, data);
            });
          },
          update: (reference: any, data: any) => {
            wrote = true;
            pending.push(() => apply(reference.path, data, true));
          },
        });
        for (const write of pending) write();
        return result;
      });
      tail = run.catch(() => undefined);
      return run;
    },
  };
  return { docs, db };
});
vi.mock("../src/core/firebase", () => ({ db: h.db }));
vi.mock("firebase-admin", () => {
  const firestore: any = vi.fn(() => h.db);
  firestore.FieldValue = { serverTimestamp: () => "SERVER_TS", increment: (n: number) => n, arrayUnion: (v: any) => [v], delete: () => "DELETE" };
  return {
    default: { firestore, auth: vi.fn(() => ({})), messaging: vi.fn(() => ({})), initializeApp: vi.fn(), apps: [{ name: "mock" }] },
    firestore, auth: vi.fn(() => ({})), messaging: vi.fn(() => ({})), initializeApp: vi.fn(), apps: [{ name: "mock" }],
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

import { createOnlineDraft, onlineDraftBindingHash } from "../src/modules/orders/createOnlineDraft";

const CUSTOMER = "customer_online";
const ORDER = "ord_online_draft_1";

function request(extra: Record<string, any> = {}) {
  return {
    orderId: ORDER,
    attemptId: "attempt_online_1",
    storeId: "s1",
    orderType: "takeaway" as const,
    items: [{ productId: "p1", quantity: 1 }],
    ...extra,
  };
}

beforeEach(() => {
  h.docs.clear();
  h.docs.set("branches/branch_a", { name: "Surat", packagingFee: 15 });
  h.docs.set("products/p1", { name: "Burger", branchId: "branch_a", price: 100, inStock: true });
  h.docs.set("stores/s1", { id: "s1", name: "Demo", partnerBranchId: "branch_a", isOpen: true, pickupEtaMinutes: 17, etaMinutes: 45 });
  h.docs.set("coupons/QA20", {
    code: "QA20", active: true, discountType: "percent", value: 20, maxDiscount: 200,
    minOrder: 0, validFromMs: null, validToMs: null, perCustomerLimit: null,
    totalCap: null, branchScope: ["branch_a"], customerScope: null,
  });
});

describe("online draft sellability triplet", () => {
  it.each([
    ["isAvailable", false],
    ["available", false],
  ])("refuses an item marked sold out only via %s:false despite inStock:true", async (field, value) => {
    h.docs.set("products/p1", { name: "Burger", branchId: "branch_a", price: 100, inStock: true, [field]: value });
    await expect(createOnlineDraft(CUSTOMER, request())).rejects.toMatchObject({
      statusCode: 409, code: "ITEM_UNAVAILABLE",
    });
    expect(h.docs.has(`orders/${ORDER}`)).toBe(false);
  });

  it("still sells an in-stock item whose sibling flags are absent", async () => {
    // Pre-GST food ₹100 + 5% GST ₹5 + ₹15 packaging + 5% GST ₹0.75 = ₹120.75.
    await expect(createOnlineDraft(CUSTOMER, request())).resolves.toMatchObject({
      orderId: ORDER, replayed: false, amountPaise: 12075,
    });
  });
});

describe("online draft replay fingerprint normalisation", () => {
  it("replays when the retry omits tipAmount:0 sent by the first attempt", async () => {
    const first = await createOnlineDraft(CUSTOMER, request({ tipAmount: 0 }));
    expect(first.replayed).toBe(false);
    const retry = await createOnlineDraft(CUSTOMER, request());
    expect(retry).toMatchObject({ orderId: ORDER, replayed: true, amountPaise: 12075 });
    expect([...h.docs.keys()].filter((path) => path.startsWith("orders/"))).toHaveLength(1);
  });

  it("replays when the retry differs only in coupon-code case", async () => {
    await createOnlineDraft(CUSTOMER, request({ couponCode: "qa20" }));
    const retry = await createOnlineDraft(CUSTOMER, request({ couponCode: "QA20" }));
    expect(retry).toMatchObject({ orderId: ORDER, replayed: true });
    expect([...h.docs.keys()].filter((path) => path.startsWith("orders/"))).toHaveLength(1);
  });

  it("still replays a draft fingerprinted before normalisation (tipAmount:0 in legacy hash)", async () => {
    const canonicalize = (value: any): any => Array.isArray(value)
      ? value.map(canonicalize)
      : value && typeof value === "object"
        ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalize(value[key])]))
        : value;
    const fingerprint = createHash("sha256").update(JSON.stringify(canonicalize({
      actorUid: CUSTOMER, orderId: ORDER, attemptId: "attempt_online_1", storeId: "s1",
      orderType: "takeaway", items: [{ productId: "p1", quantity: 1 }], tipAmount: 0,
    }))).digest("hex");
    const placedStatus = { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false };
    const receipt = { orderId: ORDER, attemptId: "attempt_online_1", replayed: false, amountPaise: 12075, totals: { grandTotal: 120.75 }, status: placedStatus };
    const legacy: Record<string, any> = {
      id: ORDER, orderId: ORDER, customerId: CUSTOMER, userId: CUSTOMER, branchId: "branch_a", storeId: "s1",
      orderType: "takeaway", fulfillment: "takeaway", fulfillmentType: "takeaway",
      status: placedStatus, paymentMethod: "online", paymentStatus: "pending",
      payment: { method: "online", label: "Pay Online", status: "pending" },
      items: [{ lineId: `line_online_${ORDER}_1`, id: "p1", productId: "p1", storeId: "s1", name: "Burger", unitPrice: 100, price: 100, quantity: 1, modifiers: [], availability: "available" }],
      tipAmount: 0, pricing: { grandTotal: 120.75 }, totals: { grandTotal: 120.75 },
      checkoutFingerprint: fingerprint, onlineDraftReceipt: receipt,
    };
    legacy.onlineDraft = {
      version: 1, source: "server_online_draft", orderId: ORDER, customerId: CUSTOMER,
      attemptId: "attempt_online_1", requestHash: onlineDraftBindingHash(legacy), paymentStarted: false, createdAtMs: 1,
    };
    h.docs.set(`orders/${ORDER}`, legacy);
    const replay = await createOnlineDraft(CUSTOMER, request({ tipAmount: 0 }));
    expect(replay).toMatchObject({ orderId: ORDER, replayed: true });
  });
});
