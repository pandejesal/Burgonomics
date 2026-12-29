import { z } from "zod";
import { auth, db } from "../../core/firebase";
import { FieldValue } from "firebase-admin/firestore";
import type { DecodedIdToken } from "firebase-admin/auth";
import {
  setUserCustomClaims,
  validateAndNormalizeRole,
  assertCallerCanAssignRole,
} from "./claimsManager";
import { resolveRegionalManagerBranchIds } from "./regionalScope";

export const InviteStaffSchema = z
  .object({
    name: z.string().trim().min(1, "Name is required").max(120),
    email: z.string().trim().toLowerCase().email("Valid email is required"),
    phone: z
      .string()
      .trim()
      .regex(/^\+[1-9]\d{7,14}$/, "Phone must be E.164 (+country code, digits only)")
      .optional(),
    role: z.string().min(1, "Role is required"),
    // NO default: an omitted scope must stay `undefined` so the setter
    // preserves the operator's stored grants. A default of [] made every
    // re-invite an explicit clear-scope and wiped branches/cities.
    branchIds: z.array(z.string().min(1)).max(50).optional(),
    cityIds: z.array(z.string().min(1)).max(50).optional(),
  })
  // Strict: a client PIN (or any unknown credential) must fail LOUD, never
  // be silently dropped — PIN sign-in is disabled and no server PIN flow exists.
  .strict();

export type InviteStaffInput = z.infer<typeof InviteStaffSchema>;

export interface InviteStaffResult {
  success: boolean;
  uid: string;
  email: string;
  role: string;
  /** True when a new Auth account was created; false when claims were applied to an existing one. */
  invited: boolean;
  /**
   * Single-use credential link for the brand to deliver out-of-band. Minted for
   * EVERY invited account (see the mint below): a newly created Admin-SDK
   * account has no password at all, and a reused brand-issued account has just
   * had its sessions revoked, so both need this set-password link. `invited`
   * tells the caller which case it was - never infer it from this field's
   * presence.
   */
  passwordResetLink?: string;
}

type ExistingAuthUser = {
  uid: string;
  emailVerified?: boolean;
  providerData?: Array<{ providerId?: string }> | null;
};

/**
 * An invite may reuse ONLY an account the brand itself created and that has
 * never signed in (`createUser`, no provider, unverified). Every other existing
 * account is off limits:
 *
 *  - VERIFIED (customer or already-provisioned staff): a reset link handed to
 *    the brand caller is account takeover, so refuse with a typed 409 and no
 *    side effects at all — no revocation, no claims, no profile write.
 *  - UNVERIFIED with any sign-in provider: whatever owns the address is not
 *    provably the brand, so it keeps the existing 409.
 *
 * Granting staff claims to a third party converts brand authority into account
 * ownership. Anything we cannot prove brand-issued and unverified is refused.
 */
function assertReusableExistingAccount(existing: ExistingAuthUser): void {
  const providers = Array.isArray(existing.providerData) ? existing.providerData : null;
  const brandIssuedUnverified =
    existing.emailVerified !== true && providers !== null && providers.length === 0;
  if (brandIssuedUnverified) return;

  const verified = existing.emailVerified === true;
  const hasPasswordProvider = !!providers?.some(
    (provider) => provider?.providerId === "password"
  );
  const err: any = new Error(
    verified
      ? "That email already belongs to a verified account. Its owner must grant brand access; it cannot be transferred through an invite."
      : hasPasswordProvider
        ? "That email already belongs to a self-registered account that has not verified its address. Verify or reset it before inviting."
        : "That email already belongs to an unverified account. Verify it before inviting."
  );
  err.statusCode = 409;
  err.code = verified ? "STAFF_INVITE_ACCOUNT_NOT_TRANSFERABLE" : "STAFF_INVITE_EMAIL_UNVERIFIED";
  throw err;
}

type Caller =
  | DecodedIdToken
  | { role?: string; isBrandAdmin?: boolean }
  | null
  | undefined;

/**
 * Readiness-6: server staff-invite endpoint backing. The partner UsersPage
 * invite wrote users/partner_* docs directly (rules-deny by design) and
 * failed loudly with nowhere to go. This mints (or reuses) the Auth account,
 * applies role claims through the same guarded setter as every other path
 * (in-function authz, claims+admins registry lockstep), and writes the
 * staff profile. Idempotent per email: re-invites update claims instead of
 * duplicating accounts. Staff-only callers (brand_owner/developer enforced
 * at route AND inside setUserCustomClaims).
 */
export async function inviteStaffMember(
  rawInput: unknown,
  caller: Caller
): Promise<InviteStaffResult> {
  const input = InviteStaffSchema.parse(rawInput);
  // Authorize FIRST, before any Auth lookup or user creation: a rejected
  // caller must not trigger (or observe) account-existence side effects.
  assertCallerCanAssignRole(caller ?? null);
  const role = validateAndNormalizeRole(input.role);
  if (role === "customer") {
    const err: any = new Error(
      "Invite is staff-only — customers self-register in the app."
    );
    err.statusCode = 400;
    throw err;
  }

  // A regional manager's branches are DERIVED from their cities. Validate that
  // scope BEFORE minting an Auth account: a contradictory request (branches
  // named for cities that have none) must fail as a request error, not leave an
  // orphan identity behind with no claims. The setter below re-derives and stays
  // the single authority on the claim value; this call only fails early.
  if (role === "regional_manager") {
    await resolveRegionalManagerBranchIds({
      cityIds: input.cityIds ?? [],
      requestedBranchIds: input.branchIds,
    });
  }

  let uid: string;
  let invited: boolean;
  let reusedAccount: ExistingAuthUser | null = null;
  try {
    const existing = await auth.getUserByEmail(input.email);
    uid = existing.uid;
    invited = false;
    reusedAccount = existing as ExistingAuthUser;
  } catch (err: any) {
    if (err?.code !== "auth/user-not-found") throw err;
    // SECURITY: bind staff Auth accounts by EMAIL only. `input.phone` is only
    // regex-validated E.164 with no OTP proof; attaching it as Auth
    // `phoneNumber` would make an unverified phone a live sign-in identifier
    // for a staff-privileged uid (or fail the invite with
    // `auth/phone-number-already-exists` when the number belongs to someone
    // else). Phone is stored on the Firestore profile below for contact only.
    const created = await auth.createUser({
      email: input.email,
      displayName: input.name,
    });
    uid = created.uid;
    invited = true;
  }

  // NEVER take over an existing account. Runs BEFORE any revocation,
  // claim/profile write or link mint, so a refused invite leaves the
  // pre-existing account exactly as it was. Only a brand-issued, never-signed-in
  // account survives this gate.
  if (reusedAccount) assertReusableExistingAccount(reusedAccount);

  // The only surviving reused account was created by Admin SDK and never
  // signed in: kill any live session and mint a single-use credential link so
  // the BRAND-ISSUED credential is the one that signs in. `setUserCustomClaims`
  // also revokes, but this happens first, before the claim change, and the link
  // is generated before any claim is granted (fail closed if the credential
  // cannot be established).
  let passwordResetLink: string | undefined;
  if (reusedAccount) {
    await auth.revokeRefreshTokens(uid);
  }
  // EVERY invited account needs a credential. The old code minted this link
  // only for a reused account; a newly created Admin-SDK account had no
  // password, no email, and no reset flow in the partner app, so the invite was
  // unreachable. A single-use set-password link covers both cases.
  passwordResetLink = await auth.generatePasswordResetLink(input.email);

  // F06: NEVER silently reactivate. The old write stamped `active: true` with
  // `{merge:true}` on every invite/re-role, resurrecting a suspended account.
  // `active` is owned by `setUserCustomClaims` (first provision only, inside
  // its authority transaction), so this path never writes it at all.
  const userProfileRef = db.collection("users").doc(uid);

  const claimsResult = await setUserCustomClaims(
    { targetUid: uid, role, branchIds: input.branchIds, cityIds: input.cityIds },
    caller ?? null
  );

  // The ceiling scope is whatever the setter RESOLVED (a regional manager's
  // branches are derived from their cities server-side). Mirroring the raw
  // request here instead would recreate the very disagreement between the
  // profile and the `admins/{uid}` registry this invite path is meant to close.
  const effectiveBranchIds = claimsResult.claims.branchIds;
  const effectiveCityIds = claimsResult.claims.cityIds;

  // `active` is initialised ONLY on first provision; an existing (possibly
  // suspended) profile keeps its stored value.
  await userProfileRef
    .set(
      {
        name: input.name,
        email: input.email,
        phone: input.phone ?? null,
        role,
        branchIds: effectiveBranchIds,
        cityIds: effectiveCityIds,
        invitedBy: (caller as any)?.uid || null,
        invitedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

  // Readiness-7: security-registry row for every invite (best-effort).
  const { writeAuditLog } = await import("../audit/auditLog");
  await writeAuditLog({
    actorUid: (caller as any)?.uid ?? null,
    actorEmail: (caller as any)?.email ?? null,
    action: "staff_invited",
    targetType: "user",
    targetId: uid,
    metadata: { email: input.email, role, invited, branchIds: effectiveBranchIds },
  });

  return {
    success: true,
    uid,
    email: input.email,
    role,
    invited,
    ...(passwordResetLink ? { passwordResetLink } : {}),
  };
}
