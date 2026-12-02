import { describe, it, expect } from "vitest";
import { petpoojaReplayKey } from "../src/modules/petpooja/item86ingSync";

// Petpooja sends NO event ids (vendor-confirmed 2026-12), so duplicate
// suppression has to be derived from the callback itself. The key must be
// stable for a re-delivered body and distinct for every legitimate callback —
// a collision would silently DROP a real status update.

const REST = "31z58ciw0h";
const ORDER = "ord_replay_key";

const accepted = {
  order_id: ORDER,
  restID: REST,
  orderID: ORDER,
  status: "Accept",
};

describe("petpoojaReplayKey", () => {
  const base = { restId: REST, orderId: ORDER, intent: "accepted", payload: accepted };

  it("is a bounded, Firestore-safe id", () => {
    const key = petpoojaReplayKey(base);
    expect(key).toMatch(/^pr_[0-9a-f]{64}$/);
    expect(key.length).toBeLessThan(200);
  });

  it("is stable regardless of payload property order", () => {
    const reordered = {
      status: "Accept",
      orderID: ORDER,
      restID: REST,
      order_id: ORDER,
    };
    expect(petpoojaReplayKey({ ...base, payload: reordered })).toBe(petpoojaReplayKey(base));
  });

  it("is stable for nested payloads with reordered keys", () => {
    const left = { restID: REST, orderID: ORDER, status: "Accept", extra: { a: 1, b: 2 } };
    const right = { extra: { b: 2, a: 1 }, orderID: ORDER, status: "Accept", restID: REST };
    expect(petpoojaReplayKey({ ...base, payload: right })).toBe(
      petpoojaReplayKey({ ...base, payload: left })
    );
  });

  it.each([
    ["outlet", { restId: "other_outlet" }],
    ["order", { orderId: "other_order" }],
    ["intent", { intent: "cancelled" }],
    ["payload", { payload: { ...accepted, note: "different" } }],
  ])("changes when the %s changes (distinct callbacks never collide)", (_label, patch) => {
    expect(petpoojaReplayKey({ ...base, ...(patch as any) })).not.toBe(petpoojaReplayKey(base));
  });

  it("does not collide across fields that could be concatenated ambiguously", () => {
    // `a|b` + `c` must not hash the same as `a` + `b|c`; the key is built from a
    // JSON array, so separators inside a field cannot shift the boundary.
    const left = petpoojaReplayKey({
      restId: "a|b",
      orderId: "c",
      intent: "accepted",
      payload: accepted,
    });
    const right = petpoojaReplayKey({
      restId: "a",
      orderId: "b|c",
      intent: "accepted",
      payload: accepted,
    });
    expect(left).not.toBe(right);
  });
});
