import { describe, expect, it, vi } from "vitest";

/**
 * A crash in a money-creation route must NOT be reported as "temporarily
 * unavailable" (503): that tells the client to retry the same crashing request
 * and hides the defect. Only a genuine datastore outage is retryable.
 */
const h = vi.hoisted(() => ({
  cash: vi.fn(),
  draft: vi.fn(),
}));

vi.mock("../src/modules/orders/createCashOrder", async (importOriginal) => ({
  ...(await importOriginal<any>()),
  createCashOrder: h.cash,
}));

vi.mock("../src/modules/orders/createOnlineDraft", async (importOriginal) => ({
  ...(await importOriginal<any>()),
  createOnlineDraft: h.draft,
  retireOnlineDraft: vi.fn(),
}));

import { handleCreateCashOrder } from "../src/modules/orders/createCashOrderRoute";
import { handleCreateOnlineDraft } from "../src/modules/orders/createOnlineDraftRoute";

function fakeRes() {
  const res: any = {
    statusCode: 0,
    body: null,
    status: vi.fn((code: number) => {
      res.statusCode = code;
      return res;
    }),
    json: vi.fn((body: any) => {
      res.body = body;
      return res;
    }),
  };
  return res;
}

const req = { user: { uid: "u_1" }, body: {} } as any;

describe("order-create routes distinguish a crash from an outage", () => {
  it("answers an untyped crash on cash create with an opaque 500", async () => {
    h.cash.mockRejectedValueOnce(new TypeError("Cannot read properties of undefined"));
    const res = fakeRes();
    await handleCreateCashOrder(req, res);
    expect(res.statusCode).toBe(500);
    expect(res.body).toMatchObject({ code: "CASH_ORDER_FAILED" });
    expect(String(res.body.error)).not.toMatch(/Cannot read properties/);
  });

  it("keeps a real datastore outage a retryable 503", async () => {
    h.cash.mockRejectedValueOnce(Object.assign(new Error("UNAVAILABLE"), { code: 14 }));
    const res = fakeRes();
    await handleCreateCashOrder(req, res);
    expect(res.statusCode).toBe(503);
    expect(res.body).toMatchObject({ code: "CASH_ORDER_UNAVAILABLE" });
  });

  it("answers an untyped crash on the online draft with an opaque 500", async () => {
    h.draft.mockRejectedValueOnce(new TypeError("money explode"));
    const res = fakeRes();
    await handleCreateOnlineDraft({ user: { uid: "u_1" }, body: {} } as any, res);
    expect(res.statusCode).toBe(500);
    expect(res.body).toMatchObject({ code: "ONLINE_DRAFT_FAILED" });
    expect(String(res.body.error)).not.toMatch(/money explode/);
  });
});
