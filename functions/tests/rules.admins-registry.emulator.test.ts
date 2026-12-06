import { beforeAll, describe, expect, it } from "vitest";

/**
 * Review-5 finding 2 — the `admins/{uid}` role registry is SERVER-ONLY.
 *
 *   npx firebase emulators:exec --config ../firebase.json --only firestore \
 *     --project demo-burgonomics-admins-registry \
 *     "npx vitest run tests/rules.admins-registry.emulator.test.ts"
 *   (npm run test:firestore-rules:admins)
 *
 * Before this contract, `allow write: if isBrandOwner()` let a brand client
 * `setDoc(admins/{uid})` directly. That skipped every guard
 * `setUserCustomClaims` owns: role validation, the audit row, the claims
 * mirror, and refresh-token revocation. Role/suspension changes must travel
 * through POST /auth/assignRole, /auth/revokeRole and /auth/suspendStaff
 * (Admin SDK, which bypasses these rules).
 *
 * Reads are unchanged: self and brand. Both shipped clients only READ their own
 * registry row. The `Bearer owner` seed in beforeAll proves the server lane is
 * unaffected.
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
const PROJECT = process.env.FIRESTORE_RULES_PROJECT ?? "demo-burgonomics-admins-registry";
const BASE = `http://${host}:${port}/v1/projects/${PROJECT}/databases/(default)/documents`;

const BRAND = "uid_reg_brand";
const OPERATOR = "uid_reg_operator";
const OPERATOR_TWO = "uid_reg_operator_two";
const TARGET = "uid_reg_target";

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
  operator: tokenFor(OPERATOR),
  operatorTwo: tokenFor(OPERATOR_TWO),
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

async function read(path: string, token: string): Promise<number> {
  const res = await fetch(`${BASE}/${path}`, { headers: { Authorization: `Bearer ${token}` } });
  return res.status;
}

async function unauthRead(path: string): Promise<number> {
  const res = await fetch(`${BASE}/${path}`);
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

async function clientCreate(documentId: string, fields: Record<string, any>, token: string): Promise<number> {
  const res = await fetch(`${BASE}/admins?documentId=${documentId}`, {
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
  await Promise.all([
    seed(`admins/${uid}`, {
      role: str(role),
      active: bool(true),
      ...(branchId ? { branchId: str(branchId) } : {}),
    }),
    seed(`users/${uid}`, { active: bool(true) }),
  ]);
}

beforeAll(async () => {
  await Promise.all([
    staffProfile(BRAND, "brand_owner"),
    staffProfile(OPERATOR, "branch_staff", "branch_one"),
    staffProfile(OPERATOR_TWO, "branch_staff", "branch_two"),
    seed(`admins/${TARGET}`, { role: str("support"), active: bool(true) }),
    seed(`users/${TARGET}`, { active: bool(true) }),
  ]);
}, 30_000);

describe("admins/{uid} reads are unchanged", () => {
  it("lets the caller read its own registry row", async () => {
    expect(await read(`admins/${BRAND}`, TOKENS.brand)).toBe(200);
    expect(await read(`admins/${OPERATOR}`, TOKENS.operator)).toBe(200);
  });

  it("lets the brand owner read any registry row and denies a non-brand reader", async () => {
    expect(await read(`admins/${TARGET}`, TOKENS.brand)).toBe(200);
    expect(await read(`admins/${TARGET}`, TOKENS.operator)).toBe(403);
    expect(await read(`admins/${OPERATOR_TWO}`, TOKENS.operator)).toBe(403);
  });

  it("denies the unauthenticated reader", async () => {
    expect(await unauthRead(`admins/${BRAND}`)).toBe(403);
  });
});

describe("admins/{uid} writes are server-only", () => {
  it("denies the BRAND owner creating a registry row (would mint an unvalidated role)", async () => {
    expect(
      await clientCreate(
        "uid_reg_minted",
        { role: str("brand_owner"), active: bool(true) },
        TOKENS.brand
      )
    ).toBe(403);
  });

  it("denies the BRAND owner changing its own role or active flag", async () => {
    expect(
      await clientPatch(`admins/${BRAND}`, { role: str("customer") }, TOKENS.brand)
    ).toBe(403);
    expect(
      await clientPatch(`admins/${BRAND}`, { active: bool(false) }, TOKENS.brand)
    ).toBe(403);
  });

  it("denies the BRAND owner promoting another user or suspending them", async () => {
    expect(
      await clientPatch(`admins/${OPERATOR}`, { role: str("brand_owner") }, TOKENS.brand)
    ).toBe(403);
    expect(
      await clientPatch(`admins/${TARGET}`, { active: bool(false) }, TOKENS.brand)
    ).toBe(403);
  });

  it("denies an operator writing its own registry row", async () => {
    expect(
      await clientPatch(`admins/${OPERATOR}`, { role: str("branch_owner") }, TOKENS.operator)
    ).toBe(403);
  });

  it("denies a client delete of a registry row", async () => {
    expect(await clientDelete(`admins/${TARGET}`, TOKENS.brand)).toBe(403);
    expect(await clientDelete(`admins/${OPERATOR}`, TOKENS.operator)).toBe(403);
  });

  it("keeps the server (Admin SDK) lane working", async () => {
    // The route layer writes through the Admin SDK; `Bearer owner` is the
    // emulator's equivalent and bypasses these rules. A role change that would
    // be refused to a client succeeds here — proving the contract is
    // "server-only", not "nobody may ever change a role".
    expect(
      await clientPatch(`admins/${TARGET}`, { role: str("support"), active: bool(true) }, "owner")
    ).toBe(200);
  });
});
