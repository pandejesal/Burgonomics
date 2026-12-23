import { db } from "../../core/firebase";
import { FieldValue } from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import { pushToCustomer, type CustomerPushReport } from "../notifications/fcmClient";

/**
 * Customer-facing support publishers (contract N-07 / §10 + §11).
 *
 * Three sends live here — reply, customer-visible escalation, resolution — all
 * classified `supportReplies` and all routed through the notifications core so
 * suppression, quarantine and inbox persistence stay owned by one place.
 *
 * Invariants this module enforces:
 * - Identity is the SERVER-DERIVED author (`caller.role` bound by the ticket
 *   service), never a body field. A customer reply never pushes to itself.
 * - Every send carries a STABLE id, and a `notification_dispatch/{purpose}:{id}`
 *   claim is written BEFORE the transport call. A duplicate/retry is therefore
 *   never a second push, and a failed push is never retried into a duplicate.
 * - Dispatch happens after the caller's DB commit — never inside
 *   `runTransaction` (the ticket service calls these after its write resolves).
 * - Delivery is recorded from the core sender's REPORT: `sent` only when a
 *   transport acknowledged at least one device, `suppressed` when prefs withheld
 *   every token, `failed` on a zero-delivery outcome (the inbox row may still
 *   exist — that is the fallback, not a delivery), and `unknown` when no report
 *   came back at all (a legacy sender or a thrown send).
 * - Push failure never throws into the caller: a persisted message stays
 *   persisted even when the push fails.
 */

/** Customer purpose this module owns (contract §2 purposes). */
export const SUPPORT_PURPOSE = "supportReplies" as const;
/** Order/payment senders (N-08) classify with this purpose. */
export const ORDER_PURPOSE = "orderUpdates" as const;

export type CustomerPurpose = typeof SUPPORT_PURPOSE | typeof ORDER_PURPOSE;

/**
 * Staff-facing alert purpose for the shared dispatch ledger. Staff alerts are
 * topic broadcasts (the recipient set is unknown), so they own no inbox row —
 * only the at-most-once `notification_dispatch` claim.
 */
export const STAFF_ALERT_PURPOSE = "staffAlerts" as const;
export type StaffAlertPurpose = typeof STAFF_ALERT_PURPOSE;
export type NotificationPurpose = CustomerPurpose | StaffAlertPurpose;

/**
 * The single contract-shaped request every customer account send passes.
 * `targetId` is supplied by the sender (ticket id / order id) — never guessed.
 * The notifications core turns it into the inbox document's `targetId`; it is
 * not rendered in OS copy.
 *
 * No `category` field: the core derives it from `purpose`
 * (`CATEGORY_BY_CUSTOMER_PURPOSE`). Two sources of truth would drift.
 */
export interface CustomerAccountNotification {
  readonly purpose: CustomerPurpose;
  readonly recipientUid: string;
  readonly targetId: string;
  /** Inbox `type` compatibility alias (clients still read it). */
  readonly type: string;
  readonly title: string;
  /** Display copy only — server-built, no names, snippets, addresses or ids. */
  readonly body: string;
}

/**
 * What a sender can PROVE. `sent` and `suppressed` are only ever recorded when
 * the core sender returned a report that supports them.
 */
export type DeliveryOutcome = "sent" | "suppressed" | "failed" | "unknown";

export interface AccountSendResult {
  readonly outcome: DeliveryOutcome;
  /** Inbox ref, when the core sender reports one. */
  readonly ref?: string;
  /** Non-PII diagnostic label (e.g. `zero_delivery`, `sender_threw`). */
  readonly detail?: string;
}

export type SupportNotificationSkipReason =
  | "no_recipient"
  | "self_reply"
  | "not_staff"
  | "no_stable_id"
  | "duplicate"
  | "ledger_unavailable";

export interface SupportNotificationOutcome {
  readonly dispatched: boolean;
  readonly attemptId: string | null;
  readonly reason?: SupportNotificationSkipReason;
  readonly result?: AccountSendResult;
}

export const NOTIFICATION_DISPATCH_COLLECTION = "notification_dispatch";

/**
 * Mirrors `STAFF_ROLES` in tickets.service.ts. Duplicated rather than imported
 * because the service imports this module (a reverse import would be a cycle);
 * the notify suite pins membership so a silently widened set fails a test.
 */
export const SUPPORT_STAFF_ROLES: ReadonlySet<string> = new Set([
  "brand_owner",
  "developer",
  "support",
  "regional_manager",
  "branch_owner",
  "branch_staff",
]);

export function isSupportStaffRole(role: unknown): boolean {
  return typeof role === "string" && SUPPORT_STAFF_ROLES.has(role);
}

/** Customer-safe copy. Generic by construction: no ticket numbers, no names. */
export const SUPPORT_REPLY_TITLE = "New support reply";
export const SUPPORT_REPLY_BODY = "Support replied to your ticket — open Support to read the message.";
export const SUPPORT_ESCALATION_TITLE = "Support ticket escalated";
export const SUPPORT_ESCALATION_BODY =
  "Your ticket moved to our specialist team — we will keep you posted.";
export const SUPPORT_RESOLUTION_TITLE = "Support ticket resolved";

export function supportResolutionBody(refunded: boolean): string {
  return refunded
    ? "Your ticket is resolved with a refund. Thanks for your patience!"
    : "Your ticket is resolved. Thanks for your patience!";
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * A `pending` ledger row older than this is treated as a CRASHED attempt: the
 * process died between the claim and `recordNotificationOutcome`, so no send
 * result was ever recorded. Without a re-claim that notice is suppressed
 * forever (the retry paths see the row and stop).
 */
export const NOTIFICATION_ATTEMPT_STALE_MS = 30 * 60 * 1000;

function attemptMillis(value: any): number | null {
  if (!value) return null;
  try {
    if (typeof value.toMillis === "function") return value.toMillis();
    if (typeof value.seconds === "number") return value.seconds * 1000;
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string") {
      const parsed = Date.parse(value);
      return Number.isFinite(parsed) ? parsed : null;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Re-claims a CRASHED attempt: only when the stored outcome is still `pending`
 * AND it is older than the stale threshold. A resolved row (sent/failed/
 * suppressed/unknown, or a fresh pending that is genuinely in flight) stays a
 * duplicate.
 */
async function reclaimStaleAttempt(
  ref: any,
  nowMs: number
): Promise<boolean> {
  const canDecide = (data: Record<string, any> | undefined): boolean => {
    if (!data || String(data.outcome ?? "") !== "pending") return false;
    const attemptedMs = attemptMillis(data.attemptedAt);
    // An unreadable stamp cannot be proven stale: keep the duplicate refusal.
    if (attemptedMs === null) return false;
    return nowMs - attemptedMs >= NOTIFICATION_ATTEMPT_STALE_MS;
  };
  const apply = async (tx: any): Promise<boolean> => {
    const snapshot = await tx.get(ref);
    const data = snapshot?.exists ? snapshot.data() : undefined;
    if (!canDecide(data)) return false;
    await tx.set(
      ref,
      { outcome: "pending", attemptedAt: FieldValue.serverTimestamp(), reclaimedAtMs: nowMs },
      { merge: true }
    );
    return true;
  };
  try {
    if (typeof (db as any).runTransaction === "function") {
      return await (db as any).runTransaction(apply);
    }
    return await apply({
      get: (target: any) => target.get(),
      set: (target: any, data: any, opts?: any) => target.set(data, opts),
    });
  } catch (err) {
    logger.warn("[Support Notifications] Stale claim re-claim failed - send withheld", {
      detail: errorMessage(err),
    });
    return false;
  }
}

function isAlreadyExistsError(err: unknown): boolean {
  const code = (err as { code?: unknown })?.code;
  if (code === 6 || code === "6" || code === "already-exists") return true;
  return /already exists/i.test(errorMessage(err));
}

/**
 * Maps the core sender's report onto the ledger outcome. A caller using an older
 * mocked sender that returns nothing keeps the historical `unknown` label rather
 * than inventing a delivery claim.
 */
function accountResultFromPush(
  report: CustomerPushReport | null | undefined
): AccountSendResult {
  if (!report) return { outcome: "unknown", detail: "no_provider_ack" };
  const ref = report.inboxRef ?? undefined;
  if (!report.attempted) {
    return { outcome: "unknown", detail: report.reason ?? "not_attempted", ref };
  }
  if (report.delivered) {
    return { outcome: "sent", detail: "provider_accepted", ref };
  }
  if (report.suppressedAll) {
    return { outcome: "suppressed", detail: "suppressed_by_prefs", ref };
  }
  return {
    outcome: "failed",
    detail: report.inboxPersisted ? "inbox_only_no_device" : "zero_delivery",
    ref,
  };
}

/**
 * Sends one customer account notification. Never throws: a transport failure
 * is a reported outcome, not an exception that could roll back a caller's
 * already-committed message.
 */
export async function dispatchCustomerAccountNotification(
  request: CustomerAccountNotification
): Promise<AccountSendResult> {
  if (!request || !request.recipientUid) {
    // A customer-purpose send with no recipient is refused before any
    // transport call (contract §2: zero messaging calls).
    return { outcome: "failed", detail: "missing_recipient" };
  }
  try {
    const report = await pushToCustomer(
      request.recipientUid,
      request.title,
      request.body,
      // `targetId` seeds the inbox document; the core rewrites the wire data to
      // {purpose, category, recipientUid, ref}, so no id reaches the OS tray.
      { type: request.type, targetId: request.targetId },
      { purpose: request.purpose }
    );
    return accountResultFromPush(report);
  } catch (err) {
    logger.warn("[Support Notifications] Account send failed; persisted message is unaffected", {
      purpose: request.purpose,
      detail: errorMessage(err),
    });
    return { outcome: "unknown", detail: "sender_threw" };
  }
}

/** `notification_dispatch/{purpose}:{stableId}` — the at-most-once ledger key. */
export function notificationAttemptId(purpose: string, stableId: string): string {
  const segment = (value: string) => String(value).replace(/[/\\]/g, "_").slice(0, 200);
  return `${segment(purpose)}:${segment(stableId)}`;
}

export interface AttemptClaimInput {
  readonly purpose: NotificationPurpose;
  readonly stableId: string;
  readonly recipientUid?: string;
  readonly targetId: string;
}

/**
 * Claims the dispatch slot. `create()` is the real dedupe; the get/set form
 * only exists for harnesses whose document reference has no `create`. When the
 * ledger cannot be written we WITHHOLD the send: an unrecorded dispatch could
 * be replayed into a duplicate push, which the contract forbids.
 *
 * Exported so the staff-alert dispatcher reuses THIS ledger (same collection,
 * same key shape) instead of inventing a parallel dedupe store.
 */
export async function claimNotificationAttempt(
  input: AttemptClaimInput
): Promise<"claimed" | "duplicate" | "ledger_unavailable"> {
  const attemptId = notificationAttemptId(input.purpose, input.stableId);
  const record = {
    purpose: input.purpose,
    stableId: input.stableId,
    recipientUid: input.recipientUid ?? null,
    targetId: input.targetId,
    outcome: "pending",
    attemptedAt: FieldValue.serverTimestamp(),
  };
  try {
    const ref = db.collection(NOTIFICATION_DISPATCH_COLLECTION).doc(attemptId);
    const nowMs = Date.now();
    const create = (ref as unknown as { create?: (data: unknown) => Promise<unknown> }).create;
    if (typeof create === "function") {
      try {
        await create.call(ref, record);
        return "claimed";
      } catch (err) {
        if (!isAlreadyExistsError(err)) throw err;
        // Existing row: a CRASHED attempt may be re-claimed once it is stale.
        return (await reclaimStaleAttempt(ref, nowMs)) ? "claimed" : "duplicate";
      }
    }
    const snapshot = await ref.get();
    if (snapshot?.exists) {
      return (await reclaimStaleAttempt(ref, nowMs)) ? "claimed" : "duplicate";
    }
    await ref.set(record);
    return "claimed";
  } catch (err) {
    if (isAlreadyExistsError(err)) return "duplicate";
    logger.warn("[Support Notifications] Dispatch ledger unavailable - send withheld", {
      purpose: input.purpose,
      detail: errorMessage(err),
    });
    return "ledger_unavailable";
  }
}

export async function recordNotificationOutcome(
  purpose: NotificationPurpose,
  stableId: string,
  result: AccountSendResult
): Promise<void> {
  try {
    await db
      .collection(NOTIFICATION_DISPATCH_COLLECTION)
      .doc(notificationAttemptId(purpose, stableId))
      .update({
        outcome: result.outcome,
        ref: result.ref ?? null,
        detail: result.detail ?? null,
        resolvedAt: FieldValue.serverTimestamp(),
      });
  } catch (err) {
    // Observability only: the push already happened (or did not), so a ledger
    // write failure must not turn into a caller-visible error.
    logger.warn("[Support Notifications] Could not record dispatch outcome", {
      purpose,
      detail: errorMessage(err),
    });
  }
}

/**
 * Re-opens a dispatch slot whose recorded outcome is `failed`, for exactly one
 * retry.
 *
 * The at-most-once claim is `create()`-based, so a retry after a failed
 * fan-out would otherwise be a permanent no-op and the page would never be
 * attempted again. A `failed` record PROVES the previous all-or-nothing fan-out
 * delivered nothing, so one retry may flip it back to `pending` and send. Any
 * other outcome (`sent`, `pending`, `unknown`) proves - or may hide - a
 * delivered page and is NEVER re-opened, so a retry cannot page twice. The flip
 * is transactional: concurrent retries race on one document and only one wins.
 */
export async function reclaimFailedNotificationAttempt(
  purpose: NotificationPurpose,
  stableId: string
): Promise<"claimed" | "already_sent" | "duplicate" | "ledger_unavailable"> {
  const attemptId = notificationAttemptId(purpose, stableId);
  const verdictFor = (record: any): "claimed" | "already_sent" | "duplicate" => {
    const outcome = String(record?.outcome || "");
    if (outcome === "failed") return "claimed";
    if (outcome === "sent") return "already_sent";
    return "duplicate";
  };
  try {
    const ref = db.collection(NOTIFICATION_DISPATCH_COLLECTION).doc(attemptId);
    if (db && typeof (db as any).runTransaction === "function") {
      return await (db as any).runTransaction(async (tx: any) => {
        const snap = await tx.get(ref);
        if (!snap?.exists) return "duplicate";
        const verdict = verdictFor(snap.data());
        if (verdict !== "claimed") return verdict;
        tx.update(ref, {
          outcome: "pending",
          retriedAt: FieldValue.serverTimestamp(),
        });
        return "claimed";
      });
    }
    const snap = await ref.get();
    if (!snap?.exists) return "duplicate";
    const verdict = verdictFor(snap.data());
    if (verdict !== "claimed") return verdict;
    await ref.update({ outcome: "pending", retriedAt: FieldValue.serverTimestamp() });
    return "claimed";
  } catch (err) {
    logger.warn("[Support Notifications] Dispatch ledger retry claim unavailable", {
      purpose,
      detail: errorMessage(err),
    });
    return "ledger_unavailable";
  }
}

interface StableDispatchInput
  extends Omit<AttemptClaimInput, "purpose" | "recipientUid"> {
  readonly purpose: CustomerPurpose;
  readonly recipientUid: string;
  readonly title: string;
  readonly body: string;
  readonly type: string;
}

async function dispatchStable(input: StableDispatchInput): Promise<SupportNotificationOutcome> {
  const claim = await claimNotificationAttempt(input);
  const attemptId = notificationAttemptId(input.purpose, input.stableId);
  if (claim !== "claimed") {
    return { dispatched: false, attemptId, reason: claim };
  }
  const result = await dispatchCustomerAccountNotification({
    purpose: input.purpose,
    recipientUid: input.recipientUid,
    targetId: input.targetId,
    type: input.type,
    title: input.title,
    body: input.body,
  });
  await recordNotificationOutcome(input.purpose, input.stableId, result);
  return { dispatched: true, attemptId, result };
}

export interface SupportReplyNotificationInput {
  readonly ticketId: string;
  readonly customerId?: string;
  /** Persisted timeline author (`caller.uid` when a verified caller exists). */
  readonly authorUid: string;
  /** Persisted timeline author role — the server-derived `caller.role`. */
  readonly authorRole: string;
  /** Stable id of the persisted message this push announces. */
  readonly messageId: string;
}

/** Staff reply ⇒ one `supportReplies` push. Self-reply ⇒ none. */
export async function notifySupportReply(
  input: SupportReplyNotificationInput
): Promise<SupportNotificationOutcome> {
  try {
    if (!input.customerId) return { dispatched: false, attemptId: null, reason: "no_recipient" };
    if (!input.messageId) return { dispatched: false, attemptId: null, reason: "no_stable_id" };
    // A customer writing on their own ticket is not a "reply to the customer".
    if (input.authorUid === input.customerId) {
      return { dispatched: false, attemptId: null, reason: "self_reply" };
    }
    if (!isSupportStaffRole(input.authorRole)) {
      return { dispatched: false, attemptId: null, reason: "not_staff" };
    }
    return await dispatchStable({
      purpose: SUPPORT_PURPOSE,
      stableId: input.messageId,
      recipientUid: input.customerId,
      targetId: input.ticketId,
      type: "support_reply",
      title: SUPPORT_REPLY_TITLE,
      body: SUPPORT_REPLY_BODY,
    });
  } catch (err) {
    logger.warn("[Support Notifications] Reply push skipped", { detail: errorMessage(err) });
    return { dispatched: false, attemptId: null, reason: "ledger_unavailable" };
  }
}

export interface SupportEscalationNotificationInput {
  readonly ticketId: string;
  readonly customerId?: string;
  readonly targetTier: string;
  /** Stable id of the persisted escalation transition. */
  readonly transitionId: string;
}

/** Customer-visible escalation notice (generic copy; tier is never exposed). */
export async function notifySupportEscalation(
  input: SupportEscalationNotificationInput
): Promise<SupportNotificationOutcome> {
  try {
    if (!input.customerId) return { dispatched: false, attemptId: null, reason: "no_recipient" };
    if (!input.transitionId) return { dispatched: false, attemptId: null, reason: "no_stable_id" };
    return await dispatchStable({
      purpose: SUPPORT_PURPOSE,
      stableId: input.transitionId,
      recipientUid: input.customerId,
      targetId: input.ticketId,
      type: "ticket_escalated",
      title: SUPPORT_ESCALATION_TITLE,
      body: SUPPORT_ESCALATION_BODY,
    });
  } catch (err) {
    logger.warn("[Support Notifications] Escalation push skipped", { detail: errorMessage(err) });
    return { dispatched: false, attemptId: null, reason: "ledger_unavailable" };
  }
}

export interface SupportResolutionNotificationInput {
  readonly ticketId: string;
  readonly customerId?: string;
  readonly refunded: boolean;
  /** Stable id of the persisted resolution transition. */
  readonly transitionId: string;
}

/** Resolution notice. Copy drops the ticket number (contract §10). */
export async function notifySupportResolution(
  input: SupportResolutionNotificationInput
): Promise<SupportNotificationOutcome> {
  try {
    if (!input.customerId) return { dispatched: false, attemptId: null, reason: "no_recipient" };
    if (!input.transitionId) return { dispatched: false, attemptId: null, reason: "no_stable_id" };
    return await dispatchStable({
      purpose: SUPPORT_PURPOSE,
      stableId: input.transitionId,
      recipientUid: input.customerId,
      targetId: input.ticketId,
      type: "ticket_resolved",
      title: SUPPORT_RESOLUTION_TITLE,
      body: supportResolutionBody(input.refunded),
    });
  } catch (err) {
    logger.warn("[Support Notifications] Resolution push skipped", { detail: errorMessage(err) });
    return { dispatched: false, attemptId: null, reason: "ledger_unavailable" };
  }
}
