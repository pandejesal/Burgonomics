import { z } from "zod";
import { auth, db } from "../../core/firebase";
import { FieldValue } from "firebase-admin/firestore";
import type { DecodedIdToken } from "firebase-admin/auth";
import { normalizeScopeIds, resolveRegionalManagerBranchIds } from "./regionalScope";

export const APP_USER_ROLES = [
  "brand_owner",
  "developer",
  "support",
  "regional_manager",
  "branch_owner",
  "branch_staff",
  "driver",
  "customer",
] as const;

export type AppUserRole = (typeof APP_USER_ROLES)[number];

export const ROLE_ALIASES: Record<string, AppUserRole> = {
  superadmin: "brand_owner",
  branch_manager: "branch_owner",
  cashier: "branch_staff",
  kitchen: "branch_staff",
  kitchen_staff: "branch_staff",
  support_agent: "support",
};

export const AssignRoleSchema = z.object({
  targetUid: z.string().min(1, "Target UID is required"),
  role: z.string().min(1, "Role is required"),
  // Optional, with NO default: an omitted scope must preserve the stored
  // values. A default of [] here wiped branch/city grants on every role edit.
  branchIds: z.array(z.string()).optional(),
  cityIds: z.array(z.string()).optional(),
});

export type AssignRoleInput = z.infer<typeof AssignRoleSchema>;

export interface CustomClaimsPayload {
  role: AppUserRole;
  branchIds: string[];
  cityIds: string[];
  isStaff: boolean;
  isBrandAdmin: boolean;
}

export interface CustomClaimsInput {
  uid?: string;
  targetUid?: string;
  role: AppUserRole | string;
  branchIds?: string[];
  cityIds?: string[];
}

/**
 * Validates and normalizes role strings against the 8-tier hierarchy and known aliases.
 */
export function validateAndNormalizeRole(rawRole: string): AppUserRole {
  const normalizedKey = rawRole?.trim().toLowerCase();

  // hasOwnProperty guard: '__proto__'/'constructor' resolve via the prototype
  // chain on a plain object and must not pass as (non-string) alias hits.
  if (Object.prototype.hasOwnProperty.call(ROLE_ALIASES, normalizedKey)) {
    return ROLE_ALIASES[normalizedKey];
  }

  if (APP_USER_ROLES.includes(normalizedKey as AppUserRole)) {
    return normalizedKey as AppUserRole;
  }

  throw new Error(
    `Invalid role: '${rawRole}'. Valid roles: ${APP_USER_ROLES.join(", ")}`
  );
}

/**
 * Asserts that the caller has sufficient superadmin / brand privileges to assign RBAC roles.
 */
export function assertCallerCanAssignRole(
  callerClaims?: DecodedIdToken | { role?: string; isBrandAdmin?: boolean } | null
): void {
  if (!callerClaims) {
    throw new Error("Caller authorization required: Missing authentication token.");
  }

  const callerRole = callerClaims.role;
  const isBrandAdmin =
    callerClaims.isBrandAdmin === true ||
    callerRole === "brand_owner" ||
    callerRole === "developer" ||
    callerRole === "superadmin";

  if (!isBrandAdmin) {
    throw new Error("Permission denied: Only Superadmins / Brand Owners can assign RBAC roles.");
  }
}

export interface SetClaimsResult {
  success: boolean;
  targetUid: string;
  role: AppUserRole;
  claims: CustomClaimsPayload;
}

/**
 * Sets custom user claims in Firebase Auth, revokes existing refresh tokens to force
 * immediate client token re-issuance, and synchronizes the user profile in Firestore.
 *
 * B3-S1 (H-M20/M15): the caller-role assert lives INSIDE this setter, not just
 * in the route's requireRole() middleware. A miswired route (optionalAuth, a
 * missing requireRole, an over-broad role list) must still deny: a non-brand
 * caller — or no caller at all — throws before any claim is minted.
 * Internal callers (assignUserRole/revokeUserRole) pass through the same
 * already-checked caller; there is no trusted bypass path.
 *
 * Regional scope: a `regional_manager`'s `branchIds` are DERIVED from the
 * assigned `cityIds` (see ./regionalScope). A client-supplied branch list is
 * not trusted for that role, because the rules gate regional reads on the
 * `admins/{uid}` mirror of this list.
 */
export const EXISTING_SCOPE_UNAVAILABLE = "EXISTING_SCOPE_UNAVAILABLE";

export interface ExistingScopeError extends Error {
  statusCode: number;
  code: string;
  cause?: unknown;
}

/**
 * A scope-preservation read failed. This is NOT "the user has no scope":
 * the edit must abort (503) rather than mint claims with an invented [] that
 * silently wipes the operator's branch/city grants.
 */
function existingScopeUnavailableError(uid: string, cause: unknown): ExistingScopeError {
  const error = new Error(
    "We couldn't verify this user's existing branch/city scope just now — no role changes were made. Please retry."
  ) as ExistingScopeError;
  error.code = EXISTING_SCOPE_UNAVAILABLE;
  error.statusCode = 503;
  error.cause = cause;
  console.warn(
    `[Auth] existing scope read failed for ${uid}:`,
    (cause as { message?: string } | null)?.message || cause
  );
  return error;
}

/**
 * Existing branch/city scope for a user, used when a role edit OMITS the
 * field. Reads the current Auth claims first (authoritative), then the
 * `users/{uid}` mirror written by this module (only when Auth has no claims
 * object, e.g. a legacy profile never minted through here).
 *
 * Unreadable is distinguished from genuinely empty: a successful read that
 * yields [] (no stored scope / first provision) is returned as [], but any
 * attempted source that THROWS aborts the edit with a 503 — it must never
 * collapse to [] and report success while wiping scope. (An auth double
 * without `getUser` at all is a test shim, not a failed read; production
 * Admin Auth always exposes it, so only the Firestore read is attempted.)
 * Callers that pass both fields explicitly never reach this loader, so an
 * explicit [] clears scope without needing a preservation read.
 */
async function loadExistingScope(uid: string): Promise<{ branchIds: string[]; cityIds: string[] }> {
  const strings = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

  if (typeof (auth as any).getUser === "function") {
    let user: any;
    try {
      user = await (auth as any).getUser(uid);
    } catch (err) {
      throw existingScopeUnavailableError(uid, err);
    }
    const claims = user?.customClaims;
    if (claims && typeof claims === "object") {
      return { branchIds: strings(claims.branchIds), cityIds: strings(claims.cityIds) };
    }
    // Readable Auth user with no claims object: fall through to the mirror.
  }

  try {
    const snap = await db.collection("users").doc(uid).get();
    const data = (snap.exists ? snap.data() : undefined) as any;
    return { branchIds: strings(data?.branchIds), cityIds: strings(data?.cityIds) };
  } catch (err) {
    throw existingScopeUnavailableError(uid, err);
  }
}

/**
 * Firestore `create()` on an existing document. gRPC surfaces code 6 with an
 * `ALREADY_EXISTS` message; the admin SDK also reports `already-exists`. The
 * message check keeps a proxy/wrapped error from turning a normal "profile
 * exists" into a failed role assignment.
 */
function isAlreadyExistsError(err: any): boolean {
  if (!err) return false;
  if (err.code === 6 || err.code === "already-exists") return true;
  const message = String(err.message || err.details || "");
  return /ALREADY_EXISTS|already exists/i.test(message);
}

/**
 * A revoked operator must not keep chat access through a stale participant
 * list. Firestore grants chat read/write to any authenticated uid in
 * `participantIds`, and neither demotion nor suspension used to touch it.
 * Idempotent (arrayRemove is a no-op when absent), so a retried revocation
 * converges.
 *
 * Writes are chunked at <=400 per batch (Firestore caps a batch at 500):
 * a single unbounded batch deterministically failed for operators in
 * >500 chats, so the revocation endpoint failed on every retry even
 * though the claims/registry changes before this cleanup had committed.
 * Committing per chunk makes progress durable — a failure mid-cleanup
 * leaves only the uncommitted tail, and a retry re-queries
 * `array-contains uid`, so already-cleaned chats are skipped (no-op)
 * and only the remainder is written until converged.
 */
const REVOKED_CHAT_CLEANUP_BATCH_SIZE = 400;

async function removeRevokedStaffFromChats(uid: string): Promise<void> {
  const chats = db.collection("chats") as any;
  // Test shims and very old deploy targets may not expose the query API;
  // production Firestore always does.
  if (typeof chats?.where !== "function") return;
  const snap = await chats.where("participantIds", "array-contains", uid).get();
  const docs = Array.isArray((snap as any)?.docs) ? (snap as any).docs : [];
  if (docs.length === 0) return;

  // Collect refs still needing cleanup, deduped. A snapshot doc whose
  // participantIds no longer contains the uid (concurrent/earlier cleanup)
  // is already converged — skip the write entirely.
  const seen = new Set<string>();
  const refs: unknown[] = [];
  for (const doc of docs) {
    try {
      const data = typeof doc?.data === "function" ? doc.data() : undefined;
      if (Array.isArray(data?.participantIds) && !data.participantIds.includes(uid)) {
        continue;
      }
    } catch {
      // Unreadable snapshot data: fall through to the idempotent arrayRemove.
    }
    const ref = doc?.ref ?? (doc?.id ? db.collection("chats").doc(doc.id) : null);
    if (!ref) continue;
    const key = String((ref as any)?.path ?? doc?.id ?? ref);
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push(ref);
  }

  for (let i = 0; i < refs.length; i += REVOKED_CHAT_CLEANUP_BATCH_SIZE) {
    const batch = (db as any).batch();
    for (const ref of refs.slice(i, i + REVOKED_CHAT_CLEANUP_BATCH_SIZE)) {
      batch.update(ref, { participantIds: FieldValue.arrayRemove(uid) });
    }
    await batch.commit();
  }
}

/**
 * Demotion/suspension backstop for a caller that carries a uid.
 *
 * The sync claim assert trusts the presented token, but a brand token minted
 * BEFORE a demotion/suspension stays valid until expiry (and `optionalAuth`
 * does not even check revocation). `requireRole` already re-reads the
 * `admins/{uid}` registry + `users/{uid}.active` per request, and
 * `setStaffActive` does the same inside its transaction — this setter, the
 * last line of defence the route-miswire comment above promises, must not be
 * the one path that still mints on a stale claim alone.
 *
 * Deny on POSITIVE evidence of lost authority: a registry row whose role is
 * no longer brand-level, an explicit suspension flag on either mirror, or
 * (registry row gone, profile present) a profile role that is no longer
 * brand-level. Absent rows are the documented bootstrap/internal state (no
 * registry seeded yet, claim assert already applied) and are not proof of
 * demotion, so they pass — mirroring the legacy-claim bootstrap the routes
 * still fall back to. A read that throws propagates (fail closed): minting
 * on an unverifiable caller is exactly the hole this closes.
 */
async function assertCallerStillBrandAuthorized(callerUid: string): Promise<void> {
  const isBrandRole = (raw: unknown): boolean => {
    if (typeof raw !== "string" || !raw.trim()) return false;
    try {
      const role = validateAndNormalizeRole(raw);
      return role === "brand_owner" || role === "developer";
    } catch {
      return false;
    }
  };
  const denied = (): never => {
    throw new Error(
      "Permission denied: caller is no longer an active brand owner/developer (demoted or suspended)."
    );
  };

  const adminSnap: any = await db.collection("admins").doc(callerUid).get();
  const adminData: any =
    adminSnap?.exists && typeof adminSnap?.data === "function" ? adminSnap.data() : null;
  if (adminSnap?.exists && !isBrandRole(adminData?.role)) denied();
  if (adminData?.active === false) denied();

  const userSnap: any = await db.collection("users").doc(callerUid).get();
  if (!userSnap?.exists || typeof userSnap?.data !== "function") return;
  const userData: any = userSnap.data();
  if (userData?.active === false) denied();
  // Registry row deleted by a demotion to customer: the profile mirror is the
  // remaining evidence, and canonical writes always stamp its role.
  if (!adminSnap?.exists && typeof userData?.role === "string" && userData.role.trim()) {
    if (!isBrandRole(userData.role)) denied();
  }
}

export async function setUserCustomClaims(
  input: {
    uid?: string;
    targetUid?: string;
    role: string;
    branchIds?: string[];
    cityIds?: string[];
  },
  caller?: DecodedIdToken | { role?: string; isBrandAdmin?: boolean } | null
): Promise<SetClaimsResult> {
  // In-function authz: deny first, even if the HTTP route was miswired.
  assertCallerCanAssignRole(caller ?? null);

  const targetUid = input.targetUid || input.uid;
  if (!targetUid) {
    throw new Error("Target UID is required to set custom claims.");
  }

  // No self-service role changes: a caller may never mint or strip claims
  // on their OWN account (self-escalation / self-lockout via a stolen brand
  // token). Another brand admin must make the change.
  const callerUid = (caller as any)?.uid;
  if (callerUid && callerUid === targetUid) {
    throw new Error("Permission denied: cannot change your own role (self-escalation denied).");
  }

  // A stale brand claim (pre-demotion / pre-suspension token) must not mint:
  // re-verify the caller's registry/profile authority before any write.
  if (typeof callerUid === "string" && callerUid.trim()) {
    await assertCallerStillBrandAuthorized(callerUid);
  }

  const validatedRole = validateAndNormalizeRole(input.role);
  // SEC-03: omitted scope preserves what is stored; an explicit [] clears it
  // (revocation keeps working because it passes [] explicitly).
  const scope =
    input.branchIds !== undefined && input.cityIds !== undefined
      ? { branchIds: input.branchIds, cityIds: input.cityIds }
      : await loadExistingScope(targetUid);
  // Scope ids are normalized server-side (trim/dedupe/drop blanks) so the
  // claims, users mirror and admins registry can never carry a raw client
  // list that disagrees with the derived regional scope.
  const scopeBranchIds = normalizeScopeIds(
    input.branchIds !== undefined ? input.branchIds : scope.branchIds
  );
  const cityIds = normalizeScopeIds(input.cityIds !== undefined ? input.cityIds : scope.cityIds);

  // Regional scope is DERIVED, never asserted by the client. The rules gate
  // regional reads on admins/{uid}.branchIds, and the partner UI used to send a
  // hardcoded single-branch list that disagreed with the assigned cities — so
  // those operators were denied (or under-scoped) on orders/analytics/tickets.
  // For this role the city list is the only input taken as truth; a request
  // that names branches for cities mapping to no branch is refused (fail closed
  // with a clear 400) instead of provisioning an inert scope.
  const branchIds =
    validatedRole === "regional_manager"
      ? await resolveRegionalManagerBranchIds({
          cityIds,
          requestedBranchIds: input.branchIds,
        })
      : scopeBranchIds;

  const claims: CustomClaimsPayload = {
    role: validatedRole,
    branchIds,
    cityIds,
    isStaff: validatedRole !== "customer",
    isBrandAdmin: validatedRole === "brand_owner" || validatedRole === "developer",
  };

  // 1. Inject Firebase Auth custom claims
  await auth.setCustomUserClaims(targetUid, claims);

  // 2. Invalidate refresh tokens to force client re-authentication with fresh claims.
  // Revocation (customer) must ALSO clear live sessions: if session clearing
  // fails the operation fails loudly (idempotent retry converges) instead of
  // reporting success while old tokens keep the revoked role alive.
  try {
    await auth.revokeRefreshTokens(targetUid);
  } catch (err) {
    if (validatedRole === "customer") throw err;
    console.warn("[Auth] Could not revoke refresh tokens:", (err as any)?.message || err);
  }

  // 3. Synchronize with Firestore `users/{uid}` collection.
  //
  // F06: `active` is SERVER-OWNED and only POST /auth/suspendStaff may change
  // it. A role assignment must never reactivate a suspended operator, so an
  // EXISTING profile is merged WITHOUT the field.
  //
  // MEDIUM (audit): a FIRST-TIME provision must initialize `active: true`.
  // `isAccountActive` denies a profile without `active === true`, so a bare
  // role grant to a uid with no users doc created a phantom suspension and
  // every requireRole route 403'd the operator. `create()` is the atomic
  // "write only if absent" primitive: if the document already exists the
  // attempt fails and we merge without touching `active`, so a concurrent
  // suspension can never be overwritten by provisioning.
  const profileFields = {
    role: validatedRole,
    branchIds,
    cityIds,
    isStaff: claims.isStaff,
    isBrandAdmin: claims.isBrandAdmin,
    claimsUpdatedAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  };
  // Never persist a raw PIN on users/{uid}: only hashedPin/pinSet may be
  // stored there. Strip any raw `pin` from the payload before the write.
  delete (profileFields as { pin?: unknown }).pin;
  const userProfileRef = db.collection("users").doc(targetUid);
  try {
    await userProfileRef.create({ ...profileFields, active: true });
  } catch (err: any) {
    if (!isAlreadyExistsError(err)) throw err;
    // An EXISTING profile may predate the `active` field entirely (customer
    // signup never writes it). Merging without `active` left a freshly
    // promoted operator permanently denied by isAccountActive/staffActive.
    const existingSnap = await userProfileRef.get();
    const existing = existingSnap?.exists ? (existingSnap.data() as any) : null;
    const needsActiveInit = !existing || existing.active === undefined;
    await userProfileRef.set(
      needsActiveInit ? { ...profileFields, active: true } : profileFields,
      { merge: true }
    );
  }

  // 4. Keep the `admins/{uid}` registry in lockstep with claims. requireRole()
  // falls back to this doc when claims are stale, so a demotion that leaves
  // the doc behind would keep working as a backdoor pass. Operators get a
  // mirrored doc; customers (revocations) get the doc deleted.
  const adminRef = db.collection("admins").doc(targetUid);
  if (claims.isStaff) {
    await adminRef.set(
      {
        role: validatedRole,
        branchIds,
        cityIds,
        claimsUpdatedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
  } else {
    // A failed delete used to be swallowed, leaving the "revoked" user in the
    // sole role registry that requireRole/hasRole trust. Fail loud so the
    // caller retries instead of reporting a revocation that did not happen.
    await adminRef.delete();
  }

  // Revocation is also an access boundary: drop the uid from every chat
  // participant list so the demoted account cannot keep reading/writing a
  // branch room (the rules trust participantIds membership).
  if (!claims.isStaff) {
    await removeRevokedStaffFromChats(targetUid);
  }

  // Readiness-7: security-registry row for every role grant/revocation
  // (best-effort — never fails the claims write).
  const { writeAuditLog } = await import("../audit/auditLog");
  await writeAuditLog({
    actorUid: (caller as any)?.uid ?? null,
    actorEmail: (caller as any)?.email ?? null,
    action: claims.isStaff ? "role_assigned" : "role_revoked",
    targetType: "user",
    targetId: targetUid,
    metadata: { role: validatedRole, branchIds, cityIds },
  });

  return {
    success: true,
    targetUid,
    role: validatedRole,
    claims,
  };
}

/**
 * Full RBAC role assignment workflow with caller privilege verification and Zod validation.
 */
export async function assignUserRole(
  callerClaims: DecodedIdToken | { role?: string; isBrandAdmin?: boolean } | null | undefined,
  input: unknown
): Promise<SetClaimsResult> {
  // 1. Check caller privilege
  assertCallerCanAssignRole(callerClaims);

  // 2. Validate payload
  const parsed = AssignRoleSchema.parse(input);

  // 3. Set custom claims and sync Firestore (caller passes through: the
  // setter re-asserts, so revoking the route check alone never opens a hole).
  return setUserCustomClaims(
    {
      targetUid: parsed.targetUid,
      role: parsed.role,
      branchIds: parsed.branchIds,
      cityIds: parsed.cityIds,
    },
    callerClaims ?? null
  );
}

/**
 * Revokes all elevated RBAC privileges, resetting the user to default 'customer' claims.
 */
export async function revokeUserRole(
  callerClaims: DecodedIdToken | { role?: string; isBrandAdmin?: boolean } | null | undefined,
  targetUid: string
): Promise<SetClaimsResult> {
  assertCallerCanAssignRole(callerClaims);

  if (!targetUid) {
    throw new Error("Target UID is required for role revocation.");
  }

  return setUserCustomClaims(
    {
      targetUid,
      role: "customer",
      branchIds: [],
      cityIds: [],
    },
    callerClaims ?? null
  );
}
