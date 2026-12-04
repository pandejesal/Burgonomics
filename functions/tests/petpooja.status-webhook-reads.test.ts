import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * READ COST of client-reference resolution in the status webhook.
 *
 * A callback may carry two client references (the legacy `order_id` and the
 * documented `orderID`). They used to be read one at a time — a round trip each,
 * on a path that runs for every POS callback. They are now read in ONE
 * `getAll`, still in reference order, and every parking decision (conflicting
 * refs, contradictory outlet) is unchanged.
 *
 * `stats.getAll` counts batch reads of order docs; `stats.orderDocGets` counts
 * single-document reads of them, so "one getAll, zero singles" is observable.
 */
const { mockDb, savedDocs, stats } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const stats = { getAll: [] as number[], orderDocGets: 0 };
  let autoId = 0;

  const snapshotFor = (col: string, id: string) => {
    const path = `${col}/${id}`;
    return {
      exists: Object.prototype.hasOwnProperty.call(savedDocs, path),
      id,
      data: () => savedDocs[path],
      ref: docRef(col, id),
    };
  };

  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: vi.fn(async () => {
        if (col === "orders") stats.orderDocGets += 1;
        return snapshotFor(col, id);
      }),
      set: vi.fn(async (data: any, opts?: any) => {
        savedDocs[path] =
          opts?.merge && savedDocs[path] ? { ...savedDocs[path], ...data } : data;
      }),
    };
  };

  const query = (col: string) => {
    const filters: Array<[string, string, any]> = [];
    const q: any = {
      where: (f: string, op: string, v: any) => {
        filters.push([f, op, v]);
        return q;
      },
      limit: () => q,
      get: vi.fn(async () => {
        const docs = Object.keys(savedDocs)
          .filter(
            (p) =>
              p.startsWith(`${col}/`) &&
              filters.every(([f, op, v]) => (op === "==" ? savedDocs[p]?.[f] === v : false))
          )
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
      where: query(col).where,
    }),
    getAll: vi.fn(async (...refs: any[]) => {
      stats.getAll.push(refs.length);
      return refs.map((ref) => {
        const [col, ...rest] = String(ref.path).split("/");
        return snapshotFor(col, rest.join("/"));
      });
    }),
    runTransaction: vi.fn(async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
      })
    ),
  };

  return { mockDb, savedDocs, stats };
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

import { handlePetpoojaWebhook as handlePetpoojaWebhookVerified } from "../src/modules/petpooja/item86ingSync";

const REST_ID = "31z58ciw0h";
const handlePetpoojaWebhook = (payload: any) =>
  handlePetpoojaWebhookVerified(payload, { authenticated: true });

const pendingStatus = () => ({
  code: "PENDING",
  label: "Pending",
  kind: "upcoming",
  terminal: false,
});

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  stats.getAll.length = 0;
  stats.orderDocGets = 0;
  savedDocs["branches/branch_t1"] = { petpoojaStoreId: REST_ID };
  savedDocs["orders/ord_legit"] = { id: "ord_legit", branchId: "branch_t1", status: pendingStatus() };
  savedDocs["orders/ord_other"] = { id: "ord_other", branchId: "branch_t1", status: pendingStatus() };
  savedDocs["orders/ord_foreign"] = {
    id: "ord_foreign",
    branchId: "branch_t2",
    status: pendingStatus(),
  };
});

describe("Petpooja status webhook — client ref reads", () => {
  it("resolves two client refs with ONE getAll and still parks the conflict", async () => {
    await handlePetpoojaWebhook({
      order_id: "ord_legit",
      restID: REST_ID,
      orderID: "ord_other",
      status: "5",
    });

    expect(stats.getAll).toEqual([2]);
    expect(stats.orderDocGets).toBe(0);
    // Neither order was touched: two refs naming two orders is ambiguous.
    expect(savedDocs["orders/ord_legit"].status).toMatchObject({ code: "PENDING" });
    expect(savedDocs["orders/ord_other"].status).toMatchObject({ code: "PENDING" });
    const parked = Object.keys(savedDocs).filter((p) =>
      p.startsWith("unmatched_petpooja_orders/")
    );
    expect(savedDocs[parked[0]].reason).toMatch(/conflicting client refs/);
  });

  it("still parks a client ref that belongs to another outlet", async () => {
    await handlePetpoojaWebhook({
      order_id: "ord_foreign",
      restID: REST_ID,
      status: "5",
    });

    expect(stats.getAll).toEqual([1]);
    expect(stats.orderDocGets).toBe(0);
    expect(savedDocs["orders/ord_foreign"].status).toMatchObject({ code: "PENDING" });
    const parked = Object.keys(savedDocs).filter((p) =>
      p.startsWith("unmatched_petpooja_orders/")
    );
    expect(savedDocs[parked[0]].reason).toMatch(/belongs to branch branch_t2/);
  });
});
