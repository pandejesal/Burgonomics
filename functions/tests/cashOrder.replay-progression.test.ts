import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Regression: an idempotent cash-order replay carries the SAME (orderId, attemptId)
 * and `cashRequestHash`, but the kitchen/staff/POS may already have accepted the
 * order after the client's first create response was lost (`PLACED` ->
 * `CONFIRMED` / `PREPARING` / `READY_FOR_PICKUP` / `OUT_FOR_DELIVERY`).
 *
 * A non-terminal replay must hand back the ORIGINAL receipt (`replayed: true`)
 * with zero new writes (so no duplicate order doc and no duplicate POS/KOT push
 * enqueue), never a 409 `ORDER_NOT_PLACED`. Terminal orders still refuse with
 * 409 `ORDER_NOT_PLACED`, and a different cart still refuses with 409
 * `IDEMPOTENCY_CONFLICT`.
 */
const h = vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  const docs = new Map<string, any>();
  const appliedWrites: Array<{ path: string; kind: string }> = [];
  const copy = (value: any) => (value === undefined ? undefined : structuredClone(value));
  const apply = (path: string, data: any, merge?: boolean) => {
    docs.set(path, merge ? { ...(docs.get(path) ?? {}), ...copy(data) } : copy(data));
  };
  const ref = (collection: string, id: string) => ({
    id,
    path: `${collection}/${id}`,
    collection: (name: string) => ({ doc: (childId: string) => ref(`${collection}/${id}/${name}`, childId) }),
    get: async () => ({
      exists: docs.has(`${collection}/${id}`),
      id,
      data: () => copy(docs.get(`${collection}/${id}`)),
    }),
    set: async (data: any, options?: { merge?: boolean }) => apply(`${collection}/${id}`, data, options?.merge),
  });
  const db: any = {
    collection: (name: string) => ({ doc: (id: string) => ref(name, id) }),
    runTransaction: async (callback: (tx: any) => Promise<any>) => {
      const pending: Array<() => void> = [];
      const stagedPaths: Array<{ path: string; kind: string }> = [];
      const result = await callback({
        get: async (reference: any) => reference.get(),
        set: (reference: any, data: any, options?: { merge?: boolean }) => {
          stagedPaths.push({ path: reference.path, kind: "set" });
          pending.push(() => apply(reference.path, data, options?.merge));
        },
        create: (reference: any, data: any) => {
          if (docs.has(reference.path)) throw new Error("already exists");
          stagedPaths.push({ path: reference.path, kind: "create" });
          pending.push(() => apply(reference.path, data, false));
        },
        update: (reference: any, data: any) => {
          stagedPaths.push({ path: reference.path, kind: "update" });
          pending.push(() => apply(reference.path, data, true));
        },
      });
      for (const write of pending) write();
      appliedWrites.push(...stagedPaths);
      return result;
    },
  };
  return {
    docs,
    db,
    appliedWrites,
    reset: () => {
      docs.clear();
      appliedWrites.length = 0;
    },
  };
});

vi.mock("../src/core/firebase", () => ({ db: h.db }));
vi.mock("firebase-admin", () => {
  const firestore: any = vi.fn(() => h.db);
  firestore.FieldValue = {
    serverTimestamp: () => "SERVER_TS",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
    delete: () => "DELETE",
  };
  return {
    default: { firestore: vi.fn(() => h.db), auth: vi.fn(() => ({})), initializeApp: vi.fn(), apps: [{ name: "mock" }] },
    firestore,
    auth: vi.fn(() => ({})),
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

import { createCashOrder } from "../src/modules/orders/createCashOrder";
import { handleCreateCashOrder } from "../src/modules/orders/createCashOrderRoute";

const CUSTOMER = "customer_a";
const ORDER = "ord_cash_prog_1";
const ATTEMPT = { attemptId: "attempt_cash_prog_1" };

function seed() {
  h.docs.set("branches/branch_a", {
    name: "Surat Adajan",
    packagingFee: 15,
    cashOnDelivery: { enabled: true, maxOrderValuePaise: 500000 },
  });
  h.docs.set("products/p1", {
    name: "Paneer Makhani Burger",
    branchId: "branch_a",
    price: 100,
    inStock: true,
  });
  h.docs.set("stores/s1", { partnerBranchId: "branch_a" });
}

/** ₹100 pre-GST food + ₹15 packaging + 5% GST on each = ₹120.75 (12075 paise). */
const baseInput = (extra: Record<string, any> = {}) => ({
  orderId: ORDER,
  storeId: "s1",
  orderType: "takeaway" as const,
  items: [{ productId: "p1", quantity: 1 }],
  expectedTotalPaise: 12075,
  ...extra,
});

function advanceOrderStatus(status: Record<string, any> | string) {
  const path = `orders/${ORDER}`;
  h.docs.set(path, { ...h.docs.get(path), status });
}

function orderDocPaths() {
  return [...h.docs.keys()].filter((path) => path.startsWith("orders/"));
}

beforeEach(() => {
  h.reset();
  seed();
});

describe("cash order idempotent replay across kitchen progression", () => {
  it("replays a PLACED order with the same hash (baseline, attempt and order-id lanes)", async () => {
    const firstAttempt = await createCashOrder(CUSTOMER, baseInput(ATTEMPT));
    expect(firstAttempt).toMatchObject({ orderId: ORDER, replayed: false });
    await expect(createCashOrder(CUSTOMER, baseInput(ATTEMPT))).resolves.toEqual({
      ...firstAttempt,
      replayed: true,
    });

    const plainOrderId = ORDER.replace("prog", "plain");
    const firstPlain = await createCashOrder(CUSTOMER, baseInput({ orderId: plainOrderId }));
    await expect(createCashOrder(CUSTOMER, baseInput({ orderId: plainOrderId }))).resolves.toEqual({
      ...firstPlain,
      replayed: true,
    });
    expect(orderDocPaths()).toHaveLength(2);
  });

  it.each([
    { code: "CONFIRMED", label: "Order confirmed", kind: "upcoming", terminal: false },
    { code: "ACCEPTED", label: "Order accepted", kind: "upcoming", terminal: false },
    { code: "PREPARING", label: "Preparing your order", kind: "in_progress", terminal: false },
    { code: "READY_FOR_PICKUP", label: "Ready for pickup", kind: "in_progress", terminal: false },
    { code: "READY", label: "Ready", kind: "in_progress", terminal: false },
    { code: "OUT_FOR_DELIVERY", label: "Out for delivery", kind: "in_progress", terminal: false },
  ])("replays original receipt after progression to $code on both replay lanes", async (status) => {
    // Attempt-bound lane (attemptId + same cart hash).
    const firstAttempt = await createCashOrder(CUSTOMER, baseInput(ATTEMPT));
    advanceOrderStatus({ ...status });
    const orderBeforeReplay = h.docs.get(`orders/${ORDER}`);
    h.appliedWrites.length = 0;

    const attemptReplay = await createCashOrder(CUSTOMER, baseInput(ATTEMPT));
    expect(attemptReplay).toEqual({ ...firstAttempt, replayed: true });
    expect(attemptReplay).toMatchObject({ orderId: ORDER, replayed: true, cashDuePaise: 12075 });

    // Replay is read-only: no order rewrite, no KOT queue re-stamp / POS push.
    expect(h.appliedWrites).toHaveLength(0);
    expect(h.docs.get(`orders/${ORDER}`)).toEqual(orderBeforeReplay);
    expect(orderDocPaths()).toHaveLength(1);

    // Order-id lane (orderId + same cart hash, no attemptId).
    const plainId = `${ORDER}_${status.code}`;
    const firstPlain = await createCashOrder(CUSTOMER, baseInput({ orderId: plainId }));
    h.docs.set(`orders/${plainId}`, { ...h.docs.get(`orders/${plainId}`), status: { ...status } });
    h.appliedWrites.length = 0;

    const plainReplay = await createCashOrder(CUSTOMER, baseInput({ orderId: plainId }));
    expect(plainReplay).toEqual({ ...firstPlain, replayed: true });
    expect(h.appliedWrites).toHaveLength(0);
    expect(orderDocPaths()).toHaveLength(2);
  });

  it("replays after progression even if the menu price moved since placement", async () => {
    const first = await createCashOrder(CUSTOMER, baseInput(ATTEMPT));
    advanceOrderStatus({ code: "PREPARING", label: "Preparing", kind: "in_progress", terminal: false });
    h.docs.set("products/p1", { ...h.docs.get("products/p1"), price: 250 });
    h.appliedWrites.length = 0;

    await expect(createCashOrder(CUSTOMER, baseInput(ATTEMPT))).resolves.toEqual({
      ...first,
      replayed: true,
    });
    expect(h.appliedWrites).toHaveLength(0);
  });

  it("still refuses a CANCELLED order (status.terminal === true) on both replay lanes", async () => {
    await createCashOrder(CUSTOMER, baseInput(ATTEMPT));
    const plainId = `${ORDER}_no_attempt`;
    await createCashOrder(CUSTOMER, baseInput({ orderId: plainId }));
    advanceOrderStatus({ code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true });
    h.docs.set(`orders/${plainId}`, {
      ...h.docs.get(`orders/${plainId}`),
      status: { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true },
    });
    h.appliedWrites.length = 0;

    await expect(createCashOrder(CUSTOMER, baseInput(ATTEMPT))).rejects.toMatchObject({
      statusCode: 409,
      code: "ORDER_NOT_PLACED",
    });
    await expect(createCashOrder(CUSTOMER, baseInput({ orderId: plainId }))).rejects.toMatchObject({
      statusCode: 409,
      code: "ORDER_NOT_PLACED",
    });
    expect(h.appliedWrites).toHaveLength(0);
    expect(orderDocPaths()).toHaveLength(2);
  });

  it("refuses non-PLACED terminal end states (REJECTED via flag, COMPLETED / DELIVERED codes)", async () => {
    const rejectedId = `${ORDER}_rej`;
    await createCashOrder(CUSTOMER, baseInput({ orderId: rejectedId, attemptId: "att_rej" }));
    h.docs.set(`orders/${rejectedId}`, {
      ...h.docs.get(`orders/${rejectedId}`),
      status: { code: "REJECTED", label: "Rejected", kind: "failed", terminal: true },
    });
    await expect(
      createCashOrder(CUSTOMER, baseInput({ orderId: rejectedId, attemptId: "att_rej" }))
    ).rejects.toMatchObject({ statusCode: 409, code: "ORDER_NOT_PLACED" });

    const completedId = `${ORDER}_done`;
    await createCashOrder(CUSTOMER, baseInput({ orderId: completedId }));
    h.docs.set(`orders/${completedId}`, {
      ...h.docs.get(`orders/${completedId}`),
      status: { code: "COMPLETED", label: "Completed", kind: "completed" },
    });
    await expect(createCashOrder(CUSTOMER, baseInput({ orderId: completedId }))).rejects.toMatchObject({
      statusCode: 409,
      code: "ORDER_NOT_PLACED",
    });

    const deliveredId = `${ORDER}_del`;
    await createCashOrder(CUSTOMER, baseInput({ orderId: deliveredId }));
    advanceDelivered(deliveredId);
    await expect(createCashOrder(CUSTOMER, baseInput({ orderId: deliveredId }))).rejects.toMatchObject({
      statusCode: 409,
      code: "ORDER_NOT_PLACED",
    });
  });

  function advanceDelivered(orderId: string) {
    const path = `orders/${orderId}`;
    h.docs.set(path, { ...h.docs.get(path), status: "DELIVERED" });
  }

  it("refuses a missing order on replay with 409 ORDER_NOT_PLACED", async () => {
    await createCashOrder(CUSTOMER, baseInput(ATTEMPT));
    h.docs.delete(`orders/${ORDER}`);
    await expect(createCashOrder(CUSTOMER, baseInput(ATTEMPT))).rejects.toMatchObject({
      statusCode: 409,
      code: "ORDER_NOT_PLACED",
    });
  });

  it("still throws 409 IDEMPOTENCY_CONFLICT when cart changes after progression (both lanes)", async () => {
    await createCashOrder(CUSTOMER, baseInput(ATTEMPT));
    const plainId = `${ORDER}_cart`;
    await createCashOrder(CUSTOMER, baseInput({ orderId: plainId }));
    advanceOrderStatus({ code: "CONFIRMED", label: "Order confirmed", kind: "upcoming", terminal: false });
    h.docs.set(`orders/${plainId}`, {
      ...h.docs.get(`orders/${plainId}`),
      status: { code: "CONFIRMED", label: "Order confirmed", kind: "upcoming", terminal: false },
    });
    const changedCart = {
      items: [{ productId: "p1", quantity: 2 }],
      expectedTotalPaise: 22650,
    };

    await expect(createCashOrder(CUSTOMER, baseInput({ ...ATTEMPT, ...changedCart }))).rejects.toMatchObject({
      statusCode: 409,
      code: "IDEMPOTENCY_CONFLICT",
    });
    await expect(createCashOrder(CUSTOMER, baseInput({ orderId: plainId, ...changedCart }))).rejects.toMatchObject({
      statusCode: 409,
      code: "IDEMPOTENCY_CONFLICT",
    });
    expect(orderDocPaths()).toHaveLength(2);
  });

  it("canonicalizes nested customization/modifier key order in requestHashOf and rethrows non-transient crashes as 500", async () => {
    h.docs.set("products/p1", {
      ...h.docs.get("products/p1"),
      customizations: [
        {
          id: "grp_1",
          name: "Extras",
          maxSelect: 2,
          options: [
            { id: "opt_1", name: "Cheese", price: 0 },
            { id: "mod_1", name: "Spicy", price: 0 },
          ],
        },
      ],
    });
    const first = await createCashOrder(
      CUSTOMER,
      baseInput({
        orderId: "ord_cash_canon_1",
        attemptId: "att_cash_canon_1",
        items: [
          {
            productId: "p1",
            quantity: 1,
            customizations: [{ id: "opt_1", name: "Cheese", priceDelta: 0 }],
            modifiers: [{ id: "mod_1", groupId: "grp_1", priceDelta: 0 }],
          },
        ],
      })
    );
    const reordered = await createCashOrder(
      CUSTOMER,
      baseInput({
        orderId: "ord_cash_canon_1",
        attemptId: "att_cash_canon_1",
        items: [
          {
            productId: "p1",
            quantity: 1,
            customizations: [{ priceDelta: 0, name: "Cheese", id: "opt_1" }],
            modifiers: [{ priceDelta: 0, groupId: "grp_1", id: "mod_1" }],
          },
        ],
      })
    );
    expect(reordered.replayed).toBe(true);
    expect(reordered.orderId).toBe(first.orderId);

    const origRunTx = h.db.runTransaction;
    h.db.runTransaction = () => {
      throw new TypeError("deterministic cash crash");
    };
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const status = vi.fn().mockReturnThis();
      const json = vi.fn();
      await handleCreateCashOrder(
        { user: { uid: CUSTOMER }, body: baseInput({ orderId: "ord_cash_crash" }) } as any,
        { status, json } as any
      );
      expect(status).toHaveBeenCalledWith(500);
      expect(json).toHaveBeenCalledWith(expect.objectContaining({ code: "CASH_ORDER_FAILED" }));
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
      h.db.runTransaction = origRunTx;
    }
  });
});
