import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  const state: any = {
    existing: {} as Record<string, any>,
    getAllCalls: [] as string[][],
    refGetCalls: 0,
  };
  const snap = (ref: any) => ({
    exists: ref.collection === "stores" && ref.id in state.existing,
    data: () => state.existing[ref.id],
  });
  state.db = {
    collection: (name: string) => ({
      doc: (id: string) => ({
        id,
        collection: name,
        get: async () => {
          state.refGetCalls++;
          return snap({ id, collection: name });
        },
      }),
      where: (field: string, _op: string, value: string) => ({
        limit: () => ({
          get: async () => {
            if (name !== "admin_stores_private") return { docs: [] };
            const ids =
              field === "partnerBranchId" && value === "branch_1"
                ? ["store_a", "store_b"]
                : field === "petpoojaRestId" && value === "rest_1"
                  ? ["store_c"]
                  : [];
            return { docs: ids.map((id) => ({ id })) };
          },
        }),
      }),
    }),
    getAll: async (...refs: any[]) => {
      state.getAllCalls.push(refs.map((r) => r.id));
      return refs.map(snap);
    },
  };
  return state;
});
vi.mock("../src/core/firebase", () => ({ db: h.db }));
vi.mock("firebase-admin", () => ({
  firestore: Object.assign(() => ({}), {
    FieldValue: { serverTimestamp: () => "ts", delete: () => "delete" },
  }),
}));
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

import { resolveStorefrontForBranch } from "../src/modules/stores/storeStatus";

beforeEach(() => {
  h.existing = { store_b: { title: "B" } };
  h.getAllCalls.length = 0;
  h.refGetCalls = 0;
});

describe("resolveStorefrontForBranch private-id batch read", () => {
  it("reads all private-linked stores in one batched db.getAll per collection, never per-ref get()", async () => {
    const result = await resolveStorefrontForBranch("branch_1", "rest_1");
    // Cross-collection ambiguity inspection reads BOTH collections, each in
    // a single batch (never a per-ref get): `stores` first, then the
    // `admin_stores` mirror pass.
    expect(h.getAllCalls).toEqual([
      ["store_a", "store_b", "store_c"],
      ["store_a", "store_b", "store_c"],
    ]);
    expect(h.refGetCalls).toBe(0);
    expect(result).toEqual({
      match: { storeId: "store_b", collection: "stores", data: { title: "B" } },
      ambiguous: false,
    });
  });

  it("still reports ambiguity when the batch finds two live storefronts", async () => {
    h.existing = { store_a: { title: "A" }, store_c: { title: "C" } };
    const result = await resolveStorefrontForBranch("branch_1", "rest_1");
    expect(h.getAllCalls).toEqual([
      ["store_a", "store_b", "store_c"],
      ["store_a", "store_b", "store_c"],
    ]);
    expect(h.refGetCalls).toBe(0);
    expect(result).toEqual({ match: null, ambiguous: true });
  });
});
