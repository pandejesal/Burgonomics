import { db } from "../firebase";
import { isSafeDocId } from "../security";

/**
 * REAL pickup (store) coordinate resolution for dispatch — ZERO-FAKE / H-R19.
 *
 * A courier must never be booked against a fabricated pickup: a made-up store
 * pin sends the rider to the wrong place while the food goes cold.
 *
 * AUTHORITY: the canonical `branches/{order.branchId}.coordinates.{lat,lng}`
 * document ONLY (references/firestore_schema.md Branch.coordinates).
 *
 * WHY NOTHING ELSE. `orders.branchCoordinates` and `orders.store` are stored
 * from the client checkout payload (formerly allowed keys of the retired
 * client order-create allowlist; order birth is now server-only, yet these
 * snapshot values still originate client-side), so a hostile customer can
 * supply ANY pickup point at placement. Trusting either dispatches a paid
 * rider to an attacker-chosen location. The order snapshot is therefore NOT a
 * candidate: an absent or
 * unsafe branchId, a missing branch document, and absent/invalid canonical
 * coordinates all resolve to null, and the caller fails closed with the typed
 * 422 `DISPATCH_PICKUP_GPS_MISSING` instead of routing to (0,0), a default city
 * pin, or the forged snapshot.
 *
 * Coordinates must be a finite, in-range, non-null-island pair; anything else
 * is treated as "no coordinate".
 */

export interface PickupCoordinates {
  lat: number;
  lng: number;
}

/** Numeric-string tolerant: Firestore occasionally stores "23.0131". */
function toFiniteNumber(v: unknown): number | null {
  const n = typeof v === "string" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isFinite(n)) return null;
  return n;
}

/** Real, in-world coordinate pair — rejects (0,0) null island and garbage. */
export function isRealCoordinatePair(lat: unknown, lng: unknown): boolean {
  return pair(lat, lng) !== null;
}

function pair(lat: unknown, lng: unknown): PickupCoordinates | null {
  const la = toFiniteNumber(lat);
  const ln = toFiniteNumber(lng);
  if (la === null || ln === null) return null;
  if (Math.abs(la) > 90 || Math.abs(ln) > 180) return null;
  if (la === 0 && ln === 0) return null; // null island placeholder
  return { lat: la, lng: ln };
}

/**
 * Validates the canonical branch document's `coordinates` field. Callers that
 * already hold a `branches/{id}` snapshot (checkout pricing) use this directly
 * so the document is read once and never re-derived from client data.
 */
export function pickupCoordinatesFromBranch(
  branch: Record<string, any> | null | undefined
): PickupCoordinates | null {
  const coords = branch?.coordinates;
  return pair(coords?.lat, coords?.lng);
}

/**
 * Resolves the store pickup GPS for an order from the canonical branch
 * document, or null when no REAL canonical coordinate exists (caller must fail
 * closed). A read failure is also null (422, retryable) — never a default pin.
 */
export async function resolvePickupCoordinates(
  order: Record<string, any> | null | undefined
): Promise<PickupCoordinates | null> {
  const o = order || {};
  const branchId = typeof o.branchId === "string" ? o.branchId : "";
  if (!branchId || !isSafeDocId(branchId)) return null;
  try {
    const snap = await db.collection("branches").doc(branchId).get();
    if (!snap?.exists) return null;
    return pickupCoordinatesFromBranch(snap.data?.() || {});
  } catch (err: any) {
    // Fail closed: an unreadable branch doc must not become a default pin.
    console.warn(
      `[Pickup Geo] branch ${branchId} read failed:`,
      err?.message || err
    );
    return null;
  }
}

/** Typed, retryable 422 — staff pins the outlet GPS (or uses an in-house rider). */
export function pickupGpsMissingError(): Error {
  const err: any = new Error(
    "Store pickup coordinates are missing on this order — set the outlet GPS pin on the store record, then retry dispatch (or assign an in-house rider)."
  );
  err.statusCode = 422;
  err.code = "DISPATCH_PICKUP_GPS_MISSING";
  return err;
}

/** Typed, retryable 422 for a drop address without a real map pin. */
export function dropGpsMissingError(): Error {
  const err: any = new Error(
    "Delivery location is missing map coordinates — pin the customer address on the map, then retry dispatch."
  );
  err.statusCode = 422;
  err.code = "DISPATCH_GPS_MISSING";
  return err;
}
