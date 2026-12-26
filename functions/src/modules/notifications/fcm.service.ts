import { db } from "../../core/firebase";
import { FieldValue } from "firebase-admin/firestore";
import { truncatePushText, buildParityExtras } from "./templates";
import {
  getUnreadCount,
  persistInboxDoc,
  sendFcmMessage,
  sendMulticastFcm,
  updateInboxDelivery,
} from "./fcmClient";
import {
  NotificationPurpose,
  STAFF_PURPOSE,
  SYSTEM_PURPOSE,
  isNotificationPurpose,
} from "./registry";
import { SendActor, resolveSend } from "./sendGate";

export interface FCMDispatchParams {
  topic?: string;
  token?: string;
  title: string;
  body: string;
  data?: Record<string, string>;
  sound?: string;
  recipientUid?: string;
  badge?: number;
  /**
   * Required at runtime. The route/trigger supplies it from server state;
   * a missing/unknown value is quarantined by the gate (zero sends).
   */
  purpose?: NotificationPurpose;
  actor?: SendActor | null;
}

/**
 * B5-S1 (H18) clear-on-read: marks the recipient's inbox notifications read
 * (server-side, works under the locked rules where clients may only flip
 * read/readAt/updatedAt) and best-effort pushes a silent badge-0 update so
 * the device badge clears immediately instead of lingering until next push.
 * Returns the number of inbox docs marked read.
 */
export async function markNotificationsRead(
  recipientUid: string,
  notificationIds?: string[]
): Promise<number> {
  if (!recipientUid || !db || typeof db.collection !== "function") return 0;
  const col = db.collection("users").doc(recipientUid).collection("notifications");
  let ids = notificationIds;
  if (!ids) {
    try {
      const snap = await col.where("read", "==", false).limit(200).get();
      ids = snap.docs.map((d: any) => d.id);
    } catch {
      return 0;
    }
  }
  if (!ids || ids.length === 0) return 0;

  const batch = db.batch();
  for (const id of ids.slice(0, 200)) {
    batch.update(col.doc(id), {
      read: true,
      readAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
  }
  try {
    await batch.commit();
  } catch {
    return 0;
  }

  // Silent badge clear (best-effort, never throws into callers). The system
  // purpose is ownership-checked, never preference-gated, and badge-0 only.
  // Transport/timeout policy lives in fcmClient — this file never calls FCM.
  try {
    const userDoc = await db.collection("users").doc(recipientUid).get();
    const fcmTokens: string[] = userDoc.data()?.fcmTokens || [];
    if (fcmTokens.length > 0) {
      await sendMulticastFcm(
        fcmTokens,
        {
          data: { type: "badge_clear", badge: "0" },
          ...buildParityExtras("", "", { badge: 0 }),
        },
        recipientUid,
        { purpose: SYSTEM_PURPOSE }
      );
    }
  } catch {
    // Non-blocking: inbox is already marked read above.
  }
  return Math.min(ids.length, 200);
}

/**
 * What a dispatch can PROVE. `delivered` is a provider acknowledgement count:
 * inbox persistence is reported separately and is NOT delivery.
 */
export interface FCMDispatchReport {
  /** At least one transport ACK (customer multicast / staff send). */
  delivered: boolean;
  /**
   * The recipient's inbox row was written: the customer account row, or the
   * row for a DIRECT staff send. The recipient can read the message in the
   * app, but no device was reached — callers must not treat this as a push.
   */
  inboxPersisted: boolean;
  inboxRef: string | null;
  successCount: number;
  failureCount: number;
  /** Every candidate token was suppressed by canonical device prefs. */
  suppressedAll: boolean;
}

function emptyDispatchReport(): FCMDispatchReport {
  return {
    delivered: false,
    inboxPersisted: false,
    inboxRef: null,
    successCount: 0,
    failureCount: 0,
    suppressedAll: false,
  };
}

/**
 * Pre-transport ownership re-proof for a DIRECT token send. The route's
 * resolveDispatchTarget read is a snapshot; this re-reads the authoritative
 * ledger row right before transport. Fail closed: a missing doc, a foreign
 * owner, or an unreadable ledger all withhold the send (the old code sent to
 * whoever the token had been rebound to since the route decision).
 */
async function tokenOwnedBy(token: string, recipientUid: string): Promise<boolean> {
  // Fail CLOSED when the ledger cannot be read: the docstring above promises
  // exactly that, and the old `return true` sent a direct push to a token whose
  // ownership could not be re-proven.
  if (!db || typeof db.collection !== "function") return false;
  try {
    const snap = await db.collection("device_tokens").doc(token).get();
    if (!snap?.exists) return false;
    return ((snap.data() ?? {}) as { userId?: unknown }).userId === recipientUid;
  } catch {
    return false;
  }
}

/**
 * Dispatches high-priority push notifications via FCM and writes to in-app
 * notification center.
 *
 * B5-S1: badge = unread count at send (H18 — explicit opts win, else counted
 * from the recipient inbox, else 1), bodies server-truncated, shared
 * apns+webpush parity on every send (H34).
 *
 * N-05: every account send resolves through the gate and the customer inbox
 * row is written BEFORE FCM by the shared multicast primitive (data carries
 * only purpose/category/recipientUid/ref). A DIRECT staff send (concrete
 * recipient uid, no topic) also gets an inbox row, written here before the
 * transport call; a topic broadcast writes no row by construction. Topic/staff
 * sends read zero prefs.
 *
 * TRUTH: the returned flag is DELIVERY truth (a transport ACK), never inbox
 * persistence. A persisted inbox row with a dead/absent transport reports
 * `delivered: false`; use `dispatchFCMWithReport` when the inbox fallback
 * matters to the caller.
 */
export async function dispatchFCM(params: FCMDispatchParams): Promise<boolean> {
  const report = await dispatchFCMWithReport(params);
  return report.delivered;
}

/** Same dispatch, with the inbox-fallback signal kept SEPARATE from delivery. */
export async function dispatchFCMWithReport(
  params: FCMDispatchParams
): Promise<FCMDispatchReport> {
  const { topic, token, title, body, data, sound, recipientUid, badge } = params;
  const approved = await resolveSend({
    purpose: params.purpose,
    topic,
    token,
    recipientUid,
    actor: params.actor,
    payloadType: data?.type,
    source: "dispatchFCM",
  });

  const safeBody = truncatePushText(body);

  // Branch-topic sends are tap-scoped by construction: parse the owning
  // branch out of `branch_<id>_(orders|tickets)` and stamp it into data when
  // the caller did not (server templates already set it; this backstops
  // raw dispatchFCM callers such as the POS-pending alerts and HTTP topic
  // publishes, whose taps must open THIS branch, never a stale one).
  const topicBranchId = topic
    ? /^branch_([A-Za-z0-9_-]+)_(orders|tickets)$/.exec(topic)?.[1]
    : undefined;
  const sendData: Record<string, string> =
    topicBranchId && !(data && typeof data.branchId === "string" && data.branchId)
      ? { ...(data || {}), branchId: topicBranchId }
      : data || {};

  // Only branch ORDER topics are kitchen-acoustic (orders channel +
  // new_order sound — both created/bundled by the partner app). Branch
  // TICKET topics and every other staff topic use the updates channel with
  // the default sound; routing tickets to the orders channel (the old
  // `startsWith("branch_")` test) made a ticket escalation chime like a KOT.
  const isBranchOrdersAlert = !!topic && /^branch_[A-Za-z0-9_-]+_orders$/.test(topic);
  // Android res/raw sounds are referenced WITHOUT extension — "new_order.wav"
  // 404-silences the custom sound. The bundled asset is res/raw/new_order.
  const effectiveSound = sound || (isBranchOrdersAlert ? "new_order" : "default");

  // Badge = unread count at send: explicit param wins (callers that already
  // counted), else count the recipient inbox now, else legacy 1. System sends
  // are badge-0 ONLY (contract §2) — never derive or accept a nonzero badge.
  const isSystem = approved.kind === "system";
  let countedUnread: number | undefined;
  let effectiveBadge: number | undefined = isSystem
    ? 0
    : typeof badge === "number"
      ? badge
      : undefined;
  if (!isSystem && typeof badge !== "number" && approved.recipientUid) {
    countedUnread = await getUnreadCount(approved.recipientUid);
    // +1: this dispatch writes its inbox doc below, so count the doc about
    // to land (capped at 99 like getUnreadCount).
    effectiveBadge = Math.min(countedUnread + 1, 99);
  }

  const basePayload = {
    notification: {
      title,
      body: safeBody,
    },
    data: sendData,
    android: {
      priority: "high" as const,
      notification: {
        sound: effectiveSound,
        channelId: isBranchOrdersAlert
          ? "burgonomics_orders_channel"
          : "burgonomics_updates_channel",
      },
    },
    // Shared iOS/Web parity (H34): same title/body + server-computed badge.
    // Topic sends have no known recipient, so they must NOT overwrite the
    // device's real badge with a legacy 1.
    ...buildParityExtras(
      title,
      safeBody,
      typeof effectiveBadge === "number" ? { badge: effectiveBadge } : {},
    ),
  };

  // Customer account send: the shared primitive persists the inbox row before
  // FCM, applies canonical device prefs and verifies token ownership.
  //
  // A recipient with no device token is still routed through the primitive so
  // the inbox row lands and the delivery state records `no_devices` — the inbox
  // is a real channel, but it is reported as a fallback, never as delivery.
  if (approved.kind === "customer") {
    if (!approved.recipientUid) return emptyDispatchReport();
    const result = await sendMulticastFcm(
      token ? [token] : [],
      basePayload,
      approved.recipientUid,
      { purpose: approved.purpose, actor: params.actor }
    );
    return {
      delivered: result.successCount > 0,
      inboxPersisted: result.inboxPersisted === true,
      inboxRef: result.inboxRef ?? null,
      successCount: result.successCount,
      failureCount: result.failureCount,
      suppressedAll: result.suppressedAll === true,
    };
  }

  if (approved.kind === "system") {
    if (!approved.recipientUid) return emptyDispatchReport();
    const result = await sendMulticastFcm(
      token ? [token] : approved.tokens,
      { ...basePayload, data: { ...sendData, type: "badge_clear", badge: "0" } },
      approved.recipientUid,
      { purpose: SYSTEM_PURPOSE }
    );
    return {
      ...emptyDispatchReport(),
      delivered: result.successCount > 0,
      successCount: result.successCount,
      failureCount: result.failureCount,
    };
  }

  // Staff operational: topic broadcast or direct staff token. No prefs either
  // way; only a direct send can own an inbox row.
  // Transport/timeout policy lives in fcmClient (sendFcmMessage): this module
  // never touches `messaging` directly (contract §2, enforced by
  // tests/notifications.transport-boundary.test.ts).
  if (topic) {
    // A topic has an unknown recipient set, so it never persists a row —
    // `approved.writesInbox` is false by construction in the send gate, and
    // this branch returns without touching Firestore regardless.
    const delivered = await sendFcmMessage(
      { ...basePayload, topic },
      { purpose: STAFF_PURPOSE, actor: params.actor }
    );
    return { ...emptyDispatchReport(), delivered };
  }
  if (token) {
    // The route resolved the token owner BEFORE the role matrix, but that
    // decision is a snapshot: between it and the transport the ledger row can
    // be re-registered to a different account. Re-prove ownership immediately
    // before the send; an unreadable or foreign row withholds the push (no
    // inbox row either). This mirrors the multicast path's pre-send proof.
    if (approved.recipientUid) {
      const stillOwned = await tokenOwnedBy(token, approved.recipientUid);
      if (!stillOwned) {
        console.warn(
          "[FCM] Direct staff send withheld: device token is no longer owned by the resolved recipient"
        );
        return emptyDispatchReport();
      }
    }
    // DIRECT staff send: the gate marks `writesInbox` only when a concrete,
    // server-resolved recipient uid is present and no topic is targeted. The
    // row is written under the RECIPIENT's uid — never the caller's; the route
    // resolves it from the device_tokens ledger (resolveDispatchTarget), not
    // from the request body. firestore.rules:570-577 denies every client
    // create under users/{uid}/notifications, so this Admin SDK write is the
    // only path that can fill the partner tray.
    const inbox =
      approved.writesInbox && approved.recipientUid
        ? await persistInboxDoc({
            recipientUid: approved.recipientUid,
            title,
            body: safeBody,
            purpose: STAFF_PURPOSE,
            data: sendData,
          })
        : null;

    // If the inbox row did not persist, drop the speculative +1 so the device
    // badge stays aligned with the unread rows that actually exist.
    const staffPayload =
      typeof badge !== "number" && typeof countedUnread === "number" && inbox && !inbox.persisted
        ? {
            ...basePayload,
            ...buildParityExtras(title, safeBody, {
              badge: Math.min(countedUnread, 99),
            }),
          }
        : basePayload;

    const delivered = await sendFcmMessage(
      { ...staffPayload, token },
      {
        purpose: STAFF_PURPOSE,
        actor: params.actor,
        recipientUid: approved.recipientUid,
      }
    );

    // A tray-row failure must NOT withhold an operational push: the device is
    // what a human reacts to now, the row is the durable copy. The failure is
    // reported honestly (`inboxPersisted: false`, no ref to a missing row)
    // instead of being smoothed into success, and delivery stays transport
    // truth. No ref means nothing to label.
    if (inbox?.persisted) {
      await updateInboxDelivery(
        { ref: inbox.ref, uid: approved.recipientUid },
        delivered ? "sent" : "failed"
      );
    }
    return {
      ...emptyDispatchReport(),
      delivered,
      inboxPersisted: inbox?.persisted === true,
      inboxRef: inbox?.persisted ? inbox.ref : null,
    };
  }
  return emptyDispatchReport();
}

/** Re-exported for sibling senders that only need the type guard. */
export { isNotificationPurpose };
