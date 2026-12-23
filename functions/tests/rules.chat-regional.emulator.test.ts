import { beforeAll, describe, expect, it } from "vitest";

/**
 * Regional read-only oversight for partner branch chat rooms — REAL Firestore
 * emulator, no mocks.
 *
 *   npx firebase emulators:exec --config ../firebase.json --only firestore \
 *     --project demo-burgonomics-chat-regional \
 *     "npx vitest run tests/rules.chat-regional.emulator.test.ts"
 *   (npm run test:firestore-rules:chat-regional)
 *
 * The defect this pins: a regional_manager can read orders/tickets for its
 * registry branches but could not see the branch chat channels (chats carry
 * `branchId`; the read arms admitted brand, uid participants, support_team,
 * and branch staff via ownsBranch — never regional). For oversight, regional
 * managers need READ access to the branch channels (and their message
 * history) of their assigned branches — read-only, never posting.
 *
 * Contract asserted here:
 *  - a regional_manager reads the channel of a registry branch and is DENIED
 *    the channel of a branch outside its registry.
 *  - a regional_manager reads AND lists message history in its branch
 *    channel and is denied history of another branch's channel.
 *  - a regional_manager CANNOT create a message, update the thread, or
 *    delete anything in the channel (403 on every write).
 *  - DMs (no branchId) stay member-only for regional (read AND messages).
 *  - a suspended regional_manager still fails closed on every operation.
 *  - brand/branch/support/customer controls are unchanged.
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
const PROJECT = process.env.FIRESTORE_RULES_PROJECT ?? "demo-burgonomics-chat-regional";
const ROOT = `http://${host}:${port}/v1/projects/${PROJECT}/databases/(default)/documents`;

const REGIONAL = "uid_chat_reg_regional";
const SUSPENDED_REGIONAL = "uid_chat_reg_regional_suspended";
const OWNER_ONE = "uid_chat_reg_owner_one";
const STAFF_ONE = "uid_chat_reg_staff_one";
const OWNER_TWO = "uid_chat_reg_owner_two";
const BRAND = "uid_chat_reg_brand";
const SUPPORT = "uid_chat_reg_support";
const CUSTOMER = "uid_chat_reg_customer";
const STRANGER = "uid_chat_reg_stranger";

/** Stored profile names the rules bind senderName/lastMessageSender to. */
const nameFor: Record<string, string> = {
  [REGIONAL]: "Regional Manager",
  [SUSPENDED_REGIONAL]: "Suspended Regional",
  [OWNER_ONE]: "Outlet Owner",
  [STAFF_ONE]: "Staff Member",
  [OWNER_TWO]: "Second Outlet Owner",
  [BRAND]: "Brand Owner",
  [SUPPORT]: "Support Agent",
  [CUSTOMER]: "Asha",
  [STRANGER]: "Stranger",
};

const BRANCH_ONE = "branch_one";
const BRANCH_TWO = "branch_two";
const CHANNEL_ONE = "channel_branch_one";
const CHANNEL_TWO = "channel_branch_two";
const DM_ROOM = "dm_regional_dm";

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
  regional: tokenFor(REGIONAL),
  suspended: tokenFor(SUSPENDED_REGIONAL),
  ownerOne: tokenFor(OWNER_ONE),
  staffOne: tokenFor(STAFF_ONE),
  ownerTwo: tokenFor(OWNER_TWO),
  brand: tokenFor(BRAND),
  support: tokenFor(SUPPORT),
  customer: tokenFor(CUSTOMER),
  stranger: tokenFor(STRANGER),
};

const str = (v: string) => ({ stringValue: v });
const bool = (v: boolean) => ({ booleanValue: v });
const arr = (values: any[]) => ({ arrayValue: { values } });
const ts = (ms: number) => ({ timestampValue: new Date(ms).toISOString() });
const NOW = 1_700_000_000_000;

/** A branch channel exactly as the branch lane stamps it (creator owner). */
const branchChannel = (branchId: string, creatorUid: string) => ({
  branchId: str(branchId),
  participantIds: arr([str(branchId), str(creatorUid), str("brand_hq"), str("dev_team"), str("support_team")]),
  participantNames: {
    mapValue: {
      fields: {
        [branchId]: str("Outlet"),
        [creatorUid]: str("Creator"),
        brand_hq: str("Brand HQ"),
        dev_team: str("Dev Team"),
        support_team: str("Support"),
      },
    },
  },
  createdAt: ts(NOW),
  updatedAt: ts(NOW),
  lastMessageText: str("86 the fries"),
  lastMessageSender: str(nameFor[creatorUid]),
  lastMessageAt: ts(NOW),
});

/** A direct DM with no branchId marker. */
const dmRoom = () => ({
  participantIds: arr([str(OWNER_ONE), str(CUSTOMER)]),
  participantNames: {
    mapValue: { fields: { [OWNER_ONE]: str("Outlet Owner"), [CUSTOMER]: str("Asha") } },
  },
  createdAt: ts(NOW),
  updatedAt: ts(NOW),
  lastMessageText: str("Is my order ready?"),
  lastMessageSender: str(nameFor[CUSTOMER]),
  lastMessageAt: ts(NOW),
});

const staffMessage = (roomId: string, uid: string, role: string, overrides: Record<string, any> = {}) => ({
  chatId: str(roomId),
  senderId: str(uid),
  senderName: str(nameFor[uid] ?? "Staff Member"),
  senderRole: str(role),
  text: str("Oversight note — firing the remake now."),
  createdAt: ts(NOW + 60_000),
  readBy: arr([str(uid)]),
  ...overrides,
});

async function seed(path: string, fields: Record<string, any>): Promise<void> {
  const res = await fetch(`${ROOT}/${path}`, {
    method: "PATCH",
    headers: { Authorization: "Bearer owner", "Content-Type": "application/json" },
    body: JSON.stringify({ fields }),
  });
  if (!res.ok) throw new Error(`seed ${path} failed: ${res.status} ${await res.text()}`);
}

async function staffProfile(uid: string, role: string, branchId: string | null, active: boolean): Promise<void> {
  const adminFields: Record<string, any> = { role: str(role), active: bool(true) };
  if (branchId !== null) adminFields.branchId = str(branchId);
  await Promise.all([
    seed(`admins/${uid}`, adminFields),
    seed(`users/${uid}`, { active: bool(active), name: str(nameFor[uid]) }),
  ]);
}

async function regionalProfile(uid: string, branchIds: string[], active: boolean): Promise<void> {
  await Promise.all([
    seed(`admins/${uid}`, {
      role: str("regional_manager"),
      branchIds: arr(branchIds.map((branchId) => str(branchId))),
      active: bool(true),
    }),
    seed(`users/${uid}`, { active: bool(active), name: str(nameFor[uid]) }),
  ]);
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

async function clientDelete(path: string, token: string): Promise<number> {
  const res = await fetch(`${ROOT}/${path}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}` },
  });
  return res.status;
}

async function clientCreateMessage(
  pairId: string,
  documentId: string,
  fields: Record<string, any>,
  token: string
): Promise<number> {
  const res = await fetch(`${ROOT}/chats/${pairId}/messages?documentId=${documentId}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ fields }),
  });
  return res.status;
}

async function listMessages(
  roomId: string,
  token: string
): Promise<{ status: number; paths: string[] }> {
  const res = await fetch(`${ROOT}/chats/${roomId}/messages`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const body: any = res.ok ? await res.json() : null;
  const docs = Array.isArray(body?.documents) ? body.documents : [];
  const paths = docs
    .map((doc: any) => doc?.name)
    .filter((name: unknown): name is string => typeof name === "string")
    .map((name: string) => {
      const marker = "/documents/";
      const at = name.lastIndexOf(marker);
      return at >= 0 ? name.slice(at + marker.length) : name;
    });
  return { status: res.status, paths };
}

/**
 * The oversight UI's actual shape: a COLLECTION list of branch channels,
 * filtered to the regional's branch. Firestore denies a list whose matched docs
 * include any the caller may not read, so a filterless list must fail while a
 * branch-scoped list succeeds with only that branch's channel.
 */
async function listChatsForBranch(
  branchId: string,
  token: string
): Promise<{ status: number; paths: string[] }> {
  const res = await fetch(`${ROOT}:runQuery`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      structuredQuery: {
        from: [{ collectionId: "chats" }],
        where: {
          fieldFilter: {
            field: { fieldPath: "branchId" },
            op: "EQUAL",
            value: { stringValue: branchId },
          },
        },
      },
    }),
  });
  const body: any = res.ok ? await res.json() : null;
  const rows = Array.isArray(body) ? body : [];
  const paths = rows
    .map((row: any) => row?.document?.name)
    .filter((name: unknown): name is string => typeof name === "string")
    .map((name: string) => {
      const marker = "/documents/";
      const at = name.lastIndexOf(marker);
      return at >= 0 ? name.slice(at + marker.length) : name;
    });
  return { status: res.status, paths };
}

beforeAll(async () => {
  await Promise.all([
    seed(`chats/${CHANNEL_ONE}`, branchChannel(BRANCH_ONE, OWNER_ONE)),
    seed(`chats/${CHANNEL_TWO}`, branchChannel(BRANCH_TWO, OWNER_TWO)),
    seed(`chats/${DM_ROOM}`, dmRoom()),
    // Seeded history rows (admin bypass) so read/list assertions do not
    // depend on create-test ordering.
    seed(`chats/${CHANNEL_ONE}/messages/hist_one_1`, staffMessage(CHANNEL_ONE, OWNER_ONE, "branch_owner")),
    seed(`chats/${CHANNEL_TWO}/messages/hist_two_1`, staffMessage(CHANNEL_TWO, OWNER_TWO, "branch_owner")),
    seed(
      `chats/${DM_ROOM}/messages/hist_dm_1`,
      staffMessage(DM_ROOM, CUSTOMER, "customer", { senderName: str("Asha"), text: str("Thanks!") })
    ),
    // Regional is assigned BRANCH_ONE only — never BRANCH_TWO.
    regionalProfile(REGIONAL, [BRANCH_ONE], true),
    // Suspended: the role/scope is right, the account is not.
    regionalProfile(SUSPENDED_REGIONAL, [BRANCH_ONE], false),
    staffProfile(OWNER_ONE, "branch_owner", BRANCH_ONE, true),
    staffProfile(STAFF_ONE, "branch_staff", BRANCH_ONE, true),
    staffProfile(OWNER_TWO, "branch_owner", BRANCH_TWO, true),
    staffProfile(BRAND, "brand_owner", BRANCH_ONE, true),
    staffProfile(SUPPORT, "support", null, true),
    seed(`users/${CUSTOMER}`, { active: bool(true), name: str(nameFor[CUSTOMER]) }),
    seed(`users/${STRANGER}`, { active: bool(true), name: str(nameFor[STRANGER]) }),
  ]);
}, 30_000);

describe("regional channel thread read", () => {
  it("lets regional read its registry branch channel, denies another branch's", async () => {
    expect(await clientGet(`chats/${CHANNEL_ONE}`, TOKENS.regional)).toBe(200);
    expect(await clientGet(`chats/${CHANNEL_TWO}`, TOKENS.regional)).toBe(403);
  });

  it("fails closed for a suspended regional_manager on thread read", async () => {
    expect(await clientGet(`chats/${CHANNEL_ONE}`, TOKENS.suspended)).toBe(403);
  });

  it("keeps DMs member-only for regional and brand/branch/support/customer controls unchanged", async () => {
    // The regional is not a DM member: the absent branchId keeps it closed.
    expect(await clientGet(`chats/${DM_ROOM}`, TOKENS.regional)).toBe(403);
    // Brand still reads everything.
    expect(await clientGet(`chats/${CHANNEL_ONE}`, TOKENS.brand)).toBe(200);
    expect(await clientGet(`chats/${DM_ROOM}`, TOKENS.brand)).toBe(200);
    // Branch staff of the outlet still read their own channel, not the other.
    expect(await clientGet(`chats/${CHANNEL_ONE}`, TOKENS.staffOne)).toBe(200);
    expect(await clientGet(`chats/${CHANNEL_TWO}`, TOKENS.staffOne)).toBe(403);
    // Support still triages via the support_team marker, never a bare DM.
    expect(await clientGet(`chats/${CHANNEL_ONE}`, TOKENS.support)).toBe(200);
    expect(await clientGet(`chats/${DM_ROOM}`, TOKENS.support)).toBe(403);
    // Customers and strangers read no branch channel.
    expect(await clientGet(`chats/${CHANNEL_ONE}`, TOKENS.customer)).toBe(403);
    expect(await clientGet(`chats/${CHANNEL_ONE}`, TOKENS.stranger)).toBe(403);
    expect(await clientGet(`chats/${DM_ROOM}`, TOKENS.stranger)).toBe(403);
  });
});

describe("regional channel writes stay denied", () => {
  it("denies regional thread update and delete in its own branch channel", async () => {
    // Even the lastMessage-only refresh a participant may perform is closed.
    expect(
      await clientPatch(
        `chats/${CHANNEL_ONE}`,
        { lastMessageText: str("regional oversight note"), updatedAt: ts(NOW + 120_000) },
        TOKENS.regional
      )
    ).toBe(403);
    expect(await clientDelete(`chats/${CHANNEL_ONE}`, TOKENS.regional)).toBe(403);
  });

  it("denies regional message create, update, and delete in its own branch channel", async () => {
    // Well-formed author shape, correct room — still denied: no regional
    // create arm exists by design.
    expect(
      await clientCreateMessage(
        CHANNEL_ONE,
        "msg_regional_1",
        staffMessage(CHANNEL_ONE, REGIONAL, "regional_manager"),
        TOKENS.regional
      )
    ).toBe(403);
    // No message update arm exists for any role.
    expect(
      await clientPatch(
        `chats/${CHANNEL_ONE}/messages/hist_one_1`,
        { text: str("regional edit") },
        TOKENS.regional
      )
    ).toBe(403);
    expect(await clientDelete(`chats/${CHANNEL_ONE}/messages/hist_one_1`, TOKENS.regional)).toBe(403);
  });

  it("fails closed for a suspended regional_manager on every write", async () => {
    expect(
      await clientCreateMessage(
        CHANNEL_ONE,
        "msg_suspended_regional",
        staffMessage(CHANNEL_ONE, SUSPENDED_REGIONAL, "regional_manager"),
        TOKENS.suspended
      )
    ).toBe(403);
    expect(
      await clientPatch(
        `chats/${CHANNEL_ONE}`,
        { lastMessageText: str("suspended write") },
        TOKENS.suspended
      )
    ).toBe(403);
  });
});

describe("regional channel messages read", () => {
  it("lists the channel COLLECTION for its branch, and denies another branch's list", async () => {
    const own = await listChatsForBranch(BRANCH_ONE, TOKENS.regional);
    expect(own.status).toBe(200);
    expect(own.paths).toEqual(expect.arrayContaining([`chats/${CHANNEL_ONE}`]));
    expect(own.paths).not.toContain(`chats/${CHANNEL_TWO}`);
    // A list filtered to a branch outside the registry is refused outright.
    expect((await listChatsForBranch(BRANCH_TWO, TOKENS.regional)).status).toBe(403);
    expect((await listChatsForBranch(BRANCH_ONE, TOKENS.suspended)).status).toBe(403);
  });

  it("lets regional read and list history in its channel, never cross-branch or DM", async () => {
    // Document GET inside the regional's assigned branch channel …
    expect(await clientGet(`chats/${CHANNEL_ONE}/messages/hist_one_1`, TOKENS.regional)).toBe(200);
    // … and the history list the oversight UI renders: ROWS, not just a 200.
    const history = await listMessages(CHANNEL_ONE, TOKENS.regional);
    expect(history.status).toBe(200);
    expect(history.paths).toEqual(
      expect.arrayContaining([`chats/${CHANNEL_ONE}/messages/hist_one_1`])
    );
    // Another branch's history stays closed — GET and list.
    expect(await clientGet(`chats/${CHANNEL_TWO}/messages/hist_two_1`, TOKENS.regional)).toBe(403);
    expect((await listMessages(CHANNEL_TWO, TOKENS.regional)).status).toBe(403);
    // A DM without a parent branchId stays closed — GET and list.
    expect(await clientGet(`chats/${DM_ROOM}/messages/hist_dm_1`, TOKENS.regional)).toBe(403);
    expect((await listMessages(DM_ROOM, TOKENS.regional)).status).toBe(403);
    // Suspended regional reads nothing.
    expect(
      await clientGet(`chats/${CHANNEL_ONE}/messages/hist_one_1`, TOKENS.suspended)
    ).toBe(403);
    expect((await listMessages(CHANNEL_ONE, TOKENS.suspended)).status).toBe(403);
    // Creator, brand and strangers read exactly as before.
    expect(await clientGet(`chats/${CHANNEL_ONE}/messages/hist_one_1`, TOKENS.ownerOne)).toBe(200);
    expect(await clientGet(`chats/${CHANNEL_ONE}/messages/hist_one_1`, TOKENS.brand)).toBe(200);
    expect(await clientGet(`chats/${CHANNEL_ONE}/messages/hist_one_1`, TOKENS.stranger)).toBe(403);
    expect(await clientGet(`chats/${DM_ROOM}/messages/hist_dm_1`, TOKENS.customer)).toBe(200);
  });
});
