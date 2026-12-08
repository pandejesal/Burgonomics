import { beforeAll, describe, expect, it } from "vitest";

/**
 * Anonymous-read closure for `app_settings` and the legacy `petpooja_*` mirrors.
 * REAL Firestore emulator, no mocks:
 *
 *   firebase emulators:exec --config ../firebase.json --only firestore \
 *     --project demo-burgonomics-public-reads \
 *     "npx vitest run tests/rules.public-surfaces.emulator.test.ts --hookTimeout=120000"
 *
 * Proof required by the audit:
 *  - anonymous AND customer callers are denied on every allowlisted
 *    `app_settings` id, on an unknown id, on the whole-collection list query,
 *    and on all three `petpooja_*` collections (GET + list).
 *  - every role in staffRoles() (branch_staff, branch_owner,
 *    regional_manager, support, brand_owner, developer) can GET the three allowlisted
 *    `app_settings` ids and read the `petpooja_*` mirrors, but cannot read an
 *    unknown settings id or enumerate `app_settings`.
 *  - writes remain brand-only for `app_settings` and client-denied for the
 *    mirrors. Admin SDK/server writes are unaffected by these rules and are
 *    deliberately NOT tested here: the emulator's `Bearer owner` header used
 *    to seed fixtures already exercises the bypass and is not a rules path.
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
const PROJECT = process.env.FIRESTORE_RULES_PROJECT ?? "demo-burgonomics-public-reads";
const ROOT = `http://${host}:${port}/v1/projects/${PROJECT}/databases/(default)/documents`;

type FieldValue =
  | { stringValue: string }
  | { booleanValue: boolean }
  | { arrayValue: { values: FieldValue[] } };

const str = (value: string): FieldValue => ({ stringValue: value });
const bool = (value: boolean): FieldValue => ({ booleanValue: value });

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const tokenFor = (uid: string) =>
  `${b64({ alg: "none", typ: "JWT" })}.${b64({
    sub: uid,
    user_id: uid,
    auth_time: 0,
    iat: 0,
    exp: 9_999_999_999,
  })}.`;

// Mirrors staffRoles() in firestore.rules in full — a future role added there
// must be added here or this matrix stops proving the whole staff surface.
const STAFF = {
  branchStaff: { uid: "uid_ps_branch_staff", role: "branch_staff" },
  branchOwner: { uid: "uid_ps_branch_owner", role: "branch_owner" },
  regionalManager: { uid: "uid_ps_regional", role: "regional_manager" },
  support: { uid: "uid_ps_support", role: "support" },
  brandOwner: { uid: "uid_ps_brand", role: "brand_owner" },
  developer: { uid: "uid_ps_developer", role: "developer" },
} as const;

// brandRoles() = brand_owner + developer: both are staff AND both may write
// app_settings; the other four staff roles may read but never write it.
const BRAND_KEYS = ["brandOwner", "developer"] as const;
const NON_BRAND_KEYS = [
  "branchStaff",
  "branchOwner",
  "regionalManager",
  "support",
  "customer",
] as const;
const CUSTOMER = "uid_ps_customer";

const tokens = {
  ...Object.fromEntries(Object.entries(STAFF).map(([key, s]) => [key, tokenFor(s.uid)])),
  customer: tokenFor(CUSTOMER),
} as Record<keyof typeof STAFF | "customer", string>;

const ALLOWED_IDS = ["partner_settings", "loyalty_config", "pricing"] as const;
const UNKNOWN_ID = "future_secret_settings";
const PETPOOJA = [
  { collection: "petpooja_categories", doc: "cat_ps_one" },
  { collection: "petpooja_products", doc: "prod_ps_one" },
  { collection: "petpooja_offers", doc: "offer_ps_one" },
] as const;

async function seed(path: string, fields: Record<string, FieldValue>): Promise<void> {
  const res = await fetch(`${ROOT}/${path}`, {
    method: "PATCH",
    headers: { Authorization: "Bearer owner", "Content-Type": "application/json" },
    body: JSON.stringify({ fields }),
  });
  if (!res.ok) throw new Error(`seed ${path} failed: ${res.status} ${await res.text()}`);
}

async function get(path: string, token?: string): Promise<number> {
  const res = await fetch(`${ROOT}/${path}`, {
    headers: token === undefined ? {} : { Authorization: `Bearer ${token}` },
  });
  return res.status;
}

/**
 * Collection-list read, exactly what `getDocs(collection(db, 'app_settings'))`
 * turns into. Decodes the frames so an allowed-but-empty answer cannot pass as
 * a denied query, and vice versa.
 */
async function list(
  collectionId: string,
  token?: string
): Promise<{ status: number; paths: string[] }> {
  const res = await fetch(`${ROOT}:runQuery`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify({ structuredQuery: { from: [{ collectionId }] } }),
  });
  const body: unknown = res.ok ? await res.json() : [];
  const paths = (Array.isArray(body) ? body : [])
    .map((frame) => (frame as { document?: { name?: unknown } })?.document?.name)
    .filter((name): name is string => typeof name === "string")
    .map((name) => {
      const marker = "/documents/";
      const at = name.lastIndexOf(marker);
      return at >= 0 ? name.slice(at + marker.length) : name;
    });
  return { status: res.status, paths };
}

async function patch(path: string, field: string, value: FieldValue, token: string): Promise<number> {
  const res = await fetch(`${ROOT}/${path}?updateMask.fieldPaths=${encodeURIComponent(field)}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ fields: { [field]: value } }),
  });
  return res.status;
}

async function create(
  collectionId: string,
  docId: string,
  fields: Record<string, FieldValue>,
  token: string
): Promise<number> {
  const res = await fetch(`${ROOT}/${collectionId}?documentId=${docId}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ fields }),
  });
  return res.status;
}

beforeAll(async () => {
  const profiles = Object.values(STAFF).flatMap(({ uid, role }) => [
    seed(`admins/${uid}`, { role: str(role), active: bool(true), branchId: str("branch_ps") }),
    seed(`users/${uid}`, { active: bool(true) }),
  ]);
  await Promise.all([
    ...profiles,
    seed(`users/${CUSTOMER}`, { active: bool(true) }),
    ...ALLOWED_IDS.map((id) => seed(`app_settings/${id}`, { value: str(`config_${id}`) })),
    seed(`app_settings/${UNKNOWN_ID}`, { value: str("not_for_clients") }),
    ...PETPOOJA.map(({ collection, doc }) =>
      seed(`${collection}/${doc}`, { name: str(`legacy_${collection}`) })
    ),
  ]);
}, 30_000);

describe("anonymous and customer callers see none of the old public surface", () => {
  const callers = [
    ["anonymous", undefined],
    ["customer", tokens.customer],
  ] as const;

  for (const [label, token] of callers) {
    it(`${label} cannot GET any allowlisted app_settings id, nor an unknown one`, async () => {
      for (const id of [...ALLOWED_IDS, UNKNOWN_ID]) {
        expect(await get(`app_settings/${id}`, token), `${label} ${id}`).toBe(403);
      }
    });

    it(`${label} cannot enumerate app_settings`, async () => {
      expect((await list("app_settings", token)).status).toBe(403);
    });

    it(`${label} cannot GET or enumerate the three petpooja mirrors`, async () => {
      for (const { collection, doc } of PETPOOJA) {
        expect(await get(`${collection}/${doc}`, token), `${label} GET ${collection}`).toBe(403);
        expect((await list(collection, token)).status, `${label} list ${collection}`).toBe(403);
      }
    });
  }
});

describe("staff keep the Partner admin reads, customers and enumerators do not", () => {
  for (const [key, profile] of Object.entries(STAFF)) {
    const token = tokens[key as keyof typeof STAFF];

    it(`${profile.role} reads the three allowlisted settings docs`, async () => {
      for (const id of ALLOWED_IDS) {
        expect(await get(`app_settings/${id}`, token), `${profile.role} ${id}`).toBe(200);
      }
    });

    it(`${profile.role} is denied an unknown settings id and the collection list`, async () => {
      expect(await get(`app_settings/${UNKNOWN_ID}`, token)).toBe(403);
      expect((await list("app_settings", token)).status).toBe(403);
    });

    it(`${profile.role} reads the petpooja mirrors (GET and list return rows)`, async () => {
      for (const { collection, doc } of PETPOOJA) {
        expect(await get(`${collection}/${doc}`, token), `${profile.role} GET ${collection}`).toBe(
          200
        );
        const rows = await list(collection, token);
        expect(rows.status, `${profile.role} list ${collection}`).toBe(200);
        expect(rows.paths, `${profile.role} list ${collection} rows`).toContain(
          `${collection}/${doc}`
        );
      }
    });
  }
});

describe("writes stay brand-only and server-owned", () => {
  it("allows both brand roles (brand_owner, developer) to write settings docs", async () => {
    for (const key of BRAND_KEYS) {
      expect(await patch("app_settings/pricing", "value", str("updated"), tokens[key]), key).toBe(
        200
      );
      expect(
        await create("app_settings", `brand_created_${key}`, { value: str("new") }, tokens[key]),
        key
      ).toBe(200);
    }
  });

  it("denies non-brand client writes to app_settings", async () => {
    for (const key of NON_BRAND_KEYS) {
      expect(await patch("app_settings/pricing", "value", str("hijack"), tokens[key]), key).toBe(
        403
      );
      expect(await create("app_settings", `created_by_${key}`, { value: str("x") }, tokens[key]), key).toBe(
        403
      );
    }
    // The REST emulator rejects an unauthenticated POST before evaluating
    // rules (400); either way the write is refused, never 200.
    expect([400, 403]).toContain(
      await create("app_settings", "created_by_anon", { value: str("x") })
    );
  });

  it("denies every client write to the petpooja mirrors, brand roles included", async () => {
    for (const { collection, doc } of PETPOOJA) {
      for (const key of BRAND_KEYS) {
        expect(
          await patch(`${collection}/${doc}`, "name", str("hijack"), tokens[key]),
          `${key} ${collection}`
        ).toBe(403);
      }
      expect(
        await create(collection, `client_${doc}`, { name: str("hijack") }, tokens.branchStaff)
      ).toBe(403);
    }
  });
});
