import { beforeAll, describe, expect, it } from "vitest";

/**
 * Registry branch scope is the SOLE authority — REAL Firestore emulator, no mocks.
 *
 *   npx firebase emulators:exec --config ../firebase.json --only firestore \
 *     --project demo-burgonomics-registry-branch-scope \
 *     "npx vitest run tests/rules.registry-branch-scope.emulator.test.ts"
 *
 * Contract asserted here:
 *  - One staff identity whose TOKEN claims `branchIds: [B2]` while its registry
 *    row `admins/{uid}.branchIds` is `[B1]`:
 *      - B2 orders / tickets / products: DENIED (the stale claim grants nothing);
 *      - B1 orders / tickets / products: ALLOWED (the registry scope works).
 *  - A brand owner (no branchIds anywhere) is unaffected: it reads and writes
 *    both branches regardless.
 *
 * `products` reads are public by design (`allow read: if true`), so the
 * branch scope for the catalog is asserted on its writes (the masked
 * availability update and the combo create), where `ownsBranch` keys off
 * `resource.data.branchId` / `request.resource.data.branchId`.
 */
const HAS_FIRESTORE_EMULATOR = Boolean(process.env.FIRESTORE_EMULATOR_HOST?.trim());
if (!HAS_FIRESTORE_EMULATOR) {
  console.warn(
    "[rules.registry-branch-scope] Skipped: FIRESTORE_EMULATOR_HOST is unset. " +
      "Run via `npm run test:firestore-rules:all` (firebase emulators:exec) to execute this suite."
  );
}
const describeEmulator = describe.skipIf(!HAS_FIRESTORE_EMULATOR);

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
const PROJECT = process.env.FIRESTORE_RULES_PROJECT ?? "demo-burgonomics-registry-branch-scope";
const BASE = `http://${host}:${port}/v1/projects/${PROJECT}/databases/(default)/documents`;

const B1 = "branch_registry_b1";
const B2 = "branch_registry_b2";
const STAFF = "uid_regscope_staff";
const OWNER = "uid_regscope_owner";
const BRAND = "uid_regscope_brand";
const CUSTOMER = "uid_regscope_customer";

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const tokenFor = (uid: string, claims: Record<string, unknown> = {}) =>
  `${b64({ alg: "none", typ: "JWT" })}.${b64({
    sub: uid,
    user_id: uid,
    auth_time: 0,
    iat: 0,
    exp: 9_999_999_999,
    ...claims,
  })}.`;

const TOKENS = {
  // The stale token: claims B2 only. The registry below says B1 only.
  staff: tokenFor(STAFF, { branchIds: [B2] }),
  owner: tokenFor(OWNER, { branchIds: [B1] }),
  brand: tokenFor(BRAND),
};

const str = (v: string) => ({ stringValue: v });
const bool = (v: boolean) => ({ booleanValue: v });
const int = (v: number) => ({ integerValue: String(v) });
const arr = (values: any[]) => ({ arrayValue: { values } });
const ts = (ms: number) => ({ timestampValue: new Date(ms).toISOString() });
const map = (fields: Record<string, unknown>) => ({ mapValue: { fields } });

const NOW = 1_700_000_000_000;

const order = (id: string, branchId: string) => ({
  id: str(id),
  branchId: str(branchId),
  customerId: str(CUSTOMER),
  userId: str(CUSTOMER),
  orderType: str("takeaway"),
  status: map({ code: str("CONFIRMED"), terminal: bool(false) }),
  notes: str("original"),
  payment: map({ status: str("pending"), method: str("online"), capturedAmountPaise: int(0) }),
  whatsappOptIn: bool(false),
});

const ticket = (branchId: string) => ({
  subject: str("Refund not received"),
  branchId: str(branchId),
  customerId: str(CUSTOMER),
  status: str("open"),
  createdAt: ts(NOW),
  updatedAt: ts(NOW),
});

const product = (id: string, branchId: string) => ({
  id: str(id),
  branchId: str(branchId),
  name: str(`Product ${id}`),
  price: int(199),
  inStock: bool(true),
});

/** A combo meal in the shape a branch OWNER may create client-side. */
const combo = (branchId: string) => ({
  branchId: str(branchId),
  name: str("Registry scope combo"),
  isCombo: bool(true),
  categoryId: str("cat_combos"),
  price: int(199),
});

const TICKET_COLLECTIONS = ["support_tickets", "tickets"] as const;

async function seed(path: string, fields: Record<string, any>): Promise<void> {
  const res = await fetch(`${BASE}/${path}`, {
    method: "PATCH",
    headers: { Authorization: "Bearer owner", "Content-Type": "application/json" },
    body: JSON.stringify({ fields }),
  });
  if (!res.ok) throw new Error(`seed ${path} failed: ${res.status} ${await res.text()}`);
}

async function clientGet(path: string, token: string): Promise<number> {
  const res = await fetch(`${BASE}/${path}`, { headers: { Authorization: `Bearer ${token}` } });
  return res.status;
}

async function clientPatch(path: string, fields: Record<string, any>, token: string): Promise<number> {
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

beforeAll(async () => {
  await Promise.all([
    // Registry scope is B1 via the plural list only (no legacy singular), while
    // the staff token above claims B2 — the exact stale-token scenario.
    seed(`admins/${STAFF}`, {
      role: str("branch_staff"),
      branchIds: arr([str(B1)]),
      active: bool(true),
    }),
    seed(`users/${STAFF}`, { active: bool(true) }),
    seed(`admins/${OWNER}`, {
      role: str("branch_owner"),
      branchIds: arr([str(B1)]),
      active: bool(true),
    }),
    seed(`users/${OWNER}`, { active: bool(true) }),
    seed(`admins/${BRAND}`, { role: str("brand_owner"), active: bool(true) }),
    seed(`users/${BRAND}`, { active: bool(true) }),
    seed(`users/${CUSTOMER}`, { active: bool(true) }),
    seed(`orders/order_regscope_b1`, order("order_regscope_b1", B1)),
    seed(`orders/order_regscope_b2`, order("order_regscope_b2", B2)),
    seed(`products/product_regscope_b1`, product("product_regscope_b1", B1)),
    seed(`products/product_regscope_b2`, product("product_regscope_b2", B2)),
    seed("admin_stores/store_regscope_b1", {
      title: str("B1 outlet"),
      branchId: str(B1),
      partnerBranchId: str(B1),
      name: str("B1 Store"),
    }),
    seed(`admin_stores/${B1}`, {
      title: str("Foreign outlet using B1 id"),
      branchId: str(B2),
      partnerBranchId: str(B2),
      name: str("Foreign Store"),
    }),
    ...TICKET_COLLECTIONS.flatMap((collectionId) => [
      seed(`${collectionId}/ticket_regscope_b1`, ticket(B1)),
      seed(`${collectionId}/ticket_regscope_b2`, ticket(B2)),
    ]),
  ]);
}, 30_000);

describe("orders: registry [B1] beats token-claimed [B2]", () => {
  it("allows the B1 order read and notes write, denies both for B2", async () => {
    expect(await clientGet(`orders/order_regscope_b1`, TOKENS.staff)).toBe(200);
    expect(await clientGet(`orders/order_regscope_b2`, TOKENS.staff)).toBe(403);
    // `notes` is the enumerated operational key a branch_scope write may touch.
    expect(
      await clientPatch(`orders/order_regscope_b1`, { notes: str("staff b1 note") }, TOKENS.staff)
    ).toBe(200);
    expect(
      await clientPatch(`orders/order_regscope_b2`, { notes: str("staff b2 note") }, TOKENS.staff)
    ).toBe(403);
  });

  it("leaves the brand owner unaffected on both branches", async () => {
    expect(await clientGet(`orders/order_regscope_b1`, TOKENS.brand)).toBe(200);
    expect(await clientGet(`orders/order_regscope_b2`, TOKENS.brand)).toBe(200);
    expect(
      await clientPatch(`orders/order_regscope_b2`, { notes: str("brand b2 note") }, TOKENS.brand)
    ).toBe(200);
  });
});

describe.each(TICKET_COLLECTIONS)("%s: registry [B1] beats token-claimed [B2]", (collectionId) => {
  it("allows the B1 read and workflow write, denies both for B2; brand unaffected", async () => {
    expect(await clientGet(`${collectionId}/ticket_regscope_b1`, TOKENS.staff)).toBe(200);
    expect(await clientGet(`${collectionId}/ticket_regscope_b2`, TOKENS.staff)).toBe(403);
    // Workflow advance is the staff write arm `ownsBranch` gates.
    expect(
      await clientPatch(`${collectionId}/ticket_regscope_b1`, { status: str("in_progress") }, TOKENS.staff)
    ).toBe(200);
    expect(
      await clientPatch(`${collectionId}/ticket_regscope_b2`, { status: str("in_progress") }, TOKENS.staff)
    ).toBe(403);
    // Brand owner reads and advances both branches.
    expect(await clientGet(`${collectionId}/ticket_regscope_b1`, TOKENS.brand)).toBe(200);
    expect(await clientGet(`${collectionId}/ticket_regscope_b2`, TOKENS.brand)).toBe(200);
    expect(
      await clientPatch(`${collectionId}/ticket_regscope_b2`, { status: str("in_progress") }, TOKENS.brand)
    ).toBe(200);
  });
});

describe("products: registry [B1] beats token-claimed [B2]", () => {
  it("allows the B1 availability update, denies the B2 update; brand unaffected", async () => {
    // `inStock` is outside the masked identity/price keys, so only the branch
    // scope decides these verdicts. (Catalog reads are public by design.)
    expect(
      await clientPatch(`products/product_regscope_b1`, { inStock: bool(false) }, TOKENS.staff)
    ).toBe(200);
    expect(
      await clientPatch(`products/product_regscope_b2`, { inStock: bool(false) }, TOKENS.staff)
    ).toBe(403);
    expect(
      await clientPatch(`products/product_regscope_b2`, { inStock: bool(false) }, TOKENS.brand)
    ).toBe(200);
  });

  it("allows a B1 combo for branch_owner, denies branch_staff minting and B2 for both; brand unaffected", async () => {
    // branch_staff can 86/update availability but must not mint priced combos.
    expect(
      await clientCreate("products", "combo_regscope_staff_b1", combo(B1), TOKENS.staff)
    ).toBe(403);
    expect(
      await clientCreate("products", "combo_regscope_b1", combo(B1), TOKENS.owner)
    ).toBe(200);
    expect(
      await clientCreate(
        "products",
        "combo_regscope_b1_matching_id",
        { id: str("combo_regscope_b1_matching_id"), ...combo(B1) },
        TOKENS.owner
      )
    ).toBe(200);
    expect(
      await clientCreate(
        "products",
        "combo_regscope_b1_forged_id",
        { id: str("victim_product_id"), ...combo(B1) },
        TOKENS.owner
      )
    ).toBe(403);
    expect(
      await clientCreate(
        "products",
        "combo_regscope_b1_badges",
        { ...combo(B1), badges: arr([map({ id: str("bestseller") })]) },
        TOKENS.owner
      )
    ).toBe(403);
    expect(
      await clientCreate("products", "combo_regscope_b2", combo(B2), TOKENS.owner)
    ).toBe(403);
    expect(
      await clientCreate("products", "combo_regscope_brand_b2", combo(B2), TOKENS.brand)
    ).toBe(200);
  });

  it("masks catalogue identity/marketing aliases and admin_stores uses doc branch links", async () => {
    for (const fields of [
      { image: str("https://evil.example/x.png") },
      { image_url: str("https://evil.example/x.png") },
      { itemimage_url: str("https://evil.example/x.png") },
      { fallbackImageUrl: str("https://evil.example/x.png") },
      { dietaryTag: str("nonveg") },
      { item_attributeid: str("0") },
      { badges: arr([map({ id: str("bestseller"), label: str("Bestseller") })]) },
      { tags: arr([str("bestseller")]) },
      { isBestSeller: bool(true) },
      { isNew: bool(true) },
      { chefsSpecial: bool(true) },
      { itemname: str("Spoofed name") },
      { categoryname: str("Spoofed category") },
      { unavailableReason: str("Spoofed reason") },
    ]) {
      expect(
        await clientPatch(`products/product_regscope_b1`, fields, TOKENS.staff)
      ).toBe(403);
    }
    // Brand owner may still write catalogue presentation fields.
    expect(
      await clientPatch(
        `products/product_regscope_b1`,
        { tags: arr([str("bestseller")]) },
        TOKENS.brand
      )
    ).toBe(200);

    // The branch metadata arm scopes by the document's branch links, not id.
    expect(
      await clientPatch("admin_stores/store_regscope_b1", { name: str("B1 Store updated") }, TOKENS.owner)
    ).toBe(200);
    expect(
      await clientPatch(`admin_stores/${B1}`, { name: str("Hijacked") }, TOKENS.owner)
    ).toBe(403);
  });
});
