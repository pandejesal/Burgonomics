import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Part M capture (owner decision 2026-11-01, M1 + M2).
 *
 * The mapper writes `products.customizations` in the shape the customer app
 * (menuService.mapToCustomizationGroups) and the pricing engine read, with the
 * VENDOR's own ids, so the POS relay can stop trusting the client's modifier
 * ids. A variation row decides "has variations" — never `itemallowvariation`
 * (the vendor's own sample has variations with the flag at "0"). The effective
 * base price is computed first and passed through the UNCHANGED
 * resolvePushStock, so a priced variation item is sellable.
 *
 * Fixture: the vendor's published Push Menu sample (not real data).
 */

const { savedDocs, mockDb } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: async () => ({
        id,
        exists: Object.prototype.hasOwnProperty.call(savedDocs, path),
        data: () => savedDocs[path],
      }),
      set: async (data: any, opts?: any) => {
        savedDocs[path] =
          opts?.merge && savedDocs[path] ? { ...savedDocs[path], ...data } : data;
      },
    };
  };
  const batch = {
    set: (ref: any, data: any, opts?: any) => {
      savedDocs[ref.path] =
        opts?.merge && savedDocs[ref.path] ? { ...savedDocs[ref.path], ...data } : data;
    },
    commit: async () => {},
  };
  const q = (): any => ({
    where: () => q(),
    orderBy: () => q(),
    limit: () => q(),
    startAfter: () => q(),
    get: async () => ({ empty: true, docs: [] }),
  });
  const mockDb: any = {
    collection: (col: string) => ({
      ...q(),
      doc: (id?: string) => docRef(col, id as string),
      add: async (data: any) => {
        savedDocs[`${col}/added_${Object.keys(savedDocs).length}`] = data;
      },
    }),
    batch: () => batch,
    getAll: async (...refs: any[]) => Promise.all(refs.map((r: any) => r.get())),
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
  syncPetpoojaMenu,
  resolvePetpoojaIsVeg,
  captureItemOrderType,
} from "../src/modules/petpooja/menuSyncWebhook";
import {
  buildItemCustomizationsDetailed,
  effectiveItemPrice,
  hasPricedVariation,
  scalarId,
  parseStrictFiniteNumber,
  variationAddonContract,
} from "../src/modules/petpooja/menuMapper";
import { calculateOrderPricing } from "../src/modules/payments/pricing.engine";

const fixture = JSON.parse(
  readFileSync(resolve(__dirname, "fixtures/petpooja-push-docsample.json"), "utf8")
).payload;

const BRANCH = "branch_m";
const realFixture = JSON.parse(readFileSync(resolve(__dirname, "fixtures/petpooja-push-real-20261101.json"), "utf8"));
const realEvidence =
  process.env.BURGONOMICS_PETPOOJA_MENU_PAYLOAD ??
  resolve(
    __dirname,
    "../../../staging-review-20261030/06-provider-evidence/petpooja-console/menu-push-payload.json"
  );
const product = (itemid: string) => savedDocs[`products/prod_${BRANCH}_${itemid}`];
const logs = () =>
  Object.keys(savedDocs)
    .filter((k) => k.startsWith("petpooja_sync_logs/"))
    .map((k) => savedDocs[k]);
const lastLog = () => logs()[logs().length - 1];

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  savedDocs[`branches/${BRANCH}`] = { petpoojaStoreId: "xxxxxx", packagingFee: 15 };
});

describe("M2 mapper", () => {
  it("pins the trimmed real push, including uniform variation-scoped add-ons and replay", async () => {
    await syncPetpoojaMenu(BRANCH, undefined, realFixture);
    expect(product("30674").customizations[0]).toMatchObject({ id: "17259", kind: "addon", minSelections: 1, maxSelections: 1, posGroupId: 17259 });
    expect(Number.isInteger(product("30674").customizations[0].posGroupId)).toBe(true);
    expect(product("30674").customizations[0].options.map((o: any) => [o.id, o.price])).toEqual([["93021",10],["93023",20],["93019",30],["93027",40],["93025",50]]);
    for (const [id, row, price] of [["30673","10657618",290],["30672","10657617",270]] as const) {
      expect(product(id).price).toBe(price);
      expect(product(id).customizations[0].options).toEqual([{ id: row, name: "Full [8 Pieces]", price: 0, absolutePrice: price, packingCharge: 0, isAvailable: true, posItemId: row, posVariationId: "14178" }]);
    }
    expect(product("30672").customizations[1]).toEqual(product("30674").customizations[0]);
    expect(savedDocs[`branches/${BRANCH}`].petpoojaTaxes).toEqual([{ id: "3928", name: "CGST", rate: 2.5 }, { id: "3929", name: "SGST", rate: 2.5 }]);
    // Owner decision 2026-12-16: menu prices are EX-GST, so ex-GST
    // (tax_inclusive:false) with resolvable captured rows is the SUPPORTED
    // shape and is NOT flagged unsupported.
    expect(product("30791")).toMatchObject({ price: 350, priceAvailable: true, packingCharge: 0, petpoojaItemTaxIds: ["3928","3929"], petpoojaTaxInclusive: false, petpoojaTaxUnsupported: false });
    expect(product("30791").customizations).toBeUndefined();
    expect(product("30768")).toMatchObject({ price: 0, priceAvailable: false, inStock: false });
    expect(lastLog()).toMatchObject({ addonGroupCount: 1, itemsAllowingAddons: 2, itemsAllowingVariations: 3, itemsWithVariationsDefined: 2, itemsWithVariationScopedAddons: 1, itemsWithUnsupportedVariationScopedAddons: 0 });
    const before = structuredClone(Object.fromEntries(Object.entries(savedDocs).filter(([k]) => k.startsWith("products/"))));
    await syncPetpoojaMenu(BRANCH, undefined, realFixture);
    expect(Object.fromEntries(Object.entries(savedDocs).filter(([k]) => k.startsWith("products/")))).toEqual(before);
  });

  it.each(["groups", "limits"])("fails closed when active variations disagree on %s", async (difference) => {
    const body = structuredClone(realFixture);
    const item = body.items.find((i: any) => i.itemid === "30672");
    const second = { ...structuredClone(item.variation[0]), id: "test-second-row" };
    if (difference === "groups") second.addon = [];
    else second.addon[0].addon_item_selection_min = "0";
    item.variation.push(second);
    // The vendor's `"2"` (Do Not Track) would otherwise KEEP the current state,
    // so this test states the item's stock explicitly to keep the disagreement
    // the only reason it is unsellable.
    item.in_stock = "1";
    await syncPetpoojaMenu(BRANCH, undefined, body);
    expect(product("30672").inStock).toBe(false);
    // Incomplete variation-scoped add-on contract: fail closed by writing NO
    // customizations this run (the complete next feed rewrites them) rather
    // than persisting an arbitrary variation's groups.
    expect(product("30672").customizations ?? []).toHaveLength(0);
    expect(lastLog().itemsWithUnsupportedVariationScopedAddons).toBe(1);
  });

  it("lifts identical limits across multiple active variations, ignoring inactive differences", async () => {
    const body = structuredClone(realFixture);
    const item = body.items.find((i: any) => i.itemid === "30672");
    item.variation.push({ ...structuredClone(item.variation[0]), id: "test-second-row" });
    item.variation.push({ ...structuredClone(item.variation[0]), id: "test-inactive-row", active: "0", addon: [] });
    await syncPetpoojaMenu(BRANCH, undefined, body);
    expect(product("30672").customizations[1]).toMatchObject({ id: "17259", minSelections: 1, maxSelections: 1 });
    expect(lastLog().itemsWithUnsupportedVariationScopedAddons).toBe(0);
  });

  it.skipIf(!existsSync(realEvidence))("maps the whole 166-item evidence payload and prints its census", async () => {
    const body = JSON.parse(readFileSync(realEvidence, "utf8").replace(/^\uFEFF/, ""));
    await syncPetpoojaMenu(BRANCH, undefined, body);
    const log = lastLog();
    const census = Object.fromEntries(Object.entries(log).filter(([k]) => /Count$|^items|rawInStockValues|packagingUnderstood/.test(k)));
    console.log("REAL_PUSH_CENSUS", JSON.stringify(census));
    expect(body.items).toHaveLength(166);
    expect(Object.keys(savedDocs).filter(k => k.startsWith("products/"))).toHaveLength(166);
    expect(log).toMatchObject({ addonGroupCount: 1, itemsAllowingAddons: 2, itemsAllowingVariations: 83, itemsWithVariationsDefined: 2, itemsWithVariationScopedAddons: 1, itemsWithUnsupportedVariationScopedAddons: 0, packagingUnderstood: true });
    expect(product("30672").customizations[1].posGroupId).toBe(17259);
  });
  it("29: item 118829149 maps to its two add-on groups with the doc's ids", async () => {
    await syncPetpoojaMenu(BRANCH, undefined, fixture);
    const groups = product("118829149").customizations;
    expect(groups).toHaveLength(2);
    expect(groups.map((g: any) => g.id)).toEqual(["135699", "135707"]);
    expect(groups.map((g: any) => g.posGroupId)).toEqual([135699, 135707]);
    expect(groups[0]).toMatchObject({
      name: "Add Beverage",
      kind: "addon",
      minSelections: 0,
      maxSelections: 1,
    });
    expect(groups[0].options).toEqual([
      { id: "1150783", name: "Mojito", price: 0, isAvailable: true },
      { id: "1150784", name: "Hazelnut Mocha", price: 10, isAvailable: true },
    ]);
    expect(groups[1].options.map((o: any) => o.id)).toEqual([
      "1150810",
      "1150811",
      "1150812",
      "1150813",
    ]);
    expect(groups[1].maxSelections).toBe(4);
  });

  it("30: the doc-sample variation gives options 7765862/7765097, base 140, deltas 0/20", async () => {
    await syncPetpoojaMenu(BRANCH, undefined, fixture);
    const item = product("7765809");
    expect(item.price).toBe(140);
    expect(item.priceAvailable).toBe(true);

    const groups = item.customizations;
    expect(groups).toHaveLength(1);
    const variation = groups[0];
    expect(variation).toMatchObject({
      id: "variation",
      kind: "variation",
      minSelections: 1,
      maxSelections: 1,
    });
    expect(variation.options).toEqual([
      {
        id: "7765862",
        name: "3Pieces",
        price: 0,
        absolutePrice: 140,
        packingCharge: 20,
        isAvailable: true,
        posItemId: "7765862",
        posVariationId: "89058",
      },
      {
        id: "7765097",
        name: "6Pieces",
        price: 20,
        absolutePrice: 160,
        packingCharge: 20,
        isAvailable: true,
        posItemId: "7765097",
        posVariationId: "89059",
      },
    ]);
  });

  it("writes no customizations for a plain item (never wipes a partner value)", async () => {
    await syncPetpoojaMenu(BRANCH, undefined, fixture);
    // 118829149 has add-ons, 7765809 variations; add a plain item.
    const plain = JSON.parse(JSON.stringify(fixture));
    plain.items = [
      {
        itemid: "999",
        itemname: "Plain",
        item_categoryid: "500773",
        price: "50",
        in_stock: "1",
        itemallowaddon: "0",
        itemallowvariation: "0",
        addon: [],
        variation: [],
      },
    ];
    await syncPetpoojaMenu(BRANCH, undefined, plain);
    expect(product("999").customizations).toBeUndefined();
  });

  it("keeps inactive options listed with isAvailable:false", async () => {
    const off = JSON.parse(JSON.stringify(fixture));
    off.addongroups[0].addongroupitems[1].active = "0";
    await syncPetpoojaMenu(BRANCH, undefined, off);
    const options = product("118829149").customizations[0].options;
    expect(options[1]).toMatchObject({ id: "1150784", isAvailable: false, price: 10 });
  });

  it("keeps an option whose feed omits `active` AVAILABLE, like its group", async () => {
    // An absent flag is "not marked inactive" for the group; treating the same
    // absence as unavailable on an option made the option unselectable and a
    // min-selection group forced the whole ITEM unsellable.
    const omitted = JSON.parse(JSON.stringify(fixture));
    delete omitted.addongroups[0].addongroupitems[1].active;
    await syncPetpoojaMenu(BRANCH, undefined, omitted);
    const options = product("118829149").customizations[0].options;
    expect(options[1]).toMatchObject({ id: "1150784", isAvailable: true, price: 10 });
  });

  it("a truncated add-on group (no usable options) is not emitted, so a required group cannot block ordering", async () => {
    const truncated = JSON.parse(JSON.stringify(fixture));
    // The group shell survived the feed cut but its option rows did not.
    truncated.addongroups[0].addongroupitems = [];
    // Required attachment: an emitted empty group would fail pricing for every
    // order of this item.
    for (const item of truncated.items) {
      for (const attachment of Array.isArray(item.addon) ? item.addon : []) {
        attachment.addon_item_selection_min = "1";
      }
    }

    await syncPetpoojaMenu(BRANCH, undefined, truncated);

    const groups = product("118829149").customizations ?? [];
    expect(groups.every((group: any) => group.kind !== "addon")).toBe(true);
    const priced = await calculateOrderPricing({
      items: [
        {
          id: "l1",
          productId: `prod_${BRANCH}_118829149`,
          name: "Veg Loaded Pizza",
          price: 100,
          quantity: 1,
        },
      ],
      branchId: BRANCH,
      orderType: "takeaway",
    });
    expect(priced.foodSubtotal).toBe(100);
  });

  it("33: customer-shape round trip — mapToCustomizationGroups output prices through the engine", async () => {
    await syncPetpoojaMenu(BRANCH, undefined, fixture);
    const stored = product("118829149");
    savedDocs[`products/prod_${BRANCH}_118829149`] = {
      ...stored,
      inStock: true,
    };

    // Faithful copy of customer menuService.mapToCustomizationGroups
    // (src/features/menu/services/menuService.ts:86-108). The customer repo's
    // own suite cannot run here; noted for the owner.
    const mapToCustomizationGroups = (raw: any[]) =>
      raw.map((group) => ({
        id: group.id?.toString() || group.addon_group_id || "",
        name: group.name || group.addon_group_name || "Options",
        options: (group.options || []).map((opt: any) => ({
          id: opt.id?.toString() || opt.optionId || "",
          name: opt.name || "",
          priceDelta: typeof opt.price === "number" ? opt.price : parseFloat(opt.price) || 0,
        })),
      }));
    const groups = mapToCustomizationGroups(stored.customizations);
    const cheese = groups[1].options.find((o: any) => o.name === "Cheese");
    expect(cheese).toMatchObject({ id: "1150813", priceDelta: 10 });

    // The customer displays 100 + 10; the engine (catalog option pricing,
    // PAY-16) must agree.
    const priced = await calculateOrderPricing({
      items: [
        {
          id: "l1",
          productId: `prod_${BRANCH}_118829149`,
          name: "Veg Loaded Pizza",
          price: 110,
          quantity: 1,
          customizations: [{ id: cheese.id, name: "Cheese", price: cheese.priceDelta }],
        },
      ],
      branchId: BRANCH,
      orderType: "takeaway",
    });
    expect(priced.foodSubtotal).toBe(110);
  });

  it("34: the real 17 Oct shape is unchanged — no add-ons, flagged variations with none defined", async () => {
    const real = {
      success: "1",
      restaurants: [{ details: { menusharingcode: "xxxxxx" } }],
      addongroups: [],
      items: [
        {
          itemid: "30792",
          itemname: "Unpriced variation item",
          item_categoryid: "500773",
          price: "0",
          in_stock: "2",
          itemallowaddon: "0",
          itemallowvariation: "1",
          variation: [],
          addon: [],
        },
      ],
    };
    await syncPetpoojaMenu(BRANCH, undefined, real);
    const item = product("30792");
    expect(item.customizations).toBeUndefined();
    expect(item.price).toBe(0);
    expect(item.priceAvailable).toBe(false);
    // The price guard outranks the flag: an unpriced item is never sellable,
    // including under §22 "Do Not Track" ("2").
    expect(item.inStock).toBe(false);

    const log = lastLog();
    expect(log.addonGroupCount).toBe(0);
    expect(log.itemsAllowingAddons).toBe(0);
    expect(log.itemsAllowingVariations).toBe(1);
    expect(log.itemsWithVariationsDefined).toBe(0);
  });

  it("34b: a variation item priced ONLY by its variations becomes sellable through resolvePushStock", async () => {
    const varied = {
      success: "1",
      restaurants: [{ details: { menusharingcode: "xxxxxx" } }],
      addongroups: [],
      items: [
        {
          itemid: "7765809",
          itemname: "Garlic Bread",
          item_categoryid: "500773",
          price: "0", // raw item price is 0; the variations carry the money
          in_stock: "1",
          itemallowaddon: "0",
          itemallowvariation: "1",
          variation: [
            { id: "1", variationid: "11", name: "3Pieces", price: "140", active: "1" },
            { id: "2", variationid: "22", name: "6Pieces", price: "160", active: "1" },
          ],
          addon: [],
        },
      ],
    };
    await syncPetpoojaMenu(BRANCH, undefined, varied);
    const item = product("7765809");
    expect(item.price).toBe(140);
    expect(item.priceAvailable).toBe(true);
    expect(item.inStock).toBe(true);
  });
});

describe("#23 mapper hazards — strict scalars, dedupe, limits", () => {
  const addonIndex = (groups: any[]) =>
    new Map(groups.map((g) => [String(g.addongroupid), g]));

  it("strict scalar helpers reject corrupt shapes without 0-coercion", () => {
    expect(scalarId(" 12 ")).toBe("12");
    expect(scalarId(12)).toBe("12");
    expect(scalarId("")).toBeNull();
    expect(scalarId("  ")).toBeNull();
    expect(scalarId({ id: 1 })).toBeNull();
    expect(scalarId([1])).toBeNull();
    expect(scalarId(true)).toBeNull();
    expect(parseStrictFiniteNumber("")).toBeNull();
    expect(parseStrictFiniteNumber("  ")).toBeNull();
    expect(parseStrictFiniteNumber(true)).toBeNull();
    expect(parseStrictFiniteNumber([5])).toBeNull();
    expect(parseStrictFiniteNumber({ v: 5 })).toBeNull();
    expect(parseStrictFiniteNumber(Number.NaN)).toBeNull();
    expect(parseStrictFiniteNumber(Number.POSITIVE_INFINITY)).toBeNull();
    expect(parseStrictFiniteNumber(" 12.5 ")).toBe(12.5);
    expect(parseStrictFiniteNumber(0)).toBe(0);
  });

  it("variation rows filter to usable active priced rows; duplicate ids first-wins", () => {
    const item = {
      price: "999",
      variation: [
        { id: "1", variationid: "11", name: "Small", price: "100", active: "1" },
        { id: "2", variationid: "12", name: "Inactive", price: "50", active: "0" },
        { id: { bad: true }, variationid: "13", name: "ObjectId", price: "10", active: "1" },
        { id: "3", variationid: "14", name: "BlankPrice", price: "", active: "1" },
        { id: "4", variationid: "15", name: "BoolPrice", price: true, active: "1" },
        { id: "5", variationid: "16", name: "NegPrice", price: "-5", active: "1" },
        { id: "1", variationid: "99", name: "Duplicate", price: "999", active: "1" },
        { id: 6, variationid: 17, name: "  Large  ", price: " 120 ", active: "1" },
      ],
    };
    const { groups, census } = buildItemCustomizationsDetailed(item, new Map());
    expect(groups).toHaveLength(1);
    expect(groups![0].options.map((o: any) => [o.id, o.name, o.price, o.absolutePrice])).toEqual([
      ["1", "Small", 0, 100],
      ["6", "Large", 20, 120],
    ]);
    expect(census).toMatchObject({
      variationDeclaredRows: 8,
      variationUsableOptions: 2,
      variationDroppedInactive: 1,
      variationDroppedInvalidId: 1,
      variationDroppedInvalidPrice: 3,
      variationDuplicateOptionIdsDropped: 1,
      variationDeclaredButUnusable: false,
      forceItemUnsellable: false,
    });
    expect(effectiveItemPrice(item)).toBe(100);
    expect(hasPricedVariation(item)).toBe(true);
  });

  it("declared-but-unusable variations emit no group and price at 0, never the raw base", () => {
    const item = {
      price: "100",
      variation: [
        { id: "1", name: "Off", price: "80", active: "0" },
        { id: ["2"], name: "ArrayId", price: "90", active: "1" },
        { id: "3", name: "GarbagePrice", price: "abc", active: "1" },
      ],
    };
    const { groups, census } = buildItemCustomizationsDetailed(item, new Map());
    expect(groups).toBeNull();
    expect(census.variationDeclaredButUnusable).toBe(true);
    expect(census.forceItemUnsellable).toBe(true);
    expect(effectiveItemPrice(item)).toBe(0);
    expect(hasPricedVariation(item)).toBe(false);
  });

  it("the variation minimum is a loop (huge row sets cannot RangeError)", () => {
    const rows: any[] = Array.from({ length: 20000 }, (_, i) => ({
      id: `r${i}`, name: "x", price: "999", active: "1",
    }));
    rows[0] = { id: "cheap", name: "Cheap", price: "42", active: "1" };
    expect(effectiveItemPrice({ price: "0", variation: rows })).toBe(42);
  });

  it("addon group active flag is honoured; absent flag asserts nothing", () => {
    const option = { addonitemid: "a1", addonitem_name: "Extra", addonitem_price: "5", active: "1" };
    const item = { price: "100", variation: [], addon: [{ addon_group_id: "12345", addon_item_selection_min: "1", addon_item_selection_max: "1" }] };

    const inactive = buildItemCustomizationsDetailed(
      item,
      addonIndex([{ addongroupid: "12345", active: "0", addongroup_name: "G", addongroupitems: [option] }])
    );
    expect(inactive.groups).toBeNull();
    expect(inactive.census.addonGroupsSkippedInactive).toBe(1);
    expect(inactive.census.forceItemUnsellable).toBe(false);
    expect(inactive.census.addonAttachmentsUnresolved).toBe(0);

    const absent = buildItemCustomizationsDetailed(
      item,
      addonIndex([{ addongroupid: "12345", addongroup_name: "G", addongroupitems: [option] }])
    );
    expect(absent.groups).toHaveLength(1);
    expect(absent.census.addonGroupsEmitted).toBe(1);
  });

  it("addon options dedupe first-wins and drop corrupt ids/prices (never free)", () => {
    const item = { price: "100", variation: [], addon: [{ addon_group_id: "12345", addon_item_selection_min: "0", addon_item_selection_max: "9" }] };
    const { groups, census } = buildItemCustomizationsDetailed(item, addonIndex([{
      addongroupid: "12345", active: "1", addongroup_name: "G",
      addongroupitems: [
        { addonitemid: "a1", addonitem_name: "First", addonitem_price: "10", active: "1" },
        { addonitemid: "a1", addonitem_name: "Second", addonitem_price: "99", active: "1" },
        { addonitemid: { bad: 1 }, addonitem_name: "ObjectId", addonitem_price: "1", active: "1" },
        { addonitemid: "a2", addonitem_name: "BlankPrice", addonitem_price: "", active: "1" },
        { addonitemid: "a3", addonitem_name: "ArrayPrice", addonitem_price: [5], active: "1" },
        { addonitemid: "a4", addonitem_name: "NegPrice", addonitem_price: "-1", active: "1" },
        { addonitemid: "a5", addonitem_name: "Off", addonitem_price: "7", active: "0" },
      ],
    }]));
    expect(groups![0].options).toEqual([
      { id: "a1", name: "First", price: 10, isAvailable: true },
      { id: "a5", name: "Off", price: 7, isAvailable: false },
    ]);
    expect(census).toMatchObject({
      addonDuplicateOptionIdsDropped: 1,
      addonOptionsDroppedInvalidId: 1,
      addonOptionsDroppedInvalidPrice: 3,
    });
  });

  const twoOptionGroup = {
    addongroupid: "12345", active: "1", addongroup_name: "G",
    addongroupitems: [
      { addonitemid: "a1", addonitem_name: "On", addonitem_price: "5", active: "1" },
      { addonitemid: "a2", addonitem_name: "Off", addonitem_price: "5", active: "0" },
    ],
  };
  const withLimits = (min: any, max: any) => ({
    price: "100", variation: [],
    addon: [{ addon_group_id: "12345", addon_item_selection_min: min, addon_item_selection_max: max }],
  });

  it.each([
    ["negative min", withLimits("-1", "1")],
    ["fractional min", withLimits("1.5", "2")],
    ["boolean min", withLimits(true, "2")],
    ["blank max", withLimits("0", "")],
    ["zero max", withLimits("0", "0")],
    ["max below min", withLimits("1", "0")],
  ])("invalid limits (%s) discard the group fail-closed and force unsellable", (_label, item) => {
    const { groups, census } = buildItemCustomizationsDetailed(item as any, addonIndex([twoOptionGroup]));
    expect(groups).toBeNull();
    expect(census.addonGroupsDroppedInvalidLimits).toBe(1);
    expect(census.forceItemUnsellable).toBe(true);
    expect(census.addonAttachmentsUnresolved).toBe(1);
  });

  it("min above AVAILABLE options is unsatisfiable; max above the count clamps", () => {
    // Only ONE of the two options is available: min 2 can never be met.
    const unsat = buildItemCustomizationsDetailed(withLimits("2", "2"), addonIndex([twoOptionGroup]));
    expect(unsat.groups).toBeNull();
    expect(unsat.census.requiredAddonUnsatisfiableGroups).toBe(1);
    expect(unsat.census.addonGroupsDroppedInvalidLimits).toBe(0);
    expect(unsat.census.forceItemUnsellable).toBe(true);

    const clamped = buildItemCustomizationsDetailed(withLimits("1", "99"), addonIndex([twoOptionGroup]));
    expect(clamped.groups![0]).toMatchObject({ minSelections: 1, maxSelections: 2 });
    expect(clamped.census.addonLimitValuesClamped).toBe(1);
    expect(clamped.census.forceItemUnsellable).toBe(false);

    const absent = buildItemCustomizationsDetailed(
      { price: "100", variation: [], addon: [{ addon_group_id: "12345" }] },
      addonIndex([twoOptionGroup])
    );
    expect(absent.groups![0]).toMatchObject({ minSelections: 0, maxSelections: 2 });
  });

  it("variation-addon contract: absent min == explicit 0; corrupt agreement stays comparable", () => {
    const mk = (addon: any[]) => ({
      variation: [
        { id: "1", price: "100", active: "1", addon },
        { id: "2", price: "110", active: "1", addon: structuredClone(addon) },
      ],
    });
    const absentMin = variationAddonContract(mk([{ addon_group_id: "12345", addon_item_selection_max: "1" }]) as any);
    expect(absentMin.unsupported).toBe(false);
    expect(absentMin.attachments[0].addon_item_selection_min).toBe(0);

    const item = mk([{ addon_group_id: "12345", addon_item_selection_min: "0", addon_item_selection_max: "1" }]);
    (item.variation[1].addon as any[])[0] = { addon_group_id: "12345", addon_item_selection_max: "1" };
    expect(variationAddonContract(item as any).unsupported).toBe(false);

    const corrupt = variationAddonContract(mk([{ addon_group_id: "12345", addon_item_selection_min: "abc", addon_item_selection_max: "1" }]) as any);
    expect(corrupt.unsupported).toBe(false); // agreed corrupt limit: discarded strictly downstream
    const { census } = buildItemCustomizationsDetailed(
      { price: "100", variation: [{ id: "1", price: "100", active: "1", addon: [{ addon_group_id: "12345", addon_item_selection_min: "abc", addon_item_selection_max: "1" }] }], addon: [] },
      addonIndex([twoOptionGroup])
    );
    expect(census.addonGroupsDroppedInvalidLimits).toBe(1);
    expect(census.forceItemUnsellable).toBe(true);
  });

  it("names are trimmed/capped and non-scalars never stringify into the doc", () => {
    const item = {
      price: "100",
      variation: [{ id: "1", name: { bad: 1 }, price: "100", active: "1" }],
      addon: [],
    };
    const { groups } = buildItemCustomizationsDetailed(item, new Map());
    expect(groups![0].options[0].name).toBe("");

    const longName = "x".repeat(400);
    const item2 = {
      price: "100",
      variation: [{ id: "1", name: longName, price: "100", active: "1" }],
      addon: [],
    };
    const out2 = buildItemCustomizationsDetailed(item2, new Map());
    expect(out2.groups![0].options[0].name).toHaveLength(256);
  });
});

describe("#23 sync-level hazards — veg, ordertype, tax flag, unsellable", () => {
  const bodyWith = (items: any[], extra: any = {}) => ({
    success: "1",
    restaurants: [{ details: { menusharingcode: "xxxxxx" } }],
    categories: [{ categoryid: "cat_1", categoryname: "Mains" }],
    ...extra,
    items,
  });
  const plain = (itemid: string, extra: any = {}) => ({
    itemid, itemname: `Item ${itemid}`, item_categoryid: "cat_1",
    price: "100", in_stock: "1", ...extra,
  });

  it("resolvePetpoojaIsVeg: absent == empty == unknown; only evidenced codes claim", () => {
    expect(resolvePetpoojaIsVeg(undefined)).toBeNull();
    expect(resolvePetpoojaIsVeg(null)).toBeNull();
    expect(resolvePetpoojaIsVeg("")).toBeNull();
    expect(resolvePetpoojaIsVeg("   ")).toBeNull();
    expect(resolvePetpoojaIsVeg("1")).toBe(true);
    expect(resolvePetpoojaIsVeg(1)).toBe(true);
    expect(resolvePetpoojaIsVeg("2")).toBe(false);
    expect(resolvePetpoojaIsVeg("0")).toBe(false);
    expect(resolvePetpoojaIsVeg("7")).toBeNull();
    expect(resolvePetpoojaIsVeg(true)).toBeNull();
    expect(resolvePetpoojaIsVeg({ v: 1 })).toBeNull();
  });

  it("isVeg unknown stays null (never veg) and is censused", async () => {
    await syncPetpoojaMenu(BRANCH, undefined, bodyWith([
      plain("veg_absent"),
      plain("veg_empty", { item_attributeid: "" }),
      plain("veg_yes", { item_attributeid: "1" }),
      plain("veg_no", { item_attributeid: "2" }),
      plain("veg_mystery", { item_attributeid: "7" }),
    ]));
    expect(product("veg_absent").isVeg).toBeNull();
    expect(product("veg_empty").isVeg).toBeNull();
    expect(product("veg_yes").isVeg).toBe(true);
    expect(product("veg_no").isVeg).toBe(false);
    expect(product("veg_mystery").isVeg).toBeNull();
    expect(lastLog().itemsVegUnknownCount).toBe(3);
  });

  it("item_ordertype is captured as metadata + census, and never gates stock", () => {
    expect(captureItemOrderType("1,2,3")).toBe("1,2,3");
    expect(captureItemOrderType(2)).toBe("2");
    expect(captureItemOrderType({ bad: 1 })).toBeNull();
    expect(captureItemOrderType([1])).toBeNull();
    expect(captureItemOrderType(true)).toBeNull();
    expect(captureItemOrderType("  ")).toBeNull();
  });

  it("petpoojaItemOrderType lands on the doc, censused, item stays sellable", async () => {
    await syncPetpoojaMenu(BRANCH, undefined, bodyWith([
      plain("ot1", { item_ordertype: "1,2,3" }),
      plain("ot2", { item_ordertype: 2 }),
      plain("ot3", { item_ordertype: { bad: 1 } }),
      plain("ot4"),
    ]));
    expect(product("ot1").petpoojaItemOrderType).toBe("1,2,3");
    expect(product("ot1").inStock).toBe(true);
    expect(product("ot2").petpoojaItemOrderType).toBe("2");
    expect(product("ot3").petpoojaItemOrderType).toBeNull();
    expect(product("ot4").petpoojaItemOrderType).toBeNull();
    expect(lastLog()).toMatchObject({
      itemsWithPetpoojaItemOrderType: 2,
      petpoojaItemOrderTypeValues: { "1,2,3": 1, "2": 1 },
    });
  });

  it("petpoojaTaxUnsupported: ex-GST=false supported; inclusive=true/null/unresolved flagged", async () => {
    await syncPetpoojaMenu(BRANCH, undefined, bodyWith([
      plain("tax_incl", { tax_inclusive: true, item_tax: "T1" }),
      plain("tax_excl", { tax_inclusive: false, item_tax: "T1" }),
      plain("tax_excl_unresolved", { tax_inclusive: false, item_tax: "T9" }),
      plain("tax_undecodable", { tax_inclusive: "yes", item_tax: "T1" }),
      plain("tax_unresolved", { tax_inclusive: true, item_tax: "T9" }),
      plain("tax_none"),
    ], { taxes: [{ id: "T1", taxname: "CGST", tax: "2.5" }] }));
    expect(product("tax_incl")).toMatchObject({ petpoojaTaxInclusive: true, petpoojaTaxUnsupported: true });
    expect(product("tax_excl")).toMatchObject({ petpoojaTaxInclusive: false, petpoojaTaxUnsupported: false });
    expect(product("tax_excl_unresolved")).toMatchObject({ petpoojaTaxInclusive: false, petpoojaTaxUnsupported: true });
    expect(product("tax_undecodable")).toMatchObject({ petpoojaTaxInclusive: null, petpoojaTaxUnsupported: true });
    expect(product("tax_unresolved")).toMatchObject({ petpoojaTaxInclusive: true, petpoojaTaxUnsupported: true });
    expect(product("tax_none").petpoojaTaxUnsupported).toBe(true);
    expect(lastLog()).toMatchObject({
      itemsTaxInclusiveTrueCount: 2,
      itemsTaxInclusiveFalseCount: 2,
      itemsTaxInclusiveUnknownCount: 2,
      itemsTaxUnsupportedCount: 5,
      itemTaxIdsUnresolvableCount: 2,
    });
  });

  it("ex-GST item with an unresolved item_tax id is not flagged when no tax catalogue was captured", async () => {
    await syncPetpoojaMenu(BRANCH, undefined, bodyWith([
      plain("tax_excl_nocat", { tax_inclusive: false, item_tax: "T9" }),
    ]));
    expect(product("tax_excl_nocat")).toMatchObject({
      petpoojaTaxInclusive: false,
      petpoojaTaxUnsupported: false,
      petpoojaItemTaxIds: ["T9"],
    });
    expect(lastLog()).toMatchObject({
      itemsTaxInclusiveFalseCount: 1,
      itemsTaxUnsupportedCount: 0,
      itemTaxIdsUnresolvableCount: 1,
    });
  });

  it("declared-but-unusable variations sync unpriced + unsellable with census", async () => {
    await syncPetpoojaMenu(BRANCH, undefined, bodyWith([
      plain("var_dead", {
        price: "100",
        variation: [{ id: "1", variationid: "11", name: "Off", price: "80", active: "0" }],
      }),
    ]));
    const item = product("var_dead");
    expect(item.price).toBe(0);
    expect(item.priceAvailable).toBe(false);
    expect(item.inStock).toBe(false);
    expect(item.customizations).toBeUndefined();
    expect(lastLog()).toMatchObject({
      variationDeclaredButUnusableCount: 1,
      itemsForcedUnsellableByCustomizationHazards: 1,
    });
  });

  it("a required addon group nobody can satisfy syncs unsellable with census", async () => {
    await syncPetpoojaMenu(BRANCH, undefined, bodyWith([
      plain("addon_unsat", {
        addon: [{ addon_group_id: "12345", addon_item_selection_min: "2", addon_item_selection_max: "2" }],
      }),
    ], {
      addongroups: [{
        addongroupid: "12345", active: "1", addongroup_name: "G",
        addongroupitems: [
          { addonitemid: "a1", addonitem_name: "On", addonitem_price: "5", active: "1" },
          { addonitemid: "a2", addonitem_name: "Off", addonitem_price: "5", active: "0" },
        ],
      }],
    }));
    const item = product("addon_unsat");
    expect(item.inStock).toBe(false);
    expect(item.priceAvailable).toBe(true);
    expect(item.customizations).toBeUndefined();
    expect(lastLog()).toMatchObject({
      requiredAddonUnsatisfiableGroupCount: 1,
      itemsForcedUnsellableByCustomizationHazards: 1,
    });
  });
});
