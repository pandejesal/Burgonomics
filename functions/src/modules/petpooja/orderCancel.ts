import { db } from "../../core/firebase";
import { FieldValue } from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import { assertLivePetpoojaContext, isDeclaredProduction } from "../../config/env";
import {
  getPetpoojaConfig,
  isPetpoojaEnabled,
  PetpoojaNotConfiguredError,
} from "./client";
import {
  buildPosCancelRequestBody,
  posCancelReasonText,
  readPosCancelAck,
  PETPOOJA_CANCEL_REASON_MAX_CHARS,
  type PosCancelAck,
} from "./cancelPayload";
import {
  PETPOOJA_MAX_RETRY_ATTEMPTS,
  petpoojaRetryScheduledAtMs,
} from "./retryBackoff";
import { dispatchFCM } from "../notifications/fcm.service";
import { processPendingPosCancelSideEffects } from "./cancelSideEffectsObligation";
import { loadBranchSecretsOutcome } from "../branches/branchSecrets";

/**
 * Petpooja "Update Order Status" — the CANCEL half of the POS bridge.
 *
 * WHY THIS MODULE EXISTS (audit 2026-11-20, pos-crm.md "Update Order Status
 * (cancel only)"): the vendor API was proven against the sandbox on 2026-11-20
 * (HTTP 200, success:"1", status:"-1" echoed — `petpooja-sandbox-20261120/
 * logs/02-update-order-status.json`), but NOTHING in the app called it. A
 * customer who cancelled was refunded while the POS kept the order live in the
 * kitchen queue: the kitchen cooked food nobody would collect, and staff
 * discovered it at the till. That is a real food-waste and money path.
 *
 * THE SINGLE ENTRY POINT. Every order cancellation in this backend commits its
 * status through `applyCancelSideEffects` (modules/orders/cancelSideEffects.ts):
 *   - the customer's own cancel  — `cancelOrderAsCustomer` (F24),
 *   - a staff cancel from the KDS — `bumpOrderStatus({status:"cancelled"})`,
 *   - a payment that never completed — `expireAbandonedUnpaidOrders` calls the
 *     same `bumpOrderStatus` with `onlyIfUnpaid`, so a capture-after-expiry
 *     cancel arrives here too.
 * The funnel calls `requestPetpoojaOrderCancel`, so no cancellation source can
 * silently skip the POS. A new cancel path that bypasses the funnel is a bug;
 * the funnel is the contract.
 *
 * EXACTLY-ONCE, AND NEVER FOR A NEVER-PUSHED ORDER:
 *   - eligibility is decided from POS FACTS on the order (`petpoojaOrderId`,
 *     `petpoojaAcceptedNoId`, `petpoojaStatus`/`petpoojaSyncStatus`). An order
 *     with no POS history is recorded `not_pushed` and NO request is ever made.
 *     `pending_retry` /
 *     `failed` / `blocked_configuration` rows are also refused: those states
 *     mean the KOT provably never reached the POS (a proven rejection or a
 *     pre-POST failure), and the retry worker retires a closed row without a
 *     POST (Astra F3 in orderPush.ts).
 *   - one transactional lease (`petpoojaCancelClaimedAt`, 10 minutes — the same
 *     TTL the KOT claim uses) means overlapping scheduler instances cannot both
 *     send. The recorded outcome (`cancelled`) is terminal, so a replay of the
 *     same cancellation sends nothing.
 *   - a retried cancel is SAFE, unlike a retried KOT. `update_order_status` with
 *     status "-1" is idempotent at the vendor: the second call re-cancels the
 *     same order. A KOT retry can ring the kitchen twice; a cancel retry
 *     cannot. That is why an AMBIGUOUS outcome (timeout, truncated body, 5xx)
 *     is retried here instead of being parked for reconciliation the way the
 *     KOT push is.
 *
 * RETRY / DEAD-LETTER — the SAME budget as the KOT push (`retryBackoff.ts`,
 * 5/10/20/40 minutes, 4 automatic retries). A cancel that cannot be delivered
 * is never dropped silently: it dead-letters to `failed` with `kotCancelFailed`
 * on the order, an error snapshot and an FCM alert to the branch, telling staff
 * to cancel it at the till by hand.
 *
 * DISABLED BRIDGE: `PETPOOJA_ENABLED=false` sends nothing. The intent is still
 * recorded (`pending`) so a cancellation that happens during a disabled window
 * is queued and resumes when the flag is re-enabled — a refunded customer must
 * not leave a phantom order in the POS because of an ops flag.
 */

/** How long a cancel lease blocks another instance (mirrors the KOT claim). */
export const PETPOOJA_CANCEL_CLAIM_TTL_MS = 10 * 60 * 1000;

/** Vendor `cancelReason` is free text; keep it short and PII-free. */
export { PETPOOJA_CANCEL_REASON_MAX_CHARS };

/**
 * Lanes the retry worker scans (equality-only: no composite index needed).
 *
 * P1: `processing` is a LEASED obligation, not a terminal state. A crash after
 * `claimCancelAttempt` but before the result is persisted leaves the order here;
 * the worker must scan it so an EXPIRED lease can be reclaimed. `claimCancelAttempt`
 * defers while the lease is live and takes it over once stale.
 */
export const PETPOOJA_CANCEL_OPEN_STATUSES = ["pending", "pending_retry", "processing"] as const;

/** Rows per lane per tick — the same bound the KOT retry worker uses. */
const CANCEL_SCAN_LIMIT = 100;

/**
 * Lane scans PAGE (100 rows at a time, `__name__` order + startAfter cursor)
 * until they have collected a full tick's worth of actionable (due or
 * budget-exhausted) rows, so >100 not-yet-due rows fetched first can no
 * longer starve due cancels behind them. The page cap bounds read
 * amplification per tick; collected rows leave the lane when processed, so
 * progress is guaranteed across ticks.
 */
const CANCEL_SCAN_MAX_PAGES = 20;

/**
 * Tick budget: the cancel schedule (index.ts `retryPetpoojaOrderCancels`)
 * allows 540s. Stop starting new pages/rows after this much wall time and
 * return the counts completed, leaving the rest for the next tick instead of
 * being killed mid-send.
 */
export const PETPOOJA_CANCEL_TICK_BUDGET_MS = 8 * 60 * 1000;

/** Persistent per-lane keyset cursor (scheduler-owned, loss is harmless). */
const CANCEL_SCAN_CURSOR_COLLECTION = "scheduler_locks";
const CANCEL_SCAN_CURSOR_PREFIX = "petpooja-cancel-scan-";

/** Bounded retry of durable cancel-alert markers per tick. */
const CANCEL_ALERT_RETRY_LIMIT = 20;

/**
 * Recorded states. `cancelled` / `not_pushed` / `failed` /
 * `blocked_configuration` / `pos_originated` are terminal: nothing is ever
 * sent again.
 */
export type PosCancelStatus =
  | "pending"
  | "processing"
  | "pending_retry"
  | "cancelled"
  | "not_pushed"
  | "failed"
  | "blocked_configuration"
  // The POS itself cancelled the order (POS-originated webhook/obligation).
  // No outbound cancel POST may ever be sent for it.
  | "pos_originated";

/** What one call to `requestPetpoojaOrderCancel` achieved. */
export type PosCancelOutcome =
  | "cancelled"
  | "already_cancelled"
  | "pending_retry"
  | "deferred"
  | "busy"
  | "not_pushed"
  | "failed"
  | "blocked_configuration"
  // The vendor ack carried no order id, so ticketing cannot prove which POS
  // ticket closed; a human must cancel it in the dashboard.
  | "manual_required"
  | "disabled"
  | "missing"
  | "unsupported"
  | "not_cancelled"
  // The POS already cancelled this order (POS-originated); no outbound call.
  | "skipped_pos_originated";

const TERMINAL_STATUSES: ReadonlySet<string> = new Set([
  "cancelled",
  "not_pushed",
  "failed",
  "blocked_configuration",
  // The vendor ack could not identify the ticket (no POS order id either
  // stored or echoed). Retrying cannot resolve it; a human must cancel in the
  // Petpooja dashboard. Terminal so the retry budget is not burned.
  "manual_required",
  "pos_originated",
]);

/** Numeric-first read: a serverTimestamp sentinel must not read as 0. */
function numberField(raw: any): number {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (raw && typeof raw.toMillis === "function") {
    const ms = Number(raw.toMillis());
    return Number.isFinite(ms) ? ms : 0;
  }
  if (raw && typeof raw === "object" && typeof raw.seconds === "number") {
    const ms = Number(raw.seconds) * 1000;
    return Number.isFinite(ms) ? ms : 0;
  }
  return 0;
}

/** The status string on an order (legacy docs store it as a plain string). */
function orderStatusCode(order: any): string {
  const raw =
    typeof order?.status === "object" && order?.status !== null
      ? order.status.code
      : order?.status;
  return String(raw ?? "").trim().toUpperCase();
}

/**
 * Both spellings of the POS status on an order, canonical first.
 *
 * `petpoojaStatus` is the canonical field and `petpoojaSyncStatus` its mirror,
 * but legacy/partial rows (and a crashed mirror write) carry only ONE of them.
 * Reading a single field judged a `petpoojaSyncStatus: "reconciliation_required"`
 * / `"synced"` / `"accepted_unconfirmed"` row as never-pushed, recorded
 * `not_pushed` and left a refunded order live in the kitchen (W5-R6-F3).
 */
function posSyncStatuses(order: any): string[] {
  const statuses: string[] = [];
  for (const raw of [order?.petpoojaStatus, order?.petpoojaSyncStatus]) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    const status = raw.trim();
    if (!statuses.includes(status)) statuses.push(status);
  }
  return statuses;
}

/**
 * The same POS facts as `petpoojaStatus=…` / `petpoojaSyncStatus=…` tokens, so
 * audit copy names the FIELD that carries the status. A mirror-only
 * `processing` row used to be reported as `(petpoojaStatus=processing)` — a
 * label on the field that was empty (W6-R6-F2).
 */
function posStatusSpellings(order: any): string[] {
  const spellings: string[] = [];
  for (const [field, raw] of [
    ["petpoojaStatus", order?.petpoojaStatus],
    ["petpoojaSyncStatus", order?.petpoojaSyncStatus],
  ] as const) {
    const status = typeof raw === "string" ? raw.trim() : "";
    if (!status) continue;
    const token = `${field}=${status}`;
    if (!spellings.includes(token)) spellings.push(token);
  }
  return spellings;
}

/**
 * True when this order can be shown to exist at the POS. This is the ONLY gate
 * that permits a vendor call, so it is deliberately narrow: an acceptance
 * marker, an id-less acceptance, or a parked ambiguity (the POS may hold it).
 *
 * `processing` (a push in flight) is handled separately — it DEFERS, because
 * the KOT may be registered microseconds after this read.
 */
export function isPosCancelEligible(order: any): boolean {
  if (order?.petpoojaOrderId) return true;
  if (order?.petpoojaAcceptedNoId === true) return true;
  const statuses = posSyncStatuses(order);
  if (statuses.includes("synced") || statuses.includes("accepted_unconfirmed")) return true;
  // The POS may hold a ticket whose acknowledgement we could not persist.
  if (statuses.includes("reconciliation_required")) return true;
  if (order?.petpoojaAmbiguousProcessing === true) return true;
  return false;
}

/** Why an ineligible order must not be cancelled at the POS (audit copy). */
export function posCancelIneligibilityReason(order: any): string {
  const statuses = posSyncStatuses(order);
  const has = (status: string) => statuses.includes(status);
  if (has("pending_retry")) {
    return "KOT push never reached the POS (pending_retry) — the retry worker retires a closed order without a POST";
  }
  if (has("failed") || order?.kotSyncFailed === true) {
    return "KOT push dead-lettered — the POS never received this order";
  }
  if (has("blocked_configuration")) {
    return "KOT push was blocked on configuration — the POS never received this order";
  }
  if (has("not_applicable")) {
    // A retired row is still "no recorded acceptance" — keep the audit prefix
    // that every skip reason shares so log searches find all of them, and add
    // the specific cause after it.
    return "no recorded POS acceptance — order was retired as never-sent (not_applicable)";
  }
  // Report BOTH spellings with the field that actually carries each one: a
  // mirror-only status is the truth this audit must show, not a misleading
  // "petpoojaStatus=..." label over an empty canonical field.
  const spellings = posStatusSpellings(order);
  return `no recorded POS acceptance (${spellings.length ? spellings.join(", ") : "(none)"})`;
}

/** True while another sender holds the KOT push lease. */
function pushClaimIsLive(order: any, nowMs: number): boolean {
  const claimedAt = numberField(order?.petpoojaPushClaimedAt);
  return claimedAt > 0 && nowMs - claimedAt < PETPOOJA_CANCEL_CLAIM_TTL_MS;
}

export type PosCancelDecision =
  | { kind: "send"; posOrderId: string }
  | { kind: "defer"; reason: string }
  | { kind: "skip"; reason: string };

/**
 * Decide what to do for this order RIGHT NOW, from a fresh snapshot.
 *
 * `defer` is the race guard: a KOT push that already owns the lease will write
 * an acceptance when it returns, and cancelling before that write would leave a
 * live order in the POS. The intent is parked as `pending` and the 5-minute
 * worker re-decides once the push has settled.
 */
export function planPetpoojaOrderCancel(
  order: any,
  nowMs: number = Date.now()
): PosCancelDecision {
  // A marker-bearing `processing` row is NOT an in-flight push: the POS
  // acceptance marker is already durable, but the status write that should
  // have flipped `petpoojaStatus` to synced never landed (the push scheduler
  // skips marker-bearing stale processing rows). Defying the push metadata
  // forever would deadlock the cancel obligation; treat the recorded marker
  // as proof the POS holds the ticket and let the cancel proceed.
  const hasAcceptanceMarker =
    Boolean(order?.petpoojaOrderId) || order?.petpoojaAcceptedNoId === true;
  // DEFER FIRST, BEFORE ELIGIBILITY. A push that is still in flight has not
  // written its POS fact yet, so this snapshot cannot prove the order is
  // absent from the POS — judging it ineligible here would record `not_pushed`
  // and race the acceptance write, leaving a live order in the kitchen.
  //
  // W6-R6-F2 (P3): `processing` is written to BOTH spellings by the push claim,
  // but a legacy/partial row can carry it in the MIRROR alone. Deciding from
  // `petpoojaStatus` only made such a row look never-pushed: it was recorded
  // `not_pushed` (terminal) while the POS may have held the ticket, and no
  // scheduler lane repairs it — `petpooja.scheduler.ts` crash-scans
  // `petpoojaStatus == "processing"` exclusively. Both spellings are read
  // below; a NON-EMPTY canonical field still wins over the mirror.
  const canonicalPosStatus =
    typeof order?.petpoojaStatus === "string" ? order.petpoojaStatus.trim() : "";
  const mirrorPosStatus =
    typeof order?.petpoojaSyncStatus === "string" ? order.petpoojaSyncStatus.trim() : "";
  const processing = canonicalPosStatus === "processing";
  const mirrorOnlyProcessing = !canonicalPosStatus && mirrorPosStatus === "processing";
  const livePushClaim = pushClaimIsLive(order, nowMs);
  if (processing) {
    // Marker-bearing stale processing row: the POS already has the ticket and
    // the push lease is no longer live — recover by proceeding, never defer
    // forever. A marker with a LIVE push lease still defers until the lease
    // settles/expires.
    if (!hasAcceptanceMarker || livePushClaim) {
      return { kind: "defer", reason: "KOT push in flight (petpoojaStatus=processing)" };
    }
  }
  if (livePushClaim && !(processing && hasAcceptanceMarker)) {
    // A live lease defers whichever spelling reports `processing`; it is never
    // live for ever (PETPOOJA_CANCEL_CLAIM_TTL_MS), so the row terminates as
    // soon as the push settles or its claim expires.
    return { kind: "defer", reason: "KOT push lease is live" };
  }
  // A `pending_retry` row is normally "provably never sent". That proof does
  // NOT hold when a send-claim timestamp survives (a sender crashed between
  // the claim and its ack, or the durable queue stamped `pending_retry` over a
  // claim it never cleared): the KOT may be live at the POS. Recording the
  // terminal `not_pushed` there would mean no cancel was ever POSTed while the
  // kitchen holds a live ticket. Defer instead - the KOT lane parks such rows
  // `reconciliation_required` (eligible), or the retry succeeds and the row
  // becomes eligible once the acceptance marker lands.
  if (
    !isPosCancelEligible(order) &&
    posSyncStatuses(order).includes("pending_retry") &&
    numberField(order?.petpoojaPushClaimedAt) > 0
  ) {
    return {
      kind: "defer",
      reason: "KOT send claim exists with an unresolved outcome - the POS may hold this order",
    };
  }
  if (mirrorOnlyProcessing) {
    // The push lease is NOT live (checked above), so the POST is settled. A
    // deferred mirror-only row would be re-decided as `pending` on every tick
    // with nothing to repair it, and a terminal `not_pushed` would be a lie
    // whenever the POS did receive the KOT. Send the idempotent vendor cancel
    // instead: the POS re-cancels harmlessly, and an ack that cannot be bound
    // to a stored POS id parks `manual_required` with a staff page.
    return { kind: "send", posOrderId: "" };
  }
  if (!isPosCancelEligible(order)) {
    return { kind: "skip", reason: posCancelIneligibilityReason(order) };
  }
  return { kind: "send", posOrderId: String(order?.petpoojaOrderId || "") };
}

// `posCancelReasonText`, `readPosCancelAck` and the request-body builder live in
// ./cancelPayload.ts — a dependency-free module that the sandbox probe compiles
// and posts from, so the proof sends the same bytes this module sends.
export { posCancelReasonText, readPosCancelAck, buildPosCancelRequestBody } from "./cancelPayload";
export type { PosCancelAck } from "./cancelPayload";

interface PosCancelVendorMeta {
  vendorErrorCode?: string;
  httpStatus?: number;
  vendorMessage?: string;
}

class PosCancelBlockedConfigurationError extends Error {
  readonly petpoojaCancelBlockedConfiguration = true;
  readonly vendorErrorCode?: string;
  readonly httpStatus?: number;
  readonly vendorMessage?: string;
  constructor(message: string, meta: PosCancelVendorMeta = {}) {
    super(message);
    this.name = "PosCancelBlockedConfigurationError";
    this.vendorErrorCode = meta.vendorErrorCode;
    this.httpStatus = meta.httpStatus;
    this.vendorMessage = meta.vendorMessage;
  }
}

/**
 * Non-OK / refused vendor answer that remains retryable (5xx, timeout-shaped
 * statuses, unreadable bodies, 200 refusal). Carries the parsed vendor error
 * code/message so `recordCancelFailure` can persist them for audit instead of
 * discarding the response body.
 */
class PosCancelVendorHttpError extends Error {
  readonly httpStatus?: number;
  readonly vendorErrorCode?: string;
  readonly vendorMessage?: string;
  constructor(message: string, meta: PosCancelVendorMeta = {}) {
    super(message);
    this.name = "PosCancelVendorHttpError";
    this.httpStatus = meta.httpStatus;
    this.vendorErrorCode = meta.vendorErrorCode;
    this.vendorMessage = meta.vendorMessage;
  }
}

/**
 * A DETERMINISTICALLY contradictory acknowledgement: the vendor claimed
 * success (or refused with a success status) while also carrying a failure
 * code/status veto (`readPosCancelAck` flags these `contradictory: true`).
 * Re-POSTing would only re-elicit the same contradiction, so the caller
 * parks the row `manual_required` and alerts immediately — it must NOT burn
 * the ~75-minute retry budget silently. Transport failures (HTTP 5xx,
 * unreadable bodies) stay generic errors and remain retryable.
 */
class PosCancelContradictoryAckError extends Error {
  readonly petpoojaCancelContradictoryAck = true;
  readonly ack: PosCancelAck;
  constructor(ack: PosCancelAck) {
    super(
      `Petpooja cancel contradictory acknowledgement: ${ack.message}`.slice(0, 300)
    );
    this.name = "PosCancelContradictoryAckError";
    this.ack = ack;
  }
}

async function capturePosCancelSnapshot(
  snapshot: any,
  options?: { snapshotId?: string }
): Promise<void> {
  try {
    const { captureErrorSnapshot } = await import("../../core/errors");
    await captureErrorSnapshot(snapshot, options);
  } catch (err: any) {
    // Snapshotting is best-effort, but a failed snapshot must never be silent.
    logger.error(
      "[Petpooja Cancel] failed to capture error snapshot:",
      err?.message || err
    );
  }
}

function sanitizeCancelAuditToken(value: unknown, maxChars: number): string {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, "")
    .trim()
    .slice(0, maxChars);
}

/**
 * Parse a non-OK vendor body without assuming JSON: returns a bounded,
 * sanitized error code + message (+ raw snippet fallback) for audit/state.
 */
async function parseCancelErrorResponse(response: any): Promise<{
  vendorCode: string;
  vendorMessage: string;
  rawSnippet: string;
}> {
  let raw = "";
  try {
    if (response && typeof response.text === "function") {
      raw = await response.text();
    } else if (response && typeof response.json === "function") {
      raw = JSON.stringify(await response.json());
    }
  } catch {
    raw = "";
  }
  const rawSnippet = sanitizeCancelAuditToken(raw, 200);
  if (!raw) return { vendorCode: "", vendorMessage: "", rawSnippet: "" };
  let parsed: any = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { vendorCode: "", vendorMessage: rawSnippet, rawSnippet };
  }
  let vendorCode = "";
  const codeCandidates = [
    parsed.errorCode,
    parsed.error_code,
    parsed.code,
    parsed.error && typeof parsed.error === "object" ? parsed.error.code : undefined,
  ];
  for (const candidate of codeCandidates) {
    if (candidate === undefined || candidate === null) continue;
    const token = sanitizeCancelAuditToken(candidate, 48);
    if (token && token !== "0" && token !== "200") {
      vendorCode = token;
      break;
    }
  }
  let vendorMessage = "";
  const messageCandidates = [
    parsed.message,
    parsed.error_message,
    parsed.error && typeof parsed.error === "object" ? parsed.error.message : undefined,
    typeof parsed.error === "string" ? parsed.error : undefined,
    parsed.detail,
  ];
  for (const candidate of messageCandidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      vendorMessage = sanitizeCancelAuditToken(candidate, 200);
      break;
    }
  }
  if (!vendorMessage && !vendorCode) vendorMessage = rawSnippet;
  return { vendorCode, vendorMessage, rawSnippet };
}

function strictPetpoojaRuntime(): boolean {
  const raw = String(process.env.BURGONOMICS_ENV || "")
    .trim()
    .toLowerCase();
  if (raw === "staging" || raw === "production") return true;
  if (raw === "dev") return false;
  return isDeclaredProduction();
}

/**
 * One vendor POST. Throws on every non-success; the caller classifies.
 *
 * Body shape is the one proven in the sandbox on 2026-11-20:
 * `{app_key, app_secret, access_token, restID, orderID, clientorderID,
 *   cancelReason, status:"-1"}` against
 * `https://qle1yy2ydc.execute-api.ap-southeast-1.amazonaws.com/V1/update_order_status`.
 * `orderID` is "" when the vendor issued none (the sandbox's normal answer);
 * `clientorderID` is OUR order id, which is what the POS echoes back.
 */
async function postPosCancel(
  orderId: string,
  order: any,
  reason?: string
): Promise<{ ack: PosCancelAck; sentRestId: string }> {
  // ZERO-MOCK runtime gate: in a declared-production process the mock flag
  // must never turn a cancel into a phantom operation. Refuse terminally (a
  // configuration fault, not a retryable vendor failure).
  try {
    assertLivePetpoojaContext(`POS cancel for order ${orderId}`);
  } catch (err: any) {
    throw new PosCancelBlockedConfigurationError(
      String(err?.message || err).slice(0, 300),
      { vendorErrorCode: "MOCK_PETPOOJA_POS_IN_PRODUCTION" }
    );
  }
  const branchId = typeof order?.branchId === "string" ? order.branchId : "";
  if (!branchId) {
    throw new PosCancelBlockedConfigurationError(
      `Order ${orderId} has no branchId — cannot resolve the Petpooja outlet for the cancel`
    );
  }
  // SEC-11: the outlet binding lives in `branch_secrets/{branchId}` (brand-only
  // rules). The ONLY legacy read is inside the loader itself (non-strict mode,
  // alerted); in strict mode a `branches.petpoojaStoreId`-only outlet is
  // blocked below instead of cancelling at a stale outlet.
  let loaderOutcome;
  try {
    loaderOutcome = await loadBranchSecretsOutcome(branchId);
  } catch (err: any) {
    const code = sanitizeCancelAuditToken(err?.code || "READ_ERROR", 64);
    await capturePosCancelSnapshot({
      source: "petpooja",
      severity: "high",
      message: `POS cancel for order ${orderId} paused: branch_secrets read threw (code ${code}) — will retry instead of blocking configuration`,
      orderId,
      branchId,
      context: { reason: "branch_secrets_read_failed", errorCode: code },
    });
    throw new PosCancelVendorHttpError(
      `Petpooja cancel temporary branch_secrets read failure (${code}) — retryable`,
      { vendorErrorCode: code }
    );
  }
  if (!loaderOutcome.ok) {
    await capturePosCancelSnapshot({
      source: "petpooja",
      severity: "high",
      message: `POS cancel for order ${orderId} paused: branch_secrets read failed at ${loaderOutcome.collection} (code ${loaderOutcome.code}) — will retry instead of blocking configuration`,
      orderId,
      branchId,
      context: {
        reason: "branch_secrets_read_failed",
        errorCode: loaderOutcome.code,
        collection: loaderOutcome.collection,
        failureKinds: loaderOutcome.failures.map((f) => f.kind),
      },
    });
    throw new PosCancelVendorHttpError(
      `Petpooja cancel temporary branch_secrets read failure (${loaderOutcome.code}) — retryable`,
      { vendorErrorCode: loaderOutcome.code }
    );
  }
  const restId = loaderOutcome.secrets.petpoojaStoreId;
  if (!restId) {
    // Fail closed and loud: cancelling at the wrong outlet (or at a guessed
    // one) would close somebody else's order. Not retryable — the mapping is
    // an ops task.
    const conflict = loaderOutcome.conflictingBinding === true;
    throw new PosCancelBlockedConfigurationError(
      conflict
        ? `Branch ${branchId} has conflicting Petpooja outlet bindings (branch_secrets.petpoojaStoreId/petpoojaRestId) — cannot cancel order ${orderId} at the POS`
        : `Branch ${branchId} has no linked Petpooja outlet (branch_secrets.petpoojaStoreId) — cannot cancel order ${orderId} at the POS`,
      { vendorErrorCode: conflict ? "CONFLICTING_OUTLET_BINDING" : "UNLINKED_OUTLET" }
    );
  }

  let config;
  try {
    config = getPetpoojaConfig("cancel");
  } catch (err: any) {
    if (
      err instanceof PetpoojaNotConfiguredError ||
      err?.code === "PETPOOJA_NOT_CONFIGURED" ||
      /PETPOOJA_NOT_CONFIGURED/.test(String(err?.message || ""))
    ) {
      throw new PosCancelBlockedConfigurationError(
        String(err?.message || err).slice(0, 300),
        { vendorErrorCode: "PETPOOJA_NOT_CONFIGURED" }
      );
    }
    throw err;
  }
  if (!String(config.cancelUrl || "").trim()) {
    throw new PosCancelBlockedConfigurationError(
      `PETPOOJA_NOT_CONFIGURED: PETPOOJA_CANCEL_URL unset — cannot cancel order ${orderId}`,
      { vendorErrorCode: "PETPOOJA_NOT_CONFIGURED" }
    );
  }
  const creds = [config.appKey, config.appSecret, config.accessToken].map((v) =>
    String(v || "").trim()
  );
  const anyCredential = creds.some(Boolean);
  const allCredentials = creds.every(Boolean);
  // Preserve hermetic test/dev semantics where all credentials are stubbed
  // empty; a strict process (staging/production) or a PARTIALLY configured
  // credential trio is a deterministic configuration block, never a retry burn.
  if ((strictPetpoojaRuntime() && !allCredentials) || (anyCredential && !allCredentials)) {
    throw new PosCancelBlockedConfigurationError(
      `PETPOOJA_NOT_CONFIGURED: Petpooja cancel credentials incomplete (APP_KEY/APP_SECRET/ACCESS_TOKEN) — cannot cancel order ${orderId}`,
      { vendorErrorCode: "PETPOOJA_NOT_CONFIGURED" }
    );
  }

  const response = await fetch(config.cancelUrl, {
    method: "POST",
    // Credentials ride in headers/body: a redirect must never be followed
    // (it could replay them at a different origin). Surface it as an error.
    redirect: "error",
    // A hung gateway must not hold the function until the platform timeout.
    signal: AbortSignal.timeout(15_000),
    headers: {
      "Content-Type": "application/json",
      "Content-Type-Override": "application/json",
      // Same dual header set the proven save_order call sends.
      "app-key": config.appKey,
      "app-secret": config.appSecret,
      "access-token": config.accessToken,
      Content_key: config.appKey,
      Authorization: `Bearer ${config.accessToken}`,
    },
    body: JSON.stringify(
      buildPosCancelRequestBody({
        orderId,
        posOrderId: order?.petpoojaOrderId || "",
        restId,
        reason,
        credentials: {
          appKey: config.appKey,
          appSecret: config.appSecret,
          accessToken: config.accessToken,
        },
      })
    ),
  });

  if (!response.ok) {
    const status = Number(response.status) || 0;
    const parsedError = await parseCancelErrorResponse(response);
    const message = (
      `Petpooja cancel HTTP ${response.status ?? "(no status)"}` +
      (parsedError.vendorCode ? ` [${parsedError.vendorCode}]` : "") +
      (parsedError.vendorMessage ? `: ${parsedError.vendorMessage}` : "")
    ).slice(0, 300);
    const meta: PosCancelVendorMeta = {
      httpStatus: status > 0 ? status : undefined,
      vendorErrorCode: parsedError.vendorCode || undefined,
      vendorMessage: parsedError.vendorMessage || undefined,
    };
    // 4xx (except timeout/rate-limit shapes) and auth failures are
    // deterministic configuration/credentials/request faults: park terminally
    // so the 75-minute budget is not burned re-POSTing the same rejection.
    // 5xx, 408/429 and transport errors stay retryable.
    if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
      throw new PosCancelBlockedConfigurationError(message, meta);
    }
    throw new PosCancelVendorHttpError(message, meta);
  }
  let body: any;
  try {
    body = await response.json();
  } catch (err: any) {
    // A cancel retry is safe (see the header), so an unreadable body is a
    // retryable failure rather than a reconciliation park.
    throw new PosCancelVendorHttpError(
      `Petpooja cancel answered HTTP ${response.status ?? 200} with an unreadable body (${err?.message || err})`.slice(
        0,
        300
      ),
      { httpStatus: Number(response.status) || undefined }
    );
  }
  const ack = readPosCancelAck(body);
  if (!ack.ok) {
    if (ack.contradictory) throw new PosCancelContradictoryAckError(ack);
    throw new PosCancelVendorHttpError(
      `Petpooja cancel refused${ack.vendorCode ? ` [${ack.vendorCode}]` : ""}: ${ack.message}`.slice(
        0,
        300
      ),
      {
        httpStatus: Number(response.status) || undefined,
        vendorErrorCode: ack.vendorCode,
        vendorMessage: ack.message || undefined,
      }
    );
  }
  // Carry the outlet we actually addressed so the ack can be bound to it: the
  // vendor echoes `restID` without validating it.
  return { ack, sentRestId: restId };
}

function cancelReasonClass(reason?: string): string {
  if (reason === "staff_cancelled" || reason === "payment_not_completed") return reason;
  return "order_cancelled";
}

/**
 * Resolve the REAL cancellation class from the order facts when available,
 * rather than trusting the caller's legacy hard-coded `"order_cancelled"`:
 *   - `payment_not_completed` — unpaid expiry stamps this exact
 *     `cancellationReason` / `payment.failureReason`;
 *   - `staff_cancelled` — a staff-initiated cancel (requestedBy is neither
 *     `customer:{uid}`, nor a system/POS marker);
 *   - `order_cancelled` — customer/system cancels and the safe default.
 * Explicit specific classes and already-persisted specific classes are
 * preserved; a persisted generic `"order_cancelled"` is refined by facts so a
 * direct-claim retry reproduces the same vendor wording as the first attempt.
 */
function resolveCancelReasonClass(
  order: any,
  incomingReason?: string,
  incomingRequestedBy?: string
): string {
  const requestedBy = String(
    order?.petpoojaCancelRequestedBy || incomingRequestedBy || ""
  )
    .trim()
    .toLowerCase();
  const customerInitiated = requestedBy.startsWith("customer:");
  const cancellationReason = String(order?.cancellationReason || "").trim().toLowerCase();
  const paymentFailure = String(
    order?.payment?.failureReason || order?.paymentFailureReason || ""
  )
    .trim()
    .toLowerCase();
  // A customer's free-text cancellation reason is untrusted input and must not
  // spoof an internal class by literally typing "payment_not_completed".
  if (
    !customerInitiated &&
    (cancellationReason === "payment_not_completed" ||
      paymentFailure === "payment_not_completed")
  ) {
    return "payment_not_completed";
  }
  const explicitClass = cancelReasonClass(incomingReason);
  if (explicitClass === "payment_not_completed" || explicitClass === "staff_cancelled") {
    return explicitClass;
  }
  const storedClass = cancelReasonClass(order?.petpoojaCancelReasonClass);
  if (storedClass === "payment_not_completed" || storedClass === "staff_cancelled") {
    return storedClass;
  }
  const systemLike =
    !requestedBy ||
    requestedBy === "system" ||
    requestedBy === "petpooja" ||
    requestedBy === "pos" ||
    requestedBy === "auto";
  if (!customerInitiated && !systemLike) return "staff_cancelled";
  return "order_cancelled";
}

function intentPatch(reason: string | undefined, requestedBy: string, nowMs: number) {
  return {
    petpoojaCancelStatus: "pending",
    petpoojaCancelReason: posCancelReasonText(reason),
    // The CLASS is persisted so a retry reproduces the identical vendor text
    // instead of degrading every retry to the default wording.
    petpoojaCancelReasonClass: cancelReasonClass(reason),
    petpoojaCancelRequestedBy: String(requestedBy || "").slice(0, 120),
    petpoojaCancelRequestedAtMs: nowMs,
    petpoojaCancelRequestedAt: FieldValue.serverTimestamp(),
    petpoojaCancelNextRetryAtMs: null,
    petpoojaCancelClaimedAt: null,
    updatedAt: FieldValue.serverTimestamp(),
  };
}

/**
 * r2 P1: the SAME intent patch is written inside each cancellation transaction
 * (orderStatus / customerCancel) so a crash before the first claim still leaves
 * a durable, server-owned obligation for this worker.
 */
export function posCancelIntentPatch(
  reason: string | undefined,
  requestedBy: string,
  nowMs: number = Date.now()
): Record<string, any> {
  return intentPatch(reason, requestedBy, nowMs);
}

function notPushedPatch(reason: string) {
  return {
    petpoojaCancelStatus: "not_pushed",
    petpoojaCancelSkippedReason: reason.slice(0, 300),
    petpoojaCancelClaimedAt: null,
    petpoojaCancelNextRetryAtMs: null,
    updatedAt: FieldValue.serverTimestamp(),
  };
}

function cancelledPatch(ack: PosCancelAck) {
  return {
    petpoojaCancelStatus: "cancelled",
    petpoojaCancelCompletedAt: FieldValue.serverTimestamp(),
    petpoojaCancelAckMessage: ack.message.slice(0, 200),
    petpoojaCancelPosOrderId: ack.posOrderId || null,
    petpoojaCancelClaimedAt: null,
    petpoojaCancelNextRetryAtMs: null,
    lastPetpoojaCancelError: null,
    lastPetpoojaCancelErrorCode: null,
    lastPetpoojaCancelHttpStatus: null,
    lastPetpoojaCancelVendorMessage: null,
    updatedAt: FieldValue.serverTimestamp(),
  };
}

/** Persist parsed vendor error metadata alongside the human-readable error. */
function cancelErrorAuditFields(err: any): Record<string, any> {
  const codeRaw = err?.vendorErrorCode ?? err?.vendorCode;
  const httpRaw = Number(err?.httpStatus);
  const vendorMessage = err?.vendorMessage;
  return {
    lastPetpoojaCancelErrorCode:
      codeRaw !== undefined && codeRaw !== null && String(codeRaw).trim()
        ? sanitizeCancelAuditToken(codeRaw, 64)
        : null,
    lastPetpoojaCancelHttpStatus:
      Number.isFinite(httpRaw) && httpRaw > 0 ? Math.floor(httpRaw) : null,
    lastPetpoojaCancelVendorMessage:
      vendorMessage !== undefined && vendorMessage !== null && String(vendorMessage).trim()
        ? sanitizeCancelAuditToken(vendorMessage, 200)
        : null,
  };
}

/**
 * Pure retirement patch for a POS-originated cancellation. Exported so the
 * inbound POS-cancel transaction (item86ingSync.ts, outside this lane) can
 * retire any pending outbound cancel intent in the SAME transaction that
 * writes the POS cancel; the claim/worker path also self-heals by reading the
 * durable `petpoojaCancelSideEffectObligations/pcs_{orderId}` marker.
 */
export const POS_ORIGINATED_CANCEL_STATUS = "pos_originated";
export function posOriginatedCancelRetirementPatch(reason?: string): Record<string, any> {
  return {
    petpoojaCancelStatus: POS_ORIGINATED_CANCEL_STATUS,
    petpoojaCancelSkippedReason: (
      reason ||
      "Order was cancelled at the Petpooja POS (POS-originated) — no outbound cancel is needed"
    ).slice(0, 300),
    petpoojaCancelClaimedAt: null,
    petpoojaCancelNextRetryAtMs: null,
    // Clear any durable branch-alert retry marker: the POS already closed
    // this ticket, so a leftover `petpoojaCancelAlertPending: true` would
    // leave the alert-retry lane paging the branch to hand-cancel an order
    // that no longer needs hand-cancelling.
    petpoojaCancelAlertPending: false,
    petpoojaCancelAlertMessage: null,
    petpoojaCancelAlertLastError: null,
    petpoojaCancelAlertLastAttemptAtMs: null,
    petpoojaCancelAlertAttempts: 0,
    updatedAt: FieldValue.serverTimestamp(),
  };
}

function isPosOriginatedCancelObligation(data: any): boolean {
  if (!data || typeof data !== "object") return false;
  if (String(data.type || "") === "pos_originated_cancel") return true;
  const status = String(data.status || "");
  return (
    typeof data.orderId === "string" &&
    data.orderId.length > 0 &&
    (status === "pending" || status === "processing" || status === "done")
  );
}

/**
 * The vendor echoes ids without validating them, so `success:"1"` on a body
 * that carried `orderID:""` does not prove OUR ticket closed. Never record
 * "cancelled" in that case: stop retrying and tell staff to cancel it in the
 * Petpooja dashboard.
 *
 * `reason` names the specific identity contradiction when there is one; the
 * no-id case keeps its original copy.
 */
function manualRequiredPatch(ack: PosCancelAck, reason?: string) {
  const detail = reason
    ? `POS acknowledged the cancel but ${reason} — cancel this ticket in Petpooja by hand`
    : "POS acknowledged the cancel without an order id — cancel this ticket in Petpooja by hand; the ack cannot prove which ticket closed";
  // Explicit safe patch — deliberately NOT built from cancelledPatch(): a
  // manual_required row was NOT completed at the POS, so it must not gain
  // petpoojaCancelCompletedAt, and the ack's POS id must not be recorded as
  // this ticket's cancel id (it may name another ticket). Those two fields
  // are nulled EXPLICITLY (not merely omitted): under the caller's merge
  // write an omitted field would let a stale legacy completion stamp / POS
  // id from an earlier lifecycle survive on a row that was never completed.
  // petpoojaOrderId / lastPetpoojaCancelError are still left untouched.
  return {
    petpoojaCancelStatus: "manual_required",
    petpoojaCancelAckMessage: ack.message.slice(0, 200),
    petpoojaCancelSkippedReason: detail.slice(0, 300),
    petpoojaCancelCompletedAt: null,
    petpoojaCancelPosOrderId: null,
    petpoojaCancelClaimedAt: null,
    petpoojaCancelNextRetryAtMs: null,
    updatedAt: FieldValue.serverTimestamp(),
  };
}

/**
 * P1: persist a provider acknowledgement ONLY while the caller still owns the
 * lease it claimed. An interrupt/overlap can let another instance take over a
 * stale `processing` lease and send its own cancel; a late success from the old
 * instance must not clobber that newer state. Mirrors `recordCancelFailure`.
 *
 * IDENTITY (audit 2026-12-14): the ack must describe the ticket we sent.
 * `sentRestId` is the outlet from the request body; the order document supplies
 * our own id and the stored POS id. Any contradiction is `manual_required`
 * (terminal, alerted), never `cancelled`.
 */
type RecordPosCancelSuccessResult = {
  outcome: "recorded" | "manual_required" | "skipped" | "write_error";
  reason?: string;
};

async function recordPosCancelSuccessIfOwnedDetailed(
  orderId: string,
  ack: PosCancelAck,
  claimedAtMs: number,
  sentRestId: string = ""
): Promise<RecordPosCancelSuccessResult> {
  const ref = db.collection("orders").doc(orderId);
  if (!db || typeof (db as any).runTransaction !== "function") {
    // Fail closed: a plain write could overwrite a newer claim. Distinct from
    // a lost lease ("skipped"): the caller must report a write error honestly.
    return { outcome: "write_error" };
  }
  try {
    return await (db as any).runTransaction(async (tx: any) => {
      const snap = await tx.get(ref);
      const order = (snap.exists ? snap.data() : undefined) as any;
      if (!order) return { outcome: "skipped" as const };
      if (String(order.petpoojaCancelStatus || "") !== "processing") {
        return { outcome: "skipped" as const };
      }
      if (numberField(order.petpoojaCancelClaimedAt) !== claimedAtMs) {
        return { outcome: "skipped" as const };
      }

      const storedPosId = String(order.petpoojaOrderId || "").trim();
      const echoedPosId = String(ack.posOrderId || "").trim();
      const echoedClientId = String(ack.clientOrderId || "").trim();
      const echoedRestId = String(ack.restId || "").trim();
      const expectedRestId = String(sentRestId || "").trim();
      // Vendor echoes may differ only by case; identity comparisons are
      // case-insensitive (trimmed above), while messages keep the raw value.
      const sameIdentity = (a: string, b: string) =>
        a.toLowerCase() === b.toLowerCase();

      // Conditional-on-present: the vendor may omit any echo, and an absent
      // value is not evidence either way. Only a PRESENT contradiction counts.
      let identityProblem = "";
      if (echoedClientId && !sameIdentity(echoedClientId, orderId)) {
        identityProblem = `it names client order ${echoedClientId.slice(0, 64)} instead of ${orderId.slice(0, 64)}`;
      } else if (echoedRestId && expectedRestId && !sameIdentity(echoedRestId, expectedRestId)) {
        identityProblem = `it names outlet ${echoedRestId.slice(0, 64)} instead of ${expectedRestId.slice(0, 64)}`;
      } else if (storedPosId && echoedPosId && !sameIdentity(echoedPosId, storedPosId)) {
        identityProblem = `it names POS order ${echoedPosId.slice(0, 64)} but this ticket is ${storedPosId.slice(0, 64)}`;
      } else if (!storedPosId && echoedPosId && sameIdentity(echoedPosId, orderId)) {
        // Documented safeguard: the vendor echoes our client reference into
        // `orderID` without validating it. That is NOT proof a ticket closed.
        identityProblem = "it echoes our client reference as the POS order id, which cannot prove which ticket closed";
      }
      if (identityProblem) {
        const patch = manualRequiredPatch(ack, identityProblem);
        tx.set(ref, patch, { merge: true });
        return {
          outcome: "manual_required" as const,
          reason: patch.petpoojaCancelSkippedReason,
        };
      }

      // Identity proof: a stored POS order id, or a different POS id echoed in
      // the ack. The vendor's ack for a body with orderID:"" is not proof.
      if (!storedPosId && !echoedPosId) {
        const patch = manualRequiredPatch(ack);
        tx.set(ref, patch, { merge: true });
        return {
          outcome: "manual_required" as const,
          reason: patch.petpoojaCancelSkippedReason,
        };
      }
      tx.set(ref, cancelledPatch(ack), { merge: true });
      return { outcome: "recorded" as const };
    });
  } catch (err: any) {
    logger.warn(
      `[Petpooja Cancel] acknowledged write failed for order ${orderId}:`,
      err?.message || err
    );
    return { outcome: "write_error" };
  }
}

export async function recordPosCancelSuccessIfOwned(
  orderId: string,
  ack: PosCancelAck,
  claimedAtMs: number,
  sentRestId: string = ""
): Promise<"recorded" | "manual_required" | "skipped" | "write_error"> {
  return (await recordPosCancelSuccessIfOwnedDetailed(orderId, ack, claimedAtMs, sentRestId))
    .outcome;
}

/**
 * Lease-fenced `manual_required` write for a contradicted acknowledgement
 * (see PosCancelContradictoryAckError). Mirrors recordPosCancelSuccessIfOwned:
 * only the instance still holding the claim it sent under may park the row;
 * a lost lease leaves the newer owner's state untouched ("skipped").
 */
async function recordPosCancelContradictoryAckIfOwned(
  orderId: string,
  ack: PosCancelAck,
  claimedAtMs: number
): Promise<"manual_required" | "skipped" | "write_error"> {
  const ref = db.collection("orders").doc(orderId);
  if (!db || typeof (db as any).runTransaction !== "function") {
    return "write_error";
  }
  try {
    return await (db as any).runTransaction(async (tx: any) => {
      const snap = await tx.get(ref);
      const order = (snap.exists ? snap.data() : undefined) as any;
      if (!order) return "skipped" as const;
      if (String(order.petpoojaCancelStatus || "") !== "processing") return "skipped" as const;
      if (numberField(order.petpoojaCancelClaimedAt) !== claimedAtMs) return "skipped" as const;
      tx.set(
        ref,
        manualRequiredPatch(
          ack,
          "its acknowledgement contradicts itself and cannot prove the ticket closed"
        ),
        { merge: true }
      );
      return "manual_required" as const;
    });
  } catch (err: any) {
    logger.warn(
      `[Petpooja Cancel] contradictory-ack write failed for order ${orderId}:`,
      err?.message || err
    );
    return "write_error";
  }
}

type ClaimResult =
  | { state: "claimed"; order: any; claimedAtMs: number; reasonClass: string }
  | { state: "not_cancelled" }
  | { state: "already"; outcome: PosCancelOutcome }
  | { state: "not_pushed"; reason: string }
  | { state: "deferred"; reason: string }
  | { state: "not_due" }
  | { state: "busy" }
  | { state: "missing" }
  | { state: "unsupported" };

/**
 * Take the cancel lease, atomically, only if a send is still warranted.
 *
 * All reads precede the write inside the transaction (real Firestore rejects a
 * read after a write). Without `runTransaction` we FAIL CLOSED: no POST and no
 * mutation, because a plain read-then-send could stack a second cancel on top
 * of a live one.
 */
async function claimCancelAttempt(
  orderId: string,
  reason: string | undefined,
  requestedBy: string
): Promise<ClaimResult> {
  const ref = db.collection("orders").doc(orderId);
  if (!db || typeof (db as any).runTransaction !== "function") return { state: "unsupported" };
  try {
    return await (db as any).runTransaction(async (tx: any): Promise<ClaimResult> => {
      const snap = await tx.get(ref);
      const order = (snap.exists ? snap.data() : undefined) as any;
      if (!order) return { state: "missing" };

      // r2 P1: the vendor may only be contacted for an order whose cancellation
      // is ALREADY durable. Check inside the claim transaction so a stale read
      // cannot send a cancel for a live order.
      if (orderStatusCode(order) !== "CANCELLED") return { state: "not_cancelled" };

      const status = String(order.petpoojaCancelStatus || "");
      if (status === "cancelled") return { state: "already", outcome: "already_cancelled" };
      if (status === "not_pushed") return { state: "already", outcome: "not_pushed" };
      if (status === "failed") return { state: "already", outcome: "failed" };
      if (status === "blocked_configuration") {
        return { state: "already", outcome: "blocked_configuration" };
      }
      // Terminal human handoff (see TERMINAL_STATUSES): the vendor ack could
      // not prove which ticket closed, so a replay must NEVER re-POST — staff
      // were already paged to cancel that ticket in the dashboard by hand.
      if (status === "manual_required") {
        return { state: "already", outcome: "manual_required" };
      }
      if (status === POS_ORIGINATED_CANCEL_STATUS) {
        return { state: "already", outcome: "skipped_pos_originated" };
      }

      const nowMs = Date.now();
      const resolvedReasonClass = resolveCancelReasonClass(order, reason, requestedBy);

      // POS-originated cancellation: the POS already cancelled this ticket.
      // Retire any pending outbound intent BEFORE the due/lead checks so the
      // worker never POSTs a redundant cancel for a ticket the POS closed
      // (id-less POS orders would otherwise end manual_required with a false
      // staff page). The durable obligation is written in the same webhook
      // transaction as the POS cancel, so its existence is the proof.
      let posOriginated = false;
      try {
        const obligationRef = db
          .collection("petpoojaCancelSideEffectObligations")
          .doc(`pcs_${orderId}`);
        const obligationSnap = await tx.get(obligationRef);
        posOriginated =
          obligationSnap?.exists === true &&
          isPosOriginatedCancelObligation(
            typeof obligationSnap.data === "function" ? obligationSnap.data() : undefined
          );
      } catch (obligationErr: any) {
        // The obligation read is part of the pre-send transaction; a read
        // failure lets the transaction abort (no POST) and the worker retries.
        throw obligationErr;
      }
      if (posOriginated) {
        tx.set(ref, posOriginatedCancelRetirementPatch(), { merge: true });
        return { state: "already", outcome: "skipped_pos_originated" };
      }

      // A retry already on the shared backoff is the WORKER's to send: a client
      // that retries the cancel endpoint must not burn the budget in seconds.
      if (status === "pending_retry") {
        const scheduledAt = numberField(order.petpoojaCancelNextRetryAtMs);
        if (scheduledAt > nowMs) return { state: "not_due" };
      }
      if (status === "processing") {
        const claimedAt = numberField(order.petpoojaCancelClaimedAt);
        if (claimedAt > 0 && nowMs - claimedAt < PETPOOJA_CANCEL_CLAIM_TTL_MS) {
          return { state: "busy" };
        }
        // Stale lease (crashed worker): take it over below.
      }

      const decision = planPetpoojaOrderCancel(order, nowMs);
      if (decision.kind === "skip") {
        tx.set(ref, notPushedPatch(decision.reason), { merge: true });
        return { state: "not_pushed", reason: decision.reason };
      }
      if (decision.kind === "defer") {
        // Park the intent; the worker re-decides once the push has settled.
        if (status !== "pending" && status !== "pending_retry") {
          tx.set(ref, intentPatch(resolvedReasonClass, requestedBy, nowMs), { merge: true });
        }
        return { state: "deferred", reason: decision.reason };
      }

      // Consume ONE attempt atomically AT CLAIM TIME (including stale-lease
      // takeover). The budget used to increment only when the failure result
      // write landed, so a process that died — or whose result transaction
      // failed — after claiming left the count untouched: the worker could
      // reclaim and re-POST forever and dead-lettering stayed unreachable.
      // Consuming here makes every claim (POST or crash) spend budget
      // exactly once; recordCancelFailure below must therefore NOT increment
      // again, it only reads the count this claim already spent.
      const prevAttemptsRaw = Number(order.petpoojaCancelAttemptCount || 0);
      const prevAttempts =
        Number.isFinite(prevAttemptsRaw) && prevAttemptsRaw > 0
          ? Math.floor(prevAttemptsRaw)
          : 0;
      const patch: Record<string, any> = {
        petpoojaCancelStatus: "processing",
        petpoojaCancelClaimedAt: nowMs,
        petpoojaCancelAttemptCount: prevAttempts + 1,
        petpoojaCancelReason: posCancelReasonText(resolvedReasonClass),
        // Persist the resolved class on EVERY claim (direct-claim retries used
        // to lose it, so a retry degraded to the generic vendor wording).
        petpoojaCancelReasonClass: resolvedReasonClass,
        updatedAt: FieldValue.serverTimestamp(),
      };
      // A first attempt records the intent; a retry keeps its budget.
      if (status !== "pending" && status !== "pending_retry" && status !== "processing") {
        patch.petpoojaCancelRequestedBy = String(requestedBy || "").slice(0, 120);
        patch.petpoojaCancelRequestedAtMs = nowMs;
        patch.petpoojaCancelRequestedAt = FieldValue.serverTimestamp();
      }
      tx.set(ref, patch, { merge: true });
      return { state: "claimed", order, claimedAtMs: nowMs, reasonClass: resolvedReasonClass };
    });
  } catch (err: any) {
    logger.warn(
      `[Petpooja Cancel] claim transaction failed for order ${orderId} — no cancel sent:`,
      err?.message || err
    );
    return { state: "unsupported" };
  }
}

/** Commit a failure against OUR lease only. Returns the recorded lane. */
async function recordCancelFailure(
  orderId: string,
  err: any,
  claimedAtMs: number
): Promise<"retry" | "failed" | "blocked_configuration" | "skipped" | "write_error"> {
  const ref = db.collection("orders").doc(orderId);
  const blocked = err?.petpoojaCancelBlockedConfiguration === true;
  if (!db || typeof (db as any).runTransaction !== "function") {
    // Fail closed: a plain write could clobber a newer state (another instance
    // finished the cancel, an operator resolved it). The lease expires on its
    // own and the worker retries; distinguish this from a lost lease so the
    // caller reports honestly.
    logger.warn(
      `[Petpooja Cancel] no transaction support — leaving order ${orderId} on its expired lease`
    );
    return "write_error";
  }
  try {
    return await (db as any).runTransaction(async (tx: any) => {
      const snap = await tx.get(ref);
      const order = (snap.exists ? snap.data() : undefined) as any;
      if (!order) return "skipped" as const;
      if (String(order.petpoojaCancelStatus || "") !== "processing") return "skipped" as const;
      if (numberField(order.petpoojaCancelClaimedAt) !== claimedAtMs) return "skipped" as const;

      // The attempt was already consumed atomically at claim time
      // (claimCancelAttempt) — do NOT increment again here, or a normal
      // claim→failure cycle would double-spend the budget. Math.max(..., 1)
      // only covers a legacy in-flight claim from before claim-time
      // consumption, so even that path always makes progress.
      const attempts = Math.max(1, Number(order.petpoojaCancelAttemptCount || 0) || 0);
      const lastError = String(err?.message || err).slice(0, 300);
      const auditFields = cancelErrorAuditFields(err);

      if (blocked) {
        tx.set(
          ref,
          {
            petpoojaCancelStatus: "blocked_configuration",
            petpoojaCancelAttemptCount: attempts,
            lastPetpoojaCancelError: lastError,
            ...auditFields,
            petpoojaCancelClaimedAt: null,
            petpoojaCancelNextRetryAtMs: null,
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
        return "blocked_configuration" as const;
      }

      if (attempts > PETPOOJA_MAX_RETRY_ATTEMPTS) {
        tx.set(
          ref,
          {
            petpoojaCancelStatus: "failed",
            // Staff-visible: the POS still shows this order as live.
            kotCancelFailed: true,
            petpoojaCancelAttemptCount: attempts,
            lastPetpoojaCancelError: lastError,
            ...auditFields,
            petpoojaCancelClaimedAt: null,
            petpoojaCancelNextRetryAtMs: null,
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
        return "failed" as const;
      }

      tx.set(
        ref,
        {
          petpoojaCancelStatus: "pending_retry",
          petpoojaCancelAttemptCount: attempts,
          // Same 5/10/20/40-minute curve as the KOT push.
          petpoojaCancelNextRetryAtMs: petpoojaRetryScheduledAtMs(attempts),
          lastPetpoojaCancelError: lastError,
          ...auditFields,
          petpoojaCancelClaimedAt: null,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      return "retry" as const;
    });
  } catch (txErr: any) {
    logger.warn(
      `[Petpooja Cancel] failure write failed for order ${orderId}:`,
      txErr?.message || txErr
    );
    return "write_error";
  }
}

/**
 * Persist a durable alert-delivery marker on the order. Marker writes are
 * diagnostic only (the snapshot remains the hard trail), so they never throw;
 * update() is used after an existence read to avoid inventing an order doc.
 */
async function patchCancelAlertMarker(
  orderId: string,
  patch: Record<string, any>
): Promise<void> {
  try {
    if (!db || typeof (db as any).collection !== "function") return;
    const ref = db.collection("orders").doc(orderId);
    const snap = await ref.get();
    if (!snap?.exists) return;
    const payload = { ...patch, updatedAt: FieldValue.serverTimestamp() };
    if (typeof ref.update === "function") await ref.update(payload);
    else await ref.set(payload, { merge: true });
  } catch (err: any) {
    logger.warn(
      `[Petpooja Cancel] alert marker update failed for order ${orderId}:`,
      err?.message || err
    );
  }
}

function cancelAlertPayload(orderId: string, branchId: string) {
  return {
    topic: `branch_${branchId}_orders`,
    title: "Cancel this order in Petpooja",
    body: `Order #${orderId.substring(0, 6)} was cancelled but the POS cancel failed. Remove it at the till so the kitchen stops cooking it.`,
    data: { type: "kot_cancel_failed", orderId },
    purpose: "operational" as const,
    actor: { trusted: true },
  };
}

/**
 * Page the branch: the POS still has this order and a human must close it.
 * Exported for the notification-delivery lane: its result handling is the
 * "do not discard the dispatch result" contract under test.
 */
export async function alertCancelUndelivered(orderId: string, branchId: string, detail: string) {
  await capturePosCancelSnapshot({
    source: "petpooja",
    severity: "high",
    message: `POS cancel could not be delivered for order ${orderId} — cancel it at the till by hand (${detail})`,
    orderId,
    branchId,
  });
  if (!branchId) {
    logger.warn(
      `[Petpooja Cancel] branch alert skipped for order ${orderId}: missing branchId (${detail})`
    );
    return;
  }
  try {
    const delivered = await dispatchFCM(cancelAlertPayload(orderId, branchId));
    if (delivered === false) {
      // The snapshot above proves the POS cancel was missed; this one records
      // that the branch was ALSO never told. Both are operator-visible because
      // nobody is at the till waiting for a push that never arrived.
      logger.warn(
        `[Petpooja Cancel] branch alert for order ${orderId} reported no delivery — staff may not know the POS still holds it`
      );
      await capturePosCancelSnapshot({
        source: "petpooja",
        severity: "high",
        message: `POS cancel alert for order ${orderId} reached no device — the till still holds the order and nobody was notified`,
        orderId,
        branchId,
      });
      await patchCancelAlertMarker(orderId, {
        petpoojaCancelAlertPending: true,
        petpoojaCancelAlertMessage: String(detail || "").slice(0, 300),
        petpoojaCancelAlertLastError: "fcm_delivery_false",
        petpoojaCancelAlertLastAttemptAtMs: Date.now(),
        petpoojaCancelAlertAttempts: FieldValue.increment(1),
      });
    } else {
      await patchCancelAlertMarker(orderId, {
        petpoojaCancelAlertPending: false,
        petpoojaCancelAlertDeliveredAtMs: Date.now(),
        petpoojaCancelAlertLastError: null,
      });
    }
  } catch (err: any) {
    logger.warn("[Petpooja Cancel] branch alert failed:", err?.message || err);
    await capturePosCancelSnapshot({
      source: "petpooja",
      severity: "high",
      message: `POS cancel alert for order ${orderId} could not be sent (${String(err?.message || err).slice(0, 160)}) — the till still holds the order and nobody was notified`,
      orderId,
      branchId,
      context: { reason: "cancel_alert_dispatch_threw" },
      errorStack: err?.stack,
    });
    await patchCancelAlertMarker(orderId, {
      petpoojaCancelAlertPending: true,
      petpoojaCancelAlertMessage: String(detail || "").slice(0, 300),
      petpoojaCancelAlertLastError: String(err?.message || err).slice(0, 200),
      petpoojaCancelAlertLastAttemptAtMs: Date.now(),
      petpoojaCancelAlertAttempts: FieldValue.increment(1),
    });
  }
}

/**
 * Retry durable cancel-alert markers left by an undelivered/failed branch
 * page. Runs under the same tick deadline as the cancel lanes; a successful
 * dispatch clears the marker, a failure keeps it for the next tick.
 */
async function retryPendingCancelAlertDeliveries(
  pastDeadline: () => boolean,
  tickStartedAtMs: number
): Promise<number> {
  if (!db || typeof (db as any).collection !== "function") return 0;
  let snap: any;
  try {
    let query: any = db
      .collection("orders")
      .where("petpoojaCancelAlertPending", "==", true);
    if (typeof query.limit === "function") {
      query = query.limit(CANCEL_ALERT_RETRY_LIMIT);
    }
    snap = await query.get();
  } catch (err: any) {
    logger.warn(
      "[Petpooja Cancel Worker] pending cancel-alert scan failed:",
      err?.message || err
    );
    return 0;
  }
  let deliveredCount = 0;
  for (const doc of (snap?.docs || []) as any[]) {
    if (pastDeadline()) break;
    const data = (typeof doc.data === "function" ? doc.data() : {}) || {};
    const orderId = String(doc.id || "");
    const branchId = typeof data.branchId === "string" ? data.branchId : "";
    if (!orderId || !branchId) continue;
    const lastAttemptAtMs = Number(data.petpoojaCancelAlertLastAttemptAtMs || 0);
    // Already attempted in THIS tick (e.g. alertCancelUndelivered just marked
    // it): wait for the next tick instead of hammering FCM.
    if (Number.isFinite(lastAttemptAtMs) && lastAttemptAtMs > tickStartedAtMs) continue;
    try {
      const delivered = await dispatchFCM(cancelAlertPayload(orderId, branchId));
      if (delivered === false) {
        logger.warn(
          `[Petpooja Cancel Worker] retry branch alert for order ${orderId} reported no delivery — keeping retry marker`
        );
        await patchCancelAlertMarker(orderId, {
          petpoojaCancelAlertLastError: "fcm_delivery_false",
          petpoojaCancelAlertLastAttemptAtMs: Date.now(),
          petpoojaCancelAlertAttempts: FieldValue.increment(1),
        });
      } else {
        deliveredCount++;
        await patchCancelAlertMarker(orderId, {
          petpoojaCancelAlertPending: false,
          petpoojaCancelAlertDeliveredAtMs: Date.now(),
          petpoojaCancelAlertLastError: null,
        });
      }
    } catch (err: any) {
      logger.warn(
        `[Petpooja Cancel Worker] retry branch alert for order ${orderId} failed:`,
        err?.message || err
      );
      await patchCancelAlertMarker(orderId, {
        petpoojaCancelAlertLastError: String(err?.message || err).slice(0, 200),
        petpoojaCancelAlertLastAttemptAtMs: Date.now(),
        petpoojaCancelAlertAttempts: FieldValue.increment(1),
      });
    }
  }
  return deliveredCount;
}

export interface RequestPosCancelInput {
  orderId: string;
  /** `order_cancelled` | `staff_cancelled` | `payment_not_completed`. */
  reason?: string;
  /** Audit only — NEVER sent to the vendor. */
  requestedBy?: string;
}

/**
 * The funnel entry. NEVER throws: the cancellation is already durable when this
 * runs, and a POS fault must surface as an alert, not as a failed cancel.
 */
export async function requestPetpoojaOrderCancel(
  input: RequestPosCancelInput
): Promise<PosCancelOutcome> {
  const orderId = String(input?.orderId || "").trim();
  if (!orderId) return "missing";
  const reason = input?.reason;
  const requestedBy = String(input?.requestedBy || "system");

  // DISABLED BRIDGE: record the intent, send nothing. The retry worker is a
  // no-op while the flag is off, so the queued cancel resumes untouched when
  // ops re-enables the integration.
  if (!isPetpoojaEnabled()) {
    try {
      const ref = db.collection("orders").doc(orderId);
      // Transactional, mirroring claimCancelAttempt: a plain read-modify-write
      // could null a LIVE `processing` lease (intentPatch clears
      // petpoojaCancelClaimedAt) or wipe a `pending_retry` backoff schedule,
      // letting the in-flight owner lose its ack / an early retry burn budget.
      // Without transaction support we fail closed (no write), like the claim.
      if (db && typeof (db as any).runTransaction === "function") {
        await (db as any).runTransaction(async (tx: any) => {
          const snap = await tx.get(ref);
          const order = (snap.exists ? snap.data() : undefined) as any;
          // r2 P1: even the queued-intent path refuses a live order.
          if (!order || orderStatusCode(order) !== "CANCELLED") return;
          const status = String(order.petpoojaCancelStatus || "");
          if (TERMINAL_STATUSES.has(status)) return;
          // POS-originated cancel: retire any pending outbound intent instead
          // of queueing a redundant vendor call.
          let posOriginated = false;
          try {
            const obligationRef = db
              .collection("petpoojaCancelSideEffectObligations")
              .doc(`pcs_${orderId}`);
            const obligationSnap = await tx.get(obligationRef);
            posOriginated =
              obligationSnap?.exists === true &&
              isPosOriginatedCancelObligation(
                typeof obligationSnap.data === "function" ? obligationSnap.data() : undefined
              );
          } catch {
            posOriginated = false;
          }
          if (posOriginated) {
            tx.set(ref, posOriginatedCancelRetirementPatch(), { merge: true });
            return;
          }
          // Intent already durable: preserve the recorded reason class and,
          // for pending_retry, the backoff schedule it carries.
          if (status === "pending" || status === "pending_retry") return;
          if (status === "processing") {
            const claimedAt = numberField(order.petpoojaCancelClaimedAt);
            if (claimedAt > 0 && Date.now() - claimedAt < PETPOOJA_CANCEL_CLAIM_TTL_MS) return;
          }
          tx.set(
            ref,
            intentPatch(
              resolveCancelReasonClass(order, reason, requestedBy),
              requestedBy,
              Date.now()
            ),
            { merge: true }
          );
        });
      }
    } catch (err: any) {
      logger.warn(
        `[Petpooja Cancel] could not record the cancel intent for ${orderId} while the bridge is disabled:`,
        err?.message || err
      );
    }
    return "disabled";
  }

  try {
    const claim = await claimCancelAttempt(orderId, reason, requestedBy);
    if (claim.state === "missing") return "missing";
    if (claim.state === "not_cancelled") return "not_cancelled";
    if (claim.state === "unsupported") return "unsupported";
    if (claim.state === "busy") return "busy";
    if (claim.state === "not_due") return "pending_retry";
    if (claim.state === "already") return claim.outcome;
    if (claim.state === "not_pushed") return "not_pushed";
    if (claim.state === "deferred") return "deferred";

    const branchId = typeof claim.order?.branchId === "string" ? claim.order.branchId : "";
    try {
      const { ack, sentRestId } = await postPosCancel(
        orderId,
        claim.order,
        claim.reasonClass
      );
      // P1: write the result only if we STILL own the lease we claimed. The
      // vendor cancel is idempotent, so another instance taking over is safe;
      // clobbering its newer state with our late ack is not.
      const recordedResult = await recordPosCancelSuccessIfOwnedDetailed(
        orderId,
        ack,
        claim.claimedAtMs,
        sentRestId
      );
      const recorded = recordedResult.outcome;
      if (recorded === "manual_required") {
        const detail =
          recordedResult.reason ||
          "Petpooja acknowledged the cancel without proving which ticket it closed. Cancel this ticket in the Petpooja dashboard by hand.";
        logger.warn(
          `[Petpooja Cancel] Order ${orderId}: ${detail}`
        );
        await alertCancelUndelivered(orderId, branchId, detail);
        return "manual_required";
      }
      if (recorded === "write_error") {
        // The vendor accepted the cancel but the state write failed. The
        // attempt was already spent at claim time, so the row cannot loop
        // without progress: its lease expires, the next claim spends the next
        // attempt, and the spent budget dead-letters it. Report honestly.
        logger.warn(
          `[Petpooja Cancel] ack for ${orderId} succeeded at the vendor but could not be persisted (write error) — attempt already consumed; row stays processing until lease expiry`
        );
        return "pending_retry";
      }
      if (recorded !== "recorded") {
        logger.warn(
          `[Petpooja Cancel] ack for ${orderId} was not recorded — the lease moved on; no state overwritten`
        );
        return "busy";
      }
      logger.info(
        `[Petpooja Cancel] Order ${orderId} cancelled at the POS (${ack.message || "acknowledged"})`
      );
      return "cancelled";
    } catch (err: any) {
      // Deterministic contradiction: park for a human NOW (manual_required,
      // lease-fenced) and page the branch immediately, instead of silently
      // retrying the same contradictory ack across the whole backoff budget.
      // Transport 5xx / unreadable bodies never reach this branch — they stay
      // generic errors below and remain retryable.
      if (err?.petpoojaCancelContradictoryAck === true) {
        const recorded = await recordPosCancelContradictoryAckIfOwned(
          orderId,
          err.ack as PosCancelAck,
          claim.claimedAtMs
        );
        if (recorded === "manual_required") {
          logger.warn(
            `[Petpooja Cancel] Order ${orderId}: the POS acknowledgement contradicts itself — staff must verify/cancel it in Petpooja by hand`
          );
          await alertCancelUndelivered(
            orderId,
            branchId,
            "Petpooja returned a contradictory cancel acknowledgement that cannot prove the ticket closed. Verify and cancel this ticket in the Petpooja dashboard by hand."
          );
          return "manual_required";
        }
        if (recorded === "write_error") {
          logger.warn(
            `[Petpooja Cancel] contradictory ack for ${orderId} could not be persisted (write error) — attempt already consumed; row stays processing until lease expiry`
          );
          return "pending_retry";
        }
        logger.warn(
          `[Petpooja Cancel] contradictory ack for ${orderId} was not recorded — the lease moved on; no state overwritten`
        );
        return "busy";
      }
      const recorded = await recordCancelFailure(orderId, err, claim.claimedAtMs);
      if (recorded === "failed" || recorded === "blocked_configuration") {
        await alertCancelUndelivered(orderId, branchId, err?.message || String(err));
        return recorded;
      }
      if (recorded === "retry") {
        logger.warn(
          `[Petpooja Cancel] Order ${orderId} cancel failed, scheduled for retry:`,
          err?.message || err
        );
        return "pending_retry";
      }
      if (recorded === "write_error") {
        logger.warn(
          `[Petpooja Cancel] failure state for ${orderId} could not be persisted (write error) — attempt was consumed at claim; row stays processing until lease expiry`
        );
        return "pending_retry";
      }
      logger.warn(
        `[Petpooja Cancel] failure result for ${orderId} was not recorded — the lease moved on; no state overwritten`
      );
      return "busy";
    }
  } catch (err: any) {
    logger.warn(
      `[Petpooja Cancel] unexpected fault cancelling order ${orderId} at the POS:`,
      err?.message || err
    );
    return "failed";
  }
}

/** `petpoojaCancelNextRetryAtMs` as a number (absent ⇒ due now). */
function cancelNextRetryAtMsOf(order: any): number {
  return numberField(order?.petpoojaCancelNextRetryAtMs);
}

function cancelRetryDue(order: any, nowMs: number): boolean {
  const scheduledAt = cancelNextRetryAtMsOf(order);
  return scheduledAt <= 0 || scheduledAt <= nowMs;
}

/**
 * Dead-letter a row whose budget is spent. Transactional re-check: the scan
 * snapshot can be minutes old, and a cancel that landed meanwhile must not be
 * relabelled `failed` (which would page staff for nothing).
 */
async function deadLetterExhaustedCancel(doc: any): Promise<boolean> {
  const ref = doc.ref || db.collection("orders").doc(doc.id);
  if (!db || typeof (db as any).runTransaction !== "function") return false;
  let wrote = false;
  let branchId = "";
  try {
    await (db as any).runTransaction(async (tx: any) => {
      const snap = await tx.get(ref);
      const order = (snap.exists ? snap.data() : undefined) as any;
      if (!order) return;
      const status = String(order.petpoojaCancelStatus || "");
      const isProcessing = status === "processing";
      if (status !== "pending" && status !== "pending_retry" && !isProcessing) return;
      if (isProcessing) {
        // P1: a leased row is dead-lettered only once its lease has EXPIRED.
        // A live lease still belongs to an instance that may be finishing its
        // vendor call; relabelling it would page staff for an in-flight cancel.
        const claimedAt = numberField(order.petpoojaCancelClaimedAt);
        if (claimedAt > 0 && Date.now() - claimedAt < PETPOOJA_CANCEL_CLAIM_TTL_MS) return;
      }
      const attempts = Number(order.petpoojaCancelAttemptCount || 0);
      if (attempts <= PETPOOJA_MAX_RETRY_ATTEMPTS) return;
      branchId = typeof order.branchId === "string" ? order.branchId : "";
      tx.set(
        ref,
        {
          petpoojaCancelStatus: "failed",
          kotCancelFailed: true,
          petpoojaCancelClaimedAt: null,
          petpoojaCancelNextRetryAtMs: null,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      wrote = true;
    });
  } catch (err: any) {
    logger.warn(
      `[Petpooja Cancel Worker] dead-letter recheck failed for order ${doc.id}:`,
      err?.message || err
    );
    return false;
  }
  if (wrote) {
    await alertCancelUndelivered(
      doc.id,
      branchId,
      "retry budget exhausted — cancel the order at the till"
    );
  }
  return wrote;
}

async function readCancelScanCursor(lane: string): Promise<string> {
  try {
    if (!db || typeof (db as any).collection !== "function") return "";
    const snap = await db
      .collection(CANCEL_SCAN_CURSOR_COLLECTION)
      .doc(`${CANCEL_SCAN_CURSOR_PREFIX}${lane}`)
      .get();
    const value = snap?.exists ? (snap.data() || {})?.cursorId : "";
    return typeof value === "string" && value.length > 0 ? value : "";
  } catch {
    return "";
  }
}

async function writeCancelScanCursor(lane: string, cursorId: string): Promise<void> {
  try {
    if (!db || typeof (db as any).collection !== "function") return;
    await db
      .collection(CANCEL_SCAN_CURSOR_COLLECTION)
      .doc(`${CANCEL_SCAN_CURSOR_PREFIX}${lane}`)
      .set({ cursorId: cursorId || "", updatedAt: Date.now() }, { merge: true });
  } catch (err: any) {
    // Never fatal: a lost cursor only re-scans the lane from its head.
    logger.warn(
      `[Petpooja Cancel Worker] ${lane} cursor write failed (non-blocking):`,
      err?.message || err
    );
  }
}

export interface RetryPendingPetpoojaOrderCancelsOptions {
  tickBudgetMs?: number;
  now?: () => number;
  maxScanPages?: number;
}

/**
 * 5-minute worker: drain `pending` / `pending_retry` / `processing` cancel
 * intents with persistent keyset cursors, interleaved processing and a tick
 * deadline guard.
 *
 * DISABLED BRIDGE: no scan, no lease, no POST, no alert — the queued intents
 * survive a disabled window exactly as the KOT queue does.
 */
export async function retryPendingPetpoojaOrderCancelsWorker(
  opts?: RetryPendingPetpoojaOrderCancelsOptions
): Promise<{
  cancelledCount: number;
  manualRequiredCount: number;
  failedCount: number;
  deferredCount: number;
}> {
  let cancelledCount = 0;
  let manualRequiredCount = 0;
  let failedCount = 0;
  let deferredCount = 0;
  const nowFn = opts?.now ?? (() => Date.now());
  const tickStartedAtMs = Date.now();
  const tickDeadlineMs =
    nowFn() + (opts?.tickBudgetMs ?? PETPOOJA_CANCEL_TICK_BUDGET_MS);
  const pastDeadline = () => nowFn() > tickDeadlineMs;
  const maxScanPages = Math.max(
    1,
    Math.min(
      CANCEL_SCAN_MAX_PAGES,
      Math.floor(Number(opts?.maxScanPages ?? CANCEL_SCAN_MAX_PAGES) || CANCEL_SCAN_MAX_PAGES)
    )
  );

  // P3/r2: drain persisted POS-originated cleanups FIRST and unconditionally —
  // these obligations never call the vendor, so a disabled outbound bridge must
  // not strand a coupon release or courier cleanup. Reuses this 5-minute tick.
  try {
    const sideEffects = await processPendingPosCancelSideEffects();
    // Surface what the drain actually did. The old call discarded {ran,failed},
    // so a cleanup that kept failing (or dead-lettered) was invisible in the
    // logs of the tick that ran it.
    if (sideEffects.ran > 0 || sideEffects.failed > 0 || sideEffects.retried > 0) {
      logger.info(
        `[Petpooja Cancel Worker] POS cancel side effects: ${sideEffects.ran} completed, ` +
          `${sideEffects.retried} retrying, ${sideEffects.failed} dead-lettered`
      );
    }
  } catch (err: any) {
    logger.warn(
      "[Petpooja Cancel Worker] POS cancel side-effect drain failed:",
      err?.message || err
    );
  }

  if (!isPetpoojaEnabled()) {
    logger.info(
      "[Petpooja Cancel Worker] PETPOOJA_ENABLED=false — bridge disabled, skipping the outbound cancel tick"
    );
    return { cancelledCount, manualRequiredCount, failedCount, deferredCount };
  }

  let deadlineHit = false;
  for (const lane of PETPOOJA_CANCEL_OPEN_STATUSES) {
    if (pastDeadline()) {
      deadlineHit = true;
      break;
    }
    // Persistent keyset cursor per lane: a lane bigger than one tick's page
    // cap resumes AFTER the last handled document next tick instead of
    // re-reading the same head forever and starving due rows behind it.
    let cursorId = await readCancelScanCursor(lane);
    const initialCursor = cursorId;
    let nextCursor = cursorId;
    let pagingSupported = false;
    let handledActionable = 0;
    try {
      for (let page = 0; page < maxScanPages; page++) {
        if (pastDeadline()) {
          deadlineHit = true;
          break;
        }
        let query: any = db
          .collection("orders")
          .where("petpoojaCancelStatus", "==", lane);
        if (typeof query.orderBy === "function") {
          query = query.orderBy("__name__", "asc");
        }
        const canPage =
          typeof query.orderBy === "function" && typeof query.startAfter === "function";
        if (canPage) pagingSupported = true;
        if (canPage && cursorId) query = query.startAfter(cursorId);
        const snap = await query.limit(CANCEL_SCAN_LIMIT).get();
        const docs = (snap.docs || []) as any[];
        if (docs.length === 0) {
          if (pagingSupported) {
            cursorId = "";
            nextCursor = "";
          }
          break;
        }

        let stopped = false;
        for (const doc of docs) {
          if (pastDeadline()) {
            deadlineHit = true;
            stopped = true;
            break;
          }
          if (handledActionable >= CANCEL_SCAN_LIMIT) {
            stopped = true;
            break;
          }
          const data = (typeof doc.data === "function" ? doc.data() : {}) || {};
          const exhausted =
            Number(data.petpoojaCancelAttemptCount || 0) > PETPOOJA_MAX_RETRY_ATTEMPTS;
          // Exhausted rows are actionable regardless of schedule (dead-
          // lettering never POSTs); everything else must be due.
          const due = exhausted || cancelRetryDue(data, nowFn());
          if (due) {
            if (exhausted) {
              if (await deadLetterExhaustedCancel(doc)) failedCount++;
            } else {
              handledActionable++;
              try {
                const outcome = await requestPetpoojaOrderCancel({
                  orderId: doc.id,
                  reason:
                    typeof data.petpoojaCancelReasonClass === "string"
                      ? data.petpoojaCancelReasonClass
                      : undefined,
                  requestedBy:
                    typeof data.petpoojaCancelRequestedBy === "string"
                      ? data.petpoojaCancelRequestedBy
                      : "system",
                });
                if (outcome === "cancelled" || outcome === "already_cancelled")
                  cancelledCount++;
                else if (outcome === "manual_required") manualRequiredCount++;
                else if (outcome === "failed" || outcome === "blocked_configuration")
                  failedCount++;
                else if (outcome === "deferred" || outcome === "busy") deferredCount++;
              } catch (rowErr: any) {
                // One row's unexpected fault must not abort the rest of the tick.
                logger.warn(
                  `[Petpooja Cancel Worker] order ${doc.id} failed and was skipped:`,
                  rowErr?.message || rowErr
                );
              }
            }
          }
          if (pagingSupported && typeof doc.id === "string" && doc.id) {
            cursorId = doc.id;
            nextCursor = doc.id;
          }
        }
        if (stopped) break;
        if (!pagingSupported) break;
        if (docs.length < CANCEL_SCAN_LIMIT) {
          cursorId = "";
          nextCursor = "";
          break;
        }
        if (handledActionable >= CANCEL_SCAN_LIMIT) break;
        // Full page handled: continue with cursorId = last handled doc id.
      }
    } catch (err: any) {
      logger.warn(
        `[Petpooja Cancel Worker] ${lane} scan failed, skipping lane:`,
        err?.message || err
      );
    }
    if (pagingSupported && nextCursor !== initialCursor) {
      await writeCancelScanCursor(lane, nextCursor);
    }
    if (deadlineHit) break;
  }

  if (deadlineHit) {
    logger.warn(
      "[Petpooja Cancel Worker] tick deadline reached — stopping gracefully; remaining cancels are picked up next tick"
    );
  } else if (!pastDeadline()) {
    try {
      const deliveredAlerts = await retryPendingCancelAlertDeliveries(
        pastDeadline,
        tickStartedAtMs
      );
      if (deliveredAlerts > 0) {
        logger.info(
          `[Petpooja Cancel Worker] delivered ${deliveredAlerts} pending cancel alert(s)`
        );
      }
    } catch (err: any) {
      logger.warn(
        "[Petpooja Cancel Worker] pending cancel-alert retry failed:",
        err?.message || err
      );
    }
  }

  return { cancelledCount, manualRequiredCount, failedCount, deferredCount };
}
