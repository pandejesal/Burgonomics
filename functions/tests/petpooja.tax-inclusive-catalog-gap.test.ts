import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * W13-R6-F3: the catalog tax-flag validation must run for EVERY existing
 * product document, not only when its `price` happens to be numeric.
 *
 * A snapshot-priced line (`pricing.lineSnapshots`) never reads the catalog
 * price, so a product carrying `petpoojaTaxInclusive: null` with an
 * absent/nonnumeric price used to slip through: no `tax_inclusive_undecodable`
 * structural gap, and the KOT was built as if inclusive pricing were known.
 * An ABSENT flag is still the legacy-allowed shape and must push normally.
 */

const { savedDocs, mockDb } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};

  const docRef = (col: string, id: string): any => {
    const path = `${col}/${id}`;
    const ref: any = {
      id,
      path,
      get: async () => ({
        exists: Object.prototype.hasOwnProperty.call(savedDocs, path),
        data: () => savedDocs[path],
        ref,
      }),
      set: async (data: any, opts?: any) => {
        savedDocs[path] =
          opts?.merge && savedDocs[path] ? { ...savedDocs[path], ...data } : data;
      },
    };
    return ref;
  };

  const mockDb: any = {
    collection: (col: string) => ({
      doc: (id: string) => docRef(col, id),
      where: (field: string, _op: string, value: any) => {
        const query: any = {
          limit: () => query,
          get: async () => {
            const docs = Object.keys(savedDocs)
              .filter((k) => k.startsWith(`${col}/`))
              .filter((k) => savedDocs[k]?.[field] === value)
              .map((k) => {
                const id = k.slice(col.length + 1);
                return { id, data: () => savedDocs[k], ref: docRef(col, id) };
              });
            return { empty: docs.length === 0, docs };
          },
        };
        return query;
      },
    }),
    getAll: async (...refs: any[]) => Promise.all(refs.map((r: any) => r.get())),
    runTransaction: async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
      }),
  };

  return { savedDocs, mockDb };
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

// The source imports the modular subpath entrypoints: project the legacy
// root-namespace double above onto each of them.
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

import { pushOrderToPetpooja } from "../src/modules/petpooja/orderPush";
import { config } from "../src/config/env";

const BRANCH = "b_taxgap";
const UID = "uid_taxgap";

let prevMock: boolean;
const fetchMock = vi.fn();

function seedOrder(id: string, items: any[], pricing: Record<string, any> = {}) {
  savedDocs[`orders/${id}`] = {
    id,
    branchId: BRANCH,
    customerId: UID,
    userId: UID,
    fulfillmentType: "TAKEAWAY",
    paymentMethod: "COD",
    createdAtMs: Date.now() - 60_000,
    items,
    pricing: {
      // Legacy GST-inclusive stamp: no taxModel, no taxInclusive.
      foodSubtotal: 500,
      gst: 23.81,
      packagingFee: 15,
      deliveryFee: 0,
      discount: 0,
      loyaltyDiscount: 0,
      grandTotal: 515,
      ...pricing,
    },
  };
}

function seedSnapshotOrder(id: string, productId: string) {
  seedOrder(
    id,
    [{ id: "l1", productId, name: "Snapshot Item", price: 1, quantity: 1 }],
    {
      lineSnapshots: [
        {
          productId,
          basePrice: 500,
          unitPrice: 500,
          optionPrices: {},
          quantity: 1,
        },
      ],
    }
  );
}

function seedProduct(productId: string, over: Record<string, any> = {}) {
  savedDocs[`products/${productId}`] = {
    id: productId,
    branchId: BRANCH,
    name: "Catalog Item",
    inStock: true,
    petpoojaItemId: "301",
    ...over,
  };
}

/** Run a push with the per-document catalog read branch (no getAll). */
async function withoutGetAll<T>(fn: () => Promise<T>): Promise<T> {
  const original = mockDb.getAll;
  delete mockDb.getAll;
  try {
    return await fn();
  } finally {
    mockDb.getAll = original;
  }
}

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  prevMock = config.mock.petpoojaPos;
  config.mock.petpoojaPos = false;
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ success: "1", orderID: "pp_taxgap_1" }),
  });
  vi.stubGlobal("fetch", fetchMock);
  savedDocs[`branches/${BRANCH}`] = {
    petpoojaStoreId: "PP_T",
    petpoojaTaxes: [
      { id: "11", name: "CGST", rate: 2.5 },
      { id: "12", name: "SGST", rate: 2.5 },
    ],
  };
});

afterEach(() => {
  config.mock.petpoojaPos = prevMock;
  vi.unstubAllGlobals();
});

describe("catalog tax flag on snapshot-priced lines (W13-R6-F3)", () => {
  it("parks an undecodable flag even when the catalog price is nonnumeric (getAll branch)", async () => {
    seedProduct("prod_gap", { price: "500", petpoojaTaxInclusive: null });
    seedSnapshotOrder("ord_gap", "prod_gap");

    expect(await pushOrderToPetpooja("ord_gap")).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    const doc = savedDocs["orders/ord_gap"];
    expect(doc.petpoojaStatus).toBe("blocked_configuration");
    expect(String(doc.lastPetpoojaError)).toMatch(/tax_inclusive_undecodable/);
  });

  it("parks an undecodable flag even when the catalog price is absent (per-doc branch)", async () => {
    seedProduct("prod_gap_single", { petpoojaTaxInclusive: null });
    seedSnapshotOrder("ord_gap_single", "prod_gap_single");

    const pushed = await withoutGetAll(() => pushOrderToPetpooja("ord_gap_single"));

    expect(pushed).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    const doc = savedDocs["orders/ord_gap_single"];
    expect(doc.petpoojaStatus).toBe("blocked_configuration");
    expect(String(doc.lastPetpoojaError)).toMatch(/tax_inclusive_undecodable/);
  });

  it("still pushes normally when the product simply has no captured flag", async () => {
    seedProduct("prod_absent", { price: "500" });
    seedSnapshotOrder("ord_absent", "prod_absent");

    expect(await pushOrderToPetpooja("ord_absent")).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(savedDocs["orders/ord_absent"].petpoojaStatus).toBe("synced");
  });
});
