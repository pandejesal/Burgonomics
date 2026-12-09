import { beforeEach, describe, expect, it, vi } from "vitest";

/** fr-checkout r2 — A4: a missing storefront link must FAIL CLOSED. */
const h = vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  const docs = new Map<string, any>();
  const copy = (v: any) => (v === undefined ? undefined : structuredClone(v));
  const apply = (path: string, data: any, merge?: boolean) => {
    docs.set(path, merge ? { ...(docs.get(path) ?? {}), ...copy(data) } : copy(data));
  };
  const ref = (collection: string, id: string) => ({
    id,
    path: `${collection}/${id}`,
    get: async () => ({ exists: docs.has(`${collection}/${id}`), id, data: () => copy(docs.get(`${collection}/${id}`)) }),
    set: async (data: any, opts?: { merge?: boolean }) => apply(`${collection}/${id}`, data, opts?.merge),
  });
  const collection = (name: string) => ({
    doc: (id: string) => ref(name, id),
    where: (field: string, _op: string, value: any) => ({
      limit: (n: number) => ({
        get: async () => ({
          docs: [...docs.entries()]
            .filter(([path, data]) => path.startsWith(`${name}/`) && data?.[field] === value)
            .slice(0, n)
            .map(([path, data]) => ({ id: path.slice(name.length + 1), data: () => copy(data) })),
        }),
      }),
    }),
  });
  const db: any = {
    collection,
    runTransaction: async (cb: (tx: any) => Promise<any>) => {
      const pending: Array<() => void> = [];
      let wrote = false;
      const tx = {
        get: async (r: any) => {
          if (wrote) throw new Error("FIRESTORE_READ_AFTER_WRITE");
          return r.get();
        },
        set: (r: any, data: any, opts?: { merge?: boolean }) => {
          wrote = true;
          pending.push(() => apply(r.path, data, opts?.merge));
        },
      };
      const result = await cb(tx);
      for (const w of pending) w();
      return result;
    },
  };
  return { docs, db };
});

vi.mock("../src/core/firebase", () => ({ db: h.db }));
vi.mock("firebase-admin", () => {
  const firestore: any = vi.fn(() => h.db);
  firestore.FieldValue = { serverTimestamp: () => "TS", increment: (n: number) => n, delete: () => "DEL" };
  return {
    default: { firestore: vi.fn(() => h.db), auth: vi.fn(() => ({})), initializeApp: vi.fn(), apps: [{ name: "mock" }] },
    firestore,
    auth: vi.fn(() => ({})),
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
  assertOutletOpenForOnlineOrders,
  assertStorefrontOpenAndMatching,
  isStorefrontOpen,
  resolveCanonicalStorefront,
} from "../src/modules/payments/outletStatus";
import { createCashOrder } from "../src/modules/orders/createCashOrder";

beforeEach(() => h.docs.clear());

describe("A4 — verified canonical link required", () => {
  it("rejects an existing storefront with no branch link", async () => {
    h.docs.set("stores/s_unlinked", { isOpen: true });
    await expect(assertOutletOpenForOnlineOrders({ storeId: "s_unlinked", branchId: "b1" })).rejects.toMatchObject({
      code: "STORE_NOT_LINKED",
    });
  });

  it("rejects a storefront whose link names a different branch", async () => {
    h.docs.set("stores/s_wrong", { isOpen: true, partnerBranchId: "b_other" });
    await expect(assertOutletOpenForOnlineOrders({ storeId: "s_wrong", branchId: "b1" })).rejects.toMatchObject({
      code: "STOREFRONT_BRANCH_MISMATCH",
    });
  });

  it("rejects a branch with NO storefront document (fail closed, no synthetic open)", async () => {
    // The 12 production branches without a customer storefront are not
    // orderable. A crafted cash order naming only the branch must be refused
    // instead of being handed a synthesised open storefront.
    const linked = [...h.docs.values()].some(
      (doc: any) => doc?.partnerBranchId === "b_unlinked"
    );
    expect(linked).toBe(false);
    await expect(
      assertOutletOpenForOnlineOrders({ branchId: "b_unlinked" })
    ).rejects.toMatchObject({ code: "STORE_NOT_LINKED" });
  });

  it("a missing link on a resolved storefront is refused in the pure transaction gate", () => {
    expect(() => assertStorefrontOpenAndMatching({ isOpen: true }, "s_unlinked", "b1", null)).toThrow();
  });

  it("accepts the admin_stores fallback when it is open and linked", async () => {
    h.docs.set("admin_stores/s_fallback", { partnerBranchId: "b1", isOpen: true });
    const resolved = await resolveCanonicalStorefront({ storeId: "s_fallback", branchId: "b1" });
    expect(resolved?.collection).toBe("admin_stores");
    await expect(
      assertOutletOpenForOnlineOrders({ storeId: "s_fallback", branchId: "b1" })
    ).resolves.toMatchObject({ storeId: "s_fallback" });
  });

  it("evaluates configured storefront hours in IST instead of trusting isOpen alone", () => {
    const daytime = { partnerBranchId: "b1", isOpen: true, hours: { open: "11:00", close: "23:00" } };
    // 14:30 IST is inside; 08:00 IST is outside.
    expect(isStorefrontOpen(daytime, new Date("2026-12-01T09:00:00.000Z"))).toBe(true);
    expect(isStorefrontOpen(daytime, new Date("2026-12-01T02:30:00.000Z"))).toBe(false);

    const overnight = { partnerBranchId: "b1", isOpen: true, hours: { open: "11:00 PM", close: "02:00 AM" } };
    expect(isStorefrontOpen(overnight, new Date("2026-12-01T19:30:00.000Z"))).toBe(true); // 01:00 IST
    expect(isStorefrontOpen(overnight, new Date("2026-12-01T21:30:00.000Z"))).toBe(false); // 03:00 IST
  });

  it("treats configured but unreadable hours as closed", () => {
    expect(
      isStorefrontOpen(
        { partnerBranchId: "b1", isOpen: true, hours: { open: "lunch", close: "dinner" } },
        new Date("2026-12-01T09:00:00.000Z")
      )
    ).toBe(false);
  });

  it("a concurrent close is refused by the cash CREATE transaction", async () => {
    h.docs.set("stores/s_closed", { partnerBranchId: "b1", isOpen: false });
    h.docs.set("branches/b1", { packagingFee: 15, cashOnDelivery: { enabled: true, maxOrderValuePaise: 500000 } });
    h.docs.set("products/p1", { branchId: "b1", name: "Burger", price: 100, inStock: true });
    await expect(
      createCashOrder("cust_1", {
        orderId: "ord_closed_r2", storeId: "s_closed", orderType: "takeaway",
        items: [{ productId: "p1", quantity: 1 }], expectedTotalPaise: 11500,
      })
    ).rejects.toMatchObject({ code: "STORE_CLOSED" });
    expect(h.docs.has("orders/ord_closed_r2")).toBe(false);
  });
});
