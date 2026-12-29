import { describe, expect, it, vi } from "vitest";

/**
 * Server parity with customer `menuService.mapToCustomizationGroups` and
 * `customizerSelection` for option-group/option availability flags and
 * effective `maxSelect`.
 */
vi.mock("../src/core/firebase", () => ({ db: null }));
vi.mock("firebase-admin", () => {
  const firestore: any = vi.fn(() => null);
  firestore.FieldValue = { serverTimestamp: () => "TS" };
  return {
    default: { firestore, apps: [{ name: "mock" }], initializeApp: vi.fn() },
    firestore,
    apps: [{ name: "mock" }],
    initializeApp: vi.fn(),
  };
});
vi.mock("firebase-admin/app", () => ({ default: { apps: [{ name: "mock" }], initializeApp: vi.fn() }, apps: [{ name: "mock" }], initializeApp: vi.fn() }));
vi.mock("firebase-admin/firestore", () => {
  const firestore: any = vi.fn(() => null);
  firestore.FieldValue = { serverTimestamp: () => "TS" };
  return { firestore, FieldValue: firestore.FieldValue, default: firestore };
});

import {
  applyCatalogBasePrice,
  catalogOptionPrices,
  computeSnapshotPricing,
  resolveCatalogLinePrice,
  validateOptionSelections,
} from "../src/modules/payments/pricing.engine";

const branchConfig = {
  packagingFee: 15,
  branchPackagingFee: 15,
  packaging: null,
  monthlyFeePaise: 250_000,
} as any;

function line(ids: string[]) {
  return {
    id: "l1",
    productId: "p1",
    name: "Burger",
    price: 100,
    quantity: 1,
    customizations: ids.map((id) => ({ id, name: id, price: 0 })),
  } as any;
}

const FOUR_OPTIONS = [
  { id: "o1", name: "One", price: 10 },
  { id: "o2", name: "Two", price: 20 },
  { id: "o3", name: "Three", price: 30 },
  { id: "o4", name: "Four", price: 40 },
];

describe("group/option availability flag parity with menuService", () => {
  it.each([
    { isAvailable: false },
    { inStock: false },
    { available: false },
    { disabled: true },
  ])("group flag %j makes every selected option 422 ITEM_OPTION_UNAVAILABLE and unpriceable", (groupFlags) => {
    const groups = [{ id: "g1", name: "Extras", ...groupFlags, options: FOUR_OPTIONS }];
    expect(() => validateOptionSelections(line(["o1"]), groups)).toThrowError(
      expect.objectContaining({ statusCode: 422, code: "ITEM_OPTION_UNAVAILABLE" })
    );
    // Even though catalogOptionPrices can look the option up, pricing runs
    // validateOptionSelections first and refuses it with UNAVAILABLE (never a charge).
    expect(catalogOptionPrices(groups)?.get("o1")).toBe(10);
    expect(() => applyCatalogBasePrice(line(["o1"]), 100, groups)).toThrowError(
      expect.objectContaining({ statusCode: 422, code: "ITEM_OPTION_UNAVAILABLE" })
    );
    expect(() =>
      computeSnapshotPricing({
        items: [line(["o1"])],
        orderType: "takeaway",
        branchId: "b1",
        products: new Map([["p1", { price: 100, inStock: true, customizations: groups }]]),
        branchConfig,
      })
    ).toThrowError(expect.objectContaining({ statusCode: 422, code: "ITEM_OPTION_UNAVAILABLE" }));
  });

  it.each([
    { isAvailable: false },
    { outOfStock: true },
    { inStock: false },
    { available: false },
    { disabled: true },
  ])("option flag %j refuses the selected option with 422 ITEM_OPTION_UNAVAILABLE", (optionFlags) => {
    const groups = [
      {
        id: "g1",
        minSelections: 0,
        maxSelections: 2,
        options: [{ ...FOUR_OPTIONS[0], ...optionFlags }, FOUR_OPTIONS[1]],
      },
    ];
    expect(() => resolveCatalogLinePrice(line(["o1"]), 100, groups)).toThrowError(
      expect.objectContaining({ statusCode: 422, code: "ITEM_OPTION_UNAVAILABLE" })
    );
  });

  it("does NOT reject omitted/null flags or non-boolean values the client treats as available", () => {
    const groups = [
      {
        id: "g1",
        maxSelections: 4,
        isAvailable: true,
        disabled: false,
        available: true,
        // group.inStock omitted: client groupUnavailable only checks === false
        options: [
          { id: "o1", name: "No inStock", price: 10 },
          { id: "o2", name: "Null inStock", price: 20, inStock: null },
          { id: "o3", name: "outOfStock false", price: 30, outOfStock: false },
          { id: "o4", name: "String false", price: 40, inStock: "false" },
        ],
      },
      {
        id: "g2",
        inStock: undefined,
        isAvailable: undefined,
        available: undefined,
        disabled: undefined,
        options: [{ id: "g2o1", name: "G2", price: 5 }],
      },
    ];
    const priced = resolveCatalogLinePrice(
      {
        ...line(["o1", "o2", "o3", "o4"]),
        modifiers: [{ id: "g2o1", name: "G2", priceDelta: 5 }],
      },
      100,
      groups
    );
    expect(priced.unitPrice).toBe(205); // 100 + 10 + 20 + 30 + 40 + 5
  });

  it("uses consistent catalog option identity across validation and pricing (optionId fallback, unavailable group)", () => {
    const groups = [
      {
        id: "g_unavail",
        disabled: true,
        options: [{ id: "", optionId: "opt_alt", name: "Alt", price: 12 }],
      },
    ];
    expect(() => validateOptionSelections(line(["opt_alt"]), groups)).toThrowError(
      expect.objectContaining({ statusCode: 422, code: "ITEM_OPTION_UNAVAILABLE" })
    );
    expect(() => applyCatalogBasePrice(line(["opt_alt"]), 100, groups)).toThrowError(
      expect.objectContaining({ statusCode: 422, code: "ITEM_OPTION_UNAVAILABLE" })
    );

    const availableGroups = [
      {
        id: "g_avail",
        options: [{ id: "", optionId: "opt_alt", name: "Alt", price: 12 }],
      },
    ];
    expect(catalogOptionPrices(availableGroups)?.get("opt_alt")).toBe(12);
    expect(resolveCatalogLinePrice(line(["opt_alt"]), 100, availableGroups).unitPrice).toBe(112);
  });
});

describe("effective maxSelections parity with client maxSelect", () => {
  it.each([
    { label: "omitted max, min 0", group: {}, allowed: 1 },
    { label: "max 0, min omitted", group: { maxSelections: 0 }, allowed: 1 },
    { label: "negative max falls back to min/max(min,1)", group: { maxSelections: -4 }, allowed: 1 },
    { label: "NaN max falls back to 1", group: { maxSelections: Number.NaN }, allowed: 1 },
    { label: "max 0 with min 2 falls back to min", group: { maxSelections: 0, minSelections: 2 }, allowed: 2 },
    { label: "omitted max with min 3 falls back to min", group: { minSelections: 3 }, allowed: 3 },
    { label: "maxSelect alias honored when maxSelections null", group: { maxSelections: null, maxSelect: 2 }, allowed: 2 },
    { label: "explicit positive max 2", group: { maxSelections: 2 }, allowed: 2 },
    { label: "string max 2 coerced by client Number()", group: { maxSelections: "2" }, allowed: 2 },
    { label: "fractional max 0.5 -> selection single -> cap 1", group: { maxSelections: 0.5 }, allowed: 1 },
    { label: "fractional max 2.5 -> selection multi -> floor 2", group: { maxSelections: 2.5 }, allowed: 2 },
    { label: "Infinity max -> multi uncapped on client", group: { maxSelections: Infinity }, allowed: 4 },
  ])("$label (allowed = $allowed)", ({ group, allowed }) => {
    const groups = [{ id: "g_max", name: "Pick", ...group, options: FOUR_OPTIONS }];
    expect(() =>
      validateOptionSelections(line(FOUR_OPTIONS.slice(0, allowed).map((o) => o.id)), groups)
    ).not.toThrow();
    if (allowed < FOUR_OPTIONS.length) {
      expect(() =>
        validateOptionSelections(line(FOUR_OPTIONS.slice(0, allowed + 1).map((o) => o.id)), groups)
      ).toThrowError(expect.objectContaining({ statusCode: 422, code: "ITEM_OPTION_LIMIT" }));
    }
  });

  it("counts distinct ids across customizations and modifiers together against the effective cap", () => {
    const groups = [{ id: "g_max", maxSelections: 0, options: FOUR_OPTIONS }];
    // Same option twice counts once (client set semantics) -> allowed.
    expect(() =>
      validateOptionSelections(
        {
          ...line(["o1"]),
          modifiers: [{ id: "o1", name: "One", priceDelta: 10 }],
        },
        groups
      )
    ).not.toThrow();
    // Two distinct options in a max-0 group exceed client's cap of 1.
    expect(() =>
      validateOptionSelections(
        {
          ...line(["o1"]),
          modifiers: [{ id: "o2", name: "Two", priceDelta: 20 }],
        },
        groups
      )
    ).toThrowError(expect.objectContaining({ statusCode: 422, code: "ITEM_OPTION_LIMIT" }));
  });
});
