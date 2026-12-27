import { Request, Response, NextFunction } from "express";
import { auth, db } from "./firebase";
import { config } from "../config/env";
import { timingSafeEqual } from "./security";
import {
  extractPetpoojaRestIdDetailed,
  looksLikePetpoojaStoreStatusRead,
  normalizePetpoojaRestId,
} from "../modules/petpooja/webhookAudit";
import { extractMenuRestId } from "../modules/petpooja/menuSyncWebhook";
import type { Transaction } from "firebase-admin/firestore";
import type { DecodedIdToken } from "firebase-admin/auth";
import { resolveStoreOutletIds } from "../modules/stores/privateOutletIds";

/**
 * F06 — the SERVER-OWNED staff suspension flag.
 *
 * `users/{uid}.active` is the single authoritative activation state (no claim
 * mirror, no `suspended` field, no Auth-`disabled` shadow). Before this gate,
 * `requireRole` admitted on the token claim alone (zero reads), so a suspended
 * operator kept every role-gated API route until their token aged out.
 * Reading the profile here is the only way to deny an ALREADY-ISSUED token.
 *
 * Fail closed for privileged callers: a missing document, a missing `active`
 * flag, or an unreadable profile denies. Customers never reach this helper —
 * every route that uses it is staff-gated; customer routes authenticate with
 * `requireAuth` alone and are therefore unaffected.
 */
export async function isAccountActive(uid: string): Promise<boolean> {
  if (!uid) return false;
  try {
    const snap = await db.collection("users").doc(uid).get();
    if (!snap.exists) return false;
    const data = (snap.data() || {}) as Record<string, unknown>;
    return data.active === true;
  } catch (err: any) {
    console.warn("[Auth] activation lookup failed:", err?.message || err);
    return false;
  }
}

export interface AuthenticatedRequest extends Request {
  user?: DecodedIdToken;
}

/**
 * Enforces Firebase ID token authentication with checkRevoked enabled.
 *
 * The bearer SCHEME is matched case-insensitively (`parseBearerToken`, the one
 * canonical parser shared with the other auth lanes): RFC 7235 §2.1 makes
 * auth-scheme case-insensitive, and before this a `bearer <token>` caller was
 * 401'd here while the very same header authenticated on
 * `optionalAuthWithRevocationCheck` routes. Refusals are unchanged: a missing
 * header, another scheme or an unreadable header is still 401 "Missing or
 * invalid", a bearer with no token after it is still 401 "Empty token", and a
 * token that fails verification is still 401 "Token verification failed".
 */
export async function requireAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  const token = parseBearerToken(req.headers.authorization);
  if (!token) {
    if (isBareBearerScheme(req.headers.authorization)) {
      res.status(401).json({ error: "Unauthorized: Empty token provided" });
      return;
    }
    res.status(401).json({ error: "Unauthorized: Missing or invalid Bearer token" });
    return;
  }

  try {
    const decoded = await auth.verifyIdToken(token, true); // checkRevoked = true
    req.user = decoded;
    next();
  } catch (err: any) {
    res.status(401).json({ error: "Unauthorized: Token verification failed or revoked" });
  }
}

/**
 * Optional authentication middleware: populates req.user if a valid token is
 * provided, but doesn't block guests. The scheme is parsed by the same
 * case-insensitive helper as `requireAuth`, so "optional" means "no usable
 * token" — never "a spelling this lane happened not to recognise".
 */
export async function optionalAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  const token = parseBearerToken(req.headers.authorization);
  if (token) {
    try {
      const decoded = await auth.verifyIdToken(token, false);
      req.user = decoded;
    } catch {
      // Continue unauthenticated
    }
  }
  next();
}

/**
 * Money/identity variant of `optionalAuth`: ONLY a truly absent Authorization
 * header is a guest. This strict rule is deliberate — a client that sends a
 * revoked, forged, malformed or empty bearer must not be silently downgraded
 * to a guest, or it could bind another customer's identity on checkout/quote
 * routes. The bearer scheme is matched case-insensitively by the shared
 * `parseBearerToken` (W7-R5-F2 removed the inline copy of that regex here, so a
 * spelling can never again be accepted on one auth lane and refused on
 * another); any OTHER present scheme is also a 401 (fail closed), never a guest
 * fallback.
 *
 * A DUPLICATED/array Authorization header is refused the same 401: two
 * credentials in one header are not "close enough", and the old code threw a
 * TypeError on an array (`authHeader.trim` is not a function) — a 500 on a
 * money route for a malformed request.
 */
export async function optionalAuthWithRevocationCheck(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  const authHeader = req.headers.authorization;
  if (authHeader === undefined) {
    next();
    return;
  }
  const token = Array.isArray(authHeader) ? null : parseBearerToken(authHeader);
  if (!token) {
    res.status(401).json({ error: "Unauthorized: Token verification failed or revoked" });
    return;
  }
  try {
    req.user = await auth.verifyIdToken(token, true);
    next();
  } catch {
    res.status(401).json({ error: "Unauthorized: Token verification failed or revoked" });
  }
}

function nonEmptyStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((id): id is string => typeof id === "string" && id.length > 0)
    : [];
}

/** A parsed `admins/{uid}` registry row, or `null` when the read itself failed. */
interface AdminRegistryRow {
  exists: boolean;
  role?: string;
  active?: unknown;
  /** Normalized registry scope; an empty array is a real, CLOSED scope. */
  branchIds: string[];
}

/**
 * Reads the authoritative role registry. `null` means "the read failed", which
 * callers must treat as fail-closed — never as "no row".
 */
async function readAdminRegistry(uid: string): Promise<AdminRegistryRow | null> {
  try {
    const snap = await db.collection("admins").doc(uid).get();
    if (!snap.exists) return { exists: false, branchIds: [] };
    const data = (snap.data() || {}) as Record<string, unknown>;
    // The registry row is the ONLY scope source. `users/{uid}` is
    // client-writable in provisioning flows and must never supply branches.
    // STRICT PRIORITY, never a union: a present array is authoritative (even
    // when its entries are garbage, which means a CLOSED scope); otherwise the
    // singular fields are fallbacks in branchId -> assignedStoreId order.
    // Unioning them would widen a one-outlet row into a two-outlet scope.
    let branchIds: string[];
    if (Array.isArray(data.branchIds)) {
      branchIds = nonEmptyStringArray(data.branchIds);
    } else if (typeof data.branchId === "string" && data.branchId) {
      branchIds = [data.branchId];
    } else if (typeof data.assignedStoreId === "string" && data.assignedStoreId) {
      branchIds = [data.assignedStoreId];
    } else {
      branchIds = [];
    }
    return {
      exists: true,
      role: typeof data.role === "string" ? data.role : undefined,
      active: data.active,
      branchIds,
    };
  } catch (err: any) {
    console.warn("[Auth] admins registry lookup failed:", err?.message || err);
    return null;
  }
}

function isBrandRole(role: string | undefined): boolean {
  return role === "brand_owner" || role === "developer";
}

/**
 * Role-Based Access Control (RBAC) middleware.
 *
 * ROLE AUTHORITY (review-5 finding 1): `admins/{uid}` — not the ID token — is
 * the sole source of a staff role. The token claim is an identity assertion, not
 * a privilege grant: a caller is never admitted on claim alone. That is what
 * makes a registry-only demotion effective on the next request instead of
 * surviving until the token expires, and it mirrors Firestore's registry-only
 * `hasRole()`.
 *
 * SCOPE AUTHORITY (review sweep, "Stale token branch scope"): the same registry
 * row supplies `role`, `branchIds` (or legacy singular `branchId`) and brand
 * status. On EVERY registry-present admission those three fields replace the
 * request caller context before `next()`, so `assertBranchAccess`/
 * `isBrandAdminClaim` and services never act on a stale token scope. The token
 * object itself is left intact; only a new request-scoped snapshot is rewritten.
 * The claim-only bootstrap path is the sole exception: it keeps its UNVERIFIED
 * token scope and says so in the log.
 *
 * F06: "which role" is not sufficient — the account must also be ACTIVE. The
 * registry row must not carry `active === false` (an explicit suspension mirror)
 * and `users/{uid}.active` must be true (the server-owned suspension state).
 * The users read runs LAZILY: only on a path that would otherwise have been
 * admitted, so a caller whose role test already fails pays no extra read (and
 * customer routes never call this middleware).
 *
 * MIGRATION FALLBACK: production has zero `admins/*` rows today, so a
 * registry-only rule would leave nobody able to call `/auth/assignRole` to seed
 * the first one. With `ALLOW_LEGACY_CLAIM_ADMIN=true` (default false) a MISSING
 * registry row falls back to the token claim, and every such admission is logged
 * by name. It is a one-time bootstrap switch, never a steady state.
 */
export function requireRole(allowedRoles: string[]) {
  return async (req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> => {
    if (!req.user) {
      res.status(401).json({ error: "Unauthorized: Authentication required" });
      return;
    }

    // Keep the decoded token as an identity-only reference. Only the request's
    // caller context is replaced on admission, never this object.
    const decoded = req.user;
    const uid = decoded.uid;
    const claimRole = typeof decoded.role === "string" ? decoded.role : undefined;
    const isBrandClaim =
      decoded.isBrandAdmin === true || isBrandRole(claimRole);

    // The registry read is the FIRST decision input: claims alone admit nobody.
    const registry = await readAdminRegistry(uid);
    if (!registry) {
      res.status(403).json({ error: "Forbidden: Insufficient privileges for this operation" });
      return;
    }

    // One profile read per admitted staff request; this is the only way to stop
    // an ALREADY-ISSUED token after the profile was suspended. Unchanged by the
    // scope work: the suspension dual-check lives here and in the registry row.
    const admitIfActive = async (): Promise<void> => {
      if (!(await isAccountActive(uid))) {
        res.status(403).json({
          code: "ACCOUNT_SUSPENDED",
          error:
            "Forbidden: this account is suspended. Contact a brand owner to restore access.",
        });
        return;
      }
      next();
    };

    if (!registry.exists) {
      // No registry row. Default deny; the documented bootstrap flag is the only
      // way through, and it is loud.
      const legacyEnabled = config.auth.allowLegacyClaimAdmin;
      const claimAdmits =
        isBrandClaim || (claimRole !== undefined && allowedRoles.includes(claimRole));
      if (legacyEnabled && claimAdmits) {
        console.warn(
          `[Auth] LEGACY CLAIM ADMIN admission uid=${uid} role=${claimRole ?? "(none)"} ` +
            `brandClaim=${isBrandClaim} scope=UNVERIFIED_CLAIM ` +
            `env=${process.env.BURGONOMICS_ENV || process.env.NODE_ENV || "unknown"} ` +
            `— admins/${uid} registry row is missing; role/branchIds/isBrandAdmin are UNVERIFIED token claims, ` +
            `not registry authority. Unset ALLOW_LEGACY_CLAIM_ADMIN once the registry is seeded.`
        );
        // Bootstrap claim-only caller: leave the token-derived scope EXACTLY as
        // it is. The warning above marks it unverified; no registry scope exists
        // to fabricate here.
        await admitIfActive();
        return;
      }
      res.status(403).json({ error: "Forbidden: Insufficient privileges for this operation" });
      return;
    }

    // An explicit suspension on the registry row denies before anything else.
    if (registry.active === false) {
      res.status(403).json({
        code: "ACCOUNT_SUSPENDED",
        error:
          "Forbidden: this account is suspended. Contact a brand owner to restore access.",
      });
      return;
    }

    const registryRole = registry.role;
    const registryIsBrandAdmin = isBrandRole(registryRole);
    // The registry role decides. The token claim is NOT consulted for privilege
    // (it may only confirm identity), so a stale brand claim opposite a demoted
    // registry row grants nothing beyond the registry's role — mirroring
    // Firestore's registry-only hasRole().
    const registryAdmits =
      registryRole !== undefined &&
      (allowedRoles.includes(registryRole) || registryIsBrandAdmin);

    if (!registryAdmits) {
      res.status(403).json({ error: "Forbidden: Insufficient privileges for this operation" });
      return;
    }

    // Registry-present path ALWAYS overwrites the three privilege/scope fields
    // on the REQUEST caller. Build a fresh request-scoped object so the decoded
    // token used for identity (uid/email/auth_time) is never mutated, and a
    // downstream holder of the original token cannot observe the new scope.
    req.user = {
      ...decoded,
      role: registryRole,
      branchIds: registry.branchIds,
      isBrandAdmin: registryIsBrandAdmin,
    };

    await admitIfActive();
  };
}

/**
 * Least-privilege caller presented to staff-only services. Services enforce
 * order.branchId ∈ caller.branchIds unless the caller is a brand admin.
 * The HTTP routes ALWAYS pass req.user — after `requireRole` that object is a
 * registry-scoped request snapshot, so these fields are authoritative there.
 * An omitted caller means "trusted internal path" (schedulers/tests), never an
 * anonymous request.
 */
export interface StaffCaller {
  uid?: string;
  role?: string | undefined;
  branchIds?: string[] | undefined;
  isBrandAdmin?: boolean | undefined;
  email?: string | null | undefined;
}

/**
 * The six operator roles the Firestore rules' `staffRoles()` covers
 * (brand_owner, developer, support, regional_manager, branch_owner,
 * branch_staff). Every one of them is STAFF — `requireRole` admits brand roles
 * regardless of the list, so this is the scoped-staff allowlist.
 *
 * `branchIds` scope is NOT implied by membership here: `assertBranchAccess`
 * enforces it, with brand admins as the only global pass.
 */
export const STAFF_ROLES: readonly string[] = Object.freeze([
  "brand_owner",
  "developer",
  "support",
  "regional_manager",
  "branch_owner",
  "branch_staff",
]);

export function isBrandAdminClaim(caller: StaffCaller | undefined): boolean {
  if (!caller) return false;
  // Brand bypass must not ride on ONE signal when the OTHER signal explicitly
  // contradicts it. Registry snapshots set both coherently
  // (isBrandAdmin === isBrandRole(role)), so: a present non-brand role vetoes
  // a stray `isBrandAdmin: true` (the branch_staff row carrying a brand flag),
  // and an explicit `isBrandAdmin: false` vetoes a brand role claim. A single
  // signal with the other ABSENT still counts (legacy/internal callers that
  // carry only one of the two fields).
  const role = typeof caller.role === "string" && caller.role ? caller.role : undefined;
  if (role !== undefined && !isBrandRole(role)) return false;
  if (caller.isBrandAdmin === false) return false;
  return caller.isBrandAdmin === true || isBrandRole(role);
}

function callerBranchIds(caller: StaffCaller | undefined): string[] {
  const ids = caller?.branchIds;
  return Array.isArray(ids) ? ids.filter((b): b is string => typeof b === "string") : [];
}

/**
 * Gate for routes that SERVE BOTH lanes: customers file their own support
 * tickets/messages and subscribe to their own topics, while staff on the same
 * paths must act only inside the `admins/{uid}` registry scope.
 *
 * `requireRole` cannot be used here — it would lock customers out of the very
 * routes they legitimately own. Plain `requireAuth` cannot be used either: it
 * left the token's role/branchIds/isBrandAdmin in charge, so a demoted or
 * reassigned operator kept the OLD scope until the token expired. This gate
 * applies `requireRole`'s registry authority to the STAFF lane only:
 *
 * - authentication is delegated to `requireAuth` verbatim (same 401 codes);
 * - a caller with a staff claim OR an `admins/{uid}` row is re-scoped from that
 *   row (role/branchIds/isBrandAdmin) on a REQUEST-LOCAL snapshot — never on
 *   the decoded token — and must be active (`users/{uid}.active === true`);
 * - a plain customer (no staff claim, no registry row) keeps its token object
 *   untouched and passes straight through;
 * - a staff claim with NO registry row is NOT a bootstrap exception here:
 *   `ALLOW_LEGACY_CLAIM_ADMIN` only exists to seed the first operator through
 *   `requireRole`. On shared customer/staff routes an unverified claim is
 *   reduced to the CUSTOMER lane (no staff role, no branches) and logged, so it
 *   cannot open branch topics; a failed registry read denies ONLY a staff
 *   claim — a plain customer still reaches its own ticket paths (a Firestore
 *   blip must not lock the customer lane), since no claim grants it staff
 *   privilege on that path.
 *
 * Scope only: branch enforcement stays in the ticket/topic services, which
 * already own the branch matrices and run on the attached registry caller.
 */
export async function requireAuthWithStaffRegistryScope(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  let authenticated = false;
  await requireAuth(req, res, () => {
    authenticated = true;
  });
  if (!authenticated || !req.user) return; // requireAuth already answered 401

  const decoded = req.user;
  const uid = decoded.uid;
  const claimRole = typeof decoded.role === "string" ? decoded.role : undefined;
  const hasStaffClaim =
    (claimRole !== undefined && STAFF_ROLES.includes(claimRole)) || decoded.isBrandAdmin === true;

  const registry = await readAdminRegistry(uid);
  if (!registry) {
    // Read failure: only a caller CLAIMING staff loses access. A plain customer
    // has no staff privilege to lose, so it keeps its own ticket/topic lane
    // rather than being locked out by a datastore blip.
    if (hasStaffClaim) {
      res.status(403).json({ error: "Forbidden: Insufficient privileges for this operation" });
      return;
    }
    next();
    return;
  }

  const suspended = (): void => {
    res.status(403).json({
      code: "ACCOUNT_SUSPENDED",
      error: "Forbidden: this account is suspended. Contact a brand owner to restore access.",
    });
  };

  if (!registry.exists) {
    if (hasStaffClaim) {
      console.warn(
        `[Auth] UNVERIFIED_CLAIM staff role on a shared route uid=${uid} role=${claimRole ?? "(none)"} ` +
          `brandClaim=${decoded.isBrandAdmin === true} scope=UNVERIFIED_CLAIM ` +
          `legacyFlag=${config.auth.allowLegacyClaimAdmin} ` +
          `env=${process.env.BURGONOMICS_ENV || process.env.NODE_ENV || "unknown"} ` +
          `— admins/${uid} is missing; the token grants NO staff privilege here. ` +
          `Reduced to the customer lane: own tickets/messages only, branch topics denied.`
      );
      // A suspended account gets no fallback lane either.
      if (!(await isAccountActive(uid))) {
        suspended();
        return;
      }
      req.user = {
        ...decoded,
        role: "customer",
        branchIds: [],
        isBrandAdmin: false,
      };
    }
    // Plain customer (or an unverified claim reduced to the customer lane).
    next();
    return;
  }

  const registryRole = registry.role;
  const isRegistryStaff = registryRole !== undefined && STAFF_ROLES.includes(registryRole);
  // An EXPLICIT suspension on the registry row denies everyone, including a
  // non-staff role: there is no lane in which a suspended account acts.
  if (registry.active === false) {
    suspended();
    return;
  }

  if (isRegistryStaff || hasStaffClaim) {
    if (!(await isAccountActive(uid))) {
      suspended();
      return;
    }
  }

  if (isRegistryStaff || hasStaffClaim) {
    // A demoted token (registry role customer/none) is stripped as well: the
    // customer lane must never see the OLD staff role or branch scope.
    req.user = {
      ...decoded,
      role: registryRole ?? "customer",
      branchIds: registry.branchIds,
      isBrandAdmin: isBrandRole(registryRole),
    };
  }

  next();
}

/**
 * Branch-level access for branch-keyed (non-order) actions: menu sync,
 * stock pushes, branch reads. Brand admins pass any branch; scoped staff
 * must hold the branch. Anonymous callers are rejected.
 */
export function assertBranchAccess(
  caller: StaffCaller | undefined,
  branchId: string
): void {
  if (!caller || (!caller.uid && !caller.email && !caller.role)) {
    throw new Error("Unauthorized: staff authentication required");
  }
  if (isBrandAdminClaim(caller)) return;
  if (!branchId || !callerBranchIds(caller).includes(branchId)) {
    throw new Error("Forbidden: branch is outside your assigned branches");
  }
}

/**
 * Longest store reference trusted as a LOOKUP KEY. A giant client-copied id is
 * garbage, not a key. Shared with the rating writer so both agree on what
 * counts as a usable reference.
 */
export const MAX_STORE_REFERENCE_LENGTH = 100;

/**
 * THE store -> branch resolution step, shared by every server reader (staff
 * branch gates AND the rating writer, W7-R5-F7).
 *
 * The authoritative mapping is `admin_stores_private/{storeId}` first with the
 * public `stores/{id}.partnerBranchId` as the migration fallback (see
 * `resolveStoreOutletIds`); nothing inside the client-copyable order snapshot is
 * ever trusted as the link. Returns null when the store has no resolvable
 * outlet, does not exist, or the lookup fails — callers decide whether that is
 * a deny (staff paths) or "no authoritative branch" (rating).
 */
export async function resolveStoreBranchId(
  storeId: string | null | undefined,
  transaction?: Pick<Transaction, "get">
): Promise<string | null> {
  if (typeof storeId !== "string" || !storeId) return null;
  if (storeId.length > MAX_STORE_REFERENCE_LENGTH) return null;
  try {
    const storeRef = db.collection("stores").doc(storeId);
    const snap = transaction ? await transaction.get(storeRef) : await storeRef.get();
    const { branchId } = await resolveStoreOutletIds(
      storeId,
      snap?.exists ? snap.data() : undefined,
      transaction
    );
    return branchId ?? null;
  } catch {
    // Unresolvable means "no authoritative branch" — every caller fails closed
    // on its own terms (null branch / null stamp), never on a raw SDK throw.
    return null;
  }
}

/** Effective branch of an order doc.
 *
 * The customer app writes a NESTED store snapshot (ordersService.ts:393-398
 * `store: input.store`) and also stamps an explicit `branchId`
 * (ordersService.ts:470). That field is client-writable, so it is a CLAIM,
 * never trusted first: when the order carries a store reference it is
 * cross-checked against the AUTHORITATIVE stores/{id}.partnerBranchId
 * mapping — a mismatch, or a store that cannot be resolved, fails CLOSED
 * (null => deny). Only an order with NO store reference falls back to its
 * explicit branchId (server-written orders without a linked store). The
 * nested snapshot's `store.id` is accepted only as a lookup KEY; no claim
 * INSIDE the client-copyable snapshot is trusted.
 *
 * Conflicting (top-level storeId != nested store.id) or malformed references
 * fail CLOSED, preserving the deny semantics for scoped and global callers
 * alike (assertOrderBranchAccess below does the enforcement).
 */
export async function resolveOrderBranchId(
  order: Record<string, any>,
  transaction?: Pick<Transaction, "get">
): Promise<string | null> {
  const claimedBranchId =
    typeof order.branchId === "string" && order.branchId ? order.branchId : null;

  const candidates: string[] = [];
  if (
    order.storeId !== undefined &&
    order.storeId !== null &&
    order.storeId !== ""
  ) {
    if (
      typeof order.storeId !== "string" ||
      order.storeId.length > MAX_STORE_REFERENCE_LENGTH
    ) {
      return null;
    }
    candidates.push(order.storeId);
  }
  if (order.store !== undefined && order.store !== null) {
    if (typeof order.store !== "object" || Array.isArray(order.store)) {
      return null;
    }
    if (
      order.store.id !== undefined &&
      order.store.id !== null &&
      order.store.id !== ""
    ) {
      // cap: a giant client-copied id is garbage, not a lookup key
      if (
        typeof order.store.id !== "string" ||
        order.store.id.length > MAX_STORE_REFERENCE_LENGTH
      ) {
        return null;
      }
      candidates.push(order.store.id);
    }
  }
  // Both references present but disagreeing: the order contradicts itself -
  // fail closed instead of picking whichever suits the caller.
  if (new Set(candidates).size > 1) {
    return null;
  }

  for (const storeId of candidates) {
    const linked = await resolveStoreBranchId(storeId, transaction);
    if (linked) {
      // Cross-check: a forged client branchId must not override the store's
      // authoritative outlet.
      return claimedBranchId && claimedBranchId !== linked ? null : linked;
    }
  }
  // A store reference that cannot be resolved cannot vouch for a claimed
  // branchId either — fail closed rather than trusting the claim.
  if (candidates.length > 0) return null;
  return claimedBranchId;
}

/**
 * Throws when the caller may not act on this order. Brand admins and `support`
 * pass any resolvable order (support is "Global Tickets"/order-read, with an
 * intentionally EMPTY branchIds list); every other staff role must hold the
 * order's branch. Anonymous (undefined caller) is rejected — services are
 * never reachable without a route, and every staff route passes req.user.
 */
export async function assertOrderBranchAccess(
  caller: StaffCaller | undefined,
  order: Record<string, any>,
  transaction?: Pick<Transaction, "get">
): Promise<string> {
  if (!caller || (!caller.uid && !caller.email && !caller.role)) {
    throw new Error("Unauthorized: staff authentication required");
  }
  const branchId = await resolveOrderBranchId(order, transaction);
  if (!branchId) {
    throw new Error("Forbidden: order has no resolvable branch — link the outlet first");
  }
  // Support is brand-global across tickets/topics/order reads and carries no
  // branchIds by design. Treating it as scoped here made every ticket-resolved
  // refund fail AFTER the lease claim (empty scope vs any order branch).
  if (isBrandAdminClaim(caller) || caller.role === "support") return branchId;
  if (!callerBranchIds(caller).includes(branchId)) {
    throw new Error("Forbidden: order is outside your assigned branches");
  }
  return branchId;
}

/**
 * Maps staff-service errors to HTTP status codes for routes.
 */
export function staffErrorStatus(err: any, fallback: number): number {
  const msg = String(err?.message || "");
  if (msg.startsWith("Unauthorized")) return 401;
  if (msg.startsWith("Forbidden")) return 403;
  return fallback;
}

/** Bounded, PII-free evidence for every App Check failure — never the token,
 * headers, identity, or an unbounded provider error message. */
function logAppCheckFailure(
  outcome: "missing" | "invalid",
  enforced: boolean,
  reason: string
): void {
  const mode = enforced ? "enforcement" : "monitor";
  const decision = enforced ? "rejected" : "allowed";
  console.warn(
    `[AppCheck] event=appcheck_${outcome} outcome=${outcome} mode=${mode} decision=${decision} reason=${reason}`
  );
}

function boundedAppCheckReason(err: unknown, token?: string): string {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  const raw =
    typeof code === "string" && code.trim()
      ? code
      : err instanceof Error
        ? err.message
        : typeof err === "string"
          ? err
          : undefined;
  if (!raw || !raw.trim()) return "verification_failed";
  let sanitized = token ? raw.split(token).join("redacted") : raw;
  sanitized = sanitized.replace(/\s+/g, " ").trim().slice(0, 80).trim();
  return sanitized || "verification_failed";
}

/**
 * Firebase App Check attestation for app-originated routes.
 *
 * Monitor by default: missing/invalid tokens are logged, never rejected, so
 * enabling clients can never break the apps. Set APP_CHECK_ENFORCEMENT=true
 * (after enrolling web + registering the reCAPTCHA key) to reject.
 * NEVER applied to webhook routes — third parties cannot mint App Check tokens.
 */
export async function requireAppCheck(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  const rawToken = req.headers["x-firebase-appcheck"];
  const token =
    typeof rawToken === "string" && rawToken.trim()
      ? rawToken
      : Array.isArray(rawToken) && typeof rawToken[0] === "string" && rawToken[0].trim()
        ? rawToken[0]
        : undefined;
  if (!token) {
    logAppCheckFailure("missing", config.appCheck.enforcement, "missing_token");
    if (config.appCheck.enforcement) {
      res.status(403).json({ error: "Forbidden: missing App Check token" });
      return;
    }
    next();
    return;
  }
  try {
    // Deferred import: App Check is only needed on a request that carries a
    // token, so its module stays out of every cold-start graph. Module
    // resolution is cached, so the await costs a resolved promise after the
    // first call.
    const { getAppCheck } = await import("firebase-admin/app-check");
    await getAppCheck().verifyToken(token);
    next();
  } catch (err: any) {
    logAppCheckFailure(
      "invalid",
      config.appCheck.enforcement,
      boundedAppCheckReason(err, token)
    );
    if (config.appCheck.enforcement) {
      res.status(403).json({ error: "Forbidden: invalid App Check token" });
      return;
    }
    next();
  }
}

/**
 * `looksLikePetpoojaStoreStatusRead` now lives in `webhookAudit.ts` (shared
 * with the replay guard, which must skip the same read-only shape by shape
 * rather than by the authenticated flag). The handler answers that shape
 * read-only (outlet open/closed, already public) and writes nothing; it is
 * the only callback that stays credential-less by design.
 */

/**
 * Extracts the token from an `Authorization: Bearer <token>` header.
 * Returns null for any other scheme, an empty token, or extra fields — a
 * malformed header is a 401, never a "close enough" match.
 *
 * The scheme is matched case-insensitively (RFC 7235 §2.1) and this is the ONE
 * parser every auth lane and the rate-limit identity use, so one spelling of a
 * header can never be accepted on one lane and refused on another.
 */
export function parseBearerToken(header: unknown): string | null {
  const value = Array.isArray(header) ? header[0] : header;
  if (typeof value !== "string") return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(value);
  return match ? match[1] : null;
}

/**
 * True when the header is the bearer scheme followed only by whitespace
 * (`Bearer `, any case). Only used to keep the historical "Empty token
 * provided" 401 distinct from "Missing or invalid"; it never admits anything.
 *
 * Deliberately anchored on trailing whitespace rather than trimming: that is
 * exactly the shape the old exact-case `split("Bearer ")` treated as empty.
 * HTTP parsers strip trailing OWS, so on the wire such a header arrives as a
 * bare `Bearer`, which was — and still is — refused as "Missing or invalid".
 */
function isBareBearerScheme(header: unknown): boolean {
  const value = Array.isArray(header) ? header[0] : header;
  return typeof value === "string" && /^bearer\s+$/i.test(value);
}

/**
 * The outlet id the ORDER/STOCK handlers actually scope by:
 * `rest_id ?? restId ?? restID ?? restaurantid` (item86ingSync). Mirrors that
 * chain's `??` semantics exactly — the first non-nullish value wins, so an
 * empty string short-circuits to "absent" instead of falling through to the
 * next alias, just as it does in the handler's `String(... ?? "")`.
 */
function handlerVisiblePetpoojaRestId(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const p = body as Record<string, unknown>;
  for (const key of ["rest_id", "restId", "restID", "restaurantid"] as const) {
    const value = p[key];
    if (value === undefined || value === null) continue;
    const text = normalizePetpoojaRestId(value);
    return text || null;
  }
  return null;
}

/**
 * Webhook authentication for the Petpooja POS bridge — BEARER TOKEN, bound to
 * the outlet in the payload when a per-outlet map is configured.
 *
 * Vendor-confirmed contract: Petpooja POSTs `Authorization: Bearer <token>` on
 * every callback. `PETPOOJA_WEBHOOK_TOKENS` (a restID -> token JSON map) lets
 * outlets rotate independently. When that map has entries it is EXCLUSIVE:
 * a payload must name a mapped outlet (the one this route's handler scopes by)
 * and present that outlet's token — the global secret never authenticates an
 * unmapped outlet or a restID-less payload. Only when the map is empty /
 * unconfigured does the global `PETPOOJA_WEBHOOK_SECRET` authenticate
 * callbacks (backward-compatible single-secret deployments). A token issued
 * to outlet A cannot authenticate a payload naming outlet B: the expected
 * token is resolved from THAT payload's restID and compared timing-safely.
 * Missing, malformed, wrong-scheme or non-matching credentials are answered
 * 401 BEFORE the route handler runs. The sole exception is the documented
 * credential-less bare Get Store Status read below.
 *
 * Fail closed: an unset/empty secret denies EVERY callback with 401 — never an
 * open door, never a 500, never a mock bypass. A malformed token map denies as
 * well (no silent fallback to the global token). Replay/freshness defence is a
 * separate middleware (`guardPetpoojaReplay`) so this gate stays usable by the
 * existing synchronous route tests.
 *
 * Deliberately not accepted inbound: `content_key`, body `app_key`, our
 * outbound bearers (access_token/app_secret), and raw-body HMAC signatures —
 * the vendor does not sign callbacks, so no HMAC contract is invented here.
 * `x-petpooja-token` IS accepted: Petpooja confirmed it as the production
 * callback header, and it carries the same shared token as the Bearer form.
 */
/**
 * Route paths are matched case-insensitively by Express, so route guards must
 * normalise the same way: lower-cased, query stripped, trailing slashes
 * dropped. Without this `/PETPOOJA/WEBHOOK` reached the handler while
 * skipping the outlet-binding checks below (case-sensitive `endsWith`).
 */
function normalizeRoutePath(raw: unknown): string {
  return String(raw || "")
    .split("?")[0]
    .trim()
    .toLowerCase()
    .replace(/\/+$/, "");
}

/** One-time-per-instance warning when the legacy global-secret scope admits. */
let warnedGlobalWebhookScope = false;

export function verifyPetpoojaAuth(req: Request, res: Response, next: NextFunction): void {
  const routePath = normalizeRoutePath(req.path || req.originalUrl || "");
  const bearer = parseBearerToken(req.headers["authorization"]);
  const rawVendorToken = req.headers["x-petpooja-token"];
  const vendorToken = Array.isArray(rawVendorToken)
    ? rawVendorToken[0]
    : rawVendorToken;
  // Petpooja's production callbacks use `x-petpooja-token`; the Bearer form is
  // kept for the existing tests and any already-configured outlet. A presented
  // Bearer always wins, so a wrong Bearer cannot be rescued by a valid header.
  const presentedToken = bearer || (typeof vendorToken === "string" ? vendorToken.trim() : "");

  // 0. A misconfigured per-outlet map must never silently widen trust.
  if (config.petpooja.webhookTokensError) {
    console.warn("[Petpooja Auth] denied: PETPOOJA_WEBHOOK_TOKENS is invalid — fail-closed 401");
    res.status(401).json({ error: "Unauthorized: Petpooja webhook token config invalid" });
    return;
  }

  // Order callbacks name the outlet at the top level; a MENU PUSH nests it at
  // `restaurants[0].details.menusharingcode`. Without the same fallback the
  // handler uses, a configured per-outlet token can never resolve on menu-sync
  // and every push falls back to the global token (or 401).
  const extraction = extractPetpoojaRestIdDetailed(req.body);
  if (extraction.conflict) {
    // Two different outlet ids in one body: whichever one we picked, the other
    // could be the outlet the handler acts on. Refuse before any handler runs.
    console.warn(
      "[Petpooja Auth] denied: payload carries conflicting outlet ids — fail-closed 401"
    );
    res.status(401).json({ error: "Unauthorized: conflicting Petpooja outlet ids" });
    return;
  }
  // Bind the token to the outlet THIS route's handler will act on. The menu
  // handler reads the nested sharing code (extractMenuRestId); the order/stock
  // handlers scope ONLY by rest_id/restId/restID/restaurantid. Resolving the
  // expected token from the broader alias set on those routes let a payload
  // naming an outlet via `res_id`/`restaurantId`/`restaurant_id` (or the
  // nested menu code) authenticate as that outlet — or as the global fallback
  // — while the handler saw NO outlet and legacy-resolved the order unscoped,
  // so one outlet's token could mutate another outlet's order. Fail closed:
  // an outlet named only where this handler cannot see it is a 401, never a
  // global-fallback admission. Unknown routes (unit calls without a path)
  // keep the historical extraction.
  const isMenuSyncRoute = routePath.endsWith("/petpooja/menu-sync");
  const isOrderOrStockRoute =
    routePath.endsWith("/petpooja/webhook") || routePath.endsWith("/petpooja/stockwebhook");
  let restId: string | null;
  if (isOrderOrStockRoute) {
    const handlerRestId = handlerVisiblePetpoojaRestId(req.body);
    const claimedRestId = extraction.restId ?? extractMenuRestId(req.body);
    if (claimedRestId && !handlerRestId) {
      console.warn(
        "[Petpooja Auth] denied: payload names an outlet only via aliases this route's handler does not read — fail-closed 401"
      );
      res.status(401).json({ error: "Unauthorized: unrecognised Petpooja outlet id for this route" });
      return;
    }
    restId = handlerRestId;
  } else {
    restId = isMenuSyncRoute
      ? extractMenuRestId(req.body)
      : extraction.restId ?? extractMenuRestId(req.body);
  }
  const webhookTokens = (config.petpooja.webhookTokens || {}) as Record<string, unknown>;
  const hasPerOutletMap = Object.values(webhookTokens).some(
    (token): token is string => typeof token === "string" && token.trim().length > 0
  );
  const outletToken = restId ? webhookTokens[restId] : undefined;
  // Tenant-scope policy: a configured per-outlet map is exclusive (no global
  // fallback for unmapped or restID-less payloads); an empty map preserves
  // the legacy global-secret behaviour for backward compatibility. That
  // fallback authenticates ANY outlet with one shared secret, so admission
  // under it warns once per instance (below) — configure
  // PETPOOJA_WEBHOOK_TOKENS for per-outlet rotation and tenant binding.
  const expectedToken: string | undefined = hasPerOutletMap
    ? typeof outletToken === "string" && outletToken
      ? outletToken
      : undefined
    : config.petpooja.webhookSecret || undefined;
  const tokenScope: "outlet" | "global" | undefined = !expectedToken
    ? undefined
    : hasPerOutletMap
      ? "outlet"
      : "global";

  // 1. Verified caller: the outlet's token when a per-outlet map is
  //    configured, otherwise the global secret — compared timing-safely.
  //    Nothing else is accepted on a canonical write path.
  if (presentedToken && expectedToken && timingSafeEqual(presentedToken, expectedToken)) {
    (req as any).petpoojaAuthenticated = true;
    (req as any).petpoojaTokenScope = tokenScope;
    if (tokenScope === "global" && !warnedGlobalWebhookScope) {
      warnedGlobalWebhookScope = true;
      console.warn(
        "[Petpooja Auth] WARNING: global PETPOOJA_WEBHOOK_SECRET admitted this callback (scope=global) — " +
          "one shared secret authenticates every outlet. Configure PETPOOJA_WEBHOOK_TOKENS (restID -> token) " +
          "for per-outlet tokens; once configured the map is exclusive and the global secret no longer applies."
      );
    }
    // Every admitted callback is logged with its receipt time; the route audit
    // row records the same instant. Never log the token itself.
    console.log(
      `[Petpooja Auth] admitted authenticated callback route=${routePath || "(unknown)"} scope=${tokenScope} receivedAt=${new Date().toISOString()}`
    );
    next();
    return;
  }

  // 2. The documented Get Store Status read: bare `{"restID"}`, no credential,
  //    read-only by construction. Marked untrusted so every write path still
  //    refuses it, and scoped to the order route — the sibling routes have no
  //    read-only handler and must never inherit this allowance.
  if (routePath.endsWith("/petpooja/webhook") && looksLikePetpoojaStoreStatusRead(req.body)) {
    (req as any).petpoojaAuthenticated = false;
    console.log(
      `[Petpooja Auth] admitted credential-less Get Store Status read route=${routePath} receivedAt=${new Date().toISOString()} (read-only)`
    );
    next();
    return;
  }

  // 3. Everything else fails closed.
  if (!expectedToken) {
    if (hasPerOutletMap) {
      console.warn(
        "[Petpooja Auth] denied: per-outlet token map configured but payload outlet is unmapped or absent — fail-closed 401 (no global fallback)"
      );
      res.status(401).json({
        error: "Unauthorized: Petpooja webhook token not configured for this outlet",
      });
      return;
    }
    console.warn(
      "[Petpooja Auth] denied: PETPOOJA_WEBHOOK_SECRET unset — fail-closed 401 (no callback may run open)"
    );
    res.status(401).json({ error: "Unauthorized: Petpooja webhook not configured" });
    return;
  }
  if (!presentedToken) {
    console.warn(
      "[Petpooja Auth] denied: no Petpooja credential presented (Authorization bearer or x-petpooja-token)"
    );
    res.status(401).json({ error: "Unauthorized: Missing Petpooja webhook token" });
    return;
  }
  // A token WAS presented (Bearer or x-petpooja-token) but it did not match.
  // Naming the bearer header here told a vendor using the documented
  // x-petpooja-token header that its header was missing - sending operators to
  // the wrong cause.
  console.warn("[Petpooja Auth] denied: presented Petpooja token did not match the expected token");
  res.status(401).json({ error: "Unauthorized: Invalid Petpooja webhook token" });
}