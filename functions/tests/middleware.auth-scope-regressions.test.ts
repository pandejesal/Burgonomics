import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Regression coverage for two auth/scope defects in core/middleware.ts:
 *
 * 1. Brand bypass via a single contradictory claim signal. `isBrandAdminClaim`
 *    granted brand (global branch access in assertBranchAccess /
 *    assertOrderBranchAccess) on `isBrandAdmin === true` alone — even with a
 *    non-brand role — or on a brand role alone — even with an explicit
 *    `isBrandAdmin === false`. Registry snapshots always set both fields
 *    coherently (`isBrandRole(role)`), so an explicit contradiction must veto,
 *    mirroring the registry principle pinned by
 *    orders.delivery-handover.regressions.test.ts ("ignores a registry
 *    isBrandAdmin boolean on a branch_staff row").
 *
 * 2. Petpooja token binding mismatch. verifyPetpoojaAuth resolved the expected
 *    token from the broad detailed extraction (incl. `res_id`, `restaurantId`,
 *    `restaurant_id` and the nested menu sharing code), but the order/stock
 *    handlers scope only by `rest_id ?? restId ?? restID ?? restaurantid`.
 *    A payload naming an outlet ONLY via an alias the handler cannot see was
 *    admitted under that outlet's token (or the global fallback) while the
 *    handler treated restID as absent and legacy-resolved the order unscoped.
 */

const h = vi.hoisted(() => ({
  db: {
    collection: (_name: string) => ({
      doc: (_id: string) => ({
        get: async () => ({ exists: false, id: _id, data: () => undefined }),
      }),
    }),
  },
}));

vi.mock("../src/core/firebase", () => ({
  db: h.db,
  auth: { verifyIdToken: vi.fn() },
  messaging: {},
}));

import {
  assertBranchAccess,
  assertOrderBranchAccess,
  isBrandAdminClaim,
  verifyPetpoojaAuth,
} from "../src/core/middleware";
import { config } from "../src/config/env";

function makeRes() {
  const res: any = { statusCode: undefined as number | undefined, body: undefined as any };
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

describe("brand claim contradiction veto (assertBranchAccess / assertOrderBranchAccess)", () => {
  it("non-brand role + isBrandAdmin:true is NOT brand; branch scope still applies", () => {
    const caller: any = { uid: "u1", role: "branch_staff", isBrandAdmin: true, branchIds: ["B1"] };
    expect(isBrandAdminClaim(caller)).toBe(false);
    expect(() => assertBranchAccess(caller, "B1")).not.toThrow();
    expect(() => assertBranchAccess(caller, "B2")).toThrow(/Forbidden/);
  });

  it("brand role + explicit isBrandAdmin:false is NOT brand", () => {
    const caller: any = { uid: "u2", role: "brand_owner", isBrandAdmin: false, branchIds: [] };
    expect(isBrandAdminClaim(caller)).toBe(false);
    expect(() => assertBranchAccess(caller, "B_any")).toThrow(/Forbidden/);
  });

  it("assertOrderBranchAccess does not grant global order access on a contradictory claim", async () => {
    const caller: any = { uid: "u1", role: "branch_staff", isBrandAdmin: true, branchIds: [] };
    await expect(assertOrderBranchAccess(caller, { branchId: "B9" })).rejects.toThrow(
      /outside your assigned branches/
    );
  });

  it("preserves coherent brand signals (both fields, role-only, flag-only)", () => {
    expect(isBrandAdminClaim({ uid: "a", role: "brand_owner", isBrandAdmin: true } as any)).toBe(true);
    expect(isBrandAdminClaim({ uid: "b", role: "developer" } as any)).toBe(true);
    expect(isBrandAdminClaim({ uid: "c", isBrandAdmin: true } as any)).toBe(true);
    expect(() =>
      assertBranchAccess({ uid: "a", role: "brand_owner", isBrandAdmin: true, branchIds: [] } as any, "B_any")
    ).not.toThrow();
  });

  it("preserves scoped non-brand callers and the support order pass", async () => {
    const support: any = { uid: "s1", role: "support", isBrandAdmin: false, branchIds: [] };
    expect(isBrandAdminClaim(support)).toBe(false);
    await expect(assertOrderBranchAccess(support, { branchId: "B9" })).resolves.toBe("B9");
  });
});

describe("Petpooja token binding to the outlet the handler scopes by", () => {
  const GLOBAL = "global_token";
  const TOKEN_A = "token_outlet_a";
  const TOKEN_B = "token_outlet_b";

  const previous = {
    secret: config.petpooja.webhookSecret,
    tokens: (config.petpooja as any).webhookTokens,
    error: (config.petpooja as any).webhookTokensError,
  };

  beforeEach(() => {
    (config.petpooja as any).webhookSecret = GLOBAL;
    (config.petpooja as any).webhookTokens = { outlet_a: TOKEN_A, outlet_b: TOKEN_B };
    (config.petpooja as any).webhookTokensError = null;
  });

  afterEach(() => {
    (config.petpooja as any).webhookSecret = previous.secret;
    (config.petpooja as any).webhookTokens = previous.tokens;
    (config.petpooja as any).webhookTokensError = previous.error;
  });

  function invoke(path: string, body: any, bearer?: string) {
    const req: any = {
      path,
      headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
      body,
    };
    const res = makeRes();
    const next = vi.fn();
    verifyPetpoojaAuth(req, res, next);
    return { req, res, next };
  }

  it("401s an order callback naming the outlet only via restaurantId (handler-invisible alias), even with that outlet's token", () => {
    const { res, next } = invoke(
      "/petpooja/webhook",
      { order_id: "ord_1", restaurantId: "outlet_a", status: "Accept" },
      TOKEN_A
    );
    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });

  it("401s the same alias-only shape under the global token for an unmapped outlet", () => {
    const { res, next } = invoke(
      "/petpooja/webhook",
      { order_id: "ord_1", restaurantId: "outlet_new", status: "Cancel" },
      GLOBAL
    );
    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });

  it("401s a stock callback naming the outlet only via the nested menu sharing code", () => {
    const { res, next } = invoke(
      "/petpooja/stockWebhook",
      { restaurants: [{ details: { menusharingcode: "outlet_a" } }], item_id: "x1", in_stock: 0 },
      TOKEN_A
    );
    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });

  it("still admits a handler-visible outlet id with its per-outlet token", () => {
    const { req, res, next } = invoke(
      "/petpooja/webhook",
      { restID: "outlet_b", order_id: "ord_1", status: "Accept" },
      TOKEN_B
    );
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
    expect(req.petpoojaTokenScope).toBe("outlet");
  });

  it("401s the global token for an unmapped handler-visible outlet when a per-outlet map is configured", () => {
    const { res, next } = invoke(
      "/petpooja/webhook",
      { restID: "outlet_new", order_id: "ord_1", status: "Accept" },
      GLOBAL
    );
    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });

  it("401s a restID-less order payload under the global token when a per-outlet map is configured", () => {
    const { res, next } = invoke(
      "/petpooja/webhook",
      { order_id: "ord_1", status: "Accept" },
      GLOBAL
    );
    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });

  it("admits a numeric restID bound to its mapped outlet token (stringified like the string form)", () => {
    (config.petpooja as any).webhookTokens = { "12345": TOKEN_A };
    const { req, next } = invoke(
      "/petpooja/webhook",
      { restID: 12345, order_id: "ord_1", status: "Accept" },
      TOKEN_A
    );
    expect(next).toHaveBeenCalledTimes(1);
    expect(req.petpoojaTokenScope).toBe("outlet");
  });

  it("preserves the global-token fallback when the per-outlet map is empty", () => {
    (config.petpooja as any).webhookTokens = {};
    const { req, next } = invoke(
      "/petpooja/webhook",
      { restID: "outlet_new", order_id: "ord_1", status: "Accept" },
      GLOBAL
    );
    expect(next).toHaveBeenCalledTimes(1);
    expect(req.petpoojaTokenScope).toBe("global");
  });

  it("still admits a menu-sync push bound to the nested sharing code (and refuses the wrong outlet token)", () => {
    const body = { restaurants: [{ details: { menusharingcode: "outlet_a" } }] };
    const ok = invoke("/petpooja/menu-sync", body, TOKEN_A);
    expect(ok.next).toHaveBeenCalledTimes(1);

    const wrong = invoke("/petpooja/menu-sync", body, TOKEN_B);
    expect(wrong.res.status).toHaveBeenCalledWith(401);
    expect(wrong.next).not.toHaveBeenCalled();
  });

  it("still refuses conflicting outlet ids and keeps the credential-less store-status read", () => {
    const conflict = invoke(
      "/petpooja/webhook",
      { rest_id: "outlet_a", restID: "outlet_b", order_id: "ord_1", status: "Accept" },
      TOKEN_A
    );
    expect(conflict.res.status).toHaveBeenCalledWith(401);
    expect(conflict.next).not.toHaveBeenCalled();

    const read = invoke("/petpooja/webhook", { restID: "outlet_a" });
    expect(read.next).toHaveBeenCalledTimes(1);
    expect(read.req.petpoojaAuthenticated).toBe(false);
  });
});
