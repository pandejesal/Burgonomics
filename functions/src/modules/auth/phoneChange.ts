import * as crypto from "crypto";
import { FieldValue } from "firebase-admin/firestore";
import { auth, db } from "../../core/firebase";
import { adminAuditLogExpiresAt } from "../audit/auditLog";
import { isRecentAuthentication } from "./accountDeletion";
import { normalizePhoneIN } from "./guestMigration";

/**
 * Customer phone-number change service (P-69).
 *
 * Security & honesty contract:
 * - Burgonomics has NO server-side SMS OTP vendor (no MSG91/Twilio/Kaleyra
 *   SDK, credentials, or India TRAI DLT templates). `requestPhoneChangeChallenge`
 *   therefore validates auth, recency, and input, then fails CLOSED with
 *   `503 PHONE_CHANGE_PROVIDER_UNCONFIGURED` — it never fabricates an OTP,
 *   never mints a fake `challengeId`, and never pretends an SMS was sent.
 * - `confirmVerifiedPhoneChange` implements the authoritative, idempotent,
 *   audited server half for a Firebase-Phone-Auth-verified change:
 *     1. Requires a valid non-revoked ID token (`requireAuth`) AND a recent
 *        `auth_time` within 5 minutes (`401 REAUTH_REQUIRED`).
 *     2. Requires BOTH the signed ID token's `phone_number` claim AND the
 *        authoritative Firebase Auth record (`auth.getUser(uid)`) to match
 *        the normalized `newPhone` (`403 PHONE_NOT_VERIFIED` otherwise).
 *     3. Runs in one Firestore transaction: checks the `phone_change_requests`
 *        idempotency ledger (storing only a uid-scoped SHA-256 hash of the
 *        phone, never raw PII), rejects deleted profiles (`403 ACCOUNT_DELETED`),
 *        updates `users/{uid}` (and `customers/{uid}` if present), and writes
 *        one `admin_audit_logs` row with masked last-4 phone tails only and
 *        the canonical 730-day `expiresAt` retention stamp.
 */
export const PHONE_CHANGE_REQUESTS_COLLECTION = "phone_change_requests";
export const PHONE_CHANGE_ACTION = "customer_phone_changed";
export const PHONE_CHANGE_IDEMPOTENCY_RETENTION_DAYS = 30;

const ALLOWED_PHONE_CHARS_RE = /^[\d+\s()-]+$/;

function phoneChangeError(
  code: string,
  message: string,
  statusCode: number,
): Error & { code: string; statusCode: number } {
  return Object.assign(new Error(message), { code, statusCode });
}

/**
 * Normalizes an Indian mobile number to canonical E.164 (`+91XXXXXXXXXX`).
 * Stricter than `normalizePhoneIN` alone: rejects alphabetic/garbage input
 * and rejects explicit non-`+91` country codes instead of rewriting them.
 */
export function normalizeCustomerPhoneE164(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || !ALLOWED_PHONE_CHARS_RE.test(trimmed)) return null;
  const compact = trimmed.replace(/[\s()-]/g, "");
  if (compact.includes("+")) {
    if (!compact.startsWith("+91") || compact.lastIndexOf("+") !== 0) {
      return null;
    }
  }
  return normalizePhoneIN(compact);
}

/** Masks an E.164 or raw phone number down to its last 4 digits for audit trails. */
export function maskPhoneForAudit(phone: string | null | undefined): string | null {
  if (typeof phone !== "string") return null;
  const digits = phone.replace(/\D/g, "");
  if (digits.length < 4) return null;
  return `******${digits.slice(-4)}`;
}

/** Deterministic idempotency doc id scoped to one caller uid. */
export function derivePhoneChangeRequestId(uid: string, idempotencyKey: string): string {
  const digest = crypto
    .createHash("sha256")
    .update(`${uid}:${idempotencyKey}`)
    .digest("hex")
    .slice(0, 24);
  return `pc_${digest}`;
}

/** One-way uid-scoped hash so the idempotency ledger never duplicates raw phone PII. */
export function hashPhoneForLedger(uid: string, e164Phone: string): string {
  return crypto
    .createHash("sha256")
    .update(`phone-change|${uid}|${e164Phone}`)
    .digest("hex");
}

export interface RequestPhoneChangeInput {
  uid?: string;
  tokenPhoneNumber?: unknown;
  authTimeSeconds?: unknown;
  newPhone: string;
  nowMs?: number;
}

/**
 * Fail-closed OTP-challenge request endpoint.
 * No third-party SMS vendor / DLT template is configured in this project, so
 * after proving auth, recency, validity, and non-noop input, this always
 * refuses with `503 PHONE_CHANGE_PROVIDER_UNCONFIGURED`.
 */
export async function requestPhoneChangeChallenge(
  input: RequestPhoneChangeInput,
): Promise<never> {
  const nowMs = input.nowMs ?? Date.now();
  if (!input.uid) {
    throw phoneChangeError("UNAUTHORIZED", "Sign in required.", 401);
  }
  if (!isRecentAuthentication(input.authTimeSeconds, nowMs)) {
    throw phoneChangeError(
      "REAUTH_REQUIRED",
      "For your security, sign in again before changing your phone number.",
      401,
    );
  }
  const normalizedNew = normalizeCustomerPhoneE164(input.newPhone);
  if (!normalizedNew) {
    throw phoneChangeError(
      "INVALID_PHONE",
      "Enter a valid 10-digit Indian mobile number.",
      400,
    );
  }
  const normalizedCurrent = normalizeCustomerPhoneE164(input.tokenPhoneNumber);
  if (normalizedCurrent && normalizedCurrent === normalizedNew) {
    throw phoneChangeError(
      "PHONE_UNCHANGED",
      "That phone number is already linked to your account.",
      409,
    );
  }
  throw phoneChangeError(
    "PHONE_CHANGE_PROVIDER_UNCONFIGURED",
    "Server-side SMS verification is not configured for phone changes. Please contact support.",
    503,
  );
}

export interface ConfirmPhoneChangeInput {
  uid?: string;
  tokenPhoneNumber?: unknown;
  authTimeSeconds?: unknown;
  actorEmail?: unknown;
  actorEmailVerified?: unknown;
  newPhone: string;
  idempotencyKey?: string;
  nowMs?: number;
}

export interface ConfirmPhoneChangeResult {
  success: true;
  phone: string;
  changed: boolean;
  idempotentReplay: boolean;
  requestId?: string;
  auditLogId: string | null;
}

export async function confirmVerifiedPhoneChange(
  input: ConfirmPhoneChangeInput,
): Promise<ConfirmPhoneChangeResult> {
  const nowMs = input.nowMs ?? Date.now();
  const uid = typeof input.uid === "string" ? input.uid.trim() : "";
  if (!uid) {
    throw phoneChangeError("UNAUTHORIZED", "Sign in required.", 401);
  }
  if (!isRecentAuthentication(input.authTimeSeconds, nowMs)) {
    throw phoneChangeError(
      "REAUTH_REQUIRED",
      "For your security, sign in again before updating your phone number.",
      401,
    );
  }

  const normalizedNew = normalizeCustomerPhoneE164(input.newPhone);
  if (!normalizedNew) {
    throw phoneChangeError(
      "INVALID_PHONE",
      "Enter a valid 10-digit Indian mobile number.",
      400,
    );
  }

  const normalizedTokenPhone = normalizeCustomerPhoneE164(input.tokenPhoneNumber);
  if (!normalizedTokenPhone || normalizedTokenPhone !== normalizedNew) {
    throw phoneChangeError(
      "PHONE_NOT_VERIFIED",
      "Verify the new phone number with OTP before updating your profile.",
      403,
    );
  }

  // Authoritative Auth-record check: rejects stale ID tokens minted before a
  // phone revert or account disablement.
  let authUser: { phoneNumber?: string | null; disabled?: boolean };
  try {
    authUser = await auth.getUser(uid);
  } catch (err: unknown) {
    const code = String((err as { code?: unknown } | null)?.code ?? "");
    if (code === "auth/user-not-found") {
      throw phoneChangeError(
        "ACCOUNT_NOT_FOUND",
        "Account not found.",
        403,
      );
    }
    throw err;
  }

  if (authUser.disabled === true) {
    throw phoneChangeError(
      "ACCOUNT_DISABLED",
      "This account is disabled and cannot change its phone number.",
      403,
    );
  }

  const normalizedAuthPhone = normalizeCustomerPhoneE164(authUser.phoneNumber);
  if (!normalizedAuthPhone || normalizedAuthPhone !== normalizedNew) {
    throw phoneChangeError(
      "PHONE_NOT_VERIFIED",
      "Verify the new phone number with OTP before updating your profile.",
      403,
    );
  }

  const verifiedActorEmail =
    typeof input.actorEmail === "string" &&
    input.actorEmail.trim().length > 0 &&
    input.actorEmailVerified !== false
      ? input.actorEmail.trim()
      : null;

  const trimmedKey =
    typeof input.idempotencyKey === "string" && input.idempotencyKey.trim().length > 0
      ? input.idempotencyKey.trim()
      : undefined;
  const requestId = trimmedKey ? derivePhoneChangeRequestId(uid, trimmedKey) : undefined;
  const newPhoneHash = hashPhoneForLedger(uid, normalizedNew);

  if (!db || typeof (db as any).runTransaction !== "function") {
    throw phoneChangeError(
      "PHONE_CHANGE_UNAVAILABLE",
      "Phone update service is temporarily unavailable.",
      503,
    );
  }

  const requestRef = requestId
    ? db.collection(PHONE_CHANGE_REQUESTS_COLLECTION).doc(requestId)
    : null;
  const userRef = db.collection("users").doc(uid);
  const customerRef = db.collection("customers").doc(uid);

  type TxOutcome =
    | { kind: "conflict" }
    | { kind: "deleted" }
    | { kind: "replay"; auditLogId: string | null }
    | { kind: "applied"; changed: boolean; auditLogId: string | null };

  const outcome = await db.runTransaction<TxOutcome>(async (tx) => {
    // Firestore requires all reads before any writes inside a transaction.
    const requestSnap = requestRef ? await tx.get(requestRef) : null;
    const userSnap = await tx.get(userRef);
    const customerSnap = await tx.get(customerRef);

    if (requestSnap?.exists) {
      const existing = (requestSnap.data() || {}) as Record<string, unknown>;
      if (existing.uid !== uid || existing.newPhoneHash !== newPhoneHash) {
        return { kind: "conflict" };
      }
      return {
        kind: "replay",
        auditLogId: typeof existing.auditLogId === "string" ? existing.auditLogId : null,
      };
    }

    const userData = (userSnap.exists ? userSnap.data() : {}) as Record<string, unknown>;
    if (userData.isDeleted === true) {
      return { kind: "deleted" };
    }

    const previousNormalized = normalizeCustomerPhoneE164(userData.phone);
    const phoneActuallyChanged = previousNormalized !== normalizedNew;
    const userNeedsUpdate = !userSnap.exists || userData.phone !== normalizedNew;
    const customerData = (customerSnap.exists ? customerSnap.data() : null) as
      | Record<string, unknown>
      | null;
    const customerNeedsUpdate =
      customerSnap.exists && customerData?.phone !== normalizedNew;

    const idempotencyExpiresAt = new Date(
      nowMs + PHONE_CHANGE_IDEMPOTENCY_RETENTION_DAYS * 24 * 60 * 60 * 1000,
    );

    if (phoneActuallyChanged) {
      const auditRef = db.collection("admin_audit_logs").doc();
      tx.set(
        userRef,
        {
          ...(userSnap.exists ? {} : { id: uid }),
          phone: normalizedNew,
          phoneVerifiedAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
      if (customerNeedsUpdate) {
        tx.update(customerRef, {
          phone: normalizedNew,
          updatedAt: FieldValue.serverTimestamp(),
        });
      }
      tx.set(auditRef, {
        actorUid: uid,
        actorEmail: verifiedActorEmail,
        action: PHONE_CHANGE_ACTION,
        targetType: "user",
        targetId: uid,
        metadata: {
          previousPhoneMasked: maskPhoneForAudit(previousNormalized),
          newPhoneMasked: maskPhoneForAudit(normalizedNew),
          verificationMethod: "firebase_phone_auth_token",
          ...(requestId ? { requestId } : {}),
        },
        createdAt: FieldValue.serverTimestamp(),
        expiresAt: adminAuditLogExpiresAt(nowMs),
      });
      if (requestRef) {
        tx.set(requestRef, {
          uid,
          newPhoneHash,
          status: "applied",
          changed: true,
          auditLogId: auditRef.id,
          createdAt: FieldValue.serverTimestamp(),
          expiresAt: idempotencyExpiresAt,
        });
      }
      return { kind: "applied", changed: true, auditLogId: auditRef.id };
    }

    // Normalized phone already matched: canonicalize formatting/mirror drift
    // without emitting a spurious `customer_phone_changed` audit row.
    if (userNeedsUpdate) {
      tx.set(
        userRef,
        {
          phone: normalizedNew,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
    }
    if (customerNeedsUpdate) {
      tx.update(customerRef, {
        phone: normalizedNew,
        updatedAt: FieldValue.serverTimestamp(),
      });
    }
    if (requestRef) {
      tx.set(requestRef, {
        uid,
        newPhoneHash,
        status: "applied",
        changed: false,
        auditLogId: null,
        createdAt: FieldValue.serverTimestamp(),
        expiresAt: idempotencyExpiresAt,
      });
    }
    return { kind: "applied", changed: false, auditLogId: null };
  });

  if (outcome.kind === "conflict") {
    throw phoneChangeError(
      "IDEMPOTENCY_CONFLICT",
      "That idempotency key was already used for a different phone-change request.",
      409,
    );
  }
  if (outcome.kind === "deleted") {
    throw phoneChangeError(
      "ACCOUNT_DELETED",
      "This account has been deleted and cannot change its phone number.",
      403,
    );
  }

  return {
    success: true,
    phone: normalizedNew,
    changed: outcome.kind === "applied" ? outcome.changed : false,
    idempotentReplay: outcome.kind === "replay",
    ...(requestId ? { requestId } : {}),
    auditLogId: outcome.auditLogId,
  };
}
