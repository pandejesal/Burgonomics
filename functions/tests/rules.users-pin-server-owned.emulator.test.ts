import { beforeAll, describe, expect, it } from "vitest";

/**
 * `users/{uid}` PIN fields are SERVER-OWNED - REAL Firestore emulator.
 *
 *   npx firebase emulators:exec --config ../firebase.json --only firestore \
 *     --project demo-burgonomics-users-pin \
 *     "npx vitest run tests/rules.users-pin-server-owned.emulator.test.ts --hookTimeout=120000"
 *
 * The defect this pins (staff/users audit): no route in functions/ ever writes
 * `pinSet`/`hashedPin` and there is no PIN set/verify exchange, yet the fields
 * were absent from every users/{uid} denylist. The partner console hashed a
 * 4-digit PIN in the browser and stamped `pinSet: true`, a client-asserted
 * security claim the roster then displayed. The denylist now covers create and
 * BOTH update arms; legitimate profile fields still write.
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
const PROJECT = process.env.FIRESTORE_RULES_PROJECT ?? "demo-burgonomics-users-pin";
const ROOT = `http://${host}:${port}/v1/projects/${PROJECT}/databases/(default)/documents`;

const BRAND = "uid_pin_brand";
const STAFF = "uid_pin_staff";
const NEW_STAFF = "uid_pin_new_staff";

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const tokenFor = (uid: string) =>
  `${b64({ alg: "none", typ: "JWT" })}.${b64({
    sub: uid,
    user_id: uid,
    auth_time: 0,
    iat: 0,
    exp: 9_999_999_999,
  })}.`;

const TOKENS = { brand: tokenFor(BRAND), staff: tokenFor(STAFF) };

const str = (v: string) => ({ stringValue: v });
const bool = (v: boolean) => ({ booleanValue: v });

async function seed(path: string, fields: Record<string, any>): Promise<void> {
  const res = await fetch(`${ROOT}/${path}`, {
    method: "PATCH",
    headers: { Authorization: "Bearer owner", "Content-Type": "application/json" },
    body: JSON.stringify({ fields }),
  });
  if (!res.ok) throw new Error(`seed ${path} failed: ${res.status} ${await res.text()}`);
}

async function clientPatch(path: string, fields: Record<string, any>, token: string): Promise<number> {
  const masks = Object.keys(fields)
    .map((field) => `updateMask.fieldPaths=${encodeURIComponent(field)}`)
    .join("&");
  const res = await fetch(`${ROOT}/${path}?${masks}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ fields }),
  });
  return res.status;
}

beforeAll(async () => {
  await Promise.all([
    seed(`admins/${BRAND}`, { role: str("brand_owner"), active: bool(true) }),
    seed(`admins/${STAFF}`, { role: str("branch_staff"), active: bool(true), branchIds: { arrayValue: { values: [str("br_1")] } } }),
    seed(`users/${BRAND}`, { active: bool(true), name: str("Brand") }),
    seed(`users/${STAFF}`, { active: bool(true), name: str("Asha") }),
  ]);
}, 30_000);

describe("users/{uid} PIN fields are server-owned", () => {
  it("denies a brand client stamping pinSet/hashedPin on ANOTHER user", async () => {
    expect(await clientPatch(`users/${STAFF}`, { pinSet: bool(true) }, TOKENS.brand)).toBe(403);
    expect(await clientPatch(`users/${STAFF}`, { hashedPin: str("claimed") }, TOKENS.brand)).toBe(403);
  });

  it("denies the account owner stamping their OWN pinSet", async () => {
    expect(await clientPatch(`users/${STAFF}`, { pinSet: bool(true) }, TOKENS.staff)).toBe(403);
    expect(await clientPatch(`users/${STAFF}`, { hashedPin: str("claimed") }, TOKENS.staff)).toBe(403);
  });

  it("denies client stamping phoneNumber / phoneVerifiedAt on create or update", async () => {
    expect(
      await clientPatch(`users/${STAFF}`, { phoneNumber: str("+919999999999") }, TOKENS.staff)
    ).toBe(403);
    expect(
      await clientPatch(`users/${STAFF}`, { phoneNumber: str("+919999999999") }, TOKENS.brand)
    ).toBe(403);
    const createUid = "uid_phone_create_deny";
    const createRes = await fetch(`${ROOT}/users?documentId=${createUid}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenFor(createUid)}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        fields: {
          phoneVerifiedAt: str("2026-01-01T00:00:00Z"),
        },
      }),
    });
    expect(createRes.status).toBe(403);
    // Control: self-create with ordinary fields + phone (authService writes phone) still works.
    const okUid = "uid_phone_create_ok";
    const okRes = await fetch(`${ROOT}/users?documentId=${okUid}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenFor(okUid)}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        fields: { name: str("Fresh User"), phone: str("+919876543210") },
      }),
    });
    expect(okRes.status).toBe(200);
  });

  it("control: legitimate profile fields still write", async () => {
    expect(await clientPatch(`users/${STAFF}`, { name: str("Asha Verma") }, TOKENS.brand)).toBe(200);
    expect(await clientPatch(`users/${STAFF}`, { name: str("Asha V.") }, TOKENS.staff)).toBe(200);
  });
});
