import { beforeAll, describe, expect, it } from "vitest";

/**
 * orders-notify-c11 optional hardening — REAL Firestore emulator, no mocks.
 *
 *   firebase emulators:exec --config ../firebase.json --only firestore \
 *     --project demo-burgonomics-orders-rules \
 *     "npx vitest run tests/rules.orders-walkin-server-owned.emulator.test.ts"
 *
 * `createWalkIn.ts` stamps `walkInActorUid` from the server caller. Order birth
 * is already server-only, but an update must not let a client plant or rewrite
 * that identity: it is the audit link for a counter sale.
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
const PROJECT = process.env.FIRESTORE_RULES_PROJECT ?? "demo-burgonomics-orders-rules";
const BASE = `http://${host}:${port}/v1/projects/${PROJECT}/databases/(default)/documents`;

const BRAND = "uid_c11_orders_brand";
const OWNER = "uid_c11_orders_owner";
const BRANCH = "branch_c11_orders";
const ORDER = "order_c11_walkin";

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const tokenFor = (uid: string) =>
  `${b64({ alg: "none", typ: "JWT" })}.${b64({
    sub: uid,
    user_id: uid,
    auth_time: 0,
    iat: 0,
    exp: 9_999_999_999,
  })}.`;

const TOKENS = { brand: tokenFor(BRAND), owner: tokenFor(OWNER) };

const str = (v: string) => ({ stringValue: v });
const bool = (v: boolean) => ({ booleanValue: v });
const num = (v: number) => ({ integerValue: String(v) });

async function seed(path: string, fields: Record<string, any>): Promise<void> {
  const res = await fetch(`${BASE}/${path}`, {
    method: "PATCH",
    headers: { Authorization: "Bearer owner", "Content-Type": "application/json" },
    body: JSON.stringify({ fields }),
  });
  if (!res.ok) throw new Error(`seed ${path} failed: ${res.status} ${await res.text()}`);
}

async function patchAs(path: string, token: string, field: string, value: any): Promise<number> {
  const res = await fetch(`${BASE}/${path}?updateMask.fieldPaths=${encodeURIComponent(field)}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ fields: { [field]: value } }),
  });
  return res.status;
}

async function createAs(token: string, documentId: string, field: string, value: any): Promise<number> {
  const res = await fetch(`${BASE}/orders?documentId=${encodeURIComponent(documentId)}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ fields: { [field]: value } }),
  });
  return res.status;
}

async function staffProfile(uid: string, role: string): Promise<void> {
  await Promise.all([
    seed(`admins/${uid}`, { role: str(role), branchId: str(BRANCH), active: bool(true) }),
    seed(`users/${uid}`, { active: bool(true) }),
  ]);
}

beforeAll(async () => {
  await Promise.all([
    staffProfile(BRAND, "brand_owner"),
    staffProfile(OWNER, "branch_owner"),
    seed(`branches/${BRANCH}`, { name: str("Surat"), active: bool(true) }),
    seed(`orders/${ORDER}`, {
      id: str(ORDER),
      branchId: str(BRANCH),
      customerId: str("cust_walkin"),
      userId: str("cust_walkin"),
      orderType: str("walkin"),
      status: { mapValue: { fields: { code: str("PLACED"), terminal: bool(false) } } },
      notes: str("original"),
    }),
  ]);
}, 30_000);

describe("walkInActorUid is server-owned on order updates", () => {
  it("denies a brand owner planting the counter actor", async () => {
    expect(
      await patchAs(`orders/${ORDER}`, TOKENS.brand, "walkInActorUid", str("uid_forged_brand"))
    ).toBe(403);
  });

  it("denies a branch owner rewriting an already-stamped counter actor", async () => {
    await seed(`orders/${ORDER}`, {
      id: str(ORDER),
      branchId: str(BRANCH),
      customerId: str("cust_walkin"),
      userId: str("cust_walkin"),
      orderType: str("walkin"),
      status: { mapValue: { fields: { code: str("PLACED"), terminal: bool(false) } } },
      notes: str("original"),
      walkInActorUid: str("uid_real_server_actor"),
    });
    expect(
      await patchAs(`orders/${ORDER}`, TOKENS.owner, "walkInActorUid", str("uid_forged_owner"))
    ).toBe(403);
  });

  it("still allows the ordinary notes edit staff really perform", async () => {
    expect(await patchAs(`orders/${ORDER}`, TOKENS.owner, "notes", str("updated"))).toBe(200);
  });
});

describe("counter-UPI money facts are server-owned", () => {
  const moneyFields = ["counterUpiCollectedPaise", "counterUpiCompletedAtMs", "settlementEffectiveAtMs"];
  const roles = [
    ["brand owner", TOKENS.brand],
    ["branch owner", TOKENS.owner],
  ] as const;

  for (const [label, token] of roles) {
    it.each(moneyFields)("denies a %s creating %s on an order", async (field) => {
      expect(await createAs(token, `order_c11_${field}_${label.replace(/\s/g, "_")}`, field, num(12_345))).toBe(403);
    });

    it.each(moneyFields)("denies a %s updating %s on an order", async (field) => {
      expect(await patchAs(`orders/${ORDER}`, token, field, num(99_999))).toBe(403);
    });
  }
});
