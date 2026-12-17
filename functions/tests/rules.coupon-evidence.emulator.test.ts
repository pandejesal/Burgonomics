import { beforeAll, describe, expect, it } from "vitest";

/**
 * R5-F5: coupon reconciliation EVIDENCE is brand-owner readable, client
 * unwritable — REAL Firestore emulator, no mocks.
 *
 *   npx firebase emulators:exec --config ../firebase.json --only firestore \
 *     --project demo-burgonomics-coupon-evidence \
 *     "npx vitest run tests/rules.coupon-evidence.emulator.test.ts"
 *
 * The three collections (`coupon_conflicts`, `coupon_obligations`,
 * `coupon_gateway_bindings`) are written by the coupon authority as the
 * human-readable record of a commit that contradicted its binding/obligation.
 * They had NO rules match at all, so Firestore's default deny also hid them
 * from the brand owner who is supposed to reconcile them.
 *
 * Contract asserted here:
 *  - brand_owner reads all three (200);
 *  - branch_owner, branch_staff and an anonymous caller are denied (403);
 *  - NO client writes them, brand owner included (403) — the Admin SDK does.
 *
 * The file self-skips when no emulator is running, so the default `npm test`
 * (which starts none) is unaffected; `FIRESTORE_EMULATOR_HOST` enables it.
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
const PROJECT = process.env.FIRESTORE_RULES_PROJECT ?? "demo-burgonomics-coupon-evidence";
const BASE = `http://${host}:${port}/v1/projects/${PROJECT}/databases/(default)/documents`;

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const tokenFor = (uid: string) =>
  `${b64({ alg: "none", typ: "JWT" })}.${b64({
    sub: uid,
    user_id: uid,
    auth_time: 0,
    iat: 0,
    exp: 9_999_999_999,
  })}.`;

const BRAND = "uid_cpn_brand";
const BRANCH_OWNER = "uid_cpn_branch_owner";
const BRANCH_STAFF = "uid_cpn_branch_staff";
const BRANCH = "branch_cpn_a";

const CONFLICT = "cpn_conflict_1";
const OBLIGATION = "cpn_slot_1";
const BINDING = "order_cpn_gateway_1";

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

async function readAs(path: string, uid: string | null): Promise<number> {
  const res = await fetch(`${BASE}/${path}`, {
    headers: uid ? { Authorization: `Bearer ${tokenFor(uid)}` } : {},
  });
  return res.status;
}

async function patchAs(path: string, uid: string, field: string, value: any): Promise<number> {
  const res = await fetch(`${BASE}/${path}?updateMask.fieldPaths=${encodeURIComponent(field)}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${tokenFor(uid)}`, "Content-Type": "application/json" },
    body: JSON.stringify({ fields: { [field]: value } }),
  });
  return res.status;
}

const EVIDENCE_PATHS = [
  `coupon_conflicts/${CONFLICT}`,
  `coupon_obligations/${OBLIGATION}`,
  `coupon_gateway_bindings/${BINDING}`,
];

async function setup(): Promise<void> {
  await Promise.all([
    seed(`admins/${BRAND}`, { role: str("brand_owner"), active: bool(true) }),
    seed(`users/${BRAND}`, { active: bool(true) }),
    seed(`admins/${BRANCH_OWNER}`, { role: str("branch_owner"), branchId: str(BRANCH), active: bool(true) }),
    seed(`users/${BRANCH_OWNER}`, { active: bool(true) }),
    seed(`admins/${BRANCH_STAFF}`, { role: str("branch_staff"), branchId: str(BRANCH), active: bool(true) }),
    seed(`users/${BRANCH_STAFF}`, { active: bool(true) }),
    seed(`coupon_conflicts/${CONFLICT}`, {
      reason: str("capture_after_release"),
      state: str("review"),
      orderId: str("ord_cpn_1"),
    }),
    seed(`coupon_obligations/${OBLIGATION}`, { status: str("pending"), orderId: str("ord_cpn_1") }),
    seed(`coupon_gateway_bindings/${BINDING}`, {
      orderId: str("ord_cpn_1"),
      gatewayOrderId: str(BINDING),
      slotId: str(OBLIGATION),
    }),
  ]);
}

describe.skipIf(!process.env.FIRESTORE_EMULATOR_HOST)(
  "R5-F5 coupon evidence rules — real emulator",
  () => {
    beforeAll(setup);

    it("brand_owner reads every coupon evidence document", async () => {
      const statuses = await Promise.all(EVIDENCE_PATHS.map((path) => readAs(path, BRAND)));
      expect(statuses).toEqual([200, 200, 200]);
    });

    it("branch roles and anonymous callers cannot read the evidence", async () => {
      const [owner, staff, anon] = await Promise.all([
        Promise.all(EVIDENCE_PATHS.map((path) => readAs(path, BRANCH_OWNER))),
        Promise.all(EVIDENCE_PATHS.map((path) => readAs(path, BRANCH_STAFF))),
        Promise.all(EVIDENCE_PATHS.map((path) => readAs(path, null))),
      ]);
      expect(owner).toEqual([403, 403, 403]);
      expect(staff).toEqual([403, 403, 403]);
      expect(anon).toEqual([403, 403, 403]);
    });

    it("no client may write the evidence, brand owner included", async () => {
      const statuses = await Promise.all([
        patchAs(`coupon_conflicts/${CONFLICT}`, BRAND, "state", str("resolved")),
        patchAs(`coupon_obligations/${OBLIGATION}`, BRAND, "status", str("settled")),
        patchAs(`coupon_gateway_bindings/${BINDING}`, BRAND, "slotId", str("forged")),
      ]);
      expect(statuses).toEqual([403, 403, 403]);
    });
  }
);
