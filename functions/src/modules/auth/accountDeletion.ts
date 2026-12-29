import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";

/**
 * Order codes that still need the account for fulfilment: pre-kitchen, on the
 * grill, plated and with a rider. Only these defer the PII scrub.
 *
 * Anything else (the fulfilled family, cancelled/refunded/failed, and a legacy
 * document with no status at all) is erased as before — the previous behaviour
 * must not regress for orders that are never going to be cooked.
 */
const LIVE_ORDER_CODES: ReadonlySet<string> = new Set([
  "PLACED",
  "ORDER_PLACED",
  "PENDING",
  "NEW",
  "CONFIRMED",
  "ACCEPTED",
  "PREPARING",
  "IN_PROGRESS",
  "READY",
  "READY_FOR_PICKUP",
  "READY_TO_SERVE",
  "OUT_FOR_DELIVERY",
  "DISPATCHED",
  "IN_TRANSIT",
]);

/** One bound for the live-order probe (no orderBy: doc-id order, not recency).
 *  For histories above this bound a live order can fall outside the window;
 *  PII deferral (see accountAnonymisation) keeps its PII safe until it closes. */
export const ACCOUNT_DELETION_LIVE_ORDER_SCAN = 50;

/** True while the order still needs the customer's name/phone/address. */
export function isLiveOrderForErasure(order: any): boolean {
  const raw = typeof order?.status === "string" ? order.status : order?.status?.code;
  const code = String(raw || "").toUpperCase();
  return LIVE_ORDER_CODES.has(code);
}

/** Bounded probe for an order that still needs the account (either customer
 *  mirror field). A probe failure is logged and treated as "no live order":
 *  erasure must not become unavailable because a read failed, and the order
 *  PII scrub is deferred separately. */
async function hasLiveOrders(uid: string): Promise<boolean> {
  const db = getFirestore();
  for (const field of ["customerId", "userId"]) {
    const snap = await db.collection("orders").where(field, "==", uid).limit(ACCOUNT_DELETION_LIVE_ORDER_SCAN).get();
    if (snap.docs.some((doc: any) => isLiveOrderForErasure(doc.data()))) return true;
  }
  return false;
}

/**
 * User-initiated account deletion (Loop 50/120 — DPDP right to erasure).
 *
 * The client called a dead Netlify path, so deletion always failed and the
 * right was unavailable (loudly, but unavailable). This endpoint deletes the
 * Firebase Auth user via Admin SDK; the onAuthUserDeletedCleanup trigger
 * (revoke tokens, delete cart + admins doc, strip profile PII) fires on the
 * deletion event. The route passes the caller through and requires an
 * explicit { confirm: true } body — deletion never happens by accident.
 *
 * LOW (audit): `requireAuth` accepts any still-valid ID token, so a stolen
 * token could irreversibly erase the account. Deletion therefore needs RECENT
 * authentication: the token's `auth_time` must be within this window. A
 * re-authentication mints a fresh `auth_time`; the stale token cannot.
 */
export const ACCOUNT_DELETION_REAUTH_WINDOW_SECONDS = 5 * 60;

/**
 * True when `authTimeSeconds` (Firebase's `auth_time` claim) is a real instant
 * no more than five minutes before `nowMs`. Missing, non-finite or FUTURE
 * values fail closed — clock-inconsistent claims are not proof of a fresh
 * sign-in.
 */
export function isRecentAuthentication(
  authTimeSeconds: unknown,
  nowMs: number = Date.now()
): boolean {
  if (typeof authTimeSeconds !== "number" || !Number.isFinite(authTimeSeconds)) {
    return false;
  }
  const ageMs = nowMs - authTimeSeconds * 1000;
  return ageMs >= 0 && ageMs <= ACCOUNT_DELETION_REAUTH_WINDOW_SECONDS * 1000;
}

export async function deleteUserAccount(
  uid: string,
  authTimeSeconds?: unknown,
  nowMs: number = Date.now()
): Promise<{ success: boolean; uid: string }> {
  if (!uid) {
    const missing: any = new Error("Cannot delete account: no authenticated user.");
    missing.statusCode = 401;
    throw missing;
  }
  if (!isRecentAuthentication(authTimeSeconds, nowMs)) {
    const stale: any = new Error(
      "Re-authenticate before deleting your account: sign in again and retry within 5 minutes."
    );
    stale.statusCode = 401;
    stale.code = "REAUTH_REQUIRED";
    throw stale;
  }
  try {
    const live = await hasLiveOrders(uid);
    if (live) {
      const active: any = new Error(
        "You have an order in progress. Finish or cancel it, then delete your account."
      );
      active.statusCode = 409;
      active.code = "ACTIVE_ORDERS_EXIST";
      throw active;
    }
  } catch (err: any) {
    // The 409 is a refusal, not a probe failure: rethrow it untouched.
    if (err?.code === "ACTIVE_ORDERS_EXIST") throw err;
    console.warn("[AccountDeletion] live-order probe failed; continuing with a deferred PII scrub:", err?.message || err);
  }
  try {
    await getAuth().deleteUser(uid);
  } catch (err: any) {
    // No existence oracle: a missing account must be indistinguishable from
    // a deleted one. Reauth already passed, so return the same success
    // shape instead of leaking `auth/user-not-found` to the caller.
    const code = String(err?.code ?? "");
    const message = String(err?.message ?? "");
    if (code === "auth/user-not-found" || /no user record|user-not-found/i.test(message)) {
      return { success: true, uid };
    }
    throw err;
  }
  return { success: true, uid };
}
