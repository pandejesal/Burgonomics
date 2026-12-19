import { describe, expect, it } from "vitest";
import {
  calculateHaversineDistanceKm as functionsDistance,
  calculatePorterFare as functionsFare,
  checkBranchDeliveryServiceability as functionsServiceability,
} from "../src/core/geo";
import {
  calculateHaversineDistanceKm as sharedDistance,
  calculatePorterFare as sharedFare,
  checkBranchDeliveryServiceability as sharedServiceability,
} from "@burgonomics/shared/geo/geo.utils";

/**
 * The Functions bundle intentionally inlines the shared geo utilities so its
 * deploy is self-contained. That makes drift silent: a fix in one copy (e.g.
 * the zero-km clamp) can leave the other shipping a different fare. This test
 * is the parity fence — neither copy is deleted or edited here.
 */
const DELHI = { lat: 28.6139, lng: 77.209 };
const MUMBAI = { lat: 19.076, lng: 72.8777 };
/** ~111.195 km per degree of latitude; the grid is about distance, not precision. */
const pointAtKm = (km: number) => ({ lat: DELHI.lat + km / 111.195, lng: DELHI.lng });

describe("geo parity: Functions bundle vs @burgonomics/shared", () => {
  it("returns zero kilometres for identical coordinates in both copies", () => {
    expect(functionsDistance(DELHI.lat, DELHI.lng, DELHI.lat, DELHI.lng)).toBe(0);
    expect(sharedDistance(DELHI.lat, DELHI.lng, DELHI.lat, DELHI.lng)).toBe(0);
  });

  it("agrees on a known city pair (Delhi -> Mumbai)", () => {
    const fromFunctions = functionsDistance(DELHI.lat, DELHI.lng, MUMBAI.lat, MUMBAI.lng);
    const fromShared = sharedDistance(DELHI.lat, DELHI.lng, MUMBAI.lat, MUMBAI.lng);
    expect(fromFunctions).toBe(fromShared);
    expect(fromFunctions).toBeGreaterThan(1000);
  });

  it.each([0, 0.5, 1, 2, 5, 10, 25])("matches distance and fare at %s km", (km) => {
    const target = pointAtKm(km);
    const functionsKm = functionsDistance(DELHI.lat, DELHI.lng, target.lat, target.lng);
    const sharedKm = sharedDistance(DELHI.lat, DELHI.lng, target.lat, target.lng);
    expect(functionsKm).toBe(sharedKm);
    // Fare at the raw breakpoint AND at the measured (rounded) distance:
    // drift in either the distance rounding or the billable floor shows up.
    expect(functionsFare(km)).toBe(sharedFare(km));
    expect(functionsFare(functionsKm)).toBe(sharedFare(sharedKm));
  });

  it("keeps the same serviceability fallback when the radius is not configured", () => {
    const target = pointAtKm(10);
    expect(
      functionsServiceability(DELHI.lat, DELHI.lng, target.lat, target.lng, 0),
    ).toEqual(sharedServiceability(DELHI.lat, DELHI.lng, target.lat, target.lng, 0));
  });

  // W21-R5-F1: this exact pair makes the Haversine intermediate `a` compute to
  // 1.0000000000000002. sqrt(1 - a) was NaN, `NaN > radius` is false, and the
  // drop was reported SERVICED with distanceKm: NaN. Both copies must clamp
  // the domain and fail closed on an unmeasurable distance.
  const ANTIPODAL_PICKUP = { lat: -80.6092780584182, lng: 178.3932683453561 };
  const ANTIPODAL_DROP = { lat: 80.60927815285609, lng: -1.6067321209400234 };

  it.each([
    ["functions", functionsDistance],
    ["shared", sharedDistance],
  ])("%s: near-antipodal pair measures a finite distance", (_name, distance) => {
    const km = distance(
      ANTIPODAL_PICKUP.lat,
      ANTIPODAL_PICKUP.lng,
      ANTIPODAL_DROP.lat,
      ANTIPODAL_DROP.lng,
    );
    expect(Number.isFinite(km)).toBe(true);
    expect(km).toBeGreaterThan(20_000);
    expect(km).toBeLessThanOrEqual(20_015.1);
  });

  it.each([
    ["functions", functionsServiceability],
    ["shared", sharedServiceability],
  ])("%s: near-antipodal pair is NOT serviceable", (_name, serviceability) => {
    const result = serviceability(
      ANTIPODAL_PICKUP.lat,
      ANTIPODAL_PICKUP.lng,
      ANTIPODAL_DROP.lat,
      ANTIPODAL_DROP.lng,
      8,
    );
    expect(result.isServiced).toBe(false);
    expect(Number.isFinite(result.distanceKm)).toBe(true);
  });

  it.each([
    ["functions", functionsServiceability],
    ["shared", sharedServiceability],
  ])("%s: non-finite coordinates fail closed as unserviceable", (_name, serviceability) => {
    const result = serviceability(Number.NaN, 0, 0, 0, 8);
    expect(result.isServiced).toBe(false);
    expect(result.distanceKm).toBe(Infinity);
    expect(result.reason).toBe("unmeasurable distance");
  });
});
