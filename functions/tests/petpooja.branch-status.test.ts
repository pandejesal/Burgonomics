import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * Degraded sync/status truthfulness (#9): a COMPLETED sync-log row whose
 * adjacent fields say the catalogue is not orderable (or the prune was
 * refused) must NOT read as a plain success, a failed Firestore read must
 * never masquerade as `linked: false` / "never synced", and a stale
 * success must be visibly stale. Legacy rows without the readiness fields
 * map exactly as before.
 */
vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  process.env.APP_CHECK_ENFORCEMENT = "";
  process.env.ALLOW_LEGACY_CLAIM_ADMIN = "";
});

const h = vi.hoisted(() => {
  const docs: Record<string, any> = {};
  const failDocGet = new Set<string>();
  const failQuery = new Set<string>();

  const makeDoc = (collectionName: string, docId: string): any => {
    const path = `${collectionName}/${docId}`;
    return {
      id: docId,
      path,
      async get() {
        if (failDocGet.has(collectionName)) {
          throw new Error(`firestore unavailable: ${collectionName}`);
        }
        return {
          id: docId,
          exists: docs[path] !== undefined,
          data: () => (docs[path] === undefined ? undefined : { ...docs[path] }),
          updateTime: undefined,
        };
      },
      async set(data: any, options?: any) {
        docs[path] =
          options?.merge === true && docs[path] ? { ...docs[path], ...data } : { ...data };
      },
      async update(data: any) {
        docs[path] = { ...(docs[path] || {}), ...data };
      },
      async delete() {
        delete docs[path];
      },
    };
  };

  const makeQuery = (collectionName: string, filters: Array<[string, string, any]> = []): any => {
    const q: any = {
      where: (f: string, op: string, v: any) => {
        filters.push([f, op, v]);
        return q;
      },
      orderBy: () => q,
      limit: () => q,
      get: async () => {
        if (failQuery.has(collectionName)) {
          throw new Error(`firestore unavailable: ${collectionName}`);
        }
        const rows = Object.keys(docs)
          .filter((p) => p.startsWith(`${collectionName}/`))
          .filter((p) =>
            filters.every(([f, op, v]) => (op === "==" ? docs[p]?.[f] === v : false))
          )
          .map((p) => ({
            id: p.slice(collectionName.length + 1),
            exists: true,
            data: () => ({ ...docs[p] }),
          }));
        return { docs: rows, empty: rows.length === 0 };
      },
    };
    return q;
  };

  const collection = (name: string): any => ({
    doc: (id: string) => makeDoc(name, id),
    where: (f: string, op: string, v: any) => makeQuery(name).where(f, op, v),
    get: async () => makeQuery(name).get(),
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

  return { docs, failDocGet, failQuery, db, verifyIdToken: vi.fn() };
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

import { app } from "../src/index";
import {
  getPetpoojaBranchStatus,
  PETPOOJA_SYNC_STALE_MS,
} from "../src/modules/petpooja/status";

const BRANCH = "branch_status_truth";
const UID = "uid_status_truth_brand";
const NOW = Date.now();

function seedLog(id: string, data: Record<string, any>) {
  h.docs[`petpooja_sync_logs/${id}`] = { storeId: BRANCH, ...data };
}

let server: Server;
let baseUrl: string;
const realFetch = globalThis.fetch;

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
  h.failDocGet.clear();
  h.failQuery.clear();
  h.verifyIdToken.mockReset();
  h.verifyIdToken.mockResolvedValue({
    uid: UID,
    auth_time: Math.floor(Date.now() / 1000),
  });
  h.docs[`users/${UID}`] = { active: true };
  h.docs[`admins/${UID}`] = { role: "brand_owner" };
  h.docs[`branch_secrets/${BRANCH}`] = { petpoojaStoreId: "res_status_truth" };
});

function postStatus() {
  return realFetch(`${baseUrl}/petpooja/status`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer staff-token",
    },
    body: JSON.stringify({ branchId: BRANCH }),
  });
}

describe("getPetpoojaBranchStatus — degraded COMPLETED rows are not successes", () => {
  it("derives degraded from catalogueReady=false + availabilityWarning on a COMPLETED row", async () => {
    seedLog("log_dark", {
      scope: "FULL",
      status: "COMPLETED",
      createdAt: NOW - 60_000,
      catalogueReady: false,
      availabilityWarning: "NO_ITEMS_IN_STOCK",
      prunedCount: 0,
      skippedPruneReason: null,
      error: null,
      simulated: false,
      source: "menuSyncWebhook",
    });

    const status = await getPetpoojaBranchStatus(BRANCH, NOW);

    expect(status.linked).toBe(true);
    expect(status.lastSyncStatus).toBe("success");
    expect(status.syncState).toBe("degraded");
    expect(status.catalogueReady).toBe(false);
    expect(status.availabilityWarning).toBe("NO_ITEMS_IN_STOCK");
    expect(status.degradedReasons).toContain("catalogue_not_ready");
    expect(status.degradedReasons).toContain("availability_warning:NO_ITEMS_IN_STOCK");
    expect(status.isStale).toBe(false);
  });

  it("derives degraded when the prune was refused (feed_below_threshold)", async () => {
    seedLog("log_prune_refused", {
      scope: "FULL",
      status: "COMPLETED",
      createdAt: NOW - 60_000,
      catalogueReady: true,
      availabilityWarning: null,
      prunedCount: 0,
      skippedPruneReason: "feed_below_threshold",
      error: null,
      simulated: false,
    });

    const status = await getPetpoojaBranchStatus(BRANCH, NOW);

    expect(status.syncState).toBe("degraded");
    expect(status.skippedPruneReason).toBe("feed_below_threshold");
    expect(status.degradedReasons).toContain("prune_skipped:feed_below_threshold");
  });

  it("surfaces a vendor error carried on a COMPLETED row as degraded + lastError", async () => {
    seedLog("log_vendor_msg", {
      scope: "FULL",
      status: "COMPLETED",
      createdAt: NOW - 60_000,
      catalogueReady: true,
      error: "vendor sent no success flag",
      simulated: false,
    });

    const status = await getPetpoojaBranchStatus(BRANCH, NOW);

    expect(status.syncState).toBe("degraded");
    expect(status.degradedReasons).toContain("sync_error");
    expect(status.lastError).toBe("vendor sent no success flag");
  });

  it("derives degraded from malformedItemCount on an otherwise-ready COMPLETED row", async () => {
    seedLog("log_malformed", {
      scope: "FULL",
      status: "COMPLETED",
      createdAt: NOW - 60_000,
      catalogueReady: true,
      availabilityWarning: null,
      malformedItemCount: 99,
      prunedCount: 0,
      skippedPruneReason: null,
      error: null,
      simulated: false,
    });

    const status = await getPetpoojaBranchStatus(BRANCH, NOW);

    expect(status.syncState).toBe("degraded");
    expect(status.catalogueReady).toBe(true);
    expect(status.degradedReasons).toContain("malformed_items:99");
  });

  it("maps a clean COMPLETED row to ok with readiness fields exposed", async () => {
    seedLog("log_clean", {
      scope: "FULL",
      status: "COMPLETED",
      createdAt: NOW - 60_000,
      catalogueReady: true,
      availabilityWarning: null,
      prunedCount: 3,
      skippedPruneReason: null,
      error: null,
      simulated: false,
    });

    const status = await getPetpoojaBranchStatus(BRANCH, NOW);

    expect(status.syncState).toBe("ok");
    expect(status.degradedReasons).toEqual([]);
    expect(status.prunedCount).toBe(3);
    expect(status.simulated).toBe(false);
  });

  it("maps a legacy COMPLETED row without readiness fields exactly as before", async () => {
    seedLog("log_legacy", {
      scope: "FULL",
      status: "COMPLETED",
      createdAt: NOW - 60_000,
      error: null,
    });

    const status = await getPetpoojaBranchStatus(BRANCH, NOW);

    expect(status.lastSyncStatus).toBe("success");
    expect(status.syncState).toBe("ok");
    expect(status.catalogueReady).toBeNull();
    expect(status.availabilityWarning).toBeNull();
    expect(status.prunedCount).toBeNull();
    expect(status.skippedPruneReason).toBeNull();
    expect(status.degradedReasons).toEqual([]);
  });

  it("flags a year-old success as stale instead of Live (threshold const)", async () => {
    const yearAgo = NOW - 365 * 24 * 60 * 60 * 1000;
    seedLog("log_old", {
      scope: "FULL",
      status: "COMPLETED",
      createdAt: yearAgo,
      catalogueReady: true,
      error: null,
    });

    const status = await getPetpoojaBranchStatus(BRANCH, NOW);

    expect(status.isStale).toBe(true);
    expect(PETPOOJA_SYNC_STALE_MS).toBe(6 * 60 * 60 * 1000);
    expect(status.syncState).toBe("ok");
  });

  it("does not let a newer PACKAGING_FALLBACK row mask the latest real sync", async () => {
    seedLog("log_real", {
      scope: "FULL",
      status: "COMPLETED",
      createdAt: NOW - 3_600_000,
      catalogueReady: true,
      error: null,
    });
    seedLog("log_packaging", {
      scope: "PACKAGING",
      status: "PACKAGING_FALLBACK",
      createdAt: NOW - 1_000,
      catalogueReady: false,
    });

    const status = await getPetpoojaBranchStatus(BRANCH, NOW);

    expect(status.syncState).toBe("ok");
    expect(status.lastSyncAt).toBe(NOW - 3_600_000);
  });

  it("keeps FAILED mapping and exposes its error", async () => {
    seedLog("log_failed", {
      scope: "FULL",
      status: "FAILED",
      createdAt: NOW - 60_000,
      catalogueReady: false,
      error: "menu pull exploded",
    });

    const status = await getPetpoojaBranchStatus(BRANCH, NOW);

    expect(status.syncState).toBe("failed");
    expect(status.lastSyncStatus).toBe("failed");
    expect(status.lastError).toBe("menu pull exploded");
  });
});

describe("getPetpoojaBranchStatus — read failures are never confident lies", () => {
  it("throws when the branch link reads fail and no outlet id was found (never linked:false)", async () => {
    h.failDocGet.add("branch_secrets");
    h.failDocGet.add("branches");
    delete h.docs[`branch_secrets/${BRANCH}`];

    await expect(getPetpoojaBranchStatus(BRANCH, NOW)).rejects.toThrow(/link state unknown/);
  });

  it("still reports linked:true from the secret when only the legacy branch read fails", async () => {
    h.failDocGet.add("branches");

    const status = await getPetpoojaBranchStatus(BRANCH, NOW);

    expect(status.linked).toBe(true);
    expect(status.linkSource).toBe("branch_secrets");
  });

  it("reports definitive linked:false only when both reads succeed empty", async () => {
    delete h.docs[`branch_secrets/${BRANCH}`];

    const status = await getPetpoojaBranchStatus(BRANCH, NOW);

    expect(status.linked).toBe(false);
    expect(status.syncState).toBe("unknown");
    expect(status.syncReadFailed).toBe(false);
    expect(status.lastSyncAt).toBeNull();
  });

  it("exposes syncReadFailed (not 'never synced') when only the sync-log read fails", async () => {
    h.failQuery.add("petpooja_sync_logs");

    const status = await getPetpoojaBranchStatus(BRANCH, NOW);

    expect(status.linked).toBe(true);
    expect(status.syncReadFailed).toBe(true);
    expect(status.syncState).toBe("unknown");
    expect(status.lastSyncAt).toBeNull();
    expect(status.lastSyncStatus).toBeNull();
    expect(status.degradedReasons).toContain("sync_log_read_failed");
  });
});

describe("getPetpoojaBranchStatus — strict mode + canonical coalescing (#2/#4a)", () => {
  it("reports linked:false with linkSource null in strict mode when only the legacy field exists", async () => {
    delete h.docs[`branch_secrets/${BRANCH}`];
    h.docs[`branches/${BRANCH}`] = { petpoojaStoreId: "res_legacy_status" };

    vi.stubEnv("BRANCH_SECRETS_STRICT", "true");
    let status: Awaited<ReturnType<typeof getPetpoojaBranchStatus>>;
    try {
      status = await getPetpoojaBranchStatus(BRANCH, NOW);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(status.linked).toBe(false);
    expect(status.linkSource).toBeNull();

    // Control (non-strict): the same fixture still reports the legacy link.
    const legacy = await getPetpoojaBranchStatus(BRANCH, NOW);
    expect(legacy.linked).toBe(true);
    expect(legacy.linkSource).toBe("branches");
  });

  it("does not let a legacy branches link rescue a canonical split-brain conflict", async () => {
    // Mirror loadBranchSecrets: both canonical fields present and different
    // refuses outright instead of falling through to the legacy copy.
    h.docs[`branch_secrets/${BRANCH}`] = {
      petpoojaStoreId: "res_canonical_a",
      petpoojaRestId: "res_canonical_b",
    };
    h.docs[`branches/${BRANCH}`] = { petpoojaStoreId: "res_legacy_status" };

    const status = await getPetpoojaBranchStatus(BRANCH, NOW);
    expect(status.linked).toBe(false);
    expect(status.linkSource).toBeNull();

    // Control: an empty canonical doc still falls through to legacy outside
    // strict mode (the loader's present-but-empty path).
    h.docs[`branch_secrets/${BRANCH}`] = {};
    const legacy = await getPetpoojaBranchStatus(BRANCH, NOW);
    expect(legacy.linked).toBe(true);
    expect(legacy.linkSource).toBe("branches");
  });

  it("reports linked:true for a legitimate numeric/alphanumeric alias pair (either field order)", async () => {
    // Shared alias rule: numeric restaurant id + alphanumeric sharing
    // code name one outlet; the badge must agree with the loader.
    h.docs[`branch_secrets/${BRANCH}`] = {
      petpoojaStoreId: "135148",
      petpoojaRestId: "dzk8i3gy",
    };
    const status = await getPetpoojaBranchStatus(BRANCH, NOW);
    expect(status.linked).toBe(true);
    expect(status.linkSource).toBe("branch_secrets");

    h.docs[`branch_secrets/${BRANCH}`] = {
      petpoojaStoreId: "dzk8i3gy",
      petpoojaRestId: 135148,
    };
    const flipped = await getPetpoojaBranchStatus(BRANCH, NOW);
    expect(flipped.linked).toBe(true);
    expect(flipped.linkSource).toBe("branch_secrets");
  });

  it("still refuses legacy rescue for a same-form numeric conflict", async () => {
    h.docs[`branch_secrets/${BRANCH}`] = {
      petpoojaStoreId: 135148,
      petpoojaRestId: 246810,
    };
    h.docs[`branches/${BRANCH}`] = { petpoojaStoreId: "res_legacy_status" };
    const status = await getPetpoojaBranchStatus(BRANCH, NOW);
    expect(status.linked).toBe(false);
    expect(status.linkSource).toBeNull();
  });

  it("reports linked:true from a legacy alias pair outside strict mode", async () => {
    delete h.docs[`branch_secrets/${BRANCH}`];
    h.docs[`branches/${BRANCH}`] = { petpoojaStoreId: 135148, petpoojaRestId: "dzk8i3gy" };
    const status = await getPetpoojaBranchStatus(BRANCH, NOW);
    expect(status.linked).toBe(true);
    expect(status.linkSource).toBe("branches");
  });

  it("reports linked:true from a restId-only canonical doc, including in strict mode (#4a)", async () => {
    h.docs[`branch_secrets/${BRANCH}`] = { petpoojaRestId: "res_rest_only_status" };

    const status = await getPetpoojaBranchStatus(BRANCH, NOW);
    expect(status.linked).toBe(true);
    expect(status.linkSource).toBe("branch_secrets");

    vi.stubEnv("BRANCH_SECRETS_STRICT", "true");
    try {
      const strictStatus = await getPetpoojaBranchStatus(BRANCH, NOW);
      expect(strictStatus.linked).toBe(true);
      expect(strictStatus.linkSource).toBe("branch_secrets");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("POST /petpooja/status route", () => {
  it("answers 200 with the degraded verdict for a degraded COMPLETED row", async () => {
    seedLog("log_route_degraded", {
      scope: "FULL",
      status: "COMPLETED",
      createdAt: Date.now() - 60_000,
      catalogueReady: false,
      availabilityWarning: "STOCK_STATE_UNVERIFIED",
      prunedCount: 0,
      skippedPruneReason: "prune_failed",
      error: null,
      simulated: false,
    });

    const res = await postStatus();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.linked).toBe(true);
    expect(body.syncState).toBe("degraded");
    expect(body.catalogueReady).toBe(false);
    expect(body.degradedReasons).toContain("prune_skipped:prune_failed");
  });

  it("answers an error (500) — never 200 linked:false — when the link reads fail", async () => {
    h.failDocGet.add("branch_secrets");
    h.failDocGet.add("branches");
    delete h.docs[`branch_secrets/${BRANCH}`];

    const res = await postStatus();
    const body = await res.json();

    expect(res.status).toBe(500);
    expect(body.linked).not.toBe(false);
  });

  it("answers 200 linked:true + syncReadFailed when only the sync-log read fails", async () => {
    h.failQuery.add("petpooja_sync_logs");

    const res = await postStatus();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.linked).toBe(true);
    expect(body.syncReadFailed).toBe(true);
    expect(body.syncState).toBe("unknown");
  });
});
