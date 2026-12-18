import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Coupon ERROR CONTRACT (2026-12-02) — every coupon failure carries a stable,
 * client-understood `code` on the status the rest of the API uses.
 *
 * The drift: the quote catch fell back to `COUPON_QUOTE_FAILED` and the two
 * list surfaces answered 503 with NO code at all, while the customer app only branches on curated codes — `offersService.quote` reads
 * `payload?.reason || payload?.code || "COUPON_REJECTED"` and `PromoInput`
 * passes `CURATED_PROMO_CODES` (which includes `COUPON_USAGE_UNAVAILABLE`)
 * through verbatim. Neither app handles `COUPON_QUOTE_FAILED` (zero hits in
 * both `src` trees), so an outage surfaced as generic copy instead of the
 * authority's own retry wording.
 *
 * Canonical code: `COUPON_USAGE_UNAVAILABLE` — the authority's own
 * unavailable code (`quoteCoupon` answers it when the usage counters are
 * unreadable), with customer-facing retry copy in `COUPON_MESSAGES`.
 * Statuses are unchanged: 503 stays 503 for genuine upstream unavailability
 * (the staff-registry `COUPON_UNAVAILABLE` 503, pinned by existing tests, is
 * untouched — it already carries a code).
 *
 * Refinement (review follow-up): the retryable canonical code is the fallback
 * ONLY for retryable signals — a codeless 502/503/504 or no status at all. A
 * codeless deterministic failure (500, 4xx) falls back to the non-curated
 * `COUPON_QUOTE_FAILED` so the client is not promised "temporarily
 * unavailable" for a programming/config bug (and the raw error is logged
 * server-side). Likewise the list 401 preserves a specific service-attached
 * code (e.g. SESSION_EXPIRED), defaulting to COUPON_FORBIDDEN.
 */

const { store, failingReads, pricingBehavior, listCouponsBehavior, serviceFailures } = vi.hoisted(
  () => {
    const store = new Map<string, any>();
    // `collection:<name>` fails a collection `get()`; any other entry fails the
    // doc `get()` at that exact path.
    const failingReads = new Set<string>();
    const pricingBehavior: { error: any } = { error: null };
    const listCouponsBehavior: { error: any } = { error: null };
    // Staff-route outage hook: arm one entry to make the wrapped service throw.
    const serviceFailures: Record<string, any> = {
      createCoupon: null,
      setCouponActive: null,
      issueCouponToCustomer: null,
      listCouponUsage: null,
    };
    return { store, failingReads, pricingBehavior, listCouponsBehavior, serviceFailures };
  }
);

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (value: unknown) => ({ union: value }),
    arrayRemove: (...values: unknown[]) => ({ remove: values }),
    delete: () => "MOCK_DELETE",
  };
  const firestoreFn: any = vi.fn();
  firestoreFn.FieldValue = FieldValue;
  return {
    default: {
      firestore: firestoreFn,
      auth: vi.fn(() => ({})),
      messaging: vi.fn(() => ({})),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
      credential: { cert: vi.fn() },
    },
    firestore: firestoreFn,
    auth: vi.fn(() => ({})),
    messaging: vi.fn(() => ({})),
    initializeApp: vi.fn(),
    apps: [{ name: "mock" }],
    credential: { cert: vi.fn() },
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

vi.mock("../src/core/firebase", () => {
  const docRef = (collection: string, id: string) => {
    const path = `${collection}/${id}`;
    return {
      id,
      path,
      get: async () => {
        if (failingReads.has(path)) throw new Error("datastore unavailable");
        return {
          exists: store.has(path),
          id,
          data: () => (store.has(path) ? JSON.parse(JSON.stringify(store.get(path))) : undefined),
        };
      },
      set: async () => {},
      update: async () => {},
      create: async () => {},
      delete: async () => {},
    };
  };
  const collectionFn = (collection: string) => {
    const query: any = {
      where: () => query,
      limit: () => query,
      orderBy: () => query,
      get: async () => {
        if (failingReads.has(`collection:${collection}`)) {
          throw new Error("datastore unavailable");
        }
        const docs = [...store.entries()]
          .filter(([path]) => path.startsWith(`${collection}/`))
          .map(([path, data]) => ({
            id: path.slice(collection.length + 1),
            data: () => JSON.parse(JSON.stringify(data)),
          }));
        return { empty: docs.length === 0, size: docs.length, docs };
      },
      doc: (id: string) => docRef(collection, id),
    };
    return query;
  };
  const db: any = {
    collection: collectionFn,
    runTransaction: async (fn: any) => fn({ get: async (ref: any) => ref.get(), set: () => {} }),
  };
  return { db, auth: { verifyIdToken: vi.fn() }, messaging: {}, admin: {} };
});

vi.mock("../src/modules/payments/pricing.engine", () => ({
  calculateOrderPricing: vi.fn(async () => {
    if (pricingBehavior.error) throw pricingBehavior.error;
    return { foodSubtotal: 500 };
  }),
}));

// Lets the list-401 tests throw service-shaped errors past couponActor:
// the real service is untouched unless the behavior is armed. The staff
// routes get the same treatment so their catch/log lines are testable.
vi.mock("../src/modules/coupons/couponService", async (importOriginal) => {
  const actual: any = await importOriginal();
  const wrapped = (name: string, fn: (...args: any[]) => any) => async (...args: any[]) => {
    if (serviceFailures[name]) throw serviceFailures[name];
    return fn(...args);
  };
  return {
    ...actual,
    listCoupons: async (...args: any[]) => {
      if (listCouponsBehavior.error) throw listCouponsBehavior.error;
      return actual.listCoupons(...args);
    },
    createCoupon: wrapped("createCoupon", actual.createCoupon),
    setCouponActive: wrapped("setCouponActive", actual.setCouponActive),
    issueCouponToCustomer: wrapped("issueCouponToCustomer", actual.issueCouponToCustomer),
    listCouponUsage: wrapped("listCouponUsage", actual.listCouponUsage),
  };
});

import {
  handleCouponQuote,
  handleCreateCoupon,
  handleCouponUsage,
  handleIssueCoupon,
  handleListAvailableCoupons,
  handleListCoupons,
  handleSetCouponActive,
} from "../src/modules/coupons/couponRoutes";

const REGIONAL = { uid: "reg_uid", role: "regional_manager" };

function fakeResponse(): { res: any; read: () => { status: number; body: any } } {
  let status = 0;
  let body: any = null;
  const res: any = {
    status: (code: number) => {
      status = code;
      return { json: (payload: any) => void (body = payload) };
    },
  };
  return { res, read: () => ({ status, body }) };
}

function quoteRequest() {
  return {
    body: {
      code: "SAVE10",
      branchId: "branch_a",
      items: [{ productId: "p1", quantity: 1 }],
    },
    user: { uid: "cust_1" },
  } as any;
}

beforeEach(() => {
  store.clear();
  failingReads.clear();
  pricingBehavior.error = null;
  listCouponsBehavior.error = null;
  for (const key of Object.keys(serviceFailures)) serviceFailures[key] = null;
  store.set(`admins/${REGIONAL.uid}`, { role: "regional_manager", branchIds: ["branch_a"] });
});

describe("coupon error contract — every failure carries a client-understood code", () => {
  it("quote: a codeless 503 keeps 503 and carries COUPON_USAGE_UNAVAILABLE", async () => {
    const outage: any = new Error("Menu pricing is temporarily unavailable — please retry checkout.");
    outage.statusCode = 503;
    pricingBehavior.error = outage;
    const { res, read } = fakeResponse();
    await handleCouponQuote(quoteRequest(), res);
    const { status, body } = read();
    expect(status).toBe(503);
    expect(body.valid).toBe(false);
    expect(body.code).toBe("COUPON_USAGE_UNAVAILABLE");
  });

  it("quote: a raw throw with no code or status is a 500 with the canonical code", async () => {
    pricingBehavior.error = new Error("datastore unavailable");
    const { res, read } = fakeResponse();
    await handleCouponQuote(quoteRequest(), res);
    const { status, body } = read();
    expect(status).toBe(500);
    expect(body.valid).toBe(false);
    expect(body.code).toBe("COUPON_USAGE_UNAVAILABLE");
  });

  it("quote: a codeless deterministic 500 is NOT retry copy — COUPON_QUOTE_FAILED", async () => {
    // A programming/config bug must not be answered as "temporarily
    // unavailable" (which invites infinite client retries): the non-curated
    // fallback carries no retry promise, and the raw error is logged above.
    const bug: any = new Error("config missing: PRICING_TABLE");
    bug.statusCode = 500;
    pricingBehavior.error = bug;
    const { res, read } = fakeResponse();
    await handleCouponQuote(quoteRequest(), res);
    const { status, body } = read();
    expect(status).toBe(500);
    expect(body.valid).toBe(false);
    expect(body.code).toBe("COUPON_QUOTE_FAILED");
  });

  it("quote: a codeless 502 stays retryable — status mapping unchanged", async () => {
    // The retry decision keys off the RAW status: 502 is retryable in nature,
    // so the canonical retry code applies even though statusFor (untouched)
    // still maps the wire status to 500.
    const gateway: any = new Error("upstream bad gateway");
    gateway.statusCode = 502;
    pricingBehavior.error = gateway;
    const { res, read } = fakeResponse();
    await handleCouponQuote(quoteRequest(), res);
    const { status, body } = read();
    expect(status).toBe(500);
    expect(body.code).toBe("COUPON_USAGE_UNAVAILABLE");
  });

  it("quote: an untyped error with PII in its message is logged, never echoed", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const leaky = new Error("query for 9876543210@example.com FAILED_SENTINEL");
    leaky.statusCode = 503;
    pricingBehavior.error = leaky;
    try {
      const { res, read } = fakeResponse();
      await handleCouponQuote(quoteRequest(), res);
      const { status, body } = read();
      expect(status).toBe(503);
      expect(body.code).toBe("COUPON_USAGE_UNAVAILABLE");
      expect(JSON.stringify(body)).not.toContain("SENTINEL");
      expect(JSON.stringify(body)).not.toContain("9876543210");
      // The full error still reaches the server log.
      expect(log.mock.calls.some((call) => call.some((arg) => String(arg).includes("SENTINEL")))).toBe(true);
    } finally {
      log.mockRestore();
    }
  });

  it("quote: a typed upstream code passes through, never clobbered", async () => {
    const typed: any = new Error("Menu availability could not be verified — please retry checkout.");
    typed.statusCode = 503;
    typed.code = "MENU_AVAILABILITY_UNAVAILABLE";
    pricingBehavior.error = typed;
    const { res, read } = fakeResponse();
    await handleCouponQuote(quoteRequest(), res);
    const { status, body } = read();
    expect(status).toBe(503);
    expect(body.code).toBe("MENU_AVAILABILITY_UNAVAILABLE");
  });

  it("GET /coupons/available outage is a 503 with the canonical code", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      failingReads.add("collection:coupons");
      const { res, read } = fakeResponse();
      await handleListAvailableCoupons({ query: {}, user: { uid: "cust_1" } } as any, res);
      const { status, body } = read();
      expect(status).toBe(503);
      // Response shape is unchanged by the log fix (plus the explicit flag).
      expect(body).toEqual({
        coupons: [],
        truncated: false,
        error: "Coupons are temporarily unavailable — please try again.",
        code: "COUPON_USAGE_UNAVAILABLE",
      });
      // W11-R5-F3: the catch used to discard `err`. Exactly ONE bounded,
      // PII-free line now reaches the server log: scope + code/message only.
      expect(log).toHaveBeenCalledTimes(1);
      const line = String(log.mock.calls[0][0]);
      expect(line).toContain("[coupons/available]");
      expect(line).toContain("datastore unavailable");
      expect(line.length).toBeLessThan(360);
    } finally {
      log.mockRestore();
    }
  });

  it("GET /coupons/list outage is a 503 with the canonical code", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      failingReads.add("collection:coupons");
      const { res, read } = fakeResponse();
      await handleListCoupons({ user: { ...REGIONAL } } as any, res);
      const { status, body } = read();
      expect(status).toBe(503);
      // Response shape is unchanged by the log fix.
      expect(body).toEqual({
        coupons: [],
        truncated: false,
        error: "Coupons are temporarily unavailable — please try again.",
        code: "COUPON_USAGE_UNAVAILABLE",
      });
      // W12-R5-F2: the catch used to discard `err`. Exactly ONE bounded,
      // PII-free line now reaches the server log.
      expect(log).toHaveBeenCalledTimes(1);
      const line = String(log.mock.calls[0][0]);
      expect(line).toContain("[coupons/list]");
      expect(line).toContain("datastore unavailable");
      expect(line.length).toBeLessThan(360);
    } finally {
      log.mockRestore();
    }
  });

  it("staff coupon routes log one bounded line per discarded error", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const outage: any = new Error("registry unavailable SENTINEL");
    outage.code = "COUPON_UNAVAILABLE";
    outage.statusCode = 503;
    const cases: Array<{
      scope: string;
      failure: string;
      handler: (req: any, res: any) => Promise<void>;
      req: any;
    }> = [
      {
        scope: "[coupons/create]",
        failure: "createCoupon",
        handler: handleCreateCoupon,
        req: { body: { code: "SAVE10", discountType: "percent", value: 10 }, user: { ...REGIONAL } },
      },
      {
        scope: "[coupons/active]",
        failure: "setCouponActive",
        handler: handleSetCouponActive,
        req: { body: { code: "SAVE10", active: false }, user: { ...REGIONAL } },
      },
      {
        scope: "[coupons/issue]",
        failure: "issueCouponToCustomer",
        handler: handleIssueCoupon,
        req: {
          body: { code: "SAVE10", customerId: "cust_1", discountType: "percent", value: 10 },
          user: { ...REGIONAL },
        },
      },
      {
        scope: "[coupons/usage]",
        failure: "listCouponUsage",
        handler: handleCouponUsage,
        req: { query: { code: "SAVE10" }, user: { ...REGIONAL } },
      },
    ];
    try {
      for (const c of cases) {
        serviceFailures[c.failure] = outage;
        const { res, read } = fakeResponse();
        await c.handler(c.req, res);
        // The response contract is untouched: the same 503 and code as before.
        expect(read().status).toBe(503);
        expect(read().body.code).toBe("COUPON_UNAVAILABLE");
        const lines = log.mock.calls.map((call) => String(call[0]));
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain(c.scope);
        expect(lines[0]).toContain("SENTINEL");
        expect(lines[0].length).toBeLessThan(360);
        log.mockClear();
        serviceFailures[c.failure] = null;
      }
    } finally {
      log.mockRestore();
    }
  });

  it("staff coupon routes never echo a codeless raw error (fixed copy, raw text only in the log)", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const rawError = () => {
      const err: any = new Error("raw datastore failure SENTINEL");
      err.statusCode = 500;
      return err;
    };
    const cases: Array<{
      scope: string;
      failure?: string;
      handler: (req: any, res: any) => Promise<void>;
      req: any;
      fixed: string;
    }> = [
      {
        scope: "[coupons/create]",
        failure: "createCoupon",
        handler: handleCreateCoupon,
        req: { body: { code: "SAVE10", discountType: "percent", value: 10 }, user: { ...REGIONAL } },
        fixed: "Could not save the coupon.",
      },
      {
        scope: "[coupons/active]",
        failure: "setCouponActive",
        handler: handleSetCouponActive,
        req: { body: { code: "SAVE10", active: false }, user: { ...REGIONAL } },
        fixed: "Could not update the coupon.",
      },
      {
        scope: "[coupons/issue]",
        failure: "issueCouponToCustomer",
        handler: handleIssueCoupon,
        req: {
          body: { code: "SAVE10", customerId: "cust_1", discountType: "percent", value: 10 },
          user: { ...REGIONAL },
        },
        fixed: "Could not issue the coupon.",
      },
      {
        scope: "[coupons/usage]",
        failure: "listCouponUsage",
        handler: handleCouponUsage,
        req: { query: { code: "SAVE10" }, user: { ...REGIONAL } },
        fixed: "Could not load coupon usage.",
      },
      {
        scope: "[coupons/list]",
        handler: handleListCoupons,
        req: { user: { ...REGIONAL } },
        fixed: "Could not load coupons.",
      },
    ];
    try {
      for (const c of cases) {
        if (c.failure) serviceFailures[c.failure] = rawError();
        else listCouponsBehavior.error = rawError();
        const { res, read } = fakeResponse();
        await c.handler(c.req, res);
        const { status, body } = read();
        // A codeless raw throw is an internal failure: 500 with fixed copy...
        expect(status).toBe(500);
        expect(body.error).toBe(c.fixed);
        expect(body.code).toBe("COUPON_INTERNAL");
        // ...and the raw message never reaches the client...
        expect(JSON.stringify(body)).not.toContain("SENTINEL");
        // ...only the one bounded triage line.
        const lines = log.mock.calls.map((call) => String(call[0]));
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain(c.scope);
        expect(lines[0]).toContain("SENTINEL");
        expect(lines[0].length).toBeLessThan(360);
        log.mockClear();
        if (c.failure) serviceFailures[c.failure] = null;
        else listCouponsBehavior.error = null;
      }
    } finally {
      log.mockRestore();
    }
  });

  it("staff: a codeless raw 503 keeps the canonical retry surface, not its message", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const gateway: any = new Error("upstream gateway exploded SENTINEL");
    gateway.statusCode = 503;
    serviceFailures.createCoupon = gateway;
    try {
      const { res, read } = fakeResponse();
      await handleCreateCoupon(
        { body: { code: "SAVE10", discountType: "percent", value: 10 }, user: { ...REGIONAL } } as any,
        res
      );
      const { status, body } = read();
      expect(status).toBe(503);
      expect(body.error).toBe("Coupons are temporarily unavailable — please try again.");
      expect(body.code).toBe("COUPON_USAGE_UNAVAILABLE");
      expect(JSON.stringify(body)).not.toContain("SENTINEL");
      const lines = log.mock.calls.map((call) => String(call[0]));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("[coupons/create]");
      expect(lines[0]).toContain("SENTINEL");
    } finally {
      serviceFailures.createCoupon = null;
      log.mockRestore();
    }
  });

  it("GET /coupons/list without auth is a 401 with COUPON_FORBIDDEN", async () => {
    const { res, read } = fakeResponse();
    await handleListCoupons({} as any, res);
    const { status, body } = read();
    expect(status).toBe(401);
    expect(body.coupons).toEqual([]);
    expect(body.truncated).toBe(false);
    expect(body.code).toBe("COUPON_FORBIDDEN");
  });

  it("GET /coupons/list preserves a specific service-attached 401 code", async () => {
    const expired: any = new Error("Session expired — sign in again.");
    expired.statusCode = 401;
    expired.code = "SESSION_EXPIRED";
    listCouponsBehavior.error = expired;
    const { res, read } = fakeResponse();
    await handleListCoupons({ user: { ...REGIONAL } } as any, res);
    const { status, body } = read();
    expect(status).toBe(401);
    expect(body.coupons).toEqual([]);
    expect(body.code).toBe("SESSION_EXPIRED");
    expect(body.error).toBe("Session expired — sign in again.");
  });

  it("GET /coupons/list 401 without a code still falls back to COUPON_FORBIDDEN", async () => {
    const bare: any = new Error("denied");
    bare.statusCode = 401;
    listCouponsBehavior.error = bare;
    const { res, read } = fakeResponse();
    await handleListCoupons({ user: { ...REGIONAL } } as any, res);
    const { status, body } = read();
    expect(status).toBe(401);
    expect(body.coupons).toEqual([]);
    expect(body.code).toBe("COUPON_FORBIDDEN");
    expect(body.error).toBe("denied");
  });
});

// Quote branch resolution is store-first: when the client sends a storeId,
// the store's linked branch is authoritative and a disagreeing claimed
// branchId is ignored — no wrong-outlet discount preview. The explicit
// branchId is only a fallback when NO storeId was sent, and an unlinked
// store degrades to brand-wide (branch-scoped codes refuse, global codes
// still quote).
describe("coupon quote — storeId wins over a disagreeing branchId", () => {
  const couponDoc = (code: string, branchScope: "all" | string[]) => ({
    code,
    title: code,
    discountType: "percent",
    value: 10,
    maxDiscount: null,
    minOrder: 0,
    validFromMs: null,
    validToMs: null,
    perCustomerLimit: null,
    totalCap: null,
    branchScope,
    customerScope: null,
    active: true,
    createdBy: "brand_uid",
    createdAtMs: 1_700_000_000_000,
  });

  function seedQuoteFixtures() {
    store.set("stores/store_a", { partnerBranchId: "branch_a" });
    store.set("coupons/ONLY_A", couponDoc("ONLY_A", ["branch_a"]));
    store.set("coupons/ONLY_B", couponDoc("ONLY_B", ["branch_b"]));
    store.set("coupons/GLOBAL_ALL", couponDoc("GLOBAL_ALL", "all"));
  }

  async function quote(body: Record<string, unknown>) {
    const { res, read } = fakeResponse();
    await handleCouponQuote(
      { body: { items: [{ productId: "p1", quantity: 1 }], ...body }, user: { uid: "cust_1" } } as any,
      res
    );
    return read();
  }

  it("refuses another outlet's scoped code when storeId+branchId disagree (store wins)", async () => {
    seedQuoteFixtures();
    const { status, body } = await quote({
      code: "ONLY_B",
      branchId: "branch_b",
      storeId: "store_a",
    });
    expect(status).toBe(200);
    expect(body.valid).toBe(false);
    expect(body.reason).toBe("COUPON_BRANCH_MISMATCH");
  });

  it("quotes the store's own scoped code despite the disagreeing branchId", async () => {
    seedQuoteFixtures();
    const { status, body } = await quote({
      code: "ONLY_A",
      branchId: "branch_b",
      storeId: "store_a",
    });
    expect(status).toBe(200);
    expect(body.valid).toBe(true);
    expect(body.discount).toBe(50);
  });

  it("falls back to the explicit branchId only when no storeId was sent", async () => {
    seedQuoteFixtures();
    const { status, body } = await quote({ code: "ONLY_B", branchId: "branch_b" });
    expect(status).toBe(200);
    expect(body.valid).toBe(true);
    expect(body.discount).toBe(50);
  });

  it("an unlinked store degrades to brand-wide and never falls back to the claimed branch", async () => {
    seedQuoteFixtures();
    const scoped = await quote({
      code: "ONLY_B",
      branchId: "branch_b",
      storeId: "store_never_linked",
    });
    expect(scoped.body.valid).toBe(false);
    expect(scoped.body.reason).toBe("COUPON_BRANCH_MISMATCH");

    const global = await quote({
      code: "GLOBAL_ALL",
      branchId: "branch_b",
      storeId: "store_never_linked",
    });
    expect(global.body.valid).toBe(true);
    expect(global.body.discount).toBe(50);
  });
});
