import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

/**
 * Legacy Petpooja credentials on `branches` are readable by every staff role.
 * The REAL loader/lookup is exercised below against an in-memory Firestore
 * double at the db boundary; only the console, the clock and the env var are
 * controlled by tests. No production data, no credentials logged, no mocks of
 * the module under test.
 *
 * Pins:
 *  - a legacy hit is loud once per branch per 10 minutes, without values;
 *  - canonical `branch_secrets` wins in every mode, silently;
 *  - strict mode never reads `branches`, and an empty/failed canonical read
 *    stays `source: "none"`;
 *  - I/O failures log only `{branchId, code}` / `{collection, code}`.
 */
const { store, reads, writes, failures, db } = vi.hoisted(() => {
  const store = new Map<string, any>();
  const reads: string[] = [];
  const writes: Array<{ path: string; data: any }> = [];
  const failures = new Map<string, Error>();
  const DELETE = "DELETE";

  const docRef = (path: string): any => ({
    path,
    id: path.split("/").pop(),
    get: async () => {
      reads.push(path);
      const failure = failures.get(path);
      if (failure) throw failure;
      return { exists: store.has(path), data: () => store.get(path), ref: docRef(path) };
    },
    set: async (data: any, options?: any) => {
      writes.push({ path, data });
      const next = options?.merge && store.get(path) ? { ...store.get(path) } : {};
      for (const [key, value] of Object.entries(data)) {
        if (value === DELETE) delete next[key];
        else next[key] = value;
      }
      store.set(path, next);
    },
    update: async (data: any) => {
      writes.push({ path, data });
      const next = { ...(store.get(path) || {}) };
      for (const [key, value] of Object.entries(data)) {
        if (value === DELETE) delete next[key];
        else next[key] = value;
      }
      store.set(path, next);
    },
    delete: async () => {
      writes.push({ path, data: null });
      store.delete(path);
    },
  });

  const db: any = {
    collection: (name: string) => {
      const build = (filters: Array<[string, string, any]>): any => {
        const api: any = {
          doc: (id: string) => docRef(`${name}/${id}`),
          limit: () => api,
          orderBy: () => api,
          startAfter: () => api,
          where: (field: string, op: string, value: any) =>
            build([...filters, [field, op, value]]),
          get: async () => {
            const key = `query:${name}`;
            reads.push(key);
            const failure = failures.get(key);
            if (failure) throw failure;
            const docs = [...store.keys()]
              .filter((p) => p.startsWith(`${name}/`) && !p.slice(name.length + 1).includes("/"))
              .filter((p) => filters.every(([f, , v]) => store.get(p)?.[f] === v))
              .map((p) => docRef(p));
            return { docs, empty: docs.length === 0 };
          },
        };
        return api;
      };
      return build([]);
    },
  };
  return { store, reads, writes, failures, db };
});

vi.mock("../src/core/firebase", () => ({ db }));
vi.mock("firebase-admin", () => {
  const FieldValue = { serverTimestamp: () => "TS", delete: () => "DELETE" };
  const firestoreFn: any = vi.fn(() => db);
  firestoreFn.FieldValue = FieldValue;
  return { default: { firestore: firestoreFn }, firestore: firestoreFn, FieldValue };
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

import {
  loadBranchSecrets,
  loadPetpoojaStoreId,
  findBranchIdByPetpoojaStoreId,
} from "../src/modules/branches/branchSecrets";

const EMPTY = {
  petpoojaStoreId: "",
  petpoojaRestId: null,
  petpooja: null,
  restIDs: null,
  source: "none",
};
const SECRETS = ["APPKEY_NEVER_LOG", "APPSECRET_NEVER_LOG", "TOKEN_NEVER_LOG", "PP_LEGACY_01"];

function legacyBranch(storeId: string): Record<string, unknown> {
  return {
    name: "Surat",
    petpoojaStoreId: storeId,
    petpooja: {
      appKey: "APPKEY_NEVER_LOG",
      appSecret: "APPSECRET_NEVER_LOG",
      accessToken: "TOKEN_NEVER_LOG",
    },
    restIDs: [storeId],
  };
}

let errors: ReturnType<typeof vi.spyOn>;

/** Every argument of every log call, so a value in ANY position is caught. */
function loggedText(): string {
  return JSON.stringify(errors.mock.calls);
}

function linesWith(marker: string): string[] {
  return errors.mock.calls.map((call) => String(call[0])).filter((line) => line.includes(marker));
}

beforeEach(() => {
  store.clear();
  reads.length = 0;
  writes.length = 0;
  failures.clear();
  errors = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  errors.mockRestore();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("legacy branch secret reads", () => {
  it("returns branches_legacy and alerts once per branch across repeated calls, with no values", async () => {
    store.set("branches/b_alert", legacyBranch("PP_LEGACY_01"));

    for (let i = 0; i < 3; i += 1) {
      const secrets = await loadBranchSecrets("b_alert");
      expect(secrets.source).toBe("branches_legacy");
      expect(secrets.petpoojaStoreId).toBe("PP_LEGACY_01");
    }

    expect(errors).toHaveBeenCalledTimes(1);
    const line = String(errors.mock.calls[0][0]);
    expect(line).toContain("[BranchSecrets] LEGACY_SOURCE ");
    expect(line).toContain('branchId="b_alert"');
    expect(line).toContain("npm run backfill:branch-secrets");
    for (const secret of SECRETS) expect(loggedText()).not.toContain(secret);
  });

  it("keeps canonical branch_secrets authoritative and silent in both modes", async () => {
    store.set("branch_secrets/b_canon", { petpoojaStoreId: "PP_CANON", petpooja: { appKey: "k" } });
    store.set("branches/b_canon", legacyBranch("PP_LEGACY_01"));

    expect((await loadBranchSecrets("b_canon")).source).toBe("branch_secrets");
    vi.stubEnv("BRANCH_SECRETS_STRICT", "true");
    expect((await loadBranchSecrets("b_canon")).petpoojaStoreId).toBe("PP_CANON");

    expect(reads).not.toContain("branches/b_canon");
    expect(errors).not.toHaveBeenCalled();
  });

  it("still falls through a half-written canonical doc when strict is off", async () => {
    store.set("branch_secrets/b_half", { restIDs: ["PP_HALF"] });
    store.set("branches/b_half", { petpoojaStoreId: "PP_HALF" });

    expect((await loadBranchSecrets("b_half")).source).toBe("branches_legacy");
    expect(linesWith("LEGACY_SOURCE ")).toHaveLength(1);
    expect(linesWith("LEGACY_SOURCE_BLOCKED")).toHaveLength(0);
  });
});

describe("BRANCH_SECRETS_STRICT", () => {
  it("skips the legacy read, returns none and logs the blocked marker once per branch", async () => {
    vi.stubEnv("BRANCH_SECRETS_STRICT", "true");
    store.set("branches/b_strict", legacyBranch("PP_LEGACY_01"));

    expect(await loadBranchSecrets("b_strict")).toEqual(EMPTY);
    expect(await loadPetpoojaStoreId("b_strict")).toBe("");
    expect(reads).not.toContain("branches/b_strict");

    expect(errors).toHaveBeenCalledTimes(1);
    expect(linesWith("LEGACY_SOURCE_BLOCKED")).toHaveLength(1);
    expect(String(errors.mock.calls[0][0])).toContain('branchId="b_strict"');
    for (const secret of SECRETS) expect(loggedText()).not.toContain(secret);
  });

  it("never turns an empty canonical doc into a canonical hit", async () => {
    vi.stubEnv("BRANCH_SECRETS_STRICT", "1");
    store.set("branch_secrets/b_empty", { branchId: "b_empty" });
    store.set("branches/b_empty", { petpoojaStoreId: "PP_LEGACY_01" });

    expect(await loadBranchSecrets("b_empty")).toEqual(EMPTY);
    expect(reads).not.toContain("branches/b_empty");
    expect(linesWith("LEGACY_SOURCE_BLOCKED")).toHaveLength(1);
    expect(linesWith("canonical-read-failed")).toHaveLength(0);
    expect(linesWith("LEGACY_SOURCE ")).toHaveLength(0);
  });

  it("still resolves a restId-only canonical doc in strict mode (#4a store-only link)", async () => {
    vi.stubEnv("BRANCH_SECRETS_STRICT", "true");
    store.set("branch_secrets/b_rest_strict", { petpoojaRestId: "PP_REST_ONLY_01" });

    const secrets = await loadBranchSecrets("b_rest_strict");
    expect(secrets.petpoojaStoreId).toBe("PP_REST_ONLY_01");
    expect(secrets.petpoojaRestId).toBe("PP_REST_ONLY_01");
    expect(secrets.source).toBe("branch_secrets");
    expect(errors).not.toHaveBeenCalled();
  });

  it("refuses a conflicting canonical binding and alerts without values", async () => {
    store.set("branch_secrets/b_conflict", {
      petpoojaStoreId: "PP_CONFLICT_A",
      petpoojaRestId: "PP_CONFLICT_B",
    });
    store.set("branches/b_conflict", { petpoojaStoreId: "PP_LEGACY_01" });

    expect(await loadBranchSecrets("b_conflict")).toEqual(EMPTY);
    expect(linesWith("conflicting-outlet-binding")).toHaveLength(1);
    expect(loggedText()).not.toContain("PP_CONFLICT_A");
    expect(loggedText()).not.toContain("PP_CONFLICT_B");
  });

  it("logs canonical read failure as {branchId, code} only and does not fall through in strict mode", async () => {
    const failure = Object.assign(
      new Error("appSecret=APPSECRET_NEVER_LOG was in the document"),
      { code: "PERMISSION_DENIED" }
    );
    failures.set("branch_secrets/b_failed", failure);
    store.set("branches/b_failed", legacyBranch("PP_LEGACY_01"));

    expect((await loadBranchSecrets("b_failed")).source).toBe("branches_legacy");
    await loadBranchSecrets("b_failed");
    const markers = linesWith("canonical-read-failed");
    expect(markers).toEqual([
      '[BranchSecrets] canonical-read-failed {"branchId":"b_failed","code":"PERMISSION_DENIED"}',
    ]);

    vi.stubEnv("BRANCH_SECRETS_STRICT", "true");
    reads.length = 0;
    expect(await loadBranchSecrets("b_failed")).toEqual(EMPTY);
    expect(reads).not.toContain("branches/b_failed");
    expect(linesWith("LEGACY_SOURCE_BLOCKED")).toHaveLength(1);
    for (const secret of SECRETS) expect(loggedText()).not.toContain(secret);
  });
});

describe("reverse lookup", () => {
  it("alerts once for a legacy match without logging the outlet credential", async () => {
    store.set("branches/b_reverse", { petpoojaStoreId: "PP_LEGACY_01" });

    expect(await findBranchIdByPetpoojaStoreId("PP_LEGACY_01")).toBe("b_reverse");
    expect(await findBranchIdByPetpoojaStoreId("PP_LEGACY_01")).toBe("b_reverse");

    expect(errors).toHaveBeenCalledTimes(1);
    expect(linesWith("LEGACY_SOURCE ")).toHaveLength(1);
    expect(String(errors.mock.calls[0][0])).toContain('branchId="b_reverse"');
    for (const secret of SECRETS) expect(loggedText()).not.toContain(secret);
  });

  it("queries branch_secrets only in strict mode and still resolves canonical outlets", async () => {
    vi.stubEnv("BRANCH_SECRETS_STRICT", "true");
    store.set("branches/b_reverse", { petpoojaStoreId: "PP_LEGACY_01" });
    store.set("branch_secrets/b_reverse_canon", { petpoojaStoreId: "PP_CANON" });

    expect(await findBranchIdByPetpoojaStoreId("PP_LEGACY_01")).toBeNull();
    expect(await findBranchIdByPetpoojaStoreId("PP_CANON")).toBe("b_reverse_canon");
    expect(reads).not.toContain("query:branches");
    expect(errors).not.toHaveBeenCalled();
  });
});

describe("alert throttling", () => {
  it("re-alerts only after the 10-minute in-process window", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    store.set("branches/b_window", legacyBranch("PP_LEGACY_01"));

    await loadBranchSecrets("b_window");
    expect(errors).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date("2026-01-01T00:09:59Z"));
    await loadBranchSecrets("b_window");
    expect(errors).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date("2026-01-01T00:10:00Z"));
    await loadBranchSecrets("b_window");
    expect(errors).toHaveBeenCalledTimes(2);
  });
});
