import { describe, expect, it, vi } from "vitest";

/**
 * INPUT-VALIDATION HARDENING (audit 2026-12-03).
 *
 * Every "rejects" case below passed validation BEFORE this change and is the
 * proof that the tightened schema is doing work:
 *
 *   - `settlementMarkPaidSchema.settledNetPaise` was `int().safe()` with no cap,
 *   - `dispatchNotificationSchema.data` was an unbounded string record,
 *   - `pricingLineItemSchema` selections were `.passthrough()`,
 *   - `createCashOrderSchema`/`createOnlineDraftSchema` option objects were
 *     `.passthrough()` and their display snapshots accepted any JSON value,
 *   - `couponQuoteSchema` selections were `z.array(z.any())` up to 50.
 *
 * The "accepts" cases are the anti-regression guards: they are the payload the
 * REAL customer/partner clients send (read from `burgonomics-foundation-core`
 * and `burgonomics-partner` when the fix was made), so a tightening that breaks
 * a shipped payload fails here.
 */

const h = vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  const docs = new Map<string, any>();
  const copy = (value: any) => (value === undefined ? undefined : structuredClone(value));
  const apply = (path: string, data: any, merge?: boolean) => {
    docs.set(path, merge ? { ...(docs.get(path) ?? {}), ...copy(data) } : copy(data));
  };
  const ref = (collection: string, id: string) => ({
    id,
    path: `${collection}/${id}`,
    get: async () => ({
      exists: docs.has(`${collection}/${id}`),
      id,
      data: () => copy(docs.get(`${collection}/${id}`)),
    }),
    set: async (data: any, options?: { merge?: boolean }) =>
      apply(`${collection}/${id}`, data, options?.merge),
  });
  const db: any = {
    collection: (name: string) => ({ doc: (id: string) => ref(name, id) }),
    runTransaction: async (callback: (tx: any) => Promise<any>) => {
      const pending: Array<() => void> = [];
      const result = await callback({
        get: async (reference: any) => reference.get(),
        set: (reference: any, data: any, options?: { merge?: boolean }) =>
          pending.push(() => apply(reference.path, data, options?.merge)),
        create: (reference: any, data: any) => {
          if (docs.has(reference.path)) throw new Error("already exists");
          pending.push(() => apply(reference.path, data, false));
        },
        update: (reference: any, data: any) =>
          pending.push(() => apply(reference.path, data, true)),
      });
      for (const write of pending) write();
      return result;
    },
  };
  return { docs, db };
});

vi.mock("../src/core/firebase", () => ({ db: h.db, auth: {}, messaging: {} }));
vi.mock("firebase-admin", () => {
  const firestore: any = vi.fn(() => h.db);
  firestore.FieldValue = {
    serverTimestamp: () => "SERVER_TS",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
    delete: () => "DELETE",
  };
  return {
    default: {
      firestore: vi.fn(() => h.db),
      auth: vi.fn(() => ({})),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore,
    auth: vi.fn(() => ({})),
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
  createPaymentOrderSchema,
  dispatchNotificationSchema,
  settlementMarkPaidSchema,
} from "../src/core/validation";
import { createCashOrderSchema } from "../src/modules/orders/createCashOrder";
import { onlineDraftRouteSchema } from "../src/modules/orders/createOnlineDraft";
import { couponQuoteSchema } from "../src/modules/coupons/couponRoutes";

describe("settlementMarkPaidSchema — bounded franchise money", () => {
  const base = { statementId: "br_2026-11_v001", reference: "UTR-1", paidOn: "2026-11-14" };

  it("accepts the documented amounts, including a negative collect-back", () => {
    expect(settlementMarkPaidSchema.safeParse(base).success).toBe(true);
    for (const settledNetPaise of [0, 1, 19_820, 100_000_000, -100_000_000, -1]) {
      expect(settlementMarkPaidSchema.safeParse({ ...base, settledNetPaise }).success).toBe(true);
    }
  });

  it("refuses an out-of-range or fractional amount", () => {
    for (const settledNetPaise of [100_000_001, -100_000_001, 1.5, Number.NaN, Infinity]) {
      expect(settlementMarkPaidSchema.safeParse({ ...base, settledNetPaise }).success).toBe(false);
    }
  });
});

describe("dispatchNotificationSchema.data — bounded FCM payload", () => {
  const base = { topic: "branch_br_orders", title: "New order", body: "Order #12 placed" };
  const entries = (count: number) =>
    Object.fromEntries(Array.from({ length: count }, (_, index) => [`key${index}`, "v"]));

  it("accepts the real partner broadcast body (topic/title/body, no data)", () => {
    // partnerFunctionsApi.broadcastToTopic sends exactly these three keys.
    expect(dispatchNotificationSchema.safeParse(base).success).toBe(true);
    expect(dispatchNotificationSchema.safeParse({ ...base, data: entries(10) }).success).toBe(true);
  });

  it("refuses more than 10 entries, an over-long key or an over-long value", () => {
    expect(dispatchNotificationSchema.safeParse({ ...base, data: entries(11) }).success).toBe(false);
    expect(
      dispatchNotificationSchema.safeParse({ ...base, data: { ["k".repeat(65)]: "v" } }).success
    ).toBe(false);
    expect(
      dispatchNotificationSchema.safeParse({ ...base, data: { key: "v".repeat(1025) } }).success
    ).toBe(false);
    expect(
      dispatchNotificationSchema.safeParse({ ...base, data: { key: "v".repeat(1024) } }).success
    ).toBe(true);
  });
});

describe("pricingLineItemSchema — selections are stripped, not passed through", () => {
  const item = {
    id: "prod_1",
    price: 199,
    quantity: 1,
    customizations: [{ id: "opt_1", name: "Cheese", price: 30, injected: { deep: true } }],
    modifiers: [{ optionId: "opt_2", name: "Sauce", priceDelta: 10, injected: "drop-me" }],
  };

  it("keeps the ids the real cart sends and drops unknown keys", () => {
    const parsed = createPaymentOrderSchema.safeParse({
      items: [item],
      branchId: "br",
      orderType: "delivery",
      orderId: "ord_1",
    });
    expect(parsed.success).toBe(true);
    const line = parsed.data!.items[0] as any;
    expect(line.customizations[0]).toEqual({ id: "opt_1", name: "Cheese", price: 30 });
    expect(line.modifiers[0]).toEqual({ optionId: "opt_2", name: "Sauce", priceDelta: 10 });
    expect(line.customizations[0].injected).toBeUndefined();
    expect(line.modifiers[0].injected).toBeUndefined();
  });
});

describe("createCashOrderSchema — closed option shape + bounded display snapshots", () => {
  // The exact shape the customer app's CartModifier sends
  // (ProductCustomizerModal -> cartRepository.addItem -> CashOrderRequest).
  const cartModifier = {
    groupId: "grp_bun",
    groupName: "Bun",
    optionId: "opt_gluten_free",
    name: "Gluten free bun",
    priceDelta: 40,
  };
  const base = {
    orderId: "ord_cash_1",
    storeId: "store_1",
    orderType: "takeaway",
    items: [{ productId: "prod_1", quantity: 1, modifiers: [cartModifier] }],
    expectedTotalPaise: 19_900,
  };

  it("accepts the real CartModifier payload and keeps its fields", () => {
    const parsed = createCashOrderSchema.safeParse(base);
    expect(parsed.success).toBe(true);
    const modifier = parsed.data!.items[0].modifiers![0] as any;
    expect(modifier).toEqual(cartModifier);
  });

  it("strips unknown option keys instead of persisting them", () => {
    const parsed = createCashOrderSchema.safeParse({
      ...base,
      items: [
        {
          productId: "prod_1",
          quantity: 1,
          modifiers: [{ ...cartModifier, petpoojaPayload: { nested: true } }],
        },
      ],
    });
    expect(parsed.success).toBe(true);
    const modifier = parsed.data!.items[0].modifiers![0] as any;
    expect(modifier.petpoojaPayload).toBeUndefined();
    expect(modifier.optionId).toBe("opt_gluten_free");
  });

  it("accepts a display store snapshot with scalars and an explicit null branch link", () => {
    const parsed = createCashOrderSchema.safeParse({
      ...base,
      store: {
        id: "store_1",
        name: "Burgonomics Koramangala",
        address: "80 Feet Road",
        area: "Koramangala",
        city: "Bengaluru",
        phone: "+919000000000",
        lat: 12.9352,
        lng: 77.6245,
        etaMinutes: 30,
        pickupEtaMinutes: 15,
        partnerBranchId: null,
      },
      address: {
        label: "Home",
        contactName: "Asha",
        contactPhone: "+919000000000",
        line1: "12, 4th block",
        line2: "",
        city: "Bengaluru",
        state: "KA",
        pincode: "560034",
      },
      promo: { code: "SAVE50", discount: 50, type: "percentage" },
    });
    expect(parsed.success).toBe(true);
  });

  it("refuses a nested or oversized display snapshot", () => {
    expect(
      createCashOrderSchema.safeParse({ ...base, store: { hours: { open: "09:00" } } }).success
    ).toBe(false);
    const tooMany = Object.fromEntries(
      Array.from({ length: 41 }, (_, index) => [`key${index}`, "v"])
    );
    expect(createCashOrderSchema.safeParse({ ...base, store: tooMany }).success).toBe(false);
    expect(
      createCashOrderSchema.safeParse({ ...base, address: { line1: "x".repeat(501) } }).success
    ).toBe(false);
  });
});

describe("onlineDraftRouteSchema — closed option shape", () => {
  const draft = {
    orderId: "ord_online_1",
    attemptId: "attempt_1",
    storeId: "store_1",
    orderType: "takeaway" as const,
    items: [
      {
        productId: "prod_1",
        quantity: 1,
        modifiers: [
          {
            groupId: "grp_bun",
            groupName: "Bun",
            optionId: "opt_gluten_free",
            name: "Gluten free bun",
            priceDelta: 40,
          },
        ],
      },
    ],
  };

  it("keeps the real selection fields and strips unknown ones", () => {
    const parsed = onlineDraftRouteSchema.safeParse({
      ...draft,
      items: [
        {
          ...draft.items[0],
          modifiers: [{ ...draft.items[0].modifiers[0], smuggled: "value" }],
        },
      ],
    });
    expect(parsed.success).toBe(true);
    const modifier = (parsed.data as any).items[0].modifiers[0];
    expect(modifier.groupId).toBe("grp_bun");
    expect(modifier.optionId).toBe("opt_gluten_free");
    expect(modifier.priceDelta).toBe(40);
    expect(modifier.smuggled).toBeUndefined();
  });
});

describe("couponQuoteSchema — bounded priced selections", () => {
  // couponSelectionsForLine sends these keys; priceDelta may be negative
  // (menu option data carries a discounted option).
  const selection = {
    id: "opt_1",
    optionId: "opt_1",
    groupName: "Bun",
    name: "Gluten free bun",
    priceDelta: -30,
  };
  const body = {
    code: "SAVE50",
    storeId: "store_1",
    items: [{ productId: "prod_1", quantity: 1, modifiers: [selection] }],
  };

  it("accepts the real selection payload", () => {
    expect(couponQuoteSchema.safeParse(body).success).toBe(true);
    expect(
      couponQuoteSchema.safeParse({
        ...body,
        items: [{ ...body.items[0], customizations: [{ id: "opt_2", name: "Cheese", price: 30 }] }],
      }).success
    ).toBe(true);
  });

  it("strips unknown selection keys", () => {
    const parsed = couponQuoteSchema.safeParse({
      ...body,
      items: [
        { ...body.items[0], modifiers: [{ ...selection, nested: { deep: true } }, "raw-string"] },
      ],
    });
    // The string entry is not a selection object and must be refused.
    expect(parsed.success).toBe(false);

    const clean = couponQuoteSchema.safeParse({
      ...body,
      items: [{ ...body.items[0], modifiers: [{ ...selection, nested: { deep: true } }] }],
    });
    expect(clean.success).toBe(true);
    expect((clean.data!.items[0].modifiers![0] as any).nested).toBeUndefined();
  });

  it("refuses more than 20 selections for one line", () => {
    const many = Array.from({ length: 21 }, (_, index) => ({ ...selection, id: `opt_${index}` }));
    expect(
      couponQuoteSchema.safeParse({ ...body, items: [{ ...body.items[0], modifiers: many }] })
        .success
    ).toBe(false);
    expect(
      couponQuoteSchema.safeParse({
        ...body,
        items: [{ ...body.items[0], modifiers: many.slice(0, 20) }],
      }).success
    ).toBe(true);
  });
});
