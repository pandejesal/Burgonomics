import { FieldValue } from "firebase-admin/firestore";
import { db, messaging } from "../../core/firebase";
import { isValidFirebaseTokenDocId, isValidFirestoreDocId } from "../../core/docIds";

/**
 * Detaches a device token on logout (Loop 37/120).
 *
 * The client-side unlink this replaces wrote device_tokens directly, which
 * rules ALWAYS deny (server-owned collection) — so logged-out devices kept
 * their token identity and any fan-out list membership. This endpoint runs
 * the same detach via Admin SDK while the caller is still authenticated
 * (clients must call it BEFORE signing out):
 *   1. delete device_tokens/{token} (kills the token identity + any
 *      ownership binding a future user would inherit), and
 *   2. arrayRemove the token from every users doc still listing it
 *      (bounded fan-out cleanup, 20 docs max).
 * Unknown tokens succeed silently (idempotent logout path — a missing doc
 * is already the desired end state).
 *
 * Loop120 ownership hardening (fresh-team DS-review resolved):
 *   - AUTHENTICITY: the stored doc owner (userId) must equal the
 *     authenticated caller uid for the delete AND the holders fan-out
 *     scrub. The read-check-delete runs in ONE transaction so a concurrent
 *     re registration cannot race a stale ownership decision past the gate
 *     (TOCTOU). If the transaction observes a foreign/unowned doc, nothing
 *     is deleted and the holders scan never runs.
 *   - ORACLE-FREE non-owner response: every path the caller cannot prove
 *     ownership of answers the SAME body { success: true,
 *     removedFromUsers: 0 }. In particular the caller's own profile scrub
 *     on unknown-token paths is deliberately NOT counted, so the count can
 *     never distinguish "token unknown" from "token registered to someone
 *     else". (GLM verify note: the unknown/ownerless self-scrub write vs
 *     the foreign zero-write path remains a mandated low-signal LATENCY
 *     asymmetry - accepted in the ratified contract; no body-level oracle
 *     exists.)
 *   - UNKNOWN token: the identity cannot be proven, so the holders query is
 *     skipped entirely — no other user's list may be purged on the strength
 *     of an unowned string. The caller's own profile IS still scrubbed
 *     (self-service logout), it is just not surfaced in the count.
 *   - Legacy ownerless docs (no userId) are fail-closed BY DEFAULT: no
 *     caller can destroy them; a distinct warning makes the backlog visible
 *     without echoing the token (store-only prefix, no full-token logging).
 *     REMEDIATION (bricked-token fix): an ownerless row is deleted for the
 *     exact token ONLY when the caller's own users/{uid}.fcmTokens fan-out
 *     list already names that token AND the caller is authenticated. That
 *     proves the caller was one of the accounts this token actually served;
 *     an arbitrary caller cannot claim it (register still refuses ownerless
 *     rows, and no ownership is ever written here). The response stays the
 *     constant non-owner body so the path remains oracle-free.
 *   - LOG PRIVACY (PRIVACY lane): no warning in this module may carry a uid,
 *     a `users/<uid>` doc path or a token prefix — a foreign (or the caller's
 *     own) account identifier belongs in that account's record, not in a
 *     durable process log. Warnings report the failure CODE and, where it
 *     exists, a holder count. This supersedes the earlier lane-level note that
 *     treated holder logging as "ratified": a lane boundary is not a security
 *     decision.
 *   - REBIND RACE (close-out): the delete and the holders scrub are two
 *     transactions. The scrub transaction re-reads device_tokens/{token}
 *     first: a token that was re-registered between the delete and the scrub
 *     makes the scrub a no-op (warn), so a new owner's fresh list membership
 *     can never be arrayRemove'd by the previous owner's logout. No claim is
 *     made that writes outside these two transactions are protected.
 *   - Holder scrub failures remain best-effort (logout must never fail):
 *     a holders-query failure or transaction failure after the delete is
 *     warn-logged and the call still answers the constant body. Holder docs
 *     returned by the array-contains query exist by construction, so
 *     concurrent deletion retries the transaction rather than failing it.
 */
const HOLDERS_PAGE_LIMIT = 20;

/**
 * Topics this server publishes to. A device's ledger row records the set it
 * subscribed to (`/notifications/subscribe`), because FCM has no reverse
 * lookup: without that record a logout can only guess. Anything outside this
 * vocabulary is ignored (never forwarded to the FCM API).
 */
const TRACKED_TOPIC_RE =
  /^(branch_[A-Za-z0-9_-]+_(orders|tickets)|regional_managers|superadmins|tickets_escalated)$/;

function trackedTopicsOf(data: Record<string, unknown> | undefined): string[] {
  const raw = data?.topics;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (topic): topic is string => typeof topic === "string" && TRACKED_TOPIC_RE.test(topic),
  );
}

export async function unregisterDeviceToken(params: {
  token: string;
  uid?: string;
  /**
   * Release the FCM topics recorded on this token's ledger row before the row
   * is destroyed (default true). Callers that already unsubscribed the same
   * set (staffChannelCleanup) pass false so the FCM API sees each topic once.
   */
  releaseTopics?: boolean;
}): Promise<{ success: boolean; removedFromUsers: number }> {
  const { token, uid } = params;
  if (!isValidFirebaseTokenDocId(token)) {
    throw Object.assign(
      new Error("unregisterDeviceToken: token is not a valid device-token document id"),
      { statusCode: 400, code: "UNREGISTER_INVALID_TOKEN" }
    );
  }
  if (uid !== undefined && !isValidFirestoreDocId(uid)) {
    throw Object.assign(
      new Error("unregisterDeviceToken: authenticated uid is not a valid document id"),
      { statusCode: 400, code: "UNREGISTER_INVALID_UID" }
    );
  }

  const tokenRef = db.collection("device_tokens").doc(token);

  /**
   * Topic membership recorded on the row being detached. FCM keeps
   * subscriptions on the token itself, so deleting the ledger row without
   * unsubscribing leaves a logged-out (or since-reassigned) phone receiving
   * that branch's KOT/ticket fan-out with no server-side handle left to
   * release it. Captured inside the gate transaction, under proven ownership.
   */
  let detachedTopics: string[] = [];
  const releaseDetachedTopics = async (): Promise<void> => {
    if (params.releaseTopics === false || detachedTopics.length === 0) return;
    const fcm: any = messaging as any;
    if (typeof fcm?.unsubscribeFromTopic !== "function") return;
    // Best effort: logout must never fail because a transport call did. A
    // survivor still re-subscribes on the next app launch under its own owner.
    await Promise.allSettled(
      detachedTopics.map((topic) => fcm.unsubscribeFromTopic(token, topic)),
    );
  };

  // Atomic ownership gate: compare stored owner != uid BEFORE the delete,
  // inside the same transaction that performs the delete. A token doc being
  // re-registered concurrently flips the in-transaction snapshot, not a
  // stale pre-read.
  type Gate = "deleted" | "unknown" | "foreign" | "ownerless" | "ownerless_remediated";
  const gate: Gate = await db.runTransaction(async (tx: FirebaseFirestore.Transaction) => {
    const snap = await tx.get(tokenRef);
    if (!snap.exists) return "unknown" as const;
    const owner = ((snap.data() ?? {}) as { userId?: unknown }).userId;
    if (typeof owner !== "string") {
      // Ownerless legacy row: bricked for every caller (register refuses it,
      // and unconditional unregister refusal left no way out). Safe
      // remediation: detach this EXACT token only when the caller's own
      // fan-out list already names it, proving this device actually served
      // the caller. No ownership is claimed or rewritten; a caller without
      // that history still gets the fail-closed branch.
      if (uid) {
        const callerSnap = await tx.get(db.collection("users").doc(uid));
        const callerData = (callerSnap.data() ?? {}) as { fcmTokens?: unknown };
        const listed =
          Array.isArray(callerData.fcmTokens) && callerData.fcmTokens.includes(token);
        if (listed) {
          detachedTopics = trackedTopicsOf(snap.data() ?? {});
          tx.delete(tokenRef);
          return "ownerless_remediated" as const;
        }
      }
      console.warn(`unregisterToken: token doc has no owner stored - fail-closed, no caller may detach it until it is re-registered`);
      return "ownerless" as const;
    }
    if (!uid || owner !== uid) return "foreign" as const;
    detachedTopics = trackedTopicsOf(snap.data() ?? {});
    tx.delete(tokenRef);
    return "deleted" as const;
  });

  // Bounded holders cleanup — ONLY under a transaction-confirmed ownership
  // (or the ownerless remediation above, whose caller was proven to be in the
  // fan-out history). An unowned string must never reach other users' lists.
  //
  // REBIND RACE (Loop120 close-out): the scrub used to run as unprotected
  // writes AFTER this transaction. A concurrent register that rebound the
  // token to a new account between the delete and the scrub had its fresh
  // users-list membership arrayRemove'd again. The scrub therefore runs in
  // ITS OWN transaction that FIRST re-reads device_tokens/{token}:
  //   - token doc exists again  -> a rebind won the race; skip the scrub
  //     wholesale (warning). Stale holders keep the token until an owner
  //     refresh prunes their list: registerDeviceToken only scans on its
  //     refreshed path, so a fresh claim does not clean them itself,
  //   - concurrent holder mutations -> Firestore retries the transaction
  //     instead of writing through a stale snapshot.
  // Nothing is claimed about writes outside these transactions: the delete
  // and the scrub are two commits, and the rebind-skip is what keeps the
  // window closed semantically (a rebind lands either before the re-read —
  // scrub skipped — or after the scrub commit — untouched by it).
  // Scrub failures stay best-effort: a transient holders-scan failure must
  // not 500 a logout AFTER the token identity was already destroyed.
  const scrubHolders = async (): Promise<number> => {
    // Scale only (never a holder identity): a failed scrub transaction leaves
    // this many lists unattempted, and "how much" is what ops needs to triage.
    let holdersScanned = 0;
    try {
      return await db.runTransaction(async (tx: FirebaseFirestore.Transaction) => {
        const rebind = await tx.get(tokenRef);
        if (rebind.exists) {
          console.warn(`unregisterToken: token re-registered during detach - holders scrub skipped, stale lists prune on the next owner refresh`);
          return 0;
        }
        const holders = await tx
          .get(
            db
              .collection("users")
              .where("fcmTokens", "array-contains", token)
              .limit(HOLDERS_PAGE_LIMIT),
          );
        holdersScanned = holders.size;
        if (holders.size >= HOLDERS_PAGE_LIMIT) {
          console.warn(`unregisterToken: holders fan-out hit the ${HOLDERS_PAGE_LIMIT}-doc cap - older profiles may retain the expired token until re-registration prunes them`);
        }
        for (const d of holders.docs) {
          tx.update(d.ref, {
            fcmTokens: FieldValue.arrayRemove(token),
            updatedAt: FieldValue.serverTimestamp(),
          });
        }
        return holders.size;
      });
    } catch (err: unknown) {
      const code = (err as { code?: string | number; message?: string })?.code ??
        (err as { message?: string })?.message ?? "unknown";
      const scope = holdersScanned > 0 ? ` over up to ${holdersScanned} holder list(s)` : "";
      console.warn(`unregisterToken: holders scrub failed after token delete (${String(code)})${scope} - logout continues`);
      return 0;
    }
  };

  if (gate === "deleted") {
    await releaseDetachedTopics();
    return { success: true, removedFromUsers: await scrubHolders() };
  }
  if (gate === "ownerless_remediated") {
    // The exact token was detached for a caller proven by its fan-out
    // history; keep the constant non-owner response (no oracle) but still
    // clean every holder list so the token is truly free to re-register.
    await releaseDetachedTopics();
    await scrubHolders();
    return { success: true, removedFromUsers: 0 };
  }

  // Non-owner paths: constant caller-visible response — no existence
  // oracle. The only permissive act is a self-service scrub of the
  // caller's OWN profile on paths where the token identity cannot be
  // proven (unknown token / legacy ownerless doc), deliberately excluded
  // from the returned count so ownership state stays indistinguishable.
  // The foreign-registered path mutates NOTHING (not even the caller's own
  // doc): the binding belongs to another live account and the registered
  // doc itself is the store of truth the owner re-claims at next register.
  if (uid && (gate === "unknown" || gate === "ownerless")) {
    try {
      await db
        .collection("users")
        .doc(uid)
        .update({
          fcmTokens: FieldValue.arrayRemove(token),
          updatedAt: FieldValue.serverTimestamp(),
        });
    } catch (err: unknown) {
      const code = (err as { code?: string | number; message?: string })?.code ??
        (err as { message?: string })?.message ?? "unknown";
      // PRIVACY: never echo the uid (a raw account identifier belongs in the
      // account's own record, not in a durable process log) and never a doc
      // path. The failure code is the diagnosable part; logout continues.
      console.warn(`unregisterToken: self-service scrub skipped for the caller (${String(code)}) - logout continues`);
    }
  }

  return { success: true, removedFromUsers: 0 };
}
