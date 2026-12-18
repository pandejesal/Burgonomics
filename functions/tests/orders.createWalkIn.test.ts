import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
  const docs: Record<string, any> = {};
  let tail = Promise.resolve();
  let failAudit = false;
  const db = {
    collection: (collection: string) => ({ doc: (id = "audit") => ({ path: `${collection}/${id}`, id }) }),
    runTransaction: async (callback: (tx: any) => Promise<any>) => {
      const previous = tail;
      let release!: () => void;
      tail = new Promise<void>((resolve) => { release = resolve; });
      await previous;
      const writes: Array<{ path: string; data: any }> = [];
      let wrote = false;
      try {
        const result = await callback({
          get: async (ref: { path: string }) => {
            if (wrote) throw new Error("Firestore reads must precede writes");
            return { exists: Object.hasOwn(docs, ref.path), data: () => docs[ref.path] };
          },
          create: (ref: { path: string }, data: any) => {
            wrote = true;
            if (Object.hasOwn(docs, ref.path)) throw new Error("already exists");
            writes.push({ path: ref.path, data });
          },
          set: (ref: { path: string }, data: any) => {
            wrote = true;
            writes.push({ path: ref.path, data });
          },
        });
        if (failAudit && writes.some((write) => write.path.startsWith("admin_audit_logs/"))) throw new Error("audit commit unavailable");
        for (const write of writes) docs[write.path] = write.data;
        return result;
      } finally { release(); }
    },
  };
  return { docs, db, setFailAudit: (value: boolean) => { failAudit = value; } };
});
vi.mock("../src/core/firebase", () => ({ db: state.db }));
vi.mock("firebase-admin", () => ({ firestore: { FieldValue: { serverTimestamp: () => "timestamp" } } }));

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

import { createWalkIn, createWalkInSchema } from "../src/modules/orders/createWalkIn";

// Exclusive GST (owner decision 2026-12-16): the ₹100 menu price is PRE-GST,
// so a dine-in counter bill (no packaging) is ₹100 + 5% GST = ₹105 (10500p).
const input = () => ({ requestId: "request-123", branchId: "b1", orderType: "dinein" as const, tender: "cash" as const, items: [{ productId: "p1", quantity: 1 }], expectedTotalPaise: 10500 });
const orders = () => Object.entries(state.docs).filter(([path]) => path.startsWith("orders/"));
const create = (body = input()) => createWalkIn("staff", body);

beforeEach(() => {
  for (const key of Object.keys(state.docs)) delete state.docs[key];
  state.setFailAudit(false);
  state.docs["admins/staff"] = { role: "branch_staff", branchIds: ["b1"] };
  state.docs["users/staff"] = { active: true };
  state.docs["branches/b1"] = {};
  state.docs["products/p1"] = { name: "Burger", branchId: "b1", price: 100, inStock: true, petpoojaItemId: "pos1" };
});

describe("walk-in creation", () => {
  it.each(["support", "regional_manager", "customer", "unknown"])("denies %s", async (role) => {
    state.docs["admins/staff"].role = role;
    await expect(create()).rejects.toMatchObject({ statusCode: 403 });
    expect(orders()).toHaveLength(0);
  });
  it("requires an authenticated actor and assigned branch", async () => {
    await expect(createWalkIn("", input())).rejects.toMatchObject({ statusCode: 401 });
    state.docs["admins/staff"].branchIds = ["other"];
    await expect(create()).rejects.toMatchObject({ statusCode: 403 });
  });

  it("review sweep: a suspended operator cannot book a counter order", async () => {
    state.docs["users/staff"].active = false;
    await expect(create()).rejects.toMatchObject({ statusCode: 403, code: "ACCOUNT_INACTIVE" });
    expect(orders()).toHaveLength(0);
  });

  it("review sweep: a stale staff token cannot override the registry's customer role", async () => {
    // The service reads admins/{uid}, never the asserted token claims.
    state.docs["admins/staff"].role = "customer";
    await expect(create()).rejects.toMatchObject({ statusCode: 403 });
    expect(orders()).toHaveLength(0);
  });
  it.each(["brand_owner", "developer"])("allows %s on a real branch", async (role) => {
    state.docs["admins/staff"] = { role };
    expect((await create()).replayed).toBe(false);
  });
  it.each([
    ["unavailable", { inStock: false }, 503],
    ["foreign", { branchId: "other" }, 503],
    ["nonfinite price", { price: Number.NaN }, 503],
    ["configurable", { customizations: [{ id: "variation" }] }, 422],
  ])("refuses %s products", async (_label, update, statusCode) => {
    Object.assign(state.docs["products/p1"], update);
    await expect(create()).rejects.toMatchObject({ statusCode });
    expect(orders()).toHaveLength(0);
  });
  it("strictly rejects caller price, payment and unknown fields", () => {
    for (const field of ["price", "tax", "fee", "paymentChannel", "status", "providerId"]) {
      expect(createWalkInSchema.safeParse({ ...input(), [field]: 1 }).success).toBe(false);
      expect(createWalkInSchema.safeParse({ ...input(), items: [{ ...input().items[0], [field]: 1 }] }).success).toBe(false);
    }
  });
  it("returns price changed with authoritative totals without writing", async () => {
    // Exclusive GST: ₹100 pre-GST food + ₹5 GST = ₹105.
    await expect(create({ ...input(), expectedTotalPaise: 1 })).rejects.toMatchObject({ statusCode: 409, code: "PRICE_CHANGED", totals: { grandTotal: 105, foodGst: 5, gst: 5, taxModel: "exclusive" } });
    expect(orders()).toHaveLength(0);
  });
  it("replays the original receipt without repricing and rejects changed payload", async () => {
    const first = await create();
    state.docs["products/p1"].price = 999;
    const replay = await create();
    expect(replay).toEqual({ ...first, replayed: true });
    // CHANGED FOR F5 (staging 2026-11-21): this assertion used to require a
    // 409 IDEMPOTENCY_CONFLICT for the same cart under a different
    // expectedTotalPaise. That is the bug F5 reports: after a PRICE_CHANGED
    // refusal the till retries at the server's total under the same request id
    // and must be recognised as the SAME order, not a new one. The total is a
    // confirmation, not an identity, so the honest answer here is the receipt
    // the order was actually booked at. A different CART is still refused
    // (next assertion, and tests/orders.createWalkIn-f5-replay.test.ts).
    const sameOrderNewTotal = await create({ ...input(), expectedTotalPaise: 99900 });
    expect(sameOrderNewTotal).toEqual({ ...first, replayed: true });
    await expect(create({ ...input(), items: [{ productId: "p1", quantity: 2 }] })).rejects.toMatchObject({ statusCode: 409, code: "IDEMPOTENCY_CONFLICT" });
    expect(orders()).toHaveLength(1);
    state.docs["admins/staff"].branchIds = [];
    await expect(create()).rejects.toMatchObject({ statusCode: 403 });
  });
  it("refuses to replay a receipt once the order is no longer PLACED", async () => {
    const first = await create();
    const orderPath = `orders/${first.orderId}`;
    // Cancelled order: the stored receipt still says PLACED/paid, the order does not.
    state.docs[orderPath].status = { code: "CANCELLED", label: "Cancelled", kind: "cancelled", terminal: true };
    const cancelled = await create().catch((error) => error);
    expect(cancelled).toMatchObject({ statusCode: 409, code: "ORDER_NOT_PLACED" });
    expect(cancelled).not.toHaveProperty("orderId");
    // The terminal flag alone refuses, even under a PLACED code.
    state.docs[orderPath].status = { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: true };
    await expect(create()).rejects.toMatchObject({ statusCode: 409, code: "ORDER_NOT_PLACED" });
    // Legacy string status shape is normalised the same way.
    state.docs[orderPath].status = "cancelled";
    await expect(create()).rejects.toMatchObject({ statusCode: 409, code: "ORDER_NOT_PLACED" });
    // Still PLACED: the original receipt replays unchanged.
    state.docs[orderPath].status = { code: "PLACED", label: "Order placed", kind: "upcoming", terminal: false };
    expect(await create()).toEqual({ ...first, replayed: true });
    expect(orders()).toHaveLength(1);
  });
  it("serializes concurrent duplicates into one order and audit", async () => {
    const results = await Promise.all([create(), create()]);
    expect(results.map((result) => result.replayed).sort()).toEqual([false, true]);
    expect(orders()).toHaveLength(1);
    expect(Object.keys(state.docs).filter((path) => path.startsWith("admin_audit_logs/"))).toHaveLength(1);
  });
  it("stamps the audit row with the canonical 730-day expiresAt", async () => {
    const before = Date.now();
    const result = await create();
    const audit = state.docs[`admin_audit_logs/${result.orderId}`];
    expect(audit).toBeTruthy();
    expect(audit.expiresAt).toBeInstanceOf(Date);
    const retentionMs = 730 * 24 * 60 * 60 * 1000;
    expect(audit.expiresAt.getTime()).toBeGreaterThanOrEqual(before + retentionMs);
    expect(audit.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + retentionMs);
  });
  it("does not commit an order if audit creation fails", async () => {
    state.setFailAudit(true);
    await expect(create()).rejects.toBeDefined();
    expect(orders()).toHaveLength(0);
  });
  it("keeps cash pending without capture markers (byte-unchanged cash path)", async () => {
    const result = await createWalkIn("staff", input());
    const order = state.docs[`orders/${result.orderId}`];
    expect(order.paymentStatus).toBe("pending");
    expect(order.payment).toEqual({ method: "cod", status: "pending" });
    expect(order.paymentMethod).toBe("cod");
    expect(order.items[0]).toMatchObject({ productId: "p1", petpoojaItemId: "pos1", name: "Burger", price: 100 });
    expect(order).not.toHaveProperty("paymentChannel");
    expect(order).not.toHaveProperty("paidAt");
    expect(order.payment).not.toHaveProperty("capturedAmountPaise");
    expect(order).not.toHaveProperty("counterUpiCollectedPaise");
    expect(order).not.toHaveProperty("receiptEvidence");
    expect(order).not.toHaveProperty("counterUpiCompletedAtMs");
    expect(result.settlementAvailable).toBe(false);
  });

  it("records UPI as paid at till entry with counter_upi evidence and no cash stamp", async () => {
    const before = Date.now();
    const result = await createWalkIn("staff", { ...input(), tender: "upi" });
    const order = state.docs[`orders/${result.orderId}`];
    expect(result.paymentStatus).toBe("completed");
    expect(order.paymentStatus).toBe("completed");
    expect(order.payment).toEqual({ method: "upi", status: "completed" });
    expect(order.paymentMethod).toBe("upi");
    expect(order.customerId).toBe("cust_walkin");
    expect(order.walkInActorUid).toBe("staff");
    expect(order.counterUpiCollectedPaise).toBe(10_500);
    expect(order.receiptEvidence).toMatchObject({
      kind: "counter_upi", paise: 10_500, by: "server",
    });
    expect(order.receiptEvidence.stampedAtMs).toBeGreaterThanOrEqual(before);
    expect(order.settlementEffectiveAtMs).toBeGreaterThanOrEqual(before);
    // The completion stamp belongs to the TERMINAL hand-over, not to entry.
    expect(order).not.toHaveProperty("counterUpiCompletedAtMs");
    expect(order).not.toHaveProperty("cashCollectedPaise");
    expect(order).not.toHaveProperty("cashCompletedAtMs");
    expect(order).not.toHaveProperty("paymentChannel");
    expect(order.payment).not.toHaveProperty("capturedAmountPaise");
    expect(result.settlementAvailable).toBe(false);
  });

  it("stamps a zero-due counter UPI as completed with zero-paise evidence", async () => {
    state.docs["products/p1"].price = 0;
    const result = await createWalkIn("staff", { ...input(), tender: "upi", expectedTotalPaise: 0 });
    const order = state.docs[`orders/${result.orderId}`];
    expect(result.paymentStatus).toBe("completed");
    expect(order.counterUpiCollectedPaise).toBe(0);
    expect(order.receiptEvidence).toMatchObject({ kind: "counter_upi", paise: 0, by: "server" });
  });

  it("replays a paid UPI receipt without rebuilding a pending one; a different tender conflicts", async () => {
    const first = await createWalkIn("staff", { ...input(), tender: "upi" });
    expect(first.paymentStatus).toBe("completed");
    const replay = await createWalkIn("staff", { ...input(), tender: "upi" });
    expect(replay).toEqual({ ...first, replayed: true });
    expect(replay.paymentStatus).toBe("completed");
    expect(orders()).toHaveLength(1);
    await expect(createWalkIn("staff", input())).rejects.toMatchObject({
      statusCode: 409, code: "IDEMPOTENCY_CONFLICT",
    });
    expect(orders()).toHaveLength(1);
  });
  it("refuses delivery explicitly", async () => {
    await expect(createWalkIn("staff", { ...input(), orderType: "delivery" })).rejects.toMatchObject({ statusCode: 422 });
  });
});


describe("cycle 9c counter settlement stamp (real createWalkIn)", () => {
  it.each(["dinein", "takeaway"] as const)("%s walk-in stamps the top level with the cash semantics", async (orderType) => {
    const before = Date.now();
    let body = { ...input(), orderType };
    try {
      await createWalkIn("staff", body);
    } catch (err: any) {
      if (err?.code !== "PRICE_CHANGED") throw err;
      body = { ...body, expectedTotalPaise: err.totals.split.totalAmountPaise };
      await createWalkIn("staff", body);
    }
    const order: any = Object.values(state.docs).find((d: any) => d?.orderId === "walkin_19e5d7d94d1c1b8f4a4e2c6c5b0b6db0" && d?.customerId === "cust_walkin")
      ?? Object.values(state.docs).find((d: any) => d?.customerId === "cust_walkin" && d?.orderType === orderType);
    expect(order).toBeTruthy();
    expect(typeof order.settlementEffectiveAtMs).toBe("number");
    expect(order.settlementEffectiveAtMs).toBeGreaterThanOrEqual(before);
    expect(order.settlementCaptureState).toBe("confirmed");
    expect(order.settlementCaptureUnresolved).toBe(false);
  });
});
