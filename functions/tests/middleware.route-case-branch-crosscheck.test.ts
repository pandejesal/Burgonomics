import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// P1 regressions in core/middleware.ts:
// 1. verifyPetpoojaAuth matched routes case-sensitively, but Express routing
//    is case-insensitive — `/PETPOOJA/WEBHOOK` reached the handler while
//    skipping the outlet-binding guard (handler-invisible outlet alias).
// 2. resolveOrderBranchId trusted the client-writable order.branchId first,
//    so a forged branchId matching the caller's scope authorised an order
//    whose store maps to another branch. It must cross-check the claim
//    against the authoritative stores/{id}.partnerBranchId mapping.

const h = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {
    "stores/str_001": { partnerBranchId: "branch_surat_01" },
  };
  return {
    savedDocs,
    db: {
      collection: (col: string) => ({
        doc: (id: string) => ({
          get: async () => ({
            exists: !!savedDocs[`${col}/${id}`],
            id,
            data: () => savedDocs[`${col}/${id}`],
          }),
          set: async () => "",
        }),
      }),
    },
  };
});

vi.mock("../src/core/firebase", () => ({
  db: h.db,
  auth: { verifyIdToken: vi.fn() },
  messaging: {},
}));

import { assertOrderBranchAccess, resolveOrderBranchId, verifyPetpoojaAuth } from "../src/core/middleware";
import { config } from "../src/config/env";

function makeRes() {
  const res: any = { statusCode: undefined, body: undefined };
  res.status = vi.fn((code: number) => {
    res.statusCode = code;
    return res;
  });
  res.json = vi.fn((body: any) => {
    res.body = body;
    return res;
  });
  return res;
}

describe("route matching is case-insensitive (Express parity)", () => {
  const GLOBAL = "global_token";
  const TOKEN_A = "token_outlet_a";
  const previous = {
    secret: config.petpooja.webhookSecret,
    tokens: (config.petpooja as any).webhookTokens,
    error: (config.petpooja as any).webhookTokensError,
  };

  beforeEach(() => {
    (config.petpooja as any).webhookSecret = GLOBAL;
    (config.petpooja as any).webhookTokens = { outlet_a: TOKEN_A };
    (config.petpooja as any).webhookTokensError = null;
  });

  afterEach(() => {
    (config.petpooja as any).webhookSecret = previous.secret;
    (config.petpooja as any).webhookTokens = previous.tokens;
    (config.petpooja as any).webhookTokensError = previous.error;
  });

  function invoke(path: string, body: any, bearer?: string) {
    const req: any = { path, headers: bearer ? { authorization: `Bearer ${bearer}` } : {}, body };
    const res = makeRes();
    const next = vi.fn();
    verifyPetpoojaAuth(req, res, next);
    return { req, res, next };
  }

  it("401s an uppercase order callback naming the outlet only via a handler-invisible alias", () => {
    const { res, next } = invoke(
      "/PETPOOJA/WEBHOOK",
      { order_id: "ord_1", restaurantId: "outlet_a", status: "Accept" },
      TOKEN_A
    );
    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });

  it("401s an uppercase stock callback naming the outlet only via the nested menu code", () => {
    const { res, next } = invoke(
      "/PETPOOJA/STOCKWEBHOOK",
      { restaurants: [{ details: { menusharingcode: "outlet_a" } }], item_id: "x" },
      TOKEN_A
    );
    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });

  it("still admits a handler-visible outlet and the credential-less store-status read on uppercase routes", () => {
    const ok = invoke("/Petpooja/Webhook", { restID: "outlet_a", order_id: "o1", status: "Accept" }, TOKEN_A);
    expect(ok.next).toHaveBeenCalledTimes(1);

    const read = invoke("/PETPOOJA/WEBHOOK/", { restID: "outlet_a" });
    expect(read.next).toHaveBeenCalledTimes(1);
    expect(read.req.petpoojaAuthenticated).toBe(false);
  });
});

describe("resolveOrderBranchId cross-checks a claimed branchId against the store mapping", () => {
  it("fails closed when the claimed branchId disagrees with the store's authoritative branch", async () => {
    await expect(
      resolveOrderBranchId({ branchId: "branch_forged", storeId: "str_001" })
    ).resolves.toBeNull();
    await expect(
      resolveOrderBranchId({ branchId: "branch_forged", store: { id: "str_001" } })
    ).resolves.toBeNull();
  });

  it("returns the branch when the claim matches the authoritative mapping", async () => {
    await expect(
      resolveOrderBranchId({ branchId: "branch_surat_01", storeId: "str_001" })
    ).resolves.toBe("branch_surat_01");
  });

  it("fails closed when a store reference is present but unresolvable", async () => {
    await expect(
      resolveOrderBranchId({ branchId: "branch_surat_01", storeId: "missing_store" })
    ).resolves.toBeNull();
  });

  it("keeps the explicit branchId for orders with no store reference (server-written)", async () => {
    await expect(resolveOrderBranchId({ branchId: "branch_surat_01" })).resolves.toBe("branch_surat_01");
  });

  it("denies scoped staff whose scope matches only the forged branchId", async () => {
    const forgedStaff = { uid: "s1", role: "branch_staff", branchIds: ["branch_forged"] };
    await expect(
      assertOrderBranchAccess(forgedStaff, { branchId: "branch_forged", storeId: "str_001" })
    ).rejects.toThrow(/Forbidden/);
  });
});
