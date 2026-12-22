import { beforeAll, describe, expect, it } from "vitest";

/**
 * REAL Firestore emulator rules tests for server-owned Petpooja state and
 * client write masks:
 *
 *   firebase emulators:exec --config ../firebase.json --only firestore \
 *     --project demo-burgonomics-petpooja-owned \
 *     "npx vitest run tests/rules.petpooja-server-owned.emulator.test.ts --hookTimeout=120000"
 *
 * Covers:
 *  - branches: server-owned Petpooja sync/tax/delist/packaging keys are
 *    unwritable by every client role (branch and brand) and cannot be planted
 *    at create; deleting a branch carrying a close marker is denied.
 *  - products: branch-role create/update cannot plant/tamper with Petpooja tax,
 *    ghost-retire, priceFromVariation or delist metadata.
 *  - legacy menu/{branchId}/items: the branch write mask also covers identity,
 *    dietary, image, combo, delist, tax and marketing fields; availability
 *    fields stay writable for branch roles.
 */

function emulator(): { host: string; port: number } {
  const raw = (process.env.FIRESTORE_EMULATOR_HOST ?? "127.0.0.1:8085")
    .trim()
    .replace(/^https?:\/\//, "")
    .replace(/\/+$/, "");
  const idx = raw.lastIndexOf(":");
  if (idx > 0) return { host: raw.slice(0, idx), port: Number(raw.slice(idx + 1)) };
  return { host: raw, port: 8085 };
}

const { host, port } = emulator();
const PROJECT =
  process.env.FIRESTORE_RULES_PROJECT ?? "demo-burgonomics-petpooja-owned";
const BASE = `http://${host}:${port}/v1/projects/${PROJECT}/databases/(default)/documents`;

const OWNER = "uid_pso_branch_owner";
const STAFF = "uid_pso_branch_staff";
const BRAND = "uid_pso_brand";

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const tokenFor = (uid: string) =>
  `${b64({ alg: "none", typ: "JWT" })}.${b64({
    sub: uid,
    user_id: uid,
    auth_time: 0,
    iat: 0,
    exp: 9_999_999_999,
  })}.`;

const TOKENS = {
  owner: tokenFor(OWNER),
  staff: tokenFor(STAFF),
  brand: tokenFor(BRAND),
};

const str = (v: string) => ({ stringValue: v });
const bool = (v: boolean) => ({ booleanValue: v });
const int = (v: number) => ({ integerValue: String(v) });
const arr = (values: any[]) => ({ arrayValue: { values } });
const map = (fields: Record<string, any>) => ({ mapValue: { fields } });

async function seed(path: string, fields: Record<string, any>): Promise<void> {
  const res = await fetch(`${BASE}/${path}`, {
    method: "PATCH",
    headers: { Authorization: "Bearer owner", "Content-Type": "application/json" },
    body: JSON.stringify({ fields }),
  });
  if (!res.ok) throw new Error(`seed ${path} failed: ${res.status} ${await res.text()}`);
}

async function clientPatch(
  path: string,
  fields: Record<string, any>,
  token: string
): Promise<number> {
  const masks = Object.keys(fields)
    .map((field) => `updateMask.fieldPaths=${encodeURIComponent(field)}`)
    .join("&");
  const res = await fetch(`${BASE}/${path}?${masks}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ fields }),
  });
  return res.status;
}

async function clientCreate(
  collectionId: string,
  documentId: string,
  fields: Record<string, any>,
  token: string
): Promise<number> {
  const res = await fetch(`${BASE}/${collectionId}?documentId=${documentId}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ fields }),
  });
  return res.status;
}

async function clientDelete(path: string, token: string): Promise<number> {
  const res = await fetch(`${BASE}/${path}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}` },
  });
  return res.status;
}

async function staffProfile(uid: string, role: string, branchId?: string): Promise<void> {
  const adminFields: Record<string, any> = {
    role: str(role),
    active: bool(true),
  };
  if (branchId) {
    adminFields.branchId = str(branchId);
    adminFields.branchIds = arr([str(branchId)]);
  }
  await Promise.all([
    seed(`admins/${uid}`, adminFields),
    seed(`users/${uid}`, { active: bool(true) }),
  ]);
}

beforeAll(async () => {
  await Promise.all([
    staffProfile(OWNER, "branch_owner", "branch_one"),
    staffProfile(STAFF, "branch_staff", "branch_one"),
    staffProfile(BRAND, "brand_owner"),
    seed("branches/branch_one", {
      name: str("Surat Adajan"),
      city: str("Surat"),
      active: bool(true),
      acceptingOrdersStatus: str("open"),
    }),
    seed("branches/branch_closed", {
      name: str("Surat Closed"),
      city: str("Surat"),
      active: bool(true),
      storeStatusOverride: bool(true),
    }),
    seed("branches/branch_deletable", {
      name: str("Surat Deletable"),
      city: str("Surat"),
      active: bool(true),
    }),
    seed("products/prod_one", {
      id: str("prod_one"),
      name: str("Paneer Burger"),
      branchId: str("branch_one"),
      categoryId: str("cat_1"),
      price: int(180),
      inStock: bool(true),
      petpoojaItemId: str("PP_1"),
      petpoojaTaxInclusive: bool(true),
      petpoojaItemTaxIds: arr([str("tax_1")]),
      petpoojaGstType: str("goods"),
      lastPetpoojaSync: str("2026-12-20T00:00:00Z"),
    }),
    seed("menu/branch_one/items/item_one", {
      name: str("Paneer Burger"),
      price: int(180),
      inStock: bool(true),
      petpoojaItemId: str("PP_1"),
      isVeg: bool(true),
      restId: str("rest_one"),
      imageUrl: str("https://example.test/burger.jpg"),
    }),
  ]);
}, 30_000);

describe("branches: server-owned Petpooja sync state is client-unwritable", () => {
  const BRANCH_OWNED_FIELDS: Array<[string, any]> = [
    ["petpoojaTaxes", arr([map({ id: str("tax_9") })])],
    ["petpoojaTaxesSource", str("menu_push")],
    ["petpoojaItemCount", int(0)],
    ["petpoojaItemCountHighWater", int(0)],
    ["petpoojaDelistRefusalCount", int(0)],
    ["petpoojaDelistBaselineAckCount", int(1)],
    ["petpoojaDelistBaselineAckAt", str("2026-12-20T00:00:00Z")],
    ["petpoojaDelistBaselineAckContext", map({ baselineCount: int(1) })],
    ["petpoojaDelistBaselineLastAckCount", int(1)],
    ["petpoojaDelistBaselineResetFeedSize", int(5)],
    ["lastPetpoojaSync", str("2026-12-20T00:00:00Z")],
    ["packaging", map({ charge: int(15) })],
  ];

  it("denies branch staff, branch owner and brand patching every server-owned branch field", async () => {
    for (const [field, value] of BRANCH_OWNED_FIELDS) {
      expect(
        await clientPatch(`branches/branch_one`, { [field]: value }, TOKENS.staff)
      ).toBe(403);
      expect(
        await clientPatch(`branches/branch_one`, { [field]: value }, TOKENS.owner)
      ).toBe(403);
      expect(
        await clientPatch(`branches/branch_one`, { [field]: value }, TOKENS.brand)
      ).toBe(403);
    }
  });

  it("denies planting server-owned Petpooja state at branch creation", async () => {
    const res = await clientCreate(
      "branches",
      "branch_born_with_taxes",
      {
        name: str("New Outlet"),
        petpoojaTaxes: arr([map({ id: str("tax_9") })]),
      },
      TOKENS.brand
    );
    expect(res).toBe(403);
  });

  it("still allows ordinary brand directory edits", async () => {
    expect(
      await clientPatch(`branches/branch_one`, { name: str("Surat Adajan Renamed") }, TOKENS.brand)
    ).toBe(200);
  });

  it("refuses deleting a branch that carries a staff close marker", async () => {
    expect(await clientDelete("branches/branch_closed", TOKENS.brand)).toBe(403);
  });

  it("still allows deleting an unmarked branch", async () => {
    expect(await clientDelete("branches/branch_deletable", TOKENS.brand)).toBe(200);
  });
});

describe("products: branch roles cannot write server-owned Petpooja tax/sync metadata", () => {
  const DENIED_PRODUCT_FIELDS: Array<[string, any]> = [
    ["petpoojaTaxInclusive", bool(false)],
    ["petpoojaItemTaxIds", arr([str("tax_9")])],
    ["petpoojaTaxUnsupported", bool(true)],
    ["petpoojaGstType", str("service")],
    ["petpoojaItemOrderType", str("dinein")],
    ["lastPetpoojaSync", str("2026-12-21T00:00:00Z")],
    ["priceFromVariation", bool(true)],
    ["ghostRetired", bool(true)],
    ["ghostRetiredAt", str("2026-12-20T00:00:00Z")],
    ["delistedFromPos", bool(true)],
    ["delistedAt", str("2026-12-20T00:00:00Z")],
  ];

  it("denies branch_staff and branch_owner patching them", async () => {
    for (const [field, value] of DENIED_PRODUCT_FIELDS) {
      expect(
        await clientPatch(`products/prod_one`, { [field]: value }, TOKENS.staff)
      ).toBe(403);
      expect(
        await clientPatch(`products/prod_one`, { [field]: value }, TOKENS.owner)
      ).toBe(403);
    }
  });

  it("denies a branch_owner planting them on combo creation", async () => {
    const res = await clientCreate(
      "products",
      "prod_combo_bad_tax",
      {
        id: str("prod_combo_bad_tax"),
        name: str("Combo"),
        description: str("Combo"),
        price: int(200),
        categoryId: str("cat_combos"),
        branchId: str("branch_one"),
        isCombo: bool(true),
        petpoojaTaxInclusive: bool(true),
      },
      TOKENS.owner
    );
    expect(res).toBe(403);
  });

  it("still allows branch availability edits and brand catalog edits", async () => {
    expect(
      await clientPatch(`products/prod_one`, { inStock: bool(false) }, TOKENS.staff)
    ).toBe(200);
    expect(
      await clientPatch(`products/prod_one`, { inStock: bool(true) }, TOKENS.owner)
    ).toBe(200);
    expect(
      await clientPatch(
        `products/prod_one`,
        { petpoojaTaxInclusive: bool(false) },
        TOKENS.brand
      )
    ).toBe(200);
  });
});

describe("legacy menu items: identity/dietary/image/combo/delist/tax fields are masked", () => {
  const DENIED_MENU_FIELDS: Array<[string, any]> = [
    ["restId", str("rest_other")],
    ["branchId", str("branch_two")],
    ["isVeg", bool(false)],
    ["imageUrl", str("https://example.test/forged.jpg")],
    ["delistedFromPos", bool(true)],
    ["delistedAt", str("2026-12-20T00:00:00Z")],
    ["petpoojaTaxInclusive", bool(false)],
    ["petpoojaGstType", str("service")],
    ["priceFromVariation", bool(true)],
    ["ghostRetired", bool(true)],
    ["badges", arr([str("bestseller")])],
  ];

  it("denies branch_staff and branch_owner rewriting them on their menu item", async () => {
    for (const [field, value] of DENIED_MENU_FIELDS) {
      expect(
        await clientPatch(`menu/branch_one/items/item_one`, { [field]: value }, TOKENS.staff)
      ).toBe(403);
      expect(
        await clientPatch(`menu/branch_one/items/item_one`, { [field]: value }, TOKENS.owner)
      ).toBe(403);
    }
  });

  it("still allows branch availability toggles and brand edits", async () => {
    expect(
      await clientPatch(`menu/branch_one/items/item_one`, { inStock: bool(false) }, TOKENS.owner)
    ).toBe(200);
    expect(
      await clientPatch(
        `menu/branch_one/items/item_one`,
        { isVeg: bool(false) },
        TOKENS.brand
      )
    ).toBe(200);
  });
});
