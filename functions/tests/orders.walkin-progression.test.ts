import { beforeEach, describe, expect, it, vi } from "vitest";

const { documents, database } = vi.hoisted(() => {
  const documents: Record<string, Record<string, unknown>> = {};
  const reference = (collection: string, id: string) => ({
    path: `${collection}/${id}`,
    get: async () => ({ exists: !!documents[`${collection}/${id}`], data: () => documents[`${collection}/${id}`] }),
  });
  return {
    documents,
    database: {
      collection: (name: string) => ({ doc: (id: string) => reference(name, id) }),
      runTransaction: async (callback: (transaction: unknown) => Promise<unknown>) => callback({
        get: async (ref: { path: string }) => ({ exists: !!documents[ref.path], data: () => documents[ref.path] }),
        update: (ref: { path: string }, data: Record<string, unknown>) => { documents[ref.path] = { ...documents[ref.path], ...data }; },
      }),
    },
  };
});

vi.mock("../src/core/firebase", () => ({ db: database }));
vi.mock("firebase-admin", () => ({ firestore: { FieldValue: { serverTimestamp: () => "timestamp", arrayUnion: (value: unknown) => [value] } } }));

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

import { bumpOrderStatus } from "../src/modules/orders/orderStatus";

describe("walk-in payment progression", () => {
  beforeEach(() => {
    documents["orders/walkin"] = {
      customerId: "cust_walkin", branchId: "b1", fulfillment: "takeaway",
      status: { code: "PLACED", terminal: false }, paymentMethod: "upi", paymentStatus: "pending",
      payment: { method: "upi", status: "pending" },
    };
  });

  it("refuses pending UPI before changing the order", async () => {
    const before = JSON.stringify(documents["orders/walkin"]);
    await expect(bumpOrderStatus({ orderId: "walkin", status: "accepted" })).rejects.toMatchObject({ code: "ORDER_NOT_PAID", statusCode: 409 });
    expect(JSON.stringify(documents["orders/walkin"])).toBe(before);
  });

  it("allows pending COD to enter the kitchen (cash hand-over semantics unchanged)", async () => {
    documents["orders/walkin"].paymentMethod = "cod";
    documents["orders/walkin"].payment = { method: "cod", status: "pending" };
    await expect(bumpOrderStatus({ orderId: "walkin", status: "accepted" })).resolves.toMatchObject({ status: { code: "CONFIRMED" } });
  });

  it("lets a PAID counter-UPI walk-in move through accepted / preparing / ready", async () => {
    Object.assign(documents["orders/walkin"], {
      paymentStatus: "completed",
      payment: { method: "upi", status: "completed" },
      counterUpiCollectedPaise: 10_900,
      walkInActorUid: "staff_uid",
    });
    await expect(bumpOrderStatus({ orderId: "walkin", status: "accepted" })).resolves.toMatchObject({ status: { code: "CONFIRMED" } });
    await expect(bumpOrderStatus({ orderId: "walkin", status: "preparing" })).resolves.toMatchObject({ status: { code: "PREPARING" } });
    await expect(bumpOrderStatus({ orderId: "walkin", status: "ready" })).resolves.toMatchObject({ status: { code: "READY_FOR_PICKUP" } });
  });

  it("stamps counterUpiCompletedAtMs at terminal hand-over without moving the entry month", async () => {
    Object.assign(documents["orders/walkin"], {
      fulfillment: "takeaway",
      orderType: "takeaway",
      paymentStatus: "completed",
      payment: { method: "upi", status: "completed" },
      counterUpiCollectedPaise: 10_900,
      walkInActorUid: "staff_uid",
      settlementEffectiveAtMs: 1_700_000_000_000,
    });
    const before = Date.now();
    await expect(bumpOrderStatus({ orderId: "walkin", status: "delivered" })).resolves.toMatchObject({ status: { code: "PICKED_UP" } });
    const stamped = Number(documents["orders/walkin"].counterUpiCompletedAtMs);
    expect(Number.isSafeInteger(stamped)).toBe(true);
    expect(stamped).toBeGreaterThanOrEqual(before);
    expect(documents["orders/walkin"].settlementEffectiveAtMs).toBe(1_700_000_000_000);
    expect(documents["orders/walkin"]).not.toHaveProperty("cashCollectedPaise");
    expect(documents["orders/walkin"]).not.toHaveProperty("paymentChannel");
  });

  it("a paid counter-UPI cancel keeps counter semantics — no gateway refund is invented", async () => {
    Object.assign(documents["orders/walkin"], {
      paymentStatus: "completed",
      payment: { method: "upi", status: "completed" },
      counterUpiCollectedPaise: 10_900,
      walkInActorUid: "staff_uid",
    });
    await expect(bumpOrderStatus({ orderId: "walkin", status: "cancelled" })).resolves.toMatchObject({ status: { code: "CANCELLED" } });
    const after: any = documents["orders/walkin"];
    expect(after.petpoojaCancelStatus).toBe("pending");
    expect(after.petpoojaCancelReasonClass).toBe("order_cancelled");
    expect(after.paymentStatus).toBe("completed");
    expect(after).not.toHaveProperty("paymentChannel");
    expect(after).not.toHaveProperty("refundStatus");
    expect(after).not.toHaveProperty("refundId");
  });
});
