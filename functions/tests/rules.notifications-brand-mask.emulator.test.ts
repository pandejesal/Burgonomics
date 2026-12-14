import { beforeAll, describe, expect, it } from "vitest";

/**
 * Top-level notifications brand UPDATE mask - REAL Firestore emulator.
 *
 *   npx firebase emulators:exec --config ../firebase.json --only firestore \
 *     --project demo-burgonomics-notification-mask \
 *     "npx vitest run tests/rules.notifications-brand-mask.emulator.test.ts --hookTimeout=120000"
 *   (npm run test:firestore-rules:notification-mask)
 *
 * The defect this pins (audit wave 2026-12-14, finding 11): the brand arm of
 * notifications/{notifId} was an unmasked grant, so a brand client could
 * rewrite ANY field of ANY customer's inbox row (userId, body, priority) -
 * re-aiming a notification at another user or fabricating its content.
 * Read-receipts are the only legitimate client update; the user-scoped copy at
 * users/{uid}/notifications already carries that mask.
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
const PROJECT = process.env.FIRESTORE_RULES_PROJECT ?? "demo-burgonomics-notification-mask";
const ROOT = `http://${host}:${port}/v1/projects/${PROJECT}/databases/(default)/documents`;

const BRAND = "uid_nm_brand";
const CUSTOMER = "uid_nm_customer";
const OTHER_CUSTOMER = "uid_nm_other_customer";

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
  customer: tokenFor(CUSTOMER),
  otherCustomer: tokenFor(OTHER_CUSTOMER),
};

const str = (v: string) => ({ stringValue: v });
const bool = (v: boolean) => ({ booleanValue: v });
const ts = (ms: number) => ({ timestampValue: new Date(ms).toISOString() });
const NOW = 1_700_000_000_000;

const notification = (userId: string) => ({
  userId: str(userId),
  title: str("Your order is ready"),
  body: str("Pick it up at the counter"),
  priority: str("high"),
  read: bool(false),
  createdAt: ts(NOW),
  updatedAt: ts(NOW),
});

async function seed(path: string, fields: Record<string, any>): Promise<void> {
  const res = await fetch(`${ROOT}/${path}`, {
    method: "PATCH",
    headers: { Authorization: "Bearer owner", "Content-Type": "application/json" },
    body: JSON.stringify({ fields }),
  });
  if (!res.ok) throw new Error(`seed ${path} failed: ${res.status} ${await res.text()}`);
}

async function clientGet(path: string, token: string): Promise<number> {
  const res = await fetch(`${ROOT}/${path}`, { headers: { Authorization: `Bearer ${token}` } });
  return res.status;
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
    seed(`notifications/notif_customer`, notification(CUSTOMER)),
    seed(`notifications/notif_other`, notification(OTHER_CUSTOMER)),
    seed(`users/${CUSTOMER}/notifications/notif_scoped`, notification(CUSTOMER)),
    seed(`admins/${BRAND}`, { role: str("brand_owner"), active: bool(true) }),
    seed(`users/${BRAND}`, { active: bool(true) }),
    seed(`users/${CUSTOMER}`, { active: bool(true) }),
    seed(`users/${OTHER_CUSTOMER}`, { active: bool(true) }),
  ]);
}, 30_000);

describe("notifications/{notifId} update arms", () => {
  it("lets the owner and brand read, denies another customer", async () => {
    expect(await clientGet("notifications/notif_customer", TOKENS.customer)).toBe(200);
    expect(await clientGet("notifications/notif_customer", TOKENS.brand)).toBe(200);
    expect(await clientGet("notifications/notif_customer", TOKENS.otherCustomer)).toBe(403);
  });

  it("denies a brand rewrite of the inbox row's identity and content", async () => {
    // The audit finding: brand used to be able to re-aim the row at another
    // user, or rewrite what it says.
    expect(
      await clientPatch("notifications/notif_customer", { userId: str(OTHER_CUSTOMER) }, TOKENS.brand)
    ).toBe(403);
    expect(
      await clientPatch("notifications/notif_customer", { title: str("Refund approved") }, TOKENS.brand)
    ).toBe(403);
    expect(
      await clientPatch("notifications/notif_customer", { body: str("forged body") }, TOKENS.brand)
    ).toBe(403);
    expect(
      await clientPatch("notifications/notif_customer", { priority: str("low") }, TOKENS.brand)
    ).toBe(403);
  });

  it("allows read-receipts for the owner and for brand, nothing else", async () => {
    const receipt = { read: bool(true), readAt: ts(NOW + 1000), updatedAt: ts(NOW + 1000) };
    expect(await clientPatch("notifications/notif_customer", receipt, TOKENS.customer)).toBe(200);
    expect(await clientPatch("notifications/notif_customer", receipt, TOKENS.brand)).toBe(200);
    // Another customer can neither read nor update it.
    expect(await clientPatch("notifications/notif_customer", receipt, TOKENS.otherCustomer)).toBe(403);
    // The owner is still bounded by the same mask.
    expect(
      await clientPatch("notifications/notif_customer", { title: str("owner rewrite") }, TOKENS.customer)
    ).toBe(403);
  });

  it("keeps the user-scoped copy's existing mask unchanged", async () => {
    expect(
      await clientPatch(
        `users/${CUSTOMER}/notifications/notif_scoped`,
        { read: bool(true), readAt: ts(NOW + 2000), updatedAt: ts(NOW + 2000) },
        TOKENS.customer
      )
    ).toBe(200);
    expect(
      await clientPatch(
        `users/${CUSTOMER}/notifications/notif_scoped`,
        { title: str("scoped rewrite") },
        TOKENS.customer
      )
    ).toBe(403);
    // Brand authority never reached the user-scoped copy.
    expect(
      await clientPatch(
        `users/${CUSTOMER}/notifications/notif_scoped`,
        { read: bool(false) },
        TOKENS.brand
      )
    ).toBe(403);
  });
});
