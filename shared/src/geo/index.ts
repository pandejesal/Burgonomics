// @burgonomics/shared/geo - Geo utilities
export {
  calculateHaversineDistanceKm,
  calculatePorterFare,
  estimatePickupMinutes,
  checkBranchDeliveryServiceability,
} from "./geo.utils";
// GeoCoordinates is a type: re-exporting it in the value export above fails
// TS1205 under isolatedModules. Keep it importable with an explicit type export.
export type { GeoCoordinates } from "./geo.utils";