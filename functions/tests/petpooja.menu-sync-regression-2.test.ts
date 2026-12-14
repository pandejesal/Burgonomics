import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * Regression — two menu-sync defects in menuSyncWebhook.ts:
 *
 * 1. OUTLET ID PRECEDENCE: `extractMenuRestId` re-read the top-level
 *    `restaurantid` aliases with a bare truthiness check AFTER the canonical
 *    conflict-aware extraction had (correctly) ignored them. A whitespace-only
 *    or boolean top-level id therefore short-circuited a valid nested
 *    `restaurants[].details.menusharingcode` and returned `" "` / `"true"`,
 *    dropping the push as unlinked. Padded nested codes were returned
 *    untrimmed, missing the exact-match branch lookup. The auth gate uses the
 *    canonical extractor first, so handler and gate must share its
 *    normalisation (finite number, or trimmed non-empty string).
 *
 * 2. PARTIAL-FEED ADDON LOSS: on a variation item, `buildItemCustomizations`
 *    returns a non-empty (variation-only) array even when an attached add-on
 *    group cannot be resolved because the top-level `addongroups` catalogue
 *    is absent/truncated. Merging that array wholesale-replaced
 *    `products.customizations`, silently dropping the add-on groups already
 *    stored on the doc. An incomplete add-on contract must write NO
 *    `customizations` this run (the next complete feed rewrites it).
 */

const { mockDb, savedDocs } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  let autoId = 0;
  const clone = (v: any) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

  const refs = new Map<string, any>();
  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    const cached = refs.get(path);
    if (cached) return cached;
    const ref: any = {
      id,
      path,
      get: vi.fn(async () => ({
        id,
        exists: Object.prototype.hasOwnProperty.call(savedDocs, path),
        data: () => clone(savedDocs[path]),
      })),
      set: vi.fn(async (data: any, opts?: any) => {
        savedDocs[path] =
          opts?.merge && savedDocs[path] ? { ...savedDocs[path], ...data } : { ...data };
      }),
    };
    refs.set(path, ref);
    return ref;
  };

  const query = (col: string): any => ({
    where: () => query(col),
    orderBy: () => query(col),
    limit: () => query(col),
    startAfter: () => query(col),
    get: vi.fn(async () => {
      const docs = Object.keys(savedDocs)
        .filter((p) => p.startsWith(`${col}/`))
        .sort()
        .map((p) => {
          const id = p.slice(col.length + 1);
          return { id, ref: docRef(col, id), data: () => clone(savedDocs[p]) };
        });
      return { empty: docs.length === 0, docs };
    }),
  });

  const mockDb: any = {
    collection: (col: string) => ({
      ...query(col),
      doc: (id?: string) => docRef(col, id || `auto_${++autoId}`),
    }),
    batch: () => {
      const pending: Array<{ path: string; data: any; ref: any; opts: any }> = [];
      return {
        set: vi.fn((ref: any, data: any, opts?: any) => {
          pending.push({ path: ref.path, data, ref, opts });
        }),
        commit: vi.fn(async () => {
          for (const p of pending) {
            await p.ref.set(p.data, p.opts);
          }
          pending.length = 0;
        }),
      };
    },
    getAll: vi.fn(async (...refs: any[]) => Promise.all(refs.map((r: any) => r.get()))),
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

import { syncPetpoojaMenu, extractMenuRestId } from "../src/modules/petpooja/menuSyncWebhook";
import { config } from "../src/config/env";

const BRANCH = "demo";
const REST = "31z58ciw0h";
const product = (itemId: string) => savedDocs[`products/prod_${BRANCH}_${itemId}`];

const STORED_CUSTOMIZATIONS = [
  { id: "variation", name: "Size", kind: "variation", minSelections: 1, maxSelections: 1, options: [] },
  {
    id: "17259",
    name: "Soft Drinks",
    kind: "addon",
    minSelections: 1,
    maxSelections: 1,
    posGroupId: 17259,
    options: [{ id: "93021", name: "Coke", price: 10, isAvailable: true }],
  },
];

function seedProductWithCustomizations() {
  savedDocs[`products/prod_${BRANCH}_v1`] = {
    id: `prod_${BRANCH}_v1`,
    branchId: BRANCH,
    petpoojaItemId: "v1",
    name: "Item v1",
    price: 100,
    inStock: true,
    customizations: JSON.parse(JSON.stringify(STORED_CUSTOMIZATIONS)),
  };
}

function variationItemWithAddon() {
  return {
    itemid: "v1",
    itemname: "Item v1",
    price: "200",
    itemcategoryid: "cat_1",
    in_stock: 1,
    item_attributeid: "1",
    itemallowvariation: "1",
    itemallowaddon: "1",
    variation: [
      { id: "11", variationid: "111", name: "Regular", price: "200", active: "1" },
    ],
    addon: [{ addon_group_id: "17259", addon_item_selection_min: "1", addon_item_selection_max: "1" }],
  };
}

let prevMock: boolean;

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  prevMock = config.mock.petpoojaPos;
  config.mock.petpoojaPos = true;
  savedDocs[`branches/${BRANCH}`] = { petpoojaStoreId: REST };
});

afterEach(() => {
  config.mock.petpoojaPos = prevMock;
});

describe("extractMenuRestId — unusable top-level ids never shadow the nested sharing code", () => {
  it("ignores a whitespace-only top-level restaurantid", () => {
    expect(
      extractMenuRestId({
        restaurantid: "   ",
        restaurants: [{ details: { menusharingcode: REST } }],
      })
    ).toBe(REST);
  });

  it("ignores a boolean top-level restaurantid", () => {
    expect(
      extractMenuRestId({
        restaurantid: true,
        restaurants: [{ details: { menusharingcode: REST } }],
      })
    ).toBe(REST);
  });

  it("trims a padded nested sharing code so the exact-match lookup can hit", () => {
    expect(
      extractMenuRestId({
        restaurants: [{ details: { menusharingcode: `  ${REST}  ` } }],
      })
    ).toBe(REST);
  });

  it("skips a whitespace-only nested code and uses the next entry", () => {
    expect(
      extractMenuRestId({
        restaurants: [
          { details: { menusharingcode: "   " } },
          { details: { menusharingcode: REST } },
        ],
      })
    ).toBe(REST);
  });

  it("still prefers an explicit top-level rest_id over the nested code", () => {
    expect(
      extractMenuRestId({
        rest_id: "explicit_code",
        restaurants: [{ details: { menusharingcode: REST } }],
      })
    ).toBe("explicit_code");
  });

  it("still refuses conflicting top-level outlet ids", () => {
    expect(extractMenuRestId({ rest_id: "a", restId: "b" })).toBeNull();
  });
});

describe("partial feed — unresolved add-on groups never drop stored customizations", () => {
  it("preserves stored add-on groups when addongroups is absent from the feed", async () => {
    seedProductWithCustomizations();
    await syncPetpoojaMenu(BRANCH, undefined, {
      success: "1",
      // Partial feed: item declares addon group 17259, catalogue omitted.
      items: [variationItemWithAddon()],
    });
    expect(product("v1").price).toBe(200); // the merge itself still landed
    expect(product("v1").customizations).toEqual(STORED_CUSTOMIZATIONS);
  });

  it("preserves stored add-on groups when the declared group carries no usable options", async () => {
    seedProductWithCustomizations();
    await syncPetpoojaMenu(BRANCH, undefined, {
      success: "1",
      // Truncated feed: the group shell arrived, its option rows did not.
      addongroups: [
        { addongroupid: "17259", addongroup_name: "Soft Drinks", addongroupitems: [] },
      ],
      items: [variationItemWithAddon()],
    });
    expect(product("v1").price).toBe(200);
    expect(product("v1").customizations).toEqual(STORED_CUSTOMIZATIONS);
  });

  it("writes the resolved customizations when the add-on catalogue is complete (control)", async () => {
    seedProductWithCustomizations();
    await syncPetpoojaMenu(BRANCH, undefined, {
      success: "1",
      addongroups: [
        {
          addongroupid: "17259",
          addongroup_name: "Soft Drinks",
          addongroupitems: [
            { addonitemid: "93021", addonitem_name: "Coke", addonitem_price: "10", active: "1" },
          ],
        },
      ],
      items: [variationItemWithAddon()],
    });
    const groups = product("v1").customizations;
    expect(groups.some((g: any) => g.kind === "variation")).toBe(true);
    expect(groups.some((g: any) => g.kind === "addon" && g.id === "17259")).toBe(true);
    expect(groups.find((g: any) => g.kind === "addon").options).toEqual([
      { id: "93021", name: "Coke", price: 10, isAvailable: true },
    ]);
  });
});
