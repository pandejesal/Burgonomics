import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Part P (owner decision 2026-11-01) — packaging comes from Petpooja.
 *
 * P1 capture: `syncPetpoojaMenu` stores the outlet's raw packaging contract on
 * branches/{id}.packaging (with an `understood` flag), and each item's
 * `item_packingcharges` on products.packingCharge (number, or null for "").
 * A push with no packaging keys, or a failed fetch, leaves what is stored.
 *
 * P4: the sync-log row carries the packaging/add-on/variation census.
 *
 * Hermetic: in-memory Firestore shim, no network.
 */

const { savedDocs, mockDb } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: async () => ({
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
  const query = (col: string): any => {
    const q: any = {
      where: () => q,
      orderBy: () => q,
      limit: () => q,
      startAfter: () => q,
      get: async () => ({
        empty: true,
        docs: [],
      }),
    };
    return q;
  };
  const mockDb: any = {
    collection: (col: string) => ({
      ...query(col),
      doc: (id?: string) => docRef(col, id as string),
      add: async (data: any) => {
        savedDocs[`${col}/added_${Object.keys(savedDocs).length}`] = data;
      },
    }),
    batch: () => batch,
  };
  return { savedDocs, mockDb };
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

import { syncPetpoojaMenu } from "../src/modules/petpooja/menuSyncWebhook";
import {
  interpretPackaging,
  selectRestaurantDetails,
  itemPackingCharge,
  MAX_PACKAGING_CHARGE_RUPEES,
} from "../src/modules/petpooja/packaging";

const fixture = JSON.parse(
  readFileSync(resolve(__dirname, "fixtures/petpooja-push-docsample.json"), "utf8")
).payload;

const BRANCH = "branch_demo";
const logs = () =>
  Object.keys(savedDocs)
    .filter((k) => k.startsWith("petpooja_sync_logs/"))
    .map((k) => savedDocs[k]);
const lastLog = () => logs()[logs().length - 1];

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  savedDocs[`branches/${BRANCH}`] = { petpoojaStoreId: "xxxxxx", name: "Demo" };
});

describe("P1 packaging capture", () => {
  it("captures real NONE/blank/blank as understood zero without a warning", async () => {
    const body = structuredClone(fixture);
    Object.assign(body.restaurants[0].details, { packaging_applicable_on: "NONE", packaging_charge: "", packaging_charge_type: "" });
    await syncPetpoojaMenu(BRANCH, undefined, body);
    expect(savedDocs[`branches/${BRANCH}`].packaging).toMatchObject({ applicableOn: "NONE", charge: 0, understood: true });
    expect(lastLog().packagingWarning).toBeFalsy();
  });
  it("captures the outlet packaging contract from a push", async () => {
    await syncPetpoojaMenu(BRANCH, undefined, fixture);
    const branch = savedDocs[`branches/${BRANCH}`];
    expect(branch.packaging).toMatchObject({
      source: "petpooja",
      applicableOn: "ORDER",
      charge: 20,
      chargeType: "",
      taxOnPacking: 1,
      pcTaxIds: "11213,20375",
      understood: true,
    });
    expect(branch.packaging.syncedAt).toBe("MOCK_TIMESTAMP");
  });

  it("captures item_packingcharges as a number, and \"\" as null", async () => {
    await syncPetpoojaMenu(BRANCH, undefined, fixture);
    expect(savedDocs[`products/prod_${BRANCH}_118829149`].packingCharge).toBeNull();
    // The variation item's own item_packingcharges is "" too; the variation
    // rows carry 20 and are mapped with the variation options (Part M).
    expect(savedDocs[`products/prod_${BRANCH}_7765809`].packingCharge).toBeNull();
  });

  it("captures a numeric item packing charge", async () => {
    const withCharge = JSON.parse(JSON.stringify(fixture));
    withCharge.items[0].item_packingcharges = "20";
    await syncPetpoojaMenu(BRANCH, undefined, withCharge);
    expect(savedDocs[`products/prod_${BRANCH}_118829149`].packingCharge).toBe(20);
  });

  it("23(packaging keys present but charge \"0\") is captured as zero, understood", async () => {
    const zero = JSON.parse(JSON.stringify(fixture));
    zero.restaurants[0].details.packaging_charge = "0";
    await syncPetpoojaMenu(BRANCH, undefined, zero);
    expect(savedDocs[`branches/${BRANCH}`].packaging).toMatchObject({
      charge: 0,
      understood: true,
    });
  });

  it("stores understood:false for a shape the vendor doc does not define", async () => {
    const odd = JSON.parse(JSON.stringify(fixture));
    odd.restaurants[0].details.packaging_applicable_on = "CART";
    odd.restaurants[0].details.packaging_charge_type = "P";
    await syncPetpoojaMenu(BRANCH, undefined, odd);
    const packing = savedDocs[`branches/${BRANCH}`].packaging;
    expect(packing.understood).toBe(false);
    expect(packing.applicableOn).toBe("CART");
    expect(packing.chargeType).toBe("P");
    // Raw charge still captured — the fallback decision is not made here.
    expect(packing.charge).toBe(20);
  });

  it("treats ITEM / F / FIXED / percent as NOT understood (undocumented in the vendor doc)", async () => {
    const cases: Array<Record<string, string>> = [
      { applicableOn: "ITEM", chargeType: "" },
      { applicableOn: "ORDER", chargeType: "F" },
      { applicableOn: "ORDER", chargeType: "FIXED" },
      { applicableOn: "ITEM", chargeType: "P" },
    ];
    for (const variant of cases) {
      const body = JSON.parse(JSON.stringify(fixture));
      body.restaurants[0].details.packaging_applicable_on = variant.applicableOn;
      body.restaurants[0].details.packaging_charge_type = variant.chargeType;
      await syncPetpoojaMenu(BRANCH, undefined, body);
      const packing = savedDocs[`branches/${BRANCH}`].packaging;
      expect(packing.understood).toBe(false);
      expect(packing.applicableOn).toBe(variant.applicableOn);
      expect(packing.chargeType).toBe(variant.chargeType);
      // The raw values are preserved for the operator/log;
      expect(packing.charge).toBe(20);
    }
  });

  it("27: a later push with no packaging keys leaves the stored value", async () => {
    await syncPetpoojaMenu(BRANCH, undefined, fixture);
    const before = savedDocs[`branches/${BRANCH}`].packaging;

    const noKeys = JSON.parse(JSON.stringify(fixture));
    delete noKeys.restaurants[0].details.packaging_applicable_on;
    delete noKeys.restaurants[0].details.packaging_charge;
    delete noKeys.restaurants[0].details.packaging_charge_type;
    delete noKeys.restaurants[0].details.calculatetaxonpacking;
    delete noKeys.restaurants[0].details.pc_taxes_id;
    await syncPetpoojaMenu(BRANCH, undefined, noKeys);

    expect(savedDocs[`branches/${BRANCH}`].packaging).toEqual(before);
    // D8: the warning for a keyless push is recorded on the sync log.
    expect(lastLog().packagingWarning).toBe("NO_PACKAGING_KEYS");
    expect(lastLog().packagingUnderstood).toBeNull();
  });

  it("#24: a tax-only push merges the tax fields into the stored contract without clobbering the charge", async () => {
    await syncPetpoojaMenu(BRANCH, undefined, fixture);
    expect(savedDocs[`branches/${BRANCH}`].packaging).toMatchObject({ charge: 20, pcTaxIds: "11213,20375" });

    const taxOnly = JSON.parse(JSON.stringify(fixture));
    delete taxOnly.restaurants[0].details.packaging_applicable_on;
    delete taxOnly.restaurants[0].details.packaging_charge;
    delete taxOnly.restaurants[0].details.packaging_charge_type;
    taxOnly.restaurants[0].details.calculatetaxonpacking = 0;
    taxOnly.restaurants[0].details.pc_taxes_id = "999";
    await syncPetpoojaMenu(BRANCH, undefined, taxOnly);

    const packing = savedDocs[`branches/${BRANCH}`].packaging;
    expect(packing).toMatchObject({
      applicableOn: "ORDER",
      charge: 20,
      chargeType: "",
      understood: true,
      taxOnPacking: 0,
      pcTaxIds: "999",
    });
    expect(lastLog()).toMatchObject({ packagingMoneyPresent: false, packagingTaxPresent: true });
  });

  it("#4: a partial money push (applicable_on, no charge) merges and preserves the stored charge/understood", async () => {
    await syncPetpoojaMenu(BRANCH, undefined, fixture);
    expect(savedDocs[`branches/${BRANCH}`].packaging).toMatchObject({ charge: 20, understood: true });

    const partial = JSON.parse(JSON.stringify(fixture));
    delete partial.restaurants[0].details.packaging_charge;
    delete partial.restaurants[0].details.packaging_charge_type;
    delete partial.restaurants[0].details.calculatetaxonpacking;
    delete partial.restaurants[0].details.pc_taxes_id;
    partial.restaurants[0].details.packaging_applicable_on = "NONE";
    await syncPetpoojaMenu(BRANCH, undefined, partial);

    const packing = savedDocs[`branches/${BRANCH}`].packaging;
    // Present field merged; absent charge key must NOT clobber the stored
    // contract with charge:null / understood:false.
    expect(packing).toMatchObject({
      applicableOn: "NONE",
      charge: 20,
      understood: true,
      taxOnPacking: 1,
      pcTaxIds: "11213,20375",
    });
    expect(lastLog()).toMatchObject({ packagingChargePresent: false, packagingPartialMerged: true });
  });

  it("#4: a partial push with NO stored contract writes nothing (no null-charge contract)", async () => {
    const partial = JSON.parse(JSON.stringify(fixture));
    delete partial.restaurants[0].details.packaging_charge;
    delete partial.restaurants[0].details.packaging_charge_type;
    delete partial.restaurants[0].details.calculatetaxonpacking;
    delete partial.restaurants[0].details.pc_taxes_id;
    await syncPetpoojaMenu(BRANCH, undefined, partial);
    expect(savedDocs[`branches/${BRANCH}`].packaging).toBeUndefined();
    expect(lastLog()).toMatchObject({ packagingChargePresent: false, packagingPartialMerged: false });
  });

  it("#4: tax-only merge overwrites ONLY the tax fields actually present", async () => {
    await syncPetpoojaMenu(BRANCH, undefined, fixture);

    // pc_taxes_id alone must not null taxOnPacking.
    const pcOnly = JSON.parse(JSON.stringify(fixture));
    delete pcOnly.restaurants[0].details.packaging_applicable_on;
    delete pcOnly.restaurants[0].details.packaging_charge;
    delete pcOnly.restaurants[0].details.packaging_charge_type;
    delete pcOnly.restaurants[0].details.calculatetaxonpacking;
    pcOnly.restaurants[0].details.pc_taxes_id = "555";
    await syncPetpoojaMenu(BRANCH, undefined, pcOnly);
    expect(savedDocs[`branches/${BRANCH}`].packaging).toMatchObject({
      charge: 20, taxOnPacking: 1, pcTaxIds: "555",
    });

    // calculatetaxonpacking alone must not null pcTaxIds.
    const flagOnly = JSON.parse(JSON.stringify(fixture));
    delete flagOnly.restaurants[0].details.packaging_applicable_on;
    delete flagOnly.restaurants[0].details.packaging_charge;
    delete flagOnly.restaurants[0].details.packaging_charge_type;
    delete flagOnly.restaurants[0].details.pc_taxes_id;
    flagOnly.restaurants[0].details.calculatetaxonpacking = 0;
    await syncPetpoojaMenu(BRANCH, undefined, flagOnly);
    expect(savedDocs[`branches/${BRANCH}`].packaging).toMatchObject({
      charge: 20, taxOnPacking: 0, pcTaxIds: "555",
    });
    expect(lastLog()).toMatchObject({ packagingTaxOnlyMerged: true, packagingPartialMerged: true });
  });

  it("#4: full replace happens only when the charge key is present", async () => {
    await syncPetpoojaMenu(BRANCH, undefined, fixture);
    const chargeOnly = JSON.parse(JSON.stringify(fixture));
    delete chargeOnly.restaurants[0].details.packaging_applicable_on;
    delete chargeOnly.restaurants[0].details.packaging_charge_type;
    delete chargeOnly.restaurants[0].details.calculatetaxonpacking;
    delete chargeOnly.restaurants[0].details.pc_taxes_id;
    chargeOnly.restaurants[0].details.packaging_charge = "33";
    await syncPetpoojaMenu(BRANCH, undefined, chargeOnly);
    // Charge-present push replaces wholesale (applicableOn absent -> "").
    expect(savedDocs[`branches/${BRANCH}`].packaging).toMatchObject({
      charge: 33, applicableOn: "", understood: false,
    });
    expect(lastLog()).toMatchObject({ packagingChargePresent: true, packagingPartialMerged: false });
  });

  it("#24: reads the MATCHED restaurant entry, not restaurants[0], on a multi-entry push", async () => {
    const body = JSON.parse(JSON.stringify(fixture));
    body.restaurants = [
      {
        details: {
          menusharingcode: "some_other_outlet",
          packaging_applicable_on: "ORDER",
          packaging_charge: "777",
          packaging_charge_type: "",
        },
      },
      body.restaurants[0],
    ];
    await syncPetpoojaMenu(BRANCH, undefined, body);
    // The matched entry (menusharingcode "xxxxxx") is this outlet; the other
    // outlet's 777 charge must not land on this branch.
    expect(savedDocs[`branches/${BRANCH}`].packaging).toMatchObject({ charge: 20 });
  });

  it("#24: census counts items carrying an item-level packing charge", async () => {
    const body = JSON.parse(JSON.stringify(fixture));
    body.items[0].item_packingcharges = "15";
    await syncPetpoojaMenu(BRANCH, undefined, body);
    expect(lastLog().itemsWithItemPackingCharge).toBeGreaterThanOrEqual(1);
  });

  it("28: a failed menu fetch leaves the stored value untouched", async () => {
    await syncPetpoojaMenu(BRANCH, undefined, fixture);
    const before = savedDocs[`branches/${BRANCH}`].packaging;

    const refused = { success: "0", items: [], message: "unable to fetch Object from s3 bucket" };
    await expect(syncPetpoojaMenu(BRANCH, undefined, refused)).rejects.toBeTruthy();

    expect(savedDocs[`branches/${BRANCH}`].packaging).toEqual(before);
  });
});

describe("P4 sync log census", () => {
  it("records the packaging and menu-shape census, with no customer data", async () => {
    await syncPetpoojaMenu(BRANCH, undefined, fixture);
    const log = lastLog();
    expect(log.packagingUnderstood).toBe(true);
    expect(log.packagingRaw).toMatchObject({
      packaging_applicable_on: "ORDER",
      packaging_charge: "20",
      packaging_charge_type: "",
    });
    expect(log.addonGroupCount).toBe(2);
    expect(log.itemsAllowingAddons).toBe(1);
    expect(log.itemsAllowingVariations).toBe(0);
    expect(log.itemsWithVariationsDefined).toBe(1);
    expect(log.itemsWithVariationScopedAddons).toBe(0);
    expect(JSON.stringify(log)).not.toMatch(/customerName|customerPhone/);
  });

  it("counts variation-scoped add-ons so the unsupported shape stays visible", async () => {
    const scoped = JSON.parse(JSON.stringify(fixture));
    scoped.items[1].variation[0].addon = [{ addon_group_id: "135699" }];
    await syncPetpoojaMenu(BRANCH, undefined, scoped);
    expect(lastLog().itemsWithVariationScopedAddons).toBe(1);
  });
});

describe("#24 packaging honesty — interpretPackaging units", () => {
  const base = {
    packaging_applicable_on: "ORDER",
    packaging_charge: "20",
    packaging_charge_type: "",
  };

  it("NONE with blank, \"0\", 0 or whitespace charge is understood zero", () => {
    for (const charge of ["", "0", 0, "   "]) {
      const out = interpretPackaging({
        packaging_applicable_on: "NONE",
        packaging_charge: charge,
        packaging_charge_type: "",
      });
      expect(out.moneyPresent).toBe(true);
      expect(out.packaging).toMatchObject({ applicableOn: "NONE", charge: 0, understood: true });
    }
  });

  it("NONE with a positive charge is NOT understood zero (never charges it)", () => {
    const out = interpretPackaging({
      packaging_applicable_on: "NONE",
      packaging_charge: "25",
      packaging_charge_type: "",
    });
    expect(out.packaging?.understood).toBe(false);
  });

  it("whitespace-padded ORDER/charge spellings are trimmed and understood", () => {
    const out = interpretPackaging({
      packaging_applicable_on: "  ORDER ",
      packaging_charge: " 20 ",
      packaging_charge_type: "  ",
    });
    expect(out.packaging).toMatchObject({ applicableOn: "ORDER", charge: 20, understood: true });
  });

  it("caps an absurd charge: charge null, understood false, chargeCapped flagged", () => {
    const out = interpretPackaging({
      ...base,
      packaging_charge: String(MAX_PACKAGING_CHARGE_RUPEES + 1),
    });
    expect(out.chargeCapped).toBe(true);
    expect(out.packaging?.charge).toBeNull();
    expect(out.packaging?.understood).toBe(false);
  });

  it("a negative or garbage charge is never a fee", () => {
    for (const charge of ["-5", "abc", true]) {
      const out = interpretPackaging({ ...base, packaging_charge: charge });
      expect(out.packaging?.charge).toBeNull();
      expect(out.packaging?.understood).toBe(false);
    }
  });

  it("tax-on-packing is flagged unsupported WITHOUT changing the understood charge", () => {
    const out = interpretPackaging({ ...base, calculatetaxonpacking: 1, pc_taxes_id: "1,2" });
    expect(out.taxOnPackingUnsupported).toBe(true);
    expect(out.packaging).toMatchObject({ charge: 20, understood: true, taxOnPacking: 1 });
  });

  it("sanitises raw scalars: objects/arrays become markers, long strings are capped", () => {
    const out = interpretPackaging({
      ...base,
      packaging_charge: { nested: "x".repeat(500) },
      pc_taxes_id: ["a"],
    });
    expect(out.raw?.packaging_charge).toBe("<object>");
    expect(out.raw?.pc_taxes_id).toBe("<array>");
    // The stored contract never carries the untrusted subtree either.
    expect(out.packaging?.pcTaxIds).toBeNull();
    const long = interpretPackaging({ ...base, pc_taxes_id: "9".repeat(500) });
    expect(String(long.raw?.pc_taxes_id)).toHaveLength(128);
  });

  it("distinguishes money-only, tax-only and absent pushes", () => {
    expect(interpretPackaging(base)).toMatchObject({ present: true, moneyPresent: true, taxPresent: false });
    expect(interpretPackaging({ calculatetaxonpacking: 1 })).toMatchObject({
      present: true,
      moneyPresent: false,
      taxPresent: true,
    });
    expect(interpretPackaging({})).toMatchObject({ present: false, moneyPresent: false, taxPresent: false, packaging: null });
    expect(interpretPackaging(undefined)).toMatchObject({ present: false, packaging: null });
  });

  it("itemPackingCharge: whitespace/garbage/over-cap are null, never coerced", () => {
    expect(itemPackingCharge("20")).toBe(20);
    expect(itemPackingCharge(15)).toBe(15);
    expect(itemPackingCharge("0")).toBe(0);
    expect(itemPackingCharge(" ")).toBeNull();
    expect(itemPackingCharge("")).toBeNull();
    expect(itemPackingCharge(undefined)).toBeNull();
    expect(itemPackingCharge(true)).toBeNull();
    expect(itemPackingCharge("-1")).toBeNull();
    expect(itemPackingCharge(String(MAX_PACKAGING_CHARGE_RUPEES + 1))).toBeNull();
    expect(itemPackingCharge("junk")).toBeNull();
    // Strict scalars (#23): Number([20]) === 20 must never mint a charge.
    expect(itemPackingCharge([20])).toBeNull();
    expect(itemPackingCharge({ amount: 20 })).toBeNull();
    expect(itemPackingCharge(Number.NaN)).toBeNull();
  });

  it("#4 interpretation exposes per-key presence for charge-gated merges", () => {
    const partialMoney = interpretPackaging({ packaging_applicable_on: "ORDER" });
    expect(partialMoney).toMatchObject({
      moneyPresent: true, chargePresent: false, applicableOnPresent: true,
      chargeTypePresent: false, taxOnPackingPresent: false, pcTaxIdsPresent: false,
    });
    const pcOnly = interpretPackaging({ pc_taxes_id: "999" });
    expect(pcOnly).toMatchObject({
      taxPresent: true, chargePresent: false, pcTaxIdsPresent: true, taxOnPackingPresent: false,
    });
    const taxFlagOnly = interpretPackaging({ calculatetaxonpacking: 1 });
    expect(taxFlagOnly).toMatchObject({ taxOnPackingPresent: true, pcTaxIdsPresent: false });
    expect(interpretPackaging({})).toMatchObject({
      chargePresent: false, applicableOnPresent: false, chargeTypePresent: false,
      taxOnPackingPresent: false, pcTaxIdsPresent: false,
    });
  });

  it("selectRestaurantDetails matches the outlet entry and never guesses [0] on multi-entry no-match", () => {
    const restaurants = [
      { details: { rest_id: "other", packaging_charge: "1" } },
      { details: { menusharingcode: "mine", packaging_charge: "2" } },
      { details: { restID: 5439, packaging_charge: "3" } },
    ];
    expect(selectRestaurantDetails(restaurants, "mine")).toMatchObject({ packaging_charge: "2" });
    expect(selectRestaurantDetails(restaurants, "5439")).toMatchObject({ packaging_charge: "3" });
    expect(selectRestaurantDetails(restaurants, "absent")).toBeUndefined();
    // A single entry is this outlet by construction.
    expect(selectRestaurantDetails([restaurants[0]], "absent")).toMatchObject({ packaging_charge: "1" });
    expect(selectRestaurantDetails([], "mine")).toBeUndefined();
    expect(selectRestaurantDetails(undefined, "mine")).toBeUndefined();
  });
});
