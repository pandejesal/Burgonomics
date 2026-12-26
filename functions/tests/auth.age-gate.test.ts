import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  const docs = new Map<string, any>();
  const throwPaths = new Set<string>();
  const omitExistsPaths = new Set<string>();
  const copy = (value: any) => (value === undefined ? undefined : structuredClone(value));
  const apply = (path: string, data: any, merge = false) =>
    docs.set(path, merge ? { ...(docs.get(path) ?? {}), ...copy(data) } : copy(data));

  const makeRef = (collection: string, id: string): any => {
    const path = `${collection}/${id}`;
    return {
      id,
      path,
      collection: (child: string) => ({
        doc: (childId: string) => makeRef(`${path}/${child}`, childId),
      }),
      get: async () => {
        if (throwPaths.has(path)) {
          throw new Error(`Simulated Firestore failure at ${path}`);
        }
        if (omitExistsPaths.has(path)) {
          return { id, data: () => undefined };
        }
        return {
          exists: docs.has(path),
          id,
          data: () => copy(docs.get(path)),
        };
      },
      set: async (data: any, options?: { merge?: boolean }) => apply(path, data, options?.merge),
      create: async (data: any) => {
        if (docs.has(path)) throw new Error("already exists");
        apply(path, data, false);
      },
      update: async (data: any) => apply(path, data, true),
    };
  };

  let tail: Promise<unknown> = Promise.resolve();
  const db: any = {
    collection: (name: string) => ({
      doc: (id: string) => makeRef(name, id),
    }),
    runTransaction: (callback: (tx: any) => Promise<any>) => {
      const run = tail.then(async () => {
        const pending: Array<() => void> = [];
        let wrote = false;
        const result = await callback({
          get: async (reference: any) => {
            if (wrote) throw new Error("FIRESTORE_READ_AFTER_WRITE");
            return reference.get();
          },
          set: (reference: any, data: any, options?: { merge?: boolean }) => {
            wrote = true;
            pending.push(() => apply(reference.path, data, options?.merge));
          },
          create: (reference: any, data: any) => {
            wrote = true;
            pending.push(() => {
              if (docs.has(reference.path)) throw new Error("already exists");
              apply(reference.path, data, false);
            });
          },
          update: (reference: any, data: any) => {
            wrote = true;
            pending.push(() => apply(reference.path, data, true));
          },
        });
        for (const write of pending) write();
        return result;
      });
      tail = run.catch(() => undefined);
      return run;
    },
  };

  const gatewayCreate = vi.fn(async () => ({ id: "rzp_order_age_gate_test" }));

  return {
    docs,
    throwPaths,
    omitExistsPaths,
    db,
    gatewayCreate,
    reset: () => {
      docs.clear();
      throwPaths.clear();
      omitExistsPaths.clear();
      gatewayCreate.mockClear();
    },
  };
});

vi.mock("../src/core/firebase", () => ({ db: h.db }));
vi.mock("firebase-admin", () => {
  const firestore: any = vi.fn(() => h.db);
  firestore.FieldValue = {
    serverTimestamp: () => "SERVER_TS",
    increment: (n: number) => n,
    arrayUnion: (v: any) => [v],
    delete: () => "DELETE",
  };
  return {
    default: {
      firestore,
      auth: vi.fn(() => ({})),
      messaging: vi.fn(() => ({})),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore,
    auth: vi.fn(() => ({})),
    messaging: vi.fn(() => ({})),
    initializeApp: vi.fn(),
    apps: [{ name: "mock" }],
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

vi.mock("../src/modules/payments/razorpayClient", () => ({
  getRazorpayClient: () => ({ orders: { create: h.gatewayCreate } }),
  getRazorpayKeyId: () => "rzp_test_key",
}));

import {
  AgeGateError,
  assertCustomerAgeAllowed,
  assertDateOfBirthIsAdult,
  calculateAgeYears,
  calendarDateInIst,
  parseDateOfBirth,
} from "../src/modules/auth/ageGate";
import { createCashOrder } from "../src/modules/orders/createCashOrder";
import { createOnlineDraft, retireOnlineDraft } from "../src/modules/orders/createOnlineDraft";
import { createPaymentOrder } from "../src/modules/payments/razorpay.service";
import { config } from "../src/config/env";

const CUSTOMER = "cust_age_test";
const BRANCH = "branch_a";
const STORE = "store_a";

function seedStoreCatalog() {
  h.docs.set(`branches/${BRANCH}`, {
    name: "HL Road",
    city: "Ahmedabad",
    packagingFee: 15,
    cashOnDelivery: {
      enabled: true,
      maxOrderValuePaise: 500000,
    },
  });
  h.docs.set(`stores/${STORE}`, {
    partnerBranchId: BRANCH,
    isOpen: true,
    name: "HL Road",
  });
  h.docs.set("products/p1", {
    name: "Classic Veg Burger",
    branchId: BRANCH,
    price: 100,
    inStock: true,
    isAvailable: true,
    available: true,
  });
}

function cashInput(orderId = "ord_cash_age_1", extra: Record<string, any> = {}) {
  return {
    orderId,
    storeId: STORE,
    orderType: "takeaway" as const,
    items: [{ productId: "p1", quantity: 1 }],
    expectedTotalPaise: 12075,
    ...extra,
  };
}

function draftInput(
  orderId = "ord_online_age_1",
  attemptId = "att_online_age_1",
  extra: Record<string, any> = {}
) {
  return {
    orderId,
    attemptId,
    storeId: STORE,
    orderType: "takeaway" as const,
    items: [{ productId: "p1", quantity: 1 }],
    ...extra,
  };
}

describe("P-74 server-side age gate", () => {
  beforeEach(() => {
    h.reset();
    seedStoreCatalog();
    config.mock.paymentGateway = false;
    config.razorpay.keyId = "rzp_test_key";
    config.razorpay.keySecret = "rzp_test_secret";
  });

  describe("unit: calendar parsing and IST boundary math", () => {
    it("allows absent, null, and blank dateOfBirth", () => {
      const now = Date.parse("2026-12-26T10:00:00+05:30");
      expect(parseDateOfBirth(undefined)).toBeNull();
      expect(parseDateOfBirth(null)).toBeNull();
      expect(parseDateOfBirth("")).toBeNull();
      expect(parseDateOfBirth("   ")).toBeNull();
      expect(() => assertDateOfBirthIsAdult(undefined, now)).not.toThrow();
      expect(() => assertDateOfBirthIsAdult(null, now)).not.toThrow();
      expect(() => assertDateOfBirthIsAdult("", now)).not.toThrow();
    });

    it("enforces the exact 18th birthday boundary in IST (UTC+05:30)", () => {
      const dob = "2008-12-26";
      const oneMsBeforeMidnightIst = Date.parse("2026-12-25T18:29:59.999Z");
      const exactMidnightIst = Date.parse("2026-12-25T18:30:00.000Z");

      expect(calendarDateInIst(oneMsBeforeMidnightIst)).toEqual({
        year: 2026,
        month: 12,
        day: 25,
      });
      expect(calendarDateInIst(exactMidnightIst)).toEqual({
        year: 2026,
        month: 12,
        day: 26,
      });

      expect(() => assertDateOfBirthIsAdult(dob, oneMsBeforeMidnightIst)).toThrow(AgeGateError);
      expect(() => assertDateOfBirthIsAdult(dob, oneMsBeforeMidnightIst)).toThrow(/under 18/i);
      expect(() => assertDateOfBirthIsAdult(dob, exactMidnightIst)).not.toThrow();
    });

    it("handles leap-day birthdays accurately", () => {
      const dob = { year: 2008, month: 2, day: 29 };
      expect(calculateAgeYears(dob, { year: 2026, month: 2, day: 28 })).toBe(17);
      expect(calculateAgeYears(dob, { year: 2026, month: 3, day: 1 })).toBe(18);
      expect(() =>
        assertDateOfBirthIsAdult("2008-02-29", Date.parse("2026-02-28T12:00:00+05:30"))
      ).toThrow(/under 18/i);
      expect(() =>
        assertDateOfBirthIsAdult("2008-02-29", Date.parse("2026-03-01T00:00:00+05:30"))
      ).not.toThrow();
    });

    it("accepts timezone-qualified ISO datetimes, Date objects, and Firestore Timestamps", () => {
      const now = Date.parse("2026-12-26T12:00:00+05:30");
      expect(() => assertDateOfBirthIsAdult("2008-12-26T00:00:00+05:30", now)).not.toThrow();
      expect(() => assertDateOfBirthIsAdult("2009-01-01T00:00:00Z", now)).toThrow(/under 18/i);
      expect(() =>
        assertDateOfBirthIsAdult(new Date("2000-06-15T00:00:00Z"), now)
      ).not.toThrow();
      expect(() =>
        assertDateOfBirthIsAdult({ toDate: () => new Date("2012-06-15T00:00:00Z") }, now)
      ).toThrow(/under 18/i);
    });

    it("fails closed on malformed, ambiguous, invalid-calendar, future, or typed-wrong values", () => {
      const now = Date.parse("2026-12-26T12:00:00+05:30");
      const badValues: unknown[] = [
        "15/06/2000",
        "2010-02-29",
        "2010-02-30",
        "2008-12-26T00:00:00",
        "2008-13-01",
        "2008-00-10",
        "0050-01-01",
        "not-a-date",
        "2026-12-27",
        19950101,
        true,
        {},
        new Date("invalid"),
        { toDate: () => "not-a-date" },
        {
          toDate: () => {
            throw new Error("boom");
          },
        },
      ];
      for (const value of badValues) {
        try {
          assertDateOfBirthIsAdult(value, now);
          expect.unreachable(`Expected ${JSON.stringify(value)} to fail closed`);
        } catch (err) {
          expect(err).toBeInstanceOf(AgeGateError);
          expect((err as AgeGateError).statusCode).toBe(403);
          expect((err as AgeGateError).code).toBe("AGE_GATE_INVALID_DOB");
        }
      }
    });
  });

  describe("unit: assertCustomerAgeAllowed (users + customers dual lookup)", () => {
    const now = Date.parse("2026-12-26T12:00:00+05:30");

    it("skips empty/guest identities and allows users with no DOB on file", async () => {
      await expect(assertCustomerAgeAllowed("", undefined, now)).resolves.toBeUndefined();
      await expect(assertCustomerAgeAllowed("guest", undefined, now)).resolves.toBeUndefined();
      await expect(assertCustomerAgeAllowed(CUSTOMER, undefined, now)).resolves.toBeUndefined();
    });

    it("denies if either users/{uid} or customers/{uid} reports under-18 or invalid DOB", async () => {
      h.docs.set(`users/${CUSTOMER}`, { dateOfBirth: "2010-05-01" });
      h.docs.set(`customers/${CUSTOMER}`, { dateOfBirth: "1990-01-01" });
      await expect(assertCustomerAgeAllowed(CUSTOMER, undefined, now)).rejects.toMatchObject({
        statusCode: 403,
        code: "AGE_GATE_UNDER_18",
      });

      h.docs.set(`users/${CUSTOMER}`, { dateOfBirth: "1990-01-01" });
      h.docs.set(`customers/${CUSTOMER}`, { dateOfBirth: "2010-05-01" });
      await expect(assertCustomerAgeAllowed(CUSTOMER, undefined, now)).rejects.toMatchObject({
        statusCode: 403,
        code: "AGE_GATE_UNDER_18",
      });

      h.docs.set(`users/${CUSTOMER}`, { dateOfBirth: "invalid" });
      h.docs.set(`customers/${CUSTOMER}`, { dateOfBirth: "1990-01-01" });
      await expect(assertCustomerAgeAllowed(CUSTOMER, undefined, now)).rejects.toMatchObject({
        statusCode: 403,
        code: "AGE_GATE_INVALID_DOB",
      });
    });

    it("fails closed with 503 on Firestore read errors or malformed snapshots", async () => {
      h.throwPaths.add(`users/${CUSTOMER}`);
      await expect(assertCustomerAgeAllowed(CUSTOMER, undefined, now)).rejects.toMatchObject({
        statusCode: 503,
        code: "AGE_VERIFICATION_UNAVAILABLE",
      });

      h.throwPaths.clear();
      h.throwPaths.add(`customers/${CUSTOMER}`);
      await expect(assertCustomerAgeAllowed(CUSTOMER, undefined, now)).rejects.toMatchObject({
        statusCode: 503,
        code: "AGE_VERIFICATION_UNAVAILABLE",
      });

      h.throwPaths.clear();
      h.omitExistsPaths.add(`users/${CUSTOMER}`);
      await expect(assertCustomerAgeAllowed(CUSTOMER, undefined, now)).rejects.toMatchObject({
        statusCode: 503,
        code: "AGE_VERIFICATION_UNAVAILABLE",
      });
    });
  });

  describe("integration: createCashOrder", () => {
    it("denies under-18 and invalid DOB with zero writes, and fails closed on read errors", async () => {
      h.docs.set(`users/${CUSTOMER}`, { dateOfBirth: "2015-01-01" });
      await expect(createCashOrder(CUSTOMER, cashInput("ord_cash_minor"))).rejects.toMatchObject({
        statusCode: 403,
        code: "AGE_GATE_UNDER_18",
      });
      expect(h.docs.has("orders/ord_cash_minor")).toBe(false);

      h.docs.set(`users/${CUSTOMER}`, { dateOfBirth: "1990-01-01" });
      h.docs.set(`customers/${CUSTOMER}`, { dateOfBirth: "2012-03-04" });
      await expect(
        createCashOrder(CUSTOMER, cashInput("ord_cash_cust_minor"))
      ).rejects.toMatchObject({
        statusCode: 403,
        code: "AGE_GATE_UNDER_18",
      });
      expect(h.docs.has("orders/ord_cash_cust_minor")).toBe(false);

      h.docs.delete(`customers/${CUSTOMER}`);
      h.docs.set(`users/${CUSTOMER}`, { dateOfBirth: "2010-02-30" });
      await expect(createCashOrder(CUSTOMER, cashInput("ord_cash_bad_dob"))).rejects.toMatchObject({
        statusCode: 403,
        code: "AGE_GATE_INVALID_DOB",
      });
      expect(h.docs.has("orders/ord_cash_bad_dob")).toBe(false);

      h.docs.delete(`users/${CUSTOMER}`);
      h.throwPaths.add(`users/${CUSTOMER}`);
      await expect(createCashOrder(CUSTOMER, cashInput("ord_cash_read_err"))).rejects.toMatchObject(
        {
          statusCode: 503,
          code: "AGE_VERIFICATION_UNAVAILABLE",
        }
      );
      expect(h.docs.has("orders/ord_cash_read_err")).toBe(false);
    });

    it("allows adults and users without DOB, and preserves idempotent replay of existing orders", async () => {
      h.docs.set(`users/${CUSTOMER}`, { dateOfBirth: "1995-07-20" });
      const created = await createCashOrder(CUSTOMER, cashInput("ord_cash_adult"));
      expect(created.replayed).toBe(false);
      expect(h.docs.has("orders/ord_cash_adult")).toBe(true);

      // Replay of the already-placed order remains idempotent.
      h.docs.set(`users/${CUSTOMER}`, { dateOfBirth: "2015-01-01" });
      const replayed = await createCashOrder(CUSTOMER, cashInput("ord_cash_adult"));
      expect(replayed.replayed).toBe(true);
      expect(replayed.orderId).toBe("ord_cash_adult");
    });
  });

  describe("integration: createOnlineDraft and retireOnlineDraft", () => {
    it("denies under-18, invalid DOB, and read failures with zero writes", async () => {
      h.docs.set(`users/${CUSTOMER}`, { dateOfBirth: "2014-08-15" });
      await expect(
        createOnlineDraft(CUSTOMER, draftInput("ord_on_minor", "att_on_minor"))
      ).rejects.toMatchObject({
        statusCode: 403,
        code: "AGE_GATE_UNDER_18",
      });
      expect(h.docs.has("orders/ord_on_minor")).toBe(false);

      h.docs.set(`users/${CUSTOMER}`, { dateOfBirth: "not-a-date" });
      await expect(
        createOnlineDraft(CUSTOMER, draftInput("ord_on_bad_dob", "att_on_bad_dob"))
      ).rejects.toMatchObject({
        statusCode: 403,
        code: "AGE_GATE_INVALID_DOB",
      });
      expect(h.docs.has("orders/ord_on_bad_dob")).toBe(false);

      h.docs.delete(`users/${CUSTOMER}`);
      h.throwPaths.add(`customers/${CUSTOMER}`);
      await expect(
        createOnlineDraft(CUSTOMER, draftInput("ord_on_err", "att_on_err"))
      ).rejects.toMatchObject({
        statusCode: 503,
        code: "AGE_VERIFICATION_UNAVAILABLE",
      });
      expect(h.docs.has("orders/ord_on_err")).toBe(false);
    });

    it("allows adult draft creation and still lets an under-18 user retire an unpaid draft", async () => {
      h.docs.set(`users/${CUSTOMER}`, { dateOfBirth: "1992-04-11" });
      const draft = await createOnlineDraft(CUSTOMER, draftInput("ord_on_adult", "att_on_adult"));
      expect(draft.replayed).toBe(false);

      h.docs.set(`users/${CUSTOMER}`, { dateOfBirth: "2015-01-01" });
      const retired = await retireOnlineDraft(CUSTOMER, {
        operation: "retire",
        orderId: "ord_on_adult",
        attemptId: "att_on_adult",
      });
      expect(retired.retired).toBe(true);
    });
  });

  describe("integration: createPaymentOrder", () => {
    it("denies under-18 and invalid DOB before calling Razorpay or reusing an open intent", async () => {
      h.docs.set(`users/${CUSTOMER}`, { dateOfBirth: "1992-04-11" });
      await createOnlineDraft(CUSTOMER, draftInput("ord_pay_1", "att_pay_1"));

      // First call with adult profile succeeds.
      const adultRes = await createPaymentOrder({
        orderId: "ord_pay_1",
        customerId: CUSTOMER,
        orderType: "takeaway",
        items: [{ id: "p1", productId: "p1", name: "Classic Veg Burger", price: 100, quantity: 1 }],
        idempotencyKey: "idem_pay_age_1",
      });
      expect(adultRes.razorpayOrderId).toBe("rzp_order_age_gate_test");
      expect(h.gatewayCreate).toHaveBeenCalledTimes(1);

      // Subsequent attempt once profile reports under-18 is refused BEFORE intent reuse or gateway call.
      h.docs.set(`users/${CUSTOMER}`, { dateOfBirth: "2015-01-01" });
      await expect(
        createPaymentOrder({
          orderId: "ord_pay_1",
          customerId: CUSTOMER,
          orderType: "takeaway",
          items: [{ id: "p1", productId: "p1", name: "Classic Veg Burger", price: 100, quantity: 1 }],
          idempotencyKey: "idem_pay_age_1",
        })
      ).rejects.toMatchObject({
        statusCode: 403,
        code: "AGE_GATE_UNDER_18",
      });
      expect(h.gatewayCreate).toHaveBeenCalledTimes(1);

      // Under-18 on customers/{uid} alone also blocks payment creation.
      h.docs.delete(`users/${CUSTOMER}`);
      h.docs.set(`customers/${CUSTOMER}`, { dateOfBirth: "2013-02-02" });
      await expect(
        createPaymentOrder({
          orderId: "ord_pay_1",
          customerId: CUSTOMER,
          orderType: "takeaway",
          items: [{ id: "p1", productId: "p1", name: "Classic Veg Burger", price: 100, quantity: 1 }],
          idempotencyKey: "idem_pay_age_2",
        })
      ).rejects.toMatchObject({
        statusCode: 403,
        code: "AGE_GATE_UNDER_18",
      });
      expect(h.gatewayCreate).toHaveBeenCalledTimes(1);

      // Invalid DOB on users/{uid} also blocks payment creation fail-closed.
      h.docs.delete(`customers/${CUSTOMER}`);
      h.docs.set(`users/${CUSTOMER}`, { dateOfBirth: "2010-02-30" });
      await expect(
        createPaymentOrder({
          orderId: "ord_pay_1",
          customerId: CUSTOMER,
          orderType: "takeaway",
          items: [{ id: "p1", productId: "p1", name: "Classic Veg Burger", price: 100, quantity: 1 }],
          idempotencyKey: "idem_pay_age_invalid",
        })
      ).rejects.toMatchObject({
        statusCode: 403,
        code: "AGE_GATE_INVALID_DOB",
      });
      expect(h.gatewayCreate).toHaveBeenCalledTimes(1);

      // Firestore failure during age check fails closed with 503.
      h.docs.delete(`customers/${CUSTOMER}`);
      h.throwPaths.add(`users/${CUSTOMER}`);
      await expect(
        createPaymentOrder({
          orderId: "ord_pay_1",
          customerId: CUSTOMER,
          orderType: "takeaway",
          items: [{ id: "p1", productId: "p1", name: "Classic Veg Burger", price: 100, quantity: 1 }],
          idempotencyKey: "idem_pay_age_3",
        })
      ).rejects.toMatchObject({
        statusCode: 503,
        code: "AGE_VERIFICATION_UNAVAILABLE",
      });
      expect(h.gatewayCreate).toHaveBeenCalledTimes(1);
    });
  });
});
