import { sendFcmMessage } from "../notifications/fcmClient";
import { TRUSTED_SERVER_ACTOR } from "../notifications/sendGate";
import { truncatePushText, buildParityExtras } from "../notifications/templates";
import {
  claimNotificationAttempt,
  reclaimFailedNotificationAttempt,
  recordNotificationOutcome,
  STAFF_ALERT_PURPOSE,
} from "./supportNotifications";

export type EscalationLevelCode = "L1_STORE" | "L2_REGIONAL" | "L3_EXECUTIVE";

/** Alert flavour: an escalation transition or a customer reply needing staff. */
export type TicketStaffAlertKind = "escalation" | "customer_reply";

/**
 * What one alert dispatch proved.
 *
 * `sent` = this call delivered the whole fan-out; `already_sent` = the shared
 * ledger records a previous full delivery; `unresolved` = a ledger record
 * exists but does not prove delivery (withheld, never re-sent); and
 * `ledger_unavailable` = the claim could not be written, so nothing was sent.
 * Callers that hold a retry marker clear it only for `sent`/`already_sent`.
 */
export type TicketStaffAlertOutcome =
  | "sent"
  | "already_sent"
  | "unresolved"
  | "ledger_unavailable";

export interface TicketAlertPayload {
  ticketId: string;
  ticketNumber: string;
  /** Accepted for source compatibility; NEVER rendered (PII paste risk). */
  subject?: string;
  branchId?: string;
  escalationLevel: EscalationLevelCode;
  reason?: string;
  /** Alert flavour; defaults to "escalation" (historical payload shape). */
  kind?: TicketStaffAlertKind;
  /**
   * Stable id of the persisted event this alert announces (message id,
   * escalation transition id). When present the alert is at-most-once through
   * the shared `notification_dispatch` ledger.
   */
  stableId?: string;
  /**
   * Retry mode (scheduler): a ledger record whose outcome is `failed` may be
   * re-claimed exactly once, because a failed all-or-nothing fan-out delivered
   * nothing. Any other recorded outcome is never re-sent.
   */
  retryFailed?: boolean;
}

/**
 * Maps the ticket's 3-tier ladder onto the alert routing levels.
 * branch -> L1_STORE, brand_support -> L2_REGIONAL, developer_team -> L3.
 */
export function escalationLevelForTier(tier: unknown): EscalationLevelCode {
  if (tier === "developer_team") return "L3_EXECUTIVE";
  if (tier === "brand_support") return "L2_REGIONAL";
  return "L1_STORE";
}

/**
 * Pure topic routing for escalation levels — exported so tests pin the exact
 * topics production pages (a drift here pages the wrong humans silently).
 *
 * W10-R5-F2: the branchless L1 fallback used to be `branch_general_tickets`,
 * which is NOT part of the subscriber vocabulary at all
 * (`notifications/topics.ts` `filterSubscribableTopics` admits only
 * `branch_<id>_orders`/`branch_<id>_tickets`, `regional_managers`,
 * `superadmins` and `tickets_escalated`). FCM still ACKed the publish, so the
 * dispatcher reported `sent`, the customer-reply retry marker was cleared, and
 * the page went to a topic no device could ever hold — a silently dropped
 * alert for exactly the tickets with no branch staff to notice it. A branchless
 * alert now rides the same cross-branch fan-out the reminder scheduler's
 * `publishTicketAlert` already uses for every ticket, which brand/support/
 * regional devices DO subscribe to.
 */
export function resolveEscalationTopic(
  escalationLevel: EscalationLevelCode,
  branchId?: string
): string {
  if (escalationLevel === "L1_STORE") {
    return branchId ? `branch_${branchId}_tickets` : "tickets_escalated";
  }
  if (escalationLevel === "L2_REGIONAL") {
    return "regional_managers";
  }
  return "superadmins";
}

/**
 * Generic, PII-free copy. The ticket number is the only identifier rendered;
 * the subject and any customer/staff free text stay in Firestore (H17).
 *
 * The escalation copy deliberately makes NO minute claims: the previous
 * "15m"/"60m" text had drifted from the live tier clocks (branch 60m,
 * brand_support +120m, developer_team +240m) and contradicted the SLA that
 * actually escalated the ticket.
 */
function staffAlertCopy(
  kind: TicketStaffAlertKind,
  escalationLevel: EscalationLevelCode,
  ticketNumber: string,
  branchId?: string
): { title: string; body: string } {
  if (kind === "customer_reply") {
    return {
      title: `Customer replied: ${ticketNumber}`,
      body: branchId
        ? `A customer replied to a support ticket at branch ${branchId} — open Tickets to view.`
        : `A customer replied to a support ticket — open Tickets to view.`,
    };
  }
  if (escalationLevel === "L1_STORE") {
    return {
      title: `New support ticket ${ticketNumber}`,
      body: branchId
        ? `New issue reported at branch ${branchId} — open Tickets to view.`
        : `New support ticket reported — open Tickets to view.`,
    };
  }
  if (escalationLevel === "L2_REGIONAL") {
    return {
      title: `SLA escalation (L2): ${ticketNumber}`,
      body: `Unresolved past the regional SLA window. Escalated to Regional Operations — open Tickets to view.`,
    };
  }
  return {
    title: `Critical SLA escalation (L3): ${ticketNumber}`,
    body: `Unresolved past the executive SLA window. Escalated to Brand Executives — open Tickets to view.`,
  };
}

/**
 * Dispatches high-priority multicast/topic FCM alerts across 3-tier escalation topics.
 *
 * B5-S1 (H17): push copy carries NO free-text subject — reporters paste phones
 * and addresses into subjects, and unbounded text truncates mid-word on trays.
 * `payload.subject` is accepted for source compatibility but NEVER rendered;
 * full detail rides in data.ticketId (open Tickets to read it). Bodies are
 * server-truncated (~120ch) and shipped with shared apns+webpush parity (H34).
 *
 * Delivery is all-or-nothing (mirrors the reminder scheduler): a partial fan-out
 * rejects, so the caller's ledger outcome is never recorded as delivered while
 * one team was silently unpaged. With a `stableId` the alert is claimed in the
 * shared dispatch ledger BEFORE any send, so a retry cannot double-page.
 */
export async function dispatchTicketEscalationAlert(
  payload: TicketAlertPayload
): Promise<TicketStaffAlertOutcome> {
  const { ticketId, ticketNumber, branchId, escalationLevel, reason } = payload;
  const kind: TicketStaffAlertKind = payload.kind ?? "escalation";
  const { title, body } = staffAlertCopy(kind, escalationLevel, ticketNumber, branchId);
  const safeBody = truncatePushText(body);

  const data: Record<string, string> =
    kind === "customer_reply"
      ? {
          type: "ticket_customer_reply",
          ticketId,
          ticketNumber,
          // The inbox/deep-link target is the ticket itself.
          targetId: ticketId,
          // Tap scoping when the branch is known (partner opens this branch).
          ...(branchId ? { branchId: String(branchId) } : {}),
        }
      : {
          type: "ticket_escalated",
          ticketId,
          ticketNumber,
          escalationLevel,
          reason: reason || "",
          ...(branchId ? { branchId: String(branchId) } : {}),
        };

  // Deferred jobs: nothing is sent until (and unless) the ledger claim below
  // succeeds. Eager sends would page first and dedupe afterwards.
  const jobs: Array<() => Promise<unknown>> = [];
  // EVERY fan-out copy carries the on-device updates channel: the copies that
  // used to send `{ priority: "high" }` alone (tickets_escalated + the L2/L3
  // branch copy) fell back to the manifest default channel on Android, which
  // need not be the partner app's operational channel/sound. The channel ID
  // below is created by the partner app's pushNotifications (and matches the
  // customer app's manifest default); the old tickets_alerts ID exists
  // nowhere — Android silently drops it.
  const topicJob = (topic: string) => () =>
    sendFcmMessage(
      {
        topic,
        notification: { title, body: safeBody },
        data,
        android: {
          priority: "high",
          notification: {
            sound: "default",
            channelId: "burgonomics_updates_channel",
          },
        },
        // Shared iOS/Web parity (H34): same title/body, no badge on shared
        // staff topic terminals.
        ...buildParityExtras(title, safeBody),
      },
      { purpose: "operational", actor: TRUSTED_SERVER_ACTOR }
    );

  // 1. The precise tier topic (regional_managers / superadmins / branch).
  // W10-R5-F2: the fan-out is a SET of topics, not an ordered list. A
  // branchless L1 alert now resolves to `tickets_escalated`, which step 2 also
  // targets, and publishing the same message twice to one topic would
  // double-page every subscriber of it.
  const topics = new Set<string>();
  topics.add(resolveEscalationTopic(escalationLevel, branchId));

  // 2. Escalations also go to the shared `tickets_escalated` topic the
  //    inactivity scheduler targets, so the generic staff fan-out never
  //    depends on a device having subscribed to a tier topic. Duplicate
  //    delivery is accepted (the scheduler makes the same trade): an extra
  //    push is cheaper than a silently unpaged team.
  if (kind === "escalation") {
    topics.add("tickets_escalated");
  }

  // 3. Also notify the specific branch topic for L2/L3 so local managers stay
  //    in sync. MUST be the suffixed form: bare `branch_<id>` has zero
  //    subscribers (the subscribe allowlist only permits branch_*_orders/tickets).
  if (branchId && (escalationLevel === "L2_REGIONAL" || escalationLevel === "L3_EXECUTIVE")) {
    topics.add(`branch_${branchId}_tickets`);
  }

  for (const topic of topics) jobs.push(topicJob(topic));

  const deliverAll = async (): Promise<void> => {
    const results = await Promise.allSettled(jobs.map((job) => job()));
    // `sendFcmMessage` resolves `false` (it does not always reject) when the
    // transport fails, so a fulfilled `false` counts as a failure too.
    const allDelivered = results.every(
      (r) => r.status === "fulfilled" && (r as PromiseFulfilledResult<unknown>).value !== false
    );
    if (!allDelivered) {
      throw new Error("ticket staff alert delivery incomplete: at least one topic attempt failed");
    }
  };

  if (!payload.stableId) {
    await deliverAll();
    return "sent";
  }

  const claim = await claimNotificationAttempt({
    purpose: STAFF_ALERT_PURPOSE,
    stableId: payload.stableId,
    // Topic broadcast: no single recipient, no inbox row.
    targetId: ticketId,
  });
  if (claim === "ledger_unavailable") {
    // Send withheld, exactly like the customer notification path.
    return "ledger_unavailable";
  }
  if (claim === "duplicate") {
    if (!payload.retryFailed) return "unresolved";
    // A FAILED fan-out delivered nothing, so exactly one retry may re-open it;
    // a sent/pending record must never be re-sent (that would page twice).
    const retry = await reclaimFailedNotificationAttempt(
      STAFF_ALERT_PURPOSE,
      payload.stableId
    );
    if (retry === "already_sent") return "already_sent";
    if (retry === "ledger_unavailable") return "ledger_unavailable";
    if (retry !== "claimed") return "unresolved";
  }
  try {
    await deliverAll();
    await recordNotificationOutcome(STAFF_ALERT_PURPOSE, payload.stableId, {
      outcome: "sent",
      detail: "topic_fanout",
    });
    return "sent";
  } catch (err) {
    await recordNotificationOutcome(STAFF_ALERT_PURPOSE, payload.stableId, {
      outcome: "failed",
      detail: "topic_delivery_incomplete",
    });
    throw err;
  }
}

/**
 * Dispatches a reminder notification to branch staff for tickets open >60m.
 * PII-free (H17): generic copy + data-only IDs, server-truncated.
 */
export async function dispatchTicketReminderAlert(payload: {
  ticketId: string;
  ticketNumber: string;
  subject: string;
  branchId: string;
}): Promise<void> {
  const { ticketId, ticketNumber, branchId } = payload;
  const topic = `branch_${branchId}_tickets`;
  const title = `Action required: ${ticketNumber}`;
  const body = truncatePushText(
    `Ticket open for over 60 minutes without resolution — open Tickets to view.`
  );

  // Staff alert ⇒ `operational` purpose from trusted server context. A gate
  // refusal (or transport failure) is logged, never thrown into the caller's
  // scheduler flow.
  try {
    await sendFcmMessage(
      {
        topic,
        notification: { title, body },
        data: {
          type: "ticket_reminder",
          ticketId,
          ticketNumber,
          // Tap scoping: open this ticket in THIS branch's context.
          branchId: String(branchId),
        },
        android: {
          priority: "high",
          notification: {
            // Must match a channel created on device
            // (burgonomics_updates_channel) — see topicJob above.
            sound: "default",
            channelId: "burgonomics_updates_channel",
          },
        },
        ...buildParityExtras(title, body),
      },
      { purpose: "operational", actor: TRUSTED_SERVER_ACTOR }
    );
  } catch (err: any) {
    console.warn("[Tickets] Reminder push blocked or failed (non-blocking):", err?.message || err);
  }
}
