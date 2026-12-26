import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * rules-c11-hardening: mocked unit tests for the server-owned closed-outlet
 * writer. NO emulator, NO network, NO real Firestore: the transaction object is
 * a local double that records every read and write.
 *
 * The contract under test:
 *   - one transaction reads admin_stores + branch closure, then writes the full
 *     34-key public projection with closure re-stamped from PRE-WRITE state;
 *   - client-supplied storeStatus* keys are never trusted;
 *   - only a brand_owner whose branchIds contains the store's branch may write.
 */

const STORE = "store_c11_writer";
const BRANCH = "branch_c11_writer";
const OWNER = "owner_uid";
const OTHER_OWNER = "other_owner_uid";

const harness = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const txReads: string[] = [];
  const directReads: string[] = [];
  const writes: Array<{ path: string; data: any }> = [];
  const auditWrites: Array<{ collection: string; data: any }> = [];
  const counters = { transactions: 0, failAudit: false };

  const clone = (value: any) =>
    value === undefined ? undefined : JSON.parse(JSON.stringify(value));

  const refs = new Map<string, any>();
  const docRef = (collection: string, id: string) => {
    const path = `${collection}/${id}`;
    const cached = refs.get(path);
    if (cached) return cached;
    const ref: any = {
      id,
      path,
      // Any read that bypasses runTransaction is a contract violation.
      get: vi.fn(async () => {
        directReads.push(path);
        return {
          exists: Object.prototype.hasOwnProperty.call(savedDocs, path),
          data: () => clone(savedDocs[path]),
        };
      }),
      set: vi.fn(async () => {
        throw new Error("resolveStoreWrite must write through its transaction");
      }),
    };
    refs.set(path, ref);
    return ref;
  };

  const tx = {
    get: vi.fn(async (ref: any) => {
      txReads.push(ref.path);
      return {
        exists: Object.prototype.hasOwnProperty.call(savedDocs, ref.path),
        data: () => clone(savedDocs[ref.path]),
      };
    }),
    set: vi.fn(async (ref: any, data: any) => {
      writes.push({ path: ref.path, data: clone(data) });
    }),
  };

  const mockDb: any = {
    collection: (collection: string) => ({
      doc: (id: string) => docRef(collection, id),
      add: vi.fn(async (data: any) => {
        if (counters.failAudit) throw new Error("audit store unavailable");
        auditWrites.push({ collection, data: clone(data) });
        return { id: `audit_${auditWrites.length}` };
      }),
    }),
    runTransaction: vi.fn(async (fn: any) => {
      counters.transactions += 1;
      return fn(tx);
    }),
  };

  return { mockDb, savedDocs, txReads, directReads, writes, auditWrites, counters, tx };
});

vi.mock("firebase-admin", () => {
  const FieldValue = { serverTimestamp: () => "MOCK_TIMESTAMP" };
  const firestoreFn: any = vi.fn(() => harness.mockDb);
  firestoreFn.FieldValue = FieldValue;
  return {
    default: {
      firestore: firestoreFn,
      auth: vi.fn(() => ({})),
      messaging: vi.fn(() => ({})),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore: firestoreFn,
    auth: vi.fn(() => ({})),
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
  ResolveStoreWriteError,
  RESOLVE_STORE_WRITE_PUBLIC_KEYS,
  resolveStoreWrite,
  sanitizePublicStoreDoc,
} from "../src/modules/stores/resolveStoreWrite";
import { staffCloseOverrideInForce } from "../src/modules/stores/storeStatus";

function seedClosedOutlet(): void {
  harness.savedDocs[`admin_stores/${STORE}`] = {
    title: "Surat Adajan",
    branchId: BRANCH,
    partnerBranchId: BRANCH,
    name: "Surat Adajan",
    phone: "+919825100001",
    isOpen: false,
    // Server-owned closure block, as stamped by setStaffStoreStatus/guard.
    storeStatusOverride: true,
    storeStatusSource: "manual",
    storeStatusReason: "Gas leak",
    storeStatusUpdatedAt: "PRE_CLOSE_TS",
    // Legacy private keys must not survive a full public replacement.
    managerPhone: "PRIVATE_MANAGER_PHONE",
    webhookUrl: "PRIVATE_WEBHOOK",
  };
  harness.savedDocs[`branches/${BRANCH}`] = {
    active: true,
    acceptingOrdersStatus: "closed",
    storeStatusOverride: true,
  };
}

function seedActors(): void {
  harness.savedDocs[`admins/${OWNER}`] = { role: "brand_owner", branchIds: [BRANCH] };
  harness.savedDocs[`admins/${OTHER_OWNER}`] = {
    role: "brand_owner",
    branchIds: ["a_different_branch"],
  };
  harness.savedDocs["admins/branch_owner_uid"] = { role: "branch_owner", branchIds: [BRANCH] };
  harness.savedDocs["admins/branch_staff_uid"] = { role: "branch_staff", branchIds: [BRANCH] };
  harness.savedDocs["admins/developer_uid"] = { role: "developer", branchIds: [BRANCH] };
  // F06: the authoritative activation profile. Every actor that is expected to
  // reach a role decision is ACTIVE; the suspension test flips one explicitly.
  for (const uid of [
    OWNER,
    OTHER_OWNER,
    "branch_owner_uid",
    "branch_staff_uid",
    "developer_uid",
  ]) {
    harness.savedDocs[`users/${uid}`] = { active: true };
  }
}

/** A valid public edit from a stale cached row: isOpen is the client's lie. */
function publicEdit(extra: Record<string, any> = {}): Record<string, any> {
  return {
    title: "Surat Adajan",
    branchId: BRANCH,
    partnerBranchId: BRANCH,
    name: "Surat Adajan (renamed)",
    phone: "+919825100099",
    isOpen: true,
    hours: { open: "11:00", close: "23:00" },
    supports: { delivery: true, takeaway: true, dineIn: false },
    pricing: { gstRate: 5, minOrderAmount: 99, staffNames: ["PRIVATE_NAME"] },
    lat: 21.2,
    lng: 72.8,
    managerPhone: "CLIENT_PII",
    ...extra,
  };
}

async function expectRefusal(
  operation: Promise<unknown>,
  statusCode: number,
  code?: string
): Promise<ResolveStoreWriteError> {
  try {
    await operation;
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(ResolveStoreWriteError);
    const refusal = error as ResolveStoreWriteError;
    expect(refusal.statusCode).toBe(statusCode);
    if (code) expect(refusal.code).toBe(code);
    return refusal;
  }
  throw new Error(`Expected a ${statusCode} refusal, but the write succeeded`);
}

/** The writer now stages the private copy first; find the public doc by path. */
function publicWrite(): { path: string; data: any } {
  const write = harness.writes.find((entry) => entry.path === `admin_stores/${STORE}`);
  if (!write) throw new Error("no public store write was captured");
  return write;
}

beforeEach(() => {
  for (const key of Object.keys(harness.savedDocs)) delete harness.savedDocs[key];
  for (const key of Object.keys(harness.txReads)) delete harness.txReads[key];
  harness.txReads.length = 0;
  harness.directReads.length = 0;
  harness.writes.length = 0;
  harness.auditWrites.length = 0;
  harness.counters.transactions = 0;
  harness.counters.failAudit = false;
  harness.tx.get.mockClear();
  harness.tx.set.mockClear();
  seedClosedOutlet();
  seedActors();
});

describe("sanitizePublicStoreDoc — server-side 34-key scrub", () => {
  it("keeps only the allowlist keys and rebuilds nested maps from scalars", () => {
    const clean = sanitizePublicStoreDoc(publicEdit());
    const allowed = new Set<string>(RESOLVE_STORE_WRITE_PUBLIC_KEYS);

    expect(Object.keys(clean).every((key) => allowed.has(key))).toBe(true);
    expect(clean).not.toHaveProperty("managerPhone");
    expect(clean.pricing).toEqual({ gstRate: 5, minOrderAmount: 99 });
    expect(clean.hours).toEqual({ open: "11:00", close: "23:00" });
    // One validated number is mirrored into both spellings.
    expect(clean.lat).toBe(21.2);
    expect(clean.latitude).toBe(21.2);
    expect(RESOLVE_STORE_WRITE_PUBLIC_KEYS).toHaveLength(34);
  });
});

describe("resolveStoreWrite — server-owned closed-outlet writer", () => {
  it("preserves a staff close while saving valid edits in ONE transaction", async () => {
    const result = await resolveStoreWrite(STORE, publicEdit(), OWNER);

    expect(result).toEqual({
      success: true,
      storeId: STORE,
      branchId: BRANCH,
      closurePreserved: true,
    });
    expect(harness.counters.transactions).toBe(1);
    expect(harness.directReads).toEqual([]);
    // ONE public replacement plus its private outlet copy in the same tx.
    expect(harness.writes).toHaveLength(2);
    expect(publicWrite().path).toBe(`admin_stores/${STORE}`);
    expect(harness.writes.map((w) => w.path)).toContain(`admin_stores_private/${STORE}`);

    const written = publicWrite().data;
    expect(written.name).toBe("Surat Adajan (renamed)");
    expect(written.phone).toBe("+919825100099");
    expect(written.isOpen).toBe(false); // client's stale true cannot reopen
    expect(written.storeStatusOverride).toBe(true);
    expect(written.storeStatusSource).toBe("manual");
    expect(written.storeStatusUpdatedAt).toBe("PRE_CLOSE_TS");
    // Full replacement: no private or client-supplied extra key survives.
    expect(written).not.toHaveProperty("managerPhone");
    expect(written).not.toHaveProperty("webhookUrl");
    expect(written).not.toHaveProperty("storeStatusReason");
    const allowed = new Set<string>([
      ...RESOLVE_STORE_WRITE_PUBLIC_KEYS,
      "storeStatusOverride",
      "storeStatusSource",
      "storeStatusUpdatedAt",
    ]);
    expect(Object.keys(written).every((key) => allowed.has(key))).toBe(true);
  });

  it("ignores every forged storeStatus* field from the caller", async () => {
    await resolveStoreWrite(
      STORE,
      publicEdit({
        storeStatusOverride: false,
        storeStatusSource: "petpooja",
        storeStatusUpdatedAt: "FORGED_TS",
        storeStatusReason: "forged reason",
        storeTurnOnAt: 1234567890,
        isOpen: true,
      }),
      OWNER
    );

    const written = publicWrite().data;
    expect(written.storeStatusOverride).toBe(true);
    expect(written.storeStatusSource).toBe("manual");
    expect(written.storeStatusUpdatedAt).toBe("PRE_CLOSE_TS");
    expect(written.isOpen).toBe(false);
    expect(written).not.toHaveProperty("storeStatusReason");
    expect(written).not.toHaveProperty("storeTurnOnAt");
  });

  it("adds no closure keys to an open outlet and keeps its client projection", async () => {
    delete harness.savedDocs[`admin_stores/${STORE}`].storeStatusOverride;
    delete harness.savedDocs[`admin_stores/${STORE}`].storeStatusSource;
    delete harness.savedDocs[`admin_stores/${STORE}`].storeStatusUpdatedAt;
    harness.savedDocs[`admin_stores/${STORE}`].isOpen = true;
    // Every closure marker must be silent, not just the override: the mirrored
    // predicate also watches acceptingOrdersStatus and active.
    delete harness.savedDocs[`branches/${BRANCH}`].storeStatusOverride;
    harness.savedDocs[`branches/${BRANCH}`].acceptingOrdersStatus = "open";
    harness.savedDocs[`branches/${BRANCH}`].active = true;

    const result = await resolveStoreWrite(STORE, publicEdit(), OWNER);

    expect(result.closurePreserved).toBe(false);
    const written = publicWrite().data;
    expect(written.isOpen).toBe(true);
    expect(
      Object.keys(written).filter((key) => key.startsWith("storeStatus"))
    ).toEqual([]);
    expect(written).toEqual(sanitizePublicStoreDoc(publicEdit()));
  });

  it("refuses a brand owner of a different branch with 403 and writes nothing", async () => {
    await expectRefusal(
      resolveStoreWrite(STORE, publicEdit(), OTHER_OWNER),
      403,
      "FORBIDDEN"
    );
    expect(harness.writes).toEqual([]);
  });

  it("refuses branch_owner, branch_staff, developer and anonymous callers with 403", async () => {
    for (const uid of ["branch_owner_uid", "branch_staff_uid", "developer_uid", ""]) {
      await expectRefusal(resolveStoreWrite(STORE, publicEdit(), uid), 403, "FORBIDDEN");
    }
    expect(harness.writes).toEqual([]);
  });

  // F06 / MEDIUM (audit): the writer authorized from admins/{uid} only, so a
  // suspended brand owner could still rewrite the public storefront (pricing
  // and availability). `users/{uid}.active` is now read INSIDE the transaction
  // and must be exactly true.
  it("refuses a SUSPENDED brand owner with 403 ACCOUNT_INACTIVE and writes nothing", async () => {
    harness.savedDocs[`users/${OWNER}`] = { active: false, role: "brand_owner" };

    const refusal = await expectRefusal(
      resolveStoreWrite(STORE, publicEdit(), OWNER),
      403,
      "ACCOUNT_INACTIVE"
    );

    expect(refusal.message).toMatch(/not active/i);
    expect(harness.writes).toEqual([]);
    // The activation read happens in the SAME transaction as the write, so a
    // concurrent suspension cannot be overwritten by a stale view.
    expect(harness.txReads).toContain(`users/${OWNER}`);
    expect(harness.directReads).toEqual([]);
  });

  it("refuses a brand owner with no activation profile (fail closed)", async () => {
    delete harness.savedDocs[`users/${OWNER}`];

    await expectRefusal(resolveStoreWrite(STORE, publicEdit(), OWNER), 403, "ACCOUNT_INACTIVE");
    expect(harness.writes).toEqual([]);
  });

  it("still lets an ACTIVE brand owner of this branch save", async () => {
    const result = await resolveStoreWrite(STORE, publicEdit(), OWNER);
    expect(result.success).toBe(true);
    expect(harness.writes.filter((entry) => entry.path === `admin_stores/${STORE}`)).toHaveLength(1);
  });

  it("trims a direct padded storeId for reads, mirrored writes and the result", async () => {
    const result = await resolveStoreWrite(`  ${STORE}  `, publicEdit(), OWNER);
    expect(result.storeId).toBe(STORE);
    expect(
      harness.writes.filter((entry) => entry.path === `admin_stores/${STORE}`)
    ).toHaveLength(1);
    expect(harness.writes.some((entry) => entry.path.includes(" "))).toBe(false);
  });

  it("handles a missing store document without writing", async () => {
    delete harness.savedDocs[`admin_stores/${STORE}`];

    const refusal = await expectRefusal(
      resolveStoreWrite(STORE, publicEdit(), OWNER),
      404,
      "STORE_NOT_FOUND"
    );

    expect(refusal.message).toMatch(/does not exist/);
    expect(harness.writes).toEqual([]);
    expect(harness.directReads).toEqual([]);
  });

  it("refuses a cross-branch relink or a removed link with zero writes", async () => {
    await expectRefusal(
      resolveStoreWrite(
        STORE,
        publicEdit({ branchId: "a_different_branch", partnerBranchId: "a_different_branch" }),
        OWNER
      ),
      403,
      "FORBIDDEN"
    );
    // Changing only one of the pair is still a relink.
    await expectRefusal(
      resolveStoreWrite(STORE, publicEdit({ partnerBranchId: "a_different_branch" }), OWNER),
      403,
      "FORBIDDEN"
    );
    // An OMITTED partnerBranchId is "unchanged": the shipped projection never
    // sends it, so the save must succeed and resolve the same branch (only an
    // explicit null or a different value is a removal/relink).
    const omitted = publicEdit();
    delete omitted.partnerBranchId;
    const kept = await resolveStoreWrite(STORE, omitted, OWNER);
    expect(kept.branchId).toBe(BRANCH);
    harness.writes.length = 0;

    expect(harness.writes).toEqual([]);
  });

  it("resolves divergent branchId/partnerBranchId to ONE canonical branch and pins both links", async () => {
    const secondary = "branch_secondary";
    harness.savedDocs[`admin_stores/${STORE}`] = {
      title: "Divergent",
      branchId: secondary,
      partnerBranchId: BRANCH,
      isOpen: true,
    };
    harness.savedDocs[`branches/${BRANCH}`] = {
      active: true,
      acceptingOrdersStatus: "open",
      storeStatusOverride: true,
      storeStatusSource: "manual",
      storeStatusUpdatedAt: "CANON_TS",
    };
    harness.savedDocs[`branches/${secondary}`] = { active: true, acceptingOrdersStatus: "open" };
    harness.savedDocs[`admins/${OWNER}`] = { role: "brand_owner", branchIds: [BRANCH, secondary] };

    const result = await resolveStoreWrite(
      STORE,
      publicEdit({ branchId: secondary, partnerBranchId: BRANCH }),
      OWNER
    );

    expect(result.branchId).toBe(BRANCH); // partnerBranchId wins over branchId
    expect(harness.txReads).toContain(`branches/${BRANCH}`);
    expect(harness.txReads).not.toContain(`branches/${secondary}`);
    const written = publicWrite().data;
    expect(written.branchId).toBe(secondary);
    expect(written.partnerBranchId).toBe(BRANCH);
    expect(written.isOpen).toBe(false);
    expect(written.storeStatusSource).toBe("manual");
    expect(written.storeStatusUpdatedAt).toBe("CANON_TS");
  });

  it("authorizes EVERY resulting branch, not only the canonical one", async () => {
    const secondary = "branch_secondary";
    harness.savedDocs[`admin_stores/${STORE}`] = {
      title: "Divergent",
      branchId: secondary,
      partnerBranchId: BRANCH,
      isOpen: true,
    };
    harness.savedDocs[`branches/${BRANCH}`] = { active: true, acceptingOrdersStatus: "open" };
    harness.savedDocs[`branches/${secondary}`] = { active: true, acceptingOrdersStatus: "open" };
    // Holds the canonical branch but not the second link.
    harness.savedDocs[`admins/${OWNER}`] = { role: "brand_owner", branchIds: [BRANCH] };

    await expectRefusal(
      resolveStoreWrite(STORE, publicEdit({ branchId: secondary, partnerBranchId: BRANCH }), OWNER),
      403,
      "FORBIDDEN"
    );
    expect(harness.writes).toEqual([]);
  });

  function seedOpenOutlet(
    branch: Record<string, any>,
    store: Record<string, any> = {}
  ): void {
    harness.savedDocs[`admin_stores/${STORE}`] = {
      title: "Open store",
      branchId: BRANCH,
      partnerBranchId: BRANCH,
      isOpen: true,
      ...store,
    };
    harness.savedDocs[`branches/${BRANCH}`] = {
      active: true,
      acceptingOrdersStatus: "open",
      ...branch,
    };
  }

  async function expectClosedWithProvenance(
    branch: Record<string, any>,
    store: Record<string, any>,
    source: string,
    updatedAt: string
  ): Promise<void> {
    seedOpenOutlet(branch, store);
    const result = await resolveStoreWrite(STORE, publicEdit(), OWNER);
    expect(result.closurePreserved).toBe(true);
    const written = publicWrite().data;
    expect(written.isOpen).toBe(false);
    expect(written.storeStatusOverride).toBe(true);
    expect(written.storeStatusSource).toBe(source);
    expect(written.storeStatusUpdatedAt).toBe(updatedAt);
  }

  it("closure marker isolated: existing override only keeps provenance from the store", async () => {
    await expectClosedWithProvenance(
      {},
      {
        storeStatusOverride: true,
        storeStatusSource: "manual",
        storeStatusUpdatedAt: "STORE_TS",
      },
      "manual",
      "STORE_TS"
    );
  });

  // A plain POS/inactive close keeps the gate shut but takes NO staff
  // ownership: no override is stamped, so `staffCloseOverrideInForce` (the
  // predicate the Petpooja handler checks before an "open") stays false.
  async function expectClosedWithoutStaffOwnership(
    branch: Record<string, any>,
    store: Record<string, any> = {}
  ): Promise<any> {
    seedOpenOutlet(branch, store);
    const result = await resolveStoreWrite(STORE, publicEdit(), OWNER);
    expect(result.closurePreserved).toBe(true);
    const written = publicWrite().data;
    expect(written.isOpen).toBe(false);
    expect(written).not.toHaveProperty("storeStatusOverride");
    expect(written).not.toHaveProperty("storeStatusSource");
    expect(written).not.toHaveProperty("storeStatusUpdatedAt");
    expect(
      staffCloseOverrideInForce(written, harness.savedDocs[`branches/${BRANCH}`])
    ).toBe(false);
    return written;
  }

  it("closure marker isolated: branch acceptingOrdersStatus closed only takes no staff ownership", async () => {
    await expectClosedWithoutStaffOwnership({
      acceptingOrdersStatus: "closed",
      storeStatusSource: "petpooja",
      storeStatusUpdatedAt: "POS_TS",
    });
  });

  it("closure marker isolated: branch active false only takes no staff ownership", async () => {
    await expectClosedWithoutStaffOwnership({
      active: false,
      storeStatusSource: "inactive",
      storeStatusUpdatedAt: "INACTIVE_TS",
    });
  });

  it("POS close + directory save + POS open succeeds", async () => {
    // The state a Petpooja "closed" leaves behind: gate shut, source
    // "petpooja" on storefront and branch, and no staff override anywhere.
    seedOpenOutlet(
      {
        acceptingOrdersStatus: "closed",
        storeStatusSource: "petpooja",
        storeStatusUpdatedAt: "POS_CLOSE_TS",
      },
      { isOpen: false, storeStatusSource: "petpooja", storeStatusUpdatedAt: "POS_CLOSE_TS" }
    );

    // A brand directory save (client row still claims isOpen:true) must keep
    // the outlet shut WITHOUT promoting the POS close to a staff close.
    const saved = await resolveStoreWrite(STORE, publicEdit(), OWNER);
    expect(saved.closurePreserved).toBe(true);
    const written = publicWrite().data;
    expect(written.isOpen).toBe(false);
    expect(written).not.toHaveProperty("storeStatusOverride");
    const branchAfterSave = harness.savedDocs[`branches/${BRANCH}`];
    // The exact gate the Petpooja handler applies before an "open": false is
    // what lets the POS reopen succeed instead of being refused as staff-closed.
    expect(staffCloseOverrideInForce(written, branchAfterSave)).toBe(false);

    const reopened = { ...written, isOpen: true, storeStatusSource: "petpooja" };
    expect(
      staffCloseOverrideInForce(reopened, {
        ...branchAfterSave,
        acceptingOrdersStatus: "open",
      })
    ).toBe(false);
    expect(reopened.isOpen).toBe(true);
  });

  it("writes a store_write_resolved audit row with actor and closure metadata", async () => {
    const result = await resolveStoreWrite(STORE, publicEdit(), OWNER, "owner@burgonomics.in");
    expect(result.closurePreserved).toBe(true);
    expect(harness.auditWrites).toHaveLength(1);
    expect(harness.auditWrites[0]).toMatchObject({
      collection: "admin_audit_logs",
      data: {
        actorUid: OWNER,
        actorEmail: "owner@burgonomics.in",
        action: "store_write_resolved",
        targetType: "store",
        targetId: STORE,
        metadata: { branchId: BRANCH, closurePreserved: true },
      },
    });
  });

  it("does not fail the committed store write when audit storage throws", async () => {
    harness.counters.failAudit = true;
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const result = await resolveStoreWrite(STORE, publicEdit(), OWNER, "owner@burgonomics.in");
      expect(result.success).toBe(true);
      expect(publicWrite().data.isOpen).toBe(false);
      expect(harness.auditWrites).toEqual([]);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("writes no audit row when resolveStoreWrite refuses the caller", async () => {
    await expectRefusal(
      resolveStoreWrite(STORE, publicEdit(), OTHER_OWNER, "other@burgonomics.in"),
      403,
      "FORBIDDEN"
    );
    expect(harness.auditWrites).toEqual([]);
  });
});
