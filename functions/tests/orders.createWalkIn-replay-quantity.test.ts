import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Regression tests for two createWalkIn defects:
 *  1. Split duplicate lines bypassed the 1–99 quantity cap (60 + 60 priced as
 *     two legal lines) and landed two identical lines on the kitchen ticket.
 *  2. An idempotent replay depended on the mutable branch doc still existing:
 *     deleting `branches/{id}` turned an honest receipt replay into a 503,
 *     unlike price/stock changes which a replay correctly ignores.
 */
const state = vi.hoisted(() => {
  const docs: Record<string, any> = {};
  let tail = Promise.resolve();
  const db = {
    collection: (collection: string) => ({ doc: (id = "audit") => ({ path: `${collection}/${id}`, id }) }),
    runTransaction: async (callback: (tx: any) => Promise<any>) => {
      const previous = tail;
      let release!: () => void;
      tail = new Promise<void>((resolve) => { release = resolve; });
      await previous;
      const writes: Array<{ path: string; data: any }> = [];
      let wrote = false;
      try {
        const result = await callback({
          get: async (ref: { path: string }) => {
            if (wrote) throw new Error("Firestore reads must precede writes");
            return { exists: Object.hasOwn(docs, ref.path), data: () => docs[ref.path] };
          },
          create: (ref: { path: string }, data: any) => {
            wrote = true;
            if (Object.hasOwn(docs, ref.path)) throw new Error("already exists");
            writes.push({ path: ref.path, data });
          },
          set: (ref: { path: string }, data: any) => {
            wrote = true;
            writes.push({ path: ref.path, data });
          },
        });
        for (const write of writes) docs[write.path] = write.data;
        return result;
      } finally { release(); }
    },
  };
  return { docs, db };
});
vi.mock("../src/core/firebase", () => ({ db: state.db }));
vi.mock("firebase-admin", () => ({ firestore: { FieldValue: { serverTimestamp: () => "timestamp" } } }));

async function __adminModules() {
  const { moduleMocks } = await import("./helpers/firebaseAdminMock");
  return moduleMocks(await import("firebase-admin"));
}
vi.mock("firebase-admin/app", async () => (await __adminModules()).app);
vi.mock("firebase-admin/firestore", async () => (await __adminModules()).firestore);
vi.mock("firebase-admin/auth", async () => (await __adminModules()).auth);
vi.mock("firebase-admin/messaging", async () => (await __adminModules()).messaging);
vi.mock("firebase-admin/storage", async () => (await __adminModules()).storage);
vi.mock("firebase-admin/app-check", async () => (await __adminModules()).app-check);

import { createWalkIn } from "../src/modules/orders/createWalkIn";

const orders = () => Object.entries(state.docs).filter(([path]) => path.startsWith("orders/"));

beforeEach(() => {
  for (const key of Object.keys(state.docs)) delete state.docs[key];
  state.docs["admins/staff"] = { role: "branch_staff", branchIds: ["b1"] };
  state.docs["users/staff"] = { active: true };
  state.docs["branches/b1"] = {};
  state.docs["products/p1"] = { name: "Burger", branchId: "b1", price: 100, inStock: true, petpoojaItemId: "pos1" };
});

describe("walk-in split duplicate lines", () => {
  it("merges identical product+notes lines into one priced kitchen line", async () => {
    // Exclusive GST: 3 × ₹100 pre-GST = ₹300 food + 5% GST (₹15) = ₹315.
    const receipt = await createWalkIn("staff", {
      requestId: "req-merge",
      branchId: "b1",
      orderType: "dinein" as const,
      tender: "cash" as const,
      items: [
        { productId: "p1", quantity: 1 },
        { productId: "p1", quantity: 2 },
      ],
      expectedTotalPaise: 31500,
    });
    const order = state.docs[`orders/${receipt.orderId}`];
    expect(order.items).toHaveLength(1);
    expect(order.items[0]).toMatchObject({ productId: "p1", quantity: 3 });
    expect(receipt.totals.split.totalAmountPaise).toBe(31500);
    expect(receipt.totals.foodSubtotal).toBe(300);
    expect(receipt.totals.foodGst).toBe(15);
  });

  it("keeps same-product lines with different notes as separate lines", async () => {
    const receipt = await createWalkIn("staff", {
      requestId: "req-notes",
      branchId: "b1",
      orderType: "dinein" as const,
      tender: "cash" as const,
      items: [
        { productId: "p1", quantity: 1, notes: "no onion" },
        { productId: "p1", quantity: 2 },
      ],
      expectedTotalPaise: 31500,
    });
    const order = state.docs[`orders/${receipt.orderId}`];
    expect(order.items).toHaveLength(2);
  });

  it("refuses an aggregate quantity above the 1–99 cap via split lines", async () => {
    await expect(
      createWalkIn("staff", {
        requestId: "req-overcap",
        branchId: "b1",
        orderType: "dinein" as const,
        tender: "cash" as const,
        items: [
          { productId: "p1", quantity: 60 },
          { productId: "p1", quantity: 60 },
        ],
        // Irrelevant: the merged 120 exceeds the 1–99 cap and is refused BEFORE
        // pricing. Kept as the pre-GST ×5% figure the bill would have been.
        expectedTotalPaise: 1260000,
      })
    ).rejects.toMatchObject({ statusCode: 400, code: "INVALID_INPUT" });
    expect(orders()).toHaveLength(0);
  });
});

describe("walk-in replay vs branch doc", () => {
  it("replays the stored receipt even after the branch doc is gone", async () => {
    const body = {
      requestId: "req-replay-branch",
      branchId: "b1",
      orderType: "dinein" as const,
      tender: "cash" as const,
      items: [{ productId: "p1", quantity: 1 }],
      expectedTotalPaise: 10500,
    };
    const first = await createWalkIn("staff", body);
    delete state.docs["branches/b1"];
    const replay = await createWalkIn("staff", body);
    expect(replay).toEqual({ ...first, replayed: true });
    expect(orders()).toHaveLength(1);
  });

  it("still refuses a NEW order for a missing branch", async () => {
    delete state.docs["branches/b1"];
    await expect(
      createWalkIn("staff", {
        requestId: "req-new-missing-branch",
        branchId: "b1",
        orderType: "dinein" as const,
        tender: "cash" as const,
        items: [{ productId: "p1", quantity: 1 }],
        expectedTotalPaise: 10500,
      })
    ).rejects.toMatchObject({ statusCode: 503, code: "BRANCH_UNAVAILABLE" });
    expect(orders()).toHaveLength(0);
  });
});
