import { db } from "../../core/firebase";
import { captureErrorSnapshot } from "../../core/errors";
import * as admin from "firebase-admin";
import { ANONYMISATION_LEDGER, anonymiseAndAuditDeletedUser } from "./accountAnonymisation";
import { deleteEvidenceForUser, type EvidenceErasureResult } from "./evidenceStorage";

/**
 * Cleanup worker that purges stale guest carts older than 7 days.
 */
export async function cleanupExpiredGuestSessionsWorker(): Promise<{
  cleanedCartsCount: number;
}> {
  const sevenDaysAgo = admin.firestore.Timestamp.fromMillis(
    Date.now() - 7 * 24 * 60 * 60 * 1000
  );

  let cleanedCartsCount = 0;

  try {
    // Oldest-stale-first (single-field range + same-field orderBy needs no
    // composite). Window raised to the 500-write batch ceiling so a large
    // backlog drains instead of re-cleaning the same head each tick.
    const staleCartsSnap = await db
      .collection("carts")
      .where("updatedAt", "<", sevenDaysAgo)
      .orderBy("updatedAt", "asc")
      .limit(500)
      .get();

    if (!staleCartsSnap.empty) {
      const batch = db.batch();
      staleCartsSnap.docs.forEach((doc: any) => {
        // Only purge guest / anonymous cart records
        if (doc.id.startsWith("guest_") || doc.id.startsWith("anon_")) {
          batch.delete(doc.ref);
          cleanedCartsCount++;
        }
      });
      await batch.commit();
    }
  } catch (err) {
    console.warn("[Auth Cleanup Worker] Error cleaning expired guest sessions:", (err as any)?.message || err);
  }

  return { cleanedCartsCount };
}

/**
 * Deletes a document and everything beneath it. Production uses the Admin
 * SDK's recursive delete; the shim fallback removes subcollection documents
 * first, then the document itself.
 */
async function purgeDocumentTree(ref: any): Promise<void> {
  if (typeof (db as any).recursiveDelete === "function") {
    await (db as any).recursiveDelete(ref);
    return;
  }
  if (typeof ref.listCollections === "function") {
    for (const collection of await ref.listCollections()) {
      const snap = await collection.get();
      const batch = db.batch();
      for (const doc of snap.docs || []) batch.delete(doc.ref);
      await batch.commit();
    }
  }
  await ref.delete();
}

/**
 * Purges every subcollection under a document that itself is retained (the
 * sanitized `users/{uid}` profile). Guarded per collection so one failure does
 * not abort the rest.
 */
async function purgeSubcollections(parentRef: any, label: string): Promise<boolean> {
  if (typeof parentRef.listCollections !== "function") return true;
  let collections: any[] = [];
  try {
    collections = await parentRef.listCollections();
  } catch (err: any) {
    console.warn(`[Auth Cleanup] cannot list subcollections of ${label}:`, err?.message || err);
    return false;
  }
  let ok = true;
  for (const collection of collections) {
    try {
      if (typeof (db as any).recursiveDelete === "function") {
        await (db as any).recursiveDelete(collection);
      } else {
        const snap = await collection.get();
        const batch = db.batch();
        for (const doc of snap.docs || []) batch.delete(doc.ref);
        await batch.commit();
      }
    } catch (err: any) {
      ok = false;
      console.warn(
        `[Auth Cleanup] cannot delete subcollection ${collection?.path || "(unknown)"} of ${label}:`,
        err?.message || err
      );
    }
  }
  return ok;
}

/** Removes the device-token identity docs bound to a deleted account. */
async function deleteDeviceTokensForUser(uid: string): Promise<boolean> {
  try {
    const snap = await db.collection("device_tokens").where("userId", "==", uid).get();
    let ok = true;
    for (const doc of snap.docs || []) {
      try {
        await doc.ref.delete();
      } catch (err: any) {
        ok = false;
        // I1 (session 20261129): `device_tokens` uses the raw FCM token as its
        // document id, so `doc.id` here was a live push credential written into
        // the logs. Never log the id, the token or any prefix of it.
        console.warn(
          `[Auth Cleanup] cannot delete one device token for ${uid}:`,
          err?.message || err
        );
      }
    }
    return ok;
  } catch (err: any) {
    console.warn(`[Auth Cleanup] device token lookup failed for ${uid}:`, err?.message || err);
    return false;
  }
}

/**
 * Cleans up user-related state upon user account deletion. Wired as the
 * `functionsV1.auth.user().onDelete` trigger in index.ts (post-deletion) —
 * previously dead code that never ran.
 *
 * SEC-02: erasure now covers the customer profile and its subcollections,
 * the retained user profile's subcollections, and the account's device tokens.
 * SEC-11 (owner decision 2026-11-25 #2): the retained business record is
 * ANONYMISED, not deleted — the orders keep their amounts, dates and items for
 * tax, while the name, phone, address and free-text notes are removed, together
 * with the copies on delivery quotes, support tickets and chat messages. The
 * scrub is idempotent and audited (`accountAnonymisation.ts`); it runs LAST so
 * a failure there cannot stop the profile erasure that precedes it.
 */
export async function onUserDeletedCleanup(uid: string): Promise<boolean> {
  if (!uid) return false;

  let ok = true;

  // Belt-and-braces: deletion destroys Auth tokens, but revoke anyway in
  // case this ever runs pre-deletion.
  try {
    const { auth } = await import("../../core/firebase");
    await auth.revokeRefreshTokens(uid);
  } catch {
    // User already gone — the point of this trigger.
  }

  try {
    const batch = db.batch();

    // 1. Delete active cart
    const cartRef = db.collection("carts").doc(uid);
    batch.delete(cartRef);

    // 2. Delete the admins-registry doc — otherwise requireRole()'s fallback
    // keeps treating the deleted account as staff if the UID is ever reused.
    batch.delete(db.collection("admins").doc(uid));

    // 3. Mark user document deleted AND strip PII (phone/email/name/
    // addresses/fcmTokens). Order history keeps customerId for accounting; the
    // person must not remain identifiable in the profile doc.
    const userRef = db.collection("users").doc(uid);
    batch.set(
      userRef,
      {
        active: false,
        isDeleted: true,
        phone: admin.firestore.FieldValue.delete(),
        email: admin.firestore.FieldValue.delete(),
        name: "Deleted User",
        addresses: [],
        fcmTokens: admin.firestore.FieldValue.delete(),
        role: "customer",
        branchIds: [],
        cityIds: [],
        deletedAt: admin.firestore.FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    await batch.commit();
  } catch (err: any) {
    ok = false;
    console.warn(`[Auth Cleanup] Error cleaning up deleted user ${uid}:`, (err as any)?.message || err);
  }

  // 4. Device tokens: stop push delivery to the deleted account.
  if (!(await deleteDeviceTokensForUser(uid))) ok = false;

  // 5. Customer profile + its PII (addresses live in subcollections too).
  try {
    await purgeDocumentTree(db.collection("customers").doc(uid));
  } catch (err: any) {
    ok = false;
    console.warn(
      `[Auth Cleanup] Error deleting customer profile ${uid}:`,
      (err as any)?.message || err
    );
  }

  // 6. The retained user profile keeps its subcollections nowhere — purge
  // addresses/notifications while keeping the sanitized parent doc.
  if (!(await purgeSubcollections(db.collection("users").doc(uid), `users/${uid}`))) {
    ok = false;
  }

  // 7. SEC-11: anonymise the personal data on the records we KEEP. Orders,
  // delivery quotes, support tickets and chat messages are retained for
  // tax/accounting/support history, but the person must not remain
  // identifiable on them. Idempotent (a scrubbed doc is skipped) and audited.
  // The support-ticket PHOTOGRAPHS are deleted from Cloud Storage as part of
  // the same run (accountAnonymisation.ts -> evidenceStorage.ts): a download
  // URL is a permanent public bearer credential, so redacting the ticket while
  // leaving the object would leave the customer's photo fetchable forever.
  // An incomplete run is reported, never silently swallowed, because the Auth
  // account is already gone and this is the only remaining copy.
  try {
    const anonymised = await anonymiseAndAuditDeletedUser(uid);
    if (anonymised.failed > 0 || anonymised.remaining > 0) ok = false;
  } catch (err: any) {
    ok = false;
    console.warn(
      `[Auth Cleanup] Error anonymising retained records for ${uid}:`,
      (err as any)?.message || err
    );
  }

  return ok;
}

export const EVIDENCE_RETRY_BATCH_LIMIT = 50;
export const EVIDENCE_RETRY_MAX_ATTEMPTS = 5;

export interface EvidenceRetryStats {
  scanned: number;
  erased: number;
  retried: number;
  exhausted: number;
  skipped: number;
  failed: number;
}

export interface RetryPendingEvidenceErasuresOptions {
  /** Max pending ledger rows to process in one scheduled tick (default 50). */
  limit?: number;
  /** Max retry attempts before surfacing a high-severity ops snapshot (default 5). */
  maxAttempts?: number;
  /** Optional bucket override passed to deleteEvidenceForUser (tests). */
  bucketName?: string | null;
}

function nonNegativeInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : 0;
}

function evidenceSnapshotId(uid: string): string {
  return `evidence_erasure_exhausted_${uid}`;
}

async function emitEvidenceExhaustedSnapshot(args: {
  uid: string;
  attempts: number;
  maxAttempts: number;
  reason: string;
  bucket: string | null;
  errorCode?: string;
}): Promise<string> {
  const snapshotId = evidenceSnapshotId(args.uid);
  await captureErrorSnapshot(
    {
      source: "auth",
      severity: "high",
      customerId: args.uid,
      message: `Support evidence Storage erasure exhausted after ${args.attempts} retry attempts (${args.reason})`,
      context: {
        bucket: args.bucket,
        reason: args.reason,
        errorCode: args.errorCode ?? null,
        attempts: args.attempts,
        maxAttempts: args.maxAttempts,
      },
    },
    { snapshotId }
  ).catch((err) => {
    console.warn(
      `[Evidence Erasure Retry] captureErrorSnapshot failed for ${args.uid}:`,
      (err as any)?.message || err
    );
  });
  return snapshotId;
}

async function commitEvidenceRetryDecision(
  docRef: any,
  decide: (fresh: Record<string, any>) => {
    action: "erased" | "retried" | "exhausted" | "skipped";
    attempts?: number;
    alreadyAlerted?: boolean;
    patch?: Record<string, any>;
  }
): Promise<{
  action: "erased" | "retried" | "exhausted" | "skipped";
  attempts?: number;
  alreadyAlerted?: boolean;
}> {
  if (typeof (db as any).runTransaction === "function") {
    return await (db as any).runTransaction(async (tx: any) => {
      const snap = await tx.get(docRef);
      if (!snap || !snap.exists) return { action: "skipped" as const };
      const fresh = (typeof snap.data === "function" ? snap.data() : null) || {};
      const decision = decide(fresh);
      if (decision.patch) {
        tx.set(docRef, decision.patch, { merge: true });
      }
      return {
        action: decision.action,
        attempts: decision.attempts,
        alreadyAlerted: decision.alreadyAlerted,
      };
    });
  }
  const snap = await docRef.get();
  if (!snap || !snap.exists) return { action: "skipped" as const };
  const fresh = (typeof snap.data === "function" ? snap.data() : null) || {};
  const decision = decide(fresh);
  if (decision.patch) {
    await docRef.set(decision.patch, { merge: true });
  }
  return {
    action: decision.action,
    attempts: decision.attempts,
    alreadyAlerted: decision.alreadyAlerted,
  };
}

function buildSuccessPatch(
  fresh: Record<string, any>,
  result: EvidenceErasureResult
): Record<string, any> {
  const prevAttempts = nonNegativeInt(fresh.evidenceRetryAttempts);
  const prevFiles = nonNegativeInt(fresh.evidenceFiles);
  const prevFailed = nonNegativeInt(fresh.failed);
  const prevRemaining = nonNegativeInt(fresh.remaining);
  const nextFailed = prevFailed > 0 ? prevFailed - 1 : 0;
  const nextComplete = nextFailed === 0 && prevRemaining === 0;
  const serverTs = admin.firestore.FieldValue.serverTimestamp();
  return {
    evidenceRetryPending: false,
    evidenceRetryExhausted: false,
    evidenceErased: true,
    evidenceFailure: null,
    evidenceRetryLastErrorCode: null,
    evidenceFiles: prevFiles + result.filesDeleted,
    evidenceRetryAttempts: prevAttempts + 1,
    evidenceRetrySucceededAt: serverTs,
    evidenceLastRetryAt: serverTs,
    lastRunAt: serverTs,
    failed: nextFailed,
    complete: nextComplete,
    ...(nextComplete ? { completedAt: serverTs } : {}),
  };
}

/**
 * Scheduled retry worker for `account_pii_anonymisation` documents left with
 * `evidenceRetryPending == true` after a transient Cloud Storage failure.
 *
 * Bounded to `limit` rows per tick, ordered oldest-first by `lastRunAt` so a
 * large failure backlog rotates fairly. After `maxAttempts` failures (or a
 * non-retryable refusal such as `invalid_uid`), it stops retrying, records a
 * single high-severity error snapshot via `captureErrorSnapshot`, and keeps
 * `evidenceErased: false` (fail closed).
 */
export async function retryPendingEvidenceErasuresWorker(
  options: RetryPendingEvidenceErasuresOptions = {}
): Promise<EvidenceRetryStats> {
  const stats: EvidenceRetryStats = {
    scanned: 0,
    erased: 0,
    retried: 0,
    exhausted: 0,
    skipped: 0,
    failed: 0,
  };

  const limit = Math.max(
    1,
    Math.min(500, Math.floor(options.limit ?? EVIDENCE_RETRY_BATCH_LIMIT))
  );
  const maxAttempts = Math.max(
    1,
    Math.floor(options.maxAttempts ?? EVIDENCE_RETRY_MAX_ATTEMPTS)
  );
  const storageDeps =
    "bucketName" in options ? { bucketName: options.bucketName } : {};

  let docs: any[] = [];
  try {
    let query: any = db
      .collection(ANONYMISATION_LEDGER)
      .where("evidenceRetryPending", "==", true);
    if (typeof query?.orderBy === "function") {
      query = query.orderBy("lastRunAt", "asc");
    }
    if (typeof query?.limit === "function") {
      query = query.limit(limit);
    }
    const snap = await query.get();
    docs = Array.isArray(snap?.docs) ? snap.docs : [];
  } catch (err: any) {
    console.warn(
      "[Evidence Erasure Retry] Query failed:",
      err?.message || err
    );
    stats.failed += 1;
    return stats;
  }

  stats.scanned = docs.length;

  for (const doc of docs) {
    const initialData = typeof doc.data === "function" ? doc.data() : null;
    if (!initialData || initialData.evidenceRetryPending !== true) {
      stats.skipped += 1;
      continue;
    }

    const uid =
      typeof initialData.uid === "string" && initialData.uid.trim()
        ? initialData.uid.trim()
        : String(doc.id);

    try {
      // Defensive guard: an already-erased or already-exhausted row must never
      // re-invoke Storage or emit a duplicate snapshot.
      if (initialData.evidenceErased === true || initialData.evidenceRetryExhausted === true) {
        await commitEvidenceRetryDecision(doc.ref, (fresh) => {
          if (fresh.evidenceRetryPending !== true) return { action: "skipped" };
          return {
            action: "skipped",
            patch: {
              evidenceRetryPending: false,
              ...(fresh.evidenceErased === true ? { evidenceFailure: null } : {}),
            },
          };
        });
        stats.skipped += 1;
        continue;
      }

      const initialAttempts = nonNegativeInt(initialData.evidenceRetryAttempts);
      if (initialAttempts >= maxAttempts) {
        const snapshotId = evidenceSnapshotId(uid);
        const outcome = await commitEvidenceRetryDecision(doc.ref, (fresh) => {
          if (
            fresh.evidenceRetryPending !== true ||
            fresh.evidenceErased === true ||
            fresh.evidenceRetryExhausted === true
          ) {
            return { action: "skipped" };
          }
          const attempts = nonNegativeInt(fresh.evidenceRetryAttempts);
          if (attempts < maxAttempts) return { action: "skipped" };
          const serverTs = admin.firestore.FieldValue.serverTimestamp();
          return {
            action: "exhausted",
            attempts,
            alreadyAlerted: Boolean(fresh.evidenceRetrySnapshotId),
            patch: {
              evidenceRetryPending: false,
              evidenceRetryExhausted: true,
              evidenceErased: false,
              complete: false,
              evidenceRetrySnapshotId: snapshotId,
              evidenceRetryExhaustedAt: serverTs,
              lastRunAt: serverTs,
            },
          };
        });
        if (outcome.action === "exhausted") {
          if (!outcome.alreadyAlerted) {
            await emitEvidenceExhaustedSnapshot({
              uid,
              attempts: outcome.attempts ?? initialAttempts,
              maxAttempts,
              reason:
                typeof initialData.evidenceFailure === "string" && initialData.evidenceFailure
                  ? initialData.evidenceFailure
                  : "exhausted",
              bucket: null,
              errorCode:
                typeof initialData.evidenceRetryLastErrorCode === "string"
                  ? initialData.evidenceRetryLastErrorCode
                  : undefined,
            });
          }
          stats.exhausted += 1;
        } else {
          stats.skipped += 1;
        }
        continue;
      }

      let result: EvidenceErasureResult;
      try {
        result = await deleteEvidenceForUser(uid, storageDeps);
      } catch (err: any) {
        result = {
          ok: false,
          retryable: true,
          reason: "failed",
          bucket: null,
          prefix: `support-evidence/${uid}/`,
          filesDeleted: 0,
          errorCode:
            typeof err?.code === "number" || typeof err?.code === "string"
              ? String(err.code)
              : "unexpected",
        };
      }

      if (result.ok) {
        const outcome = await commitEvidenceRetryDecision(doc.ref, (fresh) => {
          if (fresh.evidenceRetryPending !== true || fresh.evidenceRetryExhausted === true) {
            return { action: "skipped" };
          }
          if (fresh.evidenceErased === true) {
            return {
              action: "skipped",
              patch: { evidenceRetryPending: false, evidenceFailure: null },
            };
          }
          return {
            action: "erased",
            patch: buildSuccessPatch(fresh, result),
          };
        });
        if (outcome.action === "erased") stats.erased += 1;
        else stats.skipped += 1;
        continue;
      }

      const snapshotId = evidenceSnapshotId(uid);
      const outcome = await commitEvidenceRetryDecision(doc.ref, (fresh) => {
        if (
          fresh.evidenceRetryPending !== true ||
          fresh.evidenceErased === true ||
          fresh.evidenceRetryExhausted === true
        ) {
          return { action: "skipped" };
        }
        const nextAttempts = nonNegativeInt(fresh.evidenceRetryAttempts) + 1;
        const exhausted = !result.retryable || nextAttempts >= maxAttempts;
        const serverTs = admin.firestore.FieldValue.serverTimestamp();
        if (!exhausted) {
          return {
            action: "retried",
            attempts: nextAttempts,
            patch: {
              evidenceRetryPending: true,
              evidenceErased: false,
              complete: false,
              evidenceFailure: result.reason,
              evidenceRetryAttempts: nextAttempts,
              evidenceRetryLastErrorCode: result.errorCode ?? null,
              evidenceLastRetryAt: serverTs,
              lastRunAt: serverTs,
            },
          };
        }
        return {
          action: "exhausted",
          attempts: nextAttempts,
          alreadyAlerted: Boolean(fresh.evidenceRetrySnapshotId),
          patch: {
            evidenceRetryPending: false,
            evidenceRetryExhausted: true,
            evidenceErased: false,
            complete: false,
            evidenceFailure: result.reason,
            evidenceRetryAttempts: nextAttempts,
            evidenceRetryLastErrorCode: result.errorCode ?? null,
            evidenceRetrySnapshotId: snapshotId,
            evidenceRetryExhaustedAt: serverTs,
            evidenceLastRetryAt: serverTs,
            lastRunAt: serverTs,
          },
        };
      });

      if (outcome.action === "retried") {
        stats.retried += 1;
      } else if (outcome.action === "exhausted") {
        if (!outcome.alreadyAlerted) {
          await emitEvidenceExhaustedSnapshot({
            uid,
            attempts: outcome.attempts ?? initialAttempts + 1,
            maxAttempts,
            reason: result.reason,
            bucket: result.bucket,
            errorCode: result.errorCode,
          });
        }
        stats.exhausted += 1;
      } else {
        stats.skipped += 1;
      }
    } catch (err: any) {
      stats.failed += 1;
      console.warn(
        `[Evidence Erasure Retry] Failed processing ledger doc ${uid}:`,
        err?.message || err
      );
    }
  }

  return stats;
}
