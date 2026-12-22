import { beforeAll, describe, expect, it } from "vitest";

/**
 * Branch-scoped arms for partner branch chat rooms — REAL Firestore emulator,
 * no mocks.
 *
 *   npx firebase emulators:exec --config ../firebase.json --only firestore \
 *     --project demo-burgonomics-chat-branch \
 *     "npx vitest run tests/rules.chat-branch-staff.emulator.test.ts"
 *   (npm run test:firestore-rules:chat-branch)
 *
 * The defect this pins: branch channels are created as
 * `chats/channel_<branchId>` with `branchId` set and participantIds
 * `[branchId, creatorUid, 'brand_hq', 'dev_team', 'support_team']`. Reads
 * admitted only via `isBrandOwner()`, uid membership, or the support_team
 * marker. A branch_staff colleague on the same outlet who did not create the
 * room is in none of those, so they could neither see the channel nor reply
 * in it — even though the channel is the branch's own staff room.
 *
 * Contract asserted here:
 *  - a branch_staff non-creator reads the channel of its own branch and is
 *    DENIED the channel of another branch (cross-branch isolation holds).
 *  - a branch_staff non-creator creates a message in its own branch channel
 *    with their OWN author shape (senderId == uid, senderRole == registry
 *    role) and is denied in another branch's channel, with a forged
 *    senderRole, with a mismatched readBy, and with a wrong chatId.
 *  - a branch_staff non-creator refreshes a branch channel for the
 *    lastMessage-only field mask and is denied changing participantIds /
 *    createdAt or touching another branch's channel.
 *  - a direct DM (no branchId) stays member-only: a non-member branch
 *    staffer is denied read AND message create, while member reads and the
 *    support/brand/customer controls are unchanged.
 *  - a suspended branch_staff account still fails closed on every operation.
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
const PROJECT = process.env.FIRESTORE_RULES_PROJECT ?? "demo-burgonomics-chat-branch";
const ROOT = `http://${host}:${port}/v1/projects/${PROJECT}/databases/(default)/documents`;

const OWNER_B = "uid_chat_ba_owner_b";
const STAFF_A = "uid_chat_ba_staff_a";
const OWNER_TWO = "uid_chat_ba_owner_two";
const STAFF_OTHER = "uid_chat_ba_staff_other";
const SUSPENDED_STAFF = "uid_chat_ba_staff_suspended";
const BRAND = "uid_chat_ba_brand";
const SUPPORT = "uid_chat_ba_support";
const CUSTOMER = "uid_chat_ba_customer";
const STRANGER = "uid_chat_ba_stranger";
const NO_NAME_STAFF = "uid_chat_ba_staff_no_name";
const NO_NAME_BRAND = "uid_chat_ba_brand_no_name";

/** Stored profile names the rules bind senderName/lastMessageSender to. */
const nameFor: Record<string, string> = {
  [OWNER_B]: "Outlet Owner",
  [STAFF_A]: "Staff Member",
  [OWNER_TWO]: "Second Outlet Owner",
  [STAFF_OTHER]: "Other Branch Staff",
  [SUSPENDED_STAFF]: "Suspended Staff",
  [BRAND]: "Brand Owner",
  [SUPPORT]: "Support Agent",
  [CUSTOMER]: "Asha",
  [STRANGER]: "Stranger",
};

const BRANCH_ONE = "branch_one";
const BRANCH_TWO = "branch_two";
const CHANNEL_ONE = "channel_branch_one";
const CHANNEL_TWO = "channel_branch_two";
const DM_ROOM = "dm_branch_staff_dm";
const MALFORMED_DM = "dm_branch_payload";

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
  ownerB: tokenFor(OWNER_B),
  staffA: tokenFor(STAFF_A),
  ownerTwo: tokenFor(OWNER_TWO),
  staffOther: tokenFor(STAFF_OTHER),
  suspended: tokenFor(SUSPENDED_STAFF),
  brand: tokenFor(BRAND),
  support: tokenFor(SUPPORT),
  customer: tokenFor(CUSTOMER),
  stranger: tokenFor(STRANGER),
  noNameStaff: tokenFor(NO_NAME_STAFF),
  noNameBrand: tokenFor(NO_NAME_BRAND),
};

const str = (v: string) => ({ stringValue: v });
const bool = (v: boolean) => ({ booleanValue: v });
const arr = (values: any[]) => ({ arrayValue: { values } });
const ts = (ms: number) => ({ timestampValue: new Date(ms).toISOString() });
const NOW = 1_700_000_000_000;

/** A branch channel exactly as the branch lane stamps it (creator B). */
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
  participantIds: arr([str(OWNER_B), str(CUSTOMER)]),
  participantNames: {
    mapValue: { fields: { [OWNER_B]: str("Outlet Owner"), [CUSTOMER]: str("Asha") } },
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
  text: str("On it — firing the remake now."),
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

beforeAll(async () => {
  await Promise.all([
    seed(`chats/${CHANNEL_ONE}`, branchChannel(BRANCH_ONE, OWNER_B)),
    seed(`chats/${CHANNEL_TWO}`, branchChannel(BRANCH_TWO, OWNER_TWO)),
    seed(`chats/${DM_ROOM}`, dmRoom()),
    // A DM-shaped room that carries a branchId payload. It is NOT a branch
    // channel; branch staff who are not participants must not edit it.
    seed(`chats/${MALFORMED_DM}`, {
      ...dmRoom(),
      branchId: str(BRANCH_ONE),
    }),
    // Seeded history rows (admin bypass) so read/list assertions do not
    // depend on create-test ordering.
    seed(`chats/${CHANNEL_ONE}/messages/hist_one_1`, staffMessage(CHANNEL_ONE, OWNER_B, "branch_owner")),
    seed(`chats/${CHANNEL_TWO}/messages/hist_two_1`, staffMessage(CHANNEL_TWO, OWNER_TWO, "branch_owner")),
    seed(
      `chats/${DM_ROOM}/messages/hist_dm_1`,
      staffMessage(DM_ROOM, CUSTOMER, "customer", { senderName: str("Asha"), text: str("Thanks!") })
    ),
    staffProfile(OWNER_B, "branch_owner", BRANCH_ONE, true),
    staffProfile(STAFF_A, "branch_staff", BRANCH_ONE, true),
    staffProfile(OWNER_TWO, "branch_owner", BRANCH_TWO, true),
    staffProfile(STAFF_OTHER, "branch_staff", BRANCH_TWO, true),
    // Suspended: the role/scope is right, the account is not.
    staffProfile(SUSPENDED_STAFF, "branch_staff", BRANCH_ONE, false),
    staffProfile(BRAND, "brand_owner", BRANCH_ONE, true),
    staffProfile(SUPPORT, "support", null, true),
    // No stored name: only exact role fallback labels are admitted.
    seed(`admins/${NO_NAME_STAFF}`, { role: str("branch_staff"), branchId: str(BRANCH_ONE), active: bool(true) }),
    seed(`users/${NO_NAME_STAFF}`, { active: bool(true) }),
    seed(`admins/${NO_NAME_BRAND}`, { role: str("brand_owner"), active: bool(true) }),
    seed(`users/${NO_NAME_BRAND}`, { active: bool(true) }),
    seed(`users/${CUSTOMER}`, { active: bool(true), name: str(nameFor[CUSTOMER]) }),
    seed(`users/${STRANGER}`, { active: bool(true), name: str(nameFor[STRANGER]) }),
  ]);
}, 30_000);

describe("branch channel thread read", () => {
  it("lets same-branch non-creator staff read its channel, denies the other branch's", async () => {
    // A works the same outlet as creator B but is not in participantIds.
    expect(await clientGet(`chats/${CHANNEL_ONE}`, TOKENS.staffA)).toBe(200);
    // Cross-branch isolation holds in both directions.
    expect(await clientGet(`chats/${CHANNEL_TWO}`, TOKENS.staffA)).toBe(403);
    expect(await clientGet(`chats/${CHANNEL_ONE}`, TOKENS.staffOther)).toBe(403);
    expect(await clientGet(`chats/${CHANNEL_TWO}`, TOKENS.staffOther)).toBe(200);
    // Even a branch OWNER of another outlet cannot peer into this channel.
    expect(await clientGet(`chats/${CHANNEL_ONE}`, TOKENS.ownerTwo)).toBe(403);
  });

  it("fails closed for a suspended branch_staff account on thread read", async () => {
    expect(await clientGet(`chats/${CHANNEL_ONE}`, TOKENS.suspended)).toBe(403);
  });

  it("keeps DM reads member-only and brand/support/customer controls unchanged", async () => {
    // A is not a DM member: the absent branchId keeps the DM closed to them.
    expect(await clientGet(`chats/${DM_ROOM}`, TOKENS.staffA)).toBe(403);
    // Members still read.
    expect(await clientGet(`chats/${DM_ROOM}`, TOKENS.ownerB)).toBe(200);
    expect(await clientGet(`chats/${DM_ROOM}`, TOKENS.customer)).toBe(200);
    // Brand still reads everything.
    expect(await clientGet(`chats/${CHANNEL_ONE}`, TOKENS.brand)).toBe(200);
    expect(await clientGet(`chats/${DM_ROOM}`, TOKENS.brand)).toBe(200);
    // Support still triages via the support_team marker, never a bare DM.
    expect(await clientGet(`chats/${CHANNEL_ONE}`, TOKENS.support)).toBe(200);
    expect(await clientGet(`chats/${DM_ROOM}`, TOKENS.support)).toBe(403);
    // Customers and strangers read no branch channel.
    expect(await clientGet(`chats/${CHANNEL_ONE}`, TOKENS.customer)).toBe(403);
    expect(await clientGet(`chats/${CHANNEL_ONE}`, TOKENS.stranger)).toBe(403);
    expect(await clientGet(`chats/${DM_ROOM}`, TOKENS.stranger)).toBe(403);
  });
});

describe("branch channel thread update", () => {
  it("lets same-branch staff refresh reply metadata only, never membership or createdAt", async () => {
    const replyMeta = {
      lastMessageText: str("Remake fired — 4 minutes."),
      lastMessageSender: str(nameFor[STAFF_A]),
      lastMessageAt: ts(NOW + 120_000),
      updatedAt: ts(NOW + 120_000),
    };
    expect(await clientPatch(`chats/${CHANNEL_ONE}`, replyMeta, TOKENS.staffA)).toBe(200);
    // Membership rewrite trips the mask.
    expect(
      await clientPatch(
        `chats/${CHANNEL_ONE}`,
        { participantIds: arr([str(BRANCH_ONE), str(STAFF_A)]) },
        TOKENS.staffA
      )
    ).toBe(403);
    // Identity rewrite trips the mask.
    expect(
      await clientPatch(`chats/${CHANNEL_ONE}`, { createdAt: ts(NOW + 999) }, TOKENS.staffA)
    ).toBe(403);
    // Another branch's channel stays untouched.
    expect(await clientPatch(`chats/${CHANNEL_TWO}`, replyMeta, TOKENS.staffA)).toBe(403);
  });

  it("denies branch staff refreshing a DM-shaped doc that carries a payload branchId", async () => {
    expect(
      await clientPatch(
        `chats/${MALFORMED_DM}`,
        {
          lastMessageText: str("forged reply"),
          lastMessageSender: str(nameFor[STAFF_A]),
          lastMessageAt: ts(NOW + 120_000),
          updatedAt: ts(NOW + 120_000),
        },
        TOKENS.staffA
      )
    ).toBe(403);
  });

  it("fails closed for a suspended branch_staff account on thread update", async () => {
    expect(
      await clientPatch(
        `chats/${CHANNEL_ONE}`,
        { lastMessageText: str("suspended write") },
        TOKENS.suspended
      )
    ).toBe(403);
  });
});

describe("branch channel messages", () => {
  it("lets same-branch staff post with their own author shape, denies other-branch posts", async () => {
    expect(
      await clientCreateMessage(CHANNEL_ONE, "msg_staff_a_1", staffMessage(CHANNEL_ONE, STAFF_A, "branch_staff"), TOKENS.staffA)
    ).toBe(200);
    // Positive control: the row is really there for a permitted reader.
    expect(await clientGet(`chats/${CHANNEL_ONE}/messages/msg_staff_a_1`, TOKENS.brand)).toBe(200);
    // Cross-branch posts are denied both ways.
    expect(
      await clientCreateMessage(CHANNEL_TWO, "msg_staff_a_x", staffMessage(CHANNEL_TWO, STAFF_A, "branch_staff"), TOKENS.staffA)
    ).toBe(403);
    expect(
      await clientCreateMessage(CHANNEL_ONE, "msg_other_x", staffMessage(CHANNEL_ONE, STAFF_OTHER, "branch_staff"), TOKENS.staffOther)
    ).toBe(403);
  });

  it("denies forged author shapes even inside the staffer's own branch channel", async () => {
    // Claiming a brand role is impersonation: the registry says 'branch_staff'.
    expect(
      await clientCreateMessage(
        CHANNEL_ONE,
        "msg_forged_role",
        staffMessage(CHANNEL_ONE, STAFF_A, "brand_owner"),
        TOKENS.staffA
      )
    ).toBe(403);
    // Posting as somebody else's uid is denied by the shape pin.
    expect(
      await clientCreateMessage(
        CHANNEL_ONE,
        "msg_forged_sender",
        staffMessage(CHANNEL_ONE, OWNER_B, "branch_staff", { readBy: arr([str(OWNER_B)]) }),
        TOKENS.staffA
      )
    ).toBe(403);
    // readBy may only contain the caller.
    expect(
      await clientCreateMessage(
        CHANNEL_ONE,
        "msg_forged_readby",
        staffMessage(CHANNEL_ONE, STAFF_A, "branch_staff", { readBy: arr([str(STAFF_A), str(OWNER_B)]) }),
        TOKENS.staffA
      )
    ).toBe(403);
    // chatId must match the room being written.
    expect(
      await clientCreateMessage(
        CHANNEL_ONE,
        "msg_wrong_chatid",
        staffMessage(DM_ROOM, STAFF_A, "branch_staff"),
        TOKENS.staffA
      )
    ).toBe(403);
  });

  it("fails closed for a suspended branch_staff account on message create", async () => {
    expect(
      await clientCreateMessage(
        CHANNEL_ONE,
        "msg_suspended",
        staffMessage(CHANNEL_ONE, SUSPENDED_STAFF, "branch_staff"),
        TOKENS.suspended
      )
    ).toBe(403);
  });

  it("keeps DMs member-only for message writes and customer controls unchanged", async () => {
    // A is not a DM member and the parent carries no branchId.
    expect(
      await clientCreateMessage(
        DM_ROOM,
        "msg_staff_a_dm",
        staffMessage(DM_ROOM, STAFF_A, "branch_staff"),
        TOKENS.staffA
      )
    ).toBe(403);
    // The DM member still replies inside their own DM …
    expect(
      await clientCreateMessage(
        DM_ROOM,
        "msg_customer_dm_1",
        staffMessage(DM_ROOM, CUSTOMER, "customer", { senderName: str("Asha"), text: str("On my way.") }),
        TOKENS.customer
      )
    ).toBe(200);
    // … but cannot post into a branch channel they are not scoped to …
    expect(
      await clientCreateMessage(
        CHANNEL_ONE,
        "msg_customer_intrusion",
        staffMessage(CHANNEL_ONE, CUSTOMER, "customer", { senderName: str("Asha"), text: str("Let me in.") }),
        TOKENS.customer
      )
    ).toBe(403);
    // … and still cannot forge the staff author shape.
    expect(
      await clientCreateMessage(
        DM_ROOM,
        "msg_customer_forge",
        staffMessage(DM_ROOM, CUSTOMER, "branch_staff"),
        TOKENS.customer
      )
    ).toBe(403);
  });

  describe("caller name identity pin", () => {
    it("denies a forged brand name on a message and on reply metadata", async () => {
      expect(
        await clientCreateMessage(
          CHANNEL_ONE,
          "msg_forged_brand_name",
          staffMessage(CHANNEL_ONE, STAFF_A, "branch_staff", { senderName: str("Burgonomics Support") }),
          TOKENS.staffA
        )
      ).toBe(403);
      expect(
        await clientPatch(
          `chats/${CHANNEL_ONE}`,
          { lastMessageSender: str("Burgonomics Support"), updatedAt: ts(NOW + 240_000) },
          TOKENS.staffA
        )
      ).toBe(403);
      // The stored name still works for both writes.
      expect(
        await clientCreateMessage(
          CHANNEL_ONE,
          "msg_stored_name",
          staffMessage(CHANNEL_ONE, STAFF_A, "branch_staff"),
          TOKENS.staffA
        )
      ).toBe(200);
      expect(
        await clientPatch(
          `chats/${CHANNEL_ONE}`,
          { lastMessageSender: str(nameFor[STAFF_A]), updatedAt: ts(NOW + 240_000) },
          TOKENS.staffA
        )
      ).toBe(200);
    });

    it("allows only exact role fallback labels when no stored name exists", async () => {
      expect(
        await clientCreateMessage(
          CHANNEL_ONE,
          "msg_no_name_staff",
          staffMessage(CHANNEL_ONE, NO_NAME_STAFF, "branch_staff"),
          TOKENS.noNameStaff
        )
      ).toBe(200);
      expect(
        await clientCreateMessage(
          CHANNEL_ONE,
          "msg_no_name_staff_forged",
          staffMessage(CHANNEL_ONE, NO_NAME_STAFF, "branch_staff", { senderName: str("Support") }),
          TOKENS.noNameStaff
        )
      ).toBe(403);
      // Brand owners with no stored name are 'Administrator', not free text.
      expect(
        await clientCreateMessage(
          CHANNEL_ONE,
          "msg_no_name_brand",
          staffMessage(CHANNEL_ONE, NO_NAME_BRAND, "brand_owner", { senderName: str("Administrator") }),
          TOKENS.noNameBrand
        )
      ).toBe(200);
      expect(
        await clientCreateMessage(
          CHANNEL_ONE,
          "msg_no_name_brand_forged",
          staffMessage(CHANNEL_ONE, NO_NAME_BRAND, "brand_owner", { senderName: str("Brand Owner") }),
          TOKENS.noNameBrand
        )
      ).toBe(403);
    });
  });

  it("lets same-branch staff read and list history in its channel, never cross-branch or DM", async () => {
    // Document GET inside the staffer's own branch channel …
    expect(await clientGet(`chats/${CHANNEL_ONE}/messages/hist_one_1`, TOKENS.staffA)).toBe(200);
    // … and the history list the kitchen UI renders: ROWS, not just a 200.
    const history = await listMessages(CHANNEL_ONE, TOKENS.staffA);
    expect(history.status).toBe(200);
    expect(history.paths).toEqual(
      expect.arrayContaining([`chats/${CHANNEL_ONE}/messages/hist_one_1`])
    );
    // Another branch's history stays closed — GET and list.
    expect(await clientGet(`chats/${CHANNEL_TWO}/messages/hist_two_1`, TOKENS.staffA)).toBe(403);
    expect((await listMessages(CHANNEL_TWO, TOKENS.staffA)).status).toBe(403);
    // A DM without a parent branchId stays closed — GET and list.
    expect(await clientGet(`chats/${DM_ROOM}/messages/hist_dm_1`, TOKENS.staffA)).toBe(403);
    expect((await listMessages(DM_ROOM, TOKENS.staffA)).status).toBe(403);
    // Suspended staff reads nothing.
    expect(
      await clientGet(`chats/${CHANNEL_ONE}/messages/hist_one_1`, TOKENS.suspended)
    ).toBe(403);
    expect((await listMessages(CHANNEL_ONE, TOKENS.suspended)).status).toBe(403);
    // Creator, brand and strangers read exactly as before.
    expect(await clientGet(`chats/${CHANNEL_ONE}/messages/hist_one_1`, TOKENS.ownerB)).toBe(200);
    expect(await clientGet(`chats/${CHANNEL_ONE}/messages/hist_one_1`, TOKENS.brand)).toBe(200);
    expect(await clientGet(`chats/${CHANNEL_ONE}/messages/hist_one_1`, TOKENS.stranger)).toBe(403);
    expect(await clientGet(`chats/${DM_ROOM}/messages/hist_dm_1`, TOKENS.customer)).toBe(200);
  });
});
