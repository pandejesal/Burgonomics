import { FieldValue } from "firebase-admin/firestore";
import { captureErrorSnapshot } from "../../core/errors";
import { sendFcmMessage } from "../notifications/fcmClient";
import { TRUSTED_SERVER_ACTOR } from "../notifications/sendGate";
import {
  buildTicketAlertMessage,
  buildTicketEscalationFanoutMessage,
} from "../notifications/templates";

/**
 * The urgent-ticket page, shared by the three places that must send it:
 * the born-urgent and escalation-to-urgent triggers and the reminder
 * scheduler's durable retry.
 *
 * A ticket WITH a branch publishes on `branch_<id>_tickets`. A ticket WITHOUT
 * one never falls back to `branch_global_tickets` (a topic zero devices can
 * subscribe to): it warns + captures a HIGH snapshot and fans out on
 * `tickets_escalated`, the cross-branch topic every operator device can hold.
 */
export async function dispatchUrgentTicketPage(
  label: string,
  ticketId: string,
  ticket: { ticketNumber?: string; priority?: string; branchId?: string },
): Promise<void> {
  const alert = {
    id: ticketId,
    ticketNumber: ticket.ticketNumber || ticketId.substring(0, 6),
    priority: String(ticket.priority || "urgent"),
  };
  const branchId = typeof ticket.branchId === "string" ? ticket.branchId.trim() : "";

  if (branchId) {
    // B5-S1 (H17): the free-text subject stays in Firestore only - the
    // builder renders generic copy with IDs in data.
    await sendFcmMessage(buildTicketAlertMessage(branchId, alert), {
      purpose: "operational",
      actor: TRUSTED_SERVER_ACTOR,
      critical: true,
    });
    return;
  }

  console.warn(
    `[${label}] ticket ${ticketId} has no branchId - branch topic unavailable; ` +
      "routing the alert to tickets_escalated and recording a snapshot",
  );
  await captureErrorSnapshot({
    source: "notifications",
    severity: "high",
    message: `urgent-ticket alert for ticket ${ticketId} has no branchId - sent on tickets_escalated only (no branch topic exists)`,
  });
  await sendFcmMessage(buildTicketEscalationFanoutMessage(alert), {
    purpose: "operational",
    actor: TRUSTED_SERVER_ACTOR,
    critical: true,
  });
}

/**
 * Durable marker written when an urgent page could not be sent.
 *
 * The two urgent triggers used to `catch` + snapshot only: the page was LOST
 * (no retry, no marker) while the SLA clock ran. The marker lets the reminder
 * scheduler retry the page on its next tick; it is cleared only after every
 * topic attempt landed.
 */
export async function markUrgentPagePending(
  ref: any,
  label: string,
): Promise<void> {
  if (!ref || typeof ref.set !== "function") return;
  try {
    await ref.set(
      {
        urgentAlertPending: true,
        urgentAlertRequestedAt: FieldValue.serverTimestamp(),
        urgentAlertFailure: String(label || "urgent-alert").slice(0, 80),
      },
      { merge: true },
    );
  } catch {
    // The high-severity snapshot already records the lost page; a marker write
    // failure must not fail (or retry) the trigger and replay its sends.
  }
}

/** Clears the retry marker once the page landed (or is no longer relevant). */
export async function clearUrgentPagePending(ref: any): Promise<void> {
  if (!ref || typeof ref.set !== "function") return;
  try {
    await ref.set(
      {
        urgentAlertPending: false,
        urgentAlertClearedAt: FieldValue.serverTimestamp(),
      },
      { merge: true },
    );
  } catch {
    /* a surviving marker only causes one more (idempotent) retry */
  }
}
