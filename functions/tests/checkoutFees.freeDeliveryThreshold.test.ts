import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * P1: the store's `pricing.freeDeliveryThreshold` (rupees) must reach the
 * checkout response AND the persisted quote (so the priced order can pass it
 * to the pricing engine), fail closed to 30000 paise, and the whole flow must
 * read `branches/{id}` exactly ONCE.
 */
const { savedDocs, mockDb, branchReads } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const branchReads = { count: 0 };
  const docRef = (col: string, id: string): any => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: async () => {
        if (col === "branches") branchReads.count += 1;
        const data = savedDocs[path];
        return data !== undefined
          ? { exists: true, data: () => data }
          : { exists: false, data: () => undefined };
      },
      set: async (data: any, opts?: any) => {
        savedDocs[path] =
          opts?.merge && savedDocs[path] ? { ...savedDocs[path], ...data } : data;
      },
    };
  };
  const mockDb: any = {
    collection: (col: string) => ({
      doc: (id: string) => docRef(col, id),
      where: () => ({ limit: () => ({ get: async () => ({ empty: true, docs: [] }) }) }),
    }),
    runTransaction: async (fn: any) =>
      fn({ get: (ref: any) => ref.get(), set: (ref: any, d: any, o: any) => ref.set(d, o) }),
  };
  return { savedDocs, mockDb, branchReads };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => n,
    delete: () => "MOCK_DELETE",
  };
  const firestoreFn: any = vi.fn(() => mockDb);
  firestoreFn.FieldValue = FieldValue;
  return {
    default: { firestore: firestoreFn, auth: vi.fn(() => ({})), messaging: vi.fn(() => ({})), initializeApp: vi.fn(), apps: [{ name: "mock" }] },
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
  resolveCheckoutFees,
  resolveFreeDeliveryThresholdPaise,
} from "../src/modules/payments/checkoutFees";
import { config } from "../src/config/env";

const PICKUP = { lat: 23.0225, lng: 72.5714 };
const DROP = { lat: 23.0338, lng: 72.5262 };
let saved: any = {};

beforeEach(() => {
  saved = { borzo: { ...config.borzo }, shadowfax: { ...config.shadowfax }, porter: { ...config.porter }, mock: { ...config.mock } };
  config.borzo.enabled = true; config.borzo.apiKey = ""; config.borzo.customerId = "";
  config.shadowfax.enabled = true; config.shadowfax.apiKey = ""; config.shadowfax.clientCode = ""; config.shadowfax.contractVerified = false;
  config.porter.enabled = false;
  config.mock.borzoDispatch = true; config.mock.shadowfaxDispatch = true; config.mock.porterDispatch = false;
  for (const k of Object.keys(savedDocs)) delete savedDocs[k];
  branchReads.count = 0;
  savedDocs["branches/branch_demo"] = { name: "Demo", coordinates: PICKUP, packagingFee: 15 };
  savedDocs["stores/demo"] = { id: "demo", partnerBranchId: "branch_demo", lat: PICKUP.lat, lng: PICKUP.lng, radius: 7 };
});
afterEach(() => {
  config.borzo = { ...saved.borzo }; config.shadowfax = { ...saved.shadowfax };
  config.porter = { ...saved.porter }; config.mock = { ...saved.mock };
});

describe("resolveFreeDeliveryThresholdPaise", () => {
  it("converts store pricing rupees to paise and fails closed by default", () => {
    expect(resolveFreeDeliveryThresholdPaise({ pricing: { freeDeliveryThreshold: 499 } }, {})).toBe(49_900);
    expect(resolveFreeDeliveryThresholdPaise({ pricing: { freeDeliveryThresholdPaise: 45_000 } }, {})).toBe(45_000);
    expect(resolveFreeDeliveryThresholdPaise({}, { pricing: { freeDeliveryThreshold: 250 } })).toBe(25_000);
    expect(resolveFreeDeliveryThresholdPaise({ pricing: { freeDeliveryThreshold: 0 } }, {})).toBe(30_000);
    expect(resolveFreeDeliveryThresholdPaise({ pricing: { freeDeliveryThreshold: -5 } }, {})).toBe(30_000);
    expect(resolveFreeDeliveryThresholdPaise({ pricing: { freeDeliveryThreshold: "499" } }, {})).toBe(30_000);
    expect(resolveFreeDeliveryThresholdPaise(null, undefined)).toBe(30_000);
  });
});

describe("checkout fees threshold + single branch read", () => {
  it("delivery: returns and persists the store threshold, reading branches once", async () => {
    savedDocs["stores/demo"].pricing = { freeDeliveryThreshold: 499 };
    const res = await resolveCheckoutFees({ storeId: "demo", orderType: "delivery", dropLat: DROP.lat, dropLng: DROP.lng, customerId: "uid_1" });
    expect(res.freeDeliveryThresholdPaise).toBe(49_900);
    const quote = savedDocs[Object.keys(savedDocs).find((k) => k.startsWith("delivery_fee_quotes/"))!];
    expect(quote.freeDeliveryThresholdPaise).toBe(49_900);
    expect(branchReads.count).toBe(1);
  });

  it("delivery: defaults fail-closed to 30000 when the store sets none, one branch read", async () => {
    const res = await resolveCheckoutFees({ storeId: "demo", orderType: "delivery", dropLat: DROP.lat, dropLng: DROP.lng, customerId: "uid_1" });
    expect(res.freeDeliveryThresholdPaise).toBe(30_000);
    expect(branchReads.count).toBe(1);
  });

  it("takeaway still reads branches exactly once", async () => {
    await resolveCheckoutFees({ storeId: "demo", orderType: "takeaway", customerId: "uid_1" });
    expect(branchReads.count).toBe(1);
  });
});
