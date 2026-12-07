import { describe, expect, it } from "vitest";
import {
  calculateHaversineDistanceKm as functionsDistance,
  calculatePorterFare as functionsFare,
  checkBranchDeliveryServiceability as functionsServiceability,
} from "../src/core/geo";
import {
  calculateHaversineDistanceKm as sharedDistance,
  calculatePorterFare as sharedFare,
} from "../../shared/src/geo/geo.utils";

/**
 * Review sweep: the Haversine helper used to floor EVERY measurement at 1 km.
 * That made identical coordinates look a kilometre apart, distorted the
 * serviceability radius and charged a phantom minimum from geography. The
 * minimum billable distance belongs to the fare function and stays there.
 */
describe.each([
  ["functions", functionsDistance, functionsFare],
  ["shared", sharedDistance, sharedFare],
] as const)("%s geo helpers", (_name, distance, fare) => {
  it("identical coordinates are 0 km, not 1 km", () => {
    expect(distance(21.17, 72.83, 21.17, 72.83)).toBe(0);
  });

  it("a 500 m separation measures ~0.5 km", () => {
    // 0.0045 degrees of latitude is ~0.50 km at any latitude.
    expect(distance(21.17, 72.83, 21.1745, 72.83)).toBe(0.5);
  });

  it("keeps the 1 km minimum in the fare function, not the distance", () => {
    expect(fare(0)).toBe(40);
    expect(fare(0.5)).toBe(40);
    expect(fare(1)).toBe(40);
    expect(fare(3)).toBe(50);
  });
});

describe("review sweep: serviceability with short distances", () => {
  it("a drop at the branch is serviced at 0 km", () => {
    expect(
      functionsServiceability(21.17, 72.83, 21.17, 72.83, 8).distanceKm
    ).toBe(0);
  });

  it("a 500 m drop stays inside a tight 0.2 km radius only when actually close", () => {
    const result = functionsServiceability(21.17, 72.83, 21.175, 72.83, 0.2);
    expect(result.isServiced).toBe(false);
    expect(result.distanceKm).toBeCloseTo(0.6, 1);
  });
});
