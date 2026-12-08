import { beforeAll, describe, expect, it } from "vitest";

/**
 * Support triage arms for partner branch chat rooms — REAL Firestore emulator,
 * no mocks.
 *
 *   npx firebase emulators:exec --config ../firebase.json --only firestore \
 *     --project demo-burgonomics-chat-support \
 *     "npx vitest run tests/rules.chat-support-team.emulator.test.ts"
 *   (npm run test:firestore-rules:chat)
 *
 * The defect this pins: partner threads created by
 * chatService.getOrCreateBranchChannel store the literal `'support_team'`
 * (not the agent's uid) in `participantIds`, while `chats/{chatId}` admitted
 * reads only via `isBrandOwner()` or uid membership and message create/update
 * required uid membership too. A support user therefore could not read the
 * room and could not reply — the Partner chat UI intends support to triage
 * these rooms.
 *
 * Contract asserted here:
 *  - support reads a branch channel carrying 'support_team' and is DENIED a
 *    direct DM without the marker (no cross-DM grant).
 *  - support creates a message in a support room with their OWN author shape
 *    (senderId == uid, senderRole == 'support' per the admins registry) and
 *    is denied in a DM, with a forged senderRole, with another uid as
 *    senderId, with a mismatched readBy, and with a wrong chatId.
 *  - support updates a support room for the lastMessage-only field mask and
 *    is denied changing participantIds/createdAt or touching a DM.
 *  - support reads AND lists message history in a support room (the triage UI
 *    renders history) and is denied message reads/lists in a DM; brand,
 *    participant, and stranger message reads are unchanged.
 *  - a suspended support account still fails closed on every operation.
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
const PROJECT = process.env.FIRESTORE_RULES_PROJECT ?? "demo-burgonomics-chat-support";
const ROOT = `http://${host}:${port}/v1/projects/${PROJECT}/databases/(default)/documents`;

const SUPPORT = "uid_chat_support";
const SUSPENDED_SUPPORT = "uid_chat_support_suspended";
const BRANCH_OWNER = "uid_chat_branch_owner";
const BRANCH_STAFF = "uid_chat_branch_staff";
const BRAND = "uid_chat_brand";
const CUSTOMER = "uid_chat_customer";
const OTHER_CUSTOMER = "uid_chat_other_customer";
const NO_NAME_CUSTOMER = "uid_chat_customer_no_name";
const NO_NAME_SUPPORT = "uid_chat_support_no_name";
const RESERVED_CUSTOMER = "uid_chat_customer_reserved";
const NEW_PROFILE_CUSTOMER = "uid_chat_customer_new_profile";
const RESERVED_CREATE_CUSTOMER = "uid_chat_customer_reserved_create";

/** Stored profile names the rules bind senderName/lastMessageSender to. */
const nameFor: Record<string, string> = {
  [SUPPORT]: "Support Agent",
  [SUSPENDED_SUPPORT]: "Suspended Agent",
  [BRANCH_OWNER]: "Outlet Owner",
  [BRANCH_STAFF]: "Branch Staffer",
  [BRAND]: "Brand Owner",
  [CUSTOMER]: "Asha",
  [OTHER_CUSTOMER]: "Other Customer",
};

const SUPPORT_ROOM = "support_room_alpha";
const DM_ROOM = "dm_owner_customer";
const NO_NAME_DM = "dm_owner_customer_no_name";
const NO_NAME_SUPPORT_ROOM = "support_room_no_name";
const PROFILE_DM = "dm_profile_reservation";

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
  suspendedSupport: tokenFor(SUSPENDED_SUPPORT),
  branchOwner: tokenFor(BRANCH_OWNER),
  branchStaff: tokenFor(BRANCH_STAFF),
  brand: tokenFor(BRAND),
  customer: tokenFor(CUSTOMER),
  otherCustomer: tokenFor(OTHER_CUSTOMER),
  noNameCustomer: tokenFor(NO_NAME_CUSTOMER),
  noNameSupport: tokenFor(NO_NAME_SUPPORT),
  reservedCustomer: tokenFor(RESERVED_CUSTOMER),
  newProfileCustomer: tokenFor(NEW_PROFILE_CUSTOMER),
  reservedCreateCustomer: tokenFor(RESERVED_CREATE_CUSTOMER),
};

const str = (v: string) => ({ stringValue: v });
const bool = (v: boolean) => ({ booleanValue: v });
const arr = (values: any[]) => ({ arrayValue: { values } });
const ts = (ms: number) => ({ timestampValue: new Date(ms).toISOString() });
const NOW = 1_700_000_000_000;

/** A branch channel exactly as getOrCreateBranchChannel stamps it. */
const supportRoom = () => ({
  participantIds: arr([str(BRANCH_OWNER), str("support_team")]),
  participantNames: {
    mapValue: { fields: { [BRANCH_OWNER]: str("Outlet Owner"), support_team: str("Support") } },
  },
  createdAt: ts(NOW),
  updatedAt: ts(NOW),
  lastMessageText: str("Hello, my refund is missing"),
  lastMessageSender: str(nameFor[CUSTOMER]),
  lastMessageAt: ts(NOW),
});

/** A direct DM with no 'support_team' marker. */
const dmRoom = () => ({
  participantIds: arr([str(BRANCH_OWNER), str(CUSTOMER)]),
  participantNames: {
    mapValue: { fields: { [BRANCH_OWNER]: str("Outlet Owner"), [CUSTOMER]: str("Asha") } },
  },
  createdAt: ts(NOW),
  updatedAt: ts(NOW),
  lastMessageText: str("Is my order ready?"),
  lastMessageSender: str(nameFor[CUSTOMER]),
  lastMessageAt: ts(NOW),
});

/** A DM whose customer has no stored name — only the 'Customer' fallback applies. */
const noNameDmRoom = () => ({
  participantIds: arr([str(BRANCH_OWNER), str(NO_NAME_CUSTOMER)]),
  participantNames: { mapValue: { fields: { [BRANCH_OWNER]: str("Outlet Owner") } } },
  createdAt: ts(NOW),
  updatedAt: ts(NOW),
  lastMessageText: str("Is my order ready?"),
  lastMessageSender: str("Customer"),
  lastMessageAt: ts(NOW),
});

/** A DM used by the self-service profile-reservation cases. */
const profileDmRoom = () => ({
  participantIds: arr([str(BRANCH_OWNER), str(RESERVED_CUSTOMER), str(NEW_PROFILE_CUSTOMER)]),
  participantNames: { mapValue: { fields: { [BRANCH_OWNER]: str("Outlet Owner") } } },
  createdAt: ts(NOW),
  updatedAt: ts(NOW),
  lastMessageText: str("Profile reservation check"),
  lastMessageSender: str("Customer"),
  lastMessageAt: ts(NOW),
});

const supportMessage = (overrides: Record<string, any> = {}) => ({
  chatId: str(SUPPORT_ROOM),
  senderId: str(SUPPORT),
  senderName: str("Support Agent"),
  senderRole: str("support"),
  text: str("Looking into your refund now."),
  createdAt: ts(NOW + 60_000),
  readBy: arr([str(SUPPORT)]),
  ...overrides,
});

/** A full own-author message shape for the identity-pin assertions. */
const messageIn = (roomId: string, uid: string, role: string, senderName: string, docId: string) => ({
  chatId: str(roomId),
  senderId: str(uid),
  senderName: str(senderName),
  senderRole: str(role),
  text: str("Identity check"),
  createdAt: ts(NOW + 200_000),
  readBy: arr([str(uid)]),
  documentId: docId,
});

async function seed(path: string, fields: Record<string, any>): Promise<void> {
  const res = await fetch(`${ROOT}/${path}`, {
    method: "PATCH",
    headers: { Authorization: "Bearer owner", "Content-Type": "application/json" },
    body: JSON.stringify({ fields }),
  });
  if (!res.ok) throw new Error(`seed ${path} failed: ${res.status} ${await res.text()}`);
}

async function supportProfile(uid: string, active: boolean): Promise<void> {
  await Promise.all([
    seed(`admins/${uid}`, { role: str("support"), active: bool(true), fullName: str(nameFor[uid]) }),
    seed(`users/${uid}`, { active: bool(active), name: str(nameFor[uid]) }),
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

async function clientCreateDoc(collection: string, documentId: string, fields: Record<string, any>, token: string): Promise<number> {
  const res = await fetch(`${ROOT}/${collection}?documentId=${documentId}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ fields }),
  });
  return res.status;
}

/**
 * The triage history list: a LIST on the room's own messages subcollection —
 * exactly what the Partner UI subscribes to. A 200 alone is not evidence:
 * assert the ROWS the rules let through. (A cross-room collection-group
 * query with a chatId filter is NOT used here: rules are not filters, and a
 * group query the rules cannot prove readable for every candidate room is
 * correctly rejected. The UI scopes the listener to one room path.)
 */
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
    seed(`chats/${SUPPORT_ROOM}`, supportRoom()),
    seed(`chats/${DM_ROOM}`, dmRoom()),
    seed(`chats/${NO_NAME_DM}`, noNameDmRoom()),
    seed(`chats/${NO_NAME_SUPPORT_ROOM}`, supportRoom()),
    seed(`chats/${PROFILE_DM}`, profileDmRoom()),
    supportProfile(SUPPORT, true),
    // Suspended support: the role is right, the account is not.
    supportProfile(SUSPENDED_SUPPORT, false),
    // No stored name: only the exact role fallback label is admissible.
    seed(`admins/${NO_NAME_SUPPORT}`, { role: str("support"), active: bool(true) }),
    seed(`users/${NO_NAME_SUPPORT}`, { active: bool(true) }),
    seed(`admins/${BRANCH_OWNER}`, {
      role: str("branch_owner"),
      branchId: str("branch_one"),
      active: bool(true),
      name: str(nameFor[BRANCH_OWNER]),
    }),
    seed(`users/${BRANCH_OWNER}`, { active: bool(true), name: str(nameFor[BRANCH_OWNER]) }),
    seed(`admins/${BRANCH_STAFF}`, {
      role: str("branch_staff"),
      branchId: str("branch_one"),
      active: bool(true),
    }),
    seed(`users/${BRANCH_STAFF}`, { active: bool(true), name: str(nameFor[BRANCH_STAFF]) }),
    seed(`admins/${BRAND}`, {
      role: str("brand_owner"),
      branchId: str("branch_one"),
      active: bool(true),
    }),
    seed(`users/${BRAND}`, { active: bool(true), displayName: str(nameFor[BRAND]) }),
    seed(`users/${CUSTOMER}`, { active: bool(true), name: str(nameFor[CUSTOMER]) }),
    seed(`users/${OTHER_CUSTOMER}`, { active: bool(true), name: str(nameFor[OTHER_CUSTOMER]) }),
    seed(`users/${NO_NAME_CUSTOMER}`, { active: bool(true) }),
    seed(`users/${RESERVED_CUSTOMER}`, { active: bool(true) }),
    // NEW_PROFILE_CUSTOMER is deliberately absent: the create arm is tested too.
  ]);
}, 30_000);

describe("chats thread support_team arms", () => {
  it("lets support read a support room and denies a direct DM without the marker", async () => {
    expect(await clientGet(`chats/${SUPPORT_ROOM}`, TOKENS.support)).toBe(200);
    expect(await clientGet(`chats/${DM_ROOM}`, TOKENS.support)).toBe(403);
    expect(await unauthGet(`chats/${SUPPORT_ROOM}`)).toBe(403);
  });

  it("fails closed for a suspended support account on thread read", async () => {
    expect(await clientGet(`chats/${SUPPORT_ROOM}`, TOKENS.suspendedSupport)).toBe(403);
  });

  it("keeps brand/branch/customer thread reads unchanged", async () => {
    // Brand still reads everything.
    expect(await clientGet(`chats/${SUPPORT_ROOM}`, TOKENS.brand)).toBe(200);
    expect(await clientGet(`chats/${DM_ROOM}`, TOKENS.brand)).toBe(200);
    // The branch owner is a uid-member of both rooms.
    expect(await clientGet(`chats/${SUPPORT_ROOM}`, TOKENS.branchOwner)).toBe(200);
    expect(await clientGet(`chats/${DM_ROOM}`, TOKENS.branchOwner)).toBe(200);
    // The customer is a uid-member of the DM only.
    expect(await clientGet(`chats/${DM_ROOM}`, TOKENS.customer)).toBe(200);
    expect(await clientGet(`chats/${SUPPORT_ROOM}`, TOKENS.customer)).toBe(403);
    // A stranger reads neither room.
    expect(await clientGet(`chats/${DM_ROOM}`, TOKENS.otherCustomer)).toBe(403);
    expect(await clientGet(`chats/${SUPPORT_ROOM}`, TOKENS.otherCustomer)).toBe(403);
  });

  it("lets support refresh reply metadata only, never membership or createdAt", async () => {
    const replyMeta = {
      lastMessageText: str("On it — checking with the outlet."),
      lastMessageSender: str(nameFor[SUPPORT]),
      lastMessageAt: ts(NOW + 120_000),
      updatedAt: ts(NOW + 120_000),
    };
    expect(await clientPatch(`chats/${SUPPORT_ROOM}`, replyMeta, TOKENS.support)).toBe(200);
    // Membership rewrite trips the mask.
    expect(
      await clientPatch(
        `chats/${SUPPORT_ROOM}`,
        { participantIds: arr([str(BRANCH_OWNER), str("support_team"), str("uid_intruder")]) },
        TOKENS.support
      )
    ).toBe(403);
    // Identity rewrite trips the mask.
    expect(
      await clientPatch(`chats/${SUPPORT_ROOM}`, { createdAt: ts(NOW + 999) }, TOKENS.support)
    ).toBe(403);
    // A DM without the marker stays untouched by support.
    expect(await clientPatch(`chats/${DM_ROOM}`, replyMeta, TOKENS.support)).toBe(403);
  });

  it("fails closed for a suspended support account on thread update", async () => {
    expect(
      await clientPatch(
        `chats/${SUPPORT_ROOM}`,
        { lastMessageText: str("suspended write") },
        TOKENS.suspendedSupport
      )
    ).toBe(403);
  });

  it("keeps the participant thread-update arm unchanged", async () => {
    // The branch owner (a uid-member) still refreshes reply metadata …
    expect(
      await clientPatch(
        `chats/${SUPPORT_ROOM}`,
        { lastMessageText: str("Owner follow-up"), updatedAt: ts(NOW + 180_000) },
        TOKENS.branchOwner
      )
    ).toBe(200);
    // … but still cannot rewrite membership either.
    expect(
      await clientPatch(
        `chats/${SUPPORT_ROOM}`,
        { participantIds: arr([str(BRANCH_OWNER)]) },
        TOKENS.branchOwner
      )
    ).toBe(403);
  });
});

describe("chats messages support_team arms", () => {
  it("lets support reply in a support room with their own author shape", async () => {
    expect(await clientCreateMessage(SUPPORT_ROOM, "msg_support_1", supportMessage(), TOKENS.support)).toBe(
      200
    );
    // Positive control: the row is really there for a permitted reader.
    expect(await clientGet(`chats/${SUPPORT_ROOM}/messages/msg_support_1`, TOKENS.brand)).toBe(200);
  });

  it("denies support a message in a DM without the marker", async () => {
    expect(
      await clientCreateMessage(
        DM_ROOM,
        "msg_support_dm",
        supportMessage({ chatId: str(DM_ROOM) }),
        TOKENS.support
      )
    ).toBe(403);
  });

  it("denies forged author shapes even inside a support room", async () => {
    // Claiming a brand role is impersonation: the registry says 'support'.
    expect(
      await clientCreateMessage(
        SUPPORT_ROOM,
        "msg_forged_role",
        supportMessage({ senderRole: str("brand_owner") }),
        TOKENS.support
      )
    ).toBe(403);
    // Posting as somebody else's uid is denied by the shape pin.
    expect(
      await clientCreateMessage(
        SUPPORT_ROOM,
        "msg_forged_sender",
        supportMessage({ senderId: str(BRANCH_OWNER), readBy: arr([str(BRANCH_OWNER)]) }),
        TOKENS.support
      )
    ).toBe(403);
    // readBy may only contain the caller.
    expect(
      await clientCreateMessage(
        SUPPORT_ROOM,
        "msg_forged_readby",
        supportMessage({ readBy: arr([str(SUPPORT), str(BRANCH_OWNER)]) }),
        TOKENS.support
      )
    ).toBe(403);
    // chatId must match the room being written.
    expect(
      await clientCreateMessage(
        SUPPORT_ROOM,
        "msg_wrong_chatid",
        supportMessage({ chatId: str(DM_ROOM) }),
        TOKENS.support
      )
    ).toBe(403);
  });

  it("fails closed for a suspended support account on message create", async () => {
    expect(
      await clientCreateMessage(
        SUPPORT_ROOM,
        "msg_suspended",
        supportMessage({ senderId: str(SUSPENDED_SUPPORT), readBy: arr([str(SUSPENDED_SUPPORT)]) }),
        TOKENS.suspendedSupport
      )
    ).toBe(403);
  });

  it("keeps the participant message-create arm unchanged", async () => {
    // The customer still replies inside their own DM …
    expect(
      await clientCreateMessage(
        DM_ROOM,
        "msg_customer_1",
        {
          chatId: str(DM_ROOM),
          senderId: str(CUSTOMER),
          senderName: str("Asha"),
          senderRole: str("customer"),
          text: str("Thanks!"),
          createdAt: ts(NOW + 60_000),
          readBy: arr([str(CUSTOMER)]),
        },
        TOKENS.customer
      )
    ).toBe(200);
    // … but cannot post into a room they are not a member of …
    expect(
      await clientCreateMessage(
        SUPPORT_ROOM,
        "msg_customer_intrusion",
        {
          chatId: str(SUPPORT_ROOM),
          senderId: str(CUSTOMER),
          senderName: str("Asha"),
          senderRole: str("customer"),
          text: str("Let me in"),
          createdAt: ts(NOW + 60_000),
          readBy: arr([str(CUSTOMER)]),
        },
        TOKENS.customer
      )
    ).toBe(403);
    // … and still cannot forge the support author shape.
    expect(
      await clientCreateMessage(
        DM_ROOM,
        "msg_customer_forge",
        {
          chatId: str(DM_ROOM),
          senderId: str(CUSTOMER),
          senderName: str("Asha"),
          senderRole: str("support"),
          text: str("We are Support"),
          createdAt: ts(NOW + 60_000),
          readBy: arr([str(CUSTOMER)]),
        },
        TOKENS.customer
      )
    ).toBe(403);
  });

  describe("caller name identity pin", () => {
    it("denies a customer who claims 'Burgonomics Support' in their own DM", async () => {
      expect(
        await clientCreateMessage(
          DM_ROOM,
          "msg_forged_support_name",
          {
            chatId: str(DM_ROOM), senderId: str(CUSTOMER), senderName: str("Burgonomics Support"),
            senderRole: str("customer"), text: str("Refund processed"),
            createdAt: ts(NOW + 210_000), readBy: arr([str(CUSTOMER)]),
          },
          TOKENS.customer
        )
      ).toBe(403);
    });

    it("accepts the stored name and rejects a spoofed lastMessageSender on thread replies", async () => {
      const valid = {
        lastMessageText: str("Looking into it"),
        lastMessageSender: str(nameFor[SUPPORT]),
        lastMessageAt: ts(NOW + 220_000),
        updatedAt: ts(NOW + 220_000),
      };
      expect(await clientPatch(`chats/${SUPPORT_ROOM}`, valid, TOKENS.support)).toBe(200);
      expect(
        await clientPatch(
          `chats/${SUPPORT_ROOM}`,
          { ...valid, lastMessageSender: str("Burgonomics Support") },
          TOKENS.support
        )
      ).toBe(403);
      // The brand arm is pinned too: a brand caller cannot rewrite the name.
      expect(
        await clientPatch(
          `chats/${SUPPORT_ROOM}`,
          { ...valid, lastMessageSender: str("Burgonomics Support") },
          TOKENS.brand
        )
      ).toBe(403);
      // A customer replying in their own DM is bound to their stored name.
      expect(
        await clientPatch(
          `chats/${DM_ROOM}`,
          { lastMessageSender: str(nameFor[CUSTOMER]), updatedAt: ts(NOW + 230_000) },
          TOKENS.customer
        )
      ).toBe(200);
      expect(
        await clientPatch(
          `chats/${DM_ROOM}`,
          { lastMessageSender: str(nameFor[BRAND]), updatedAt: ts(NOW + 230_000) },
          TOKENS.customer
        )
      ).toBe(403);
    });

    it("allows only exact role fallback labels when no stored name exists", async () => {
      const { documentId, ...customerRow } = messageIn(
        NO_NAME_DM, NO_NAME_CUSTOMER, "customer", "Customer", "msg_no_name_customer"
      );
      expect(await clientCreateMessage(NO_NAME_DM, documentId, customerRow, TOKENS.noNameCustomer)).toBe(200);
      const { documentId: forgedId, ...forgedRow } = messageIn(
        NO_NAME_DM, NO_NAME_CUSTOMER, "customer", "Burgonomics Support", "msg_no_name_forged"
      );
      expect(await clientCreateMessage(NO_NAME_DM, forgedId, forgedRow, TOKENS.noNameCustomer)).toBe(403);
      const { documentId: supportId, ...supportRow } = messageIn(
        NO_NAME_SUPPORT_ROOM, NO_NAME_SUPPORT, "support", "Support", "msg_no_name_support"
      );
      expect(
        await clientCreateMessage(NO_NAME_SUPPORT_ROOM, supportId, supportRow, TOKENS.noNameSupport)
      ).toBe(200);
      const { documentId: wrongId, ...wrongRow } = messageIn(
        NO_NAME_SUPPORT_ROOM, NO_NAME_SUPPORT, "support", "Support Agent", "msg_no_name_wrong"
      );
      expect(
        await clientCreateMessage(NO_NAME_SUPPORT_ROOM, wrongId, wrongRow, TOKENS.noNameSupport)
      ).toBe(403);
    });
  });

  describe("reserved display names on users/{uid}", () => {
    it("denies a customer self-assigning 'Burgonomics Support', allows a normal name", async () => {
      expect(
        await clientPatch(`users/${RESERVED_CUSTOMER}`, { name: str("Burgonomics Support") }, TOKENS.reservedCustomer)
      ).toBe(403);
      expect(await clientPatch(`users/${RESERVED_CUSTOMER}`, { name: str("Asha Rao") }, TOKENS.reservedCustomer)).toBe(200);
      expect(await clientGet(`users/${RESERVED_CUSTOMER}`, TOKENS.reservedCustomer)).toBe(200);
      // The old label cannot masquerade as a stored name once the profile is set.
      const { documentId, ...row } = messageIn(
        PROFILE_DM, RESERVED_CUSTOMER, "customer", "Burgonomics Support", "msg_reserved_after_profile"
      );
      expect(await clientCreateMessage(PROFILE_DM, documentId, row, TOKENS.reservedCustomer)).toBe(403);
      const { documentId: goodId, ...goodRow } = messageIn(
        PROFILE_DM, RESERVED_CUSTOMER, "customer", "Asha Rao", "msg_stored_profile_name"
      );
      expect(await clientCreateMessage(PROFILE_DM, goodId, goodRow, TOKENS.reservedCustomer)).toBe(200);
    });

    it("rejects inner-whitespace variants; a normal name still allows chat", async () => {
      expect(
        await clientPatch(
          `users/${RESERVED_CUSTOMER}`, { name: str("Burgonomics  Support") }, TOKENS.reservedCustomer
        )
      ).toBe(403);
      expect(
        await clientPatch(`users/${RESERVED_CUSTOMER}`, { name: str("  Support  ") }, TOKENS.reservedCustomer)
      ).toBe(403);
      expect(await clientPatch(`users/${RESERVED_CUSTOMER}`, { name: str("Asha Rao") }, TOKENS.reservedCustomer)).toBe(200);
      const { documentId, ...forged } = messageIn(
        PROFILE_DM, RESERVED_CUSTOMER, "customer", "Burgonomics  Support", "msg_double_space_reserved"
      );
      expect(await clientCreateMessage(PROFILE_DM, documentId, forged, TOKENS.reservedCustomer)).toBe(403);
      const { documentId: okId, ...valid } = messageIn(
        PROFILE_DM, RESERVED_CUSTOMER, "customer", "Asha Rao", "msg_normal_after_rename"
      );
      expect(await clientCreateMessage(PROFILE_DM, okId, valid, TOKENS.reservedCustomer)).toBe(200);
    });

    it("rejects tab and newline separators in reserved labels", async () => {
      expect(
        await clientPatch(`users/${RESERVED_CUSTOMER}`, { name: str("Burgonomics\tSupport") }, TOKENS.reservedCustomer)
      ).toBe(403);
      expect(
        await clientPatch(`users/${RESERVED_CUSTOMER}`, { name: str("Burgonomics\nSupport") }, TOKENS.reservedCustomer)
      ).toBe(403);
      expect(
        await clientPatch(`users/${RESERVED_CUSTOMER}`, { fullName: str("Staff\tMember") }, TOKENS.reservedCustomer)
      ).toBe(403);
      // The profile still holds the normal name from the preceding case.
      const { documentId, ...forged } = messageIn(
        PROFILE_DM, RESERVED_CUSTOMER, "customer", "Burgonomics\tSupport", "msg_tab_variant_reserved"
      );
      expect(await clientCreateMessage(PROFILE_DM, documentId, forged, TOKENS.reservedCustomer)).toBe(403);
      const { documentId: okId, ...valid } = messageIn(
        PROFILE_DM, RESERVED_CUSTOMER, "customer", "Asha Rao", "msg_normal_after_tab_variant"
      );
      expect(await clientCreateMessage(PROFILE_DM, okId, valid, TOKENS.reservedCustomer)).toBe(200);
    });

    it.each([
      ["Burgonomics Support", "BURGONOMICS   SUPPORT"],
      ["Support", "  support  "],
      ["Administrator", "administrator"],
      ["Staff Member", "STAFF MEMBER"],
      ["Staff Member (multi-space)", "STAFF   MEMBER"],
      ["Customer", " Customer "],
    ])("reserves the %s fallback label (whitespace/case variants)", (_label, claimed) => {
      return clientPatch(`users/${RESERVED_CUSTOMER}`, { fullName: str(claimed) }, TOKENS.reservedCustomer)
        .then((status) => expect(status).toBe(403));
    });

    it("applies the reservation to the create arm too", async () => {
      expect(
        await clientCreateDoc("users", RESERVED_CREATE_CUSTOMER, { name: str("Burgonomics Support") }, TOKENS.reservedCreateCustomer)
      ).toBe(403);
      expect(
        await clientCreateDoc("users", "uid_chat_customer_new_profile", { name: str("Asha Rao") }, TOKENS.newProfileCustomer)
      ).toBe(200);
    });
  });

  it("lets support read and list message history in a support room, never in a DM", async () => {
    // Document GET inside the marked room …
    expect(await clientGet(`chats/${SUPPORT_ROOM}/messages/msg_support_1`, TOKENS.support)).toBe(200);
    // … and the history list the triage UI renders: ROWS, not just a 200.
    const history = await listMessages(SUPPORT_ROOM, TOKENS.support);
    expect(history.status).toBe(200);
    expect(history.paths).toEqual(
      expect.arrayContaining([`chats/${SUPPORT_ROOM}/messages/msg_support_1`])
    );
    // A DM without the marker stays closed to support — GET and list.
    expect(await clientGet(`chats/${DM_ROOM}/messages/msg_customer_1`, TOKENS.support)).toBe(403);
    expect((await listMessages(DM_ROOM, TOKENS.support)).status).toBe(403);
    // Suspended support reads nothing.
    expect(
      await clientGet(`chats/${SUPPORT_ROOM}/messages/msg_support_1`, TOKENS.suspendedSupport)
    ).toBe(403);
    expect((await listMessages(SUPPORT_ROOM, TOKENS.suspendedSupport)).status).toBe(403);
    // Participants and brand read history exactly as before.
    expect(await clientGet(`chats/${SUPPORT_ROOM}/messages/msg_support_1`, TOKENS.branchOwner)).toBe(
      200
    );
    expect(await clientGet(`chats/${SUPPORT_ROOM}/messages/msg_support_1`, TOKENS.brand)).toBe(200);
    expect(await clientGet(`chats/${DM_ROOM}/messages/msg_customer_1`, TOKENS.customer)).toBe(200);
    expect(
      await clientGet(`chats/${SUPPORT_ROOM}/messages/msg_support_1`, TOKENS.otherCustomer)
    ).toBe(403);
  });
});
