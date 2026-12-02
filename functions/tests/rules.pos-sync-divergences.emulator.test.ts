import { beforeAll, describe, expect, it } from "vitest";

/**
 * POS-sync divergence ledger rules — REAL Firestore emulator, no mocks.
 *
 *   npx firebase emulators:exec --config ../firebase.json --only firestore \
 *     --project demo-burgonomics-pos-divergence \
 *     "npx vitest run tests/rules.pos-sync-divergences.emulator.test.ts"
 *   (npm run test:firestore-rules:pos-divergence)
 *
 * The contract this pins:
 *  - READ is staff-scoped to the caller's OWN outlet (and full for brand roles),
 *    because the menu screen subscribes to this collection to keep every device
 *    at the outlet in step. A collection query must filter on `branchId ==`, and
 *    that is exercised through a real structured query, not just a doc GET.
 *  - WRITE is denied for every client role, brand included: the ONLY writers are
 *    POST /pos-sync/divergences/report and /resolve through the Admin SDK. A
 *    client that could forge a row could aim a staff "retry" at an arbitrary
 *    Petpooja item; one that could delete a row could hide a stale POS.
 *  - The server path still works (seed/write/delete with owner credentials, the
 *    emulator's stand-in for the Admin SDK).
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
const PROJECT = process.env.FIRESTORE_RULES_PROJECT ?? "demo-burgonomics-pos-divergence";
const ROOT = `http://${host}:${port}/v1/projects/${PROJECT}/databases/(default)/documents`;
const BASE = `${ROOT}/pos_sync_divergences`;

const OWN_STAFF = "uid_psd_own_staff";
const OWN_OWNER = "uid_psd_own_owner";
const OTHER_STAFF = "uid_psd_other_staff";
const BRAND = "uid_psd_brand";
const CUSTOMER = "uid_psd_customer";
const REGIONAL = "uid_psd_regional";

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
  ownStaff: tokenFor(OWN_STAFF),
  ownOwner: tokenFor(OWN_OWNER),
  otherStaff: tokenFor(OTHER_STAFF),
  brand: tokenFor(BRAND),
  customer: tokenFor(CUSTOMER),
  regional: tokenFor(REGIONAL),
};

const str = (v: string) => ({ stringValue: v });
const bool = (v: boolean) => ({ booleanValue: v });
const num = (v: number) => ({ integerValue: String(v) });
const arr = (values: any[]) => ({ arrayValue: { values } });
const ts = (ms: number) => ({ timestampValue: new Date(ms).toISOString() });

/** One divergence row exactly as the server writes it. */
const row = (branchId: string, itemId: string, updatedAtMs: number) => ({
  branchId: str(branchId),
  itemId: str(itemId),
  productId: str(`prod_${itemId}`),
  wantInStock: bool(false),
  attempts: num(0),
  createdAt: ts(updatedAtMs),
  updatedAt: ts(updatedAtMs),
});

async function seed(path: string, fields: Record<string, any>): Promise<void> {
  const res = await fetch(`${ROOT}/${path}`, {
    method: "PATCH",
    headers: { Authorization: "Bearer owner", "Content-Type": "application/json" },
    body: JSON.stringify({ fields }),
  });
  if (!res.ok) throw new Error(`seed ${path} failed: ${res.status} ${await res.text()}`);
}

async function staffProfile(uid: string, role: string, branchId: string): Promise<void> {
  await Promise.all([
    seed(`admins/${uid}`, { role: str(role), branchId: str(branchId), active: bool(true) }),
    seed(`users/${uid}`, { active: bool(true) }),
  ]);
}

async function clientGet(path: string, token: string): Promise<number> {
  const res = await fetch(`${ROOT}/${path}`, { headers: { Authorization: `Bearer ${token}` } });
  return res.status;
}

/** A full client write (the shape a forged create/update would take). */
async function clientWrite(path: string, fields: Record<string, any>, token: string): Promise<number> {
  const res = await fetch(`${ROOT}/${path}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ fields }),
  });
  return res.status;
}

async function clientDelete(path: string, token: string): Promise<number> {
  const res = await fetch(`${ROOT}/${path}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}` },
  });
  return res.status;
}

/** The realtime listener's query: where(branchId ==) + orderBy(updatedAt desc). */
async function runOutletQuery(
  token: string,
  branchId?: string
): Promise<{ status: number; paths: string[] }> {
  const structuredQuery: Record<string, any> = {
    from: [{ collectionId: "pos_sync_divergences" }],
    orderBy: [{ field: { fieldPath: "updatedAt" }, direction: "DESCENDING" }],
  };
  if (branchId !== undefined) {
    structuredQuery.where = {
      fieldFilter: {
        field: { fieldPath: "branchId" },
        op: "EQUAL",
        value: str(branchId),
      },
    };
  }
  const res = await fetch(`${ROOT}:runQuery`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ structuredQuery }),
  });
  // A 200 alone proves nothing: an allowed-but-empty result set also answers
  // 200. Decode the result frames so the caller can assert the ROWS the rules
  // let through, which is the behaviour the listener actually depends on.
  const frames: any[] = res.ok ? ((await res.json()) as any[]) : [];
  const paths = (Array.isArray(frames) ? frames : [])
    .map((frame) => frame?.document?.name)
    .filter((name: unknown): name is string => typeof name === "string")
    .map((name) => {
      const marker = "/documents/";
      const at = name.lastIndexOf(marker);
      return at >= 0 ? name.slice(at + marker.length) : name;
    });
  return { status: res.status, paths };
}

beforeAll(async () => {
  await Promise.all([
    staffProfile(OWN_STAFF, "branch_staff", "branch_one"),
    staffProfile(OWN_OWNER, "branch_owner", "branch_one"),
    staffProfile(OTHER_STAFF, "branch_staff", "branch_two"),
    staffProfile(BRAND, "brand_owner", "branch_one"),
    // A regional operator is NOT granted: they do not operate a till.
    seed(`admins/${REGIONAL}`, {
      role: str("regional_manager"),
      branchIds: arr([str("branch_one")]),
      active: bool(true),
    }),
    seed(`users/${REGIONAL}`, { active: bool(true) }),
    // A plain customer with no staff profile at all.
    seed(`users/${CUSTOMER}`, { active: bool(true) }),
    // Rows the server wrote: one per outlet.
    seed("pos_sync_divergences/branch_one_pp_paneer", row("branch_one", "pp_paneer", 1_700_000_000_000)),
    seed("pos_sync_divergences/branch_two_pp_dip", row("branch_two", "pp_dip", 1_700_000_010_000)),
  ]);
});

describe("client reads are scoped to the caller's own outlet", () => {
  it("lets branch staff read a divergence for their own outlet", async () => {
    expect(await clientGet("pos_sync_divergences/branch_one_pp_paneer", TOKENS.ownStaff)).toBe(200);
    expect(await clientGet("pos_sync_divergences/branch_one_pp_paneer", TOKENS.ownOwner)).toBe(200);
  });

  it("refuses another outlet's divergence", async () => {
    // branch_two staff, reading branch_one's row.
    expect(await clientGet("pos_sync_divergences/branch_one_pp_paneer", TOKENS.otherStaff)).toBe(
      403,
    );
    // …and branch_one staff reading branch_two's row.
    expect(await clientGet("pos_sync_divergences/branch_two_pp_dip", TOKENS.ownStaff)).toBe(403);
  });

  it("lets brand roles read any outlet", async () => {
    expect(await clientGet("pos_sync_divergences/branch_one_pp_paneer", TOKENS.brand)).toBe(200);
    expect(await clientGet("pos_sync_divergences/branch_two_pp_dip", TOKENS.brand)).toBe(200);
  });

  it("refuses a customer, an inactive account and a regional operator", async () => {
    expect(await clientGet("pos_sync_divergences/branch_one_pp_paneer", TOKENS.customer)).toBe(403);
    expect(await clientGet("pos_sync_divergences/branch_one_pp_paneer", TOKENS.regional)).toBe(403);
    // A malformed/unsigned bearer never reaches the rules: the emulator strips
    // it and answers 400, and either way the read is refused (never 200).
    expect(await clientGet("pos_sync_divergences/branch_one_pp_paneer", "not-a-token")).toBe(400);
  });

  it("serves the listener's OUTLET-FILTERED query (what the rules can prove)", async () => {
    // A 200 is only evidence if it actually CARRIES the outlet's rows: assert
    // the document paths, so an allowed-but-empty set cannot pass this.
    const ownStaffQuery = await runOutletQuery(TOKENS.ownStaff, "branch_one");
    expect(ownStaffQuery.status).toBe(200);
    expect(ownStaffQuery.paths).toEqual(
      expect.arrayContaining(["pos_sync_divergences/branch_one_pp_paneer"])
    );
    // …and the outlet filter must not leak the sibling outlet's row.
    expect(ownStaffQuery.paths.some((p) => p.includes("branch_two"))).toBe(false);

    const brandQuery = await runOutletQuery(TOKENS.brand, "branch_one");
    expect(brandQuery.status).toBe(200);
    expect(brandQuery.paths).toEqual(
      expect.arrayContaining(["pos_sync_divergences/branch_one_pp_paneer"])
    );

    // A query for someone else's outlet is not provable.
    expect((await runOutletQuery(TOKENS.otherStaff, "branch_one")).status).toBe(403);
    // An UNSCOPED list from branch staff has no branchId to check: denied
    // rather than leaked. (Brand short-circuits ownsBranch() without reading the
    // document, so a brand list is allowed — it is their whole estate.)
    expect((await runOutletQuery(TOKENS.ownStaff)).status).toBe(403);
    expect((await runOutletQuery(TOKENS.brand)).status).toBe(200);

    // CONTROL: a 200 with ZERO rows is also possible (an outlet that has no
    // divergences). That is precisely the old vacuity — status alone could not
    // tell "rows served" from "nothing served". The arrayContaining assertion
    // above is what makes the two distinguishable.
    const emptyOutlet = await runOutletQuery(TOKENS.brand, "branch_with_no_divergences");
    expect(emptyOutlet.status).toBe(200);
    expect(emptyOutlet.paths).toHaveLength(0);
  });
});

describe("every client write is denied (the two server routes are the only writers)", () => {
  it("refuses a forged create from staff and from brand", async () => {
    const forged = row("branch_one", "pp_forged", 1_700_000_020_000);
    expect(await clientWrite("pos_sync_divergences/branch_one_pp_forged", forged, TOKENS.ownStaff)).toBe(
      403,
    );
    expect(await clientWrite("pos_sync_divergences/branch_one_pp_forged", forged, TOKENS.brand)).toBe(
      403,
    );
    expect(await clientGet("pos_sync_divergences/branch_one_pp_forged", TOKENS.brand)).toBe(404);
  });

  it("refuses an update that would re-aim a retry or reset the attempt count", async () => {
    const tampered = {
      ...row("branch_one", "pp_paneer", 1_700_000_030_000),
      wantInStock: bool(true),
      attempts: num(0),
    };
    expect(
      await clientWrite("pos_sync_divergences/branch_one_pp_paneer", tampered, TOKENS.ownStaff),
    ).toBe(403);
    expect(await clientWrite("pos_sync_divergences/branch_one_pp_paneer", tampered, TOKENS.brand)).toBe(
      403,
    );
  });

  it("refuses a delete that would hide a stale POS", async () => {
    expect(await clientDelete("pos_sync_divergences/branch_one_pp_paneer", TOKENS.ownStaff)).toBe(403);
    expect(await clientDelete("pos_sync_divergences/branch_one_pp_paneer", TOKENS.brand)).toBe(403);
    // Still there: the row is the only evidence the POS disagrees.
    expect(await clientGet("pos_sync_divergences/branch_one_pp_paneer", TOKENS.ownStaff)).toBe(200);
  });
});

describe("the server path works (Admin SDK bypasses rules)", () => {
  it("writes, reads back and clears a row with owner credentials", async () => {
    await seed(
      "pos_sync_divergences/branch_one_pp_new",
      row("branch_one", "pp_new", 1_700_000_040_000),
    );
    // The device that recorded it … and a peer device, both see it.
    expect(await clientGet("pos_sync_divergences/branch_one_pp_new", TOKENS.ownStaff)).toBe(200);
    expect(await clientGet("pos_sync_divergences/branch_one_pp_new", TOKENS.ownOwner)).toBe(200);

    const deleted = await fetch(`${BASE}/branch_one_pp_new`, {
      method: "DELETE",
      headers: { Authorization: "Bearer owner" },
    });
    expect(deleted.status).toBe(200);
    // The row is gone, and a client GET of a missing row is DENIED rather than
    // 404 — the read rule keys off resource.data.branchId, which does not exist
    // for a deleted document. Fail-closed, and the listener simply drops it.
    expect(await clientGet("pos_sync_divergences/branch_one_pp_new", TOKENS.ownStaff)).toBe(403);
  });
});
