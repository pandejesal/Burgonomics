import { describe, it, expect, vi, beforeEach, afterAll, beforeAll } from "vitest";

const { mockDb, savedDocs, batchUpdates, batchSets, batchDeletes } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const batchUpdates: Array<{ ref: any; data: any }> = [];
  const batchSets: Array<{ ref: any; data: any }> = [];
  const batchDeletes: Array<{ ref: any }> = [];

  const mockDb = {
    collection: (colName: string) => ({
      doc: (docId?: string) => {
        const id = docId || `mock_id_${Math.random().toString(36).substring(2, 7)}`;
        return {
          id,
          path: `${colName}/${id}`,
          set: vi.fn(async (data: any, options?: any) => {
            const docPath = `${colName}/${id}`;
            if (options?.merge && savedDocs[docPath]) {
              savedDocs[docPath] = { ...savedDocs[docPath], ...data };
            } else {
              savedDocs[docPath] = data;
            }
          }),
          get: vi.fn(async () => {
            const docPath = `${colName}/${id}`;
            return {
              exists: !!savedDocs[docPath],
              data: () => savedDocs[docPath] || {},
            };
          }),
          // Mirrors Firestore create(): fails when the doc already exists.
          create: vi.fn(async (data: any) => {
            const docPath = `${colName}/${id}`;
            if (savedDocs[docPath]) {
              const err: any = new Error("ALREADY_EXISTS: Document already exists");
              err.code = 6;
              throw err;
            }
            savedDocs[docPath] = data;
          }),
          delete: vi.fn(async () => {
            delete savedDocs[`${colName}/${id}`];
          }),
        };
      },
      where: (field: string, op: string, val: any) => {
        const createQuery = (
          filters: Array<{ field: string; op: string; val: any }>,
          orderFields: Array<{ field: any; dir?: string }> = [],
          cursorDoc: any = null
        ) => ({
          where: (f2: string, o2: string, v2: any) =>
            createQuery([...filters, { field: f2, op: o2, val: v2 }], orderFields, cursorDoc),
          orderBy: (f2: any, dir: string = "asc") =>
            createQuery(filters, [...orderFields, { field: f2, dir }], cursorDoc),
          startAfter: (c: any) =>
            createQuery(filters, orderFields, c),
          limit: (n: number) => {
            const inner = createQuery(filters, orderFields, cursorDoc);
            return {
              ...inner,
              get: async () => {
                const matched: any[] = [];
                for (const [docPath, data] of Object.entries(savedDocs)) {
                  if (!docPath.startsWith(`${colName}/`)) continue;
                  const matchesAll = filters.every((f) => data[f.field] === f.val);
                  if (matchesAll) {
                    const id = docPath.replace(`${colName}/`, "");
                    matched.push({
                      id,
                      ref: { id, path: docPath },
                      data: () => data,
                    });
                  }
                }
                matched.sort((a, b) => a.id.localeCompare(b.id));
                let sliced = matched;
                if (cursorDoc) {
                  const afterId =
                    typeof cursorDoc === "string"
                      ? cursorDoc
                      : cursorDoc?.id || cursorDoc?.ref?.id;
                  const idx = matched.findIndex((d) => d.id === afterId);
                  if (idx !== -1) sliced = matched.slice(idx + 1);
                }
                return {
                  empty: sliced.slice(0, n).length === 0,
                  docs: sliced.slice(0, n),
                };
              },
            };
          },
          get: async () => {
            const matched: any[] = [];
            for (const [docPath, data] of Object.entries(savedDocs)) {
              if (!docPath.startsWith(`${colName}/`)) continue;
              const matchesAll = filters.every((f) => data[f.field] === f.val);
              if (matchesAll) {
                const id = docPath.replace(`${colName}/`, "");
                matched.push({
                  id,
                  ref: { id, path: docPath },
                  data: () => data,
                });
              }
            }
            matched.sort((a, b) => a.id.localeCompare(b.id));
            let sliced = matched;
            if (cursorDoc) {
              const afterId =
                typeof cursorDoc === "string"
                  ? cursorDoc
                  : cursorDoc?.id || cursorDoc?.ref?.id;
              const idx = matched.findIndex((d) => d.id === afterId);
              if (idx !== -1) sliced = matched.slice(idx + 1);
            }
            return {
              empty: sliced.length === 0,
              docs: sliced,
            };
          },
        });

        return createQuery([{ field, op, val }]);
      },
    }),
    batch: () => ({
      update: vi.fn((ref: any, data: any) => {
        batchUpdates.push({ ref, data });
        const docPath = ref.path || `orders/${ref.id}`;
        savedDocs[docPath] = { ...(savedDocs[docPath] || {}), ...data };
      }),
      set: vi.fn((ref: any, data: any, options?: any) => {
        batchSets.push({ ref, data });
        const docPath = ref.path || `docs/${ref.id}`;
        if (options?.merge && savedDocs[docPath]) {
          savedDocs[docPath] = { ...savedDocs[docPath], ...data };
        } else {
          savedDocs[docPath] = data;
        }
      }),
      delete: vi.fn((ref: any) => {
        batchDeletes.push({ ref });
        const docPath = ref.path || `docs/${ref.id}`;
        delete savedDocs[docPath];
      }),
      commit: async () => {},
    }),
  };

  return { mockDb, savedDocs, batchUpdates, batchSets, batchDeletes };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_SERVER_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
  };

  const firestoreFn: any = vi.fn(() => mockDb);
  firestoreFn.FieldValue = FieldValue;
  firestoreFn.FieldPath = {
    documentId: () => "__name__",
  };

  // Default: the source UID is a genuine anonymous account (no providers).
  const mockAuth = {
    getUser: vi.fn(async (uid: string) => ({ uid, providerData: [] })),
  };

  return {
    default: {
      firestore: firestoreFn,
      auth: vi.fn(() => mockAuth),
      messaging: vi.fn(() => ({})),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore: firestoreFn,
    auth: vi.fn(() => mockAuth),
    messaging: vi.fn(() => ({})),
    initializeApp: vi.fn(),
    apps: [{ name: "mock" }],
  };
});

// The source now imports the modular subpath entrypoints, so project the
// legacy root-namespace double above onto each of them.
// See tests/helpers/firebaseAdminMock.ts for the pass-through rules.
async function __adminModules() {
  const { moduleMocks } = await import("./helpers/firebaseAdminMock");
  return moduleMocks(await import("firebase-admin"));
}
vi.mock("firebase-admin/app", async () => (await __adminModules()).app);
vi.mock("firebase-admin/firestore", async () => (await __adminModules()).firestore);
vi.mock("firebase-admin/auth", async () => (await __adminModules()).auth);
vi.mock("firebase-admin/messaging", async () => (await __adminModules()).messaging);
vi.mock("firebase-admin/storage", async () => (await __adminModules()).storage);
vi.mock("firebase-admin/app-check", async () => (await __adminModules()).appCheck);

import {
  areAddressesDuplicate,
  verifyBonusEligibility,
  migrateGuestAccount,
} from "../src/modules/auth/guestMigration";

// H1 fail-closed: every fixture that expects a session relink must present a
// VALID guest-ownership proof (minted with the isolated test secret), and the
// negatives below pin missing/forged/cross-UID refusals BEFORE side effects.
beforeAll(() => {
  process.env.OTP_HMAC_SECRET = "test-guest-proof-secret";
});
afterAll(() => {
  delete process.env.OTP_HMAC_SECRET;
});

const proofFor = async (sid: string): Promise<string> => {
  const { mintGuestOwnershipProof } = await import("../src/modules/auth/guestMigration");
  return mintGuestOwnershipProof(sid);
};

describe("Auth Module — Guest Account Migration, Order Relink & Loyalty Fraud Prevention", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    batchUpdates.length = 0;
    batchSets.length = 0;
    batchDeletes.length = 0;
  });

  describe("1. Address Deduplication Algorithm", () => {
    it("detects duplicate addresses based on close GPS coordinates (< 50 meters)", () => {
      const addr1 = { lat: 23.0225, lng: 72.5714, fullAddress: "101 Alpha Tower, Ahmedabad" };
      const addr2 = { lat: 23.0226, lng: 72.5715, fullAddress: "Flat 101, Alpha Tower, Ahmedabad" };
      expect(areAddressesDuplicate(addr1, addr2)).toBe(true);
    });

    it("allows distinct addresses with different coordinates", () => {
      const addr1 = { lat: 23.0225, lng: 72.5714, fullAddress: "101 Alpha Tower, Ahmedabad" };
      const addr2 = { lat: 21.1702, lng: 72.8311, fullAddress: "202 Beta Square, Surat" };
      expect(areAddressesDuplicate(addr1, addr2)).toBe(false);
    });

    it("detects duplicate addresses based on normalized text string", () => {
      const addr1 = { fullAddress: "402, High Street Mall, CG Road, Ahmedabad" };
      const addr2 = { full: "402 High Street Mall, C.G. Road, Ahmedabad!" };
      expect(areAddressesDuplicate(addr1, addr2)).toBe(true);
    });
  });

  describe("2. Loyalty Welcome Bonus Eligibility Verification", () => {
    it("marks a brand new phone and account eligible for the welcome bonus", async () => {
      const result = await verifyBonusEligibility("+91 98250 99999", "usr_new_user_123");
      expect(result.eligible).toBe(true);
    });

    it("blocks welcome bonus if the user account has already claimed it", async () => {
      savedDocs["users/usr_existing_123"] = {
        hasClaimedWelcomeBonus: true,
      };

      const result = await verifyBonusEligibility("+91 98250 99999", "usr_existing_123");
      expect(result.eligible).toBe(false);
      expect(result.reason).toMatch(/already been claimed by this account/);
    });

    it("blocks welcome bonus if the phone number previously claimed a bonus (anti-fraud)", async () => {
      // Ledger stores canonical E.164; the query must match formatting
      // variants (+91 prefix, spaces) to the same identity.
      savedDocs["coin_transactions/tx_old_bonus_1"] = {
        phone: "+919825011111",
        type: "welcome_bonus",
      };

      const result = await verifyBonusEligibility("+91 98250 11111", "usr_fresh_alt_account");
      expect(result.eligible).toBe(false);
      expect(result.reason).toMatch(/already been claimed for this phone number/);
    });

    it("normalizes phone variants to one E.164 identity", async () => {
      const { normalizePhoneIN } = await import("../src/modules/auth/guestMigration");
      expect(normalizePhoneIN("+91 98250 11111")).toBe("+919825011111");
      expect(normalizePhoneIN("9825011111")).toBe("+919825011111");
      expect(normalizePhoneIN("09825011111")).toBe("+919825011111");
      expect(normalizePhoneIN("not-a-phone")).toBeNull();
    });

    it("no longer mints a welcome bonus: the programme is retired", async () => {
      // CHANGED FOR THE LOYALTY RETIREMENT (owner decision 2026-11-20). This
      // case used to prove awardWelcomeBonus() minted exactly once under
      // concurrency. The minter is gone with the programme, so the assertion
      // is now that the exported surface no longer offers it — a future route
      // cannot resurrect the mint by importing it.
      const authModule = await import("../src/modules/auth/guestMigration");
      expect("awardWelcomeBonus" in authModule).toBe(false);
      expect(
        Object.keys(savedDocs).filter((p) => p.startsWith("coin_transactions/"))
      ).toEqual([]);
    });
  });

  describe("3. Full Atomic Guest Account Migration", () => {
    it("refuses a reserved support/staff display name before any write", async () => {
      const permanentUid = "usr_reserved_name";
      savedDocs[`users/${permanentUid}`] = { name: "Original Name" };

      const err: any = await migrateGuestAccount(
        {
          permanentUid,
          name: "Burgonomics Support",
        },
        { uid: permanentUid },
      ).catch((e) => e);

      expect(err.code).toBe("MIGRATION_NAME_RESERVED");
      expect(err.statusCode).toBe(400);
      expect(savedDocs[`users/${permanentUid}`].name).toBe("Original Name");
    });

    it("relins orders, deduplicates addresses, migrates cart, and mints no loyalty bonus", async () => {
      const guestSessionId = "sess_guest_abc_999";
      const permanentUid = "usr_aarav_phone_999";
      const phone = "+91 98250 55555";

      // Seed 2 guest orders
      savedDocs["orders/ord_guest_1"] = {
        id: "ord_guest_1",
        guestSessionId,
        customerId: "guest",
        total: 450,
      };
      savedDocs["orders/ord_guest_2"] = {
        id: "ord_guest_2",
        guestSessionId,
        customerId: "guest",
        total: 299,
      };

      // Seed guest cart
      savedDocs[`carts/guest_${guestSessionId}`] = {
        items: [{ id: "b1", name: "Smash Burger", quantity: 1, price: 199 }],
      };

      // Seed permanent user with 1 existing address
      savedDocs[`users/${permanentUid}`] = {
        name: "Aarav",
        addresses: [
          { id: "addr_1", lat: 23.0131, lng: 72.5085, fullAddress: "Existing Home", isDefault: true },
        ],
      };

      const proof_1 = await proofFor(guestSessionId);
      const migrationResult = await migrateGuestAccount(
        {
          guestSessionId,
          permanentUid,
          phone,
          guestProof: proof_1,
          addresses: [
            // 1 duplicate address
            { lat: 23.0132, lng: 72.5086, fullAddress: "Existing Home Duplicate" },
            // 1 new unique address
            { lat: 23.0338, lng: 72.5262, fullAddress: "Work Office Vastrapur" },
          ],
        },
        { uid: permanentUid }
      );

      expect(migrationResult.success).toBe(true);
      expect(migrationResult.migratedOrdersCount).toBe(2);
      expect(migrationResult.migratedAddressesCount).toBe(1); // only 1 unique new address
      expect(migrationResult.cartMigrated).toBe(true);
      expect(migrationResult.welcomeBonusAwarded).toBe(false);
      expect(migrationResult.bonusCoins).toBe(0);

      // Verify orders were updated to permanentUid on BOTH ownership aliases
      // (F3, W22-R5): a stale `userId` alias would hide the order from its
      // owner's history and from ownership resolvers that prefer it.
      expect(savedDocs["orders/ord_guest_1"].customerId).toBe(permanentUid);
      expect(savedDocs["orders/ord_guest_1"].userId).toBe(permanentUid);
      expect(savedDocs["orders/ord_guest_1"].originalGuestSessionId).toBe(guestSessionId);
      expect(savedDocs["orders/ord_guest_2"].customerId).toBe(permanentUid);
      expect(savedDocs["orders/ord_guest_2"].userId).toBe(permanentUid);

      // Verify cart was moved and old guest cart purged
      expect(savedDocs[`carts/${permanentUid}`]).toBeDefined();
      expect(savedDocs[`carts/guest_${guestSessionId}`]).toBeUndefined();

      // Verify addresses merged on user profile
      const updatedUser = savedDocs[`users/${permanentUid}`];
      expect(updatedUser.addresses.length).toBe(2);
      expect(updatedUser.hasClaimedWelcomeBonus).toBe(true);

      // Loyalty is RETIRED (owner decision 2026-11-20): no bonus coins are
      // minted and no ledger row is written. The claim flag is still stamped,
      // which keeps a future re-enable exactly-once.
      expect(savedDocs[`customers/${permanentUid}`]).toBeUndefined();
      expect(
        Object.keys(savedDocs).filter((p) => p.startsWith("coin_transactions/"))
      ).toEqual([]);
      const deadWrites = batchSets.filter(
        (s: any) =>
          typeof s.ref?.path === "string" &&
          s.ref.path.startsWith("users/") &&
          s.data &&
          "grillCoins" in s.data
      );
      expect(deadWrites).toHaveLength(0);
    });

    it("relinks guest support tickets in `support_tickets` and protects identified owners", async () => {
      const guestSessionId = "sess_guest_support_ticket_1";
      const permanentUid = "usr_support_ticket_owner";
      savedDocs["support_tickets/tkt_guest_1"] = {
        id: "tkt_guest_1",
        guestSessionId,
        customerId: "guest",
        subject: "Cold burger",
      };
      savedDocs["support_tickets/tkt_protected_1"] = {
        id: "tkt_protected_1",
        guestSessionId,
        customerId: "usr_someone_else",
        subject: "Not a guest ticket",
      };
      // The retired `tickets` collection has no live writer; a stray doc there
      // must not be touched (the real collection is `support_tickets`).
      savedDocs["tickets/tkt_legacy_1"] = {
        id: "tkt_legacy_1",
        guestSessionId,
        customerId: "guest",
        subject: "Legacy stray doc",
      };

      const result = await migrateGuestAccount(
        {
          guestSessionId,
          permanentUid,
          guestProof: await proofFor(guestSessionId),
        },
        { uid: permanentUid }
      );

      expect(result.success).toBe(true);
      expect(result.migratedTicketsCount).toBe(1);
      expect(result.skippedProtectedCount).toBe(1);
      expect(savedDocs["support_tickets/tkt_guest_1"].customerId).toBe(permanentUid);
      expect(savedDocs["support_tickets/tkt_guest_1"].migratedAt).toBe("MOCK_SERVER_TIMESTAMP");
      expect(savedDocs["support_tickets/tkt_protected_1"].customerId).toBe("usr_someone_else");
      expect(savedDocs["tickets/tkt_legacy_1"].customerId).toBe("guest");
    });

    it("a FAILED relink batch never strands the welcome bonus (retry awards it in full)", async () => {
      // Finding: the ledger row used to be create()d BEFORE the batch — a
      // failed commit left a "granted" ledger row with no coins, and every
      // retry read "already claimed". The award now runs after the commit.
      const guestSessionId = "sess_guest_batchfail_1";
      const permanentUid = "usr_batchfail_1";
      savedDocs["orders/ord_batchfail_1"] = {
        id: "ord_batchfail_1",
        guestSessionId,
        customerId: "guest",
        total: 199,
      };

      const realBatch = (mockDb as any).batch;
      (mockDb as any).batch = () => {
        const b = realBatch();
        b.commit = async () => {
          throw new Error("simulated commit failure");
        };
        return b;
      };
      try {
        await expect(
          migrateGuestAccount(
            { guestSessionId, permanentUid, guestProof: await proofFor(guestSessionId) },
            { uid: permanentUid }
          )
        ).rejects.toThrow(/simulated commit failure/);
      } finally {
        (mockDb as any).batch = realBatch;
      }

      // Nothing was stranded: no ledger row, no balance, no claim flag.
      expect(
        Object.keys(savedDocs).filter((p) => p.startsWith("coin_transactions/welcome_bonus_"))
      ).toEqual([]);
      expect(savedDocs[`customers/${permanentUid}`]).toBeUndefined();
      expect(savedDocs[`users/${permanentUid}`]?.hasClaimedWelcomeBonus).toBeUndefined();

      // The test mock applies batch ops EAGERLY at update() time, so undo
      // them to simulate a commit that truly never landed on the server.
      savedDocs["orders/ord_batchfail_1"].customerId = "guest";
      delete savedDocs["orders/ord_batchfail_1"].migratedAt;

      // Retry (batch healthy again): relink + no bonus (loyalty retired).
      const retry = await migrateGuestAccount(
        { guestSessionId, permanentUid, guestProof: await proofFor(guestSessionId) },
        { uid: permanentUid }
      );
      expect(retry.success).toBe(true);
      expect(retry.migratedOrdersCount).toBe(1);
      expect(savedDocs["orders/ord_batchfail_1"].customerId).toBe(permanentUid);
      expect(savedDocs["orders/ord_batchfail_1"].userId).toBe(permanentUid);
      expect(retry.welcomeBonusAwarded).toBe(false);
      expect(retry.bonusCoins).toBe(0);
      expect(savedDocs[`customers/${permanentUid}`]).toBeUndefined();
      expect(
        Object.keys(savedDocs).filter((p) => p.startsWith("coin_transactions/"))
      ).toEqual([]);

      // A THIRD run (double-submit) grants nothing further either.
      const third = await migrateGuestAccount(
        { guestSessionId, permanentUid, guestProof: await proofFor(guestSessionId) },
        { uid: permanentUid }
      );
      expect(third.welcomeBonusAwarded).toBe(false);
      expect(third.bonusCoins).toBe(0);
      expect(savedDocs[`customers/${permanentUid}`]).toBeUndefined();
    });

    it("H1 fail-closed: cross-UID relink is BLOCKED and the Admin-SDK lookup is never an authorization", async () => {
      // The old guard looked the source UID up and allowed it when "anonymous"
      // - a possession inference the Admin SDK cannot make. There is no
      // supported source-proof mechanism, so cross-UID relink is refused
      // BEFORE the lookup and before any read/write.
      const { auth } = await import("../src/core/firebase");
      (auth.getUser as any).mockClear();
      await expect(
        migrateGuestAccount(
          {
            anonymousUid: "usr_identified_victim",
            permanentUid: "usr_attacker_999",
          },
          { uid: "usr_attacker_999" }
        )
      ).rejects.toMatchObject({
        code: "MIGRATION_SOURCE_UNOWNED",
        statusCode: 403,
      });
      expect((auth.getUser as any).mock.calls.length).toBe(0);
    });

    it("H1 fail-closed: session relink WITHOUT a proof is a typed 403 BEFORE any side effect", async () => {
      savedDocs["orders/ord_noproof_1"] = {
        id: "ord_noproof_1",
        guestSessionId: "sess_noproof_h1_12345",
        customerId: "guest",
        total: 199,
      };
      await expect(
        migrateGuestAccount(
          {
            guestSessionId: "sess_noproof_h1_12345",
            permanentUid: "usr_noproof_h1",
          },
          { uid: "usr_noproof_h1" }
        )
      ).rejects.toMatchObject({
        code: "MIGRATION_PROOF_REQUIRED",
        statusCode: 403,
      });
      // Nothing relinked, nothing minted, nothing happened.
      expect(savedDocs["orders/ord_noproof_1"].customerId).toBe("guest");
      expect(savedDocs["orders/ord_noproof_1"].migratedAt).toBeUndefined();
      expect(savedDocs["carts/guest_sess_noproof_h1_12345"]).toBeUndefined();
    });

    it("H1 fail-closed: a FORGED (recomputed-not-minted) proof is a 403 BEFORE reads/writes", async () => {
      savedDocs["orders/ord_forged_h1_1"] = {
        id: "ord_forged_h1_1",
        guestSessionId: "sess_forged_h1_12345",
        customerId: "guest",
        total: 199,
      };
      await expect(
        migrateGuestAccount(
          {
            guestSessionId: "sess_forged_h1_12345",
            permanentUid: "usr_forged_h1",
            guestProof: "0".repeat(64), // any hex-like garbage with no mint behind it
          },
          { uid: "usr_forged_h1" }
        )
      ).rejects.toMatchObject({
        code: "MIGRATION_PROOF_REQUIRED",
        statusCode: 403,
      });
      expect(savedDocs["orders/ord_forged_h1_1"].customerId).toBe("guest");
    });

    it("handles recurring customer sign-in without awarding duplicate welcome bonus", async () => {
      const guestSessionId = "sess_guest_returning_777";
      const permanentUid = "usr_returning_777";
      const phone = "+91 98250 77777";

      // Mark phone as having claimed bonus (canonical E.164, as new writes store)
      savedDocs["coin_transactions/tx_prev_bonus"] = {
        phone: "+919825077777",
        type: "welcome_bonus",
      };

      // B3-S1: phone-ledger dedup keys on the OTP-VERIFIED token phone, so
      // the caller carries it (as the route passes req.user through).
      const result = await migrateGuestAccount(
        {
          guestSessionId,
          permanentUid,
          phone,
          guestProof: await proofFor(guestSessionId),
        },
        { uid: permanentUid, phone_number: phone }
      );

      expect(result.success).toBe(true);
      expect(result.welcomeBonusAwarded).toBe(false);
      expect(result.bonusCoins).toBe(0);
    });
  });

  describe("4. B3-S1 Attack Denials (guest-relink / proof / phone / target bind)", () => {
    it("protects an order whose userId names a real account even when customerId says guest", async () => {
      // Mixed legacy aliases: customerId 'guest' but userId a real customer.
      // Reading only customerId treated this as guest-owned, and the relink
      // rewrote userId - silently removing the order from that customer's
      // history. A disagreeing identified alias is a real ownership claim.
      const guestSessionId = "sess_guest_mixed_alias_1";
      savedDocs["orders/ord_mixed_alias"] = {
        id: "ord_mixed_alias",
        guestSessionId,
        customerId: "guest",
        userId: "usr_real_customer_A",
        total: 349,
      };
      const result = await migrateGuestAccount(
        {
          guestSessionId,
          permanentUid: "usr_mixed_alias_target",
          guestProof: await proofFor(guestSessionId),
        },
        { uid: "usr_mixed_alias_target" }
      );
      expect(result.success).toBe(true);
      expect(result.migratedOrdersCount).toBe(0);
      expect(result.skippedProtectedCount).toBe(1);
      expect(savedDocs["orders/ord_mixed_alias"]).toMatchObject({
        customerId: "guest",
        userId: "usr_real_customer_A",
      });
      expect(savedDocs["orders/ord_mixed_alias"].migratedAt).toBeUndefined();
    });

    it("refuses to relink orders owned by an identified UID via a guessed session id", async () => {
      const guestSessionId = "sess_guest_attacker_guess_1";
      // Victim's real order happens to carry the guessed session stamp but is
      // owned by an identified account — the classic guest-relink hijack.
      savedDocs["orders/ord_victim_real"] = {
        id: "ord_victim_real",
        guestSessionId,
        customerId: "usr_victim_identified",
        total: 999,
      };

      // Valid proof + still-owner-protected docs: the guest-relink guard's
      // WITH-proof behavior is pinned (proof valid, but identified docs are
      // never stolen).
      const result = await migrateGuestAccount(
        {
          guestSessionId,
          permanentUid: "usr_attacker_999",
          guestProof: await proofFor(guestSessionId),
        },
        { uid: "usr_attacker_999" }
      );

      expect(result.success).toBe(true);
      expect(result.migratedOrdersCount).toBe(0);
      expect(result.skippedProtectedCount).toBe(1);
      expect(savedDocs["orders/ord_victim_real"].customerId).toBe("usr_victim_identified");
      expect(savedDocs["orders/ord_victim_real"].migratedAt).toBeUndefined();
    });

    it("rejects a tampered guest-ownership proof but accepts a valid one", async () => {
      // H1: the suite-level fixture keeps the isolated proof secret set; the
      // tamper negative and the mint+accept positive share one mechanism.
      const guestSessionId = "sess_guest_proofed_12345";
      const goodProof = await proofFor(guestSessionId);

      savedDocs["orders/ord_proofed_1"] = {
        id: "ord_proofed_1",
        guestSessionId,
        customerId: "guest",
        total: 199,
      };

      await expect(
        migrateGuestAccount(
          { guestSessionId, permanentUid: "usr_proofed_user", guestProof: `${goodProof}ff` },
          { uid: "usr_proofed_user" }
        )
      ).rejects.toMatchObject({
        code: "MIGRATION_PROOF_REQUIRED",
        statusCode: 403,
      });
      expect(savedDocs["orders/ord_proofed_1"].customerId).toBe("guest");

      const ok = await migrateGuestAccount(
        { guestSessionId, permanentUid: "usr_proofed_user", guestProof: goodProof },
        { uid: "usr_proofed_user" }
      );
      expect(ok.migratedOrdersCount).toBe(1);
      expect(savedDocs["orders/ord_proofed_1"].customerId).toBe("usr_proofed_user");
    });

    it("refuses a body phone that contradicts the OTP-verified token phone", async () => {
      await expect(
        migrateGuestAccount(
          {
            guestSessionId: "sess_guest_phone_clash_1",
            permanentUid: "usr_clash_1",
            phone: "+91 98250 11111",
            guestProof: await proofFor("sess_guest_phone_clash_1"),
          },
          { uid: "usr_clash_1", phone_number: "+91 98250 22222" }
        )
      ).rejects.toThrow(/does not match the OTP-verified number/);
    });

    it("refuses migration into another user's account (target != caller UID)", async () => {
      await expect(
        migrateGuestAccount(
          { guestSessionId: "sess_guest_cross_acct_1", permanentUid: "usr_victim_acct" },
          { uid: "usr_attacker_acct" }
        )
      ).rejects.toThrow(/does not match the authenticated caller/);
    });

    it("refuses a caller-less migration unless the internal path is explicitly flagged", async () => {
      const input = { permanentUid: "usr_guard_1" };

      await expect(migrateGuestAccount(input)).rejects.toMatchObject({
        code: "MIGRATION_CALLER_UNVERIFIED",
        statusCode: 403,
      });
      await expect(
        migrateGuestAccount(input, undefined, { internal: true })
      ).resolves.toMatchObject({ success: true, permanentUid: "usr_guard_1" });
    });

    it("refuses guessable/short guest session ids outright", async () => {
      await expect(
        migrateGuestAccount(
          { guestSessionId: "abc", permanentUid: "usr_short_1" },
          { uid: "usr_short_1" }
        )
      ).rejects.toThrow(/not a valid unguessable token/);
    });

    it("mints no bonus for an unverified phone, and never writes the unverified number", async () => {
      // CHANGED FOR THE LOYALTY RETIREMENT (owner decision 2026-11-20): the
      // UID-keyed fallback used to prove no phone ledger was burned for an
      // unverified number. Nothing is minted now, so the assertion that matters
      // is that the unverified body phone still never lands on the profile.
      const { normalizePhoneIN } = await import("../src/modules/auth/guestMigration");
      expect(normalizePhoneIN("+91 98250 33333")).toBe("+919825033333");
      const result = await migrateGuestAccount(
        {
          guestSessionId: "sess_guest_unverified_ph_1",
          permanentUid: "usr_unverified_ph_1",
          phone: "+91 98250 33333", // unverified body phone: ignored
          guestProof: await proofFor("sess_guest_unverified_ph_1"),
        },
        { uid: "usr_unverified_ph_1" }
      );
      expect(result.welcomeBonusAwarded).toBe(false);
      expect(result.bonusCoins).toBe(0);
      expect(
        Object.keys(savedDocs).filter((p) => p.startsWith("coin_transactions/"))
      ).toEqual([]);
      // …and the unverified number is NOT written to the profile either.
      expect(savedDocs["users/usr_unverified_ph_1"].phone).toBeUndefined();
    });
  });

  describe("5. F3 (W21-R5): only a verified caller email is persisted", () => {
    const permanentUid = "usr_email_identity_1";

    it("drops a body email that does not match the verified caller email", async () => {
      // users/{uid}.email is a KNOWN identity email for account erasure:
      // persisting a caller-asserted address would let it steer redaction onto
      // another account's audit rows.
      await migrateGuestAccount(
        { permanentUid, email: "victim@example.com" },
        { uid: permanentUid, email: "caller@example.com" }
      );
      expect(savedDocs[`users/${permanentUid}`].email).toBeUndefined();
    });

    it("persists the verified caller email when the body matches (case-insensitive)", async () => {
      await migrateGuestAccount(
        { permanentUid, email: "Caller@Example.com" },
        { uid: permanentUid, email: "caller@example.com" }
      );
      expect(savedDocs[`users/${permanentUid}`].email).toBe("caller@example.com");
    });

    it("drops the email when the caller has no verified email", async () => {
      await migrateGuestAccount({ permanentUid, email: "victim@example.com" }, { uid: permanentUid });
      expect(savedDocs[`users/${permanentUid}`].email).toBeUndefined();
    });

    it("drops even a matching email when the token marks it unverified", async () => {
      await migrateGuestAccount(
        { permanentUid, email: "caller@example.com" },
        { uid: permanentUid, email: "caller@example.com", email_verified: false }
      );
      expect(savedDocs[`users/${permanentUid}`].email).toBeUndefined();
    });

    it("a forged profile email never becomes the erasure known-email identity", async () => {
      const { readDeletedAccountContext, auditLogAnonymisationPatch } = await import(
        "../src/modules/auth/accountAnonymisation"
      );
      const victimEmail = "victim@example.com";
      savedDocs["admin_audit_logs/audit_victim"] = {
        action: "staff.action",
        actorUid: "usr_victim",
        actorEmail: victimEmail,
        metadata: { actorEmail: victimEmail },
      };

      await migrateGuestAccount(
        { permanentUid, email: victimEmail },
        { uid: permanentUid, email: "attacker@example.com" }
      );

      const context = await readDeletedAccountContext(permanentUid);
      expect(context.identifiers.email).toBeNull();
      // With no known email for the deleted account, another user's audit row
      // is not "about" it and stays untouched.
      expect(
        auditLogAnonymisationPatch(
          savedDocs["admin_audit_logs/audit_victim"],
          permanentUid,
          context.identifiers
        )
      ).toEqual({});
    });
  });
});
