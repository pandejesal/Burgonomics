import { FieldValue } from "firebase-admin/firestore";
import { db } from "../../core/firebase";

/**
 * Provider-qualified lookup for dispatch order bindings.
 *
 * `dispatch_order_map/{providerOrderId}` keys on the provider's id ALONE, so
 * two carriers that mint the same id string collide: the first booking is
 * silently rebound and its callbacks mutate the other order. The qualified
 * sibling map keys on `provider_providerOrderId`, so each carrier keeps its
 * own binding. The legacy map is still written (older readers/pollers) and
 * still read as a fallback.
 */
export const DISPATCH_MAP_PROVIDER = "dispatch_order_map_provider";
export const DISPATCH_MAP = "dispatch_order_map";

export function providerQualifiedDispatchId(provider: string, providerOrderId: string): string {
  return `${provider}_${providerOrderId}`;
}

export interface DispatchMapBinding {
  orderId: string;
  provider?: string | null;
  branchId?: string | null;
  createdAt?: unknown;
}

/** Write the binding to BOTH maps. Never throws: the booking is the durable state. */
export async function writeDispatchOrderMap(
  provider: string,
  providerOrderId: string,
  binding: DispatchMapBinding
): Promise<void> {
  const payload = {
    orderId: binding.orderId,
    provider,
    branchId: binding.branchId ?? null,
    createdAt: binding.createdAt ?? FieldValue.serverTimestamp(),
  };
  const targets = [
    [DISPATCH_MAP_PROVIDER, providerQualifiedDispatchId(provider, providerOrderId)],
    [DISPATCH_MAP, providerOrderId],
  ] as const;
  for (const [collection, id] of targets) {
    try {
      await db.collection(collection).doc(id).set(payload, { merge: true });
    } catch (err: any) {
      console.warn(`[Dispatch] ${collection} write failed (non-blocking):`, err?.message || err);
    }
  }
}

/**
 * Resolve the binding for (provider, providerOrderId), preferring the
 * provider-qualified row and falling back to the legacy id-only row. Returns
 * the fresh document data plus the ref the caller must fence its transaction
 * on (the same map the resolution came from).
 */
export async function readDispatchOrderMap(
  provider: string | null | undefined,
  providerOrderId: string
): Promise<{ data: DispatchMapBinding | null; ref: any }> {
  const legacyRef = db.collection(DISPATCH_MAP).doc(providerOrderId);
  if (provider) {
    const qualifiedRef = db
      .collection(DISPATCH_MAP_PROVIDER)
      .doc(providerQualifiedDispatchId(provider, providerOrderId));
    try {
      const snap = await qualifiedRef.get();
      const data = snap?.exists ? (snap.data() as DispatchMapBinding) : null;
      if (data && typeof data.orderId === "string" && data.orderId) {
        return { data, ref: qualifiedRef };
      }
    } catch {
      // Fall through to the legacy map.
    }
  }
  const snap = await legacyRef.get();
  const data = snap?.exists ? (snap.data() as DispatchMapBinding) : null;
  return { data, ref: legacyRef };
}
