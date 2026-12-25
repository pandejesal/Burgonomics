import { describe, it, expect, vi, beforeEach } from "vitest";

// Loop 50/120: account erasure must delete the caller's own Auth user and
// refuse without one — the DPDP right must actually work.

const deleted: string[] = [];

vi.mock("firebase-admin", () => {
  const firestoreFn: any = vi.fn(() => ({}));
  firestoreFn.FieldValue = {
    serverTimestamp: () => "MOCK_SERVER_TIMESTAMP",
  };
  return {
    default: {
      firestore: firestoreFn,
      auth: vi.fn(() => ({
        deleteUser: vi.fn(async (uid: string) => {
          deleted.push(uid);
        }),
        revokeRefreshTokens: vi.fn(async () => {}),
      })),
      messaging: vi.fn(() => ({})),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore: firestoreFn,
    auth: vi.fn(() => ({
      deleteUser: vi.fn(async (uid: string) => {
        deleted.push(uid);
      }),
    })),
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

import { deleteUserAccount, isLiveOrderForErasure, isRecentAuthentication } from "../src/modules/auth/accountDeletion";

describe("deleteUserAccount", () => {
  beforeEach(() => {
    deleted.length = 0;
  });

  it("deletes the caller's own Auth user after a RECENT sign-in", async () => {
    deleted.length = 0;
    const res = await deleteUserAccount("user_1", Math.floor(Date.now() / 1000));
    expect(res).toMatchObject({ success: true, uid: "user_1" });
    expect(deleted).toContain("user_1");
  });

  it("refuses without an authenticated uid", async () => {
    await expect(deleteUserAccount("", Math.floor(Date.now() / 1000))).rejects.toMatchObject({
      statusCode: 401,
    });
    expect(deleted).toEqual([]);
  });

  // LOW (audit): requireAuth accepts any live token, so a stolen one could
  // irreversibly delete the account. Deletion now needs a RECENT auth_time.
  it("refuses a STALE auth_time with 401 REAUTH_REQUIRED and deletes nothing", async () => {
    const sixMinutesAgo = Math.floor(Date.now() / 1000) - 6 * 60;

    await expect(deleteUserAccount("user_1", sixMinutesAgo)).rejects.toMatchObject({
      statusCode: 401,
      code: "REAUTH_REQUIRED",
    });
    expect(deleted).toEqual([]);
  });

  it("refuses a missing or malformed auth_time (fail closed)", async () => {
    for (const authTime of [undefined, null, "now", NaN, Infinity]) {
      await expect(deleteUserAccount("user_1", authTime)).rejects.toMatchObject({
        statusCode: 401,
        code: "REAUTH_REQUIRED",
      });
    }
    expect(deleted).toEqual([]);
  });

  it("refuses a FUTURE auth_time (clock-inconsistent claim)", async () => {
    const twoMinutesAhead = Math.floor(Date.now() / 1000) + 120;
    await expect(deleteUserAccount("user_1", twoMinutesAhead)).rejects.toMatchObject({
      statusCode: 401,
      code: "REAUTH_REQUIRED",
    });
    expect(deleted).toEqual([]);
  });
});

describe("isLiveOrderForErasure", () => {
  it("defers the PII scrub while the order still needs the customer", () => {
    for (const status of ["PLACED", "pending", "confirmed", "preparing", "ready_for_pickup", "out_for_delivery", { code: "dispatched" }]) {
      expect(isLiveOrderForErasure({ status })).toBe(true);
    }
  });

  it("scrubs a closed order and a legacy document with no status", () => {
    for (const status of ["DELIVERED", "completed", "CANCELLED", "refunded", "FAILED", "", undefined]) {
      expect(isLiveOrderForErasure(status ? { status } : {})).toBe(false);
    }
  });
});

describe("isRecentAuthentication", () => {
  const now = 1_800_000_000_000; // fixed instant, seconds vs ms made explicit

  it("accepts an auth_time inside the five-minute window", () => {
    expect(isRecentAuthentication(now / 1000, now)).toBe(true);
    expect(isRecentAuthentication(now / 1000 - 300, now)).toBe(true);
  });

  it("rejects anything older than five minutes or in the future", () => {
    expect(isRecentAuthentication(now / 1000 - 301, now)).toBe(false);
    expect(isRecentAuthentication(now / 1000 + 1, now)).toBe(false);
    expect(isRecentAuthentication(undefined, now)).toBe(false);
  });
});
