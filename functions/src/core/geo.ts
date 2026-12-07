/**
 * Standard Haversine distance calculation and delivery rate card utilities.
 *
 * Inlined from `shared/src/geo/geo.utils.ts` so the Cloud Functions build is
 * fully self-contained: `tsc` no longer needs to reach outside `functions/src`
 * (which forced `rootDir` up to the repo parent and emitted into
 * `dist/functions/src/`), and no `@burgonomics/shared/*` specifier survives
 * into the CommonJS output (that package is not installed in `node_modules`
 * at runtime).
 */

export interface GeoCoordinates {
  lat: number;
  lng: number;
}

/**
 * Calculates great-circle distance between two GPS coordinates in kilometers.
 */
export function calculateHaversineDistanceKm(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): number {
  const R = 6371; // Earth's mean radius in km
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  const rawDist = R * c;
  // Clamp at ZERO: identical coordinates are 0 km. Any minimum BILLABLE
  // distance belongs to the fare function, not to measured geography.
  return Math.max(0, Math.round(rawDist * 10) / 10);
}

/**
 * Calculates standard Porter 2-Wheeler fare:
 * Base fare ₹40 for up to 2 km, + ₹10/km thereafter.
 */
export function calculatePorterFare(distanceKm: number): number {
  const dist = Math.max(1.0, distanceKm);
  if (dist <= 2.0) {
    return 40;
  }
  return Math.round(40 + (dist - 2.0) * 10);
}

/**
 * Estimates pickup & delivery ETA in minutes.
 */
export function estimatePickupMinutes(): number {
  return 8;
}

/**
 * Verifies whether a destination coordinate is within the branch's serviced delivery radius.
 * Defaults to 8.0 km if branch servicedRadiusKm is not configured.
 */
export function checkBranchDeliveryServiceability(
  branchLat: number,
  branchLng: number,
  dropLat: number,
  dropLng: number,
  servicedRadiusKm = 8.0
): {
  isServiced: boolean;
  distanceKm: number;
  servicedRadiusKm: number;
  reason?: string;
} {
  const distanceKm = calculateHaversineDistanceKm(branchLat, branchLng, dropLat, dropLng);
  const maxRadius = servicedRadiusKm > 0 ? servicedRadiusKm : 8.0;

  if (distanceKm > maxRadius) {
    return {
      isServiced: false,
      distanceKm,
      servicedRadiusKm: maxRadius,
      reason: `Location is ${distanceKm}km away, which exceeds the ${maxRadius}km branch delivery zone.`,
    };
  }

  return {
    isServiced: true,
    distanceKm,
    servicedRadiusKm: maxRadius,
  };
}
