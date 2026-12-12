import { getAuth } from "firebase-admin/auth";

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
