import { beforeAll, describe, expect, it } from "vitest";

/**
 * Ticket client UPDATE mask - REAL Firestore emulator, no mocks.
 *
 *   npx firebase emulators:exec --config ../firebase.json --only firestore \
 *     --project demo-burgonomics-ticket-mask \
 *     "npx vitest run tests/rules.ticket-client-mask.emulator.test.ts --hookTimeout=120000"
 *   (npm run test:firestore-rules:ticket-mask)
 *
 * The defect this pins (audit wave 2026-12-14, finding 57): the branch/brand
 * client mask admitted `resolution` and `assignedTo.tier`, so a client could
 * plant an official-looking resolution the customer reads, or escalate the
 * tier itself, bypassing POST /tickets/resolve and /tickets/escalate (which
 * enforce staff role, branch scope, audit trail and the tier-rank check).
 *
 * Contract asserted here, for BOTH collections:
 *  - a client `resolution` write (plain string or money-audit map) is denied;
 *  - a client `assignedTo` / tier escalation is denied;
 *  - the legitimate workflow advance (non-terminal status) still succeeds
 *    when timestamps are server transforms;
 *  - a client timestamp that is not request.time (back/future-dated SLA
 *    clock) is denied;
 *  - terminal status writes and reopen/rewrite of a resolved ticket stay
 *    denied;
 *  - a foreign branch operator still cannot touch the ticket;
 *  - support/regional still have no write arm.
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
const PROJECT = process.env.FIRESTORE_RULES_PROJECT ?? "demo-burgonomics-ticket-mask";
const ROOT = `http://${host}:${port}/v1/projects/${PROJECT}/databases/(default)/documents`;

const BRAND = "uid_tkm_brand";
const BRANCH_OWNER = "uid_tkm_branch_owner";
const BRANCH_STAFF = "uid_tkm_branch_staff";
const FOREIGN_OWNER = "uid_tkm_foreign_owner";
const SUPPORT = "uid_tkm_support";
const REGIONAL = "uid_tkm_regional";
const CUSTOMER = "uid_tkm_customer";

const BRANCH = "branch_one";
const OTHER_BRANCH = "branch_two";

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
  branchOwner: tokenFor(BRANCH_OWNER),
  branchStaff: tokenFor(BRANCH_STAFF),
  foreignOwner: tokenFor(FOREIGN_OWNER),
  support: tokenFor(SUPPORT),
  regional: tokenFor(REGIONAL),
};

const str = (v: string) => ({ stringValue: v });
const bool = (v: boolean) => ({ booleanValue: v });
const arr = (values: any[]) => ({ arrayValue: { values } });
const num = (v: number) => ({ integerValue: String(v) });
const map = (fields: Record<string, any>) => ({ mapValue: { fields } });
const ts = (ms: number) => ({ timestampValue: new Date(ms).toISOString() });
const NOW = 1_700_000_000_000;

const COLLECTIONS = ["support_tickets", "tickets"] as const;

const ticket = (status = "open") => ({
  ticketNumber: str("TKT-MASK-1"),
  subject: str("Refund not received"),
  description: str("Order was cancelled but the refund never landed."),
  category: str("refund"),
  type: str("support"),
  branchId: str(BRANCH),
  customerId: str(CUSTOMER),
  customerName: str("Asha"),
  status: str(status),
  targetTier: str("brand_support"),
  assignedTo: map({ tier: str("branch") }),
  timeline: arr([map({ action: str("ticket_created") })]),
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

async function staffProfile(uid: string, role: string, branchId: string | null): Promise<void> {
  const adminFields: Record<string, any> = { role: str(role), active: bool(true) };
  if (branchId !== null) adminFields.branchId = str(branchId);
  await Promise.all([
    seed(`admins/${uid}`, adminFields),
    seed(`users/${uid}`, { active: bool(true) }),
  ]);
}

/**
 * One client write through documents:commit with an exact field mask and
 * optional server-value transforms. A transform is what
 * `FieldValue.serverTimestamp()` sends; the rules compare the resulting value
 * with `request.time`.
 */
async function clientPatch(
  path: string,
  fields: Record<string, any>,
  token: string,
  transforms: string[] = []
): Promise<number> {
  const write: Record<string, any> = {
    update: {
      name: `projects/${PROJECT}/databases/(default)/documents/${path}`,
      fields,
    },
    updateMask: { fieldPaths: [...Object.keys(fields), ...transforms] },
  };
  if (transforms.length > 0) {
    write.updateTransforms = transforms.map((fieldPath) => ({
      fieldPath,
      setToServerValue: "REQUEST_TIME",
    }));
  }
  const res = await fetch(`${ROOT}:commit`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ writes: [write] }),
  });
  return res.status;
}

beforeAll(async () => {
  const collections = COLLECTIONS.flatMap((collectionId) => [
    seed(`${collectionId}/ticket_open`, ticket("open")),
    seed(`${collectionId}/ticket_resolved`, {
      ...ticket("resolved"),
      resolution: str("Refunded by staff."),
    }),
  ]);
  await Promise.all([
    ...collections,
    staffProfile(BRAND, "brand_owner", BRANCH),
    staffProfile(BRANCH_OWNER, "branch_owner", BRANCH),
    staffProfile(BRANCH_STAFF, "branch_staff", BRANCH),
    staffProfile(FOREIGN_OWNER, "branch_owner", OTHER_BRANCH),
    staffProfile(SUPPORT, "support", null),
    seed(`admins/${REGIONAL}`, {
      role: str("regional_manager"),
      branchIds: arr([str(BRANCH)]),
      active: bool(true),
    }),
    seed(`users/${REGIONAL}`, { active: bool(true) }),
    seed(`users/${CUSTOMER}`, { active: bool(true), name: str("Asha") }),
  ]);
}, 60_000);

describe.each(COLLECTIONS)("%s client update mask", (collectionId) => {
  const ticketPath = `${collectionId}/ticket_open`;

  it("denies a client-planted resolution string and money-audit map", async () => {
    expect(
      await clientPatch(ticketPath, { resolution: str("Refund approved by brand") }, TOKENS.brand)
    ).toBe(403);
    expect(
      await clientPatch(
        ticketPath,
        {
          resolution: map({
            action: str("full_refund"),
            amount: num(349),
            couponCode: str("WELCOME10"),
            refundResult: map({ refundId: str("rfnd_fake"), success: bool(true) }),
            resolvedBy: str(BRAND),
          }),
        },
        TOKENS.brand
      )
    ).toBe(403);
    expect(
      await clientPatch(ticketPath, { resolution: str("branch says resolved") }, TOKENS.branchOwner)
    ).toBe(403);
  });

  it("denies client tier assignment and escalation", async () => {
    expect(
      await clientPatch(
        ticketPath,
        { assignedTo: map({ tier: str("developer_team") }) },
        TOKENS.brand
      )
    ).toBe(403);
    expect(
      await clientPatch(
        ticketPath,
        { assignedTo: map({ tier: str("brand_support") }) },
        TOKENS.branchOwner
      )
    ).toBe(403);
    // Branch staff cannot move the tier either.
    expect(
      await clientPatch(
        ticketPath,
        { assignedTo: map({ tier: str("brand_support") }) },
        TOKENS.branchStaff
      )
    ).toBe(403);
  });

  it("allows the legitimate non-terminal status advance with server timestamps", async () => {
    expect(
      await clientPatch(
        ticketPath,
        { status: str("in_progress") },
        TOKENS.branchOwner,
        ["updatedAt", "lastActivityAt"]
      )
    ).toBe(200);
    expect(
      await clientPatch(
        ticketPath,
        { status: str("escalated") },
        TOKENS.brand,
        ["updatedAt", "lastActivityAt"]
      )
    ).toBe(200);
    // A plain updatedAt-only refresh is still a legal workflow touch.
    expect(await clientPatch(ticketPath, {}, TOKENS.branchStaff, ["updatedAt"])).toBe(200);
  });

  it("denies client timestamps that are not request.time", async () => {
    // Backdated SLA clock (no transform): the value is a real timestamp but
    // not the request time, so the pin refuses it.
    expect(
      await clientPatch(
        ticketPath,
        { status: str("open"), updatedAt: ts(NOW) },
        TOKENS.branchOwner
      )
    ).toBe(403);
    expect(
      await clientPatch(
        ticketPath,
        { lastActivityAt: ts(NOW + 999_999) },
        TOKENS.brand
      )
    ).toBe(403);
  });

  it("denies terminal status and any rewrite of a resolved ticket", async () => {
    expect(
      await clientPatch(
        ticketPath,
        { status: str("resolved") },
        TOKENS.brand,
        ["updatedAt"]
      )
    ).toBe(403);
    const resolvedPath = `${collectionId}/ticket_resolved`;
    expect(
      await clientPatch(resolvedPath, { status: str("open") }, TOKENS.branchOwner, ["updatedAt"])
    ).toBe(403);
    expect(
      await clientPatch(resolvedPath, { resolution: str("rewritten") }, TOKENS.brand)
    ).toBe(403);
    // The one field left writable on a terminal ticket is the audit stamp.
    expect(await clientPatch(resolvedPath, {}, TOKENS.brand, ["updatedAt"])).toBe(200);
    expect(
      await clientPatch(resolvedPath, { updatedAt: ts(NOW) }, TOKENS.brand)
    ).toBe(403);
  });

  it("keeps branch scope and the support/regional read-only posture", async () => {
    expect(
      await clientPatch(ticketPath, { status: str("open") }, TOKENS.foreignOwner, ["updatedAt"])
    ).toBe(403);
    expect(
      await clientPatch(ticketPath, { status: str("open") }, TOKENS.support, ["updatedAt"])
    ).toBe(403);
    expect(
      await clientPatch(ticketPath, { status: str("open") }, TOKENS.regional, ["updatedAt"])
    ).toBe(403);
  });
});
