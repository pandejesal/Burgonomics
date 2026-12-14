import { beforeAll, describe, expect, it } from "vitest";

/**
 * Branch-channel CREATE clamp — REAL Firestore emulator, no mocks.
 *
 *   npx firebase emulators:exec --config ../firebase.json --only firestore \
 *     --project demo-burgonomics-chat-create \
 *     "npx vitest run tests/rules.chat-create-channel.emulator.test.ts"
 *
 * The defect this pins: the chats `create` rule was only
 * `isAuthenticated() && uid in request.resource.data.participantIds`, so a
 * regional_manager (read-only oversight of branch channels) could create a
 * missing `channel_<branchId>` room with their own uid in participantIds and
 * bootstrap ordinary participant update/message rights — defeating the
 * read-only invariant even with the UI fixed.
 *
 * Contract asserted here:
 *  - a regional_manager CANNOT create a `channel_*` room even with itself in
 *    participantIds (403), and CANNOT create a room with branchId set (403).
 *  - branch_staff / branch_owner CAN create their own branch channel and are
 *    DENIED another branch's channel or a branchId they do not own.
 *  - brand_owner CAN create any branch channel.
 *  - support CANNOT create a branch channel (no shipped flow has support mint
 *    a channel; support only replies) but CAN still create a plain DM.
 *  - DM creation is unchanged: any authenticated caller in participantIds
 *    may create a room with no channel_ prefix and no branchId.
 *  - suspended privileged callers (regional / branch staff / brand) fail
 *    closed on channel create.
 *  - read/update/delete arms are untouched (spot-checked, not re-asserted).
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
const PROJECT = process.env.FIRESTORE_RULES_PROJECT ?? "demo-burgonomics-chat-create";
const ROOT = `http://${host}:${port}/v1/projects/${PROJECT}/databases/(default)/documents`;

const BRAND = "uid_chat_cc_brand";
const SUSPENDED_BRAND = "uid_chat_cc_brand_suspended";
const OWNER_A = "uid_chat_cc_owner_a";
const STAFF_A = "uid_chat_cc_staff_a";
const SUSPENDED_STAFF = "uid_chat_cc_staff_suspended";
const OWNER_B = "uid_chat_cc_owner_b";
const REGIONAL = "uid_chat_cc_regional";
const SUSPENDED_REGIONAL = "uid_chat_cc_regional_suspended";
const SUPPORT = "uid_chat_cc_support";
const CUSTOMER = "uid_chat_cc_customer";
const STRANGER = "uid_chat_cc_stranger";

const BRANCH_ONE = "branch_one";
const BRANCH_TWO = "branch_two";
const BRANCH_THREE = "branch_three";
const BRANCH_OWNER_EXTRA = "branch_owner_extra";

/**
 * Stored profile names. The chat rules bind a caller's own participant/preview
 * label to its stored name (or exact role fallback), so fixtures that claim a
 * human label must also seed that name on users/{uid} - exactly what the real
 * client writes.
 */
const nameFor: Record<string, string> = {
  [BRAND]: "Brand Owner",
  [SUSPENDED_BRAND]: "Suspended Brand",
  [OWNER_A]: "Outlet Owner",
  [STAFF_A]: "Staff Member",
  [SUSPENDED_STAFF]: "Suspended Staff",
  [OWNER_B]: "Second Outlet Owner",
  [REGIONAL]: "Regional Manager",
  [SUSPENDED_REGIONAL]: "Suspended Regional",
  [SUPPORT]: "Support Agent",
  [CUSTOMER]: "Asha",
  [STRANGER]: "Stranger",
};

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
  suspendedBrand: tokenFor(SUSPENDED_BRAND),
  ownerA: tokenFor(OWNER_A),
  staffA: tokenFor(STAFF_A),
  suspendedStaff: tokenFor(SUSPENDED_STAFF),
  ownerB: tokenFor(OWNER_B),
  regional: tokenFor(REGIONAL),
  suspendedRegional: tokenFor(SUSPENDED_REGIONAL),
  support: tokenFor(SUPPORT),
  customer: tokenFor(CUSTOMER),
  stranger: tokenFor(STRANGER),
};

const str = (v: string) => ({ stringValue: v });
const bool = (v: boolean) => ({ booleanValue: v });
const arr = (values: any[]) => ({ arrayValue: { values } });
const ts = (ms: number) => ({ timestampValue: new Date(ms).toISOString() });
const NOW = 1_700_000_000_000;

/** A branch channel exactly as the branch lane stamps it. */
const branchChannelDoc = (branchId: string, creatorUid: string) => ({
  branchId: str(branchId),
  participantIds: arr([str(branchId), str(creatorUid), str("brand_hq"), str("dev_team"), str("support_team")]),
  participantNames: {
    mapValue: {
      fields: {
        [branchId]: str("Outlet"),
        [creatorUid]: str(nameFor[creatorUid] ?? "Creator"),
        brand_hq: str("Brand HQ"),
        dev_team: str("Dev Team"),
        support_team: str("Support"),
      },
    },
  },
  createdAt: ts(NOW),
  updatedAt: ts(NOW),
  lastMessageText: str("86 the fries"),
  lastMessageSender: str(creatorUid),
  lastMessageAt: ts(NOW),
});

/** A direct DM with no branchId marker and a non-channel id. */
const dmDoc = (uidA: string, uidB: string) => ({
  participantIds: arr([str(uidA), str(uidB)]),
  participantNames: {
    mapValue: {
      fields: {
        [uidA]: str(nameFor[uidA] ?? "Customer"),
        [uidB]: str(nameFor[uidB] ?? "Staff Member"),
      },
    },
  },
  createdAt: ts(NOW),
  updatedAt: ts(NOW),
  lastMessageText: str("Is my order ready?"),
  lastMessageSender: str(uidA),
  lastMessageAt: ts(NOW),
});

/** The deterministic id the hardened DM-create rule requires (either order). */
const dmId = (uidA: string, uidB: string) => `dm_${[uidA, uidB].sort().join("_")}`;

async function seed(path: string, fields: Record<string, any>): Promise<void> {
  const res = await fetch(`${ROOT}/${path}`, {
    method: "PATCH",
    headers: { Authorization: "Bearer owner", "Content-Type": "application/json" },
    body: JSON.stringify({ fields }),
  });
  if (!res.ok) throw new Error(`seed ${path} failed: ${res.status} ${await res.text()}`);
}

async function staffProfile(
  uid: string,
  role: string,
  branchId: string | null,
  active: boolean,
  extraBranchIds: string[] = []
): Promise<void> {
  const adminFields: Record<string, any> = { role: str(role), active: bool(true) };
  if (branchId !== null) adminFields.branchId = str(branchId);
  if (extraBranchIds.length > 0 && branchId !== null) {
    adminFields.branchIds = arr([branchId, ...extraBranchIds].map((id) => str(id)));
  }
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
    seed(`users/${uid}`, { active: bool(active) }),
  ]);
}

async function clientGet(path: string, token: string): Promise<number> {
  const res = await fetch(`${ROOT}/${path}`, { headers: { Authorization: `Bearer ${token}` } });
  return res.status;
}

async function clientCreateRoom(
  documentId: string,
  fields: Record<string, any>,
  token: string | null
): Promise<number> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token !== null) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${ROOT}/chats?documentId=${encodeURIComponent(documentId)}`, {
    method: "POST",
    headers,
    body: JSON.stringify({ fields }),
  });
  return res.status;
}

beforeAll(async () => {
  await Promise.all([
    // Regional owns oversight of BRANCH_ONE only — never BRANCH_TWO.
    regionalProfile(REGIONAL, [BRANCH_ONE], true),
    // Suspended: the role/scope is right, the account is not.
    regionalProfile(SUSPENDED_REGIONAL, [BRANCH_ONE], false),
    seed(`users/${CUSTOMER}`, { active: bool(true), name: str(nameFor[CUSTOMER]) }),
    seed(`users/${STRANGER}`, { active: bool(true), name: str(nameFor[STRANGER]) }),
    staffProfile(OWNER_A, "branch_owner", BRANCH_ONE, true, [BRANCH_OWNER_EXTRA]),
    staffProfile(STAFF_A, "branch_staff", BRANCH_ONE, true),
    staffProfile(SUSPENDED_STAFF, "branch_staff", BRANCH_ONE, false),
    staffProfile(OWNER_B, "branch_owner", BRANCH_TWO, true),
    staffProfile(BRAND, "brand_owner", BRANCH_ONE, true),
    staffProfile(SUSPENDED_BRAND, "brand_owner", BRANCH_ONE, false),
    staffProfile(SUPPORT, "support", null, true),
    // Attacker-shaped DM: a dm_ id carrying a branchId payload. The branch
    // read/message arms must not treat it as a branch channel.
    seed(`chats/dm_branch_payload`, {
      branchId: str(BRANCH_ONE),
      participantIds: arr([str(OWNER_B), str(CUSTOMER)]),
      participantNames: {
        mapValue: {
          fields: { [OWNER_B]: str(nameFor[OWNER_B]), [CUSTOMER]: str(nameFor[CUSTOMER]) },
        },
      },
      createdAt: ts(NOW),
      updatedAt: ts(NOW),
      lastMessageText: str("dm id with a branch payload"),
      lastMessageSender: str(nameFor[OWNER_B]),
      lastMessageAt: ts(NOW),
    }),
    seed(`chats/dm_branch_payload/messages/hist_payload_1`, {
      chatId: str("dm_branch_payload"),
      senderId: str(OWNER_B),
      senderName: str(nameFor[OWNER_B]),
      senderRole: str("branch_owner"),
      text: str("payload only"),
      createdAt: ts(NOW),
      readBy: arr([str(OWNER_B)]),
    }),
  ]);
}, 120_000);

describe("regional_manager cannot mint branch channels", () => {
  it("denies a channel_* create even with the regional uid in participantIds", async () => {
    expect(
      await clientCreateRoom(
        "channel_branch_one",
        branchChannelDoc(BRANCH_ONE, REGIONAL),
        TOKENS.regional
      )
    ).toBe(403);
  });

  it("denies a non-channel id carrying a branchId payload", async () => {
    expect(
      await clientCreateRoom(
        "room_regional_branch_payload",
        { ...dmDoc(REGIONAL, CUSTOMER), branchId: str(BRANCH_ONE) },
        TOKENS.regional
      )
    ).toBe(403);
  });

  it("denies a cross-branch channel create too", async () => {
    expect(
      await clientCreateRoom(
        "channel_branch_two",
        branchChannelDoc(BRANCH_TWO, REGIONAL),
        TOKENS.regional
      )
    ).toBe(403);
  });

  it("fails closed for a suspended regional_manager on channel create", async () => {
    expect(
      await clientCreateRoom(
        "channel_branch_one_susp",
        branchChannelDoc(BRANCH_ONE, SUSPENDED_REGIONAL),
        TOKENS.suspendedRegional
      )
    ).toBe(403);
  });
});

describe("channel identity is bound to the document id and participant set", () => {
  it("denies a channel_* create whose branchId payload names another outlet", async () => {
    // id says BRANCH_TWO, payload says BRANCH_ONE (the caller's own outlet).
    expect(
      await clientCreateRoom(
        "channel_branch_two",
        branchChannelDoc(BRANCH_ONE, OWNER_A),
        TOKENS.ownerA
      )
    ).toBe(403);
    // id says BRANCH_ONE, payload says BRANCH_TWO (a foreign outlet).
    expect(
      await clientCreateRoom(
        "channel_branch_one",
        branchChannelDoc(BRANCH_TWO, OWNER_A),
        TOKENS.ownerA
      )
    ).toBe(403);
    // The id binding is not role-scoped: brand authority is bound too.
    expect(
      await clientCreateRoom(
        "channel_branch_one",
        branchChannelDoc(BRANCH_TWO, BRAND),
        TOKENS.brand
      )
    ).toBe(403);
  });

  it("denies a channel create that smuggles an outsider real uid into participantIds", async () => {
    const smuggled = branchChannelDoc(BRANCH_ONE, OWNER_A);
    smuggled.participantIds = arr([
      str(BRANCH_ONE),
      str(OWNER_A),
      str(STRANGER),
      str("support_team"),
    ]);
    expect(
      await clientCreateRoom("channel_branch_one", smuggled, TOKENS.ownerA)
    ).toBe(403);
  });

  it("keeps the shipped channel shape (reserved markers + System preview) legal", async () => {
    expect(
      await clientCreateRoom(
        "channel_branch_three",
        { ...branchChannelDoc(BRANCH_THREE, BRAND), lastMessageSender: str("System") },
        TOKENS.brand
      )
    ).toBe(200);
  });

  it("does not grant branch reads or message access to a DM-shaped id with a branchId payload", async () => {
    // Without the id binding this branch staffer would read both the thread
    // and its history through ownsBranch(branchId).
    expect(await clientGet(`chats/dm_branch_payload`, TOKENS.staffA)).toBe(403);
    expect(await clientGet(`chats/dm_branch_payload/messages/hist_payload_1`, TOKENS.staffA)).toBe(403);
    // The real participants are unaffected.
    expect(await clientGet(`chats/dm_branch_payload`, TOKENS.ownerB)).toBe(200);
    expect(await clientGet(`chats/dm_branch_payload/messages/hist_payload_1`, TOKENS.ownerB)).toBe(200);
  });
});

describe("DM create cannot spoof a room into the peer's inbox", () => {
  it("denies a DM-shaped create carrying a branchId payload", async () => {
    expect(
      await clientCreateRoom(
        dmId(CUSTOMER, OWNER_A),
        { ...dmDoc(CUSTOMER, OWNER_A), branchId: str(BRANCH_ONE) },
        TOKENS.customer
      )
    ).toBe(403);
    // Brand authority cannot turn a dm_ id into a branch channel either.
    expect(
      await clientCreateRoom(
        dmId(BRAND, CUSTOMER),
        { ...dmDoc(BRAND, CUSTOMER), branchId: str(BRANCH_ONE) },
        TOKENS.brand
      )
    ).toBe(403);
  });

  it("denies a 'System' preview on DM create", async () => {
    expect(
      await clientCreateRoom(
        dmId(CUSTOMER, OWNER_A),
        { ...dmDoc(CUSTOMER, OWNER_A), lastMessageSender: str("System") },
        TOKENS.customer
      )
    ).toBe(403);
  });

  it("denies a peer label that does not match the peer's stored profile name", async () => {
    const spoofedPeer = dmDoc(CUSTOMER, OWNER_A);
    spoofedPeer.participantNames = {
      mapValue: {
        fields: { [CUSTOMER]: str(nameFor[CUSTOMER]), [OWNER_A]: str("Fake Outlet Owner") },
      },
    };
    expect(
      await clientCreateRoom(dmId(CUSTOMER, OWNER_A), spoofedPeer, TOKENS.customer)
    ).toBe(403);
    const supportLookalike = dmDoc(CUSTOMER, OWNER_A);
    supportLookalike.participantNames = {
      mapValue: {
        fields: { [CUSTOMER]: str(nameFor[CUSTOMER]), [OWNER_A]: str("Burgonomics Support") },
      },
    };
    expect(
      await clientCreateRoom(dmId(CUSTOMER, OWNER_A), supportLookalike, TOKENS.customer)
    ).toBe(403);
  });
});

describe("branch owners and staff create only their own branch channel", () => {
  it("lets branch_staff and branch_owner create their own branch channel", async () => {
    expect(
      await clientCreateRoom(
        "channel_branch_one",
        branchChannelDoc(BRANCH_ONE, STAFF_A),
        TOKENS.staffA
      )
    ).toBe(200);
    expect(
      await clientCreateRoom(
        `channel_${BRANCH_OWNER_EXTRA}`,
        branchChannelDoc(BRANCH_OWNER_EXTRA, OWNER_A),
        TOKENS.ownerA
      )
    ).toBe(200);
  });

  it("denies a branch channel for an outlet the caller does not own", async () => {
    // STAFF_A owns BRANCH_ONE only: same channel_ shape, foreign branchId.
    expect(
      await clientCreateRoom(
        "channel_branch_two",
        branchChannelDoc(BRANCH_TWO, STAFF_A),
        TOKENS.staffA
      )
    ).toBe(403);
    // Payload branchId mismatches the caller's outlet even on a fresh id.
    expect(
      await clientCreateRoom(
        "room_staff_a_foreign_branch",
        { ...dmDoc(STAFF_A, CUSTOMER), branchId: str(BRANCH_TWO) },
        TOKENS.staffA
      )
    ).toBe(403);
  });

  it("fails closed for a suspended branch_staff account on channel create", async () => {
    expect(
      await clientCreateRoom(
        "channel_branch_one_susp_staff",
        branchChannelDoc(BRANCH_ONE, SUSPENDED_STAFF),
        TOKENS.suspendedStaff
      )
    ).toBe(403);
  });
});

describe("brand and support channel create", () => {
  it("lets brand_owner create any branch channel", async () => {
    expect(
      await clientCreateRoom(
        "channel_branch_two",
        branchChannelDoc(BRANCH_TWO, BRAND),
        TOKENS.brand
      )
    ).toBe(200);
  });

  it("fails closed for a suspended brand_owner on channel create", async () => {
    expect(
      await clientCreateRoom(
        "channel_branch_one_susp_brand",
        branchChannelDoc(BRANCH_ONE, SUSPENDED_BRAND),
        TOKENS.suspendedBrand
      )
    ).toBe(403);
  });

  it("denies support channel create (no shipped flow mints channels as support)", async () => {
    expect(
      await clientCreateRoom(
        "channel_branch_one_support",
        branchChannelDoc(BRANCH_ONE, SUPPORT),
        TOKENS.support
      )
    ).toBe(403);
  });

  it("still lets support create a plain DM", async () => {
    expect(
      await clientCreateRoom(
        dmId(SUPPORT, CUSTOMER),
        dmDoc(SUPPORT, CUSTOMER),
        TOKENS.support
      )
    ).toBe(200);
  });
});

describe("DM creation is unchanged", () => {
  it("lets an ordinary user create a DM with themselves in participantIds", async () => {
    expect(await clientCreateRoom(dmId(CUSTOMER, OWNER_A), dmDoc(CUSTOMER, OWNER_A), TOKENS.customer)).toBe(200);
  });

  it("still denies a DM create that omits the caller from participantIds", async () => {
    expect(await clientCreateRoom("dm_customer_forge", dmDoc(CUSTOMER, OWNER_A), TOKENS.stranger)).toBe(403);
  });

  it("denies customers and strangers any branch channel create", async () => {
    expect(
      await clientCreateRoom(
        "channel_branch_one_cust",
        branchChannelDoc(BRANCH_ONE, CUSTOMER),
        TOKENS.customer
      )
    ).toBe(403);
    expect(
      await clientCreateRoom("dm_customer_branch_payload", { ...dmDoc(STRANGER, CUSTOMER), branchId: str(BRANCH_ONE) }, TOKENS.stranger)
    ).toBe(403);
  });

  it("denies unauthenticated creates", async () => {
    const status = await clientCreateRoom("dm_no_auth", dmDoc(CUSTOMER, OWNER_A), null);
    expect([401, 403]).toContain(status);
  });
});
