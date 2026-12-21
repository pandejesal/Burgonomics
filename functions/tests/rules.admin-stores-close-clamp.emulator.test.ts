import { beforeAll, describe, expect, it } from "vitest";

/**
 * Rule C (2026-11-26 integration clamp) — REAL Firestore emulator, no mocks.
 *
 *   firebase emulators:exec --config ../firebase.json --only firestore \
 *     --project demo-burgonomics-store-close-rules \
 *     "npx vitest run tests/rules.admin-stores-close-clamp.emulator.test.ts"
 *
 * The trigger in `directoryStatusGuard.ts` repairs a staff close AFTER a bad
 * client write commits. These assertions pin the stronger rule: a client write
 * that would restore `isOpen: true` while a staff close is in force must be
 * refused BEFORE commit, for every role and every storefront collection.
 */
function emulator(): { host: string; port: number } {
  const raw = (process.env.FIRESTORE_EMULATOR_HOST ?? "127.0.0.1:8085")
    .trim()
    .replace(/^https?:\/\//, "")
    .replace(/\/+$/, "");
  const idx = raw.lastIndexOf(":");
  return idx > 0
    ? { host: raw.slice(0, idx), port: Number(raw.slice(idx + 1)) }
    : { host: raw, port: 8085 };
}

const { host, port } = emulator();
const PROJECT = process.env.FIRESTORE_RULES_PROJECT ?? "demo-burgonomics-store-close-rules";
const BASE = `http://${host}:${port}/v1/projects/${PROJECT}/databases/(default)/documents`;

const BRAND = "uid_c11_brand";
const STORE_OWNER = "uid_c11_store_owner";
const BRANCH_OWNER = "uid_c11_branch_owner";
const BRANCH = "branch_c11_closed";
const STORE = "store_c11_closed";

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
  brand: tokenFor(BRAND),
  storeOwner: tokenFor(STORE_OWNER),
  branchOwner: tokenFor(BRANCH_OWNER),
};

const str = (v: string) => ({ stringValue: v });
const bool = (v: boolean) => ({ booleanValue: v });

async function seed(path: string, fields: Record<string, any>): Promise<void> {
  const res = await fetch(`${BASE}/${path}`, {
    method: "PATCH",
    headers: { Authorization: "Bearer owner", "Content-Type": "application/json" },
    body: JSON.stringify({ fields }),
  });
  if (!res.ok) throw new Error(`seed ${path} failed: ${res.status} ${await res.text()}`);
}

async function patchAs(path: string, token: string, fields: Record<string, any>): Promise<number> {
  const masks = Object.keys(fields)
    .map((key) => `updateMask.fieldPaths=${encodeURIComponent(key)}`)
    .join("&");
  const res = await fetch(`${BASE}/${path}?${masks}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ fields }),
  });
  return res.status;
}

/** PATCH with an explicit mask: the rules see the merged document the app saves. */
async function replaceAs(
  path: string,
  token: string,
  fields: Record<string, any>,
  extraMaskFields: string[] = []
): Promise<number> {
  const masks = [...Object.keys(fields), ...extraMaskFields]
    .map((key) => `updateMask.fieldPaths=${encodeURIComponent(key)}`)
    .join("&");
  const res = await fetch(`${BASE}/${path}?${masks}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ fields }),
  });
  return res.status;
}

async function staffProfile(uid: string, role: string, branchId: string): Promise<void> {
  await Promise.all([
    seed(`admins/${uid}`, { role: str(role), branchId: str(branchId), active: bool(true) }),
    seed(`users/${uid}`, { active: bool(true) }),
  ]);
}

/** The exact public projection `adminStoresService.toPublicStoreDoc` can send. */
function directoryRow(isOpen: boolean, echoMarker = true) {
  return {
    title: str("Closed by kitchen"),
    branchId: str(BRANCH),
    partnerBranchId: str(BRANCH),
    name: str("Surat Adajan"),
    isOpen: bool(isOpen),
    ...(echoMarker ? { storeStatusOverride: bool(true) } : {}),
    updatedAt: str("2026-11-26T10:00:00.000Z"),
  };
}

beforeAll(async () => {
  await Promise.all([
    staffProfile(BRAND, "brand_owner", BRANCH),
    // admin_stores/{storeId} is owned by the branch whose id is the STORE id.
    staffProfile(STORE_OWNER, "branch_owner", STORE),
    staffProfile(BRANCH_OWNER, "branch_owner", BRANCH),
    seed(`branches/${BRANCH}`, {
      name: str("Surat Adajan"),
      active: bool(true),
      acceptingOrdersStatus: str("closed"),
      storeStatusOverride: bool(true),
    }),
    seed(`admin_stores/${STORE}`, {
      title: str("Closed by kitchen"),
      branchId: str(BRANCH),
      partnerBranchId: str(BRANCH),
      isOpen: bool(false),
      storeStatusOverride: bool(true),
    }),
    seed(`stores/${STORE}`, {
      name: str("Surat Adajan"),
      branchId: str(BRANCH),
      partnerBranchId: str(BRANCH),
      isOpen: bool(false),
      storeStatusOverride: bool(true),
    }),
    seed("branches/branch_c11_open", {
      name: str("Open outlet"),
      active: bool(true),
      acceptingOrdersStatus: str("closed"),
      storeStatusOverride: bool(false),
    }),
  ]);
}, 30_000);

describe("staff close wins over every client storefront writer", () => {
  it("denies a brand directory save that mirrors a stale isOpen:true", async () => {
    expect(await replaceAs(`admin_stores/${STORE}`, TOKENS.brand, directoryRow(true))).toBe(403);
  });

  it("still allows a brand directory save that keeps the gate shut", async () => {
    expect(await replaceAs(`admin_stores/${STORE}`, TOKENS.brand, directoryRow(false))).toBe(200);
  });

  it("denies clearing the close marker first (two-step reopen bypass)", async () => {
    expect(
      await replaceAs(`admin_stores/${STORE}`, TOKENS.brand, directoryRow(false, false), [
        "storeStatusOverride",
        "storeStatusSource",
      ])
    ).toBe(403);
  });

  it("denies changing the close source on a brand save", async () => {
    expect(
      await replaceAs(`admin_stores/${STORE}`, TOKENS.brand, {
        ...directoryRow(false),
        storeStatusSource: str("petpooja"),
      })
    ).toBe(403);
  });

  it("scopes the branch metadata arm by the doc's branch links, not its id", async () => {
    expect(
      await patchAs(`admin_stores/${STORE}`, TOKENS.branchOwner, { phone: str("+919820011999") })
    ).toBe(200);
    expect(
      await patchAs(`admin_stores/${STORE}`, TOKENS.storeOwner, { phone: str("+919820011999") })
    ).toBe(403);
  });

  it("denies a branch owner flipping admin_stores.isOpen directly", async () => {
    expect(await patchAs(`admin_stores/${STORE}`, TOKENS.storeOwner, { isOpen: bool(true) })).toBe(403);
  });

  it("denies a brand client reopening stores/{id} and allows an unrelated edit", async () => {
    expect(await patchAs(`stores/${STORE}`, TOKENS.brand, { isOpen: bool(true) })).toBe(403);
    expect(await patchAs(`stores/${STORE}`, TOKENS.brand, { name: str("Surat Adajan") })).toBe(200);
  });

  it("denies a branch owner announcing open while the branch override is set", async () => {
    expect(
      await patchAs(`branches/${BRANCH}`, TOKENS.branchOwner, {
        acceptingOrdersStatus: str("open"),
      })
    ).toBe(403);
  });

  it("still allows an unrelated field on a staff-closed branch", async () => {
    expect(await patchAs(`branches/${BRANCH}`, TOKENS.branchOwner, { notes: str("no change") })).toBe(200);
  });

  it("allows the open flag again once no staff close is in force", async () => {
    expect(
      await patchAs("branches/branch_c11_open", TOKENS.brand, {
        acceptingOrdersStatus: str("open"),
      })
    ).toBe(200);
  });
});
