import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * Franchise bank details — HTTP-level proof for the brand-only storage lane.
 *
 * The REAL Express app from src/index.ts is used (real auth middleware, role
 * gate, zod validation and rate limiter); only the Firestore/Auth boundaries
 * are doubled. No payout, fund-account or RazorpayX code is involved.
 *
 *   - brand can store and read (masked only);
 *   - branch staff and customers are refused, including reads of another outlet;
 *   - invalid IFSC / account number / empty beneficiary name never write;
 *   - an unknown branch is refused on both routes;
 *   - the audit row and the HTTP response never carry the full account number.
 */
vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  process.env.APP_CHECK_ENFORCEMENT = "";
  process.env.ALLOW_LEGACY_CLAIM_ADMIN = "";
});

const h = vi.hoisted(() => {
  const docs: Record<string, any> = {};
  const auditRows: any[] = [];

  const applyPatch = (path: string, data: any, merge: boolean) => {
    const next = merge && docs[path] ? { ...docs[path] } : {};
    for (const [key, value] of Object.entries(data)) {
      if (value === "MOCK_DELETE") delete next[key];
      else next[key] = value;
    }
    docs[path] = next;
  };

  const makeDoc = (collectionName: string, docId: string): any => {
    const path = `${collectionName}/${docId}`;
    return {
      id: docId,
      path,
      async get() {
        return { id: docId, exists: docs[path] !== undefined, data: () => docs[path] };
      },
      async set(data: any, options?: any) {
        applyPatch(path, data, options?.merge === true);
      },
      async update(data: any) {
        if (docs[path] === undefined) throw new Error(`No document to update: ${path}`);
        applyPatch(path, data, true);
      },
      async delete() {
        delete docs[path];
      },
    };
  };

  const collection = (name: string): any => ({
    doc: (id: string) => makeDoc(name, id),
    add: async (data: any) => {
      if (name === "admin_audit_logs") auditRows.push(data);
      return { id: `auto_${auditRows.length + 1}` };
    },
    where: () => ({ limit: () => ({ get: async () => ({ docs: [], empty: true }) }) }),
    get: async () => ({ docs: [], empty: true }),
  });

  const db: any = {
    collection,
    async runTransaction(fn: any) {
      return fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
        update: (ref: any, data: any) => ref.update(data),
      });
    },
  };

  return { docs, auditRows, db, verifyIdToken: vi.fn(), deleteUser: vi.fn() };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    delete: () => "MOCK_DELETE",
    increment: (n: number) => n,
    arrayUnion: (v: unknown) => v,
    arrayRemove: (...v: unknown[]) => v,
  };
  const firestoreFn: any = vi.fn(() => h.db);
  firestoreFn.FieldValue = FieldValue;
  const authFn: any = vi.fn(() => ({
    verifyIdToken: h.verifyIdToken,
    deleteUser: h.deleteUser,
    getUser: vi.fn(),
    setCustomUserClaims: vi.fn(),
    revokeRefreshTokens: vi.fn(),
  }));
  return {
    default: {
      firestore: firestoreFn,
      auth: authFn,
      messaging: vi.fn(() => ({ send: vi.fn() })),
      appCheck: vi.fn(() => ({ verifyToken: vi.fn() })),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
      credential: { cert: vi.fn() },
    },
    firestore: firestoreFn,
    auth: authFn,
    messaging: vi.fn(() => ({ send: vi.fn() })),
    appCheck: vi.fn(() => ({ verifyToken: vi.fn() })),
    initializeApp: vi.fn(),
    apps: [{ name: "mock" }],
    credential: { cert: vi.fn() },
  };
});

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

import { app } from "../src/index";

const BRAND = "uid_bank_brand";
const STAFF = "uid_bank_staff";
const CUSTOMER = "uid_bank_customer";
const ACCOUNT = "1234567890123456";
const VALID = {
  branchId: "branch_one",
  beneficiaryName: "Franchisee One",
  accountNumber: ACCOUNT,
  ifsc: "hdfc0001234",
};

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server.once("listening", () => resolve());
    server.once("error", reject);
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  for (const key of Object.keys(h.docs)) delete h.docs[key];
  h.auditRows.length = 0;
  h.verifyIdToken.mockReset();

  h.docs["users/" + BRAND] = { active: true };
  h.docs["admins/" + BRAND] = { role: "brand_owner" };
  h.docs["users/" + STAFF] = { active: true };
  h.docs["admins/" + STAFF] = { role: "branch_staff", branchId: "branch_one" };
  // A customer deliberately has NO admins row.
  h.docs["users/" + CUSTOMER] = { active: true };
  h.docs["branches/branch_one"] = { name: "Surat", active: true };
  h.docs["branches/branch_two"] = { name: "Ahmedabad", active: true };
});

function signIn(uid: string) {
  h.verifyIdToken.mockResolvedValue({ uid, auth_time: Math.floor(Date.now() / 1000) });
}

function postBank(body: unknown, uid = BRAND) {
  signIn(uid);
  return fetch(`${baseUrl}/branches/bankDetails`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer test-token" },
    body: JSON.stringify(body),
  });
}

function getBank(branchId: string, uid = BRAND) {
  signIn(uid);
  return fetch(`${baseUrl}/branches/bankDetails?branchId=${encodeURIComponent(branchId)}`, {
    headers: { authorization: "Bearer test-token" },
  });
}

describe("brand-only store and masked read", () => {
  it("stores on branch_secrets, stamps the actor and returns ONLY the last four digits", async () => {
    const res = await postBank(VALID);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      branchId: "branch_one",
      beneficiaryName: "Franchisee One",
      ifsc: "HDFC0001234",
      accountNumberMasked: "****3456",
    });
    expect(JSON.stringify(body)).not.toContain(ACCOUNT);

    const stored = h.docs["branch_secrets/branch_one"];
    expect(stored).toMatchObject({
      beneficiaryName: "Franchisee One",
      accountNumber: ACCOUNT,
      ifsc: "HDFC0001234",
      bankUpdatedByUid: BRAND,
      bankUpdatedAt: "MOCK_TIMESTAMP",
    });
    // No part of the bank identity may land on the staff-readable branch.
    expect(h.docs["branches/branch_one"].accountNumber).toBeUndefined();
    expect(h.docs["branches/branch_one"].beneficiaryName).toBeUndefined();
  });

  it("clears a stale fund-account binding when the bank details change", async () => {
    h.docs["branch_secrets/branch_one"] = { fundAccountId: "fa_old", petpoojaStoreId: "PP_1" };
    await postBank(VALID);
    expect(h.docs["branch_secrets/branch_one"].fundAccountId).toBeUndefined();
    expect(h.docs["branch_secrets/branch_one"].petpoojaStoreId).toBe("PP_1");
  });

  it("reads back a masked view with no full account number anywhere in the response", async () => {
    await postBank(VALID);
    const res = await getBank("branch_one");
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("****3456");
    expect(text).not.toContain(ACCOUNT);
    const body = JSON.parse(text);
    expect(body.beneficiaryName).toBe("Franchisee One");
    expect(body.ifsc).toBe("HDFC0001234");
    expect(body.fundAccountId).toBeUndefined();
  });

  it("includes fundAccountId in the read only when one is present", async () => {
    await postBank(VALID);
    h.docs["branch_secrets/branch_one"].fundAccountId = "fa_1";
    const body = await (await getBank("branch_one")).json();
    expect(body.fundAccountId).toBe("fa_1");
  });

  it("records an audit row with the mask but NEVER the account number", async () => {
    await postBank(VALID);
    expect(h.auditRows).toHaveLength(1);
    const row = h.auditRows[0];
    expect(row).toMatchObject({
      action: "branch_bank_details_updated",
      actorUid: BRAND,
      targetType: "branch_secrets",
      targetId: "branch_one",
    });
    expect(JSON.stringify(row)).not.toContain(ACCOUNT);
    expect(row.metadata.accountNumberMasked).toBe("****3456");
  });
});

describe("role gate", () => {
  it("refuses a branch staff member on both write and read", async () => {
    expect((await postBank(VALID, STAFF)).status).toBe(403);
    expect((await getBank("branch_one", STAFF)).status).toBe(403);
    expect(h.docs["branch_secrets/branch_one"]).toBeUndefined();
  });

  it("refuses a customer on both write and read", async () => {
    expect((await postBank(VALID, CUSTOMER)).status).toBe(403);
    expect((await getBank("branch_one", CUSTOMER)).status).toBe(403);
    expect(h.docs["branch_secrets/branch_one"]).toBeUndefined();
  });

  it("refuses a non-brand caller reading another branch", async () => {
    expect((await getBank("branch_two", STAFF)).status).toBe(403);
  });

  it("admits a developer (the other brand role)", async () => {
    h.docs["users/dev"] = { active: true };
    h.docs["admins/dev"] = { role: "developer" };
    expect((await postBank(VALID, "dev")).status).toBe(200);
  });
});

describe("boundary validation and branch existence", () => {
  it("rejects a malformed IFSC before any write", async () => {
    expect((await postBank({ ...VALID, ifsc: "BADIFSC" })).status).toBe(400);
    expect(h.docs["branch_secrets/branch_one"]).toBeUndefined();
  });

  it("rejects non-digit, too-short and too-long account numbers", async () => {
    for (const accountNumber of ["12AB345678901", "12345", "123456789012345678901"]) {
      expect((await postBank({ ...VALID, accountNumber })).status).toBe(400);
    }
    expect(h.docs["branch_secrets/branch_one"]).toBeUndefined();
  });

  it("rejects an empty/whitespace beneficiary name", async () => {
    expect((await postBank({ ...VALID, beneficiaryName: "   " })).status).toBe(400);
    expect((await postBank({ ...VALID, beneficiaryName: "" })).status).toBe(400);
    expect(h.docs["branch_secrets/branch_one"]).toBeUndefined();
  });

  it("refuses an unknown branch on both routes", async () => {
    expect((await postBank({ ...VALID, branchId: "ghost" })).status).toBe(404);
    expect((await getBank("ghost")).status).toBe(404);
    expect(h.docs["branch_secrets/ghost"]).toBeUndefined();
    expect(h.auditRows).toHaveLength(0);
  });

  it("rejects a missing branchId query", async () => {
    signIn(BRAND);
    const res = await fetch(`${baseUrl}/branches/bankDetails`, {
      headers: { authorization: "Bearer test-token" },
    });
    expect(res.status).toBe(400);
  });
});
