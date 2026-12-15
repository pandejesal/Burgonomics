import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * POS-MANAGED STOCK (Petpooja instruction, 2026-12).
 *
 * The vendor's integration consumes OUR stock webhook and item on/off toggles
 * happen at the POS, so we must not call update_item_stock. Pinned here:
 *
 *   1. `pushItemStockToPetpooja` in the default (vendor-managed) mode returns
 *      the distinct `pos-managed` outcome with ZERO provider fetches, no
 *      stockPushClaim write and no failure snapshot;
 *   2. `POST /petpooja/pushStock` answers 200
 *      `{success:true, posManaged:true, message}` instead of the generic
 *      success/failure body;
 *   3. explicitly enabling the push keeps the old contract: a vendor
 *      acknowledgement is `{success:true}` and a genuine failure stays 502.
 */
vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  process.env.APP_CHECK_ENFORCEMENT = "";
  process.env.ALLOW_LEGACY_CLAIM_ADMIN = "";
});

const h = vi.hoisted(() => {
  const docs: Record<string, any> = {};
  const snapshots: any[] = [];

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
        return {
          id: docId,
          exists: docs[path] !== undefined,
          data: () => (docs[path] === undefined ? undefined : { ...docs[path] }),
          updateTime: undefined,
        };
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

  return { docs, snapshots, db, verifyIdToken: vi.fn() };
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
  const authFn: any = vi.fn(() => ({ verifyIdToken: h.verifyIdToken }));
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
vi.mock("../src/core/errors", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    captureErrorSnapshot: vi.fn(async (snapshot: any) => {
      h.snapshots.push(snapshot);
      return "err_test";
    }),
  };
});

import { app } from "../src/index";
import { config } from "../src/config/env";
import {
  pushItemStockToPetpooja,
  STOCK_PUSH_POS_MANAGED,
} from "../src/modules/petpooja/item86ingSync";

const BRANCH = "branch_pos_managed";
const UID = "uid_pos_managed_brand";

let server: Server;
let baseUrl: string;
let fetchMock: ReturnType<typeof vi.fn>;
/** Captured before any stub: the suite's own Express requests use this. */
const realFetch = globalThis.fetch;
let nextVendorAck: "success" | "failure";

/** Vendor calls only: the suite's own Express requests go through realFetch. */
const vendorCalls = () =>
  fetchMock.mock.calls.filter(
    (call: any[]) => !String(call[0]).startsWith("http://127.0.0.1:"),
  );

beforeAll(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server.once("listening", () => resolve());
    server.once("error", reject);
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  for (const key of Object.keys(h.docs)) delete h.docs[key];
  h.snapshots.length = 0;
  h.verifyIdToken.mockReset();
  h.verifyIdToken.mockResolvedValue({
    uid: UID,
    auth_time: Math.floor(Date.now() / 1000),
  });

  h.docs[`users/${UID}`] = { active: true };
  h.docs[`admins/${UID}`] = { role: "brand_owner" };
  h.docs[`branch_secrets/${BRANCH}`] = { petpoojaStoreId: "res_pos_managed" };
  h.docs[`products/prod_${BRANCH}_101`] = {
    id: `prod_${BRANCH}_101`,
    branchId: BRANCH,
    petpoojaItemId: "101",
    name: "Vendor Burger",
    inStock: true,
    isAvailable: true,
    available: true,
    stockVersion: 3,
  };

  config.petpooja.stockPushEnabled = false;
  config.mock.petpoojaPos = false;
  // The stock URL is optional now; the enabled-path cases still pin it.
  config.petpooja.menuUrl = "https://pos.example.test/V1/menu";
  config.petpooja.orderUrl = "https://pos.example.test/V1/order";
  config.petpooja.stockUrl = "https://pos.example.test/V1/stock";
  config.petpooja.cancelUrl = "https://pos.example.test/V1/cancel";

  nextVendorAck = "success";
  fetchMock = vi.fn(async (url: any, init?: any) => {
    if (String(url).startsWith("http://127.0.0.1:")) {
      return realFetch(url, init);
    }
    if (nextVendorAck === "failure") {
      throw new Error("vendor unreachable");
    }
    return new Response(JSON.stringify({ success: "1" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
});

function postPush(inStock = false) {
  return fetch(`${baseUrl}/petpooja/pushStock`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer staff-token",
    },
    body: JSON.stringify({ branchId: BRANCH, itemId: "101", inStock }),
  });
}

describe("vendor-managed stock (default)", () => {
  it("pushItemStockToPetpooja returns pos-managed with no fetch, claim or failure snapshot", async () => {
    const before = { ...h.docs[`products/prod_${BRANCH}_101`] };

    const result = await pushItemStockToPetpooja(BRANCH, "101", false);

    expect(result).toBe(STOCK_PUSH_POS_MANAGED);
    expect(vendorCalls()).toHaveLength(0);
    // No claim, no local stamp: the ordinary local 86 write is the app's job.
    expect(h.docs[`products/prod_${BRANCH}_101`]).toEqual(before);
    expect(h.snapshots).toHaveLength(0);
  });

  it("the route answers posManaged:true with the vendor-managed message", async () => {
    const res = await postPush(false);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      success: true,
      posManaged: true,
      message:
        "Item availability is managed on the Petpooja POS. This change applies to online ordering only.",
    });
    expect(vendorCalls()).toHaveLength(0);
    expect(h.snapshots).toHaveLength(0);
  });
});

describe("explicitly enabled stock push", () => {
  beforeEach(() => {
    config.petpooja.stockPushEnabled = true;
  });

  it("still pushes to the vendor and answers the generic success", async () => {
    const res = await postPush(true);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(vendorCalls()).toHaveLength(1);
  });

  it("keeps 502 for a genuine enabled-mode failure", async () => {
    nextVendorAck = "failure";

    const res = await postPush(false);

    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(String(body.error)).toMatch(/not synced/i);
    expect(vendorCalls()).toHaveLength(1);
  });
});
