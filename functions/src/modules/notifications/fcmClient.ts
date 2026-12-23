import { FieldValue } from "firebase-admin/firestore";
import type { Message, MulticastMessage } from "firebase-admin/messaging";
import { randomUUID } from "crypto";
import { db, messaging } from "../../core/firebase";
import { isDeclaredProduction } from "../../config/env";
import { truncatePushText, buildParityExtras } from "./templates";
import {
  ApprovedSend,
  SendActor,
  assertSystemBadgeZero,
  quarantineSendFailure,
  resolveSend,
} from "./sendGate";
import { isNotifiableCustomer } from "./admission";
import {
  CATEGORY_BY_CUSTOMER_PURPOSE,
  CustomerPurpose,
  NotificationPurpose,
  isNotificationPurpose,
} from "./registry";
import {
  PrefDevice,
  filterTokensByPrefs,
  loadCanonicalPrefs,
} from "./devicePrefs";

export interface SendMulticastResult {
  successCount: number;
  failureCount: number;
  prunedTokens: string[];
  /** Provider acknowledgements only — never a "delivered" claim. */
  providerAccepted?: number;
  providerFailed?: number;
  suppressedCount?: number;
  suppressedAll?: boolean;
  /** Why tokens were withheld without a transport attempt (e.g. fail-closed prefs). */
  suppressedReason?: "prefs_unreadable";
  legacyUnresolved?: number;
  /** Inbox row written before FCM (customer account sends). */
  inboxRef?: string | null;
  inboxPersisted?: boolean;
}

/** B5-S1 (M21 server half): FCM fan-outs are time-bounded — a hung socket
 * must never stall the calling ticket/order flow. */
export const FCM_SEND_TIMEOUT_MS = 10_000;

/** FCM's own multicast ceiling: one transport call carries at most 500. */
export const FCM_MULTICAST_CHUNK_SIZE = 500;

/**
 * Hard bound on ONE send's token list, applied after dedupe. A corrupt or
 * hostile profile array must not fan out into unbounded ownership reads and
 * transport calls. 2000 matches the existing bulk bounds (the broadcast
 * wave limit and the device-prefs read budget in devicePrefs.ts), so the
 * legitimate `all_devices` wave still fits whole. Tokens past the cap are
 * counted as failures, never silently attempted.
 */
export const MAX_TOKENS_PER_SEND = 2000;

function withTimeout<T>(promise: Promise<T>, ms = FCM_SEND_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`FCM send timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * Fabricated transport success is permitted ONLY in a Vitest worker that is not
 * declared production. `NODE_ENV=test` is set by unrelated tooling (and CI can
 * inherit it in a deployed container), and a bare `VITEST` value of "1"/"yes"
 * is not the literal Vitest marker — neither may suppress a real send.
 */
function isVitestTransportStub(): boolean {
  return process.env.VITEST === "true" && !isDeclaredProduction();
}

/**
 * B5-S1 (H18): unread inbox count at send time. Reads the server-owned
 * users/{uid}/notifications collection (client writes are read-receipts
 * only per firestore.rules) and caps at 99 for the APNs badge.
 *
 * The badge is an aggregation, not a materialisation: `.count()` costs one
 * read per 1,000 matching index entries instead of one read per inbox row
 * (up to 500 on this push path). Datastores whose query shim exposes no
 * `count()` fall back to the previous bounded read; a failing aggregation
 * falls back the same way rather than zeroing the badge.
 */
export async function getUnreadCount(customerId: string | undefined): Promise<number> {
  try {
    if (!customerId || !db || typeof db.collection !== "function") return 0;
    const query: any = db
      .collection("users")
      .doc(customerId)
      .collection("notifications")
      .where("read", "==", false);
    if (query && typeof query.count === "function") {
      try {
        const aggregate: any = await query.count().get();
        const total = Number(aggregate?.data?.()?.count);
        if (Number.isFinite(total)) return Math.min(Math.max(total, 0), 99);
      } catch {
        // A failing aggregation must not zero the badge: fall through to the
        // bounded read below, which is the pre-aggregation behaviour.
      }
    }
    const snap = await query.limit(500).get();
    const size = typeof snap?.size === "number" ? snap.size : snap?.docs?.length || 0;
    return Math.min(Math.max(size, 0), 99);
  } catch {
    return 0;
  }
}

export interface FcmSendOptions {
  /** Registry purpose — supplied by trusted server state, never data.type. */
  purpose: NotificationPurpose;
  actor?: SendActor | null;
  critical?: boolean;
  /**
   * Server-resolved owner of `message.token`, when the caller has one. Used
   * only to re-prove ownership before pruning a dead token; never trusted as
   * the recipient of the message itself.
   */
  recipientUid?: string;
}

/** Provider codes that PROVE the token itself is dead (never invalid-argument). */
const DEAD_TOKEN_CODES = new Set([
  "messaging/registration-token-not-registered",
  "messaging/invalid-registration-token",
]);

/**
 * Removes a token FCM just declared dead from the device_tokens ledger and its
 * owner's fan-out list. The ledger delete is ownership-checked when the caller
 * supplied the resolved recipient: a token rebound since the send must not be
 * deleted from under its new owner (same rule as the multicast prune path).
 * Best-effort: pruning never turns a failed send into a thrown one.
 */
async function pruneUnregisteredToken(token: string, recipientUid?: string): Promise<void> {
  try {
    if (!db || typeof db.collection !== "function") return;
    const ref = db.collection("device_tokens").doc(token);
    if (recipientUid && typeof ref.get === "function") {
      const snap = await ref.get();
      if (!snap?.exists || snap.data?.()?.userId !== recipientUid) return;
    }
    await ref.delete();
    if (recipientUid) {
      try {
        await db.collection("users").doc(recipientUid).update({
          fcmTokens: FieldValue.arrayRemove(token),
        });
      } catch (err: any) {
        console.warn("[FCM Prune] Failed to remove dead token from user:", err?.message || err);
      }
    }
    console.log("[FCM Prune] Deleted 1 dead device_tokens ledger doc");
  } catch (err: any) {
    console.warn("[FCM Prune] Dead token cleanup failed:", err?.message || err);
  }
}

/**
 * Sends a single FCM message via HTTP v1 API.
 * Every call resolves through the send gate first: an unknown purpose or an
 * untrusted staff send is quarantined with ZERO transport calls.
 * Fail-closed for critical notifications: throws on failure so callers
 * can handle retry/alerting. Non-critical callers should wrap in try/catch.
 */
export async function sendFcmMessage(
  message: Message,
  opts: FcmSendOptions
): Promise<boolean> {
  const approved = await resolveSend({
    purpose: opts.purpose,
    topic: (message as { topic?: string }).topic,
    token: (message as { token?: string }).token,
    actor: opts.actor,
    payloadType: (message.data as Record<string, unknown> | undefined)?.type,
    source: "sendFcmMessage",
  });
  if (approved.kind !== "staff") {
    throw new Error("sendFcmMessage only carries staff operational messages");
  }

  if (isVitestTransportStub()) {
    return true;
  }

  try {
    if (messaging && typeof messaging.send === "function") {
      await withTimeout(messaging.send(message));
      return true;
    }
    // No transport available
    if (opts.critical) {
      throw new Error("FCM transport unavailable — critical notification cannot be sent");
    }
    return false;
  } catch (error: any) {
    // A token-bound provider error proves the credential is dead: prune it
    // from the ledger/profile exactly like the multicast path does, or a
    // reinstall keeps a permanently failing token forever.
    const messageToken = (message as { token?: string }).token;
    if (messageToken && DEAD_TOKEN_CODES.has(String(error?.code ?? ""))) {
      await pruneUnregisteredToken(messageToken, opts.recipientUid);
    }
    if (opts.critical) {
      throw error;
    }
    console.warn("[FCM] Error sending message (non-blocking fallback):", error?.message || error);
    return false;
  }
}

/**
 * Ownership + installation resolution for recipient-bound sends. Profile
 * arrays are a fan-out index, not proof that a token still belongs to a UID;
 * the ledger is authoritative and an unreadable ledger withholds everything.
 */
async function ownedDestinations(
  tokens: string[],
  recipientUid: string
): Promise<{ owned: PrefDevice[]; failed: boolean }> {
  if (!recipientUid) return { owned: [], failed: false };
  try {
    const refs = tokens.map((token) => db.collection("device_tokens").doc(token));
    const snapshots = await withTimeout(db.getAll(...refs));
    const owned: PrefDevice[] = [];
    snapshots.forEach((snapshot: any, index: number) => {
      if (!snapshot?.exists) return;
      const data = snapshot.data?.() ?? {};
      if (data.userId !== recipientUid) return;
      owned.push({
        token: tokens[index],
        installationId:
          typeof data.installationId === "string" ? data.installationId : undefined,
      });
    });
    return { owned, failed: false };
  } catch {
    // No token, UID, or raw Firestore error in logs. Unverified destinations are
    // withheld; this is not permission to prune a newly rebound user's token.
    console.warn("[FCM] Recipient token ownership lookup failed; destinations withheld");
    return { owned: [], failed: true };
  }
}

interface InboxPersistence {
  ref: string;
  persisted: boolean;
}

/**
 * A guest/walk-in sentinel (`cust_walkin`, `guest_*`, `anonymous`, …) or a
 * whitespace-padded id names no signed-in account: `users/{that}/notifications`
 * is a row nobody can read and no badge ever counts. The send gate only
 * proves a recipient string is present, so this file refuses those ids at
 * its own chokepoints (inbox persistence, customer multicast, customer push)
 * and quarantines instead — a durable inbox write for an ownerless id is
 * worse than an honest refusal: it looks delivered and is not.
 */
function isGuestOrOwnerlessRecipient(uid: string | undefined): boolean {
  return typeof uid === "string" && uid.length > 0 && !isNotifiableCustomer(uid);
}

async function quarantineGuestRecipient(params: {
  source: string;
  recipientUid: string;
  purpose?: unknown;
  payloadType?: unknown;
}): Promise<void> {
  try {
    await quarantineSendFailure({
      reason: "customer_recipient_missing",
      purpose: params.purpose,
      recipientUid: params.recipientUid,
      actorUid: null,
      source: params.source,
      payloadType:
        typeof params.payloadType === "string" ? params.payloadType : undefined,
      message:
        "notification send blocked: guest/ownerless recipient has no readable inbox",
    });
  } catch {
    // Quarantine is the forensic trail, never the enforcement: the refusal
    // at the call site stands even if the quarantine write itself failed.
  }
}

function asRecord(value: unknown): Record<string, any> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, any>)
    : {};
}

/**
 * The inbox document id doubles as the push `ref`. It is generated ONCE per
 * account send and written BEFORE any FCM call; failure/suppression later
 * updates the same document (never a second dangling row).
 *
 * Shared by customer and direct-staff sends: `recipientUid` must be the
 * server-resolved recipient (`users/{uid}` owner), never a caller-supplied id.
 * Only `title`/`message`/`purpose`/`targetId`/`type` are persisted — the
 * sender's full `data` payload is deliberately not copied into the row.
 */
export async function persistInboxDoc(params: {
  recipientUid: string | undefined;
  title: string;
  body: string;
  purpose: NotificationPurpose;
  data: Record<string, unknown>;
}): Promise<InboxPersistence> {
  const ref = randomUUID();
  const uid = params.recipientUid;
  // Chokepoint for every inbox writer (customer multicast, direct staff,
  // legacy writeCustomerInboxDoc): never write under a guest/ownerless id.
  if (isGuestOrOwnerlessRecipient(uid)) {
    await quarantineGuestRecipient({
      source: "persistInboxDoc",
      recipientUid: uid as string,
      purpose: params.purpose,
      payloadType: typeof params.data?.type === "string" ? params.data.type : undefined,
    });
    return { ref, persisted: false };
  }
  if (!uid || !db || typeof db.collection !== "function") {
    return { ref, persisted: false };
  }

  const data = params.data;
  const targetId =
    typeof data.targetId === "string" && data.targetId
      ? data.targetId
      : typeof data.ticketId === "string" && data.ticketId
        ? data.ticketId
        : typeof data.orderId === "string" && data.orderId
          ? data.orderId
          : null;
  // `type` stays a compatibility alias for older clients; `purpose` is the
  // classification authority.
  const type = typeof data.type === "string" && data.type ? data.type : params.purpose;

  try {
    await db
      .collection("users")
      .doc(uid)
      .collection("notifications")
      .doc(ref)
      .set({
        id: ref,
        title: params.title,
        message: truncatePushText(params.body),
        purpose: params.purpose,
        targetId,
        type,
        read: false,
        createdAt: FieldValue.serverTimestamp(),
      });
    return { ref, persisted: true };
  } catch (err: any) {
    console.warn("[FCM] Inbox persistence failed (non-blocking):", err?.message || err);
    return { ref, persisted: false };
  }
}

/** Best-effort delivery label on an already-persisted inbox row. */
export async function updateInboxDelivery(
  inbox: { ref: string; uid?: string } | null | undefined,
  delivery: string
): Promise<void> {
  if (!inbox?.ref || !inbox.uid || !db || typeof db.collection !== "function") return;
  try {
    await db
      .collection("users")
      .doc(inbox.uid)
      .collection("notifications")
      .doc(inbox.ref)
      .update({
        delivery,
        deliveryUpdatedAt: FieldValue.serverTimestamp(),
      });
  } catch (err: any) {
    console.warn("[FCM] Inbox delivery update failed (non-blocking):", err?.message || err);
  }
}

export interface MulticastSendOptions {
  /** Registry purpose — required on every send primitive. */
  purpose: NotificationPurpose;
  actor?: SendActor | null;
  critical?: boolean;
  /** The sole bulk exception: offers/announcements to every registered device. */
  audience?: "all_devices";
}

function emptyResult(): SendMulticastResult {
  return { successCount: 0, failureCount: 0, prunedTokens: [] };
}

/**
 * Sends a multicast FCM message to a list of device tokens, and automatically
 * prunes unregistered or invalid tokens from the user's document in Firestore.
 *
 * Contract §11: for a customer account send this function persists
 * `users/{uid}/notifications/{ref}` BEFORE the transport call, injects only
 * `{purpose, category, recipientUid, ref}` into the wire data, and applies
 * canonical device prefs (`users/{uid}/device_prefs`) at send time. Withheld
 * (foreign) and suppressed tokens are measured, never retried with stale state.
 * Topic/staff sends read zero preference documents.
 */
export async function sendMulticastFcm(
  tokens: string[],
  payload: Omit<MulticastMessage, "tokens">,
  userId?: string,
  opts: MulticastSendOptions = { purpose: "operational" }
): Promise<SendMulticastResult> {
  const payloadData = asRecord(payload.data);
  const approved: ApprovedSend = await resolveSend({
    purpose: opts.purpose,
    recipientUid: userId,
    tokens,
    audience: opts.audience,
    actor: opts.actor,
    payloadType: payloadData.type,
    source: "sendMulticastFcm",
  });

  if (approved.kind === "system") {
    assertSystemBadgeZero(payloadData, payload as any);
  }

  const dedupedTokens = [...new Set(tokens.filter((t) => typeof t === "string" && t))];
  const candidateTokens = dedupedTokens.slice(0, MAX_TOKENS_PER_SEND);
  const overflowTokenCount = dedupedTokens.length - candidateTokens.length;
  if (overflowTokenCount > 0) {
    console.warn(
      `[FCM] Token list capped at ${MAX_TOKENS_PER_SEND} per send; ${overflowTokenCount} token(s) not attempted`
    );
  }

  // Ownerless/guest customer recipients refuse BEFORE the inbox write and
  // before any transport (including the test stub below, which must never
  // fake-accept a send to an account nobody can sign in to).
  if (approved.kind === "customer" && isGuestOrOwnerlessRecipient(approved.recipientUid)) {
    await quarantineGuestRecipient({
      source: "sendMulticastFcm",
      recipientUid: approved.recipientUid as string,
      purpose: approved.purpose,
      payloadType: typeof payloadData.type === "string" ? payloadData.type : undefined,
    });
    if (opts.critical) {
      throw new Error(
        "notification send blocked: guest/ownerless recipient has no readable inbox"
      );
    }
    return {
      successCount: 0,
      failureCount: dedupedTokens.length,
      prunedTokens: [],
      providerAccepted: 0,
      providerFailed: 0,
      suppressedCount: 0,
      suppressedAll: false,
      legacyUnresolved: 0,
      inboxRef: null,
      inboxPersisted: false,
    };
  }

  if (isVitestTransportStub()) {
    return {
      successCount: candidateTokens.length,
      failureCount: overflowTokenCount,
      prunedTokens: [],
      providerAccepted: candidateTokens.length,
      providerFailed: 0,
    };
  }
  if (candidateTokens.length === 0 && approved.kind !== "customer") {
    return emptyResult();
  }

  // Every account send gets its inbox row before FCM — including an empty
  // destination list (inbox is then the only channel).
  const notification = asRecord(payload.notification);
  const inbox =
    approved.kind === "customer"
      ? await persistInboxDoc({
          recipientUid: approved.recipientUid,
          title: typeof notification.title === "string" ? notification.title : "",
          body: typeof notification.body === "string" ? notification.body : "",
          purpose: approved.purpose,
          data: payloadData,
        })
      : null;

  if (inbox && !inbox.persisted) {
    // The ref must exist before the push: a write failure withholds the send
    // (no dangling ref, no unopenable notification).
    if (opts.critical) {
      throw new Error("notification inbox write failed — push withheld");
    }
    return {
      successCount: 0,
      failureCount: candidateTokens.length + overflowTokenCount,
      prunedTokens: [],
      providerAccepted: 0,
      providerFailed: 0,
      inboxRef: inbox.ref,
      inboxPersisted: false,
    };
  }

  const result: SendMulticastResult = {
    successCount: 0,
    // Over-cap tokens are never attempted; seed them as failures so every
    // return path below reports the full input honestly.
    failureCount: overflowTokenCount,
    prunedTokens: [],
    providerAccepted: 0,
    providerFailed: 0,
    suppressedCount: 0,
    suppressedAll: false,
    legacyUnresolved: 0,
    inboxRef: inbox?.ref ?? null,
    inboxPersisted: inbox?.persisted ?? false,
  };
  let transportFailures = 0;

  if (candidateTokens.length === 0) {
    await updateInboxDelivery(inbox ? { ref: inbox.ref, uid: approved.recipientUid } : null, "no_devices");
    return result;
  }

  const requiresOwnership = approved.kind === "customer" || approved.kind === "system";
  const canonicalSnapshot =
    approved.preferenceGated && approved.kind === "customer" && approved.recipientUid
      ? await loadCanonicalPrefs(approved.recipientUid)
      : null;
  const accountData: Record<string, string> =
    approved.kind === "customer" && approved.recipientUid && inbox
      ? {
          purpose: approved.purpose,
          category:
            CATEGORY_BY_CUSTOMER_PURPOSE[approved.purpose as CustomerPurpose] ?? "general",
          recipientUid: approved.recipientUid,
          ref: inbox.ref,
        }
      : payloadData;

  // FCM caps multicast at 500 tokens per call — chunk, or large fan-outs
  // throw and NOBODY gets the push.
  const chunks: string[][] = [];
  for (let i = 0; i < candidateTokens.length; i += FCM_MULTICAST_CHUNK_SIZE) {
    chunks.push(candidateTokens.slice(i, i + FCM_MULTICAST_CHUNK_SIZE));
  }

  try {
    if (messaging && typeof messaging.sendEachForMulticast === "function") {
      for (const chunk of chunks) {
        const ownership = requiresOwnership
          ? await ownedDestinations(chunk, approved.recipientUid as string)
          : { owned: chunk.map((token) => ({ token })), failed: false };

        let destinations = ownership.owned;
        let suppressedInChunk = 0;
        if (canonicalSnapshot && approved.kind === "customer") {
          const suppression = filterTokensByPrefs(
            approved.purpose,
            destinations,
            canonicalSnapshot
          );
          if (suppression.blockedReason) {
            result.suppressedReason = suppression.blockedReason;
          }
          suppressedInChunk = suppression.suppressed.length;
          result.suppressedCount = (result.suppressedCount ?? 0) + suppressedInChunk;
          result.legacyUnresolved =
            (result.legacyUnresolved ?? 0) + suppression.legacyUnresolved;
          const eligible = new Set(suppression.eligible);
          destinations = destinations.filter((device) => eligible.has(device.token));
        }

        const withheld = chunk.length - ownership.owned.length;
        result.failureCount += withheld + suppressedInChunk;
        if (destinations.length === 0) continue;

        // Per-chunk isolation: one chunk's transport failure (e.g. a hung
        // socket timing out) must not discard earlier chunks' successes,
        // skip later chunks, or lose the dead tokens collected so far —
        // the old outer catch reset successCount to 0 for the whole fan-out.
        let response: any;
        try {
          response = await withTimeout(
            messaging.sendEachForMulticast(
              approved.kind === "customer"
                ? {
                    ...payload,
                    data: accountData,
                    tokens: destinations.map((device) => device.token),
                  }
                : {
                    ...payload,
                    ...(payload.data !== undefined ? { data: payload.data } : {}),
                    tokens: destinations.map((device) => device.token),
                  }
            )
          );
        } catch (chunkErr: any) {
          transportFailures += destinations.length;
          result.failureCount += destinations.length;
          console.warn(
            "[FCM Multicast] Chunk send failed; remaining chunks continue:",
            chunkErr?.message || chunkErr
          );
          continue;
        }
        result.successCount += response.successCount;
        result.failureCount += response.failureCount;
        transportFailures += response.failureCount;

        response.responses.forEach((resp: any, idx: number) => {
          if (!resp.success && resp.error) {
            const errorCode = resp.error.code;
            // ONLY token-bound errors prove the token is dead. `invalid-argument`
            // is also returned for a malformed/oversized message and applies to
            // every token in the batch — pruning on it would wipe the whole
            // device ledger for one bad payload.
            if (
              errorCode === "messaging/registration-token-not-registered" ||
              errorCode === "messaging/invalid-registration-token"
            ) {
              result.prunedTokens.push(destinations[idx].token);
            }
          }
        });
      }

      result.providerAccepted = result.successCount;
      result.providerFailed = transportFailures;
      result.suppressedAll =
        approved.kind === "customer" &&
        candidateTokens.length > 0 &&
        (result.suppressedCount ?? 0) === candidateTokens.length;

      // Automatically prune invalid tokens from Firestore. Two stores:
      // the owner's fcmTokens list (single-recipient sends) AND the
      // device_tokens ledger (the token IS the doc id) — the ledger delete
      // runs for EVERY send kind, including all_devices broadcasts which
      // have no single recipientUid and previously pruned nothing.
      if (result.prunedTokens.length > 0) {
        if (approved.recipientUid && db && typeof db.collection === "function") {
          try {
            await db.collection("users").doc(approved.recipientUid).update({
              fcmTokens: FieldValue.arrayRemove(...result.prunedTokens),
            });
            console.log(`[FCM Prune] Removed ${result.prunedTokens.length} dead token(s)`);
          } catch (pruneErr) {
            console.warn("[FCM Prune] Failed to remove tokens from user:", pruneErr);
          }
        }
        if (db && typeof db.collection === "function") {
          let ledgerDeleteCount = 0;
          let ledgerSkippedRebound = 0;
          const deletions = await Promise.allSettled(
            result.prunedTokens.map(async (token) => {
              const ref: any = db.collection("device_tokens").doc(token);
              if (!ref || typeof ref.delete !== "function") return;
              // Recipient-bound sends proved ownership before the send; a
              // token rebound to another user since then must never be
              // pruned from under its new owner by our stale send. Re-prove
              // ownership at delete time; an unreadable or foreign ledger
              // row is left alone (the profile scrub above is already
              // addressed to the recipient's own doc only). Broadcasts have
              // no single recipient to re-prove against and keep the
              // dead-credential delete.
              if (approved.recipientUid && typeof ref.get === "function") {
                const snap = await ref.get();
                const currentOwner = snap?.data?.()?.userId;
                if (!snap?.exists || currentOwner !== approved.recipientUid) {
                  ledgerSkippedRebound += 1;
                  return;
                }
              }
              ledgerDeleteCount += 1;
              await ref.delete();
            })
          );
          const pruneFailures = deletions.filter((d) => d.status === "rejected").length;
          if (pruneFailures > 0) {
            console.warn(
              `[FCM Prune] ${pruneFailures}/${result.prunedTokens.length} dead device_tokens ledger deletes failed`
            );
          } else if (ledgerDeleteCount > 0) {
            console.log(`[FCM Prune] Deleted ${ledgerDeleteCount} dead device_tokens ledger doc(s)`);
          }
          if (ledgerSkippedRebound > 0) {
            console.warn(
              `[FCM Prune] Skipped ${ledgerSkippedRebound} ledger delete(s): token no longer owned by the recipient`
            );
          }
        }
      }

      if (inbox?.persisted) {
        await updateInboxDelivery(
          { ref: inbox.ref, uid: approved.recipientUid },
          result.successCount > 0 ? "sent" : result.suppressedAll ? "suppressed" : "failed"
        );
      }

      // A fully suppressed account send is an expected outcome (the customer
      // turned the category off) — no throw, inbox already persisted.
      if (result.successCount === 0 && opts.critical && !result.suppressedAll) {
        throw new Error("FCM multicast delivered zero messages — critical notification failed");
      }

      return result;
    }

    // No transport available
    if (opts.critical) {
      throw new Error("FCM transport unavailable — critical notification cannot be sent");
    }

    // Loop 5: no transport = nothing delivered. Report all-failed so callers
    // (dashboards, retry logic) never celebrate an unsent fan-out.
    result.failureCount = candidateTokens.length + overflowTokenCount;
    result.providerFailed = 0;
    if (inbox?.persisted) {
      await updateInboxDelivery({ ref: inbox.ref, uid: approved.recipientUid }, "failed");
    }
    return result;
  } catch (error: any) {
    if (opts.critical) {
      throw error;
    }
    console.warn("[FCM Multicast] Error sending multicast message:", error?.message || error);
    // Preserve any chunk successes already accrued — a late failure must
    // not rewrite history to "nobody got it" (callers retry/alert on this).
    result.failureCount = Math.max(
      result.failureCount,
      candidateTokens.length - result.successCount
    );
    result.providerAccepted = result.successCount;
    result.providerFailed = transportFailures;
    if (inbox?.persisted) {
      await updateInboxDelivery({ ref: inbox.ref, uid: approved.recipientUid }, "failed");
    }
    return result;
  }
}

/**
 * Legacy inbox writer kept as a compatibility alias. New account sends route
 * through `sendMulticastFcm`/`dispatchFCM`, which persist before FCM. This maps
 * sender-supplied `data.ticketId`/`data.orderId` to `targetId` and keeps
 * `data.type` as the inbox type alias.
 */
export async function writeCustomerInboxDoc(
  customerId: string | undefined,
  title: string,
  body: string,
  data: Record<string, string> = {}
): Promise<boolean> {
  const purpose: NotificationPurpose = isNotificationPurpose(data.purpose)
    ? data.purpose
    : "orderUpdates";
  const inbox = await persistInboxDoc({
    recipientUid: customerId,
    title,
    body,
    purpose,
    data,
  });
  return inbox.persisted;
}

export interface CustomerPushOptions {
  /**
   * Required at runtime. Kept optional in the type so sibling writers can
   * migrate their call sites independently; an absent value is quarantined by
   * the gate (zero sends), never defaulted.
   */
  purpose?: NotificationPurpose;
  actor?: SendActor | null;
  badge?: number;
  critical?: boolean;
}

/**
 * What a customer push can PROVE. `delivered` is a provider ACK count — the
 * inbox row is reported separately and never counted as a device delivery.
 */
export interface CustomerPushReport {
  /** True when a transport call was actually attempted. */
  attempted: boolean;
  delivered: boolean;
  inboxPersisted: boolean;
  inboxRef: string | null;
  successCount: number;
  failureCount: number;
  /** Every candidate token was suppressed by canonical device prefs. */
  suppressedAll: boolean;
  /** Non-PII reason when nothing was attempted / withheld fail-closed. */
  reason?: "missing_recipient" | "no_db" | "sender_threw" | "prefs_unreadable";
}

function emptyCustomerPushReport(reason: CustomerPushReport["reason"]): CustomerPushReport {
  return {
    attempted: false,
    delivered: false,
    inboxPersisted: false,
    inboxRef: null,
    successCount: 0,
    failureCount: 0,
    suppressedAll: false,
    reason,
  };
}

/**
 * Customer push by users/{uid} fcmTokens.
 *
 * Gate -> inbox ref (before FCM) -> ledger ownership -> canonical prefs ->
 * chunked send. Critical sends still fail closed on a zero-delivery outcome,
 * except when the customer explicitly suppressed the category.
 *
 * Returns the delivery truth so callers can alert when the money record moved
 * but the customer was never told; `inboxPersisted` stays a separate signal.
 */
export async function pushToCustomer(
  customerId: string | undefined,
  title: string,
  body: string,
  data: Record<string, string>,
  opts: CustomerPushOptions = {}
): Promise<CustomerPushReport> {
  try {
    // Gate even when the uid is missing: a customer purpose with no resolved
    // recipient quarantines with zero transport calls, never a silent no-op.
    const approved = await resolveSend({
      purpose: opts.purpose,
      recipientUid: customerId,
      actor: opts.actor,
      payloadType: data?.type,
      source: "pushToCustomer",
    });
    if (approved.kind !== "customer") {
      throw new Error("pushToCustomer only carries customer account purposes");
    }
    // Guest/walk-in sentinel: no readable inbox and no owned devices — refuse
    // before reading a profile that may not exist, and quarantine instead of
    // writing users/{sentinel}/notifications nobody can open.
    if (isGuestOrOwnerlessRecipient(customerId)) {
      await quarantineGuestRecipient({
        source: "pushToCustomer",
        recipientUid: customerId as string,
        purpose: approved.purpose,
        payloadType: typeof data?.type === "string" ? data.type : undefined,
      });
      if (opts.critical) {
        throw new Error(
          "FCM unavailable — critical notification cannot be sent to a guest/ownerless recipient"
        );
      }
      return emptyCustomerPushReport("missing_recipient");
    }
    if (!customerId || !db || typeof db.collection !== "function") {
      if (opts.critical) throw new Error("FCM unavailable — critical notification cannot be sent");
      return emptyCustomerPushReport(!customerId ? "missing_recipient" : "no_db");
    }
    const safeBody = truncatePushText(body);
    const badge =
      typeof opts.badge === "number"
        ? opts.badge
        : Math.min((await getUnreadCount(customerId)) + 1, 99);
    const userDoc = await db.collection("users").doc(customerId).get();
    const fcmTokens: string[] = userDoc.data()?.fcmTokens || [];
    const result = await sendMulticastFcm(
      fcmTokens,
      {
        notification: { title, body: safeBody },
        data,
        android: {
          priority: "high",
          notification: { sound: "default", channelId: "burgonomics_updates_channel" },
        },
        ...buildParityExtras(title, safeBody, { badge }),
      },
      customerId,
      { purpose: approved.purpose, actor: opts.actor, critical: opts.critical }
    );
    return {
      attempted: true,
      delivered: result.successCount > 0,
      inboxPersisted: result.inboxPersisted === true,
      inboxRef: result.inboxRef ?? null,
      successCount: result.successCount,
      failureCount: result.failureCount,
      suppressedAll: result.suppressedAll === true,
      ...(result.suppressedReason ? { reason: result.suppressedReason } : {}),
    };
  } catch (err: any) {
    if (opts.critical) {
      throw err;
    }
    console.warn("[FCM] Customer push failed (non-blocking):", err?.message || err);
    return emptyCustomerPushReport("sender_threw");
  }
}
