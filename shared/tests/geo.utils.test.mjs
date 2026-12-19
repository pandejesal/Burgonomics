/**
 * geo.utils contract pins (W21-R5-F1).
 *
 * Run:  node --test shared/tests/geo.utils.test.mjs
 *   or  npm test --prefix shared
 *
 * Node 24 strips the TypeScript annotations, so this exercises the REAL
 * shared/src/geo/geo.utils.ts rather than a copied reimplementation.
 *
 * Pinned semantics:
 *   - the Haversine intermediate `a` is clamped to [0, 1]: floating-point
 *     error on a near-antipodal pair (a = 1.0000000000000002) used to make
 *     sqrt(1 - a) NaN, and `NaN > radius` is false, so the pair was reported
 *     as SERVICED with distanceKm: NaN;
 *   - a non-finite measurement is unserviceable, never "close enough";
 *   - identical coordinates stay 0 km (the zero clamp).
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  calculateHaversineDistanceKm,
  checkBranchDeliveryServiceability,
} from "../src/geo/geo.utils.ts";

// Exact pair from the finding. `a` computes to 1.0000000000000002 here.
const PICKUP = { lat: -80.6092780584182, lng: 178.3932683453561 };
const DROP = { lat: 80.60927815285609, lng: -1.6067321209400234 };

test("near-antipodal pair measures a finite distance (never NaN)", () => {
  const km = calculateHaversineDistanceKm(PICKUP.lat, PICKUP.lng, DROP.lat, DROP.lng);
  assert.ok(Number.isFinite(km), `expected a finite distance, got ${km}`);
  assert.ok(km > 20_000, `expected about half the equator, got ${km}`);
  // pi * 6371 = 20015.086...; the rounded value can never exceed that.
  assert.ok(km <= 20_015.1, `cannot exceed the antipodal maximum, got ${km}`);
});

test("near-antipodal pair is NOT serviceable", () => {
  const result = checkBranchDeliveryServiceability(PICKUP.lat, PICKUP.lng, DROP.lat, DROP.lng, 8);
  assert.equal(result.isServiced, false);
  assert.ok(Number.isFinite(result.distanceKm));
});

test("non-finite coordinates fail closed as unserviceable", () => {
  const result = checkBranchDeliveryServiceability(Number.NaN, 0, 0, 0, 8);
  assert.equal(result.isServiced, false);
  assert.equal(result.distanceKm, Infinity);
  assert.equal(result.reason, "unmeasurable distance");
});

test("identical coordinates remain 0 km", () => {
  assert.equal(calculateHaversineDistanceKm(21.17, 72.83, 21.17, 72.83), 0);
});
