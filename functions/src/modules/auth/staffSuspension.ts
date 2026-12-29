import { FieldValue } from "firebase-admin/firestore";
import type { DecodedIdToken } from "firebase-admin/auth";
import { auth, db } from "../../core/firebase";
import { isBrandAdminClaim, type StaffCaller } from "../../core/middleware";
import { staffSuspensionSchema, type StaffSuspensionInput } from "./staffSuspension.schema";
import { adminAuditLogExpiresAt } from "../audit/auditLog";
import {
  validateAndNormalizeRole,
  hasOtherActiveBrandOwner,
  lastBrandOwnerConflictError,
} from "./claimsManager";
import { authoritativeBranchScope } from "../notifications/topics";
import {
  emptyChannelCleanup,
  releaseStaffNotificationChannels,
  type StaffChannelCleanupResult,
  type StaffScopeSnapshot,
} from "../notifications/staffChannelCleanup";

/**
 * F06 — server-owned staff suspension.
 *
 * Before this module the Suspend control was a bare client write
 * (`partner/src/hooks/useUsers.ts` -> `users/{uid}.active`) and NOTHING in
 * authorization consulted that field: `requireRole` admitted on the token claim
 * alone and Firestore's `hasRole` read only `admins/{uid}`. A suspended operator
 * therefore kept working. This module is the authoritative writer; middleware.ts
 * and the rules read the same field.
 *
 * Safety properties, all enforced inside ONE transaction:
 *   - the caller must be a brand owner/developer by BOTH the verified token and
 *     the trusted `admins/{uid}` registry, and must itself be active;
 *   - suspending yourself is refused;
 *   - the target must exist and must be staff;
 *   - the audit row is written in the SAME transaction (no unbound post-commit
 *     helper that can be lost);
 *   - repeating the current value is a no-op with no duplicate audit row.
 *
 * Refresh-token revocation runs AFTER commit and is secondary — it narrows the
 * window in which an old token still exists, and its failure must never look
 * like a failed suspension. Repeating the call converges (idempotent state plus
 * a fresh revocation attempt).
 */

const STAFF_ROLES = [
  "brand_owner",
  "developer",
  "support",
  "regional_manager",
  "branch_owner",
  "branch_staff",
] as const;

export interface ChatCleanupResult {
  status: "succeeded" | "failed" | "skipped";
  matchedCount: number;
  attemptedCount: number;
  cleanedCount: number;
  failedCount: number;
  chunkCount: number;
  error?: string;
}

export interface SetStaffActiveResult {
  success: boolean;
  targetUid: string;
  active: boolean;
  /** False when the stored value already matched the request. */
  changed: boolean;
  /** Honest outcome of the post-commit refresh-token revocation. */
  revocation: { status: "succeeded" | "failed" | "skipped"; error?: string };
  notificationCleanup: StaffChannelCleanupResult;
  notificationCleanupFailed: boolean;
  chatCleanup: ChatCleanupResult;
  chatCleanupFailed: boolean;
  chatCleanupError?: string;
  warnings: string[];
}

function refusal(code: string, message: string, statusCode: number) {
  return Object.assign(new Error(message), { code, statusCode });
}

/** Firestore batches cap at 500 writes; stay safely below it. */
const CHAT_CLEANUP_BATCH_SIZE = 400;
/** Initial attempt plus retries — `arrayRemove` makes every retry idempotent. */
const CHAT_CLEANUP_MAX_ATTEMPTS = 3;

const emptyChatCleanup = (status: ChatCleanupResult["status"]): ChatCleanupResult => ({
  status,
  matchedCount: 0,
  attemptedCount: 0,
  cleanedCount: 0,
  failedCount: 0,
  chunkCount: 0,
});

/**
 * Suspension must also remove live chat membership: chat rules trust the
 * `participantIds` array, not the staff profile. Idempotent, and called even
 * when the flag already matches so a retry after a partial failure converges.
 * Writes are chunked at <=400 per batch (Firestore caps batches at 500), a
 * failed chunk is retried with a fresh batch, and remaining chunks still run
 * so one bad chunk cannot lose the rest. Failures are returned, not swallowed.
 */
async function removeSuspendedStaffFromChats(uid: string): Promise<ChatCleanupResult> {
  const chats = db.collection("chats") as any;
  // Test shims and very old deploy targets may not expose the query API;
  // production Firestore always does.
  if (typeof chats?.where !== "function") return emptyChatCleanup("skipped");
  const snap = await chats.where("participantIds", "array-contains", uid).get();
  const docs = Array.isArray((snap as any)?.docs) ? (snap as any).docs : [];
  const result = emptyChatCleanup("succeeded");
  result.matchedCount = docs.length;
  result.attemptedCount = docs.length;
  if (docs.length === 0) return result;

  const errors: string[] = [];
  for (let offset = 0; offset < docs.length; offset += CHAT_CLEANUP_BATCH_SIZE) {
    const chunk = docs.slice(offset, offset + CHAT_CLEANUP_BATCH_SIZE);
    result.chunkCount += 1;
    let lastError: unknown;
    let committed = false;
    for (let attempt = 1; attempt <= CHAT_CLEANUP_MAX_ATTEMPTS && !committed; attempt++) {
      try {
        const batch = (db as any).batch();
        for (const doc of chunk) {
          batch.update(doc.ref, { participantIds: FieldValue.arrayRemove(uid) });
        }
        await batch.commit();
        committed = true;
      } catch (err) {
        lastError = err;
      }
    }
    if (committed) {
      result.cleanedCount += chunk.length;
    } else {
      result.failedCount += chunk.length;
      errors.push(
        lastError instanceof Error ? lastError.message : String(lastError ?? "unknown error")
      );
    }
  }
  if (result.failedCount > 0) {
    result.status = "failed";
    result.error = errors[0];
  }
  return result;
}

export async function setStaffActive(
  rawInput: unknown,
  caller?: StaffCaller | DecodedIdToken | null
): Promise<SetStaffActiveResult> {
  const input = staffSuspensionSchema.parse(rawInput) as StaffSuspensionInput;
  const actorUid = String((caller as any)?.uid ?? "").trim();
  if (!actorUid) {
    throw refusal("UNAUTHORIZED", "Authentication required", 401);
  }
  if (input.targetUid === actorUid) {
    throw refusal(
      "SELF_SUSPENSION_DENIED",
      "A brand owner cannot suspend their own account.",
      403
    );
  }

  const auditRef = db.collection("admin_audit_logs").doc();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const result = await db.runTransaction(async (tx: any) => {
    // --- actor: trustworthy authority, re-read inside the transaction --------
    const actorAdminSnap = await tx.get(db.collection("admins").doc(actorUid));
    const actorProfileSnap = await tx.get(db.collection("users").doc(actorUid));
    const actorAdmin = actorAdminSnap.exists ? (actorAdminSnap.data() as any) : null;
    const actorRole = String(actorAdmin?.role ?? "");
    const actorIsBrand =
      isBrandAdminClaim(caller as any) &&
      (actorRole === "brand_owner" || actorRole === "developer");
    if (!actorIsBrand) {
      throw refusal(
        "FORBIDDEN",
        "Only brand owners and developers may change staff suspension.",
        403
      );
    }
    // The actor must itself be active in BOTH mirrors (`admins.active` when
    // set, plus the authoritative `users.active`): concurrent cross-suspension
    // can then never consume the final active authority.
    const actorActive =
      actorAdmin?.active !== false &&
      actorProfileSnap.exists &&
      (actorProfileSnap.data() as any)?.active === true;
    if (!actorActive) {
      throw refusal(
        "ACTOR_SUSPENDED",
        "This account is suspended and cannot change staff access.",
        403
      );
    }

    // --- target: must exist and must be staff --------------------------------
    const targetRef = db.collection("users").doc(input.targetUid);
    const targetAdminRef = db.collection("admins").doc(input.targetUid);
    const targetSnap = await tx.get(targetRef);
    const targetAdminSnap = await tx.get(targetAdminRef);
    if (!targetSnap.exists) {
      throw refusal(
        "TARGET_PROFILE_MISSING",
        "This staff member has no authoritative profile — provision it before changing access.",
        404
      );
    }
    const target = (targetSnap.data() || {}) as any;
    const targetRole = String(target.role ?? "").trim();
    const targetAdmin = targetAdminSnap.exists ? (targetAdminSnap.data() as any) : null;
    const registryRole = String(targetAdmin?.role ?? "").trim();

    // DIVERGENCE: admission trusts `admins/{uid}` while this check used to
    // validate `users/{uid}.role`. If they disagree, acting on either would
    // suspend (or spare) the wrong authority, so refuse with a typed 409 and
    // leave both rows untouched for reconciliation.
    const canonicalRole = (raw: string): string => {
      if (!raw) return "";
      try {
        return validateAndNormalizeRole(raw);
      } catch {
        return raw;
      }
    };
    if (targetAdminSnap.exists && canonicalRole(registryRole) !== canonicalRole(targetRole)) {
      throw refusal(
        "TARGET_ROLE_DIVERGENCE",
        `Staff registry and profile disagree for this account (admins: ${
          registryRole || "none"
        }, profile: ${targetRole || "none"}). Reconcile them before changing access.`,
        409
      );
    }
    const effectiveRole = registryRole || targetRole;
    if (!(STAFF_ROLES as readonly string[]).includes(canonicalRole(effectiveRole))) {
      throw refusal("TARGET_NOT_STAFF", "Only staff accounts can be suspended here.", 409);
    }

    if (canonicalRole(effectiveRole) === "brand_owner") {
      // Only a brand_owner actor may suspend/reactivate another brand_owner;
      // a developer must not deactivate the tier that outranks it.
      if (actorRole !== "brand_owner") {
        throw refusal(
          "FORBIDDEN",
          "Only a brand owner may change suspension for another brand owner.",
          403
        );
      }
      // Last-active-owner floor, atomic in THIS transaction and evaluated
      // before any write: suspending the sole remaining active brand_owner
      // leaves nobody with the authority to mint a replacement brand_owner.
      if (!input.active) {
        const targetCurrentlyActive =
          targetAdmin?.active !== false &&
          targetSnap.exists &&
          target.active === true;
        if (targetCurrentlyActive) {
          const hasOther = await hasOtherActiveBrandOwner(
            (refOrQuery) => tx.get(refOrQuery),
            input.targetUid
          );
          if (!hasOther) throw lastBrandOwnerConflictError();
        }
      }
    }

    const scopeList = (value: unknown): string[] =>
      Array.isArray(value)
        ? value.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        : [];
    const scopeSource = targetAdmin ?? target;
    const previousScope: StaffScopeSnapshot = {
      role: registryRole || targetRole || undefined,
      // Same strict priority as the middleware: legacy singular fields are a
      // fallback only when `branchIds` is absent; never union stale shapes.
      branchIds: authoritativeBranchScope(scopeSource),
      cityIds: scopeList(scopeSource?.cityIds),
      isBrandAdmin:
        scopeSource?.isBrandAdmin === true ||
        canonicalRole(effectiveRole) === "brand_owner" ||
        canonicalRole(effectiveRole) === "developer",
    };

    // No-op ONLY on an exact stored match. Coercing with `=== true` treated a
    // legacy profile with NO `active` field as already-suspended: a suspend
    // call then returned changed:false with no audit row, no suspendedAt/By
    // stamp, and the post-commit chat purge skipped (its still-inactive check
    // is `=== false`) — the operator kept chat membership indefinitely.
    // A missing/garbage flag is not the requested state, so fall through and
    // write the explicit boolean + audit in this transaction.
    if (target.active === input.active) {
      // Converge the registry mirror on a retry without a duplicate audit row.
      if (targetAdminSnap.exists && targetAdmin?.active !== input.active) {
        tx.set(
          targetAdminRef,
          { active: input.active, updatedAt: FieldValue.serverTimestamp() },
          { merge: true }
        );
      }
      return { changed: false, previousScope };
    }

    tx.set(
      targetRef,
      {
        active: input.active,
        suspendedAt: input.active
          ? FieldValue.delete()
          : FieldValue.serverTimestamp(),
        suspendedBy: input.active ? FieldValue.delete() : actorUid,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    // Mirror the flag into BOTH authorities the readers consult:
    // `users/{uid}.active` is the Firestore-rules arm (`staffActive`) and
    // `admins/{uid}.active` is requireRole's explicit suspension arm. Only an
    // existing registry row is touched - suspension never invents one.
    if (targetAdminSnap.exists) {
      tx.set(
        targetAdminRef,
        { active: input.active, updatedAt: FieldValue.serverTimestamp() },
        { merge: true }
      );
    }
    tx.set(auditRef, {
      actorUid,
      actorEmail: (caller as any)?.email ?? null,
      action: input.active ? "staff_reactivated" : "staff_suspended",
      targetType: "user",
      targetId: input.targetUid,
      metadata: { role: targetRole, reason: input.reason ?? null },
      createdAt: FieldValue.serverTimestamp(),
      expiresAt: adminAuditLogExpiresAt(),
    });
    return { changed: true, previousScope };
  });

  // Secondary: narrow the window in which the target's OLD token still works.
  // Run on EVERY suspension call, not only a state-changing one: a failed
  // revocation used to be a one-shot chance, and repeating the same suspend
  // (`changed:false`) never retried it. Reactivation never revokes.
  //
  // RE-CHECK BEFORE REVOKING: a reactivation that landed after the transaction
  // must not be killed by a stale revoke. One fresh read gates both the
  // revocation and the notification-channel release.
  let stillInactive = false;
  let recheckError: string | undefined;
  if (!input.active) {
    try {
      const freshProfile = await db.collection("users").doc(input.targetUid).get();
      stillInactive = freshProfile.exists && (freshProfile.data() as any)?.active === false;
    } catch (err: any) {
      recheckError = (err as any)?.message || String(err);
    }
  }

  const warnings: string[] = [];
  let revocation: SetStaffActiveResult["revocation"] = { status: "skipped" };
  if (!input.active && stillInactive) {
    try {
      await auth.revokeRefreshTokens(input.targetUid);
      revocation = { status: "succeeded" };
    } catch (err: any) {
      const message = (err as any)?.message || String(err);
      revocation = { status: "failed", error: message };
      warnings.push(`refresh_token_revocation_failed: ${message}`);
      console.warn(
        `[Auth] refresh-token revocation failed for ${input.targetUid}:`,
        message
      );
    }
  } else if (!input.active && recheckError) {
    // Cannot prove the account is still inactive: skip rather than kill a
    // possibly-reactivated session, and say so.
    revocation = { status: "skipped", error: `activation re-check failed: ${recheckError}` };
    warnings.push("refresh_token_revocation_skipped: activation re-check failed");
  }

  // Release FCM topics the suspended operator's devices still hold. A
  // suspended token must not keep receiving branch KOT / escalation pushes;
  // reactivation requires re-registration because the token rows are removed.
  // Best effort per token - the suspension already committed.
  let notificationCleanup = emptyChannelCleanup("skipped");
  if (!input.active && stillInactive) {
    try {
      notificationCleanup = await releaseStaffNotificationChannels({
        uid: input.targetUid,
        previous: result.previousScope,
        next: null,
      });
    } catch (err: any) {
      notificationCleanup = {
        ...emptyChannelCleanup("failed"),
        errors: [`channel_cleanup_threw:${(err as any)?.code ?? "error"}`],
      };
    }
  }
  const notificationCleanupFailed = notificationCleanup.status === "failed";
  if (notificationCleanupFailed) {
    const message = notificationCleanup.errors[0] ?? "notification channel cleanup failed";
    warnings.push(`notification_channel_cleanup_failed: ${message}`);
    console.warn(
      `[Auth] notification channel cleanup failed for ${input.targetUid}:`,
      message
    );
    // Snapshot of failures: dedicated audit row + primary-row annotation.
    try {
      await db
        .collection("admin_audit_logs")
        .doc()
        .set({
          actorUid,
          actorEmail: (caller as any)?.email ?? null,
          action: "staff_suspension_notification_cleanup_failed",
          targetType: "user",
          targetId: input.targetUid,
          metadata: { notificationCleanup },
          createdAt: FieldValue.serverTimestamp(),
          expiresAt: adminAuditLogExpiresAt(),
        });
    } catch (auditErr: any) {
      console.warn(
        `[Auth] notification cleanup failure audit failed for ${input.targetUid}:`,
        (auditErr as any)?.message || auditErr
      );
    }
    if (result.changed && typeof (auditRef as any)?.update === "function") {
      try {
        await (auditRef as any).update({
          "metadata.notificationCleanupFailed": true,
          "metadata.notificationCleanup": notificationCleanup,
        });
      } catch {
        // The dedicated failure audit + response field already report it.
      }
    }
  }

  // Chat membership is an access grant independent of role claims. Remove it
  // for every suspension call (idempotent) so a retry after a partial failure
  // still converges — but only while the account is STILL inactive. A
  // concurrent reactivation that landed after the transaction must not lose
  // its chat membership (removal is never undone on reactivation), and a
  // cleanup failure must not turn an already-committed suspension into a 500.
  // It is reported honestly (response + audit) instead of being swallowed:
  // the suspension stands, but callers can see/retry the cleanup.
  let chatCleanup: ChatCleanupResult = emptyChatCleanup("skipped");
  if (!input.active && stillInactive) {
    try {
      chatCleanup = await removeSuspendedStaffFromChats(input.targetUid);
    } catch (err: any) {
      chatCleanup = {
        ...emptyChatCleanup("failed"),
        error: (err as any)?.message || String(err),
      };
    }
  }

  const chatCleanupFailed = chatCleanup.status === "failed";
  if (chatCleanupFailed) {
    const errorMessage = chatCleanup.error ?? "chat membership cleanup failed";
    warnings.push(`chat_cleanup_failed: ${errorMessage}`);
    console.warn(
      `[Auth] chat membership cleanup failed for ${input.targetUid}:`,
      errorMessage
    );
    // Best-effort audit of the failure itself; its own failure must not
    // fail the (already committed) suspension either.
    try {
      await db
        .collection("admin_audit_logs")
        .doc()
        .set({
          actorUid,
          actorEmail: (caller as any)?.email ?? null,
          action: "staff_suspension_chat_cleanup_failed",
          targetType: "user",
          targetId: input.targetUid,
          metadata: {
            chatCleanupFailed: true,
            chatCleanupError: errorMessage,
            chatCleanup,
            cleanedCount: chatCleanup.cleanedCount,
            failedCount: chatCleanup.failedCount,
          },
          createdAt: FieldValue.serverTimestamp(),
          expiresAt: adminAuditLogExpiresAt(),
        });
    } catch (auditErr: any) {
      console.warn(
        `[Auth] chat cleanup failure audit failed for ${input.targetUid}:`,
        (auditErr as any)?.message || auditErr
      );
    }
    // Also annotate the primary suspension audit row when one was written.
    if (result.changed && typeof (auditRef as any)?.update === "function") {
      try {
        await (auditRef as any).update({
          "metadata.chatCleanupFailed": true,
          "metadata.chatCleanupError": errorMessage,
          "metadata.chatCleanup": chatCleanup,
        });
      } catch {
        // The dedicated failure audit + response field already report it.
      }
    }
  }

  return {
    success: true,
    targetUid: input.targetUid,
    active: input.active,
    changed: result.changed,
    revocation,
    notificationCleanup,
    notificationCleanupFailed,
    chatCleanup,
    chatCleanupFailed,
    ...(chatCleanupFailed ? { chatCleanupError: chatCleanup.error } : {}),
    warnings,
  };
}
