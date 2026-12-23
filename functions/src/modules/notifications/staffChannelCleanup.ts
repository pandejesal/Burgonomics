import { db, messaging } from "../../core/firebase";
import { topicsForStaffScope, type TopicCaller } from "./topics";
import { unregisterDeviceToken } from "./unregisterToken";

/**
 * Releases the FCM topics a suspended/demoted operator's devices still hold.
 *
 * A role change or suspension updates `admins/{uid}` + `users/{uid}` and the
 * custom claims, but FCM topic subscriptions live on the device token and are
 * NOT touched by any of those writes. Without this cleanup a demoted or
 * suspended operator keeps receiving branch KOT / ticket escalation pushes on
 * their phone until the app happens to unsubscribe.
 *
 * FCM has no "list topics for this token" API, so the candidate set is derived
 * from the topic vocabulary the server publishes to (`topicsForStaffScope`):
 * every topic the PREVIOUS scope could hold, minus every topic the NEXT scope
 * still justifies. The tokens are then detached through the existing
 * `unregisterDeviceToken` owner-gated path, so reactivation requires a fresh
 * registration and no foreign token list is ever touched.
 *
 * Best effort by contract: a failing unsubscribe/removal is counted and
 * returned, never thrown. Suspension stands even when a device cannot be
 * reached.
 */

export interface StaffScopeSnapshot {
  role?: string;
  branchIds?: string[];
  cityIds?: string[];
  isBrandAdmin?: boolean;
}

export interface StaffChannelCleanupResult {
  /** `skipped`: nothing to release or the query API is unavailable. */
  status: "succeeded" | "failed" | "skipped";
  matchedTokens: number;
  attemptedTokens: number;
  removedTokens: number;
  releasedTopics: string[];
  topicUnsubscribeFailures: number;
  tokenRemovalFailures: number;
  /** Failure codes/counts only - never a token or uid. */
  errors: string[];
  /** `true` when the bounded scan could not reach every token. */
  scanTruncated?: boolean;
}

/** Bounded like the chat cleanup: a pathological fan-out must not hang a suspension. */
const MAX_TOKENS_PER_CLEANUP = 100;
/** Total tokens one cleanup may page through; beyond this it reports truncation. */
const MAX_TOTAL_TOKENS_PER_CLEANUP = 1000;

export function emptyChannelCleanup(
  status: StaffChannelCleanupResult["status"]
): StaffChannelCleanupResult {
  return {
    status,
    matchedTokens: 0,
    attemptedTokens: 0,
    removedTokens: 0,
    releasedTopics: [],
    topicUnsubscribeFailures: 0,
    tokenRemovalFailures: 0,
    errors: [],
  };
}

/** Topics held by `previous` that `next` no longer justifies. */
export function staleStaffTopics(
  previous?: StaffScopeSnapshot | null,
  next?: StaffScopeSnapshot | null
): string[] {
  const held = new Set(topicsForStaffScope((previous ?? {}) as TopicCaller));
  for (const topic of topicsForStaffScope((next ?? {}) as TopicCaller)) {
    held.delete(topic);
  }
  return [...held];
}

function errorCode(err: unknown): string {
  const code = (err as { code?: string | number } | null)?.code;
  if (typeof code === "string" && code) return code;
  if (typeof code === "number") return String(code);
  const message = (err as { message?: string } | null)?.message;
  // Messages can echo a token; keep only a stable, non-identifying shape.
  return message ? "error" : "unknown";
}

export async function releaseStaffNotificationChannels(params: {
  uid: string;
  previous?: StaffScopeSnapshot | null;
  /** Omitted means the account loses all staff channels (suspension). */
  next?: StaffScopeSnapshot | null;
}): Promise<StaffChannelCleanupResult> {
  const uid = String(params.uid ?? "").trim();
  const releaseTopics = staleStaffTopics(params.previous, params.next);
  if (!uid || releaseTopics.length === 0) {
    return emptyChannelCleanup("skipped");
  }

  const result = emptyChannelCleanup("succeeded");
  result.releasedTopics = releaseTopics;

  try {
    const collection = db.collection("device_tokens") as any;
    if (typeof collection?.where !== "function") {
      // Test shims / very old deploy targets: no query surface to enumerate.
      result.status = "skipped";
      return result;
    }
    const unsubscribe =
      typeof (messaging as any)?.unsubscribeFromTopic === "function"
        ? (messaging as any).unsubscribeFromTopic.bind(messaging)
        : null;

    const processDoc = async (doc: any): Promise<void> => {
      const data = typeof doc?.data === "function" ? doc.data() : doc?.data;
      // The ledger's `token` FIELD is authoritative (broadcast.ts treats it
      // that way too). Preferring the document id unsubscribed a phantom
      // token on legacy rows whose id differs from the real FCM token.
      const token =
        typeof data?.token === "string" && data.token.trim()
          ? data.token.trim()
          : typeof doc?.id === "string"
            ? doc.id
            : "";
      if (!token) return;
      result.attemptedTokens += 1;
      // Server-tracked topic membership is the authoritative superset: a
      // brand/support token may have subscribed to an arbitrary branch topic
      // that the previous-scope diff cannot enumerate. Release both.
      const trackedRaw = (typeof doc?.data === "function" ? doc.data() : doc?.data)?.topics;
      const trackedTopics = Array.isArray(trackedRaw)
        ? trackedRaw.filter(
            (topic): topic is string =>
              typeof topic === "string" &&
              /^(branch_[A-Za-z0-9_-]+_(orders|tickets)|regional_managers|superadmins|tickets_escalated)$/.test(topic),
          )
        : [];
      const topicsToRelease = [...new Set([...releaseTopics, ...trackedTopics])];
      // The tracked set is a superset (a brand/support token can hold an
      // arbitrary branch topic the scope diff cannot enumerate), but the NEXT
      // scope still justifies some of it. Releasing those would silently stop
      // a subscription the operator keeps - e.g. a scope reduction from
      // [b1,b2] to [b1] unsubscribing b1's KOT because it happened to be in the
      // ledger. Filter by what `next` still grants.
      const next = params.next ?? null;
      const nextJustified = new Set(
        next ? topicsForStaffScope(next as TopicCaller) : [],
      );
      // A remaining brand admin may subscribe to ANY branch topic (sees-all),
      // so a branch topic in the ledger is still justified for that role even
      // though the scope list cannot enumerate it.
      const nextHoldsAllBranches = !!next && next.isBrandAdmin === true;
      const releaseSet = topicsToRelease.filter((topic) => {
        if (nextHoldsAllBranches && topic.startsWith("branch_")) return false;
        return !nextJustified.has(topic);
      });
      if (releaseSet.length === 0) {
        // Every tracked topic is still justified (or there was nothing tracked):
        // there is no stale membership to release, so keep the row - detaching
        // it would strand the subscriptions it documents.
        return;
      }
      for (const topic of releaseSet) {
        if (!result.releasedTopics.includes(topic)) result.releasedTopics.push(topic);
      }

      // The device_tokens row is the ONLY handle a retry has to reach this
      // token's residual FCM topic subscriptions (FCM has no reverse lookup).
      // Detaching it while any stale-topic unsubscribe failed would leave the
      // demoted/suspended operator subscribed forever with nothing left to
      // clean. Only unregister once EVERY stale topic was released.
      let allTopicsReleased = true;
      if (unsubscribe) {
        for (const topic of releaseSet) {
          try {
            const topicResult: any = await unsubscribe(token, topic);
            // FCM's unsubscribe resolves a response object on partial/failed
            // delivery instead of always rejecting; treat a reported failure
            // (or zero successes when counts are present) as a failed release.
            if (
              topicResult &&
              typeof topicResult === "object" &&
              ((typeof topicResult.failureCount === "number" && topicResult.failureCount > 0) ||
                (typeof topicResult.successCount === "number" &&
                  topicResult.successCount === 0 &&
                  typeof topicResult.failureCount === "number"))
            ) {
              allTopicsReleased = false;
              result.topicUnsubscribeFailures += 1;
              result.errors.push("topic_unsubscribe_failed:partial");
            }
          } catch (err) {
            allTopicsReleased = false;
            result.topicUnsubscribeFailures += 1;
            result.errors.push(`topic_unsubscribe_failed:${errorCode(err)}`);
          }
        }
      } else {
        allTopicsReleased = false;
        result.topicUnsubscribeFailures += releaseSet.length;
        result.errors.push("topic_unsubscribe_failed:unavailable");
      }

      if (allTopicsReleased) {
        try {
          await unregisterDeviceToken({ token, uid, releaseTopics: false });
          result.removedTokens += 1;
        } catch (err) {
          result.tokenRemovalFailures += 1;
          result.errors.push(`token_removal_failed:${errorCode(err)}`);
        }
      }
    };

    // Page the token ledger. The historical single `.limit(100)` read silently
    // left every older device subscribed (a demoted operator keeps receiving
    // KOT/escalation pushes) while reporting `succeeded`. Stop loudly if a
    // shim cannot advance the cursor or the safety bound is reached.
    let cursorSnap: any = null;
    let scanned = 0;
    while (scanned < MAX_TOTAL_TOKENS_PER_CLEANUP) {
      let query: any = collection.where("userId", "==", uid);
      if (cursorSnap) {
        if (typeof query?.startAfter !== "function") {
          result.scanTruncated = true;
          break;
        }
        query = query.startAfter(cursorSnap);
      }
      if (typeof query?.limit === "function") {
        query = query.limit(MAX_TOKENS_PER_CLEANUP);
      }
      const snap = await query.get();
      const docs = Array.isArray(snap?.docs) ? snap.docs : [];
      result.matchedTokens += docs.length;
      for (const doc of docs) await processDoc(doc);
      scanned += docs.length;
      if (docs.length < MAX_TOKENS_PER_CLEANUP) break;
      if (typeof query?.startAfter !== "function") {
        result.scanTruncated = true;
        break;
      }
      cursorSnap = docs[docs.length - 1];
      if (scanned >= MAX_TOTAL_TOKENS_PER_CLEANUP) {
        result.scanTruncated = true;
        break;
      }
    }
  } catch (err) {
    result.status = "failed";
    result.errors.push(`token_query_failed:${errorCode(err)}`);
    return result;
  }

  if (
    result.topicUnsubscribeFailures > 0 ||
    result.tokenRemovalFailures > 0 ||
    result.scanTruncated
  ) {
    result.status = "failed";
  }
  if (result.scanTruncated) result.errors.push("token_scan_truncated");
  // De-duplicate identical failure codes so a full outage is one line.
  result.errors = [...new Set(result.errors)];
  return result;
}
