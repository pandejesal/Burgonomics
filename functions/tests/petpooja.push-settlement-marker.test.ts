import { describe, expect, it } from "vitest";
import { hasSettledPosPushMarker } from "../src/modules/petpooja/orderPush";

/**
 * A row that already records a POS settlement must never be POSTed again, even
 * when the acceptance markers are gone (out-of-band edit or migration gap).
 * The retry lane already skips `synced`; this predicate is the same rule for
 * the push/route path, so a double-tapped KDS button or an outbox replay
 * cannot fire a duplicate KOT for an order the POS already holds.
 */
describe("hasSettledPosPushMarker", () => {
  it("treats both accepted shapes as settled", () => {
    expect(hasSettledPosPushMarker({ petpoojaOrderId: "POS-1" })).toBe(true);
    expect(hasSettledPosPushMarker({ petpoojaAcceptedNoId: true })).toBe(true);
  });

  it("treats a bare synced status (either spelling) as settled", () => {
    expect(hasSettledPosPushMarker({ petpoojaStatus: "synced" })).toBe(true);
    expect(hasSettledPosPushMarker({ petpoojaSyncStatus: " SYNCED " })).toBe(true);
  });

  it("does not treat an unsent or in-flight row as settled", () => {
    expect(hasSettledPosPushMarker({ petpoojaStatus: "pending_retry" })).toBe(false);
    expect(hasSettledPosPushMarker({ petpoojaStatus: "processing" })).toBe(false);
    expect(hasSettledPosPushMarker({})).toBe(false);
    expect(hasSettledPosPushMarker(null)).toBe(false);
  });
});
