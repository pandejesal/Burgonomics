import { describe, expect, it, vi, beforeEach } from "vitest";

/**
 * SEC-11 (A3 finding 1): a branch's POS/payment identifiers live in the
 * brand-only `branch_secrets/{branchId}`, not on the document every operator
 * role can read.
 *
 * Covered here, through the real module:
 *  - canonical read wins over the legacy copy still on `branches`;
 *  - legacy fallback keeps an unmigrated outlet working (KOT, cancel, sync);
 *  - a missing secret is an empty answer, never a guess (callers fail closed);
 *  - the reverse restID lookup finds migrated AND legacy outlets;
 *  - the mirror/strip helper moves the fields and drops the retired
 *    `razorpayAccountId` instead of copying it.
 */
const { store, writes, db } = vi.hoisted(() => {
  const store = new Map<string, any>();
  const writes: Array<{ path: string; data: any }> = [];

  const docRef = (path: string) => ({
    path,
    id: path.split("/").pop(),
    get: async () => ({ exists: store.has(path), data: () => store.get(path) }),
    set: async (data: any, options?: any) => {
      writes.push({ path, data });
      const next = options?.merge && store.get(path) ? { ...store.get(path) } : {};
      for (const [k, v] of Object.entries(data)) {
        if (v === "DELETE") delete next[k];
        else next[k] = v;
      }
      store.set(path, next);
    },
    update: async (data: any) => {
      writes.push({ path, data });
      const next = { ...(store.get(path) || {}) };
      for (const [k, v] of Object.entries(data)) {
        if (v === "DELETE") delete next[k];
        else next[k] = v;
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
      // Faithful orderBy/limit: Firestore `orderBy(field)` EXCLUDES docs
      // missing the field, and `limit(n)` caps the result. The reverse
      // lookup's ordered+unordered union exists precisely because of the
      // exclusion — a no-op orderBy double would hide that defect.
      const build = (
        filters: Array<[string, string, any]>,
        orderedField: string | null = null,
        limitN: number | null = null
      ): any => {
        const api: any = {
          doc: (id: string) => docRef(`${name}/${id}`),
          limit: (n: number) => build(filters, orderedField, n),
          orderBy: (field: string) => build(filters, field, limitN),
          startAfter: () => api,
          where: (field: string, op: string, value: any) =>
            build([...filters, [field, op, value]], orderedField, limitN),
          get: async () => {
            let paths = [...store.keys()]
              .filter((p) => p.startsWith(`${name}/`) && !p.slice(name.length + 1).includes("/"))
              .filter((p) => filters.every(([f, , v]) => store.get(p)?.[f] === v));
            if (orderedField) {
              paths = paths
                .filter((p) => store.get(p)?.[orderedField] !== undefined)
                .sort((a, b) =>
                  String(store.get(a)?.[orderedField]).localeCompare(
                    String(store.get(b)?.[orderedField])
                  )
                );
            }
            if (limitN !== null) paths = paths.slice(0, limitN);
            const docs = paths.map((p) => ({ ...docRef(p) }));
            return { docs, empty: docs.length === 0 };
          },
        };
        return api;
      };
      return build([]);
    },
  };
  return { store, writes, db };
});

vi.mock("../src/core/firebase", () => ({ db }));
vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "TS",
    delete: () => "DELETE",
  };
  const firestoreFn: any = vi.fn(() => db);
  firestoreFn.FieldValue = FieldValue;
  return {
    default: { firestore: firestoreFn },
    firestore: firestoreFn,
    FieldValue,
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
  loadBranchSecrets,
  loadPetpoojaStoreId,
  findBranchIdByPetpoojaStoreId,
  assertPetpoojaStoreIdAvailableForBranch,
  canonicalOutletBindingPatch,
  extractBranchSecrets,
  branchSecretStripPatch,
  mirrorAndStripBranchSecrets,
  BRANCH_SECRET_FIELDS,
  BRANCH_SECRETS,
} from "../src/modules/branches/branchSecrets";

beforeEach(() => {
  store.clear();
  writes.length = 0;
});

describe("loadBranchSecrets", () => {
  it("prefers the canonical branch_secrets document", async () => {
    store.set("branch_secrets/b1", { petpoojaStoreId: "pp_new", restIDs: ["pp_new"] });
    store.set("branches/b1", { petpoojaStoreId: "pp_legacy" });
    const secrets = await loadBranchSecrets("b1");
    expect(secrets.petpoojaStoreId).toBe("pp_new");
    expect(secrets.source).toBe("branch_secrets");
  });

  it("falls back to the legacy branch copy so an unmigrated outlet still prints KOTs", async () => {
    store.set("branches/b1", {
      petpoojaStoreId: "pp_legacy",
      petpooja: { appKey: "k", accessToken: "t" },
      razorpayAccountId: "acc_legacy_1",
    });
    const secrets = await loadBranchSecrets("b1");
    expect(secrets.petpoojaStoreId).toBe("pp_legacy");
    expect(secrets.petpooja).toEqual({ appKey: "k", accessToken: "t" });
    expect(secrets.source).toBe("branches_legacy");
  });

  it("returns an empty answer (never a guess) when neither document has a binding", async () => {
    store.set("branches/b1", { name: "Surat" });
    expect(await loadBranchSecrets("b1")).toEqual({
      petpoojaStoreId: "",
      petpoojaRestId: null,
      petpooja: null,
      restIDs: null,
      source: "none",
    });
    expect(await loadPetpoojaStoreId("b_missing")).toBe("");
  });

  it("does not treat a half-written canonical doc as an unlinked outlet", async () => {
    store.set("branch_secrets/b1", { restIDs: ["pp_1"] });
    store.set("branches/b1", { petpoojaStoreId: "pp_1" });
    expect((await loadBranchSecrets("b1")).petpoojaStoreId).toBe("pp_1");
  });

  it("coalesces a restId-only canonical doc into the outlet binding (#4a store-only link)", async () => {
    // The store mirror historically wrote ONLY `petpoojaRestId`; outbound
    // readers require `petpoojaStoreId`. A restId-only canonical doc must
    // resolve outbound instead of being discarded as unlinked.
    store.set("branch_secrets/b1", { petpoojaRestId: "rest_only_1" });
    const secrets = await loadBranchSecrets("b1");
    expect(secrets.petpoojaStoreId).toBe("rest_only_1");
    expect(secrets.petpoojaRestId).toBe("rest_only_1");
    expect(secrets.source).toBe("branch_secrets");
    expect(await loadPetpoojaStoreId("b1")).toBe("rest_only_1");
  });

  it("refuses a canonical doc whose two outlet fields conflict (no guessing, no legacy fallthrough)", async () => {
    store.set("branch_secrets/b1", { petpoojaStoreId: "pp_a", petpoojaRestId: "pp_b" });
    store.set("branches/b1", { petpoojaStoreId: "pp_legacy" });
    const secrets = await loadBranchSecrets("b1");
    expect(secrets.petpoojaStoreId).toBe("");
    expect(secrets.source).toBe("none");
  });

  it("refuses a legacy doc whose two outlet fields conflict", async () => {
    store.set("branches/b1", { petpoojaStoreId: "pp_a", petpoojaRestId: "pp_b" });
    const secrets = await loadBranchSecrets("b1");
    expect(secrets.petpoojaStoreId).toBe("");
    expect(secrets.source).toBe("none");
  });

  it("stringifies a finite numeric stored binding (canonical normaliser rule)", async () => {
    store.set("branch_secrets/b1", { petpoojaStoreId: 5439 });
    const secrets = await loadBranchSecrets("b1");
    expect(secrets.petpoojaStoreId).toBe("5439");
    expect(secrets.source).toBe("branch_secrets");
  });

  it("treats both fields carrying the SAME value as one canonical binding", async () => {
    store.set("branch_secrets/b1", { petpoojaStoreId: "pp_same", petpoojaRestId: "pp_same" });
    const secrets = await loadBranchSecrets("b1");
    expect(secrets.petpoojaStoreId).toBe("pp_same");
    expect(secrets.source).toBe("branch_secrets");
  });

  it("loads a legitimate numeric/alphanumeric ALIAS pair, preferring petpoojaStoreId outbound", async () => {
    // Vendor alias semantics: numeric restaurant id + alphanumeric
    // sharing code name ONE outlet. Either field order is valid; the
    // store id wins the outbound coalesce, both values stay readable
    // for reverse lookup.
    store.set("branch_secrets/b1", { petpoojaStoreId: "135148", petpoojaRestId: "dzk8i3gy" });
    const secrets = await loadBranchSecrets("b1");
    expect(secrets.petpoojaStoreId).toBe("135148");
    expect(secrets.petpoojaRestId).toBe("dzk8i3gy");
    expect(secrets.source).toBe("branch_secrets");

    store.set("branch_secrets/b1", { petpoojaStoreId: "dzk8i3gy", petpoojaRestId: "135148" });
    const flipped = await loadBranchSecrets("b1");
    expect(flipped.petpoojaStoreId).toBe("dzk8i3gy");
    expect(flipped.petpoojaRestId).toBe("135148");
  });

  it("loads an alias pair from the legacy branch copy too", async () => {
    store.set("branches/b1", { petpoojaStoreId: 135148, petpoojaRestId: "dzk8i3gy" });
    const secrets = await loadBranchSecrets("b1");
    expect(secrets.petpoojaStoreId).toBe("135148");
    expect(secrets.source).toBe("branches_legacy");
  });

  it("still refuses a same-form numeric pair differing, with no legacy rescue", async () => {
    store.set("branch_secrets/b1", { petpoojaStoreId: 135148, petpoojaRestId: 246810 });
    store.set("branches/b1", { petpoojaStoreId: "pp_legacy" });
    const secrets = await loadBranchSecrets("b1");
    expect(secrets.petpoojaStoreId).toBe("");
    expect(secrets.source).toBe("none");
  });
});

describe("findBranchIdByPetpoojaStoreId", () => {
  it("resolves a migrated outlet from branch_secrets", async () => {
    store.set("branch_secrets/b_migrated", { petpoojaStoreId: "pp_migrated" });
    expect(await findBranchIdByPetpoojaStoreId("pp_migrated")).toBe("b_migrated");
  });

  it("resolves a legacy outlet from the branch document", async () => {
    store.set("branches/b_legacy", { petpoojaStoreId: "pp_legacy" });
    expect(await findBranchIdByPetpoojaStoreId("pp_legacy")).toBe("b_legacy");
  });

  it("returns null for an unknown outlet", async () => {
    store.set("branches/b1", { petpoojaStoreId: "pp_1" });
    expect(await findBranchIdByPetpoojaStoreId("pp_unknown")).toBeNull();
    expect(await findBranchIdByPetpoojaStoreId("")).toBeNull();
  });

  it("refuses ambiguity when a branchId-less duplicate hides behind the ordered query", async () => {
    // Firestore `orderBy("branchId")` excludes docs missing `branchId`:
    // the ordered shape sees only b_has, so stopping there (the old code)
    // resolved to an arbitrary branch. The unordered union must surface
    // b_less too, and the lookup must refuse (null) instead of guessing.
    store.set("branch_secrets/b_has", { branchId: "b_has", petpoojaStoreId: "pp_dup" });
    store.set("branch_secrets/b_less", { petpoojaStoreId: "pp_dup" });
    expect(await findBranchIdByPetpoojaStoreId("pp_dup")).toBeNull();
  });

  it("refuses ambiguity across the two outlet fields on one rest code", async () => {
    store.set("branch_secrets/b_one", { branchId: "b_one", petpoojaStoreId: "pp_x" });
    store.set("branch_secrets/b_two", { branchId: "b_two", petpoojaRestId: "pp_x" });
    expect(await findBranchIdByPetpoojaStoreId("pp_x")).toBeNull();
  });

  it("resolves a restId-only canonical binding in reverse", async () => {
    store.set("branch_secrets/b_rest_only", { petpoojaRestId: "rest_rev_1" });
    expect(await findBranchIdByPetpoojaStoreId("rest_rev_1")).toBe("b_rest_only");
  });

  it("resolves NUMERIC-stored bindings in reverse (string and numeric wanted forms)", async () => {
    store.set("branch_secrets/b_num_store", { petpoojaStoreId: 135148 });
    store.set("branch_secrets/b_num_rest", { petpoojaRestId: 246810 });
    expect(await findBranchIdByPetpoojaStoreId("135148")).toBe("b_num_store");
    expect(await findBranchIdByPetpoojaStoreId(135148)).toBe("b_num_store");
    expect(await findBranchIdByPetpoojaStoreId("246810")).toBe("b_num_rest");
  });

  it("resolves BOTH halves of an alias pair in reverse", async () => {
    store.set("branch_secrets/b_alias", { petpoojaStoreId: "135148", petpoojaRestId: "dzk8i3gy" });
    expect(await findBranchIdByPetpoojaStoreId("135148")).toBe("b_alias");
    expect(await findBranchIdByPetpoojaStoreId("dzk8i3gy")).toBe("b_alias");
  });

  it("refuses ambiguity when the same id is stored as a string on one branch and a number on another", async () => {
    store.set("branch_secrets/b_str", { petpoojaStoreId: "135148" });
    store.set("branch_secrets/b_num", { petpoojaStoreId: 135148 });
    expect(await findBranchIdByPetpoojaStoreId("135148")).toBeNull();
  });

  it("uniqueness guard sees numeric-stored duplicates and accepts numeric wanted values", async () => {
    store.set("branch_secrets/b_other", { petpoojaStoreId: 135148 });
    await expect(assertPetpoojaStoreIdAvailableForBranch("b_mine", "135148")).rejects.toThrow(
      /already linked to another branch \(b_other\)/
    );
    await expect(assertPetpoojaStoreIdAvailableForBranch("b_mine", 135148)).rejects.toThrow(
      /already linked to another branch \(b_other\)/
    );
    await expect(assertPetpoojaStoreIdAvailableForBranch("b_other", "135148")).resolves.toBeUndefined();
    await expect(assertPetpoojaStoreIdAvailableForBranch("b_mine", "free_code_1")).resolves.toBeUndefined();
  });
});

describe("mirror and strip", () => {
  it("names every key a branch document must never carry", () => {
    expect([...BRANCH_SECRET_FIELDS]).toEqual([
      "petpooja",
      "petpoojaStoreId",
      "petpoojaRestId",
      "restIDs",
      "razorpayAccountId",
      // Franchise bank identity: branch_secrets only, brand/server written.
      "beneficiaryName",
      "accountNumber",
      "ifsc",
      "fundAccountId",
      "bankUpdatedAt",
      "bankUpdatedByUid",
    ]);
  });

  it("moves the POS fields and DROPS the retired Route account id", async () => {
    // A legitimate alias pair (numeric id + sharing code) mirrors
    // verbatim; a same-form differing pair refuses (pinned below).
    const after = {
      name: "Surat",
      petpoojaStoreId: "135148",
      petpoojaRestId: "dzk8i3gy",
      petpooja: { appKey: "k" },
      restIDs: ["135148"],
      razorpayAccountId: "acc_retired_1",
    };
    const result = await mirrorAndStripBranchSecrets("b1", null, after);
    expect(result.mirrored.sort()).toEqual([
      "petpooja",
      "petpoojaRestId",
      "petpoojaStoreId",
      "restIDs",
    ]);
    const secret = store.get(`${BRANCH_SECRETS}/b1`);
    expect(secret.petpoojaStoreId).toBe("135148");
    expect(secret.petpoojaRestId).toBe("dzk8i3gy");
    // The mirrored pair is loadable and outbound-preferring.
    expect((await loadBranchSecrets("b1")).petpoojaStoreId).toBe("135148");
    expect(secret.petpooja).toEqual({ appKey: "k" });
    // Retired with Route: it must not be carried over, and never re-planted.
    expect(secret.razorpayAccountId).toBeUndefined();
    expect(store.get("branches/b1").razorpayAccountId).toBeUndefined();
  });

  it("mirrors and strips a legacy branch petpoojaRestId, then reads it canonically", async () => {
    // Both fields carry the one canonical outlet code (the #4a shape the
    // mirror now writes); differing values are a refused conflict, pinned
    // in the loader tests above.
    store.set("branches/b_rest", {
      name: "Surat",
      petpoojaStoreId: "rest_legacy_1",
      petpoojaRestId: "rest_legacy_1",
    });
    const result = await mirrorAndStripBranchSecrets(
      "b_rest",
      null,
      store.get("branches/b_rest")
    );

    expect(result.mirrored).toContain("petpoojaRestId");
    expect(result.stripped).toContain("petpoojaRestId");
    expect(store.get(`${BRANCH_SECRETS}/b_rest`).petpoojaRestId).toBe("rest_legacy_1");
    expect(store.get("branches/b_rest").petpoojaRestId).toBeUndefined();

    const secrets = await loadBranchSecrets("b_rest");
    expect(secrets.petpoojaRestId).toBe("rest_legacy_1");
    expect(secrets.source).toBe("branch_secrets");
  });

  it("strips the secrets from the branch document and keeps the discovery fields", async () => {
    store.set("branches/b1", { name: "Surat", city: "Surat", petpoojaStoreId: "pp_1" });
    await mirrorAndStripBranchSecrets("b1", null, store.get("branches/b1"));
    const branch = store.get("branches/b1");
    expect(branch.petpoojaStoreId).toBeUndefined();
    expect(branch.name).toBe("Surat");
    expect(branch.city).toBe("Surat");
  });

  it("is a no-op on a clean branch document (the trigger settles in one pass)", async () => {
    store.set("branches/b1", { name: "Surat" });
    const result = await mirrorAndStripBranchSecrets("b1", null, store.get("branches/b1"));
    expect(result).toEqual({ mirrored: [], stripped: [] });
    expect(writes).toHaveLength(0);
  });

  it("retires the secrets document when the branch is deleted", async () => {
    store.set("branch_secrets/b1", { petpoojaStoreId: "pp_1" });
    await mirrorAndStripBranchSecrets("b1", { name: "Surat" }, null);
    expect(store.has("branch_secrets/b1")).toBe(false);
  });

  it("REFUSES a both-fields same-form conflict before any write or strip (branch copy not lost)", async () => {
    store.set("branches/b1", { name: "Surat", petpoojaStoreId: "pp_a", petpoojaRestId: "pp_b" });
    await expect(
      mirrorAndStripBranchSecrets("b1", null, store.get("branches/b1"))
    ).rejects.toThrow(/Conflicting Petpooja outlet binding/);
    expect(writes).toHaveLength(0);
    expect(store.has(`${BRANCH_SECRETS}/b1`)).toBe(false);
    // Not stripped: ops still sees (and can reconcile) the branch copy.
    expect(store.get("branches/b1")).toMatchObject({
      petpoojaStoreId: "pp_a",
      petpoojaRestId: "pp_b",
    });
  });

  it("REFUSES a single-field update conflicting same-form with a stale sibling, writing nothing", async () => {
    // The merge-leaves-stale-sibling shape: canonical holds only the old
    // store id; the branch carries only a new same-form rest id.
    store.set(`${BRANCH_SECRETS}/b1`, { petpoojaStoreId: "old_alpha" });
    store.set("branches/b1", { name: "Surat", petpoojaRestId: "new_alpha" });
    await expect(
      mirrorAndStripBranchSecrets("b1", null, store.get("branches/b1"))
    ).rejects.toThrow(/Conflicting Petpooja outlet binding/);
    expect(writes).toHaveLength(0);
    expect(store.get(`${BRANCH_SECRETS}/b1`)).toEqual({ petpoojaStoreId: "old_alpha" });
    expect(store.get("branches/b1")).toMatchObject({ petpoojaRestId: "new_alpha" });
  });

  it("resets BOTH fields on a single-field rotation over an equal canonical pair", async () => {
    store.set(`${BRANCH_SECRETS}/b1`, { petpoojaStoreId: "old_alpha", petpoojaRestId: "old_alpha" });
    store.set("branches/b1", { name: "Surat", petpoojaRestId: "new_alpha" });
    const result = await mirrorAndStripBranchSecrets("b1", null, store.get("branches/b1"));
    expect(result.mirrored.sort()).toEqual(["petpoojaRestId", "petpoojaStoreId"]);
    expect(store.get(`${BRANCH_SECRETS}/b1`)).toMatchObject({
      petpoojaStoreId: "new_alpha",
      petpoojaRestId: "new_alpha",
    });
    expect(store.get("branches/b1").petpoojaRestId).toBeUndefined();
    expect((await loadBranchSecrets("b1")).petpoojaStoreId).toBe("new_alpha");
  });

  it("preserves an existing alias sibling on a single-field alias update", async () => {
    store.set(`${BRANCH_SECRETS}/b1`, { petpoojaStoreId: "135148", petpoojaRestId: "oldcode1" });
    store.set("branches/b1", { name: "Surat", petpoojaRestId: "dzk8i3gy" });
    await mirrorAndStripBranchSecrets("b1", null, store.get("branches/b1"));
    expect(store.get(`${BRANCH_SECRETS}/b1`)).toMatchObject({
      petpoojaStoreId: "135148",
      petpoojaRestId: "dzk8i3gy",
    });
    expect((await loadBranchSecrets("b1")).petpoojaStoreId).toBe("135148");
  });

  it("coerces a numeric carried binding to strings on both canonical fields", async () => {
    store.set("branches/b1", { name: "Surat", petpoojaStoreId: 135148 });
    await mirrorAndStripBranchSecrets("b1", null, store.get("branches/b1"));
    const secret = store.get(`${BRANCH_SECRETS}/b1`);
    expect(secret.petpoojaStoreId).toBe("135148");
    expect(typeof secret.petpoojaStoreId).toBe("string");
    expect(secret.petpoojaRestId).toBe("135148");
    expect((await loadBranchSecrets("b1")).petpoojaStoreId).toBe("135148");
  });

  it("runs the uniqueness check through a caller-supplied reader (tx-aware) and refuses before stripping", async () => {
    store.set("branch_secrets/b_other", { petpoojaStoreId: 135148 });
    store.set("branches/b1", { name: "Surat", petpoojaStoreId: "135148" });
    const readerQueries: unknown[] = [];
    const reader = {
      get: async (target: any) => {
        if (!target?.path) readerQueries.push(target);
        return target.get();
      },
    };
    await expect(
      mirrorAndStripBranchSecrets("b1", null, store.get("branches/b1"), { reader })
    ).rejects.toThrow(/already linked to another branch \(b_other\)/);
    expect(readerQueries.length).toBeGreaterThan(0);
    expect(writes).toHaveLength(0);
    expect(store.get("branches/b1")).toMatchObject({ petpoojaStoreId: "135148" });
  });
});

describe("canonicalOutletBindingPatch (pure)", () => {
  it("accepts equal and alias pairs, rejects same-form pairs", () => {
    expect(canonicalOutletBindingPatch("pp_same", "pp_same", "", "")).toEqual({
      petpoojaStoreId: "pp_same",
      petpoojaRestId: "pp_same",
    });
    expect(canonicalOutletBindingPatch(135148, "dzk8i3gy", "", "")).toEqual({
      petpoojaStoreId: "135148",
      petpoojaRestId: "dzk8i3gy",
    });
    expect(() => canonicalOutletBindingPatch("pp_a", "pp_b", "", "")).toThrow(/Conflicting/);
    expect(() => canonicalOutletBindingPatch("135148", "246810", "", "")).toThrow(/Conflicting/);
  });

  it("single-field: resets both when no sibling, preserves alias sibling, refuses stale same-form sibling", () => {
    expect(canonicalOutletBindingPatch("", "rest_new", "", "")).toEqual({
      petpoojaStoreId: "rest_new",
      petpoojaRestId: "rest_new",
    });
    expect(canonicalOutletBindingPatch("", "dzk8i3gy", "135148", "oldcode1")).toEqual({
      petpoojaRestId: "dzk8i3gy",
    });
    expect(() => canonicalOutletBindingPatch("", "new_alpha", "old_alpha", "")).toThrow(
      /Conflicting/
    );
    expect(canonicalOutletBindingPatch("", "", "old_alpha", "old_alpha")).toEqual({});
  });
});

describe("extract / strip helpers", () => {
  it("extract takes only the moved keys", () => {
    expect(
      extractBranchSecrets({
        name: "x",
        petpoojaStoreId: "pp",
        petpoojaRestId: "rest_pp",
        restIDs: ["a"],
        petpooja: {},
        razorpayAccountId: "acc_1",
      })
    ).toEqual({ petpoojaStoreId: "pp", petpoojaRestId: "rest_pp", restIDs: ["a"], petpooja: {} });
  });

  it("strip covers every secret key that is present, including the retired one", () => {
    const patch = branchSecretStripPatch({
      name: "x",
      petpooja: {},
      petpoojaStoreId: "pp",
      petpoojaRestId: "rest_pp",
      restIDs: [],
      razorpayAccountId: "acc_1",
    });
    expect(Object.keys(patch).sort()).toEqual([
      "petpooja",
      "petpoojaRestId",
      "petpoojaStoreId",
      "razorpayAccountId",
      "restIDs",
    ]);
    expect(patch.name).toBeUndefined();
  });

  it("strips bank fields planted on a branch and does NOT mirror them", async () => {
    const planted = {
      name: "Surat",
      beneficiaryName: "Franchisee",
      accountNumber: "1234567890123456",
      ifsc: "HDFC0001234",
      fundAccountId: "fa_stale",
      bankUpdatedAt: "2026-01-01T00:00:00Z",
      bankUpdatedByUid: "uid_brand",
    };
    store.set("branches/b1", planted);
    const result = await mirrorAndStripBranchSecrets("b1", null, store.get("branches/b1"));
    expect(result.stripped.sort()).toEqual([
      "accountNumber",
      "bankUpdatedAt",
      "bankUpdatedByUid",
      "beneficiaryName",
      "fundAccountId",
      "ifsc",
    ]);
    expect(result.mirrored).toEqual([]); // only the validated endpoint writes them
    expect(store.get("branch_secrets/b1")).toBeUndefined();
    for (const key of BRANCH_SECRET_FIELDS) {
      expect(store.get("branches/b1")?.[key]).toBeUndefined();
    }
    expect(store.get("branches/b1").name).toBe("Surat");
  });

  it("mirrors petpoojaRestId but NEVER bank fields from the same legacy branch", async () => {
    const planted = {
      name: "Surat",
      petpoojaRestId: "rest_legacy_2",
      beneficiaryName: "Franchisee",
      accountNumber: "1234567890123456",
      ifsc: "HDFC0001234",
    };
    store.set("branches/b1", planted);
    const result = await mirrorAndStripBranchSecrets("b1", null, store.get("branches/b1"));

    expect(result.mirrored).toContain("petpoojaRestId");
    expect(result.mirrored).not.toContain("accountNumber");
    expect(result.mirrored).not.toContain("ifsc");
    expect(result.stripped).toEqual(
      expect.arrayContaining(["petpoojaRestId", "beneficiaryName", "accountNumber", "ifsc"])
    );
    expect(store.get("branch_secrets/b1")).toMatchObject({ petpoojaRestId: "rest_legacy_2" });
    expect(store.get("branch_secrets/b1").accountNumber).toBeUndefined();
    for (const key of BRANCH_SECRET_FIELDS) {
      expect(store.get("branches/b1")?.[key]).toBeUndefined();
    }
  });
});
