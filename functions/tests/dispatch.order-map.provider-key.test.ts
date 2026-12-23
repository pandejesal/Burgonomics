import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Provider-qualified dispatch bindings.
 *
 * The legacy `dispatch_order_map/{providerOrderId}` keys on the provider's id
 * ALONE: two couriers that mint the same string collide and the first booking
 * is silently rebound. The qualified sibling map keeps one row per
 * (provider, id) so both bookings resolve to their own order.
 */
const h = vi.hoisted(() => {
  const store = new Map<string, any>();
  const docRef = (path: string) => ({
    id: path.split("/").pop(),
    __path: path,
    get: async () => ({ exists: store.has(path), data: () => store.get(path) }),
    set: async (data: any, opts?: any) => {
      store.set(path, opts?.merge ? { ...(store.get(path) ?? {}), ...data } : data);
    },
  });
  const db = {
    collection: (name: string) => ({ doc: (id: string) => docRef(`${name}/${id}`) }),
  };
  return { store, db };
});

vi.mock("../src/core/firebase", () => ({ db: h.db, default: { db: h.db } }));

import {
  DISPATCH_MAP,
  DISPATCH_MAP_PROVIDER,
  providerQualifiedDispatchId,
  readDispatchOrderMap,
  writeDispatchOrderMap,
} from "../src/modules/dispatch/dispatchOrderMap";

beforeEach(() => h.store.clear());

describe("provider-qualified dispatch order map", () => {
  it("keeps two carriers that share an id string on their OWN orders", async () => {
    const sharedId = "123456";
    await writeDispatchOrderMap("porter", sharedId, { orderId: "ord_porter" });
    await writeDispatchOrderMap("shadowfax", sharedId, { orderId: "ord_sfx" });

    const porter = await readDispatchOrderMap("porter", sharedId);
    expect(porter.data?.orderId).toBe("ord_porter");
    expect(porter.ref.__path).toBe(
      `${DISPATCH_MAP_PROVIDER}/${providerQualifiedDispatchId("porter", sharedId)}`
    );

    const sfx = await readDispatchOrderMap("shadowfax", sharedId);
    expect(sfx.data?.orderId).toBe("ord_sfx");
    expect(sfx.ref.__path).toBe(
      `${DISPATCH_MAP_PROVIDER}/${providerQualifiedDispatchId("shadowfax", sharedId)}`
    );

    // The legacy id-only row still exists for older readers (last write wins),
    // and a provider-unknown read falls back to it.
    expect(h.store.get(`${DISPATCH_MAP}/${sharedId}`)?.provider).toBe("shadowfax");
    const legacy = await readDispatchOrderMap(null, sharedId);
    expect(legacy.ref.__path).toBe(`${DISPATCH_MAP}/${sharedId}`);
  });

  it("falls back to the legacy row when only it exists (pre-upgrade bindings)", async () => {
    h.store.set(`${DISPATCH_MAP}/OLD-1`, { orderId: "ord_old", provider: "borzo" });
    const resolved = await readDispatchOrderMap("borzo", "OLD-1");
    expect(resolved.data?.orderId).toBe("ord_old");
    expect(resolved.ref.__path).toBe(`${DISPATCH_MAP}/OLD-1`);
  });
});
