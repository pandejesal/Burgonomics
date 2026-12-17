import { db } from "../../core/firebase";
import { FieldValue } from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import { truncatePushText, buildParityExtras } from "../notifications/templates";
import { sendFcmMessage } from "../notifications/fcmClient";
import { TRUSTED_SERVER_ACTOR } from "../notifications/sendGate";
import {
  dispatchTicketEscalationAlert,
  escalationLevelForTier,
} from "./notificationDispatcher";

export type TicketEscalationTier = "branch" | "brand_support" | "developer_team";

/**
 * Canonical escalation ladder (upward-only). Shared with the ticket service so
 * a staff escalation cannot move a ticket backwards down this list.
 */
export const TICKET_TIER_ORDER: TicketEscalationTier[] = [
  "branch",
  "brand_support",
  "developer_team",
];

/**
 * Rank of a tier in the canonical ladder, or `null` when the value is not a
 * known tier. Unknown tiers are never guessed a position.
 */
export function ticketTierRank(tier: unknown): number | null {
  if (typeof tier !== "string") return null;
  const index = TICKET_TIER_ORDER.indexOf(tier as TicketEscalationTier);
  return index === -1 ? null : index;
}

const TIER_WAIT_MS: Record<TicketEscalationTier, number> = {
  branch: 60 * 60 * 1000, // 60 min: branch must resolve
  brand_support: 2 * 60 * 60 * 1000, // +120 min: brand support must resolve
  developer_team: 4 * 60 * 60 * 1000, // +240 min: developer team (final tier)
};
const ESCALATED_TOPIC = "tickets_escalated";

/**
 * Determines the current active tier for a still-unresolved ticket.
 * If assignedTo.tier is absent/invalid, defaults to branch.
 */
export function currentTier(ticket: any): TicketEscalationTier {
  const tier = ticket?.assignedTo?.tier;
  return TICKET_TIER_ORDER.includes(tier) ? (tier as TicketEscalationTier) : "branch";
}

/**
 * Durable alert-delivery state for an escalation, kept SEPARATE from the
 * escalation's idempotency marker (the stable timeline event id).
 *
 * The tier change + timeline event commit atomically, before the FCM alert
 * is attempted. Keying "alert already handled" off the timeline event meant
 * a failed send suppressed every later tick (`alreadyRecorded` → skip) and
 * the escalation went out silently. Instead the escalation transaction also
 * stamps `pendingEscalationAlertId`/`pendingEscalationTier`; the marker is
 * cleared (and `escalationAlertSentEventId` stamped) ONLY after a fulfilled
 * send, so a failed alert is retried on a later tick without re-escalating.
 * A missing/invalid pending tier falls back to the ticket's current tier —
 * the escalation transaction already moved the ticket onto the target tier.
 * When both are known the HIGHER tier wins: a manual upward escalation
 * between the failed send and this retry must page the higher tier's team,
 * not the stale pending tier; and a tier lost/reset on the ticket must not
 * downgrade the alert for an escalation that already committed higher.
 */
export function pendingEscalationAlert(
  ticket: any
): { eventId: string; targetTier: TicketEscalationTier } | null {
  const eventId = ticket?.pendingEscalationAlertId;
  if (typeof eventId !== "string" || eventId.length === 0) return null;
  const pendingTier = ticket?.pendingEscalationTier;
  const pendingRank = ticketTierRank(pendingTier);
  const current = currentTier(ticket);
  const currentRank = ticketTierRank(current) ?? 0;
  const targetTier =
    pendingRank !== null && pendingRank > currentRank
      ? (pendingTier as TicketEscalationTier)
      : current;
  return { eventId, targetTier };
}

/**
 * Durable retry marker for the staff page that announces a CUSTOMER reply.
 *
 * `addTicketMessage` writes `pendingCustomerReplyAlertId = messageId` in the
 * same transaction as the message, because the post-commit dispatch is
 * fire-once: a transport failure would otherwise lose the staff page with no
 * record that it was owed. The scheduler retries it against the shared
 * `notification_dispatch` ledger (same stable id) and clears the marker only
 * after a full fan-out is proven.
 */
export function pendingCustomerReplyAlert(ticket: any): string | null {
  const eventId = ticket?.pendingCustomerReplyAlertId;
  return typeof eventId === "string" && eventId.length > 0 ? eventId : null;
}

/**
 * Clears the customer-reply retry marker, conditional on it still naming THIS
 * message: a newer customer reply (concurrent write) must never lose its
 * marker to a stale successful send.
 */
export async function clearPendingCustomerReplyAlert(
  ref: any,
  eventId: string
): Promise<void> {
  const cleared = {
    pendingCustomerReplyAlertId: null,
    updatedAt: FieldValue.serverTimestamp(),
  };
  if (db && typeof (db as any).runTransaction === "function") {
    await db.runTransaction(async (tx: any) => {
      const freshSnap = await tx.get(ref);
      if (!freshSnap.exists) return;
      if ((freshSnap.data() || {}).pendingCustomerReplyAlertId !== eventId) return;
      tx.set(ref, cleared, { merge: true });
    });
    return;
  }
  await ref.update(cleared);
}

/** Best-effort millis for Firestore Timestamps, epoch numbers, and ISO strings; null when unparseable. */
function parseActivityMillis(value: any): number | null {
  if (value == null) return null;
  if (typeof value?.toMillis === "function") {
    const ms = value.toMillis();
    return typeof ms === "number" && Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const ms = new Date(value).getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

/**
 * Ticket activity clock: `lastActivityAt` when parseable, else the
 * `createdAt`-derived instant, else 0. Never `now` — an unparseable clock
 * fell back to now previously, making inactivity 0 and silently disabling
 * escalation forever; 0 makes an unknown-age ticket maximally overdue.
 */
function ticketActivityMillis(ticket: any): number {
  const createdFallback = parseActivityMillis(ticket?.createdAt) ?? 0;
  if (ticket?.lastActivityAt == null) return createdFallback;
  return parseActivityMillis(ticket.lastActivityAt) ?? createdFallback;
}

/**
 * Returns the tier the ticket should be escalated to given how long it has
 * been sitting without an update, or null if no further escalation applies.
 */
export function nextTierForInactivity(ticket: any, nowMillis: number): TicketEscalationTier | null {
  const tier = currentTier(ticket);
  const idx = TICKET_TIER_ORDER.indexOf(tier);
  if (idx >= TICKET_TIER_ORDER.length - 1) return null; // already at final tier

  // Compute when the current tier's clock started: from lastActivityAt if
  // parseable, otherwise from createdAt, otherwise 0. Accepts Timestamp
  // objects, epoch numbers, and ISO strings — writers disagree on shape, and
  // an unparseable clock must not silently disable escalation (it did:
  // unknown shapes fell to Date.now()).
  const lastActivity = ticketActivityMillis(ticket);
  const waitMs = TIER_WAIT_MS[tier];

  if (nowMillis - lastActivity >= waitMs) {
    return TICKET_TIER_ORDER[idx + 1];
  }
  return null;
}

/**
 * Publishes an FCM escalation/reminder alert on the shared tickets_escalated
 * topic and the branch topic, so the right tier & branch staff get paged.
 */
async function publishTicketAlert(params: {
  ticket: any;
  ticketId: string;
  title: string;
  body: string;
  dataType: string;
}) {
  const { ticket, ticketId, title, body, dataType } = params;
  const branchId = ticket?.branchId;
  const attempts: Array<Promise<unknown>> = [];
  // PII-free generic copy only (H17) + server truncate backstop (~120ch).
  const safeBody = truncatePushText(body);

  // Staff topic alerts ⇒ `operational` purpose from trusted server context
  // (contract §2). Raw `messaging.send` outside sendGate/fcmClient is no
  // longer permitted; gate refusals reject and are counted by allSettled.
  // Tap scoping + on-device channel for BOTH copies: branchId rides in data
  // whenever the ticket names its branch (the global copy included, so a
  // support/regional tap opens the right branch context), and every copy
  // targets burgonomics_updates_channel — the channel the partner app
  // creates. Priority-only android blocks fell back to whatever manifest
  // default the device happened to carry.
  const alertData: Record<string, string> = {
    type: dataType,
    ticketId: String(ticketId),
    ticketNumber: ticket?.ticketNumber || "",
    ...(branchId ? { branchId: String(branchId) } : {}),
  };
  const alertAndroid = {
    priority: "high" as const,
    notification: {
      sound: "default",
      channelId: "burgonomics_updates_channel",
    },
  };

  attempts.push(
    sendFcmMessage(
      {
        topic: ESCALATED_TOPIC,
        notification: { title, body: safeBody },
        data: alertData,
        android: alertAndroid,
        ...buildParityExtras(title, safeBody),
      },
      { purpose: "operational", actor: TRUSTED_SERVER_ACTOR }
    )
  );

  if (branchId) {
    // Suffixed form only — bare branch topics have zero subscribers (see
    // /notifications/subscribe allowlist).
    attempts.push(
      sendFcmMessage(
        {
          topic: `branch_${branchId}_tickets`,
          notification: { title, body: safeBody },
          data: alertData,
          android: alertAndroid,
          ...buildParityExtras(title, safeBody),
        },
        { purpose: "operational", actor: TRUSTED_SERVER_ACTOR }
      )
    );
  }

  const results = await Promise.allSettled(attempts);
  // A total send failure looked like a delivered reminder and
  // `branchReminderSent` was stamped true. `sendFcmMessage` resolves `false`
  // (it does not always reject) when the transport fails, so a fulfilled
  // `false` must count as a failure too. Throw when NOTHING was delivered so
  // the caller's rejected branch leaves the flag unset and the next tick
  // retries.
  // Partial delivery is likewise NOT delivery: the two topics page different
  // staff (escalation topic vs branch staff). Counting one landed topic as
  // "sent" cleared the pending marker / stamped the reminder flag while the
  // other team was never paged — and no later tick retried it. Require EVERY
  // attempt to land; a retry re-sends both topics (a duplicate push to the
  // topic that landed is cheaper than a silently unpaged team).
  const allDelivered = results.every(
    (r) => r.status === "fulfilled" && (r as PromiseFulfilledResult<unknown>).value !== false
  );
  if (attempts.length > 0 && !allDelivered) {
    const firstRejected = results.find(
      (r): r is PromiseRejectedResult => r.status === "rejected"
    );
    const reason = firstRejected?.reason ?? "partial push delivery: at least one topic attempt failed";
    throw reason instanceof Error ? reason : new Error(String(reason));
  }
}

/**
 * 3-Tier Automatic Ticket Escalation Worker
 * Runs every 15 minutes. Unresolved tickets automatically climb the ladder:
 *   branch (60min) -> brand_support (120min) -> developer_team (240min, final).
 * Each hop publishes on the `tickets_escalated` FCM topic and updates the ticket.
 */
export async function checkTicketInactivityReminders(): Promise<{
  remindedCount: number;
}> {
  // Any ticket still awaiting resolution: open, escalated, OR in_progress.
  //
  // `in_progress` is load-bearing. `addTicketMessage` flips a ticket to
  // `in_progress` the moment STAFF reply (tickets.service.ts), so the previous
  // ["open","escalated"] pair silently removed every human-touched ticket from
  // this scan: no reminder, no escalation, and no path back in, even far past
  // the tier SLA. A staff reply is activity, not a resolution - the
  // `lastActivityAt` clock below already re-bases, so a reply legitimately
  // delays the next hop instead of cancelling the whole ladder.
  //
  // Ordered oldest-first: beyond the 100-doc cap the most overdue tickets
  // escalate first (an unordered limit could starve old tickets forever).
  // Requires the (status, createdAt) composite in firestore.indexes.json.
  //
  // Keyset-page past terminal rows: unresolved tickets already at the final
  // tier can never escalate (`nextTierForInactivity` returns null), so under
  // a single oldest-first `limit(100)` they would permanently occupy the
  // whole scan window and starve every newer ticket behind them. Page with
  // `startAfter` until 100 actionable (non-final-tier) candidates are
  // collected or the result set ends, preserving the per-run cap while
  // guaranteeing final-tier rows never consume it. Filtering in memory (via
  // `currentTier`, the engine's own source of truth) rather than with a tier
  // inequality keeps new tickets — which have `assignedTo.tier` but no
  // `escalationTier` yet — in the scan on the existing index.
  const PAGE_SIZE = 100;
  const MAX_CANDIDATES = 100;
  const FINAL_TIER = TICKET_TIER_ORDER[TICKET_TIER_ORDER.length - 1];
  const candidateDocs: any[] = [];
  const seenDocIds = new Set<string>();
  let cursorDoc: any = undefined;
  while (candidateDocs.length < MAX_CANDIDATES) {
    let query: any = db
      .collection("support_tickets")
      .where("status", "in", ["open", "escalated", "in_progress"])
      .orderBy("createdAt", "asc")
      .limit(PAGE_SIZE);
    if (cursorDoc && typeof query.startAfter === "function") {
      query = query.startAfter(cursorDoc);
    }
    const page = await query.get();
    const pageDocs: any[] = page?.docs ?? [];
    if (pageDocs.length === 0) break;
    let sawNewDoc = false;
    for (const doc of pageDocs) {
      if (seenDocIds.has(doc.id)) continue;
      seenDocIds.add(doc.id);
      sawNewDoc = true;
      // Final-tier tickets can never escalate again, but one whose escalation
      // alert is still pending (failed send on the tick that committed the
      // tier change) must stay in the scan so the alert is retried — the
      // branch → brand_support → developer_team hop lands ON the final tier.
      // A pending CUSTOMER-REPLY alert is retried for the same reason.
      if (
        currentTier(doc.data()) === FINAL_TIER &&
        !pendingEscalationAlert(doc.data()) &&
        !pendingCustomerReplyAlert(doc.data())
      ) {
        continue;
      }
      candidateDocs.push(doc);
      if (candidateDocs.length >= MAX_CANDIDATES) break;
    }
    // No progress (e.g. a query double without `startAfter` replaying the
    // first page) must terminate, not spin.
    if (!sawNewDoc) break;
    if (pageDocs.length < PAGE_SIZE) break;
    const lastDoc = pageDocs[pageDocs.length - 1];
    if (cursorDoc && lastDoc.id === cursorDoc.id) break;
    cursorDoc = lastDoc;
  }

  const now = Date.now();
  let remindedCount = 0;
  const escalationEvents: Array<{ doc: any; targetTier: TicketEscalationTier }> = [];

  // Collect-then-flush: the old code awaited 1 write + up to 2 FCM sends per
  // ticket serially (100 tickets × ~500ms ≈ 60s, risking scheduler overrun).
  // Writes commit per ticket (isolated failures, logged + continued — see
  // commitTicketWrite); alerts fan out concurrently with allSettled so one
  // slow send never blocks the rest.
  // Per-ticket writes (one batch per ticket, below): a single bad ticket must
  // never starve the rest of the scan. The old one-batch-for-all commit meant
  // one failing update rejected every escalation AND suppressed every alert.
  const failures: Array<{ ticketId: string; message: string }> = [];
  const commitTicketWrite = async (ref: any, payload: Record<string, any>): Promise<void> => {
    if (db && typeof (db as any).batch === "function") {
      const ticketBatch = (db as any).batch();
      ticketBatch.update(ref, payload);
      await ticketBatch.commit();
      return;
    }
    await ref.update(payload);
  };
  const alertJobs: Array<() => Promise<unknown>> = [];
  // Loop: reminder "sent" flags must only land when their alert actually
  // went out. The old code committed the flag in the pre-batch, so a failed
  // (or crashed-after-commit) send was never retried — silent escalation.
  // Escalation status flips stay pre-committed (time-based truth); reminder
  // flags ride a follow-up batch keyed to fulfilled sends.
  const reminderFlagRefs: Array<{ ref: any; jobIndex: number }> = [];
  // Escalation alerts are NOT flagged pre-send: clearing the pending marker
  // is keyed to this jobIndex + eventId and only runs on a fulfilled send
  // (see the allSettled pass below), so failures retry on the next tick.
  const escalationAlertFlagRefs: Array<{ ref: any; jobIndex: number; eventId: string }> = [];
  // Same for the customer-reply retry marker: cleared only when the dispatch
  // proved a full fan-out (or the ledger already recorded one).
  const customerReplyAlertFlagRefs: Array<{ ref: any; jobIndex: number; eventId: string }> = [];
  const queueEscalationAlert = (args: {
    ticketSnapshot: any;
    ticketId: string;
    ref: any;
    targetTier: TicketEscalationTier;
    eventId: string;
  }) => {
    const tierLabel = args.targetTier.replace("_", " ");
    escalationAlertFlagRefs.push({
      ref: args.ref,
      jobIndex: alertJobs.length,
      eventId: args.eventId,
    });
    alertJobs.push(() =>
      publishTicketAlert({
        ticket: args.ticketSnapshot,
        ticketId: args.ticketId,
        title: `Escalated: ${args.ticketSnapshot?.ticketNumber || args.ticketId}`,
        // No free-text subject on the push (PII paste risk) — branch-first.
        body: `Ticket auto-escalated to ${tierLabel} for lack of activity — open Tickets to view.`,
        dataType: "ticket_escalated",
      })
    );
  };
  // Clears the pending marker ONLY if it still names this escalation: a
  // newer pending alert (concurrent tick) must never be wiped by a stale
  // fulfilled send. Failure leaves the marker in place for the next tick.
  const clearEscalationAlertPending = async (ref: any, eventId: string): Promise<void> => {
    const cleared = {
      pendingEscalationAlertId: null,
      pendingEscalationTier: null,
      escalationAlertSentEventId: eventId,
      lastEscalationAlertSentAt: FieldValue.serverTimestamp(),
    };
    if (db && typeof (db as any).runTransaction === "function") {
      await db.runTransaction(async (tx: any) => {
        const freshSnap = await tx.get(ref);
        if (!freshSnap.exists) return;
        const freshTicket = freshSnap.data() || {};
        if (freshTicket.pendingEscalationAlertId !== eventId) return;
        tx.set(ref, cleared, { merge: true });
      });
      return;
    }
    await commitTicketWrite(ref, cleared);
  };

  for (const doc of candidateDocs) {
    const ticket = doc.data();

    // Retry an undelivered staff page for a customer reply. The message (and
    // this marker) committed earlier; the ledger's stable id dedupes, and a
    // recorded `failed` fan-out is the only record a retry may re-open. Never
    // blocks the escalation math below: both may be owed on one ticket.
    const pendingReplyAlert = pendingCustomerReplyAlert(ticket);
    if (pendingReplyAlert) {
      customerReplyAlertFlagRefs.push({
        ref: doc.ref,
        jobIndex: alertJobs.length,
        eventId: pendingReplyAlert,
      });
      alertJobs.push(() =>
        dispatchTicketEscalationAlert({
          ticketId: doc.id,
          ticketNumber: ticket.ticketNumber || doc.id,
          branchId: ticket.branchId,
          escalationLevel: escalationLevelForTier(currentTier(ticket)),
          kind: "customer_reply",
          stableId: pendingReplyAlert,
          retryFailed: true,
        })
      );
      remindedCount++;
    }

    // Retry an undelivered escalation alert BEFORE any tier math. The tier
    // change + timeline event already committed on an earlier tick (that is
    // what the pending marker records), so re-escalating here would
    // double-escalate; and deferring the next hop until this alert lands
    // keeps at most one undelivered escalation alert per ticket.
    const pendingAlert = pendingEscalationAlert(ticket);
    if (pendingAlert) {
      queueEscalationAlert({
        ticketSnapshot: ticket,
        ticketId: doc.id,
        ref: doc.ref,
        targetTier: pendingAlert.targetTier,
        eventId: pendingAlert.eventId,
      });
      remindedCount++;
      continue;
    }

    const targetTier = nextTierForInactivity(ticket, now);

    if (targetTier) {
      const tierLabel = targetTier.replace("_", " ");
      // Idempotent SLA row: a stable id PLUS a timestamp derived from the
      // ticket's own last-activity instant (not wall-clock at write time), so
      // a retry or a concurrent second run produces a deep-equal timeline
      // element and Firestore's arrayUnion dedupes it instead of appending a
      // duplicate row.
      const stableEventId = `auto_esc_${doc.id}_${currentTier(ticket)}_${targetTier}`;
      const alreadyRecorded = Array.isArray(ticket.timeline)
        ? ticket.timeline.some((entry: any) => entry?.id === stableEventId)
        : false;
      // Already-recorded WITH a pending marker never reaches here (retried
      // above). Recorded with NO marker means the alert was delivered (or
      // predates markers) — never escalate or alert twice for one hop.
      if (alreadyRecorded) continue;
      const event = {
        id: stableEventId,
        action: `auto_escalated_to_${targetTier}`,
        actorId: "system",
        actorName: "Automated Escalator",
        actorRole: "system",
        message: `No activity within SLA — automatically escalated to ${tierLabel}.`,
        timestamp: new Date(ticketActivityMillis(ticket)).toISOString(),
      };

      try {
        // Transactional re-check: the scan snapshot may be minutes old. A
        // concurrent resolution must never be reopened to "escalated", and a
        // concurrent staff escalation must not be demoted by a stale tier.
        const outcome = await db.runTransaction(async (tx: any) => {
          const freshSnap = await tx.get(doc.ref);
          if (!freshSnap.exists) return "missing";
          const freshTicket = freshSnap.data() || {};
          const freshStatus = String(freshTicket.status || "").toLowerCase();
          if (freshStatus === "resolved" || freshStatus === "closed") {
            return "terminal";
          }
          if (nextTierForInactivity(freshTicket, now) !== targetTier) {
            return "changed";
          }
          tx.set(
            doc.ref,
            {
              status: "escalated",
              // Nested map, not "assignedTo.tier": set(merge) treats a dotted
              // key as a literal field name (update() is what expands paths).
              assignedTo: {
                ...(freshTicket.assignedTo && typeof freshTicket.assignedTo === "object"
                  ? freshTicket.assignedTo
                  : {}),
                tier: targetTier,
              },
              escalationTier: targetTier,
              // Alert-delivery marker, committed atomically WITH the tier
              // change (split from timeline idempotency above): cleared only
              // after a fulfilled send, so a failed alert retries next tick.
              pendingEscalationAlertId: stableEventId,
              pendingEscalationTier: targetTier,
              timeline: FieldValue.arrayUnion(event),
              lastEscalationAt: FieldValue.serverTimestamp(),
              lastActivityAt: FieldValue.serverTimestamp(),
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
          return "ok";
        });
        if (outcome !== "ok") continue;
      } catch (err: any) {
        // Per-ticket isolation: log and CONTINUE so one poisoned ticket
        // cannot starve every later ticket in this scan (or every future
        // scan, where it would keep failing first).
        failures.push({ ticketId: doc.id, message: err?.message || String(err) });
        logger.warn(
          `[Ticket Escalator] Failed to escalate ticket ${doc.id}: ${err?.message || err} — continuing with remaining tickets`
        );
        continue;
      }

      escalationEvents.push({ doc, targetTier });
      queueEscalationAlert({
        ticketSnapshot: ticket,
        ticketId: doc.id,
        ref: doc.ref,
        targetTier,
        eventId: stableEventId,
      });

      remindedCount++;
      continue;
    }

    // No further escalation (already at final tier or within SLA window).
    // Still re-ping branch for open tickets older than 60 minutes that have not
    // yet received even a first reminder.
    const branchTierAgedToRemind =
      currentTier(ticket) === "branch" &&
      ticket.branchReminderSent === false &&
      ticket.createdAt?.toMillis &&
      now - ticket.createdAt.toMillis() >= 60 * 60 * 1000;

    if (branchTierAgedToRemind) {
      const ticketSnapshot = ticket;
      const ticketId = doc.id;
      reminderFlagRefs.push({ ref: doc.ref, jobIndex: alertJobs.length });
      alertJobs.push(() =>
        publishTicketAlert({
          ticket: ticketSnapshot,
          ticketId,
          title: `Unresolved ticket alert (${ticketSnapshot?.ticketNumber || ticketId})`,
          body: `Customer ticket open for over 60 mins — please attend immediately.`,
          dataType: "ticket_reminder",
        })
      );

      remindedCount++;
    }
  }

  if (alertJobs.length > 0) {
    const results = await Promise.allSettled(alertJobs.map((job) => job()));
    const failed = results.filter((r) => r.status === "rejected").length;
    // Flag only the reminders that actually went out — failed sends retry
    // on the next tick instead of going silent.
    // Per-ticket flag writes too: one failing flag write must not discard
    // the flags (and retries) of every other delivered reminder.
    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      if (r.status !== "fulfilled") continue;
      const pendingReminder = reminderFlagRefs.find((p) => p.jobIndex === i);
      if (pendingReminder) {
        try {
          await commitTicketWrite(pendingReminder.ref, {
            branchReminderSent: true,
            updatedAt: FieldValue.serverTimestamp(),
          });
        } catch (err: any) {
          failures.push({
            ticketId: pendingReminder.ref?.id || "unknown",
            message: err?.message || String(err),
          });
          logger.warn(
            `[Ticket Escalator] Failed to flag reminder for ticket ${pendingReminder.ref?.id}: ${err?.message || err} — continuing`
          );
        }
      }
      // Only a fulfilled escalation send clears the pending marker; a
      // rejected job leaves it in place so the next tick retries the alert
      // (without re-escalating — the retry path above never re-commits tier).
      const pendingEscalation = escalationAlertFlagRefs.find((p) => p.jobIndex === i);
      if (pendingEscalation) {
        try {
          await clearEscalationAlertPending(pendingEscalation.ref, pendingEscalation.eventId);
        } catch (err: any) {
          failures.push({
            ticketId: pendingEscalation.ref?.id || "unknown",
            message: err?.message || String(err),
          });
          logger.warn(
            `[Ticket Escalator] Failed to clear pending escalation alert for ticket ${pendingEscalation.ref?.id}: ${err?.message || err} — will retry next tick`
          );
        }
      }
      // The customer-reply marker clears only when a full fan-out is proven:
      // this send delivered every topic, or the ledger already recorded one.
      // `unresolved` (a withheld/unknown prior attempt) keeps it for a human
      // rather than claiming a page that may never have gone out.
      const pendingReply = customerReplyAlertFlagRefs.find((p) => p.jobIndex === i);
      if (pendingReply && (r.value === "sent" || r.value === "already_sent")) {
        try {
          await clearPendingCustomerReplyAlert(pendingReply.ref, pendingReply.eventId);
        } catch (err: any) {
          failures.push({
            ticketId: pendingReply.ref?.id || "unknown",
            message: err?.message || String(err),
          });
          logger.warn(
            `[Ticket Escalator] Failed to clear pending customer-reply alert for ticket ${pendingReply.ref?.id}: ${err?.message || err} — will retry next tick`
          );
        }
      }
    }
    if (failed > 0) {
      logger.warn(`[Ticket Escalator] ${failed}/${alertJobs.length} alert sends failed (flags withheld for retry).`);
    }
  }

  if (escalationEvents.length > 0) {
    logger.log(
      `[Ticket Escalator] Auto-escalated ${escalationEvents.length} ticket(s): ${escalationEvents
        .map((e) => e.targetTier)
        .join(", ")}`
    );
  }

  if (failures.length > 0) {
    logger.warn(
      `[Ticket Escalator] ${failures.length} ticket write(s) failed and were skipped: ${failures
        .map((f) => f.ticketId)
        .join(", ")}`
    );
  }

  return { remindedCount };
}
