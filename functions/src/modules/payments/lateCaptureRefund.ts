import { db } from "../../core/firebase";
import { captureErrorSnapshot } from "../../core/errors";
import { hasRecordedPosAcceptance } from "../petpooja/orderPush";
import { COMPLETED_STATUS_CODES, EXPIRY_SWEEP_CANCELLATION_ORIGIN, CANCELLATION_ORIGIN_FIELD, isCancelledOrderStatusCode } from "../orders/orderStatus";
import { autoRefund } from "./razorpay.service";
import { buildTerminalCaptureParkPayload } from "./reconciliation";

/**
 * P1-C layer 2 — the unavoidable tail of the cancellation race.
 *
 * Razorpay cannot "close" an order, so there is no gateway-side window we can
 * shut: a customer can authorize and capture after our cancel. Layer 1 (see
 * `isUnsafeToExpire` / `orderState`'s cancel transaction) makes that vanishingly
 * unlikely, but a capture that DOES land afterwards must never become
 * "charged and ignored".
 *
 * Every such capture is refunded in FULL, automatically:
 *  - through `autoRefund` — the SAME accounting a manual refund uses — so the
 *    refund ledger, `refundedTotalPaise`, `applyRefundToMonthlyFee` and the
 *    `payment_audits/aud_rfnd_*` trail are produced once, by one code path.
 *    No second refund mechanism exists.
 *  - idempotently: identity is the durable `refundRequestId`
 *    `latecap_<orderId>_<paymentId>`, so a redelivered webhook replays the
 *    stored receipt instead of paying twice (`autoRefund` returns `reused`).
 *  - WITHOUT ever resurrecting the order: nothing here writes a status, a
 *    payment channel, or a KOT. The order stays CANCELLED; the money comes back.
 *
 * WHEN is money returned automatically (the capability rule)?
 *  - the expiry sweep cancelled an unpaid order and stamped its server-owned
 *    `cancellationOrigin: "expiry_sweep"` marker in the same transaction (the
 *    free-text `payment_not_completed` reason alone is NOT proof: any canceller
 *    can type it), or
 *  - the CUSTOMER cancelled an order before the kitchen ever accepted a ticket.
 *    "Before acceptance" is proven from the order, never assumed: the cancel
 *    records the status it cancelled FROM (`cancelledFromStatus`, written by
 *    `customerCancel`), and that status must be at or before CONFIRMED with no
 *    recorded POS acceptance, KOT relay or POS send claim. A cancel the server
 *    cannot prove was pre-acceptance stays for a human (`needs_review`).
 *
 * Deliberately NOT automatic: a staff/POS cancellation, a cancellation after
 * acceptance (food was being cooked), a dispute resolution, or a capture on an
 * order already REFUNDED. Those are conversations this automation cannot see;
 * the capture is stamped, parked where ops already look AND queued as a PENDING
 * row in the staff Refunds console (through the shared obligation transaction),
 * so a held capture is never invisible.
 *
 * The refund decision is made on a FRESH read taken AFTER the capture stamp: a
 * POS acceptance/KOT relay landing between the first read and the write must
 * never be missed and auto-refunded.
 *
 * TRANSIENT GATEWAY FAILURES ARE RETRIED, BOUNDED. When `autoRefund` throws,
 * the attempt is persisted against this payment (`lateCaptureRefundRetry` on
 * the order, mirrored on the `ump_term_<payment>` park) and the order is
 * seeded into the capture-fulfilment recovery lane
 * (`captureFulfillmentState: "refund_failed"`, keyed by `paymentId`) — the
 * lane the scheduled recovery sweep already scans and resumes. The bound is
 * `LATE_CAPTURE_REFUND_MAX_ATTEMPTS` TOTAL gateway attempts for the payment,
 * across this path and sweep resumes alike; at the bound the capture stays
 * parked `needs_review` and a HIGH snapshot pages a human.
 */

/**
 * The legacy text the expiry sweep writes as `cancellationReason`.
 *
 * Kept for the writers/tests that name it, but NEVER used as eligibility proof:
 * it is free text any customer or staff caller can type (F2, W22-R5). The
 * sweep's authority is the server-owned `cancellationOrigin` marker written in
 * the same cancel transaction.
 */
export const EXPIRY_CANCELLATION_REASON = "payment_not_completed";

/**
 * Total gateway attempts allowed for ONE late-capture automatic refund,
 * across every actor (this path plus recovery-sweep resumes). A transient
 * gateway failure is worth retrying; a refund that keeps failing after this
 * many attempts is a human's, parked and paged HIGH.
 */
export const LATE_CAPTURE_REFUND_MAX_ATTEMPTS = 3;

/**
 * Lane-attempt offset between this module's true attempt count and the
 * `captureFulfillment.attempts` the recovery sweep budgets on. The sweep
 * increments the persisted lane count before each resume attempt and stops
 * at its own budget of 5 (`CAPTURE_GATE_MAX_ATTEMPTS` in
 * `captureFulfillment.ts`, deliberately not imported here — that module
 * imports this one). Seeding the lane at `trueAttempts + 2` therefore allows
 * exactly the remaining attempts up to the bound above: seed 3 after attempt
 * 1 → resumes run at lane attempts 4 and 5 (gateway attempts 2 and 3) → the
 * next tick escalates without another POST.
 */
const LATE_CAPTURE_GATE_ATTEMPT_OFFSET = 2;
const LATE_CAPTURE_GATE_BUDGET = 5;

export type LateCaptureRefundOutcome =
  | {
      refunded: true;
      reason: "captured_after_expiry" | "captured_after_customer_cancel";
      refundId: string;
      reused: boolean;
      /**
       * The exact reason this path already wrote to
       * `unmatched_payments/ump_term_<payment>`. A caller that parks the SAME
       * capture afterwards must PROPAGATE it: re-parking with a generic label
       * (e.g. `capture_on_cancelled_order`) overwrote the specific guard that
       * refused the automatic refund, so ops lost the only explanation.
       */
      parkReason: string;
      /** Persisted attempt count for this payment, including this success. */
      refundAttempts?: number;
    }
  | {
      refunded: false;
      reason:
        | "order_not_found"
        | "order_not_expired"
        | "not_an_expiry_cancellation"
        | "kitchen_ticket_accepted"
        | "kitchen_acceptance_unproven"
        | "already_refunded"
        | "refund_refused";
      detail?: string;
      /** The park reason written for this outcome, when this path parked it. */
      parkReason?: string;
      /** The capture was parked, but the staff refund-review row was not queued. */
      queueFailed?: true;
      /** Firestore code of the queue fault, when one was reported. */
      queueCode?: number;
      /** Persisted attempt count for this payment after this outcome. */
      refundAttempts?: number;
      /** The attempt bound was spent: parked for a human, never auto-retried. */
      refundRetryExhausted?: true;
    };

/** Where a cancelled order stood when the cancel landed. */
const PRE_ACCEPTANCE_STATUSES = new Set(["PLACED", "ORDER_PLACED", "PENDING", "CONFIRMED"]);
/**
 * Statuses that prove the kitchen already had the ticket. Derived from the ONE
 * canonical completed family plus the explicit accepted/in-flight extras, so a
 * new fulfilled code cannot be auto-refunded as "never accepted".
 */
export function deriveKitchenAcceptedStatuses(
  completedCodes: ReadonlySet<string> = COMPLETED_STATUS_CODES
): ReadonlySet<string> {
  return new Set<string>([
    "ACCEPTED",
    "PREPARING",
    "READY",
    "READY_FOR_PICKUP",
    "READY_TO_SERVE",
    "OUT_FOR_DELIVERY",
    "IN_TRANSIT",
    ...completedCodes,
  ]);
}

export const KITCHEN_ACCEPTED_STATUSES: ReadonlySet<string> = Object.freeze(
  deriveKitchenAcceptedStatuses()
);

export type LateCaptureEligibility =
  | { eligible: true; kind: "expiry" | "customer_cancelled_before_acceptance" }
  | {
      eligible: false;
      reason:
        | "order_not_expired"
        | "not_an_expiry_cancellation"
        | "kitchen_ticket_accepted"
        | "kitchen_acceptance_unproven";
    };

/**
 * True when the order carries PROOF that a kitchen ticket may already exist:
 * a POS acceptance (id / id-less acceptance / sync / ambiguity), a successful
 * KOT relay, an unresolved POS send claim, or a cancel recorded from a status
 * the kitchen had already taken.
 *
 * Unknown is NOT acceptance. But for auto-refunding money, only PROVEN
 * absence is enough — see `planLateCaptureRefund`.
 */
export function kitchenTicketAccepted(order: any): boolean {
  if (!order || typeof order !== "object") return false;
  if (hasRecordedPosAcceptance(order)) return true;
  if (order.kotPushedAt) return true;
  // A send claim (live or expired) means a KOT POST may have reached the POS
  // without us recording its outcome: the ticket may exist.
  if (order.petpoojaPushClaimedAt !== null && order.petpoojaPushClaimedAt !== undefined) {
    return true;
  }
  const posStatus = String(order.petpoojaStatus ?? order.petpoojaSyncStatus ?? "").toLowerCase();
  if (posStatus === "processing" || posStatus === "pending_retry" || posStatus === "sent") {
    return true;
  }
  const cancelledFrom = String(order.cancelledFromStatus ?? "").toUpperCase();
  return KITCHEN_ACCEPTED_STATUSES.has(cancelledFrom);
}

/**
 * Was this cancellation initiated by the CUSTOMER? The server writes
 * `petpoojaCancelRequestedBy` inside the cancel transaction (`customer:<uid>`
 * vs a staff identity); `cancellationReason === "order_cancelled"` is the
 * documented customer reason kept for documents written before that marker.
 * A staff cancellation of a paid order is a deliberate decision and belongs to
 * the human refund queue, never to this automation.
 */
function isCustomerInitiatedCancellation(order: any): boolean {
  const requestedBy = String(order?.petpoojaCancelRequestedBy ?? "").trim();
  if (/^customer:/i.test(requestedBy)) return true;
  // A present, non-customer marker is server proof another actor cancelled
  // (staff name/email/uid, "Branch Staff"): the free-text reason string —
  // which staff bumpStatus accepts verbatim — must never override it into a
  // customer cancel. The reason fallback is only for pre-marker documents.
  if (requestedBy) return false;
  return order?.cancellationReason === "order_cancelled";
}

/**
 * The ONE eligibility rule for an automatic late-capture refund, shared by the
 * verify route and the webhook so the two channels cannot disagree.
 *
 * Pure and order-shaped: callers pass the freshest snapshot they hold.
 */
export function planLateCaptureRefund(order: any): LateCaptureEligibility {
  if (!isCancelledOrderStatusCode(statusCodeOf(order))) {
    // Not a cancelled order: the normal confirm path owns this capture.
    return { eligible: false, reason: "order_not_expired" };
  }
  // CAPABILITY FIRST, ORIGIN SECOND. No marker or reason string may authorize a
  // refund on an order whose ticket the kitchen may hold - including a forged
  // `payment_not_completed` on an order that was already cooking.
  if (kitchenTicketAccepted(order)) {
    return { eligible: false, reason: "kitchen_ticket_accepted" };
  }
  // F2 (W22-R5): the expiry lane is proven ONLY by the server-owned marker the
  // sweep writes inside its cancel transaction. `cancellationReason` is free
  // text (customerCancel and the staff bump body both accept it), so reading it
  // here let any canceller claim the expiry auto-refund.
  if (order?.[CANCELLATION_ORIGIN_FIELD] === EXPIRY_SWEEP_CANCELLATION_ORIGIN) {
    return { eligible: true, kind: "expiry" };
  }
  if (!isCustomerInitiatedCancellation(order)) {
    return { eligible: false, reason: "not_an_expiry_cancellation" };
  }
  // Capability basis: the server recorded the status the customer cancelled
  // FROM, and it was at or before CONFIRMED. A document without that stamp
  // predates the field, so acceptance cannot be ruled out — leave it to a
  // human rather than refunding a meal that may have been cooking.
  const cancelledFrom = String(order?.cancelledFromStatus ?? "").toUpperCase();
  if (!PRE_ACCEPTANCE_STATUSES.has(cancelledFrom)) {
    return { eligible: false, reason: "kitchen_acceptance_unproven" };
  }
  return { eligible: true, kind: "customer_cancelled_before_acceptance" };
}

/**
 * Ops-facing park reason for a capture the automation may not return. Stable
 * strings (dashboards/alerts key on them) rather than the internal union.
 */
function parkReasonFor(reason: Exclude<LateCaptureEligibility, { eligible: true }>["reason"]): string {
  switch (reason) {
    case "kitchen_ticket_accepted":
      return "late_capture_kitchen_ticket_accepted";
    case "kitchen_acceptance_unproven":
      return "late_capture_kitchen_acceptance_unproven";
    default:
      return "late_capture_refund_not_authorized";
  }
}

export interface LateCaptureRefundInput {  orderId: string;
  razorpayPaymentId: string;
  razorpayOrderId?: string | null;
  capturedAmountPaise?: number | null;
  source: string;
}

/**
 * P1-I — a capture we can no longer FULFIL (the kitchen 86'd an item, or the
 * branch closed between intent and capture). Same money rule as an expired
 * order's late capture: the customer is refunded in full through the SAME
 * `autoRefund` accounting, idempotently, and no KOT is ever rung.
 *
 * This is deliberately a thin entry into the one refund path below — not a
 * second mechanism.
 */
export interface UnfulfillableCaptureRefundInput extends LateCaptureRefundInput {
  reason:
    | "item_unavailable"
    | "branch_closed"
    | "capture_after_expiry";
  detail?: string;
}

/**
 * Detail carried by BOTH pending-gateway outcomes. Exported so the capture
 * gate can recognise a pending acceptance even from a legacy-shaped result
 * without string-matching a copy of the literal.
 */
export const GATEWAY_PENDING_REFUND_DETAIL =
  "gateway accepted the refund as pending; not settled yet";

export type UnfulfillableCaptureOutcome =
  | { refunded: true; refundId: string; reused: boolean }
  /**
   * The gateway ACCEPTED the refund but has not settled it (`status:
   * "pending"`). Not a failure and not money returned: the caller must leave
   * the lane `refund_pending` so the settlement webhook — or a later bank
   * failure — is resumed under the SAME refund identity.
   */
  | { refunded: false; pending: true; refundId: string; reused: boolean; detail: string }
  | { refunded: false; detail: string };

/** Deterministic, gateway-safe refund request id (8-128 chars [A-Za-z0-9_-]). */
export function lateCaptureRefundRequestId(orderId: string, razorpayPaymentId: string): string {
  const clean = (value: string) => String(value || "").replace(/[^A-Za-z0-9_-]/g, "");
  return `latecap_${clean(orderId)}_${clean(razorpayPaymentId)}`.slice(0, 120);
}

function statusCodeOf(order: any): string {
  const raw = typeof order?.status === "string" ? order.status : order?.status?.code;
  return String(raw || "").toUpperCase();
}

/** The persisted late-capture retry record for THIS payment, or null. */
function lateCaptureRefundRetryOf(
  order: any,
  razorpayPaymentId: string
): { attempts: number; state: string; lastError: string | null } | null {
  const raw = order?.lateCaptureRefundRetry;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (raw.razorpayPaymentId !== razorpayPaymentId) return null;
  return {
    attempts: Math.max(0, Math.floor(Number(raw.attempts) || 0)),
    state: typeof raw.state === "string" ? raw.state : "",
    lastError: typeof raw.lastError === "string" ? raw.lastError : null,
  };
}

/** The capture-fulfilment lane record when it is keyed to THIS payment. */
function captureGateOf(
  order: any,
  razorpayPaymentId: string
): { state: string; attempts: number } | null {
  const raw = order?.captureFulfillment;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (raw.paymentId !== razorpayPaymentId) return null;
  return {
    state: typeof raw.state === "string" ? raw.state : "",
    attempts: Math.max(0, Math.floor(Number(raw.attempts) || 0)),
  };
}

/**
 * Attempts already spent on this payment's late-capture refund, wherever they
 * were spent: this module's counter is the authority, but once the recovery
 * sweep has resumed the lane its increments count too (lane attempts run
 * `LATE_CAPTURE_GATE_ATTEMPT_OFFSET` ahead of true attempts — see the offset
 * constant). A lane already moved to `refund_exhausted` is spent by definition.
 */
function priorLateCaptureRefundAttempts(
  order: any,
  razorpayPaymentId: string
): { attempts: number; exhausted: boolean } {
  const retry = lateCaptureRefundRetryOf(order, razorpayPaymentId);
  let attempts = retry?.attempts ?? 0;
  let exhausted = retry?.state === "refund_exhausted";
  const gate = captureGateOf(order, razorpayPaymentId);
  if (gate) {
    if (gate.state === "refund_exhausted") exhausted = true;
    else if (retry && (gate.state === "refund_failed" || gate.state === "refund_pending")) {
      attempts = Math.max(attempts, gate.attempts - LATE_CAPTURE_GATE_ATTEMPT_OFFSET);
    }
  }
  // A lane WAITING on an accepted gateway refund (`refund_pending`) is not
  // spent at the attempt bound: probing it costs no gateway attempt (the
  // sweep's pending probes are deliberately uncounted, and a same-identity
  // replay returns the stored pending receipt without POSTing). Treating a
  // pending lane at the bound as exhausted converted a live pending refund
  // into `refund_exhausted` on the next webhook redelivery — before the bank
  // had even answered. The gate is the fresher record when both exist (a
  // sweep failure rewrites the gate to `refund_failed` without touching this
  // retry record), so it decides pending-ness when present.
  const pendingLane = gate ? gate.state === "refund_pending" : retry?.state === "refund_pending";
  return {
    attempts,
    exhausted: exhausted || (!pendingLane && attempts >= LATE_CAPTURE_REFUND_MAX_ATTEMPTS),
  };
}

/**
 * The claim-fence fields of the CURRENT gate record for this payment, read
 * FRESH at the write.
 *
 * Every lane writer here replaces the whole `captureFulfillment` map in a merge
 * patch, so it must re-supply these two fields or it STRIPS the fence: the lane
 * then reads as unclaimed, and a sibling may claim/resume the same refund while
 * the first owner is still in flight. Reading at the write (never from a
 * caller's earlier snapshot) and only for THIS payment's gate keeps one owner in
 * the record.
 *
 * W9-R6-F3: this used to exist only in the `refund_pending` writer; the failure
 * writer dropped the token, so a failed late-capture refund handed the lane to
 * whoever came next. Both writers now go through this ONE reader so the rule
 * cannot drift between them.
 *
 * Never throws: an unreadable order writes the lane without a fence rather than
 * no lane at all (the token is re-derived by the next claim anyway).
 */
async function captureClaimFenceOf(args: {
  orderRef: any;
  razorpayPaymentId: string;
}): Promise<{ capturedClaimToken?: string; capturedClaimedAtMs?: number }> {
  const fence: { capturedClaimToken?: string; capturedClaimedAtMs?: number } = {};
  try {
    const snap = await args.orderRef.get?.();
    const existing = (snap?.exists === false ? null : snap?.data?.()) as
      | Record<string, any>
      | null
      | undefined;
    const rawGate =
      existing?.captureFulfillment &&
      typeof existing.captureFulfillment === "object" &&
      !Array.isArray(existing.captureFulfillment)
        ? existing.captureFulfillment
        : null;
    if (rawGate?.paymentId !== args.razorpayPaymentId) return fence;
    if (typeof rawGate.capturedClaimToken === "string" && rawGate.capturedClaimToken) {
      fence.capturedClaimToken = rawGate.capturedClaimToken;
    }
    if (typeof rawGate.capturedClaimedAtMs === "number" && rawGate.capturedClaimedAtMs > 0) {
      fence.capturedClaimedAtMs = rawGate.capturedClaimedAtMs;
    }
  } catch {
    // Unreadable here: write the lane without a fence rather than no lane.
  }
  return fence;
}

/**
 * Persist one failed attempt: the true counter on the order (mirrored on the
 * park doc the sweep/ops already read), and — while budget remains — the
 * `refund_failed` lane record the scheduled recovery sweep scans. At the
 * bound the lane is written `refund_exhausted` (at the sweep's own budget, so
 * the sweep escalates it) and the park stays `needs_review` for a human.
 * `reason: "capture_after_expiry"` is the lane vocabulary for a capture that
 * landed after the order ended; the sweep's resume preserves it instead of
 * coercing the compensation to the item-unavailable label.
 *
 * One deliberate boundary, inherited from `autoRefund`: a PROVEN rejection
 * (definite 4xx, pre-send transport failure) releases its claim, so the
 * sweep's resume lands the refund. An UNCERTAIN failure (lost response, 5xx)
 * retains the claim under THIS path's identity; `autoRefund` then refuses a
 * new-key resume until reconciliation rather than risking a second payout,
 * and the lane escalates at the bound. Same-key redelivery of this path
 * remains the safe retry for that class — which is why the fence token must
 * survive this write exactly as it survives the pending one (W9-R6-F3).
 */
async function persistLateCaptureRefundFailure(args: {
  orderRef: any;
  input: LateCaptureRefundInput;
  kind: "expiry" | "customer_cancelled_before_acceptance";
  attempts: number;
  detail: string;
}): Promise<void> {
  const exhausted = args.attempts >= LATE_CAPTURE_REFUND_MAX_ATTEMPTS;
  const state = exhausted ? "refund_exhausted" : "refund_failed";
  const now = Date.now();
  const lastError = args.detail.slice(0, 300);
  const fence = await captureClaimFenceOf({
    orderRef: args.orderRef,
    razorpayPaymentId: args.input.razorpayPaymentId,
  });
  await args.orderRef.set(
    {
      lateCaptureRefundRetry: {
        razorpayPaymentId: args.input.razorpayPaymentId,
        attempts: args.attempts,
        maxAttempts: LATE_CAPTURE_REFUND_MAX_ATTEMPTS,
        state,
        lastError,
        updatedAt: now,
      },
      captureFulfillment: {
        state,
        paymentId: args.input.razorpayPaymentId,
        atMs: now,
        attempts: exhausted
          ? LATE_CAPTURE_GATE_BUDGET
          : args.attempts + LATE_CAPTURE_GATE_ATTEMPT_OFFSET,
        detail:
          args.kind === "expiry"
            ? "late_capture_after_expiry"
            : "late_capture_after_customer_cancel",
        reason: "capture_after_expiry",
        lastError,
        ...(fence.capturedClaimToken
          ? { capturedClaimToken: fence.capturedClaimToken }
          : {}),
        ...(fence.capturedClaimedAtMs
          ? { capturedClaimedAtMs: fence.capturedClaimedAtMs }
          : {}),
      },
      captureFulfillmentState: state,
    },
    { merge: true }
  );
  await db
    .collection("unmatched_payments")
    .doc(`ump_term_${args.input.razorpayPaymentId}`)
    .set(
      {
        lateCaptureRefundAttempts: args.attempts,
        lateCaptureRefundMaxAttempts: LATE_CAPTURE_REFUND_MAX_ATTEMPTS,
        lateCaptureRefundRetryState: state,
        lateCaptureRefundLastError: lastError,
      },
      { merge: true }
    );
}

/**
 * Persist a gateway-ACCEPTED but unsettled (`pending`) refund as a resumable
 * recovery lane. Unlike a failure, the money may still land on its own (the
 * `refund.processed` webhook settles it), so the lane is `refund_pending` —
 * labelled at the sweep's own attempt scale (`attempts + offset`, capped at
 * the gate budget) exactly like the failure lane — and the capture is parked
 * `needs_review` plus queued as a PENDING staff row in the Refunds console.
 * If the bank later fails the pending refund, the lane is still there for the
 * sweep to resume (same `latecap_` identity, see
 * `originalLateCaptureRefundIdentityOf`) or for staff to settle by hand;
 * without this seed the pending branch was alert-and-forget.
 */
async function persistLateCaptureRefundPending(args: {
  orderRef: any;
  input: LateCaptureRefundInput;
  kind: "expiry" | "customer_cancelled_before_acceptance";
  attempts: number;
  refundId: string;
}): Promise<void> {
  const now = Date.now();
  const lastError = args.refundId
    ? `gateway_pending:${args.refundId}`.slice(0, 300)
    : "gateway_pending";
  // Carry the gate's claim fence through: replacing `captureFulfillment`
  // wholesale without it strips the current owner's token, so a pending
  // resume reads as unclaimed and a sibling can claim the same refund.
  // Read fresh at the write (not from a caller's earlier snapshot) and only
  // for THIS payment's gate — the SAME reader the failure writer uses
  // (W9-R6-F3), so the two lanes cannot drift.
  const fence = await captureClaimFenceOf({
    orderRef: args.orderRef,
    razorpayPaymentId: args.input.razorpayPaymentId,
  });
  await args.orderRef.set(
    {
      lateCaptureRefundRetry: {
        razorpayPaymentId: args.input.razorpayPaymentId,
        attempts: args.attempts,
        maxAttempts: LATE_CAPTURE_REFUND_MAX_ATTEMPTS,
        state: "refund_pending",
        lastError,
        pendingRefundId: args.refundId || null,
        updatedAt: now,
      },
      captureFulfillment: {
        state: "refund_pending",
        paymentId: args.input.razorpayPaymentId,
        atMs: now,
        attempts: Math.min(
          args.attempts + LATE_CAPTURE_GATE_ATTEMPT_OFFSET,
          LATE_CAPTURE_GATE_BUDGET
        ),
        detail:
          args.kind === "expiry"
            ? "late_capture_after_expiry"
            : "late_capture_after_customer_cancel",
        reason: "capture_after_expiry",
        refundId: args.refundId || null,
        lastError,
        ...(fence.capturedClaimToken
          ? { capturedClaimToken: fence.capturedClaimToken }
          : {}),
        ...(fence.capturedClaimedAtMs
          ? { capturedClaimedAtMs: fence.capturedClaimedAtMs }
          : {}),
      },
      captureFulfillmentState: "refund_pending",
    },
    { merge: true }
  );
  await db
    .collection("unmatched_payments")
    .doc(`ump_term_${args.input.razorpayPaymentId}`)
    .set(
      {
        lateCaptureRefundAttempts: args.attempts,
        lateCaptureRefundMaxAttempts: LATE_CAPTURE_REFUND_MAX_ATTEMPTS,
        lateCaptureRefundRetryState: "refund_pending",
        lateCaptureRefundPendingRefundId: args.refundId || null,
        lateCaptureRefundLastError: lastError,
      },
      { merge: true }
    );
}

/**
 * The durable staff surface for a gateway-pending late-capture refund: one
 * PENDING row in the Refunds console (`refunds/refund_cancel_<order>`, the
 * same deterministic id the cancel-obligation queue uses). Written directly
 * rather than through `ensureCancelledPaidRefundObligation`, whose plan
 * stands down once the pending refund's ledger reservation reads as
 * refunded — exactly the state where a human still needs a row if the bank
 * later fails it. An existing human-decided row is never touched; an existing
 * machine row is enriched, never re-decided. Never throws: the park row and
 * the recovery lane above are already durable if this write fails.
 */
async function queueLateCapturePendingReviewRow(args: {
  orderId: string;
  razorpayPaymentId: string;
  capturedPaise: number;
  branchId?: unknown;
  refundId: string;
}): Promise<void> {
  try {
    const { cancelRefundRequestId } = await import("../orders/cancelRefundObligation");
    const rowId = cancelRefundRequestId(args.orderId);
    const ref = db.collection("refunds").doc(rowId);
    const snap = await ref.get();
    const existing = snap?.exists ? ((snap.data() || {}) as Record<string, any>) : null;
    if (existing) {
      const status = String(existing.status || "").toUpperCase();
      if (
        status === "COMPLETED" ||
        status === "REJECTED" ||
        status === "WITHDRAWN" ||
        status === "APPROVED" ||
        status === "PROCESSING" ||
        status === "IN_PROGRESS"
      ) {
        return;
      }
      await ref.set(
        {
          gatewayStatus: "pending",
          gatewayRefundId: args.refundId || null,
          lateCapturePendingRefundId: args.refundId || null,
          updatedAt: Date.now(),
        },
        { merge: true }
      );
      return;
    }
    const amountUnknown = !(args.capturedPaise > 0);
    await ref.set(
      {
        id: rowId,
        orderId: args.orderId,
        paymentId: args.razorpayPaymentId,
        razorpayPaymentId: args.razorpayPaymentId,
        branchId: args.branchId ?? null,
        amountPaise: amountUnknown ? null : args.capturedPaise,
        capturedPaise: amountUnknown ? null : args.capturedPaise,
        ...(amountUnknown ? { amountUnknown: true } : {}),
        currency: "INR",
        reason: "LATE_CAPTURE_REFUND_PENDING_REVIEW",
        detail:
          "Late-capture refund accepted as pending at the gateway but not settled — chase settlement or refund manually if it fails.",
        status: "PENDING",
        source: "order_cancel",
        ownership: "machine",
        processedBy: null,
        gatewayStatus: "pending",
        gatewayRefundId: args.refundId || null,
        lateCapturePendingRefundId: args.refundId || null,
        alertAttempts: 0,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      { merge: true }
    );
  } catch (err: any) {
    console.warn(
      `[LateCapture] pending-refund review row failed for ${args.razorpayPaymentId}:`,
      err?.message || err
    );
  }
}

/**
 * The ORIGINAL late-capture refund identity when this payment's compensation
 * was minted by `refundLateCaptureOnCancelledOrder` (identity
 * `latecap_<order>_<payment>`), or null when it was minted by the
 * unfulfillable lane (`unful_<order>_<payment>`).
 *
 * The recovery sweep resumes EVERY owed lane through
 * `refundUnfulfillableCapture`, which minted its own `unful_` identity. For a
 * lane seeded by a late capture whose gateway attempt ended UNCERTAIN (lost
 * response, 5xx), `autoRefund` retains the outstanding claim under the
 * `latecap_` identity and REFUSES any different key, so every sweep resume
 * was refused — and each refusal still burned a lane attempt. Resuming under
 * the original identity (and the original reason string, which `autoRefund`
 * payload-checks on a same-identity replay) makes the resume a same-key
 * replay the gateway dedupes, instead of a guaranteed refusal.
 */
function originalLateCaptureRefundIdentityOf(
  order: any,
  orderId: string,
  razorpayPaymentId: string
): { requestId: string; reason: string } | null {
  if (!order || typeof order !== "object") return null;
  const requestId = lateCaptureRefundRequestId(orderId, razorpayPaymentId);
  const claimRequestId =
    typeof order.refundActiveClaim?.requestId === "string" && order.refundActiveClaim.requestId
      ? order.refundActiveClaim.requestId
      : typeof order.refundClaimedRequestId === "string" && order.refundClaimedRequestId
        ? order.refundClaimedRequestId
        : null;
  const rawGate =
    order.captureFulfillment &&
    typeof order.captureFulfillment === "object" &&
    !Array.isArray(order.captureFulfillment)
      ? order.captureFulfillment
      : null;
  const gateDetail = typeof rawGate?.detail === "string" ? rawGate.detail : "";
  const keyedReceipts =
    order.refundKeyedReceipts &&
    typeof order.refundKeyedReceipts === "object" &&
    !Array.isArray(order.refundKeyedReceipts)
      ? Object.values(order.refundKeyedReceipts)
      : [];
  const isLateCaptureOrigin =
    claimRequestId === requestId ||
    keyedReceipts.includes(requestId) ||
    lateCaptureRefundRetryOf(order, razorpayPaymentId) !== null ||
    (rawGate?.paymentId === razorpayPaymentId && gateDetail.startsWith("late_capture_"));
  if (!isLateCaptureOrigin) return null;
  const claimReason =
    typeof order.refundActiveClaim?.reason === "string" && order.refundActiveClaim.reason
      ? order.refundActiveClaim.reason
      : typeof order.refundClaimedReason === "string" && order.refundClaimedReason
        ? order.refundClaimedReason
        : null;
  return {
    requestId,
    reason:
      claimReason ??
      (gateDetail === "late_capture_after_customer_cancel"
        ? `Automatic refund — payment captured after the customer cancelled before the kitchen accepted the order (order ${orderId})`
        : `Automatic refund — payment captured after the order expired unpaid (order ${orderId})`),
  };
}

/**
 * A success after earlier failures must retire the recovery lane it seeded:
 * left in `refund_failed`, the sweep would resume a refund that already
 * landed. Only touches the lane when it (or our retry record) is keyed to
 * this payment — a first-try success keeps today's write shape exactly.
 */
async function clearLateCaptureRefundRetryLane(args: {
  orderRef: any;
  order: any;
  razorpayPaymentId: string;
  attempts: number;
}): Promise<void> {
  const gate = captureGateOf(args.order, args.razorpayPaymentId);
  const retry = lateCaptureRefundRetryOf(args.order, args.razorpayPaymentId);
  if (!gate && !retry) return;
  await args.orderRef.set(
    {
      lateCaptureRefundRetry: {
        razorpayPaymentId: args.razorpayPaymentId,
        attempts: args.attempts,
        maxAttempts: LATE_CAPTURE_REFUND_MAX_ATTEMPTS,
        state: "refunded",
        lastError: null,
        updatedAt: Date.now(),
      },
      captureFulfillment: {
        state: "refunded",
        paymentId: args.razorpayPaymentId,
        atMs: Date.now(),
        attempts: Math.max(gate?.attempts ?? 0, args.attempts),
      },
      captureFulfillmentState: "refunded",
    },
    { merge: true }
  );
}

/**
 * W8-R6-F1 (P3) — stand the OPS side down after a late-capture refund landed.
 *
 * `clearLateCaptureRefundRetryLane` writes the terminal `refunded` gate itself,
 * and this producer never goes through the recovery sweep. The sweep only scans
 * the recoverable lanes, so a mirror already at `refunded` is never re-read:
 * the parked `ump_gate_*` case stayed `needs_review` with a live escalation
 * alert and the order kept its `captureStall` counter — for money that had
 * already been returned. The producer therefore calls the SAME exported
 * retirement helper the sweep uses (`captureRecovery.retireRefundedCaptureOpsState`),
 * after re-proving from a FRESH read that the nested gate is this payment's
 * `refunded`. Best effort: a failed retirement can never fail (or re-refund)
 * a landed refund.
 */
async function retireLateCaptureOpsState(args: {
  orderRef: any;
  orderId: string;
  razorpayPaymentId: string;
}): Promise<void> {
  try {
    const snap = await args.orderRef.get();
    if (!snap?.exists) return;
    const fresh = ((snap.data() || {}) as Record<string, any>) || {};
    // Fresh-read proof, not the pre-refund snapshot: a concurrent channel may
    // have moved the gate since. Only the terminal refunded state retires the
    // case/stall, and only when it is keyed to THIS payment.
    const gate = captureGateOf(fresh, args.razorpayPaymentId);
    if (!gate || gate.state !== "refunded") return;
    const { retireRefundedCaptureOpsState } = await import("./captureRecovery");
    await retireRefundedCaptureOpsState(args.orderId, args.razorpayPaymentId);
  } catch (err: any) {
    console.warn(
      `[LateCapture] ops retirement failed for ${args.razorpayPaymentId} on order ` +
        `${args.orderId} (the refund itself is landed; retried by the sweep):`,
      err?.message || err
    );
  }
}

export async function refundLateCaptureOnCancelledOrder(
  input: LateCaptureRefundInput
): Promise<LateCaptureRefundOutcome> {
  const orderId = typeof input.orderId === "string" ? input.orderId.trim() : "";
  const razorpayPaymentId =
    typeof input.razorpayPaymentId === "string" ? input.razorpayPaymentId.trim() : "";
  if (!orderId || !razorpayPaymentId) {
    return { refunded: false, reason: "order_not_found" };
  }

  const orderRef = db.collection("orders").doc(orderId);
  const snap = await orderRef.get();
  if (!snap.exists) {
    // Money captured against an order we cannot see: never drop it silently.
    await parkLateCapture(input, "late_capture_order_not_found");
    return {
      refunded: false,
      reason: "order_not_found",
      parkReason: "late_capture_order_not_found",
    };
  }
  const order = (snap.data() || {}) as Record<string, any>;

  if (!isCancelledOrderStatusCode(statusCodeOf(order))) {
    // Not a cancelled order: the normal confirm path owns this capture.
    return { refunded: false, reason: "order_not_expired" };
  }

  const capturedPaise =
    Number(input.capturedAmountPaise) ||
    Number(order?.payment?.capturedAmountPaise) ||
    Number(order?.["payment.capturedAmountPaise"]) ||
    0;

  // STAMP FIRST, DECIDE SECOND. The capture is real money on a cancelled order,
  // so it is recorded on the order BEFORE any reason-based refusal: whatever the
  // refund decision, the refund queue (`planCancelRefundObligation`) and ops can
  // see what was captured. The old order — refuse by reason, then stamp — left
  // `payment.capturedAmountPaise` unset on every non-expiry cancellation, so a
  // held capture was invisible to both the queue and the ledger.
  try {
    await orderRef.set(
      {
        // Only the keys this lane owns: Firestore merge is recursive, so a
        // concurrent refund/status writer on the same payment map survives
        // instead of being overwritten by this snapshot's stale whole map.
        payment: {
          razorpayPaymentId,
          status: "completed",
          ...(capturedPaise > 0 ? { capturedAmountPaise: capturedPaise } : {}),
          lateCaptureAt: Date.now(),
        },
        "payment.razorpayPaymentId": razorpayPaymentId,
        ...(razorpayPaymentId ? { "payment.status": "completed" } : {}),
        ...(capturedPaise > 0 ? { "payment.capturedAmountPaise": capturedPaise } : {}),
        paymentLateCapture: {
          razorpayPaymentId,
          razorpayOrderId: input.razorpayOrderId || null,
          capturedAmountPaise: capturedPaise > 0 ? capturedPaise : null,
          source: input.source,
          detectedAt: Date.now(),
        },
      },
      { merge: true }
    );
  } catch (err: any) {
    // Without the capture stamp autoRefund refuses (NO_CAPTURED_PAYMENT); park
    // for a human instead of pretending the money was handled.
    await parkLateCapture(input, "late_capture_stamp_failed");
    await captureErrorSnapshot({
      source: "payments",
      severity: "high",
      message: `Late capture ${razorpayPaymentId} on cancelled order ${orderId} could not be stamped — manual refund required`,
      orderId,
      razorpayPaymentId,
      errorStack: err?.stack,
    }).catch(() => undefined);
    return {
      refunded: false,
      reason: "refund_refused",
      detail: err?.message || String(err),
      parkReason: "late_capture_stamp_failed",
    };
  }

  // RE-READ before deciding. The stamp above is a write, and a POS acceptance /
  // KOT relay can land between our first read and now. Deciding on the stale
  // snapshot could auto-refund an order the kitchen had already accepted. The
  // decision must use the freshest state the server can see.
  const freshSnap = await orderRef.get();
  const freshOrder = ((freshSnap.exists ? freshSnap.data() : null) ||
    order) as Record<string, any>;

  const plan = planLateCaptureRefund(freshOrder);
  if (!plan.eligible) {
    // Money the automation may not return (staff/POS cancellation, a ticket the
    // kitchen already accepted, or a cancel whose pre-acceptance state cannot be
    // proven). Two visible surfaces, no silent hold:
    //  - the existing capture park, and
    //  - a PENDING row in the staff Refunds console (`refunds/refund_cancel_*`),
    //    queued through the SAME shared obligation transaction. A late capture
    //    on a cancelled order may not carry `paymentChannel` yet, so the capture
    //    fact travels as an explicit server proof — never as a stored field.
    const planReason = parkReasonFor(plan.reason);
    await parkLateCapture(input, planReason);
    // ALWAYS queue the staff review row. The obligation helper is total and
    // idempotent on `refund_cancel_<orderId>`, and it derives the amount from
    // the STAMPED order (the stamp above is the authority). Gating the call on
    // `capturedPaise > 0` hid a capture whose event carried no readable amount
    // (order.paid / unparseable payload): it was stamped on the order yet never
    // appeared in the Refunds console. Only the LOG is amount-dependent.
    try {
      // Lazy: the obligation module is not part of the hot capture path and
      // loading it for every payment import would only slow that graph.
      const { ensureCancelledPaidRefundObligation } = await import(
        "../orders/cancelRefundObligation"
      );
      await ensureCancelledPaidRefundObligation({
        orderId,
        after: freshOrder,
        captureProof: { paymentId: razorpayPaymentId, capturedPaise },
        reason: "LATE_CAPTURE_AFTER_CANCELLATION_REVIEW",
      });
      if (capturedPaise <= 0) {
        console.warn(
          `[LateCapture] capture ${razorpayPaymentId} on ${orderId} carries no parseable amount — refund row queued for amount reconciliation`
        );
      }
    } catch (err: any) {
      // The park above already succeeded: do NOT re-throw and lose it. But a
      // parked capture with no refunds-console row is only half-handled — mark
      // that gap on the same ops surface and in the outcome, and page with the
      // Firestore code so a human queues the missing row.
      const code = typeof err?.code === "number" ? err.code : undefined;
      const codeLabel = code === undefined ? "no code" : `code ${code}`;
      console.error(
        `[LateCapture] refund review queue failed for ${orderId} (${codeLabel}): ${
          err?.message || err
        } — parked capture has no refunds-console row`
      );
      await captureErrorSnapshot({
        source: "payments",
        severity: "high",
        message: `Refund review row not queued for late capture ${razorpayPaymentId} on cancelled order ${orderId} (${codeLabel}) — capture is parked but the refunds console has no row; manual review required`,
        orderId,
        razorpayPaymentId,
        context: { firestoreCode: code ?? "unknown" },
        errorStack: err?.stack,
      }).catch(() => undefined);
      try {
        await db
          .collection("unmatched_payments")
          .doc(`ump_term_${razorpayPaymentId}`)
          .set(
            {
              reviewQueueFailed: true,
              reviewQueueCode: code ?? null,
              reviewQueueDetail: `refund review row not queued (${codeLabel})`,
            },
            { merge: true }
          );
      } catch (markerErr: any) {
        console.error(
          `[LateCapture] review-queue failure marker write failed for ${razorpayPaymentId}:`,
          markerErr?.message || markerErr
        );
      }
      return {
        refunded: false,
        reason: plan.reason,
        parkReason: planReason,
        queueFailed: true,
        ...(code === undefined ? {} : { queueCode: code }),
      };
    }
    return { refunded: false, reason: plan.reason, parkReason: planReason };
  }

  const cancelledLabel = plan.kind === "expiry" ? "expired" : "customer-cancelled";

  // BOUND FIRST: attempts spent by redeliveries and by recovery-sweep resumes
  // alike are already persisted against this payment. At the bound this path
  // makes no further gateway call — the capture stays parked and paged HIGH.
  const priorAttempts = priorLateCaptureRefundAttempts(freshOrder, razorpayPaymentId);
  if (priorAttempts.exhausted) {
    const detail = `late-capture refund retry budget exhausted after ${priorAttempts.attempts} attempt(s)`;
    await parkLateCapture(input, "late_capture_refund_failed", detail);
    try {
      await persistLateCaptureRefundFailure({
        orderRef,
        input,
        kind: plan.kind,
        attempts: priorAttempts.attempts,
        detail,
      });
    } catch (persistErr: any) {
      console.warn(
        `[LateCapture] exhausted-retry persist failed for ${razorpayPaymentId}:`,
        persistErr?.message || persistErr
      );
    }
    await captureErrorSnapshot({
      source: "payments",
      severity: "high",
      message: `Automatic refund EXHAUSTED for late capture ${razorpayPaymentId} on ${cancelledLabel} order ${orderId} after ${priorAttempts.attempts} attempt(s) — parked in unmatched_payments, manual refund required`,
      orderId,
      razorpayPaymentId,
    }).catch(() => undefined);
    return {
      refunded: false,
      reason: "refund_refused",
      detail,
      parkReason: "late_capture_refund_failed",
      refundAttempts: priorAttempts.attempts,
      refundRetryExhausted: true,
    };
  }

  try {
    const result: any = await autoRefund({
      orderId,
      razorpayPaymentId,
      // FULL refund by intent: amountRupees stays unset so the whole capture
      // comes back (a partial would leave the customer short).
      reason:
        plan.kind === "expiry"
          ? `Automatic refund — payment captured after the order expired unpaid (order ${orderId})`
          : `Automatic refund — payment captured after the customer cancelled before the kitchen accepted the order (order ${orderId})`,
      refundRequestId: lateCaptureRefundRequestId(orderId, razorpayPaymentId),
    });
    const refundId = typeof result?.id === "string" ? result.id : "";
    const reused = result?.reused === true;
    // `pending` means the gateway ACCEPTED the refund but has not settled it.
    // Recording `auto_refunded` and retiring the retry lane here lost the
    // compensation when the bank later failed that refund (no sweep resumes a
    // terminal lane). Keep the lane and report a non-terminal outcome.
    if (String((result as any)?.status || "").toLowerCase() === "pending") {
      // Seed the resumable lane BEFORE returning: park the capture, persist
      // `refund_pending` against this payment (payment id + attempt count) so
      // the recovery sweep can resume it if the bank later fails the refund,
      // and queue the durable staff review row. Alert-and-return alone left
      // no lane for that failure to be retried from.
      // A REUSED pending receipt spent no new gateway attempt (autoRefund
      // replayed the stored acceptance locally), so it must not be charged:
      // charging redeliveries burned the whole budget on no-op replays and
      // exhausted a lane whose refund was still pending at the gateway.
      const pendingAttempts = reused
        ? Math.max(priorAttempts.attempts, 1)
        : priorAttempts.attempts + 1;
      await parkLateCapture(
        input,
        "late_capture_refund_pending",
        refundId
          ? `gateway refund ${refundId} accepted as pending; not settled yet`
          : "gateway refund accepted as pending; not settled yet"
      );
      try {
        await persistLateCaptureRefundPending({
          orderRef,
          input,
          kind: plan.kind,
          attempts: pendingAttempts,
          refundId,
        });
      } catch (persistErr: any) {
        console.warn(
          `[LateCapture] pending-refund lane persist failed for ${razorpayPaymentId}:`,
          persistErr?.message || persistErr
        );
      }
      await queueLateCapturePendingReviewRow({
        orderId,
        razorpayPaymentId,
        capturedPaise,
        branchId: freshOrder.branchId,
        refundId,
      });
      await captureErrorSnapshot({
        source: "payments",
        severity: "medium",
        message: `Late capture ${razorpayPaymentId} on ${cancelledLabel} order ${orderId} — refund ${refundId} accepted as PENDING at the gateway; retry lane kept until it settles`,
        orderId,
        razorpayPaymentId,
      }).catch(() => undefined);
      return {
        refunded: false,
        reason: "refund_refused",
        detail: GATEWAY_PENDING_REFUND_DETAIL,
        parkReason: "late_capture_refund_pending",
        refundAttempts: pendingAttempts,
      };
    }
    // Retire any recovery lane seeded by an earlier failure: the money has
    // landed, so the sweep must not resume this payment again.
    await clearLateCaptureRefundRetryLane({
      orderRef,
      order: freshOrder,
      razorpayPaymentId,
      attempts: priorAttempts.attempts + 1,
    }).catch((clearErr: any) =>
      console.warn(
        `[LateCapture] retry-lane clear failed for ${razorpayPaymentId}:`,
        clearErr?.message || clearErr
      )
    );
    // W8-R6-F1: the terminal `refunded` gate this lane just wrote also retires
    // the parked ops case and the stall counter (fresh-read guarded inside).
    await retireLateCaptureOpsState({ orderRef, orderId, razorpayPaymentId });
    await recordParkedCaptureOutcome(input, {
      status: "auto_refunded",
      reason: plan.kind === "expiry"
        ? "capture_after_expiry_refunded"
        : "capture_after_customer_cancel_refunded",
      refundId,
      reused,
    });
    await captureErrorSnapshot({
      source: "payments",
      severity: "medium",
      message: reused
        ? `Late capture ${razorpayPaymentId} on ${cancelledLabel} order ${orderId} — refund ${refundId} already issued (replayed, no second refund)`
        : `Late capture ${razorpayPaymentId} on ${cancelledLabel} order ${orderId} — automatically refunded in full (refund ${refundId}); order stays cancelled`,
      orderId,
      razorpayPaymentId,
    }).catch(() => undefined);
    return {
      refunded: true,
      reason: plan.kind === "expiry" ? "captured_after_expiry" : "captured_after_customer_cancel",
      refundId,
      reused,
      parkReason: plan.kind === "expiry"
        ? "capture_after_expiry_refunded"
        : "capture_after_customer_cancel_refunded",
      refundAttempts: priorAttempts.attempts + 1,
    };
  } catch (err: any) {
    // Race guard: a recovery-sweep resume may have landed this refund while
    // our own attempt was failing (its identity differs, so `autoRefund`
    // refuses ours as already refunded). Never re-seed the lane over a
    // proven refund — report the landed money instead of parking it.
    let sweepRefundedId: string | null = null;
    try {
      const after = await orderRef.get();
      const afterOrder = (after.exists ? after.data() : null) as Record<string, any> | null;
      const gate = afterOrder ? captureGateOf(afterOrder, razorpayPaymentId) : null;
      if (gate?.state === "refunded") {
        sweepRefundedId =
          typeof afterOrder?.refundId === "string" && afterOrder.refundId
            ? afterOrder.refundId
            : "";
      }
    } catch {
      // Unreadable here: fall through to the normal failure handling below.
    }
    if (sweepRefundedId !== null) {
      await recordParkedCaptureOutcome(input, {
        status: "auto_refunded",
        reason: plan.kind === "expiry"
          ? "capture_after_expiry_refunded"
          : "capture_after_customer_cancel_refunded",
        refundId: sweepRefundedId || "",
        reused: true,
      });
      return {
        refunded: true,
        reason: plan.kind === "expiry" ? "captured_after_expiry" : "captured_after_customer_cancel",
        refundId: sweepRefundedId,
        reused: true,
        parkReason: plan.kind === "expiry"
          ? "capture_after_expiry_refunded"
          : "capture_after_customer_cancel_refunded",
        refundAttempts: priorAttempts.attempts + 1,
      };
    }
    // The customer's money is captured and our automatic refund failed: park
    // it where ops already look for unapplied captures, PERSIST the attempt
    // against this payment so the recovery sweep resumes it (bounded), and
    // page. At the bound the lane is exhausted and stays parked for a human.
    const attempts = priorAttempts.attempts + 1;
    const exhausted = attempts >= LATE_CAPTURE_REFUND_MAX_ATTEMPTS;
    await parkLateCapture(input, "late_capture_refund_failed", err?.message);
    try {
      await persistLateCaptureRefundFailure({
        orderRef,
        input,
        kind: plan.kind,
        attempts,
        detail: err?.message || String(err),
      });
    } catch (persistErr: any) {
      console.warn(
        `[LateCapture] retry persist failed for ${razorpayPaymentId}:`,
        persistErr?.message || persistErr
      );
    }
    await captureErrorSnapshot({
      source: "payments",
      severity: "high",
      message: exhausted
        ? `Automatic refund EXHAUSTED for late capture ${razorpayPaymentId} on ${cancelledLabel} order ${orderId} after ${attempts} attempt(s) — parked in unmatched_payments, manual refund required (${err?.message || err})`
        : `Automatic refund FAILED for late capture ${razorpayPaymentId} on ${cancelledLabel} order ${orderId} — parked for recovery retry ${attempts}/${LATE_CAPTURE_REFUND_MAX_ATTEMPTS} (${err?.message || err})`,
      orderId,
      razorpayPaymentId,
      errorStack: err?.stack,
    }).catch(() => undefined);
    return {
      refunded: false,
      reason: "refund_refused",
      detail: err?.message || String(err),
      parkReason: "late_capture_refund_failed",
      refundAttempts: attempts,
      ...(exhausted ? { refundRetryExhausted: true as const } : {}),
    };
  }
}

/**
 * Records the OUTCOME of a terminal capture on the same `unmatched_payments`
 * document the park path uses. Without this, the verify route's own park write
 * (which always said `needs_review`) overwrote an automatic refund with a
 * "review me" marker — ops would chase money that was already returned.
 */
async function recordParkedCaptureOutcome(
  input: LateCaptureRefundInput,
  outcome: { status: string; reason: string; refundId: string; reused: boolean }
): Promise<void> {
  try {
    await db
      .collection("unmatched_payments")
      .doc(`ump_term_${input.razorpayPaymentId}`)
      .set(
        {
          status: outcome.status,
          reason: outcome.reason,
          orderId: input.orderId,
          claimedOrderId: input.orderId,
          razorpayPaymentId: input.razorpayPaymentId,
          razorpayOrderId: input.razorpayOrderId || null,
          autoRefundId: outcome.refundId || null,
          autoRefundReused: outcome.reused === true,
          refundedAt: Date.now(),
        },
        { merge: true }
      );
  } catch (err: any) {
    console.warn(
      `[LateCapture] outcome write failed for ${input.razorpayPaymentId}:`,
      err?.message || err
    );
  }
}

async function parkLateCapture(
  input: LateCaptureRefundInput,
  reason: string,
  detail?: string
): Promise<void> {
  try {
    const payload = buildTerminalCaptureParkPayload({
      orderId: input.orderId,
      razorpayPaymentId: input.razorpayPaymentId,
      razorpayOrderId: input.razorpayOrderId || null,
      amountPaise:
        typeof input.capturedAmountPaise === "number" ? input.capturedAmountPaise : null,
      reason,
      source: input.source,
      metadata: detail ? { detail } : undefined,
    });
    await db
      .collection("unmatched_payments")
      .doc(`ump_term_${input.razorpayPaymentId}`)
      .set(payload, { merge: true });
  } catch (err: any) {
    console.warn(
      `[LateCapture] park failed for ${input.razorpayPaymentId}:`,
      err?.message || err
    );
  }
}

/**
 * P1-I — refund a capture we can no longer FULFIL (item 86'd / branch closed
 * between intent and capture). The capture path calls this BEFORE confirming,
 * so the KOT is never rung for food that cannot be cooked.
 *
 * Money behaves exactly like a late capture: full refund through `autoRefund`
 * (same ledger, fee release and audit trail), idempotent on the durable
 * `refundRequestId`, and the order is left terminal — never resurrected into a
 * confirmed, KOT-pushed state.
 */
export async function refundUnfulfillableCapture(
  input: UnfulfillableCaptureRefundInput
): Promise<UnfulfillableCaptureOutcome> {
  const orderId = typeof input.orderId === "string" ? input.orderId.trim() : "";
  const razorpayPaymentId =
    typeof input.razorpayPaymentId === "string" ? input.razorpayPaymentId.trim() : "";
  if (!orderId || !razorpayPaymentId) {
    return { refunded: false, detail: "missing order or payment id" };
  }
  const orderRef = db.collection("orders").doc(orderId);
  const snap = await orderRef.get();
  if (!snap.exists) {
    await parkLateCapture(input, `unfulfillable_${input.reason}_order_not_found`);
    return { refunded: false, detail: "order_not_found" };
  }
  const order = (snap.data() || {}) as Record<string, any>;
  const capturedPaise =
    Number(input.capturedAmountPaise) ||
    Number(order?.payment?.capturedAmountPaise) ||
    Number(order?.["payment.capturedAmountPaise"]) ||
    0;

  // Record what we know BEFORE refunding, exactly like the late-capture path:
  // `autoRefund` refuses without a captured payment id on the order.
  try {
    await orderRef.set(
      {
        // Owned keys only; merge keeps concurrent payment map fields intact.
        payment: {
          razorpayPaymentId,
          status: "completed",
          ...(capturedPaise > 0 ? { capturedAmountPaise: capturedPaise } : {}),
        },
        "payment.razorpayPaymentId": razorpayPaymentId,
        "payment.status": "completed",
        ...(capturedPaise > 0 ? { "payment.capturedAmountPaise": capturedPaise } : {}),
        unfulfillableCapture: {
          reason: input.reason,
          detail: input.detail || null,
          razorpayPaymentId,
          detectedAt: Date.now(),
        },
      },
      { merge: true }
    );
  } catch (err: any) {
    await parkLateCapture(input, `unfulfillable_${input.reason}_stamp_failed`, err?.message);
    return { refunded: false, detail: err?.message || String(err) };
  }

  // A sweep resume of a lane seeded by the late-capture path must reuse THAT
  // path's identity (`latecap_…`) and reason: after an uncertain failure the
  // outstanding claim lives under `latecap_…`, and `autoRefund` refuses a
  // different key outright — burning the attempt budget on a guaranteed
  // refusal. A genuine first-pass unfulfillable capture keeps `unful_…`.
  const lateCaptureOrigin = originalLateCaptureRefundIdentityOf(
    order,
    orderId,
    razorpayPaymentId
  );
  try {
    const result: any = await autoRefund({
      orderId,
      razorpayPaymentId,
      reason:
        lateCaptureOrigin?.reason ??
        `Automatic refund — order could not be fulfilled (${input.reason})`,
      // Same deterministic identity shape as the expiry path, but scoped to the
      // fulfilment failure so the two lanes can never collide on one payment.
      refundRequestId:
        lateCaptureOrigin?.requestId ??
        `unful_${String(orderId).replace(/[^A-Za-z0-9_-]/g, "")}_${String(
          razorpayPaymentId
        ).replace(/[^A-Za-z0-9_-]/g, "")}`.slice(0, 120),
    });
    const refundId = typeof result?.id === "string" ? result.id : "";
    const reused = result?.reused === true;
    // Same rule as the cancelled-order lane: a gateway `pending` is accepted,
    // not settled. Reporting `refunded: true` here made captureFulfillment
    // write the terminal `refunded` gate, so a later bank failure could never
    // be retried.
    if (String((result as any)?.status || "").toLowerCase() === "pending") {
      // Same rule as the cancelled-order lane: never alert-and-return on a
      // pending acceptance. Park the capture durably and (re)seed the
      // `refund_pending` lane with this payment id, preserving the caller's
      // gate detail/reason/attempts, so a later bank failure is resumable
      // from the sweep. A late-capture-origin resume additionally refreshes
      // its retry record and staff review row under the original identity.
      await parkLateCapture(
        input,
        `unfulfillable_${input.reason}_refund_pending`,
        refundId
          ? `gateway refund ${refundId} accepted as pending; not settled yet`
          : "gateway refund accepted as pending; not settled yet"
      );
      try {
        const freshSnap = await orderRef.get();
        const fresh = ((freshSnap.exists ? freshSnap.data() : null) || {}) as Record<
          string,
          any
        >;
        const freshGate = captureGateOf(fresh, razorpayPaymentId);
        const rawFreshGate =
          fresh.captureFulfillment &&
          typeof fresh.captureFulfillment === "object" &&
          !Array.isArray(fresh.captureFulfillment)
            ? fresh.captureFulfillment
            : null;
        const now = Date.now();
        await orderRef.set(
          {
            captureFulfillment: {
              state: "refund_pending",
              paymentId: razorpayPaymentId,
              atMs: now,
              attempts: freshGate?.attempts ? freshGate.attempts : 1,
              detail:
                (typeof rawFreshGate?.detail === "string" && rawFreshGate.detail) ||
                input.detail ||
                input.reason,
              reason:
                (typeof rawFreshGate?.reason === "string" && rawFreshGate.reason) ||
                input.reason,
              refundId: refundId || null,
              lastError: refundId
                ? `gateway_pending:${refundId}`.slice(0, 300)
                : "gateway_pending",
              // Preserve the gate claim fence: this lane write must never
              // strip the current owner's token (see captureFulfillment).
              ...(typeof (rawFreshGate as any)?.capturedClaimToken === "string" &&
              (rawFreshGate as any).capturedClaimToken
                ? { capturedClaimToken: (rawFreshGate as any).capturedClaimToken }
                : {}),
              ...(typeof (rawFreshGate as any)?.capturedClaimedAtMs === "number" &&
              (rawFreshGate as any).capturedClaimedAtMs > 0
                ? { capturedClaimedAtMs: (rawFreshGate as any).capturedClaimedAtMs }
                : {}),
            },
            captureFulfillmentState: "refund_pending",
          },
          { merge: true }
        );
        if (lateCaptureOrigin) {
          const prior = priorLateCaptureRefundAttempts(fresh, razorpayPaymentId);
          await persistLateCaptureRefundPending({
            orderRef,
            input,
            kind:
              rawFreshGate?.detail === "late_capture_after_customer_cancel"
                ? "customer_cancelled_before_acceptance"
                : "expiry",
            // Same no-charge rule as the cancelled-order lane: a reused
            // pending receipt is a replay, not a new gateway attempt.
            attempts: reused ? Math.max(prior.attempts, 1) : prior.attempts + 1,
            refundId,
          });
          await queueLateCapturePendingReviewRow({
            orderId,
            razorpayPaymentId,
            capturedPaise,
            branchId: fresh.branchId,
            refundId,
          });
        }
      } catch (persistErr: any) {
        console.warn(
          `[LateCapture] unfulfillable pending-refund lane persist failed for ${razorpayPaymentId}:`,
          persistErr?.message || persistErr
        );
      }
      await captureErrorSnapshot({
        source: "payments",
        severity: "medium",
        message: `Unfulfillable capture ${razorpayPaymentId} on order ${orderId} — refund ${refundId} accepted as PENDING at the gateway; gate left resumable`,
        orderId,
        razorpayPaymentId,
      }).catch(() => undefined);
      // Structural pending (identity stays the `unful_…`/`latecap_…` request id
      // minted above): the capture gate must park the lane at `refund_pending`,
      // never overwrite it as `refund_failed`.
      return {
        refunded: false,
        pending: true,
        refundId,
        reused,
        detail: GATEWAY_PENDING_REFUND_DETAIL,
      };
    }
    await captureErrorSnapshot({
      source: "payments",
      severity: "medium",
      message: reused
        ? `Unfulfillable capture ${razorpayPaymentId} on order ${orderId} — refund ${refundId} already issued (replayed)`
        : `Unfulfillable capture ${razorpayPaymentId} on order ${orderId} (${input.reason}) — automatically refunded in full (refund ${refundId}); no KOT`,
      orderId,
      razorpayPaymentId,
    }).catch(() => undefined);
    return { refunded: true, refundId, reused };
  } catch (err: any) {
    await parkLateCapture(input, `unfulfillable_${input.reason}_refund_failed`, err?.message);
    await captureErrorSnapshot({
      source: "payments",
      severity: "high",
      message: `Automatic refund FAILED for unfulfillable capture ${razorpayPaymentId} on order ${orderId} (${input.reason}) — manual refund required`,
      orderId,
      razorpayPaymentId,
      errorStack: err?.stack,
    }).catch(() => undefined);
    return { refunded: false, detail: err?.message || String(err) };
  }
}
