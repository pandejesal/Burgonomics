import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

const { verifyToken, verifyIdToken, createWalkIn, staffState } = vi.hoisted(() => ({
  verifyToken: vi.fn(),
  verifyIdToken: vi.fn(),
  createWalkIn: vi.fn(),
  // Registry/user rows behind the real `requireRole`. A stale token's claims
  // never decide admission; these authoritative docs do.
  staffState: {
    role: "branch_staff" as string,
    branchIds: ["branch-test-1"] as string[],
    registryActive: true,
    userActive: true,
  },
}));

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
    delete: () => "MOCK_DELETE",
  };
  const firestoreFn: any = vi.fn(() => ({
    collection: vi.fn((name: string) => ({
      doc: vi.fn((id: string) => ({
        get: async () => {
          if (name === "admins" && id === "staff-uid-123") {
            return {
              exists: true,
              data: () => ({
                role: staffState.role,
                branchIds: staffState.branchIds,
                active: staffState.registryActive,
              }),
            };
          }
          if (name === "users" && id === "staff-uid-123") {
            return { exists: true, data: () => ({ active: staffState.userActive }) };
          }
          return { exists: false, data: () => undefined };
        },
        set: async () => undefined,
      })),
      where: vi.fn(() => ({ limit: vi.fn(() => ({ get: async () => ({ empty: true, docs: [] }) })) })),
      get: async () => ({ empty: true, docs: [] }),
    })),
    runTransaction: async (fn: any) => fn({ get: async () => ({ exists: false }), set: () => undefined }),
  }));
  firestoreFn.FieldValue = FieldValue;
  const authFn: any = vi.fn(() => ({ verifyIdToken, getUser: vi.fn() }));
  const appCheckFn: any = vi.fn(() => ({ verifyToken }));

  return {
    default: {
      firestore: firestoreFn,
      auth: authFn,
      messaging: vi.fn(() => ({ send: vi.fn() })),
      appCheck: appCheckFn,
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
      credential: { cert: vi.fn() },
    },
    firestore: firestoreFn,
    auth: authFn,
    messaging: vi.fn(() => ({ send: vi.fn() })),
    appCheck: appCheckFn,
    initializeApp: vi.fn(),
    apps: [{ name: "mock" }],
    credential: { cert: vi.fn() },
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

vi.mock("../src/modules/orders/createWalkIn", async () => {
  const actual = await vi.importActual<typeof import("../src/modules/orders/createWalkIn")>(
    "../src/modules/orders/createWalkIn"
  );
  return {
    ...actual,
    createWalkIn,
  };
});

import { app } from "../src/index";
import { config } from "../src/config/env";

let server: Server;
let baseUrl: string;
let previousDeployEnv: string | undefined;
let previousEnforcement: boolean;

beforeAll(async () => {
  // Match the existing real-app route harness: no live production credentials
  // are needed. App Check itself remains the REAL middleware with enforcement
  // explicitly on; its SDK verification is the external boundary stubbed above.
  previousDeployEnv = process.env.BURGONOMICS_ENV;
  previousEnforcement = config.appCheck.enforcement;
  process.env.BURGONOMICS_ENV = "dev";
  config.appCheck.enforcement = true;
  server = app.listen(0);
  await new Promise<void>((resolve, reject) => {
    server.once("listening", () => resolve());
    server.once("error", reject);
  });
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  config.appCheck.enforcement = previousEnforcement;
  if (previousDeployEnv === undefined) delete process.env.BURGONOMICS_ENV;
  else process.env.BURGONOMICS_ENV = previousDeployEnv;
});

beforeEach(() => {
  verifyToken.mockReset();
  verifyIdToken.mockReset();
  createWalkIn.mockReset();
  staffState.role = "branch_staff";
  staffState.branchIds = ["branch-test-1"];
  staffState.registryActive = true;
  staffState.userActive = true;
});

const samplePayload = {
  requestId: "req-appcheck-test-1",
  branchId: "branch-test-1",
  orderType: "takeaway",
  tender: "cash",
  items: [{ productId: "prod-1", quantity: 1 }],
  expectedTotalPaise: 15000,
};

function postCreateWalkIn(
  headers: Record<string, string>,
  body: any = samplePayload
) {
  return fetch(`${baseUrl}/orders/createWalkIn`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

describe("POST /orders/createWalkIn AppCheck enforcement & middleware composition", () => {
  it("CONTROL: an existing protected route rejects missing AppCheck in the same real app", async () => {
    const res = await fetch(`${baseUrl}/orders/bumpStatus`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer valid-auth-token" },
      body: "{}",
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Forbidden: missing App Check token" });
    expect(verifyIdToken).not.toHaveBeenCalled();
    expect(createWalkIn).not.toHaveBeenCalled();
  });

  it("missing AppCheck token under enforcement=true returns 403 before creation", async () => {
    const res = await postCreateWalkIn({
      Authorization: "Bearer valid-auth-token",
    });
    expect(res.status).toBe(403);
    const json = await res.json();
    expect(json).toEqual({ error: "Forbidden: missing App Check token" });
    expect(verifyToken).not.toHaveBeenCalled();
    expect(verifyIdToken).not.toHaveBeenCalled();
    expect(createWalkIn).not.toHaveBeenCalled();
  });

  it("invalid AppCheck token under enforcement=true returns 403 before creation", async () => {
    verifyToken.mockRejectedValueOnce(new Error("invalid app check token"));
    const res = await postCreateWalkIn({
      "x-firebase-appcheck": "invalid-token",
      Authorization: "Bearer valid-auth-token",
    });
    expect(res.status).toBe(403);
    const json = await res.json();
    expect(json).toEqual({ error: "Forbidden: invalid App Check token" });
    expect(verifyToken).toHaveBeenCalledWith("invalid-token");
    expect(verifyIdToken).not.toHaveBeenCalled();
    expect(createWalkIn).not.toHaveBeenCalled();
  });

  it("verified AppCheck token with missing/invalid auth returns 401 without entering service", async () => {
    verifyToken.mockResolvedValueOnce({ appId: "valid-app" });
    // NOT `mockRejectedValueOnce`: the token is verified twice by design — once
    // early to key the rate-limit bucket on the uid (src/index.ts
    // `resolveRateLimitIdentity`), once authoritatively by `requireAuth`. A
    // one-shot rejection would be consumed by the early call. Assertions below
    // are unchanged, including the revocation-checking call.
    verifyIdToken.mockRejectedValue(new Error("token revoked"));

    const res = await postCreateWalkIn({
      "x-firebase-appcheck": "valid-appcheck-token",
      Authorization: "Bearer revoked-token",
    });
    expect(res.status).toBe(401);
    expect(verifyToken).toHaveBeenCalledWith("valid-appcheck-token");
    expect(verifyIdToken).toHaveBeenCalledWith("revoked-token", true);
    expect(createWalkIn).not.toHaveBeenCalled();
  });

  it("verified AppCheck token with missing auth header returns 401 without entering service", async () => {
    verifyToken.mockResolvedValueOnce({ appId: "valid-app" });

    const res = await postCreateWalkIn({
      "x-firebase-appcheck": "valid-appcheck-token",
    });
    expect(res.status).toBe(401);
    expect(verifyToken).toHaveBeenCalledWith("valid-appcheck-token");
    expect(verifyIdToken).not.toHaveBeenCalled();
    expect(createWalkIn).not.toHaveBeenCalled();
  });

  it("verified AppCheck and auth still reject injected pricing through the real body schema", async () => {
    verifyToken.mockResolvedValueOnce({ appId: "valid-app" });
    // `mockResolvedValue`, not `...Once`: the token is verified twice (early
    // rate-limit identity + authoritative requireAuth). See the note in the
    // invalid-auth case below.
    verifyIdToken.mockResolvedValue({ uid: "staff-uid-123" });
    const res = await postCreateWalkIn({
      "x-firebase-appcheck": "valid-appcheck-token",
      Authorization: "Bearer valid-auth-token",
    }, { ...samplePayload, total: 1 });
    expect(res.status).toBe(400);
    expect(verifyToken).toHaveBeenCalledWith("valid-appcheck-token");
    expect(verifyIdToken).toHaveBeenCalledWith("valid-auth-token", true);
    expect(createWalkIn).not.toHaveBeenCalled();
  });

  it("verified AppCheck token + valid auth reaches service and returns 201 receipt", async () => {
    verifyToken.mockResolvedValueOnce({ appId: "valid-app" });
    verifyIdToken.mockResolvedValue({ uid: "staff-uid-123" });
    createWalkIn.mockResolvedValueOnce({
      orderId: "order-123",
      replayed: false,
      status: { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false },
      paymentStatus: "pending",
      totals: { grandTotal: 150 },
      settlementAvailable: false,
    });

    const res = await postCreateWalkIn({
      "x-firebase-appcheck": "valid-appcheck-token",
      Authorization: "Bearer valid-auth-token",
    });
    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json).toMatchObject({ orderId: "order-123", replayed: false });
    expect(verifyToken).toHaveBeenCalledWith("valid-appcheck-token");
    expect(verifyIdToken).toHaveBeenCalledWith("valid-auth-token", true);
    expect(createWalkIn).toHaveBeenCalledWith("staff-uid-123", expect.objectContaining(samplePayload));
  });

  it("a stale STAFF token whose registry row is a customer gets 403 before the service", async () => {
    verifyToken.mockResolvedValueOnce({ appId: "valid-app" });
    verifyIdToken.mockResolvedValue({
      uid: "staff-uid-123",
      role: "branch_staff",
      isStaff: true,
    });
    staffState.role = "customer";

    const res = await postCreateWalkIn({
      "x-firebase-appcheck": "valid-appcheck-token",
      Authorization: "Bearer stale-staff-token",
    });

    expect(res.status).toBe(403);
    expect(createWalkIn).not.toHaveBeenCalled();
  });

  it("a suspended staff account gets 403 even with a live token", async () => {
    verifyToken.mockResolvedValueOnce({ appId: "valid-app" });
    verifyIdToken.mockResolvedValue({ uid: "staff-uid-123", role: "branch_staff" });
    staffState.userActive = false;

    const res = await postCreateWalkIn({
      "x-firebase-appcheck": "valid-appcheck-token",
      Authorization: "Bearer suspended-staff-token",
    });

    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("ACCOUNT_SUSPENDED");
    expect(createWalkIn).not.toHaveBeenCalled();
  });
});
