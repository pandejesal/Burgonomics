import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Private-first outlet ids: the single server read path and the mirror writer.
 * NO emulator: a local Firestore double records every read/write.
 */

const harness = vi.hoisted(() => {
  const DELETE_SENTINEL = "DELETE_SENTINEL";
  const docs: Record<string, any> = {};
  const reads: string[] = [];
  const writes: Array<{ path: string; data: any; options: any }> = [];
  const queryReads: string[] = [];
  const failPrivate = { value: false };
  const failPrivateQuery = { value: false };
  const failMirrorOnce = { value: false };

  const docRef = (path: string) => ({
    path,
    id: path.slice(path.indexOf("/") + 1),
    get: async () => {
      reads.push(path);
      if (failPrivate.value && path.startsWith("admin_stores_private/")) {
        throw new Error("private unavailable");
      }
      return {
        exists: Object.prototype.hasOwnProperty.call(docs, path),
        data: () => (docs[path] ? { ...docs[path] } : undefined),
      };
    },
    set: async (data: any, options: any) => {
      reads.push(`SET:${path}`);
      if (path.startsWith("admin_stores_private/") && failMirrorOnce.value) {
        failMirrorOnce.value = false;
        throw new Error("mirror unavailable");
      }
      writes.push({ path, data, options });
      const next = { ...(docs[path] || {}) };
      for (const [key, value] of Object.entries(data)) {
        if (value === DELETE_SENTINEL) delete next[key];
        else next[key] = value;
      }
      docs[path] = next;
    },
  });

  const mockDb: any = {
    collection: (collection: string) => ({
      doc: (id: string) => docRef(`${collection}/${id}`),
      where: (field: string, _op: string, value: string) => ({
        limit: (_n: number) => ({
          get: async () => {
            if (failPrivateQuery.value && collection === "admin_stores_private") {
              throw new Error("private unavailable");
            }
            queryReads.push(`${collection}.${field}=${value}`);
            const matches = Object.keys(docs)
              .filter((key) => key.startsWith(`${collection}/`))
              .filter((key) => docs[key]?.[field] === value)
              .map((key) => ({ id: key.slice(collection.length + 1) }));
            return { docs: matches };
          },
        }),
      }),
    }),
  };

  const writer = {
    set: vi.fn(async (ref: any, data: any, options: any) => {
      writes.push({ path: ref.path, data, options });
    }),
  };

  return { docs, reads, writes, queryReads, failPrivate, failPrivateQuery, failMirrorOnce, mockDb, writer, DELETE_SENTINEL };
});

vi.mock("firebase-admin", () => {
  const FieldValue = { serverTimestamp: () => "MOCK_TIMESTAMP", delete: () => harness.DELETE_SENTINEL };
  const firestoreFn: any = vi.fn(() => harness.mockDb);
  firestoreFn.FieldValue = FieldValue;
  return {
    default: {
      firestore: firestoreFn, auth: vi.fn(() => ({})), messaging: vi.fn(() => ({})),
      initializeApp: vi.fn(), apps: [{ name: "mock" }],
    },
    firestore: firestoreFn, auth: vi.fn(() => ({})), messaging: vi.fn(() => ({})),
    initializeApp: vi.fn(), apps: [{ name: "mock" }],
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

import {
  branchSecretRestIdPatch,
  findStoreIdsByPrivateOutletId,
  loadPrivateStoreOutletIds,
  mirrorStoreOutletIds,
  PrivateOutletLookupError,
  privateOutletIdPatch,
  readOutletIdFields,
  resolveStoreOutletIds,
} from "../src/modules/stores/privateOutletIds";
import { mirrorFromEvent } from "../src/modules/stores/outletIdMirror";

beforeEach(() => {
  for (const key of Object.keys(harness.docs)) delete harness.docs[key];
  harness.reads.length = 0;
  harness.writes.length = 0;
  harness.queryReads.length = 0;
  harness.failPrivate.value = false;
  harness.failPrivateQuery.value = false;
  harness.failMirrorOnce.value = false;
  harness.writer.set.mockClear();
});

describe("resolveStoreOutletIds", () => {
  it("prefers BOTH private values when the copies agree", async () => {
    harness.docs["admin_stores_private/store_1"] = {
      partnerBranchId: "private_branch", petpoojaRestId: "PRIVATE_REST",
    };
    const result = await resolveStoreOutletIds("store_1", {
      partnerBranchId: "private_branch", petpoojaRestId: "PRIVATE_REST",
    });
    expect(result).toMatchObject({
      branchId: "private_branch", restId: "PRIVATE_REST",
      branchSource: "private", restSource: "private", privateFound: true,
    });
    expect(harness.reads).toEqual(["admin_stores_private/store_1"]);
  });

  it("falls back field-by-field to the still-public document", async () => {
    harness.docs["admin_stores_private/store_2"] = { partnerBranchId: "private_branch" };
    const result = await resolveStoreOutletIds("store_2", { petpoojaRestId: "PUBLIC_REST" });
    expect(result).toMatchObject({
      branchId: "private_branch", restId: "PUBLIC_REST",
      branchSource: "private", restSource: "public",
    });
  });

  it("reports none for an unlinked store and ignores non-string values", async () => {
    const result = await resolveStoreOutletIds("store_3", {
      partnerBranchId: 42, petpoojaRestId: { nested: "x" },
    });
    expect(result.branchId).toBeUndefined();
    expect(result.restId).toBeUndefined();
    expect(result.branchSource).toBe("none");
    expect(readOutletIdFields({ partnerBranchId: "  ", petpoojaRestId: " ok " })).toEqual({
      branchId: undefined, restId: "ok",
    });
  });

  it("treats a NUMERIC restId as a usable binding (shared normaliser), branch link stays string-only", async () => {
    expect(readOutletIdFields({ partnerBranchId: 42, petpoojaRestId: 135148 })).toEqual({
      branchId: undefined, restId: "135148",
    });
    const result = await resolveStoreOutletIds("store_num", { petpoojaRestId: 135148 });
    expect(result.restId).toBe("135148");
    expect(result.restSource).toBe("public");
  });

  it("does not flag a numeric private restId stale against its string public form", async () => {
    harness.docs["admin_stores_private/store_num2"] = {
      partnerBranchId: "branch_num", petpoojaRestId: 135148,
    };
    const result = await resolveStoreOutletIds("store_num2", {
      partnerBranchId: "branch_num", petpoojaRestId: "135148",
    });
    expect(result).toMatchObject({
      branchId: "branch_num", restId: "135148",
      branchSource: "private", restSource: "private", refreshedPrivateCopy: false,
    });
  });

  it("propagates a typed error when the private read fails (fail closed, no public degrade)", async () => {
    harness.failPrivate.value = true;
    await expect(
      resolveStoreOutletIds("store_4", { partnerBranchId: "public_branch" })
    ).rejects.toBeInstanceOf(PrivateOutletLookupError);
    await expect(loadPrivateStoreOutletIds("store_4")).rejects.toMatchObject({
      code: "PRIVATE_OUTLET_LOOKUP_FAILED",
      storeId: "store_4",
    });
  });
});

describe("private reverse lookup", () => {
  it("propagates a typed error when the private collection query throws", async () => {
    harness.failPrivateQuery.value = true;
    await expect(findStoreIdsByPrivateOutletId("restId", "rest_boom")).rejects.toBeInstanceOf(
      PrivateOutletLookupError
    );
    await expect(findStoreIdsByPrivateOutletId("branchId", "branch_boom")).rejects.toMatchObject({
      code: "PRIVATE_OUTLET_LOOKUP_FAILED",
      field: "partnerBranchId",
    });
  });

  it("queries the private collection by field name and returns ids only", async () => {
    harness.docs["admin_stores_private/store_5"] = { petpoojaRestId: "rest_5" };
    expect(await findStoreIdsByPrivateOutletId("restId", "rest_5")).toEqual(["store_5"]);
    expect(harness.queryReads).toEqual(["admin_stores_private.petpoojaRestId=rest_5"]);
  });

  it("finds NUMERIC-stored restIds by querying BOTH string and numeric forms", async () => {
    harness.docs["admin_stores_private/store_num_rev"] = { petpoojaRestId: 135148 };
    harness.queryReads.length = 0;
    expect(await findStoreIdsByPrivateOutletId("restId", "135148")).toEqual(["store_num_rev"]);
    // Two query shapes (string form + numeric form); both render alike in
    // the harness log, and the numeric shape is what matches the doc.
    expect(harness.queryReads).toEqual([
      "admin_stores_private.petpoojaRestId=135148",
      "admin_stores_private.petpoojaRestId=135148",
    ]);
    expect(await findStoreIdsByPrivateOutletId("restId", 135148)).toEqual(["store_num_rev"]);
    // A string-stored copy resolves from the same wanted value too.
    harness.docs["admin_stores_private/store_str_rev"] = { petpoojaRestId: "999888" };
    expect(await findStoreIdsByPrivateOutletId("restId", "999888")).toEqual(["store_str_rev"]);
  });
});

describe("mirrorStoreOutletIds", () => {
  it("merges both private copies and records the written paths", async () => {
    const paths = await mirrorStoreOutletIds(
      "store_6",
      { partnerBranchId: "branch_6", petpoojaRestId: "rest_6" },
      { writer: harness.writer }
    );
    expect(paths).toEqual(["admin_stores_private/store_6", "branch_secrets/branch_6"]);
    expect(harness.writer.set).toHaveBeenCalledTimes(2);
    expect(harness.writer.set.mock.calls[0][2]).toEqual({ merge: true });
    expect(harness.writer.set.mock.calls[0][1]).toEqual({
      partnerBranchId: "branch_6", petpoojaRestId: "rest_6",
    });
    // Canonical both-field write (#4a): outbound `petpoojaStoreId` AND
    // inbound `petpoojaRestId`, same value, so store-only links resolve
    // on every path.
    expect(harness.writer.set.mock.calls[1][1]).toEqual({
      petpoojaRestId: "rest_6", petpoojaStoreId: "rest_6",
    });
  });

  it("uses the caller's branchId when the public field is already gone", async () => {
    await mirrorStoreOutletIds(
      "store_7",
      { petpoojaRestId: "rest_7" },
      { branchId: "branch_7", writer: harness.writer }
    );
    expect(harness.writer.set.mock.calls[1][0].path).toBe("branch_secrets/branch_7");
  });

  it("writes nothing when there is no private value to copy", async () => {
    expect(await mirrorStoreOutletIds("store_8", { name: "no links" }, { writer: harness.writer })).toEqual([]);
    expect(harness.writer.set).not.toHaveBeenCalled();
  });
});

describe("explicit clears and out-of-order retries", () => {
  it("patch builders emit delete sentinels only for present-but-empty fields", () => {
    expect(privateOutletIdPatch({ partnerBranchId: "", petpoojaRestId: null })).toEqual({
      partnerBranchId: harness.DELETE_SENTINEL,
      petpoojaRestId: harness.DELETE_SENTINEL,
    });
    expect(branchSecretRestIdPatch({ petpoojaRestId: "  " })).toEqual({
      petpoojaRestId: harness.DELETE_SENTINEL,
      petpoojaStoreId: harness.DELETE_SENTINEL,
    });
    expect(branchSecretRestIdPatch({ petpoojaRestId: "rest_9" })).toEqual({
      petpoojaRestId: "rest_9", petpoojaStoreId: "rest_9",
    });
    // Numeric restIds coerce to strings on write (shared normaliser).
    expect(branchSecretRestIdPatch({ petpoojaRestId: 135148 })).toEqual({
      petpoojaRestId: "135148", petpoojaStoreId: "135148",
    });
    expect(privateOutletIdPatch({ petpoojaRestId: 135148 })).toEqual({
      petpoojaRestId: "135148",
    });
    // Absent fields stay absent: a migrated doc must not wipe the private copy.
    expect(privateOutletIdPatch({ name: "x" })).toEqual({});
    expect(branchSecretRestIdPatch({ name: "x" })).toEqual({});
  });

  it("mirror propagates an unlink: private fields and branch_secrets restId are deleted", async () => {
    harness.docs["admin_stores_private/store_clear"] = {
      partnerBranchId: "branch_old", petpoojaRestId: "rest_old",
    };
    harness.docs["branch_secrets/branch_old"] = {
      petpoojaRestId: "rest_old", petpoojaStoreId: "rest_old", other: "keep",
    };
    const paths = await mirrorStoreOutletIds("store_clear", {
      partnerBranchId: "", petpoojaRestId: "",
    });
    expect(paths).toEqual([
      "admin_stores_private/store_clear",
      "branch_secrets/branch_old",
    ]);
    expect(harness.docs["admin_stores_private/store_clear"]).toEqual({});
    expect(harness.docs["branch_secrets/branch_old"]).toEqual({ other: "keep" });
  });

  it("rotation strips BOTH outlet fields from the previous branch's secrets", async () => {
    harness.docs["admin_stores_private/store_rot"] = {
      partnerBranchId: "branch_old", petpoojaRestId: "rest_old",
    };
    // The stale `petpoojaStoreId` survivor is the #4b defect: it kept
    // reverse-resolving (and out-bounding) the old outlet after rotation.
    harness.docs["branch_secrets/branch_old"] = {
      petpoojaRestId: "rest_old", petpoojaStoreId: "rest_old", other: "keep",
    };
    await mirrorStoreOutletIds("store_rot", {
      partnerBranchId: "branch_new", petpoojaRestId: "rest_new",
    });
    expect(harness.docs["branch_secrets/branch_old"]).toEqual({ other: "keep" });
    expect(harness.docs["branch_secrets/branch_new"]).toEqual({
      petpoojaRestId: "rest_new", petpoojaStoreId: "rest_new",
    });
    expect(harness.docs["admin_stores_private/store_rot"]).toEqual({
      partnerBranchId: "branch_new", petpoojaRestId: "rest_new",
    });
  });

  it("a stale retry cannot resurrect ids the current public doc has moved past", async () => {
    harness.docs["admin_stores/store_stale"] = {
      partnerBranchId: "branch_new", petpoojaRestId: "rest_new",
    };
    harness.docs["admin_stores_private/store_stale"] = {
      partnerBranchId: "branch_new", petpoojaRestId: "rest_new",
    };
    const paths = await mirrorStoreOutletIds("store_stale", {
      partnerBranchId: "branch_old", petpoojaRestId: "rest_old",
    });
    expect(paths).toEqual([]);
    expect(harness.docs["admin_stores_private/store_stale"]).toEqual({
      partnerBranchId: "branch_new", petpoojaRestId: "rest_new",
    });
    expect(harness.docs).not.toHaveProperty("branch_secrets/branch_old");
  });

  it("resolve treats an explicit public clear as fresher than the private copy", async () => {
    harness.docs["admin_stores_private/store_unlink"] = {
      partnerBranchId: "branch_old", petpoojaRestId: "rest_old",
    };
    harness.docs["branch_secrets/branch_old"] = { petpoojaRestId: "rest_old" };
    const result = await resolveStoreOutletIds("store_unlink", {
      partnerBranchId: "", petpoojaRestId: null,
    });
    expect(result.branchId).toBeUndefined();
    expect(result.restId).toBeUndefined();
    expect(result.branchSource).toBe("none");
    expect(result.restSource).toBe("none");
    expect(result.refreshedPrivateCopy).toBe(true);
    expect(harness.docs["admin_stores_private/store_unlink"]).toEqual({});
    expect(harness.docs["branch_secrets/branch_old"]).toEqual({});
  });
});

describe("stale private copy", () => {
  const publicDoc = { partnerBranchId: "branch_new", petpoojaRestId: "rest_new" };

  it("serves the fresh public value and repairs the private copy on read", async () => {
    harness.docs["admin_stores_private/store_9"] = {
      partnerBranchId: "branch_old", petpoojaRestId: "rest_old",
    };
    const result = await resolveStoreOutletIds("store_9", publicDoc);
    expect(result).toMatchObject({
      branchId: "branch_new", restId: "rest_new", refreshedPrivateCopy: true,
      branchSource: "public", restSource: "public",
    });
    expect(harness.docs["admin_stores_private/store_9"]).toMatchObject({
      partnerBranchId: "branch_new", petpoojaRestId: "rest_new",
    });
  });

  it("serves the fresh value even when the inline repair fails", async () => {
    harness.docs["admin_stores_private/store_10"] = { partnerBranchId: "branch_old" };
    harness.failMirrorOnce.value = true;
    const result = await resolveStoreOutletIds("store_10", publicDoc);
    expect(result.branchId).toBe("branch_new");
    expect(result.refreshedPrivateCopy).toBe(false);
  });

  it("does not write outside a caller's transaction but still returns fresh ids", async () => {
    harness.docs["admin_stores_private/store_11"] = { partnerBranchId: "branch_old" };
    const reader = { get: (ref: any) => harness.mockDb.collection("admin_stores_private").doc(ref.id).get() };
    const result = await resolveStoreOutletIds("store_11", publicDoc, reader);
    expect(result.branchId).toBe("branch_new");
    expect(harness.writes).toEqual([]);
  });
});

describe("mirror trigger retry contract", () => {
  function event(): any {
    return {
      params: { storeId: "store_12" },
      data: {
        after: {
          exists: true,
          data: () => ({ partnerBranchId: "branch_new", petpoojaRestId: "rest_new" }),
        },
      },
    };
  }

  it("throws on a transient failure so Cloud Functions retries, then succeeds", async () => {
    harness.failMirrorOnce.value = true;
    await expect(mirrorFromEvent(event())).rejects.toThrow(/mirror unavailable/);
    expect(harness.docs).not.toHaveProperty("admin_stores_private/store_12");

    await mirrorFromEvent(event()); // the retry
    expect(harness.docs["admin_stores_private/store_12"]).toEqual({
      partnerBranchId: "branch_new", petpoojaRestId: "rest_new",
    });
    expect(harness.docs["branch_secrets/branch_new"]).toEqual({
      petpoojaRestId: "rest_new", petpoojaStoreId: "rest_new",
    });
  });

  it("rotation cleanup preserves a DIFFERENT live binding on the previous branch", async () => {
    harness.docs["admin_stores_private/store_keep"] = {
      partnerBranchId: "branch_old", petpoojaRestId: "rest_old",
    };
    // Another outlet has since been bound to branch_old: its binding does
    // not carry the removed value, so cleanup must leave it untouched.
    harness.docs["branch_secrets/branch_old"] = {
      petpoojaRestId: "rest_live", petpoojaStoreId: "rest_live", other: "keep",
    };
    await mirrorStoreOutletIds("store_keep", {
      partnerBranchId: "branch_new2", petpoojaRestId: "rest_new2",
    });
    expect(harness.docs["branch_secrets/branch_old"]).toEqual({
      petpoojaRestId: "rest_live", petpoojaStoreId: "rest_live", other: "keep",
    });
    expect(harness.docs["branch_secrets/branch_new2"]).toEqual({
      petpoojaRestId: "rest_new2", petpoojaStoreId: "rest_new2",
    });
  });

  it("refuses to clobber a foreign binding already on the intended branch", async () => {
    harness.docs["branch_secrets/branch_taken"] = {
      petpoojaRestId: "rest_foreign", petpoojaStoreId: "rest_foreign",
    };
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        mirrorStoreOutletIds("store_clobber", {
          partnerBranchId: "branch_taken", petpoojaRestId: "rest_mine",
        })
      ).rejects.toThrow(/already carries a different Petpooja outlet binding/);
    } finally {
      errSpy.mockRestore();
    }
    // Nothing was written: no private copy, no branch_secrets overwrite.
    expect(harness.docs).not.toHaveProperty("admin_stores_private/store_clobber");
    expect(harness.docs["branch_secrets/branch_taken"]).toEqual({
      petpoojaRestId: "rest_foreign", petpoojaStoreId: "rest_foreign",
    });
  });

  it("refuses a rest code another branch already carries (cross-field uniqueness)", async () => {
    harness.docs["branch_secrets/branch_other"] = { petpoojaStoreId: "rest_dup" };
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        mirrorStoreOutletIds("store_dup", {
          partnerBranchId: "branch_mine", petpoojaRestId: "rest_dup",
        })
      ).rejects.toThrow(/already linked to another branch \(branch_other\)/);
    } finally {
      errSpy.mockRestore();
    }
    expect(harness.docs).not.toHaveProperty("admin_stores_private/store_dup");
    expect(harness.docs).not.toHaveProperty("branch_secrets/branch_mine");
  });

  it("allows rotating the SAME store's own previous binding on the same branch", async () => {
    harness.docs["admin_stores_private/store_same"] = {
      partnerBranchId: "branch_same", petpoojaRestId: "rest_v1",
    };
    harness.docs["branch_secrets/branch_same"] = {
      petpoojaRestId: "rest_v1", petpoojaStoreId: "rest_v1",
    };
    await mirrorStoreOutletIds("store_same", {
      partnerBranchId: "branch_same", petpoojaRestId: "rest_v2",
    });
    expect(harness.docs["branch_secrets/branch_same"]).toEqual({
      petpoojaRestId: "rest_v2", petpoojaStoreId: "rest_v2",
    });
  });

  it("coerces a NUMERIC restId to strings in both private copies on mirror", async () => {
    await mirrorStoreOutletIds("store_num_mirror", {
      partnerBranchId: "branch_num_mirror", petpoojaRestId: 135148,
    });
    expect(harness.docs["admin_stores_private/store_num_mirror"]).toEqual({
      partnerBranchId: "branch_num_mirror", petpoojaRestId: "135148",
    });
    expect(harness.docs["branch_secrets/branch_num_mirror"]).toEqual({
      petpoojaRestId: "135148", petpoojaStoreId: "135148",
    });
  });

  it("uniqueness refuses a numeric-stored binding on another branch (string wanted form)", async () => {
    harness.docs["branch_secrets/branch_num_other"] = { petpoojaStoreId: 135148 };
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        mirrorStoreOutletIds("store_num_dup", {
          partnerBranchId: "branch_num_mine", petpoojaRestId: "135148",
        })
      ).rejects.toThrow(/already linked to another branch \(branch_num_other\)/);
    } finally {
      errSpy.mockRestore();
    }
    expect(harness.docs).not.toHaveProperty("admin_stores_private/store_num_dup");
    expect(harness.docs).not.toHaveProperty("branch_secrets/branch_num_mine");
  });

  it("preserves an existing ALIAS PAIR when the wanted restId is one half of it", async () => {
    harness.docs["branch_secrets/branch_alias"] = {
      petpoojaStoreId: "135148", petpoojaRestId: "dzk8i3gy",
    };
    await mirrorStoreOutletIds("store_alias", {
      partnerBranchId: "branch_alias", petpoojaRestId: "dzk8i3gy",
    });
    // Not collapsed to both-fields-one-value: the numeric alias survives.
    expect(harness.docs["branch_secrets/branch_alias"]).toEqual({
      petpoojaStoreId: "135148", petpoojaRestId: "dzk8i3gy",
    });
    expect(harness.docs["admin_stores_private/store_alias"]).toEqual({
      partnerBranchId: "branch_alias", petpoojaRestId: "dzk8i3gy",
    });
  });

  it("runs cross-branch uniqueness through the caller's reader (tx-aware) before writing", async () => {
    harness.docs["branch_secrets/branch_tx_other"] = { petpoojaStoreId: "rest_tx_dup" };
    const queryTargets: unknown[] = [];
    const reader = {
      get: async (target: any) => {
        if (target && !target.path && typeof target.get === "function") {
          queryTargets.push(target);
        }
        return target.get();
      },
    };
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        mirrorStoreOutletIds(
          "store_tx_dup",
          { partnerBranchId: "branch_tx_mine", petpoojaRestId: "rest_tx_dup" },
          { reader }
        )
      ).rejects.toThrow(/already linked to another branch \(branch_tx_other\)/);
    } finally {
      errSpy.mockRestore();
    }
    // The uniqueness queries went through the supplied reader, so a real
    // transaction would register them as reads (concurrent binds retry).
    expect(queryTargets.length).toBeGreaterThan(0);
    expect(harness.docs).not.toHaveProperty("admin_stores_private/store_tx_dup");
    expect(harness.docs).not.toHaveProperty("branch_secrets/branch_tx_mine");
  });
});
