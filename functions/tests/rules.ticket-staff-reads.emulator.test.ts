import { beforeAll, describe, expect, it } from "vitest";

/**
 * Ticket READ arms for the two operator roles the Partner Tickets pages admit —
 * REAL Firestore emulator, no mocks.
 *
 *   npx firebase emulators:exec --config ../firebase.json --only firestore \
 *     --project demo-burgonomics-ticket-reads \
 *     "npx vitest run tests/rules.ticket-staff-reads.emulator.test.ts"
 *   (npm run test:firestore-rules:tickets)
 *
 * The defect this pins: `support_tickets` and `tickets` granted read to brand,
 * own-branch and customer-own only. The Partner app routes `support` and
 * `regional_manager` to /tickets and /tickets/:id (useTickets.ts:46 treats
 * support as a GLOBAL_ROLE; the regional arm scopes the list to its cities), so
 * support's list query was refused outright (empty queue) and a regional
 * operator was denied on every ticket.
 *
 * Contract asserted here, for BOTH collections:
 *  - support reads any ticket and its branch-filtered list query returns the
 *    ROWS (status alone cannot distinguish "served" from "allowed-but-empty").
 *  - regional_manager reads a ticket inside an assigned branch and is denied
 *    outside it — document GET and list query.
 *  - branch_owner, branch_staff and customer-own are unchanged (positive
 *    controls) and a suspended support account still fails closed.
 *  - every write stays denied to support/regional: mutations only travel
 *    through POST /tickets/*.
 *
 * The list query mirrors the app exactly: where(branchId in [...]) +
 * orderBy(createdAt desc), served by the composite index already declared in
 * firestore.indexes.json (branchId ASC, createdAt DESC) for both collections.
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
const PROJECT = process.env.FIRESTORE_RULES_PROJECT ?? "demo-burgonomics-ticket-reads";
const ROOT = `http://${host}:${port}/v1/projects/${PROJECT}/databases/(default)/documents`;

const SUPPORT = "uid_tk_support";
const INACTIVE_SUPPORT = "uid_tk_support_suspended";
const REGIONAL = "uid_tk_regional";
const BRANCH_OWNER = "uid_tk_branch_owner";
const BRANCH_STAFF = "uid_tk_branch_staff";
const BRAND = "uid_tk_brand";
const CUSTOMER = "uid_tk_customer";
const OTHER_CUSTOMER = "uid_tk_other_customer";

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
  support: tokenFor(SUPPORT),
  inactiveSupport: tokenFor(INACTIVE_SUPPORT),
  regional: tokenFor(REGIONAL),
  branchOwner: tokenFor(BRANCH_OWNER),
  branchStaff: tokenFor(BRANCH_STAFF),
  brand: tokenFor(BRAND),
  customer: tokenFor(CUSTOMER),
  otherCustomer: tokenFor(OTHER_CUSTOMER),
};

const str = (v: string) => ({ stringValue: v });
const bool = (v: boolean) => ({ booleanValue: v });
const arr = (values: any[]) => ({ arrayValue: { values } });
const ts = (ms: number) => ({ timestampValue: new Date(ms).toISOString() });

const BRANCH_IN = "branch_one"; // regional + branch roles are assigned here
const BRANCH_IN_2 = "branch_two"; // also assigned to the regional operator
const BRANCH_OUT = "branch_three"; // nobody in this fixture but brand may read it

/** A ticket exactly as the server writes it (read shape only). */
const ticket = (id: string, branchId: string, customerId: string, createdAtMs: number) => ({
  ticketNumber: str(`TK-${id}`),
  subject: str("Refund not received"),
  description: str("Order was cancelled but the refund never landed."),
  category: str("refund"),
  type: str("support"),
  branchId: str(branchId),
  customerId: str(customerId),
  customerName: str("Asha"),
  status: str("open"),
  targetTier: str("brand_support"),
  createdAt: ts(createdAtMs),
  updatedAt: ts(createdAtMs),
});

const COLLECTIONS = ["support_tickets", "tickets"] as const;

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

async function unauthGet(path: string): Promise<number> {
  const res = await fetch(`${ROOT}/${path}`);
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

async function clientCreate(
  collectionId: string,
  documentId: string,
  fields: Record<string, any>,
  token: string
): Promise<number> {
  const res = await fetch(`${ROOT}/${collectionId}?documentId=${documentId}`, {
    method: "POST",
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

/**
 * The Partner list query: where(branchId in [...]) + orderBy(createdAt desc).
 * Decodes the result frames so an allowed-but-empty answer cannot pass.
 */
async function runTicketQuery(
  collectionId: string,
  token: string,
  branchIds?: string[]
): Promise<{ status: number; paths: string[] }> {
  const structuredQuery: Record<string, any> = {
    from: [{ collectionId }],
    orderBy: [{ field: { fieldPath: "createdAt" }, direction: "DESCENDING" }],
  };
  if (branchIds !== undefined) {
    structuredQuery.where = {
      fieldFilter: {
        field: { fieldPath: "branchId" },
        op: "IN",
        value: arr(branchIds.map((branchId) => str(branchId))),
      },
    };
  }
  const res = await fetch(`${ROOT}:runQuery`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ structuredQuery }),
  });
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
  const collections = COLLECTIONS.flatMap((collectionId) => [
    seed(`${collectionId}/ticket_branch_one`, ticket("branch_one", BRANCH_IN, CUSTOMER, 1_700_000_000_000)),
    seed(
      `${collectionId}/ticket_branch_two`,
      ticket("branch_two", BRANCH_IN_2, OTHER_CUSTOMER, 1_700_000_010_000)
    ),
    // Outside the regional operator's branchIds and outside every branch role.
    seed(
      `${collectionId}/ticket_branch_three`,
      ticket("branch_three", BRANCH_OUT, OTHER_CUSTOMER, 1_700_000_020_000)
    ),
  ]);
  // Internal note text lives in a staff-only subcollection of the ticket.
  // W9-R5-F1: every note carries the owning branch so the read arms can be
  // branch-scoped (a note without one falls back to brand/support only).
  await seed(`support_tickets/ticket_branch_one/staff_notes/note_one`, {
    id: str("note_one"),
    message: str("Suspected fraud — do not promise a refund."),
    visibility: str("internal"),
    actorRole: str("branch_staff"),
    branchId: str(BRANCH_IN),
    customerId: str(CUSTOMER),
  });
  await seed(`support_tickets/ticket_branch_two/staff_notes/note_two`, {
    id: str("note_two"),
    message: str("Second outlet — refund already explained."),
    visibility: str("internal"),
    actorRole: str("branch_staff"),
    branchId: str(BRANCH_IN_2),
    customerId: str(OTHER_CUSTOMER),
  });
  await seed(`support_tickets/ticket_branch_three/staff_notes/note_three`, {
    id: str("note_three"),
    message: str("Unassigned outlet — internal only."),
    visibility: str("internal"),
    actorRole: str("branch_staff"),
    branchId: str(BRANCH_OUT),
    customerId: str(OTHER_CUSTOMER),
  });
  // Legacy note written BEFORE the branch stamp: no branchId at all.
  await seed(`support_tickets/ticket_branch_one/staff_notes/note_legacy`, {
    id: str("note_legacy"),
    message: str("Legacy note with no branch stamp."),
    visibility: str("internal"),
    actorRole: str("branch_staff"),
  });
  await Promise.all([
    ...collections,
    seed(`admins/${SUPPORT}`, { role: str("support"), active: bool(true) }),
    seed(`users/${SUPPORT}`, { active: bool(true) }),
    // Suspended support: the role is right, the account is not.
    seed(`admins/${INACTIVE_SUPPORT}`, { role: str("support"), active: bool(true) }),
    seed(`users/${INACTIVE_SUPPORT}`, { active: bool(false) }),
    seed(`admins/${REGIONAL}`, {
      role: str("regional_manager"),
      branchIds: arr([str(BRANCH_IN), str(BRANCH_IN_2)]),
      active: bool(true),
    }),
    seed(`users/${REGIONAL}`, { active: bool(true) }),
    staffProfile(BRANCH_OWNER, "branch_owner", BRANCH_IN),
    staffProfile(BRANCH_STAFF, "branch_staff", BRANCH_IN),
    staffProfile(BRAND, "brand_owner", BRANCH_IN),
    seed(`users/${CUSTOMER}`, { active: bool(true) }),
    seed(`users/${OTHER_CUSTOMER}`, { active: bool(true) }),
  ]);
}, 30_000);

describe.each(COLLECTIONS)("%s read arms", (collectionId) => {
  it("lets support read any ticket and populate its queue (the reported defect)", async () => {
    expect(await clientGet(`${collectionId}/ticket_branch_one`, TOKENS.support)).toBe(200);
    expect(await clientGet(`${collectionId}/ticket_branch_two`, TOKENS.support)).toBe(200);
    expect(await clientGet(`${collectionId}/ticket_branch_three`, TOKENS.support)).toBe(200);

    // The list the Tickets page actually runs. A 200 alone is not evidence:
    // assert the ROWS the rules let through.
    const queue = await runTicketQuery(collectionId, TOKENS.support, [BRANCH_IN, BRANCH_IN_2]);
    expect(queue.status).toBe(200);
    expect(queue.paths).toEqual(
      expect.arrayContaining([
        `${collectionId}/ticket_branch_one`,
        `${collectionId}/ticket_branch_two`,
      ])
    );
  });

  it("fails closed for a suspended support account", async () => {
    expect(await clientGet(`${collectionId}/ticket_branch_one`, TOKENS.inactiveSupport)).toBe(403);
    expect(
      (await runTicketQuery(collectionId, TOKENS.inactiveSupport, [BRANCH_IN])).status
    ).toBe(403);
  });

  it("lets a regional manager read inside an assigned branch and denies outside it", async () => {
    expect(await clientGet(`${collectionId}/ticket_branch_one`, TOKENS.regional)).toBe(200);
    expect(await clientGet(`${collectionId}/ticket_branch_two`, TOKENS.regional)).toBe(200);
    // Assigned branches pass; the unassigned outlet does not.
    expect(await clientGet(`${collectionId}/ticket_branch_three`, TOKENS.regional)).toBe(403);

    const scoped = await runTicketQuery(collectionId, TOKENS.regional, [BRANCH_IN, BRANCH_IN_2]);
    expect(scoped.status).toBe(200);
    expect(scoped.paths).toEqual(
      expect.arrayContaining([
        `${collectionId}/ticket_branch_one`,
        `${collectionId}/ticket_branch_two`,
      ])
    );
    // A list aimed at an outlet outside the assignment is not provable.
    expect((await runTicketQuery(collectionId, TOKENS.regional, [BRANCH_OUT])).status).toBe(403);
  });

  it("keeps the existing branch arms unchanged", async () => {
    expect(await clientGet(`${collectionId}/ticket_branch_one`, TOKENS.branchOwner)).toBe(200);
    expect(await clientGet(`${collectionId}/ticket_branch_one`, TOKENS.branchStaff)).toBe(200);
    // Still no cross-outlet read for a branch role.
    expect(await clientGet(`${collectionId}/ticket_branch_two`, TOKENS.branchOwner)).toBe(403);
    expect(await clientGet(`${collectionId}/ticket_branch_two`, TOKENS.branchStaff)).toBe(403);
    // Brand still reads the whole estate.
    expect(await clientGet(`${collectionId}/ticket_branch_three`, TOKENS.brand)).toBe(200);
  });

  it("keeps the customer-own arm unchanged", async () => {
    expect(await clientGet(`${collectionId}/ticket_branch_one`, TOKENS.customer)).toBe(200);
    // Someone else's ticket is not "own", even at the same branch.
    expect(await clientGet(`${collectionId}/ticket_branch_two`, TOKENS.customer)).toBe(403);
    expect(await clientGet(`${collectionId}/ticket_branch_one`, TOKENS.otherCustomer)).toBe(403);
  });

  it("denies the unauthenticated reader", async () => {
    expect(await unauthGet(`${collectionId}/ticket_branch_one`)).toBe(403);
  });

  it("still denies every write to support and regional", async () => {
    // Workflow advance (status) — the shape a support agent might attempt.
    expect(
      await clientPatch(`${collectionId}/ticket_branch_one`, { status: str("in_progress") }, TOKENS.support)
    ).toBe(403);
    expect(
      await clientPatch(
        `${collectionId}/ticket_branch_one`,
        { status: str("in_progress") },
        TOKENS.regional
      )
    ).toBe(403);
    // Create is customer-shaped only: a support agent cannot mint a ticket in
    // another customer's name.
    expect(
      await clientCreate(
        collectionId,
        "ticket_forged",
        ticket("forged", BRANCH_IN, OTHER_CUSTOMER, 1_700_000_030_000),
        TOKENS.support
      )
    ).toBe(403);
    // …and no client may delete a ticket.
    expect(await clientDelete(`${collectionId}/ticket_branch_one`, TOKENS.support)).toBe(403);
    // Positive control: the seeded rows are still there.
    expect(await clientGet(`${collectionId}/ticket_branch_one`, TOKENS.brand)).toBe(200);
  });

  it("denies a direct CUSTOMER create — creation is server-only", async () => {
    // Review-5 finding 3: the rules used to admit a customer-authored create,
    // which skipped POST /tickets/create's order binding, evidence-URL check
    // and per-customer spam guards. The server writes with the Admin SDK.
    expect(
      await clientCreate(
        collectionId,
        "ticket_client_created",
        ticket("client_created", BRANCH_IN, CUSTOMER, 1_700_000_040_000),
        TOKENS.customer
      )
    ).toBe(403);
    // Brand cannot client-create either: the same server-only contract holds
    // for every client role.
    expect(
      await clientCreate(
        collectionId,
        "ticket_brand_created",
        ticket("brand_created", BRANCH_IN, CUSTOMER, 1_700_000_050_000),
        TOKENS.brand
      )
    ).toBe(403);
  });
});

/**
 * Internal notes are stored in `support_tickets/{ticketId}/staff_notes/{noteId}`
 * precisely because the parent ticket is customer-readable as a whole document.
 * This pins the subcollection contract: staff roles read their OWN branch, the
 * customer (who CAN read the parent) never does, and no client writes at all.
 *
 * W9-R5-F1: the read arm used to be brand-wide `isStaff()`, so a branch role of
 * ANY outlet could read every branch's internal notes — notes that document
 * customers it has no relationship with. The note doc now carries `branchId`
 * (tickets.service) and the arms are scoped exactly like the parent ticket.
 */
describe("support_tickets staff_notes subcollection", () => {
  const NOTE = "support_tickets/ticket_branch_one/staff_notes/note_one";
  const NOTE_TWO = "support_tickets/ticket_branch_two/staff_notes/note_two";
  const NOTE_THREE = "support_tickets/ticket_branch_three/staff_notes/note_three";
  const NOTE_LEGACY = "support_tickets/ticket_branch_one/staff_notes/note_legacy";
  const PARENT = "support_tickets/ticket_branch_one";

  it("lets brand, support and an assigned regional read internal notes", async () => {
    // The customer owns the PARENT ticket (positive control)...
    expect(await clientGet(PARENT, TOKENS.customer)).toBe(200);
    // ...but the staff-only note text is not theirs to read.
    expect(await clientGet(NOTE, TOKENS.customer)).toBe(403);
    expect(await clientGet(NOTE, TOKENS.otherCustomer)).toBe(403);
    expect(await unauthGet(NOTE)).toBe(403);
    // Suspended staff: right role, inactive account -> fail closed.
    expect(await clientGet(NOTE, TOKENS.inactiveSupport)).toBe(403);

    expect(await clientGet(NOTE, TOKENS.brand)).toBe(200);
    expect(await clientGet(NOTE, TOKENS.support)).toBe(200);
    // Regional assignment covers branch_one and branch_two, not branch_three.
    expect(await clientGet(NOTE, TOKENS.regional)).toBe(200);
    expect(await clientGet(NOTE_TWO, TOKENS.regional)).toBe(200);
  });

  it("scopes a branch_owner to notes stamped with its OWN branch", async () => {
    // Own branch: allowed.
    expect(await clientGet(NOTE, TOKENS.branchOwner)).toBe(200);
    // ANY other branch: denied, even though the role is a staff role.
    expect(await clientGet(NOTE_TWO, TOKENS.branchOwner)).toBe(403);
    expect(await clientGet(NOTE_THREE, TOKENS.branchOwner)).toBe(403);
  });

  it("denies branch_staff every internal note", async () => {
    // Owner-only: a branch_staff may read the parent ticket for its branch
    // (positive control) but never the internal note text, wherever it lives.
    expect(await clientGet(PARENT, TOKENS.branchStaff)).toBe(200);
    expect(await clientGet(NOTE, TOKENS.branchStaff)).toBe(403);
    expect(await clientGet(NOTE_TWO, TOKENS.branchStaff)).toBe(403);
    expect(await clientGet(NOTE_THREE, TOKENS.branchStaff)).toBe(403);
  });

  it("keeps a regional operator out of an unassigned outlet's notes", async () => {
    expect(await clientGet(NOTE_THREE, TOKENS.regional)).toBe(403);
  });

  it("denies a legacy note with no branch stamp to every branch role", async () => {
    // No branchId -> cannot be attributed to an outlet, so no branch role may
    // read it; brand/support still triage the estate.
    expect(await clientGet(NOTE_LEGACY, TOKENS.branchOwner)).toBe(403);
    expect(await clientGet(NOTE_LEGACY, TOKENS.branchStaff)).toBe(403);
    expect(await clientGet(NOTE_LEGACY, TOKENS.regional)).toBe(403);
    expect(await clientGet(NOTE_LEGACY, TOKENS.brand)).toBe(200);
    expect(await clientGet(NOTE_LEGACY, TOKENS.support)).toBe(200);
  });

  it("denies every client write to internal notes", async () => {
    expect(await clientPatch(NOTE, { message: str("edited") }, TOKENS.brand)).toBe(403);
    expect(await clientPatch(NOTE, { message: str("edited") }, TOKENS.support)).toBe(403);
    expect(
      await clientCreate(
        "support_tickets/ticket_branch_one/staff_notes",
        "note_forged",
        { message: str("forged") },
        TOKENS.brand
      )
    ).toBe(403);
    expect(await clientDelete(NOTE, TOKENS.brand)).toBe(403);
    // Positive control: the note survived every refused write.
    expect(await clientGet(NOTE, TOKENS.support)).toBe(200);
  });
});

/**
 * W10-R5-F1 — the LIST contract for staff notes.
 *
 * Rules are not filters: every branch-scoped read arm is a
 * `resource.data.branchId` predicate, so a branch_owner/regional LIST is only
 * provable when the QUERY carries the matching constraint (the Partner thread
 * reader sends `where('branchId', 'in', <held-branch chunk>)`,
 * partner useTicket.ts; the single-branch `==` shape is pinned too). This block
 * pins the whole matrix on a real emulator:
 *  - own-branch constrained query: served, and only that branch's notes;
 *  - another branch's constrained query: refused (no cross-branch leakage);
 *  - the UNFILTERED query: still refused for branch-scoped roles (that is the
 *    defect the client-side constraint fixes, and it must never be "fixed" by
 *    widening the rules);
 *  - brand/support: brand-wide, unfiltered, no constraint required;
 *  - branch_staff: no arm at all, constrained or not.
 */
async function runStaffNotesQuery(
  ticketId: string,
  token: string | null,
  branchId?: string | string[]
): Promise<{ status: number; paths: string[] }> {
  const structuredQuery: Record<string, any> = {
    from: [{ collectionId: "staff_notes" }],
  };
  if (branchId !== undefined) {
    structuredQuery.where = {
      fieldFilter: {
        field: { fieldPath: "branchId" },
        // The Partner thread reader chunks its scope into `in` queries; the
        // single-branch shape uses `==`. Both must be provable.
        op: Array.isArray(branchId) ? "IN" : "EQUAL",
        value: Array.isArray(branchId) ? arr(branchId.map((b) => str(b))) : str(branchId),
      },
    };
  }
  const res = await fetch(
    `${ROOT}/support_tickets/${ticketId}:runQuery`,
    {
      method: "POST",
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ structuredQuery }),
    }
  );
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

describe("staff_notes LIST queries (branch constraints)", () => {
  const NOTE_ONE = "support_tickets/ticket_branch_one/staff_notes/note_one";
  const NOTE_LEGACY = "support_tickets/ticket_branch_one/staff_notes/note_legacy";
  const NOTE_TWO = "support_tickets/ticket_branch_two/staff_notes/note_two";
  const NOTE_THREE = "support_tickets/ticket_branch_three/staff_notes/note_three";

  it("serves a branch_owner's OWN-branch constrained list, and only that branch", async () => {
    const own = await runStaffNotesQuery("ticket_branch_one", TOKENS.branchOwner, BRANCH_IN);
    expect(own.status).toBe(200);
    expect(own.paths).toEqual(expect.arrayContaining([NOTE_ONE]));
    // The untagged legacy note is in the same subcollection but carries no
    // branchId, so an equality constraint can never return it.
    expect(own.paths).not.toContain(NOTE_LEGACY);

    // Constraining the SAME query at another outlet is not provable.
    expect(
      (await runStaffNotesQuery("ticket_branch_two", TOKENS.branchOwner, BRANCH_IN_2)).status
    ).toBe(403);
  });

  it("refuses the UNFILTERED branch_owner list (rules are not filters)", async () => {
    const unfiltered = await runStaffNotesQuery("ticket_branch_one", TOKENS.branchOwner);
    expect(unfiltered.status).toBe(403);
    expect(unfiltered.paths).toEqual([]);
  });

  it("serves a regional operator's assigned-branch list and refuses unassigned ones", async () => {
    const assigned = await runStaffNotesQuery("ticket_branch_one", TOKENS.regional, BRANCH_IN);
    expect(assigned.status).toBe(200);
    expect(assigned.paths).toEqual(expect.arrayContaining([NOTE_ONE]));

    // branch_three is outside the regional operator's registry scope.
    expect(
      (await runStaffNotesQuery("ticket_branch_three", TOKENS.regional, BRANCH_OUT)).status
    ).toBe(403);
    // Its unfiltered list is not provable either.
    expect((await runStaffNotesQuery("ticket_branch_one", TOKENS.regional)).status).toBe(403);
  });

  it("lets brand and support list a whole subcollection with NO constraint", async () => {
    const brand = await runStaffNotesQuery("ticket_branch_one", TOKENS.brand);
    expect(brand.status).toBe(200);
    expect(brand.paths).toEqual(expect.arrayContaining([NOTE_ONE, NOTE_LEGACY]));

    const support = await runStaffNotesQuery("ticket_branch_one", TOKENS.support);
    expect(support.status).toBe(200);
    expect(support.paths).toEqual(expect.arrayContaining([NOTE_ONE, NOTE_LEGACY]));

    // A brand operator's constrained list still works: no arm depends on the
    // constraint for brand authority.
    const brandScoped = await runStaffNotesQuery("ticket_branch_two", TOKENS.brand, BRANCH_IN_2);
    expect(brandScoped.status).toBe(200);
    expect(brandScoped.paths).toEqual(expect.arrayContaining([NOTE_TWO]));
  });

  it("serves an IN-shaped multi-branch list (the Partner chunk query) and never leaks a foreign branch", async () => {
    // The reader chunks its scope: `where('branchId', 'in', [...heldBranchIds])`.
    const own = await runStaffNotesQuery("ticket_branch_one", TOKENS.regional, [
      BRANCH_IN,
      BRANCH_IN_2,
    ]);
    expect(own.status).toBe(200);
    expect(own.paths).toEqual(expect.arrayContaining([NOTE_ONE]));

    // A chunk mixing an UNASSIGNED branch must not become a cross-branch read:
    // either the whole query is refused (unprovable) or the foreign rows are
    // absent. It must never return branch_three's note.
    const mixed = await runStaffNotesQuery("ticket_branch_three", TOKENS.regional, [
      BRANCH_IN,
      BRANCH_OUT,
    ]);
    if (mixed.status === 200) {
      expect(mixed.paths).not.toContain(NOTE_THREE);
    } else {
      expect(mixed.status).toBe(403);
    }
  });

  it("keeps branch_staff and anonymous readers out of every note list", async () => {
    // branch_staff holds no staff_notes arm at all — the constraint does not
    // create one.
    expect(
      (await runStaffNotesQuery("ticket_branch_one", TOKENS.branchStaff, BRANCH_IN)).status
    ).toBe(403);
    expect((await runStaffNotesQuery("ticket_branch_one", TOKENS.branchStaff)).status).toBe(403);
    // Suspended support fails closed, constrained or not.
    expect(
      (await runStaffNotesQuery("ticket_branch_one", TOKENS.inactiveSupport, BRANCH_IN)).status
    ).toBe(403);
    // Unauthenticated readers get nothing.
    expect((await runStaffNotesQuery("ticket_branch_one", null, BRANCH_IN)).status).toBe(403);
  });
});
