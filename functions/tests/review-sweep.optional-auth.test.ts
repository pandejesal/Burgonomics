import { describe, expect, it, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const { verifyIdToken } = vi.hoisted(() => ({ verifyIdToken: vi.fn() }));

vi.mock("../src/core/firebase", () => ({
  db: {
    collection: () => ({
      doc: () => ({ get: async () => ({ exists: false, data: () => undefined }) }),
    }),
  },
  auth: { verifyIdToken },
}));

import {
  optionalAuth,
  optionalAuthWithRevocationCheck,
} from "../src/core/middleware";

function harness(authorization?: string) {
  const req: any = {
    headers: authorization === undefined ? {} : { authorization },
  };
  const json = vi.fn();
  const status = vi.fn(() => ({ json }));
  const next = vi.fn();
  return { req, res: { status } as any, next, status, json };
}

describe("review sweep: revocation-checked optional auth on money routes", () => {
  beforeEach(() => {
    verifyIdToken.mockReset();
  });

  it("a guest with no token still passes through", async () => {
    const h = harness();
    await optionalAuthWithRevocationCheck(h.req, h.res, h.next);
    expect(h.next).toHaveBeenCalledOnce();
    expect(h.status).not.toHaveBeenCalled();
    expect(verifyIdToken).not.toHaveBeenCalled();
  });

  it("a valid token is verified WITH revocation checking and bound to the request", async () => {
    verifyIdToken.mockResolvedValueOnce({ uid: "cust_1" });
    const h = harness("Bearer valid-token");
    await optionalAuthWithRevocationCheck(h.req, h.res, h.next);
    expect(verifyIdToken).toHaveBeenCalledWith("valid-token", true);
    expect(h.req.user).toEqual({ uid: "cust_1" });
    expect(h.next).toHaveBeenCalledOnce();
  });

  it("a revoked token is 401, never silently downgraded to a guest", async () => {
    verifyIdToken.mockRejectedValueOnce(new Error("Token has been revoked"));
    const h = harness("Bearer revoked-token");
    await optionalAuthWithRevocationCheck(h.req, h.res, h.next);
    expect(verifyIdToken).toHaveBeenCalledWith("revoked-token", true);
    expect(h.status).toHaveBeenCalledWith(401);
    expect(h.json).toHaveBeenCalled();
    expect(h.next).not.toHaveBeenCalled();
    expect(h.req.user).toBeUndefined();
  });

  it("lowercase `bearer` is accepted and still revocation-checked", async () => {
    verifyIdToken.mockRejectedValueOnce(new Error("Token has been revoked"));
    const h = harness("bearer revoked-token");
    await optionalAuthWithRevocationCheck(h.req, h.res, h.next);
    expect(verifyIdToken).toHaveBeenCalledWith("revoked-token", true);
    expect(h.status).toHaveBeenCalledWith(401);
    expect(h.next).not.toHaveBeenCalled();
  });

  it.each(["Bearer ", "bearer", "Basic abc", ""])(
    "a present malformed/empty/foreign scheme %j is 401, never a guest",
    async (header) => {
      const h = harness(header);
      await optionalAuthWithRevocationCheck(h.req, h.res, h.next);
      expect(h.status).toHaveBeenCalledWith(401);
      expect(h.next).not.toHaveBeenCalled();
      expect(verifyIdToken).not.toHaveBeenCalled();
    }
  );

  it("the ordinary optionalAuth keeps its legacy guest fallback for non-money routes", async () => {
    verifyIdToken.mockRejectedValueOnce(new Error("Token has been revoked"));
    const h = harness("Bearer revoked-token");
    await optionalAuth(h.req, h.res, h.next);
    expect(h.next).toHaveBeenCalledOnce();
    expect(h.status).not.toHaveBeenCalled();
  });

  it("the money/identity routes mount the revocation-checking variant", () => {
    const source = readFileSync(resolve(__dirname, "../src/index.ts"), "utf8");
    for (const route of [
      "/payments/createPaymentOrder",
      "/payments/verifyPayment",
      "/coupons/quote",
      // R5-F6: the available-coupon list is identity-scoped (per-customer
      // eligibility), so a revoked token must be refused here too. A request
      // with NO Authorization header remains a guest — the middleware allows it.
      "/coupons/available",
      "/porter/quote",
      "/dispatch/quote",
    ]) {
      // The route path also appears in the App Check enrolment list near the
      // top; the LAST occurrence is the actual Express mount.
      const at = source.lastIndexOf(`"${route}"`);
      expect(at).toBeGreaterThan(-1);
      const window = source.slice(at, at + 220);
      expect(window).toContain("optionalAuthWithRevocationCheck");
    }
  });
});
