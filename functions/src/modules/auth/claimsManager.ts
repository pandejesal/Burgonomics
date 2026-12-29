import { z } from "zod";
import { auth, db } from "../../core/firebase";
import { FieldValue } from "firebase-admin/firestore";
import type { DecodedIdToken } from "firebase-admin/auth";
import { normalizeScopeIds, resolveRegionalManagerBranchIds } from "./regionalScope";
import { authoritativeBranchScope } from "../notifications/topics";
import {
  emptyChannelCleanup,
  releaseStaffNotificationChannels,
  type StaffChannelCleanupResult,
  type StaffScopeSnapshot,
} from "../notifications/staffChannelCleanup";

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

export interface CallerGuardOptions {
  /**
   * Explicit flag for a genuinely internal in-process path (scheduler, test
   * harness) that runs without an ID-token caller. HTTP routes must never set
   * it: a caller object without a verified uid would otherwise skip both the
   * self-change ban and the stale-brand re-verification below.
   */
  internal?: boolean;
}

/** Trimmed verified caller uid, or "" when the caller carries none. */
function callerUidOf(
  caller?: DecodedIdToken | { uid?: string; role?: string; isBrandAdmin?: boolean } | null
): string {
  const uid = (caller as { uid?: unknown } | null | undefined)?.uid;
  return typeof uid === "string" ? uid.trim() : "";
}

/**
 * Asserts that the caller has sufficient superadmin / brand privileges to assign RBAC roles.
 */
export function assertCallerCanAssignRole(
  callerClaims?: DecodedIdToken | { uid?: string; role?: string; isBrandAdmin?: boolean } | null,
  options?: CallerGuardOptions
): void {
  if (!callerClaims) {
    throw new Error("Caller authorization required: Missing authentication token.");
  }

  const rawRole = typeof callerClaims.role === "string" ? callerClaims.role.trim() : "";
  const isBrandRole =
    rawRole === "brand_owner" ||
    rawRole === "developer" ||
    rawRole === "superadmin";
  // Mirror middleware.ts isBrandAdminClaim: contradictory signals veto rather
  // than granting brand authority on a single stray field.
  const isBrandAdmin =
    !(rawRole && !isBrandRole) &&
    callerClaims.isBrandAdmin !== false &&
    (callerClaims.isBrandAdmin === true || isBrandRole);

  if (!isBrandAdmin) {
    throw new Error("Permission denied: Only Superadmins / Brand Owners can assign RBAC roles.");
  }

  // A role string alone is not a verified caller: require the uid every
  // ID-token path carries, unless an internal path explicitly opted out.
  if (!callerUidOf(callerClaims) && options?.internal !== true) {
    throw new Error(
      "Caller authorization required: verified caller UID is missing from the authentication token."
    );
  }
}

/**
 * Role-hierarchy ceiling for BRAND-LEVEL grants.
 *
 * `assertCallerCanAssignRole` proves the caller is brand-level; it never compared
 * the caller's role with the TARGET role, so a `developer` session could mint a
 * `brand_owner` - the tier whose revoke the console itself protects. Both brand
 * roles currently carry identical permissions, so this is least-privilege rather
 * than a functional jump, but the top tier may only be granted by the top tier.
 * Internal callers opt out explicitly (`options.internal`).
 */
export function assertBrandTierCeiling(
  callerClaims: DecodedIdToken | { role?: string } | null | undefined,
  targetRole: AppUserRole,
  options?: CallerGuardOptions
): void {
  if (targetRole !== "brand_owner" && targetRole !== "developer") return;
  if (options?.internal === true) return;
  const callerRole = String(
    (callerClaims as { role?: unknown } | null | undefined)?.role ?? ""
  ).trim();
  if (callerRole === "brand_owner") return;
  throw Object.assign(
    new Error("Permission denied: only a Brand Owner can grant a brand-level role."),
    { statusCode: 403 }
  );
}

export const CANNOT_REMOVE_LAST_BRAND_OWNER = "CANNOT_REMOVE_LAST_BRAND_OWNER";
const BRAND_OWNER_FLOOR_QUERY_LIMIT = 50;

/**
 * Typed 403 for acting on an existing brand_owner without a brand_owner caller.
 * Keeps `assertBrandTierCeiling`'s `Permission denied` phrasing (message-sniffing
 * HTTP mappers and existing tests key on it) alongside explicit statusCode/code.
 */
export function brandOwnerTargetForbiddenError(): Error & {
  statusCode: number;
  code: string;
} {
  return Object.assign(
    new Error(
      "Permission denied: only a Brand Owner can change, revoke, or suspend an existing Brand Owner."
    ),
    { statusCode: 403, code: "FORBIDDEN" }
  );
}

/**
 * Typed 409 conflict: removing/deactivating the sole remaining active
 * `brand_owner` would lock the brand out of ever minting another one (only a
 * `brand_owner` may grant that role).
 */
export function lastBrandOwnerConflictError(): Error & {
  statusCode: number;
  code: string;
} {
  return Object.assign(
    new Error(
      "Conflict: at least one active Brand Owner must remain; promote or activate another Brand Owner first."
    ),
    { code: CANNOT_REMOVE_LAST_BRAND_OWNER, statusCode: 409 }
  );
}

/**
 * Whether at least one OTHER active `brand_owner` exists besides `excludeUid`.
 * Must be called INSIDE the caller's transaction BEFORE any writes: `read` is
 * `tx.get` (bound to the transaction snapshot, including query reads), with a
 * plain `.get()` fallback for shims without `runTransaction`.
 *
 * Single-field equality `admins.role == 'brand_owner'` needs no composite index.
 * Active semantics mirror `staffSuspension.ts`'s actor-active check and
 * `middleware.ts` (`requireRole` + `isAccountActive`): registry row not flagged
 * `active === false` AND authoritative `users/{uid}` profile exists with
 * `active === true`. An inactive/suspended owner cannot wield brand authority
 * and therefore cannot count as the surviving floor owner.
 */
export async function hasOtherActiveBrandOwner(
  read: (refOrQuery: any) => Promise<any>,
  excludeUid: string
): Promise<boolean> {
  const adminsCol: any = db.collection("admins");
  if (typeof adminsCol?.where !== "function") {
    // Fail closed: never certify a surviving owner from an unreadable registry.
    return false;
  }
  let query: any = adminsCol.where("role", "==", "brand_owner");
  if (query && typeof query.limit === "function") {
    query = query.limit(BRAND_OWNER_FLOOR_QUERY_LIMIT);
  }
  if (!query || typeof query.get !== "function") return false;
  let snap = await read(query);
  // Some Admin-SDK test doubles implement tx.get only for DocumentReference and
  // return a doc-shaped snapshot for a Query. Detect that and issue query.get()
  // (still before any transaction write) instead of misreading it as 0 owners.
  if (!snap || !Array.isArray(snap.docs)) {
    snap = await query.get();
  }
  const docs: any[] = Array.isArray(snap?.docs) ? snap.docs : [];
  for (const doc of docs) {
    const id =
      (typeof doc?.id === "string" && doc.id) ||
      (typeof doc?.ref?.id === "string" && doc.ref.id) ||
      "";
    if (!id || id === excludeUid) continue;
    const data = typeof doc?.data === "function" ? doc.data() : null;
    if (data?.role !== "brand_owner" || data?.active === false) continue;
    const profileSnap = await read(db.collection("users").doc(id));
    const profileData =
      profileSnap?.exists && typeof profileSnap.data === "function"
        ? profileSnap.data()
        : null;
    if (profileSnap?.exists && profileData?.active === true) return true;
  }
  return false;
}

export interface SetClaimsResult {
  success: boolean;
  targetUid: string;
  role: AppUserRole;
  claims: CustomClaimsPayload;
  /**
   * Honest outcome of the secondary steps. The Firestore authority is already
   * committed when these are populated: a failed refresh-token revocation or
   * device-channel release narrows the old session's window but must never be
   * reported as if it succeeded silently.
   */
  warnings?: string[];
  revocation?: { status: "succeeded" | "failed"; error?: string };
  notificationCleanup?: StaffChannelCleanupResult;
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

  // Per FIELD, not per object: a legacy claims shape like `{role}` (or one
  // that only ever carried branchIds) must not short-circuit the mirrors with
  // an invented [] for the missing array - that silently wiped registry scope
  // on the next role edit.
  let branchIds: string[] | undefined;
  let cityIds: string[] | undefined;
  const take = (data: any): void => {
    if (!data || typeof data !== "object") return;
    if (branchIds === undefined && Array.isArray(data.branchIds)) {
      branchIds = strings(data.branchIds);
    }
    if (cityIds === undefined && Array.isArray(data.cityIds)) {
      cityIds = strings(data.cityIds);
    }
  };
  const complete = (): boolean => branchIds !== undefined && cityIds !== undefined;

  if (typeof (auth as any).getUser === "function") {
    let user: any;
    try {
      user = await (auth as any).getUser(uid);
    } catch (err) {
      throw existingScopeUnavailableError(uid, err);
    }
    take(user?.customClaims);
    // Readable Auth user with no (or partial) claims: fall through.
  }

  // The admins registry is the authority middleware and rules read, so it
  // outranks the users profile mirror when claims could not answer.
  if (!complete()) {
    try {
      const snap = await db.collection("admins").doc(uid).get();
      take(snap?.exists ? snap.data() : undefined);
    } catch (err) {
      throw existingScopeUnavailableError(uid, err);
    }
  }

  if (!complete()) {
    try {
      const snap = await db.collection("users").doc(uid).get();
      take(snap?.exists ? snap.data() : undefined);
    } catch (err) {
      throw existingScopeUnavailableError(uid, err);
    }
  }

  return { branchIds: branchIds ?? [], cityIds: cityIds ?? [] };
}

/**
 * The authority snapshot a registry/profile row represents, used to work out
 * which FCM topics lose their justification after a change.
 */
function scopeSnapshotFrom(data: any, fallback?: any): StaffScopeSnapshot {
  const role =
    typeof data?.role === "string"
      ? data.role.trim()
      : typeof fallback?.role === "string"
        ? fallback.role.trim()
        : "";
  const list = (value: unknown): string[] =>
    Array.isArray(value)
      ? value.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      : [];
  return {
    role: role || undefined,
    // Legacy registry rows carry the singular `branchId` or `assignedStoreId`
    // instead of a `branchIds` array. Use the same strict priority as the
    // middleware (array authoritative even when empty; no cross-shape union) so
    // a stale legacy field cannot widen or retain branch access.
    branchIds: authoritativeBranchScope(data),
    cityIds: list(data?.cityIds ?? fallback?.cityIds),
    isBrandAdmin:
      data?.isBrandAdmin === true ||
      fallback?.isBrandAdmin === true ||
      role === "brand_owner" ||
      role === "developer",
  };
}

/**
 * A revoked or reassigned operator must not keep chat access through a stale
 * participant list. Firestore grants chat read/write to any authenticated uid
 * in `participantIds`, and neither demotion nor suspension used to touch it.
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

export interface ChatScopeSnapshot {
  role?: string;
  branchIds?: string[];
  isBrandAdmin?: boolean;
}

function scopeBranchIds(value: unknown): string[] {
  return Array.isArray(value)
    ? value
        .filter((entry): entry is string => typeof entry === "string")
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0)
    : [];
}

/**
 * Branch channel document ids are `channel_<branchId>` and only those carry
 * channel-wide scope; every other id (including a DM that smuggles a branchId
 * payload) is a member-only conversation and must not be stripped on a staff
 * reassignment.
 */
function branchChannelIdOf(chatId: string): string | null {
  if (typeof chatId !== "string" || !chatId.startsWith("channel_")) return null;
  const branchId = chatId.slice("channel_".length);
  return branchId.length > 0 ? branchId : null;
}

/** Whether the NEW staff scope still justifies branch-channel participation. */
function branchChannelJustifiedForScope(
  branchId: string,
  scope: ChatScopeSnapshot
): boolean {
  const role = typeof scope.role === "string" ? scope.role.trim().toLowerCase() : "";
  const isBrandAdmin =
    scope.isBrandAdmin === true || role === "brand_owner" || role === "developer";
  if (isBrandAdmin) return true;
  // Support observes and replies in every branch channel through the
  // `support_team` marker, so its branch participation is justified.
  if (role === "support") return true;
  // Branch owners/staff are scoped to the outlets in their new branchIds.
  if (role === "branch_owner" || role === "branch_staff") {
    return scopeBranchIds(scope.branchIds).includes(branchId);
  }
  // regional_manager is read-only oversight (rules read via
  // regionalOrderRead); participantIds membership would grant write access it
  // is not authorized for. Every other role has no branch-channel grant.
  return false;
}

async function removeChatParticipants(
  uid: string,
  shouldRemove: (docId: string, data: any) => boolean
): Promise<void> {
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
    let data: any;
    try {
      data = typeof doc?.data === "function" ? doc.data() : undefined;
      if (Array.isArray(data?.participantIds) && !data.participantIds.includes(uid)) {
        continue;
      }
    } catch {
      // Unreadable snapshot data: fall through to the idempotent arrayRemove.
    }
    const ref = doc?.ref ?? (doc?.id ? db.collection("chats").doc(doc.id) : null);
    if (!ref) continue;
    const docId =
      typeof doc?.id === "string" && doc.id
        ? doc.id
        : typeof (ref as any)?.id === "string" && (ref as any).id
          ? (ref as any).id
          : typeof (ref as any)?.path === "string"
            ? String((ref as any).path).split("/").pop() || ""
            : "";
    if (!shouldRemove(docId, data)) continue;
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

async function removeRevokedStaffFromChats(uid: string): Promise<void> {
  await removeChatParticipants(uid, () => true);
}

async function removeStaffFromUnauthorizedBranchChats(
  uid: string,
  scope: ChatScopeSnapshot
): Promise<void> {
  await removeChatParticipants(uid, (docId) => {
    const branchId = branchChannelIdOf(docId);
    if (!branchId) return false; // preserve legitimate DMs
    return !branchChannelJustifiedForScope(branchId, scope);
  });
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
    const error = new Error(
      "Permission denied: caller is no longer an active brand owner/developer (demoted or suspended)."
    ) as Error & { statusCode?: number };
    // Typed 403 so the HTTP layer maps a demoted/suspended caller to a
    // permission refusal instead of an opaque 500.
    error.statusCode = 403;
    throw error;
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
  caller?: DecodedIdToken | { uid?: string; role?: string; isBrandAdmin?: boolean } | null,
  options?: CallerGuardOptions
): Promise<SetClaimsResult> {
  // In-function authz: deny first, even if the HTTP route was miswired.
  assertCallerCanAssignRole(caller ?? null, options);

  const targetUid = input.targetUid || input.uid;
  if (!targetUid) {
    throw new Error("Target UID is required to set custom claims.");
  }

  // No self-service role changes: a caller may never mint or strip claims
  // on their OWN account (self-escalation / self-lockout via a stolen brand
  // token). Another brand admin must make the change.
  const callerUid = callerUidOf(caller);
  if (!callerUid) {
    // assertCallerCanAssignRole already refused this unless the internal flag
    // was set; a uid-less caller can never be re-verified or self-checked.
    if (options?.internal !== true) {
      throw new Error("Caller authorization required: verified caller UID is missing.");
    }
  } else if (callerUid === targetUid) {
    throw new Error("Permission denied: cannot change your own role (self-escalation denied).");
  }

  // A stale brand claim (pre-demotion / pre-suspension token) must not mint:
  // re-verify the caller's registry/profile authority before any write.
  if (callerUid) {
    await assertCallerStillBrandAuthorized(callerUid);
  }

  const validatedRole = validateAndNormalizeRole(input.role);
  // The CALLER's role must outrank the target for brand-level grants (a
  // developer cannot mint a brand_owner).
  assertBrandTierCeiling(caller, validatedRole, options);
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

  // 1. AUTHORITATIVE Firestore authority FIRST: `admins/{uid}` (the row
  // requireRole/hasRole trust) plus the `users/{uid}` mirror, in ONE
  // transaction when the datastore exposes it. Demotion used to write claims,
  // revoke, and only THEN touch the registry: a failure in between left the
  // OLD staff role authoritative in `admins/{uid}`. With this order a later
  // claims/revocation failure can never restore the old registry role.
  //
  // F06: `active` is SERVER-OWNED and only POST /auth/suspendStaff may change
  // it. An EXISTING profile is merged WITHOUT the field. A FIRST-TIME
  // provision initializes `active: true` (`isAccountActive` denies a profile
  // without it), but the read and the decision happen INSIDE the transaction,
  // so a concurrent suspension is never overwritten by provisioning.
  const profileFields = {
    role: validatedRole,
    branchIds,
    cityIds,
    isStaff: claims.isStaff,
    isBrandAdmin: claims.isBrandAdmin,
    claimsUpdatedAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  };
  // Never persist a raw PIN on users/{uid}: PIN sign-in is disabled and no
  // server PIN flow exists. Strip any raw `pin` defensively before write.
  delete (profileFields as { pin?: unknown }).pin;
  const userProfileRef = db.collection("users").doc(targetUid);
  const adminRef = db.collection("admins").doc(targetUid);

  const writeAuthority = async (): Promise<StaffScopeSnapshot> => {
    const apply = async (
      read: (ref: any) => Promise<any>,
      write: (ref: any, data: any, opts?: any) => unknown,
      remove: (ref: any) => unknown
    ): Promise<StaffScopeSnapshot> => {
      // Reads first: Firestore transactions require every read before writes.
      const adminSnap = await read(adminRef);
      const profileSnap = await read(userProfileRef);
      const adminData =
        adminSnap?.exists && typeof adminSnap.data === "function" ? adminSnap.data() : null;
      const profileData =
        profileSnap?.exists && typeof profileSnap.data === "function"
          ? profileSnap.data()
          : null;

      // Current-role guards (not just the requested new role): demoting or
      // revoking an existing brand_owner used to bypass assertBrandTierCeiling
      // entirely because it only inspected `validatedRole`.
      const currentAdminRole =
        typeof adminData?.role === "string" ? adminData.role.trim() : "";
      let canonicalCurrentAdminRole = currentAdminRole;
      if (currentAdminRole) {
        try {
          canonicalCurrentAdminRole = validateAndNormalizeRole(currentAdminRole);
        } catch {
          canonicalCurrentAdminRole = currentAdminRole;
        }
      }
      if (canonicalCurrentAdminRole === "brand_owner") {
        // 1) Only a brand_owner caller may change/revoke an existing brand_owner
        //    (a developer actor is refused 403, even when demoting to a non-brand role).
        if (
          options?.internal !== true &&
          String((caller as any)?.role ?? "").trim() !== "brand_owner"
        ) {
          throw brandOwnerTargetForbiddenError();
        }
        // 2) Last-active-brand_owner floor, atomic with the registry write:
        //    demoting/revoking away the brand_owner role must leave >=1 OTHER
        //    active brand_owner behind. All reads stay before any tx write.
        if (validatedRole !== "brand_owner") {
          const targetCurrentlyActive =
            adminData?.active !== false &&
            !!profileSnap?.exists &&
            profileData?.active === true;
          if (targetCurrentlyActive) {
            const hasOther = await hasOtherActiveBrandOwner(read, targetUid);
            if (!hasOther) throw lastBrandOwnerConflictError();
          }
        }
      }

      const previousScope = scopeSnapshotFrom(adminData ?? profileData ?? {}, adminData ? profileData : undefined);

      if (!profileSnap?.exists) {
        await write(userProfileRef, { ...profileFields, active: true });
      } else {
        const needsActiveInit = !profileData || profileData.active === undefined;
        await write(
          userProfileRef,
          needsActiveInit ? { ...profileFields, active: true } : profileFields,
          { merge: true }
        );
      }

      if (claims.isStaff) {
        await write(
          adminRef,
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
        // A failed delete must fail loud: leaving the "revoked" user in the
        // sole role registry that requireRole/hasRole trust is a live grant.
        await remove(adminRef);
      }
      return previousScope;
    };

    const runTransaction = (db as any).runTransaction;
    if (typeof runTransaction === "function") {
      return runTransaction(async (tx: any) =>
        apply(
          (ref) => tx.get(ref),
          (ref, data, opts) => tx.set(ref, data, opts),
          (ref) => (typeof tx.delete === "function" ? tx.delete(ref) : ref.delete())
        )
      );
    }
    // Test shims / very old targets without transactions: same authority-first
    // order and the same read-before-write, just not atomic. Production
    // Firestore always exposes runTransaction.
    return apply(
      (ref) => ref.get(),
      (ref, data, opts) => ref.set(data, opts),
      (ref) => ref.delete()
    );
  };

  const previousScope = await writeAuthority();

  // 2. Release the FCM topics the OLD scope could hold but the new one no
  // longer justifies (demotion or branch/city reduction). Best effort and
  // bounded: the authority write above is what actually removes access, and a
  // device that cannot be reached must never fail the role change.
  let notificationCleanup: StaffChannelCleanupResult = emptyChannelCleanup("skipped");
  try {
    notificationCleanup = await releaseStaffNotificationChannels({
      uid: targetUid,
      previous: previousScope,
      next: {
        role: validatedRole,
        branchIds,
        cityIds,
        isBrandAdmin: claims.isBrandAdmin,
      },
    });
  } catch (err) {
    notificationCleanup = {
      ...emptyChannelCleanup("failed"),
      errors: [`channel_cleanup_threw:${(err as any)?.code ?? "error"}`],
    };
  }

  // 3. Inject Firebase Auth custom claims (secondary to the registry: every
  // staff route re-reads Firestore authority, so a stale claim cannot restore
  // a demoted role).
  await auth.setCustomUserClaims(targetUid, claims);

  // 4. Invalidate refresh tokens to force client re-authentication with fresh
  // claims. A failure is SURFACED, never a silent warning: the registry change
  // stands, but the caller must know the old token still exists. Revocation
  // (customer) additionally fails the call after the audit row is kept.
  const warnings: string[] = [];
  let revocation: { status: "succeeded" | "failed"; error?: string } = {
    status: "succeeded",
  };
  try {
    await auth.revokeRefreshTokens(targetUid);
  } catch (err) {
    const message = (err as any)?.message || String(err);
    revocation = { status: "failed", error: message };
    warnings.push(`refresh_token_revocation_failed: ${message}`);
    console.warn("[Auth] Could not revoke refresh tokens:", message);
  }
  if (notificationCleanup.status === "failed") {
    warnings.push(
      `notification_channel_cleanup_failed: ${notificationCleanup.errors[0] ?? "unknown"}`
    );
  }

  // Role changes are also an access boundary: the rules trust participantIds
  // membership, so a customer demotion drops the uid from every chat, while a
  // staff reassignment (role or branch scope change) drops it from branch
  // channels the new scope no longer owns. Legitimate DMs are preserved on a
  // staff reassignment. No chat query is issued for a first provision (no
  // previous staff scope could hold branch participation), for roles whose new
  // scope justifies every branch channel, or for a no-op role/scope edit.
  if (!claims.isStaff) {
    await removeRevokedStaffFromChats(targetUid);
  } else if (!claims.isBrandAdmin && validatedRole !== "support") {
    const previousBranchIds = Array.isArray(previousScope.branchIds)
      ? previousScope.branchIds
      : [];
    const previousRole =
      typeof previousScope.role === "string" ? previousScope.role.trim() : "";
    const previousHadStaffScope = previousRole.length > 0 || previousBranchIds.length > 0;
    const roleChanged = previousRole !== validatedRole;
    const previousSet = new Set(previousBranchIds);
    const nextSet = new Set(branchIds);
    const branchScopeChanged =
      previousSet.size !== nextSet.size ||
      [...nextSet].some((branchId) => !previousSet.has(branchId));
    if (previousHadStaffScope && (roleChanged || branchScopeChanged)) {
      await removeStaffFromUnauthorizedBranchChats(targetUid, {
        role: validatedRole,
        branchIds,
        isBrandAdmin: claims.isBrandAdmin,
      });
    }
  }

  // Readiness-7: security-registry row for every role grant/revocation
  // (best-effort — never fails the claims write).
  const { writeAuditLog } = await import("../audit/auditLog");
  await writeAuditLog({
    actorUid: callerUid || null,
    actorEmail: (caller as any)?.email ?? null,
    action: claims.isStaff ? "role_assigned" : "role_revoked",
    targetType: "user",
    targetId: targetUid,
    metadata: {
      role: validatedRole,
      branchIds,
      cityIds,
      ...(revocation.status === "failed" ? { revocationFailed: true } : {}),
      ...(notificationCleanup.status === "failed"
        ? { notificationCleanupFailed: true }
        : {}),
    },
  });

  if (!claims.isStaff && revocation.status === "failed") {
    const error = new Error(
      "Role was revoked but existing sessions could not be invalidated; retry to converge."
    ) as Error & { code?: string; statusCode?: number };
    error.code = "REFRESH_TOKEN_REVOCATION_FAILED";
    error.statusCode = 503;
    throw error;
  }

  return {
    success: true,
    targetUid,
    role: validatedRole,
    claims,
    warnings,
    revocation,
    notificationCleanup,
  };
}

/**
 * Full RBAC role assignment workflow with caller privilege verification and Zod validation.
 */
export async function assignUserRole(
  callerClaims: DecodedIdToken | { uid?: string; role?: string; isBrandAdmin?: boolean } | null | undefined,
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
  callerClaims: DecodedIdToken | { uid?: string; role?: string; isBrandAdmin?: boolean } | null | undefined,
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
