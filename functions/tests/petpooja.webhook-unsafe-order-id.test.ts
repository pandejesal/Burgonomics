import { describe, it, expect, vi, beforeEach } from "vitest";

// Regression: callback-supplied client refs (order_id / orderID / legacy
// client refs) must be validated with isSafeDocId BEFORE reaching
// db.collection("orders").doc(ref). A ref containing "/" or the reserved
// `__x__` shape would make Firestore throw and the route return 500 (retry
// storm). Instead the handler must durably park the event in
// unmatched_petpooja_orders with an `unsafe_order_id` reason and return its
// non-retryable parked result, while safe refs keep resolving normally.
const { mockDb, savedDocs } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  let autoId = 0;

  // Mimic real Firestore doc-id validation: "/" and reserved `__x__` ids
  // throw at doc() time. Normal path ids in this suite remain untouched.
  const assertFirestoreDocId = (col: string, id: string) => {
    if (typeof id !== "string" || id.includes("/") || /^__.*__$/.test(id)) {
      throw new Error(`Invalid Firestore document path: ${col}/${id}`);
    }
  };

  const docRef = (col: string, id: string) => {
    assertFirestoreDocId(col, id);
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: vi.fn(async () => ({
        exists: Object.prototype.hasOwnProperty.call(savedDocs, path),
        id,
        data: () => savedDocs[path],
        ref: docRef(col, id),
      })),
      set: vi.fn(async (data: any, opts?: any) => {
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
      get: vi.fn(async () => {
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

  return { mockDb, savedDocs };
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

import { handlePetpoojaWebhookDetailed } from "../src/modules/petpooja/item86ingSync";

const trusted = { authenticated: true };
const REST_ID = "REST_UNSAFE_ID";
const B = "branch_unsafe_1";

const seedBranch = () => {
  savedDocs[`branches/${B}`] = { petpoojaStoreId: REST_ID, name: "Unsafe Test" };
};
const seedOrder = (id: string) => {
  savedDocs[`orders/${id}`] = {
    id,
    branchId: B,
    status: {
      code: "CONFIRMED",
      label: "Order confirmed",
      kind: "upcoming",
      terminal: false,
    },
    payment: { razorpayPaymentId: "pay_safe_1" },
  };
};
const parkKeys = () =>
  Object.keys(savedDocs).filter((p) => p.startsWith("unmatched_petpooja_orders/"));

describe("Petpooja order webhook — unsafe callback order refs park instead of throwing", () => {
  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    seedBranch();
  });

  it.each([
    ["order_id with slash", { order_id: "orders/../../admin_stores/x" }, "slash"],
    ["orderID reserved __x__", { orderID: "__x__" }, "reserved"],
    ["legacy clientOrderID with slash", { clientOrderID: "legacy/ref" }, "legacy"],
  ])("parks %s with unsafe_order_id (non-retryable parked result)", async (_label, refs) => {
    const res = await handlePetpoojaWebhookDetailed(
      { restID: REST_ID, status: 5, ...(refs as Record<string, any>) },
      trusted
    );

    expect(res.outcome).toBe("parked");
    expect(res.reason).toMatch(/^unsafe_order_id\b/);
    expect(res.parkDocId).toBeTruthy();
    expect(res.parkDocId).not.toContain("/");
    const park = savedDocs[`unmatched_petpooja_orders/${res.parkDocId}`];
    expect(park).toMatchObject({
      status: "needs_review",
      type: "parked",
      trusted: true,
    });
    expect(String(park.reason)).toMatch(/^unsafe_order_id\b/);
    // No order document was created/mutated by an unsafe ref.
    expect(Object.keys(savedDocs).filter((p) => p.startsWith("orders/"))).toEqual([]);
  });

  it("parks the whole event when a safe ref and an unsafe ref arrive together, leaving the safe order untouched", async () => {
    seedOrder("ord_safe");
    const before = JSON.stringify(savedDocs["orders/ord_safe"]);
    const res = await handlePetpoojaWebhookDetailed(
      { restID: REST_ID, order_id: "ord_safe", orderID: "__x__", status: 5 },
      trusted
    );

    expect(res.outcome).toBe("parked");
    expect(res.reason).toMatch(/^unsafe_order_id\b/);
    expect(JSON.stringify(savedDocs["orders/ord_safe"])).toBe(before);
    expect(parkKeys()).toHaveLength(1);
    expect(savedDocs[parkKeys()[0]].reason).toMatch(/^unsafe_order_id\b/);
  });

  it("still applies a callback whose client refs are safe", async () => {
    seedOrder("ord_safe");
    const res = await handlePetpoojaWebhookDetailed(
      { restID: REST_ID, order_id: "ord_safe", status: 5 },
      trusted
    );

    expect(res.outcome).toBe("applied");
    expect(savedDocs["orders/ord_safe"].status).toMatchObject({ code: "READY_FOR_PICKUP" });
    expect(parkKeys()).toEqual([]);
  });
});
