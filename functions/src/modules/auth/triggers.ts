import { db } from "../../core/firebase";
import { captureErrorSnapshot } from "../../core/errors";
import { FieldPath, FieldValue } from "firebase-admin/firestore";
import {
  ANONYMISATION_LEDGER,
  anonymiseAndAuditDeletedUser,
  persistErasureIdentifiers,
  readDeletedAccountContext,
  type AnonymisationIdentifiers,
} from "./accountAnonymisation";
import { deleteEvidenceForUser, type EvidenceErasureResult } from "./evidenceStorage";
import { releaseStaffNotificationChannels } from "../notifications/staffChannelCleanup";
import { authoritativeBranchScope } from "../notifications/topics";

const GUEST_CART_ID_PREFIXES = ["anon_", "guest_"] as const;
const GUEST_CART_BATCH_LIMIT = 500;
const GUEST_CART_PAGE_SIZE = 500;
const GUEST_CART_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function guestCartDocumentIdField(): any {
  return typeof (FieldPath as any)?.documentId === "function"
    ? (FieldPath as any).documentId()
    : "__name__";
}

function isStaleCart(data: any, cutoffMs: number): boolean {
  const updatedAt = data?.updatedAt;
  if (!updatedAt) return false;
  if (typeof updatedAt.toMillis === "function") return updatedAt.toMillis() < cutoffMs;
  if (updatedAt instanceof Date) return updatedAt.getTime() < cutoffMs;
  if (typeof updatedAt === "number") return updatedAt < cutoffMs;
  if (typeof updatedAt.seconds === "number") return updatedAt.seconds * 1000 < cutoffMs;
  return false;
}

/**
 * Cleanup worker that purges stale guest carts older than 7 days.
 *
 * Queries each guest/anon document-id range directly and pages through it
 * (keyset on document id), so long-lived non-guest carts can no longer fill
 * the read window and starve guest cleanup forever. `updatedAt` is checked
 * client-side: a `__name__` range plus an `updatedAt` range/orderBy in one
 * query would need a composite index Firestore cannot serve from the
 * automatic single-field indexes. Failures (query or batch commit) propagate
 * to the caller instead of being swallowed into a success-shaped count, and
 * the count is only produced after the batch actually commits.
 */
export async function cleanupExpiredGuestSessionsWorker(): Promise<{
  cleanedCartsCount: number;
}> {
  const cutoffMs = Date.now() - GUEST_CART_MAX_AGE_MS;
  const documentId = guestCartDocumentIdField();
  const staleRefs: any[] = [];

  for (const prefix of GUEST_CART_ID_PREFIXES) {
    if (staleRefs.length >= GUEST_CART_BATCH_LIMIT) break;

    let cursorDoc: any = undefined;
    let cursorId: string | undefined = undefined;
    for (;;) {
      if (staleRefs.length >= GUEST_CART_BATCH_LIMIT) break;

      let query: any = db
        .collection("carts")
        .where(documentId, ">=", prefix)
        .where(documentId, "<", `${prefix}\uf8ff`);
      if (typeof query?.orderBy === "function") query = query.orderBy(documentId);
      if (cursorDoc !== undefined && typeof query?.startAfter === "function") {
        query = query.startAfter(cursorDoc);
      }
      if (typeof query?.limit === "function") query = query.limit(GUEST_CART_PAGE_SIZE);

      const snap = await query.get();
      const docs: any[] = Array.isArray(snap?.docs) ? snap.docs : [];
      if (docs.length === 0) break;

      for (const doc of docs) {
        if (staleRefs.length >= GUEST_CART_BATCH_LIMIT) break;
        if (typeof doc?.id !== "string" || !doc.id.startsWith(prefix)) continue;
        const data = typeof doc.data === "function" ? doc.data() : undefined;
        if (isStaleCart(data, cutoffMs)) staleRefs.push(doc.ref);
      }

      const lastId = docs[docs.length - 1]?.id;
      if (docs.length < GUEST_CART_PAGE_SIZE) break;
      if (typeof lastId !== "string" || lastId === cursorId) break;
      if (typeof query?.startAfter !== "function") break;
      cursorId = lastId;
      cursorDoc = docs[docs.length - 1];
    }
  }

  if (staleRefs.length === 0) return { cleanedCartsCount: 0 };

  const batch = db.batch();
  for (const ref of staleRefs) batch.delete(ref);
  await batch.commit();
  return { cleanedCartsCount: staleRefs.length };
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

/**
 * Previous staff fan-out scope for a deleted account. FCM subscriptions live
 * on the device token, not on the Firestore row, so deleting the account must
 * unsubscribe the topics its old role could have held. Read the authority
 * before the cleanup batch removes admins/{uid} / resets users/{uid}.
 */
async function previousDeletedStaffScope(uid: string) {
  try {
    const [adminSnap, userSnap] = await Promise.all([
      db.collection("admins").doc(uid).get(),
      db.collection("users").doc(uid).get(),
    ]);
    const data = adminSnap.exists ? adminSnap.data() || {} : userSnap.exists ? userSnap.data() || {} : {};
    const role = typeof data.role === "string" ? data.role : undefined;
    if (!role || role === "customer") return null;
    const branchIds = authoritativeBranchScope(data);
    return {
      role,
      branchIds,
      isBrandAdmin: data.isBrandAdmin === true || role === "brand_owner" || role === "developer",
    };
  } catch {
    return null;
  }
}

/**
 * The staff scope a PREVIOUS run recorded on the erasure ledger before it tore
 * the authority docs down. A retry (the erasure sweep re-runs this cleanup)
 * cannot read admins/users any more, so without this the release would be
 * silently skipped and the token rows deleted - leaving a deleted operator's
 * phone subscribed to branch KOT/ticket topics with no handle left.
 */
async function pendingDeletedStaffScope(uid: string) {
  try {
    const snap = await db.collection(ANONYMISATION_LEDGER).doc(uid).get();
    const stored = snap.exists ? (snap.data() || {}).pendingTopicReleaseScope : undefined;
    if (!stored || typeof stored !== "object") return null;
    const role = typeof (stored as any).role === "string" ? (stored as any).role : undefined;
    if (!role) return null;
    return {
      role,
      branchIds: Array.isArray((stored as any).branchIds)
        ? ((stored as any).branchIds as unknown[]).filter(
            (value): value is string => typeof value === "string" && value.length > 0,
          )
        : [],
      isBrandAdmin: (stored as any).isBrandAdmin === true,
    };
  } catch {
    return null;
  }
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
export async function onUserDeletedCleanup(
  uid: string,
  authIdentity?: AnonymisationIdentifiers
): Promise<boolean> {
  if (!uid) return false;

  // Capture the identity copies BEFORE the batch below sanitises users/{uid}.
  // F1 (W22-R5): the Auth record's identity is passed in by the onDelete
  // trigger; users/{uid}.email/phone are client-writable display data and are
  // never read as identity. As presence of the argument means the onDelete
  // trigger AUTHORITATIVELY checked the Auth identity, an object with empty
  // email/phone (`{ email: null, phone: null }`) means "checked, no trusted
  // identifiers exist" — distinct from an absent argument (retry/sweep, where
  // the Auth user is already gone) which must recover copies from the ledger
  // or fail closed.
  const identityAuthoritative = authIdentity !== undefined;
  const account = await readDeletedAccountContext(uid, authIdentity ?? {});
  // A retried run often has no PII left on the profile: prefer what an earlier
  // run persisted on the ledger before it sanitised the profile.
  const identifiers = account.identifiers.email || account.identifiers.phone
    ? account.identifiers
    : account.ledgerIdentifiers;
  const resumeCompletedErasure = account.isDeleted && account.previouslyComplete;
  const identityChecked = identityAuthoritative || account.identityChecked === true;
  const hasIdentifierCopies = !!(
    (typeof identifiers.email === "string" && identifiers.email.trim()) ||
    (typeof identifiers.phone === "string" && identifiers.phone.trim())
  );
  const identityKnown = hasIdentifierCopies || identityChecked;

  // Persist FIRST: if this write fails, the profile must keep its PII so a
  // retry can recapture the copies needed to find phone/email-only rows. For
  // an authoritatively checked-empty identity this still persists the marker
  // that lets a retry/sweep know it was checked (not unavailable).
  const persisted = identityKnown
    ? await persistErasureIdentifiers(uid, identifiers, { identityChecked })
    : true;
  let ok = true;
  if (!persisted) ok = false;
  const previousStaffScope = await previousDeletedStaffScope(uid);
  // Persist the scope BEFORE the batch below destroys the authority docs.
  // A retry re-runs after a failed unsubscribe, and by then admins/{uid} and
  // users.role are gone - without this record the release is skipped, the
  // token rows are deleted, and the phone keeps live branch subscriptions
  // with nothing left that can release them.
  if (previousStaffScope) {
    try {
      await db
        .collection(ANONYMISATION_LEDGER)
        .doc(uid)
        .set(
          {
            pendingTopicReleaseScope: previousStaffScope,
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true },
        );
    } catch (err: any) {
      console.warn(
        `[Auth Cleanup] could not persist the staff topic scope for ${uid} (a retry may not release topics):`,
        err?.message || err,
      );
    }
  }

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
    // addresses/fcmTokens). If the identity copies could NOT be read, keep
    // this document for the retry (same when the ledger persist failed):
    // stripping it would permanently destroy the only way to find phone/email-
    // only coin and audit rows. The run reports incomplete instead. An
    // authoritatively checked-empty Auth identity is NOT "unavailable": the
    // profile can be sanitised immediately.
    if ((identityKnown && persisted) || resumeCompletedErasure) {
      const userRef = db.collection("users").doc(uid);
      batch.set(
        userRef,
        {
          active: false,
          isDeleted: true,
          phone: FieldValue.delete(),
          email: FieldValue.delete(),
          name: "Deleted User",
          // The modern customer profile writes THESE names (profileService
          // sends fullName/dateOfBirth/gender/photoUrl). Leaving them behind
          // kept the deleted person's identity forever while the erasure
          // ledger reported complete.
          fullName: FieldValue.delete(),
          displayName: FieldValue.delete(),
          dateOfBirth: FieldValue.delete(),
          gender: FieldValue.delete(),
          photoUrl: FieldValue.delete(),
          addresses: [],
          fcmTokens: FieldValue.delete(),
          role: "customer",
          branchIds: [],
          cityIds: [],
          deletedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    } else {
      ok = false;
      console.warn(`[Auth Cleanup] erasure deferred for ${uid}: identity copies unavailable; profile kept for retry`);
    }

    await batch.commit();
  } catch (err: any) {
    ok = false;
    console.warn(`[Auth Cleanup] Error cleaning up deleted user ${uid}:`, (err as any)?.message || err);
  }

  // 4. Device tokens: unsubscribe the old staff fan-out topics FIRST (FCM
  // subscriptions live on the token, not the Firestore row), then remove the
  // token identity rows. If an unsubscribe fails, keep the rows so a retry has
  // the only handle that can reach those subscriptions.
  //
  // The scope may come from this run's pre-batch read (normal) or, on a retry
  // after a failed release, from the ledger record written above - the
  // authority docs are already gone by then.
  let unsubscribeFailed = false;
  const staffScopeToRelease = previousStaffScope ?? (await pendingDeletedStaffScope(uid));
  if (staffScopeToRelease) {
    try {
      const release = await releaseStaffNotificationChannels({
        uid,
        previous: staffScopeToRelease,
        next: null,
      });
      if (release.status === "failed") {
        unsubscribeFailed = true;
        ok = false;
      } else {
        // The release is proven; drop the recovery record.
        try {
          await db
            .collection(ANONYMISATION_LEDGER)
            .doc(uid)
            .set({ pendingTopicReleaseScope: FieldValue.delete() }, { merge: true });
        } catch {
          /* the ledger is a recovery aid; never fail the cleanup over it */
        }
      }
    } catch {
      unsubscribeFailed = true;
      ok = false;
    }
  }
  if (!unsubscribeFailed && !(await deleteDeviceTokensForUser(uid))) ok = false;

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
  // delivery quotes, support tickets, chat messages, ratings, the coin ledger
  // and audit logs are retained for tax/accounting/support history, but the
  // person must not remain identifiable on them. Idempotent and audited.
  // The support-ticket PHOTOGRAPHS are deleted from Cloud Storage as part of
  // the same run (accountAnonymisation.ts -> evidenceStorage.ts): a download
  // URL is a permanent public bearer credential, so redacting the ticket while
  // leaving the object would leave the customer's photo fetchable forever.
  // An incomplete run is reported, never silently swallowed, because the Auth
  // account is already gone and this is the only remaining copy.
  try {
    const anonymised = await anonymiseAndAuditDeletedUser(uid, {
      identifiers,
      resumeCompletedErasure,
      // Only certify the identifier-dependent scopes empty when the ledger
      // marker actually landed (otherwise a sweep could not distinguish this
      // run from missing identity).
      identityChecked: identityKnown && persisted,
    });
    if (
      anonymised.failed > 0 ||
      anonymised.remaining > 0 ||
      anonymised.incompleteScopes.length > 0
    ) {
      ok = false;
    }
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

/**
 * Failures caused by DEPLOYMENT/configuration, not by the customer's data or a
 * transient transport error: no bucket could be resolved, the configured
 * bucket does not exist, or the runtime has no Storage client. An operator can
 * fix all three without touching the ledger, so they must never latch a
 * terminal "exhausted" state that no path re-arms.
 */
export const EVIDENCE_CONFIG_CLASS_REASONS = [
  "no_bucket",
  "bucket_missing",
  "storage_unavailable",
] as const;

/** Slow re-check cadence once the fast retry budget is spent on a config fault. */
export const EVIDENCE_CONFIG_RETRY_COOLDOWN_MS = 6 * 60 * 60 * 1000;

export function isEvidenceConfigClassReason(reason: unknown): boolean {
  return (
    typeof reason === "string" &&
    (EVIDENCE_CONFIG_CLASS_REASONS as readonly string[]).includes(reason)
  );
}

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
  /** Clock seam for the config-fault cooldown (tests). */
  now?: () => number;
}

function nonNegativeInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : 0;
}

function evidenceSnapshotId(uid: string): string {
  return `evidence_erasure_exhausted_${uid}`;
}

/**
 * Stable id for the "blocked on configuration, still retrying" alert. It is
 * deliberately distinct from the exhaustion snapshot: a config-blocked row is
 * NOT exhausted, and a later real exhaustion must still be able to alert.
 */
function evidenceConfigBlockedSnapshotId(uid: string): string {
  return `evidence_erasure_config_blocked_${uid}`;
}

/**
 * Canonical erasure identity is the ledger DOCUMENT ID.
 *
 * The ledger is written with `.doc(uid)`, so the id is the key Firestore itself
 * guarantees is unique. The `uid` FIELD is denormalised and mutable — a stale
 * or tampered value would aim the Storage prefix at
 * `support-evidence/<SOMEONE ELSE>/`, deleting another customer's photographs.
 * The field may therefore only CONFIRM the id; any disagreement fails closed.
 */
function ledgerUidDiverges(
  data: Record<string, any> | null | undefined,
  uid: string
): boolean {
  const field = data?.uid;
  if (field === undefined || field === null) return false;
  if (typeof field !== "string") return true;
  const trimmed = field.trim();
  return trimmed.length > 0 && trimmed !== uid;
}

/**
 * Fresh, transactional re-read of one ledger row (no write). The batch query is
 * a stale snapshot by the time a Storage deletion is authorised, so the erasure
 * decision must be taken on the state the row is in NOW.
 */
async function readLedgerRow(docRef: any): Promise<Record<string, any> | null> {
  const fromSnapshot = (snap: any): Record<string, any> | null =>
    !snap || !snap.exists
      ? null
      : ((typeof snap.data === "function" ? snap.data() : null) || {});

  if (typeof (db as any).runTransaction === "function") {
    return await (db as any).runTransaction(async (tx: any) =>
      fromSnapshot(await tx.get(docRef))
    );
  }
  return fromSnapshot(await docRef.get());
}

/**
 * Terminal exhaustion state — written ONLY after `captureErrorSnapshot`
 * resolved. Keeping the latch (and `evidenceRetryPending: false`) out of the
 * attempt transaction means a failed alert leaves the row in the retry query,
 * so the next tick re-alerts instead of the row going silent forever.
 *
 * Returns the committed action so the caller only counts `exhausted` when the
 * latch really landed.
 */
async function latchEvidenceExhaustion(
  docRef: any,
  uid: string,
  snapshotId: string
): Promise<"exhausted" | "skipped"> {
  const outcome = await commitEvidenceRetryDecision(docRef, (fresh) => {
    if (
      fresh.evidenceRetryPending !== true ||
      fresh.evidenceErased === true ||
      fresh.evidenceRetryExhausted === true ||
      ledgerUidDiverges(fresh, uid)
    ) {
      return { action: "skipped" };
    }
    if (fresh.evidenceRetrySnapshotId) {
      return { action: "skipped", alreadyAlerted: true };
    }
    const serverTs = FieldValue.serverTimestamp();
    return {
      action: "exhausted",
      attempts: nonNegativeInt(fresh.evidenceRetryAttempts),
      patch: {
        evidenceRetryPending: false,
        evidenceRetryExhausted: true,
        evidenceErased: false,
        complete: false,
        evidenceRetrySnapshotId: snapshotId,
        evidenceRetryExhaustedAt: serverTs,
        evidenceLastRetryAt: serverTs,
        lastRunAt: serverTs,
      },
    };
  });
  return outcome.action === "exhausted" ? "exhausted" : "skipped";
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
  // MUST propagate: `evidenceRetrySnapshotId` is only latched after this
  // resolves. Swallowing the failure here committed an exhaustion state whose
  // alert was never delivered, and the row left the retry query for good.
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
  );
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
  filesDeleted: number,
  options: { countAttempt?: boolean } = {}
): Record<string, any> {
  const prevAttempts = nonNegativeInt(fresh.evidenceRetryAttempts);
  const prevFiles = nonNegativeInt(fresh.evidenceFiles);
  const prevFailed = nonNegativeInt(fresh.failed);
  const prevRemaining = nonNegativeInt(fresh.remaining);
  const nextFailed = prevFailed > 0 ? prevFailed - 1 : 0;
  const nextComplete = nextFailed === 0 && prevRemaining === 0;
  const prevIncompleteScopes = Array.isArray(fresh.incompleteScopes)
    ? fresh.incompleteScopes.filter((s): s is string => typeof s === "string")
    : [];
  const prevCompletedScopes = Array.isArray(fresh.completedScopes)
    ? fresh.completedScopes.filter((s): s is string => typeof s === "string")
    : [];
  const serverTs = FieldValue.serverTimestamp();
  return {
    evidenceRetryPending: false,
    evidenceRetryExhausted: false,
    evidenceErased: true,
    evidenceFailure: null,
    evidenceRetryLastErrorCode: null,
    // A config fault no longer blocks anything once Storage answered.
    evidenceConfigBlocked: false,
    evidenceRetryNextAtMs: 0,
    evidenceConfigSnapshotId: FieldValue.delete(),
    evidenceFiles: prevFiles + nonNegativeInt(filesDeleted),
    ...(options.countAttempt === false ? {} : { evidenceRetryAttempts: prevAttempts + 1 }),
    evidenceRetrySucceededAt: serverTs,
    evidenceLastRetryAt: serverTs,
    lastRunAt: serverTs,
    failed: nextFailed,
    complete: nextComplete,
    ...(nextComplete
      ? {
          completedAt: serverTs,
          // Mirror the main erasure path: captured copies are only needed
          // while coverage is unproven, and `evidence` must leave the
          // incomplete list (and join the completed list) once proven.
          identifiers: FieldValue.delete(),
          identifiersCapturedAt: FieldValue.delete(),
          // Mirrors the main path: leaving `identityChecked` behind makes a
          // later cleanup retry treat the identity as "checked and empty".
          identityChecked: FieldValue.delete(),
          incompleteScopes: prevIncompleteScopes.filter((s) => s !== "evidence"),
          completedScopes: prevCompletedScopes.includes("evidence")
            ? prevCompletedScopes
            : [...prevCompletedScopes, "evidence"],
        }
      : {}),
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
 *
 * Two invariants this worker must never break:
 *  - The Storage prefix is `support-evidence/<ledger doc id>/`. The `uid` field
 *    may only confirm the id; a divergent field deletes nothing.
 *  - The alert is emitted BEFORE the exhaustion latch is written. The latch is
 *    what removes the row from the retry query, so latching first would turn a
 *    failed alert into a permanently silent erasure failure.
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
  const now = options.now ?? (() => Date.now());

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

    // SECURITY (wrong-user deletion): the Storage prefix comes from the ledger
    // DOCUMENT ID only. `.doc(uid)` makes the id canonical when the row is
    // written; the `uid` FIELD is denormalised and mutable, so a stale or
    // tampered value would erase `support-evidence/<SOMEONE ELSE>/`. Any
    // disagreement is refused outright: no deletion, no patch.
    const uid = String(doc.id);

    try {
      if (ledgerUidDiverges(initialData, uid)) {
        stats.skipped += 1;
        console.warn(
          `[Evidence Erasure Retry] ledger ${uid} carries a divergent uid field; refusing to erase any Storage prefix`
        );
        // Hand the row to the manual-reconciliation path and rotate it behind
        // newer work. Leaving `evidenceRetryPending` set kept it at the head of
        // the oldest-first window FOREVER, so a handful of divergent rows
        // starved every retry behind them while the scheduler reported success.
        try {
          await doc.ref.set(
            {
              evidenceRetryPending: false,
              requiresManualReconciliation: true,
              evidenceRetryLastErrorCode: "divergent_uid",
              lastRunAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
        } catch {
          // Best effort: the row stays pending and is retried on the next tick.
        }
        continue;
      }

      // The batch query is a snapshot. Deleting from Storage is authorised by
      // a fresh transactional read, and that read is re-checked for the same
      // uid divergence — a concurrent writer must not redirect the prefix.
      const current = await readLedgerRow(doc.ref);
      if (!current || current.evidenceRetryPending !== true) {
        stats.skipped += 1;
        continue;
      }
      if (ledgerUidDiverges(current, uid)) {
        stats.skipped += 1;
        console.warn(
          `[Evidence Erasure Retry] ledger ${uid} uid field diverged after the batch read; refusing to erase any Storage prefix`
        );
        continue;
      }

      // Defensive guard: an already-erased or already-exhausted row must never
      // re-invoke Storage or emit a duplicate snapshot. It must also leave a
      // TERMINAL state that explains itself: clearing only the retry flag used
      // to produce rows that said "erasure incomplete" yet could never be
      // picked up again. `failed`/`complete`/`completedAt` are recomputed with
      // the same accounting a successful run uses.
      if (current.evidenceErased === true || current.evidenceRetryExhausted === true) {
        await commitEvidenceRetryDecision(doc.ref, (fresh) => {
          if (fresh.evidenceRetryPending !== true || ledgerUidDiverges(fresh, uid)) {
            return { action: "skipped" };
          }
          if (fresh.evidenceErased === true) {
            // Nothing left to delete and the proof already exists: settle the
            // counters instead of leaving a contradictory row behind.
            return {
              action: "erased",
              patch: buildSuccessPatch(fresh, 0, { countAttempt: false }),
            };
          }
          // Exhausted without proof of erasure: fail closed, stay incomplete.
          return {
            action: "skipped",
            patch: {
              evidenceRetryPending: false,
              evidenceRetryExhausted: true,
              evidenceErased: false,
              complete: false,
              lastRunAt: FieldValue.serverTimestamp(),
            },
          };
        });
        stats.skipped += 1;
        continue;
      }

      const currentAttempts = nonNegativeInt(current.evidenceRetryAttempts);
      const configClassFailure = isEvidenceConfigClassReason(current.evidenceFailure);
      if (currentAttempts >= maxAttempts && !configClassFailure) {
        // Retry budget spent. The attempt is recorded FIRST and the terminal
        // latch only after the alert resolves, so a failed emit leaves the row
        // in the retry query instead of consuming the one snapshot that never
        // reached anyone.
        const preEmit = await commitEvidenceRetryDecision(doc.ref, (fresh) => {
          if (
            fresh.evidenceRetryPending !== true ||
            fresh.evidenceErased === true ||
            fresh.evidenceRetryExhausted === true ||
            ledgerUidDiverges(fresh, uid)
          ) {
            return { action: "skipped" };
          }
          const attempts = nonNegativeInt(fresh.evidenceRetryAttempts);
          if (attempts < maxAttempts) return { action: "skipped" };
          // Rows latched by an older build may still carry the query flag;
          // take them out without minting a duplicate alert.
          if (fresh.evidenceRetrySnapshotId) {
            return {
              action: "skipped",
              alreadyAlerted: true,
              patch: {
                evidenceRetryPending: false,
                lastRunAt: FieldValue.serverTimestamp(),
              },
            };
          }
          return {
            action: "exhausted",
            attempts,
            // Pending stays true: the alert has not landed yet.
            patch: { lastRunAt: FieldValue.serverTimestamp() },
          };
        });

        if (preEmit.action === "exhausted") {
          const snapshotId = evidenceSnapshotId(uid);
          try {
            await emitEvidenceExhaustedSnapshot({
              uid,
              attempts: preEmit.attempts ?? currentAttempts,
              maxAttempts,
              reason:
                typeof current.evidenceFailure === "string" && current.evidenceFailure
                  ? current.evidenceFailure
                  : "exhausted",
              bucket: null,
              errorCode:
                typeof current.evidenceRetryLastErrorCode === "string"
                  ? current.evidenceRetryLastErrorCode
                  : undefined,
            });
            const latched = await latchEvidenceExhaustion(doc.ref, uid, snapshotId);
            // The counter follows the COMMITTED latch, not the alert attempt:
            // a failed emit leaves the row retryable and must not be reported
            // as exhausted.
            if (latched === "exhausted") stats.exhausted += 1;
            else stats.skipped += 1;
          } catch (err: any) {
            // Row remains `evidenceRetryPending: true`; the next tick re-alerts.
            stats.skipped += 1;
            console.warn(
              `[Evidence Erasure Retry] exhaustion alert failed for ${uid}; row stays retryable:`,
              err?.message || err
            );
          }
        } else {
          stats.skipped += 1;
        }
        continue;
      }

      if (currentAttempts >= maxAttempts && configClassFailure) {
        // A configuration fault (no bucket / missing bucket / no Storage
        // client) is fixable by an operator, so it is NEVER latched terminal.
        // Keep the row in the retry query on a slow cadence, and keep the
        // stable alert visible while it is blocked.
        if (!current.evidenceConfigSnapshotId) {
          const snapshotId = evidenceConfigBlockedSnapshotId(uid);
          try {
            await captureErrorSnapshot(
              {
                source: "auth",
                severity: "high",
                customerId: uid,
                message: `Support evidence Storage erasure blocked by configuration (${current.evidenceFailure}); still retrying`,
                context: {
                  reason: current.evidenceFailure ?? null,
                  attempts: currentAttempts,
                  maxAttempts,
                  errorCode: current.evidenceRetryLastErrorCode ?? null,
                },
              },
              { snapshotId }
            );
            await doc.ref.set(
              { evidenceConfigSnapshotId: snapshotId },
              { merge: true }
            );
          } catch (err: any) {
            console.warn(
              `[Evidence Erasure Retry] config-blocked alert failed for ${uid}; will retry:`,
              err?.message || err
            );
          }
        }
        const nextAt =
          typeof current.evidenceRetryNextAtMs === "number"
            ? current.evidenceRetryNextAtMs
            : 0;
        if (nextAt > now()) {
          // Touch lastRunAt so a large blocked backlog rotates behind newer
          // rows instead of permanently occupying the oldest-first window.
          try {
            await doc.ref.set(
              { lastRunAt: FieldValue.serverTimestamp() },
              { merge: true }
            );
          } catch (err: any) {
            console.warn(
              `[Evidence Erasure Retry] could not rotate blocked row ${uid}:`,
              err?.message || err
            );
          }
          stats.skipped += 1;
          continue;
        }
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
          if (
            fresh.evidenceRetryPending !== true ||
            fresh.evidenceRetryExhausted === true ||
            ledgerUidDiverges(fresh, uid)
          ) {
            return { action: "skipped" };
          }
          if (fresh.evidenceErased === true) {
            return {
              action: "skipped",
              patch: buildSuccessPatch(fresh, 0, { countAttempt: false }),
            };
          }
          return {
            action: "erased",
            patch: buildSuccessPatch(fresh, result.filesDeleted),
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
          fresh.evidenceRetryExhausted === true ||
          ledgerUidDiverges(fresh, uid)
        ) {
          return { action: "skipped" };
        }
        const nextAttempts = nonNegativeInt(fresh.evidenceRetryAttempts) + 1;
        const configClass = isEvidenceConfigClassReason(result.reason);
        // A config fault never exhausts: after the fast budget it keeps
        // retrying on the cooldown below. Every other retryable reason still
        // has a finite budget.
        const exhausted = !result.retryable || (!configClass && nextAttempts >= maxAttempts);
        const serverTs = FieldValue.serverTimestamp();
        if (!exhausted) {
          const blocked = configClass && nextAttempts >= maxAttempts;
          return {
            action: "retried",
            attempts: nextAttempts,
            patch: {
              evidenceRetryPending: true,
              evidenceRetryExhausted: false,
              evidenceErased: false,
              complete: false,
              evidenceFailure: result.reason,
              evidenceRetryAttempts: nextAttempts,
              evidenceRetryLastErrorCode: result.errorCode ?? null,
              evidenceLastRetryAt: serverTs,
              lastRunAt: serverTs,
              ...(configClass
                ? {
                    evidenceConfigBlocked: true,
                    // 0 while the fast budget lasts; a cooldown once it is spent.
                    evidenceRetryNextAtMs: blocked
                      ? now() + EVIDENCE_CONFIG_RETRY_COOLDOWN_MS
                      : 0,
                  }
                : {}),
            },
          };
        }
        return {
          action: "exhausted",
          attempts: nextAttempts,
          // Record the spent attempt but stay PENDING and unlatched: the
          // terminal state is only written once the alert actually resolves.
          patch: {
            evidenceRetryPending: true,
            evidenceRetryExhausted: false,
            evidenceErased: false,
            complete: false,
            evidenceFailure: result.reason,
            evidenceRetryAttempts: nextAttempts,
            evidenceRetryLastErrorCode: result.errorCode ?? null,
            evidenceLastRetryAt: serverTs,
            lastRunAt: serverTs,
          },
        };
      });

      if (outcome.action === "retried") {
        stats.retried += 1;
      } else if (outcome.action === "exhausted") {
        try {
          await emitEvidenceExhaustedSnapshot({
            uid,
            attempts: outcome.attempts ?? currentAttempts + 1,
            maxAttempts,
            reason: result.reason,
            bucket: result.bucket,
            errorCode: result.errorCode,
          });
          const latched = await latchEvidenceExhaustion(doc.ref, uid, snapshotId);
          // Count only the COMMITTED latch: if the alert failed the row stays
          // retryable and the next tick re-alerts.
          if (latched === "exhausted") stats.exhausted += 1;
          else stats.skipped += 1;
        } catch (err: any) {
          // Nothing was persisted by the alert lane, so the row keeps
          // `evidenceRetryPending: true` and the next tick retries it.
          stats.skipped += 1;
          console.warn(
            `[Evidence Erasure Retry] exhaustion alert failed for ${uid}; row stays retryable:`,
            err?.message || err
          );
        }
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
