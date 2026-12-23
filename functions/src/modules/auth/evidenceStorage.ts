import {
  EVIDENCE_ROOT,
  addressesOurStorage,
  evidenceUserPrefix,
  isEvidenceObjectPathBoundToCaller,
  isSafeEvidenceUid,
  parseEvidenceUrl,
  resolveEvidenceBuckets,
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
  /** First bucket targeted (null when none could be resolved). */
  bucket: string | null;
  /** Every bucket the prefix deletion was attempted in. */
  buckets?: string[];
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
 * Deletes every object under `support-evidence/<uid>/` in EVERY admitted
 * bucket — evidence URLs may address any bucket `resolveEvidenceBuckets()`
 * admits, so stopping at the primary left secondary-bucket photos alive with
 * live download tokens after a "GDPR erasure".
 *
 * @param deps.bucketName  Test seam (and an explicit override). When omitted,
 *                         the runtime bucket set is resolved from config/env.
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

  // An explicit override targets exactly one bucket (test seam). Otherwise the
  // FULL admitted set is walked: a deployment that ever served a secondary
  // bucket name must not leave that bucket's photos behind.
  const bucketNames =
    deps && "bucketName" in deps
      ? deps.bucketName
        ? [deps.bucketName]
        : []
      : resolveEvidenceBuckets();

  if (bucketNames.length === 0) {
    console.warn(
      `[Evidence Erasure] no storage bucket could be resolved; ${prefix}** was NOT deleted`
    );
    return {
      ok: false,
      retryable: true,
      reason: "no_bucket",
      bucket: null,
      buckets: [],
      prefix,
      filesDeleted: 0,
    };
  }

  // Deferred import: the Storage client pulls `@google-cloud/storage` with it,
  // and erasure is the only path in the backend that needs it. A missing client
  // is reported as an honest, retryable outcome instead of throwing.
  let getStorage: (() => { bucket(name?: string): any }) | undefined;
  try {
    ({ getStorage } = await import("firebase-admin/storage"));
  } catch {
    getStorage = undefined;
  }
  if (typeof getStorage !== "function") {
    console.warn(
      `[Evidence Erasure] Admin Storage client unavailable; ${prefix}** in ${bucketNames[0]} was NOT deleted`
    );
    return {
      ok: false,
      retryable: true,
      reason: "storage_unavailable",
      bucket: bucketNames[0] ?? null,
      buckets: bucketNames,
      prefix,
      filesDeleted: 0,
    };
  }

  // Best effort across every bucket: one bad bucket must not block the
  // others, but ANY failure fails the run — `evidenceErased` is true only
  // when every admitted bucket confirmed its prefix walk.
  let filesDeleted = 0;
  let reachableBuckets = 0;
  let firstFailure: {
    reason: EvidenceErasureReason;
    errorCode: string;
    bucket: string;
  } | null = null;
  for (const bucketName of bucketNames) {
    try {
      const bucket = getStorage().bucket(bucketName);
      // Delete EVERY generation explicitly. `force: true` only suppresses
      // per-file errors in the SDK - it does NOT include noncurrent versions
      // (the listing defaults to live objects only). A versioned bucket would
      // keep a downloadable previous generation of the photograph while this
      // function reported `evidenceErased: true`. Listing with
      // `versions: true` and deleting each object is the only complete erase.
      if (typeof (bucket as any).getFiles === "function") {
        const [files] = await (bucket as any).getFiles({ prefix, versions: true });
        // Only a completed walk proves this bucket was reachable.
        reachableBuckets += 1;
        for (const file of files ?? []) {
          await file.delete();
          filesDeleted += 1;
        }
      } else {
        // Shim fallback (test doubles / older emulators): prefix delete only.
        const [deleted] = await (bucket as any).deleteFiles({ prefix, force: true });
        reachableBuckets += 1;
        if (Array.isArray(deleted)) filesDeleted += deleted.length;
      }
    } catch (err: any) {
      const failure = classifyStorageFailure(err);
      if (failure.reason === "bucket_missing") {
        // A bucket that does not exist cannot hold an object. The admitted
        // set includes the project's CONVENTIONAL legacy names, so walking a
        // speculative name must not fail an otherwise complete erasure
        // (that made every account deletion permanently "incomplete").
        // If NO bucket was reachable nothing is proven - handled below.
        console.warn(
          `[Evidence Erasure] bucket ${bucketName} does not exist - nothing to erase there (${prefix}**)`
        );
        continue;
      }
      // Prefix and a sanitized code only: the bucket is public-facing
      // infrastructure and the objects are the customer's photographs. No
      // response body, no URL.
      console.warn(
        `[Evidence Erasure] deleteFiles failed for ${prefix}** in ${bucketName}:`,
        failure.reason,
        failure.errorCode
      );
      if (!firstFailure) {
        firstFailure = { ...failure, bucket: bucketName };
      }
    }
  }

  if (!firstFailure && reachableBuckets === 0) {
    // Every admitted bucket name 404'd: the deployment does not look like any
    // bucket we can name, so claiming a completed erasure would be a lie.
    return {
      ok: false,
      retryable: true,
      reason: "bucket_missing",
      bucket: bucketNames[0] ?? null,
      buckets: bucketNames,
      prefix,
      filesDeleted,
      errorCode: "404",
    };
  }

  if (firstFailure) {
    return {
      ok: false,
      retryable: true,
      reason: firstFailure.reason,
      bucket: firstFailure.bucket,
      buckets: bucketNames,
      prefix,
      filesDeleted,
      errorCode: firstFailure.errorCode,
    };
  }
  return {
    ok: true,
    retryable: false,
    reason: "deleted",
    bucket: bucketNames[0] ?? null,
    buckets: bucketNames,
    prefix,
    filesDeleted,
  };
}

export interface EvidenceObjectErasureResult {
  ok: boolean;
  retryable: boolean;
  reason: EvidenceErasureReason | "invalid_uid";
  bucket: string | null;
  buckets?: string[];
  /** Evidence object paths targeted (not credentials). */
  objectPaths: string[];
  filesDeleted: number;
  errorCode?: string;
}

/**
 * Deletes the Storage objects behind ONE ticket's attachment URLs.
 *
 * `deleteEvidenceForUser` erases a whole uid's evidence folder, which is right
 * for account deletion but wrong for age retention: the customer may still have
 * a recent ticket whose photos must stay. This helper therefore targets only
 * the exact objects the aged ticket references, and only when they are provably
 * inside that ticket customer's own `support-evidence/<uid>/` folder. A URL
 * that is foreign, unparseable or bound to another uid is left alone (the
 * ticket's reference is still removed by the anonymisation patch, but we never
 * delete another person's object).
 *
 * Same honest outcome contract as `deleteEvidenceForUser`: `ok` is true only
 * when every targeted object was confirmed deleted (0 objects is a success: an
 * old ticket may have no evidence). A retryable failure keeps the ticket
 * unmarked so a later run retries it.
 */
export async function deleteTicketEvidenceObjects(
  attachments: unknown,
  uid: string,
  deps: { bucketName?: string | null } = {}
): Promise<EvidenceObjectErasureResult> {
  const buckets =
    deps && "bucketName" in deps
      ? deps.bucketName
        ? [deps.bucketName]
        : []
      : resolveEvidenceBuckets();
  const targets: Array<{ bucket: string; objectPath: string }> = [];
  const seen = new Set<string>();
  if (Array.isArray(attachments) && buckets.length === 0 && attachments.length > 0) {
    // Without a resolvable bucket nothing can be proven deleted; same honest
    // failure as the account-erasure path (never stamp an unverified erasure).
    return {
      ok: false,
      retryable: true,
      reason: "no_bucket",
      bucket: null,
      buckets,
      objectPaths: [],
      filesDeleted: 0,
    };
  }
  if (Array.isArray(attachments) && buckets.length > 0) {
    for (const raw of attachments) {
      const parsed = parseEvidenceUrl(raw, buckets);
      if (!parsed) continue;
      if (!parsed.objectPath.startsWith(`${EVIDENCE_ROOT}/`)) continue;
      // Ownership proof: only the ticket customer's own folder is deleted.
      if (!isSafeEvidenceUid(uid) || !isEvidenceObjectPathBoundToCaller(parsed.objectPath, uid)) {
        continue;
      }
      const key = `${parsed.bucket}\u0000${parsed.objectPath}`;
      if (seen.has(key)) continue;
      seen.add(key);
      targets.push(parsed);
    }
  }
  const objectPaths = targets.map((target) => target.objectPath);
  const bucketNames = [...new Set(targets.map((target) => target.bucket))];

  // An attachment that addresses OUR bucket but cannot be bound to this
  // customer's folder is a real risk: the object may still be live behind the
  // permanent download URL stored on the ticket. Refuse the whole erasure
  // (nothing deleted, references retained) instead of reporting a success that
  // leaves photos readable. A URL for another host/bucket is not ours to
  // delete - dropping the reference is the entire obligation there.
  const unboundOurs = Array.isArray(attachments)
    ? attachments.filter((raw) => {
        const parsed = parseEvidenceUrl(raw, buckets);
        if (!parsed) return addressesOurStorage(raw, buckets);
        return (
          !parsed.objectPath.startsWith(`${EVIDENCE_ROOT}/`) ||
          !isSafeEvidenceUid(uid) ||
          !isEvidenceObjectPathBoundToCaller(parsed.objectPath, uid)
        );
      })
    : [];
  if (unboundOurs.length > 0) {
    return {
      ok: false,
      retryable: false,
      reason: "failed",
      bucket: null,
      buckets,
      objectPaths: [],
      filesDeleted: 0,
      errorCode: "evidence_unbound",
    };
  }

  if (targets.length === 0) {
    return {
      ok: true,
      retryable: false,
      reason: "deleted",
      bucket: null,
      buckets,
      objectPaths,
      filesDeleted: 0,
    };
  }

  let getStorage: (() => { bucket(name?: string): any }) | undefined;
  try {
    ({ getStorage } = await import("firebase-admin/storage"));
  } catch {
    getStorage = undefined;
  }
  if (typeof getStorage !== "function") {
    return {
      ok: false,
      retryable: true,
      reason: "storage_unavailable",
      bucket: bucketNames[0] ?? null,
      buckets: bucketNames,
      objectPaths,
      filesDeleted: 0,
    };
  }

  let filesDeleted = 0;
  let firstFailure: { reason: EvidenceErasureReason; errorCode: string; bucket: string } | null =
    null;
  for (const target of targets) {
    try {
      const bucket = getStorage().bucket(target.bucket);
      if (typeof bucket.getFiles === "function") {
        // Every generation, matching the account-erasure path: a versioned
        // bucket must not keep a downloadable previous copy.
        const [files] = await bucket.getFiles({ prefix: target.objectPath, versions: true });
        for (const file of files ?? []) {
          if (file?.name !== target.objectPath) continue;
          await file.delete();
          filesDeleted += 1;
        }
      } else if (typeof bucket.file === "function") {
        await bucket.file(target.objectPath).delete({ ignoreNotFound: true });
        filesDeleted += 1;
      } else if (typeof bucket.deleteFiles === "function") {
        const [deleted] = await bucket.deleteFiles({ prefix: target.objectPath, force: true });
        if (Array.isArray(deleted)) filesDeleted += deleted.length;
      } else {
        throw Object.assign(new Error("storage delete unavailable"), { code: "unavailable" });
      }
    } catch (err: any) {
      const message = typeof err?.message === "string" ? err.message : "";
      // An object that is already gone is a success; a missing BUCKET is not.
      const objectGone =
        (err?.code === 404 || err?.code === "404" || err?.code === "not-found") &&
        !/bucket[\s\S]{0,60}(does not exist|not found|no such bucket)/i.test(message);
      if (objectGone) continue;
      const failure = classifyStorageFailure(err);
      console.warn(
        `[Evidence Erasure] ticket evidence delete failed for ${target.objectPath}:`,
        failure.reason,
        failure.errorCode
      );
      if (!firstFailure) firstFailure = { ...failure, bucket: target.bucket };
    }
  }

  if (firstFailure) {
    return {
      ok: false,
      retryable: true,
      reason: firstFailure.reason,
      bucket: firstFailure.bucket,
      buckets: bucketNames,
      objectPaths,
      filesDeleted,
      errorCode: firstFailure.errorCode,
    };
  }
  return {
    ok: true,
    retryable: false,
    reason: "deleted",
    bucket: bucketNames[0] ?? null,
    buckets: bucketNames,
    objectPaths,
    filesDeleted,
  };
}
