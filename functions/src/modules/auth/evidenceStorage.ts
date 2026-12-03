import * as admin from "firebase-admin";
import {
  EVIDENCE_ROOT,
  evidenceUserPrefix,
  isSafeEvidenceUid,
  primaryEvidenceBucket,
} from "../tickets/evidenceUrls";

/**
 * Erasure of support-ticket PHOTO EVIDENCE from Cloud Storage.
 *
 * WHAT WAS WRONG: `anonymiseDeletedUserPii` redacted every retained Firestore
 * copy of the customer's data while KEEPING `support_tickets.attachments`, and
 * nothing in the backend could delete a Storage object (no `admin.storage`
 * usage anywhere). So a "GDPR erasure" left the actual photographs in the
 * bucket, and a Firebase download URL is a permanent public bearer credential:
 * the photo stayed fetchable by anyone who had ever seen the ticket — the very
 * thing erasure is supposed to stop.
 *
 * WHAT THIS DOES: deletes every object under `support-evidence/<uid>/` through
 * the Admin SDK's built-in Storage client (`bucket().deleteFiles({ prefix })`),
 * with no new dependency. It reports an OUTCOME instead of throwing, so the
 * caller can scrub the rest of the account and still mark the run incomplete:
 * erasure must never be silently partial.
 *
 * Honest outcomes:
 *  - `deleted`            — the prefix was walked; `filesDeleted` may be 0 (a
 *                           customer with no evidence is a no-op SUCCESS).
 *  - `invalid_uid`        — the uid is not one safe path segment; nothing was
 *                           attempted (a uid containing `/` or `..` would let
 *                           the prefix reach another customer's folder).
 *  - `no_bucket`          — no bucket could be resolved at runtime, so nothing
 *                           could be proven deleted. NOT success.
 *  - `storage_unavailable`— the Admin SDK has no Storage client in this runtime.
 *  - `bucket_missing`     — Storage says the bucket does not exist. Also NOT
 *                           success: a misconfigured bucket id is
 *                           indistinguishable from a genuinely absent bucket,
 *                           and claiming success would hide a real leak.
 *  - `failed`             — any other Storage error.
 * The last four are `retryable: true` and the caller records the marker.
 */

export type EvidenceErasureReason =
  | "deleted"
  | "invalid_uid"
  | "no_bucket"
  | "storage_unavailable"
  | "bucket_missing"
  | "failed";

export interface EvidenceErasureResult {
  /** True only when Storage confirmed the prefix was walked. */
  ok: boolean;
  /** True when a later run could still complete the erasure. */
  retryable: boolean;
  reason: EvidenceErasureReason;
  /** Bucket the deletion targeted (null when none could be resolved). */
  bucket: string | null;
  /** Prefix that was targeted — not a credential, safe to log and record. */
  prefix: string;
  /** Objects deleted. 0 is a legitimate success (no evidence uploaded). */
  filesDeleted: number;
  /** Sanitized error code (transport/gRPC status). Never a URL or response body. */
  errorCode?: string;
}

function classifyStorageFailure(err: any): {
  reason: EvidenceErasureReason;
  errorCode: string;
} {
  const rawCode = err?.code;
  const code =
    typeof rawCode === "number" || typeof rawCode === "string" ? String(rawCode) : "unknown";
  const message = typeof err?.message === "string" ? err.message : "";
  const bucketMissing =
    rawCode === 404 ||
    /bucket[\s\S]{0,60}(does not exist|not found|no such bucket)/i.test(message);
  return {
    reason: bucketMissing ? "bucket_missing" : "failed",
    errorCode: code,
  };
}

/**
 * Deletes every object under `support-evidence/<uid>/`.
 *
 * @param deps.bucketName  Test seam (and an explicit override). When omitted,
 *                         the runtime bucket is resolved from config/env.
 */
export async function deleteEvidenceForUser(
  uid: string,
  deps: { bucketName?: string | null } = {}
): Promise<EvidenceErasureResult> {
  const safeUid = isSafeEvidenceUid(uid) ? uid : null;
  const prefix = safeUid ? evidenceUserPrefix(safeUid) : `${EVIDENCE_ROOT}/`;

  if (!safeUid) {
    console.warn(
      "[Evidence Erasure] refusing to delete evidence for an unsafe uid; nothing was attempted"
    );
    return {
      ok: false,
      retryable: false,
      reason: "invalid_uid",
      bucket: null,
      prefix,
      filesDeleted: 0,
    };
  }

  const bucketName =
    deps && "bucketName" in deps ? (deps.bucketName ?? null) : primaryEvidenceBucket();

  if (!bucketName) {
    console.warn(
      `[Evidence Erasure] no storage bucket could be resolved; ${prefix}** was NOT deleted`
    );
    return {
      ok: false,
      retryable: true,
      reason: "no_bucket",
      bucket: null,
      prefix,
      filesDeleted: 0,
    };
  }

  const storage = (admin as any).storage;
  if (typeof storage !== "function") {
    console.warn(
      `[Evidence Erasure] Admin Storage client unavailable; ${prefix}** in ${bucketName} was NOT deleted`
    );
    return {
      ok: false,
      retryable: true,
      reason: "storage_unavailable",
      bucket: bucketName,
      prefix,
      filesDeleted: 0,
    };
  }

  try {
    const bucket = storage().bucket(bucketName);
    // `force: true` also removes noncurrent object versions. Erasure must not
    // leave a previous generation of the photo behind in a versioned bucket.
    const [files] = await bucket.deleteFiles({ prefix, force: true });
    const filesDeleted = Array.isArray(files) ? files.length : 0;
    return {
      ok: true,
      retryable: false,
      reason: "deleted",
      bucket: bucketName,
      prefix,
      filesDeleted,
    };
  } catch (err: any) {
    const failure = classifyStorageFailure(err);
    // Prefix and a sanitized code only: the bucket is public-facing infrastructure
    // and the objects are the customer's photographs. No response body, no URL.
    console.warn(
      `[Evidence Erasure] deleteFiles failed for ${prefix}** in ${bucketName}:`,
      failure.reason,
      failure.errorCode
    );
    return {
      ok: false,
      retryable: true,
      reason: failure.reason,
      bucket: bucketName,
      prefix,
      filesDeleted: 0,
      errorCode: failure.errorCode,
    };
  }
}
