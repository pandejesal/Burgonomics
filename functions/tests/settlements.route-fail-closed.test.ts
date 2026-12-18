import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * W8-R5-F4 — an unreadable staff registry must DENY, not 500.
 *
 * `settlementCaller` read `admins/{uid}` unguarded. A datastore fault (or any
 * throw from that read) propagated out of the route and became `500 settlement
 * request failed` — a server fault, which the client retries, instead of the
 * fail-closed 403 the same code already produced for a MISSING registry row.
 * The read is now defensive: an unreadable registry resolves like an absent one
 * (no role), and `assertBrand` turns that into SETTLEMENT_FORBIDDEN (403).
 */

const state = vi.hoisted(() => ({
  /** "ok" | "throw" | "missing" */
  adminRead: "ok" as "ok" | "throw" | "missing",
  role: "brand_owner" as string | undefined,
  branchIds: ["b1"] as string[],
}));

vi.mock("../src/core/middleware", () => ({
  isAccountActive: vi.fn(async () => true),
}));

vi.mock("../src/core/firebase", () => ({
  db: {
    collection: (name: string) => ({
      doc: (_id: string) => ({
        get: async () => {
          if (name !== "admins") return { exists: false, data: () => undefined };
          if (state.adminRead === "throw") {
            const err: any = new Error("simulated datastore UNAVAILABLE");
            err.code = "unavailable";
            throw err;
          }
          if (state.adminRead === "missing") return { exists: false, data: () => undefined };
          return {
            exists: true,
            data: () => ({ role: state.role, branchIds: state.branchIds }),
          };
        },
      }),
    }),
  },
}));

import { settlementCaller, settlementErrorResponse } from "../src/modules/settlements/settlementRoutes";
import { SettlementError, assertBrand } from "../src/modules/settlements/settlementService";

const USER = { uid: "u_settlement", email: "ops@burgonomics.in" } as any;

beforeEach(() => {
  state.adminRead = "ok";
  state.role = "brand_owner";
  state.branchIds = ["b1"];
});

describe("W8-R5-F4: settlementCaller fails closed on an unreadable registry", () => {
  it("does not throw when the admins read faults — it denies the role instead", async () => {
    state.adminRead = "throw";

    const caller = await settlementCaller(USER);

    // The caller is still an authenticated identity, but carries NO role: the
    // registry is the authority and it could not be read.
    expect(caller).not.toBeNull();
    expect(caller!.uid).toBe("u_settlement");
    expect(caller!.role).toBeUndefined();
    expect(caller!.branchIds).toEqual([]);
  });

  it("a faulted registry read maps to 403 (SETTLEMENT_FORBIDDEN), never 500", async () => {
    state.adminRead = "throw";
    const caller = await settlementCaller(USER);

    let caught: any = null;
    try {
      assertBrand(caller, "record a settlement payment");
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(SettlementError);
    expect(caught.code).toBe("SETTLEMENT_FORBIDDEN");
    expect(caught.statusCode).toBe(403);
    expect(settlementErrorResponse(caught).status).toBe(403);
    expect(settlementErrorResponse(caught).status).not.toBe(500);
  });

  it("a missing registry row keeps the same denial (unreadable and absent agree)", async () => {
    state.adminRead = "missing";
    const caller = await settlementCaller(USER);
    expect(caller!.role).toBeUndefined();

    let caught: any = null;
    try {
      assertBrand(caller, "record a settlement payment");
    } catch (err) {
      caught = err;
    }
    expect(caught?.code).toBe("SETTLEMENT_FORBIDDEN");
    expect(settlementErrorResponse(caught).status).toBe(403);
  });

  it("a healthy registry still grants the recorded brand role", async () => {
    const caller = await settlementCaller(USER);
    expect(caller).toMatchObject({
      uid: "u_settlement",
      role: "brand_owner",
      branchIds: ["b1"],
    });
    // The brand gate passes (no throw) for a real brand owner.
    expect(() => assertBrand(caller, "record a settlement payment")).not.toThrow();
  });

  it("a readable registry that says branch_owner is still refused by the brand gate", async () => {
    state.role = "branch_owner";
    const caller = await settlementCaller(USER);
    expect(caller!.role).toBe("branch_owner");

    let caught: any = null;
    try {
      assertBrand(caller, "record a settlement payment");
    } catch (err) {
      caught = err;
    }
    expect(caught?.code).toBe("SETTLEMENT_FORBIDDEN");
    expect(settlementErrorResponse(caught).status).toBe(403);
  });
});
