import { beforeAll, describe, expect, it } from "vitest";

/**
 * 2026-12-09 ALLOWLIST audit — REAL Firestore emulator, no mocks.
 *
 *   firebase emulators:exec --config ../firebase.json --only firestore \
 *     --project demo-burgonomics-order-allowlist \
 *     "npx vitest run tests/rules.order-update-allowlist.emulator.test.ts"
 *
 * The old `orders` update rule was a DENYLIST: every field absent from
 * `orderServerOwnedKeys()` stayed client-writable, including money/authority
 * leaves such as `payment.refundStatus`, `payment.status` and
 * `cashCompletedAtMs`. This suite pins the replacement allowlist:
 *   - staff/brand clients may touch ONLY the enumerated operational `notes`;
 *   - customer clients keep exactly their `{whatsappOptIn, updatedAt}` lane;
 *   - every money/authority field is denied for branch_staff and brand owner.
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
const PROJECT = process.env.FIRESTORE_RULES_PROJECT ?? "demo-burgonomics-order-allowlist";
const BASE = `http://${host}:${port}/v1/projects/${PROJECT}/databases/(default)/documents`;

const BRAND = "uid_allowlist_brand";
const STAFF = "uid_allowlist_branch_staff";
const OWNER = "uid_allowlist_branch_owner";
const CUSTOMER = "uid_allowlist_customer";
const BRANCH = "branch_allowlist";
const ORDER = "order_allowlist";

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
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
  staff: tokenFor(STAFF),
  owner: tokenFor(OWNER),
  customer: tokenFor(CUSTOMER),
};

const str = (value: string) => ({ stringValue: value });
const bool = (value: boolean) => ({ booleanValue: value });
const num = (value: number) => ({ integerValue: String(value) });
const map = (fields: Record<string, unknown>) => ({ mapValue: { fields } });

/** Builds the REST `fields` map for a (possibly dotted) field path. */
function nestedValue(fieldPath: string, value: unknown): Record<string, unknown> {
  const segments = fieldPath.split(".");
  let node: unknown = value;
  for (let index = segments.length - 1; index > 0; index -= 1) {
    node = map({ [segments[index]]: node });
  }
  return { [segments[0]]: node };
}

async function seed(path: string, fields: Record<string, unknown>): Promise<void> {
  const response = await fetch(`${BASE}/${path}`, {
    method: "PATCH",
    headers: { Authorization: "Bearer owner", "Content-Type": "application/json" },
    body: JSON.stringify({ fields }),
  });
  if (!response.ok) throw new Error(`seed ${path} failed: ${response.status} ${await response.text()}`);
}

async function patchFields(
  path: string,
  token: string,
  fields: Record<string, unknown>,
  maskPaths: string[],
): Promise<number> {
  const query = maskPaths.map((fieldPath) => `updateMask.fieldPaths=${encodeURIComponent(fieldPath)}`).join("&");
  const response = await fetch(`${BASE}/${path}?${query}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ fields }),
  });
  return response.status;
}

async function patchField(path: string, token: string, fieldPath: string, value: unknown): Promise<number> {
  return patchFields(path, token, nestedValue(fieldPath, value), [fieldPath]);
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
    staffProfile(STAFF, "branch_staff"),
    staffProfile(OWNER, "branch_owner"),
    seed(`branches/${BRANCH}`, { name: str("Allowlist Outlet"), active: bool(true) }),
    seed(`orders/${ORDER}`, {
      id: str(ORDER),
      branchId: str(BRANCH),
      customerId: str(CUSTOMER),
      userId: str(CUSTOMER),
      orderType: str("takeaway"),
      status: map({ code: str("CONFIRMED"), terminal: bool(false) }),
      notes: str("original"),
      payment: map({ status: str("pending"), method: str("online"), capturedAmountPaise: num(0) }),
      whatsappOptIn: bool(false),
    }),
  ]);
}, 30_000);

// Fields that were writable under the old DENYLIST and are now server-only.
const DENIED_FIELDS: Array<[string, unknown]> = [
  // The five planted values from the audit finding.
  ["payment.refundStatus", str("REFUNDING")],
  ["payment.status", str("completed")],
  ["payment.method", str("cod")],
  ["payment.razorpayOrderId", str("order_forged")],
  ["cashCompletedAtMs", num(1_700_000_000_000)],
  // Other authority fields named in the audit, plus the walk-in / OTP proof.
  ["refundObligation", map({ status: str("PENDING"), amountPaise: num(99_999) })],
  ["cancelledFromStatus", str("CONFIRMED")],
  ["counterUpiCollectedPaise", num(99_999)],
  ["counterUpiCompletedAtMs", num(1_700_000_000_000)],
  ["counterUpiReturnedTotalPaise", num(99_999)],
  ["counterUpiReturnMethod", str("cash")],
  ["settlementEffectiveAtMs", num(1_700_000_000_000)],
  ["refundedTotalPaise", num(99_999)],
  ["refundLedger", map({ forged: num(99_999) })],
  ["receiptEvidence", map({ source: str("cash"), paise: num(99_999) })],
  ["cashCollectedPaise", num(99_999)],
  ["cashCollectedAt", str("2026-12-09T00:00:00.000Z")],
  ["walkInActorUid", str("uid_forged")],
  ["walkInRequestHash", str("forged")],
  ["walkInReceipt", map({ forged: bool(true) })],
  ["deliveryOtpHash", str("forged")],
  ["deliveryOtp", str("000000")],
];

const STAFF_ROLES: Array<[string, string]> = [
  ["branch_staff", TOKENS.staff],
  ["brand_owner", TOKENS.brand],
];

describe("orders client updates are an ALLOWLIST (emulator)", () => {
  it("builds a valid nested REST patch (Admin SDK control)", async () => {
    // `Bearer owner` bypasses rules: proves the dotted-path body/mask format
    // behind the 403 assertions is well-formed and not a 400 in disguise.
    expect(await patchField(`orders/${ORDER}`, "owner", "payment.status", str("pending"))).toBe(200);
  });

  it.each(STAFF_ROLES)("%s cannot write any money/authority field", async (_role, token) => {
    for (const [fieldPath, value] of DENIED_FIELDS) {
      expect(await patchField(`orders/${ORDER}`, token, fieldPath, value), fieldPath).toBe(403);
    }
  });

  it("branch_owner and branch_staff cannot forge the counterUpiReturnMethod receipt marker", async () => {
    // Server-written by the counter-return endpoint (customer's choice of UPI
    // vs cash); reserved in orderServerOwnedKeys() next to its sibling
    // counterUpiReturnedTotalPaise so the deny survives any allowlist change.
    expect(await patchField(`orders/${ORDER}`, TOKENS.owner, "counterUpiReturnMethod", str("cash"))).toBe(403);
    expect(await patchField(`orders/${ORDER}`, TOKENS.staff, "counterUpiReturnMethod", str("upi"))).toBe(403);
  });

  it.each(STAFF_ROLES)("%s cannot write an unenumerated operational field", async (_role, token) => {
    expect(await patchField(`orders/${ORDER}`, token, "customerName", str("Forged"))).toBe(403);
  });

  it("keeps the branch_staff notes edit (the enumerated operational key)", async () => {
    expect(await patchField(`orders/${ORDER}`, TOKENS.staff, "notes", str("branch note"))).toBe(200);
  });

  it("keeps the brand owner notes edit (the enumerated operational key)", async () => {
    expect(await patchField(`orders/${ORDER}`, TOKENS.brand, "notes", str("brand note"))).toBe(200);
  });

  it("keeps the branch owner notes edit (the enumerated operational key)", async () => {
    expect(await patchField(`orders/${ORDER}`, TOKENS.owner, "notes", str("owner note"))).toBe(200);
  });

  it("keeps the exact customer whatsappOptIn/updatedAt merge lane", async () => {
    expect(
      await patchFields(
        `orders/${ORDER}`,
        TOKENS.customer,
        { whatsappOptIn: bool(true), updatedAt: str("2026-12-09T00:00:00.000Z") },
        ["whatsappOptIn", "updatedAt"],
      ),
    ).toBe(200);
  });

  it("keeps the customer whatsappOptIn-only write", async () => {
    expect(await patchField(`orders/${ORDER}`, TOKENS.customer, "whatsappOptIn", bool(false))).toBe(200);
  });

  it("still denies the customer any staff operational key", async () => {
    expect(await patchField(`orders/${ORDER}`, TOKENS.customer, "notes", str("forged"))).toBe(403);
  });
});
