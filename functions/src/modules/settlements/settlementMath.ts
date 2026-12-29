/**
 * Franchise settlement: month-end statement maths (owner decision 2026-11-30).
 *
 *   net payable to the branch = online collected centrally
 *                             - online refunds
 *                             - customer-paid courier fees (the brand keeps them)
 *                             - customer-paid courier fees on completed cash
 *                               deliveries and counter UPI sales (the brand paid
 *                               the courier)
 *                             - Razorpay gateway fee on the online NET after
 *                               refunds (a refund reverses the fee too)
 *                             - brand commission (ONLINE): 5% of the pre-GST net
 *                               food + 18% GST on that commission
 *                             - cash/counter commission: the same 5% + 18% GST,
 *                               on completed cash AND completed branch-UPI
 *                               counter sales, as a SEPARATE line
 *
 * Free delivery: the customer pays 0 above Rs.300 and the brand absorbs the
 * courier quote; `deliverySubsidyPaise` reports that brand cost but does not
 * reduce the branch payable.
 *
 * Cash (COD and counter) is money the branch already holds: the food money is
 * reported and never enters the online payable. Two cash amounts do cross the
 * statement (owner decision 2026-12-06, r3 revision confirmed by Aditya Dave
 * 2026-12-07):
 *  - the customer-paid courier fee on a COMPLETED cash delivery (and on a
 *    completed branch-UPI counter sale that ever carries one), because the brand
 *    holds the Borzo/Shadowfax courier account and paid the courier while the
 *    customer paid that fee at the outlet;
 *  - the 5% + GST commission on completed cash AND completed branch-UPI counter
 *    sales, computed on the month's exact pre-GST counter food base and settled
 *    as its own line. The `cashCommission*` field names are kept for
 *    compatibility; they cover both counter tenders. If it exceeds what the
 *    online side owes, the branch owes the balance — `branchOwes`.
 * Pending and cancelled orders contribute nothing to either amount.
 *
 * The 2.36% Razorpay gateway fee (2% + 18% GST) is charged to the branch on the
 * online NET after refunds: a refund returns goods money and reverses the fee
 * the branch bears on it, so a full refund leaves a zero fee.
 *
 * This module is deliberately pure — no Firestore, no clock, no network — so
 * every rupee of the statement is unit-testable. The service and the scheduler
 * around it do the reads and the writes.
 *
 * Every judgement that changes an amount is listed in
 * `functions/ASSUMPTIONS.md` for the owner to confirm.
 */

import { brandCommissionForTotalNetFood } from "../payments/brandCommission";
import { GST_RATE, RAZORPAY_GATEWAY_FEE_RATE } from "../payments/taxRates";
import { resolveCashAmount } from "./cashEvidence";

/**
 * LEGACY. The flat per-branch monthly settlement fee is RETIRED (owner decision
 * 2026-11-30): statements charge commission only, never a flat fee. This value
 * survives solely for the deprecated commercial-terms helper
 * `resolveSettlementFeePaise`; the ONE live monthly-fee default is
 * `DEFAULT_MONTHLY_FEE_RUPEES` in `payments/branchPricing` (₹2,500). The value
 * is unified with it and a test asserts they never drift apart, so the codebase
 * cannot carry two conflicting money defaults again.
 */
export const DEFAULT_SETTLEMENT_FEE_RUPEES = 2500;

/**
 * Bump when an assumption that changes amounts is added or altered.
 * 2026-12-16: exclusive-GST orders (`pricing.taxModel === "exclusive"`) carry
 * pre-GST net food, so their commission base is used directly; legacy
 * GST-inclusive orders (no stamp) keep the `/ (1 + GST_RATE)` extraction.
 */
export const SETTLEMENT_ASSUMPTIONS_VERSION = "2026-12-16-exclusive-gst";

/**
 * M7 (GPT-6.2 Sol, 2026-11-22). The owner confirmed that ONLINE money belongs to
 * the month the customer PAID (the Razorpay capture), while a refund belongs to
 * the month of the ORDER. Every order therefore carries a server-owned
 * `settlementEffectiveAtMs`; older documents that predate the field fall back to
 * the capture time when one is readable, then to `createdAt`, then `placedAt`.
 * The same resolver decides both the Firestore query range and the bucket, so a
 * legacy row can never be counted in a different month than it was queried in.
 */
export const SETTLEMENT_EFFECTIVE_AT_FIELD = "settlementEffectiveAtMs";

const DAY_MS = 24 * 60 * 60 * 1000;
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/** `YYYY-MM`, and no other shape. */
const MONTH_KEY = /^\d{4}-(0[1-9]|1[0-2])$/;

/** Statuses where a cash order's money is really in the branch's hands. */
const CASH_COMPLETED_STATUSES = new Set([
  "delivered",
  "completed",
  "complete",
  "picked_up",
  "pickedup",
  "handed_over",
  "closed",
  // `ready_to_serve` is deliberately NOT here: it is a non-terminal kitchen
  // state, not a cash handover. Counting it booked the full bill as cash in
  // hand (and commissioned it) before the branch was actually paid.
]);

const FULL_REFUND_STATUSES = new Set([
  "refunded",
  "full_refund",
  "fully_refunded",
  "refund_completed",
]);

/** Staff-created counter orders keep this sentinel customerId. */
const WALK_IN_CUSTOMER_ID = "cust_walkin";

export interface SettlementMonthBounds {
  /** Inclusive start of the month, epoch ms. */
  startMs: number;
  /** EXCLUSIVE end of the month (the next month's start), epoch ms. */
  endMs: number;
}

/**
 * Asia/Kolkata month bucket for a `YYYY-MM` key. IST is a fixed UTC+05:30 with
 * no DST, so a month runs from 18:30Z on the last day of the previous month to
 * 18:30Z on the last day of this one. Half-open `[startMs, endMs)`.
 */
export function settlementMonthBounds(monthKey: string): SettlementMonthBounds {
  const key = String(monthKey || "").trim();
  if (!MONTH_KEY.test(key)) {
    throw new Error(`settlementMonthBounds: invalid month key ${JSON.stringify(monthKey)} (expected YYYY-MM)`);
  }
  const year = Number(key.slice(0, 4));
  const month = Number(key.slice(5, 7));
  // Date.UTC maps years 0-99 onto 1900-1999, so normalise through an absolute
  // month index and restore the literal year: "0099-12" must end in the year
  // 100, not bounce back to 0099.
  const utcMonthStartMs = (monthIndex: number): number => {
    const totalMonths = year * 12 + monthIndex;
    const fullYear = Math.floor(totalMonths / 12);
    const date = new Date(Date.UTC(fullYear, totalMonths - fullYear * 12, 1));
    date.setUTCFullYear(fullYear);
    return date.getTime();
  };
  const startMs = utcMonthStartMs(month - 1) - IST_OFFSET_MS;
  const endMs = utcMonthStartMs(month) - IST_OFFSET_MS;
  return { startMs, endMs };
}

/** The Asia/Kolkata `YYYY-MM` key for an instant, or "" when it is unreadable. */
export function settlementMonthKeyOf(atMs: unknown): string {
  const ms = toMillis(atMs);
  if (!Number.isFinite(ms) || ms <= 0) return "";
  return new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 7);
}

/** The month before `monthKey`, or "" when the key is unreadable. */
export function previousSettlementMonthKey(monthKey: string): string {
  const key = String(monthKey || "").trim();
  if (!MONTH_KEY.test(key)) return "";
  const year = Number(key.slice(0, 4));
  const month = Number(key.slice(5, 7));
  if (month === 1) {
    // A year below 1000 must stay four digits ("0999-12") or the result fails
    // MONTH_KEY downstream; year 0 has no representable previous month.
    if (year - 1 < 0) return "";
    return `${String(year - 1).padStart(4, "0")}-12`;
  }
  return `${String(year).padStart(4, "0")}-${String(month - 1).padStart(2, "0")}`;
}

export type SettlementFeeSource = "settlementFee" | "monthlyFee" | "default" | "commission";

export interface SettlementFeeResolution {
  feePaise: number;
  source: SettlementFeeSource;
  /** True when a configured value was present but unusable (flagged, not hidden). */
  invalid: boolean;
}

function readRupees(raw: unknown): { value: number; present: boolean; invalid: boolean } {
  if (raw === undefined || raw === null) return { value: 0, present: false, invalid: false };
  if (typeof raw === "string" && !raw.trim()) return { value: 0, present: false, invalid: false };
  const rupees = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(rupees) || rupees < 0) return { value: 0, present: true, invalid: true };
  return { value: Math.round(rupees * 100), present: true, invalid: false };
}

/**
 * The flat fee for a statement, in paise.
 *
 * Order of precedence: `branches/{id}.settlementFee` (the settlement-specific
 * knob), then `branches/{id}.monthlyFee` (the existing branch fee the Route
 * hold already reads), then `DEFAULT_SETTLEMENT_FEE_RUPEES` (₹2,500) as the
 * documented default. ₹0 is a REAL value
 * (no fee) and is never replaced by the default. A negative or non-numeric
 * configured value is refused loudly and flagged, never silently charged.
 */
export function resolveSettlementFeePaise(branchData: {
  settlementFee?: unknown;
  monthlyFee?: unknown;
} | null | undefined): SettlementFeeResolution {
  const own = readRupees(branchData?.settlementFee);
  if (own.invalid) {
    return { feePaise: DEFAULT_SETTLEMENT_FEE_RUPEES * 100, source: "settlementFee", invalid: true };
  }
  if (own.present) return { feePaise: own.value, source: "settlementFee", invalid: false };

  const legacy = readRupees(branchData?.monthlyFee);
  if (legacy.invalid) {
    return { feePaise: DEFAULT_SETTLEMENT_FEE_RUPEES * 100, source: "monthlyFee", invalid: true };
  }
  if (legacy.present) return { feePaise: legacy.value, source: "monthlyFee", invalid: false };

  return { feePaise: DEFAULT_SETTLEMENT_FEE_RUPEES * 100, source: "default", invalid: false };
}

export type BranchFeeReason =
  | "branch-active"
  | "branch-inactive"
  | "branch-opened-after-month"
  | "branch-closed";

export interface BranchFeeApplicability {
  applicable: boolean;
  reason: BranchFeeReason;
}

/**
 * Whether this branch pays the full fee for this month.
 *
 * Sensible defaults (owner to confirm, see ASSUMPTIONS.md):
 *  - any branch that traded in the month pays the FULL fee, whatever the sales;
 *  - a branch that opened during the month pays the full fee (no proration);
 *  - a branch switched off before the month started and with no sales pays
 *    nothing — there was no branch to run;
 *  - a branch that opened after the month ended pays nothing for that month;
 *  - a branch switched off during the month but which sold in it still pays.
 */
export function isBranchFeeApplicable(
  branchData: {
    active?: unknown;
    status?: unknown;
    createdAtMs?: unknown;
  } | null | undefined,
  tradedInMonth: boolean,
  month: SettlementMonthBounds
): BranchFeeApplicability {
  const createdAtRaw = Number(branchData?.createdAtMs);
  if (Number.isFinite(createdAtRaw) && createdAtRaw >= month.endMs) {
    return { applicable: false, reason: "branch-opened-after-month" };
  }

  const statusRaw = branchData?.status;
  const status = typeof statusRaw === "string" ? statusRaw.trim().toLowerCase() : "";
  const explicitlyInactive =
    branchData?.active === false || status === "inactive" || status === "closed";
  const explicitlyActive =
    branchData?.active === true || status === "active" || status === "open";

  if (tradedInMonth) return { applicable: true, reason: "branch-active" };

  if (explicitlyInactive) {
    return { applicable: false, reason: "branch-inactive" };
  }
  if (explicitlyActive) return { applicable: true, reason: "branch-active" };

  // Neither flag nor status readable: the branch exists and no evidence says it
  // was closed, so the fee applies (fail toward the documented default, flagged
  // in ASSUMPTIONS.md) rather than silently giving a free month.
  return { applicable: true, reason: "branch-active" };
}

export interface SettlementScope {
  branchId: string;
  startMs: number;
  endMs: number;
}

export interface SettlementOrderSummary {
  onlineCollectedPaise: number;
  onlineRefundedPaise: number;
  /** onlineCollectedPaise - onlineRefundedPaise, never negative. */
  onlineNetPaise: number;
  /** Customer-paid delivery fees retained by the brand. */
  courierFeeCollectedPaise: number;
  /**
   * Customer-paid courier fees on COMPLETED cash orders and completed branch-UPI
   * counter sales, in paise. The brand pays the courier for every delivery (it
   * holds the courier account) but the customer pays the fee at the outlet, so
   * this is recovered from the branch in the statement. Pending and cancelled
   * orders contribute nothing here.
   */
  cashCourierFeePaise: number;
  /** 5% brand commission on the pre-GST net food after refunds. */
  brandCommissionPaise: number;
  /** 18% GST on the commission. */
  brandCommissionGstPaise: number;
  /** commission + GST, the statement line deducted from the branch. */
  brandCommissionTotalPaise: number;
  /**
   * Exact pre-GST food base of the COMPLETED cash and branch-UPI counter sales,
   * rounded once at the month total. The counter commission has its own line; it
   * is never added to `brandCommission*`, which stays online-only.
   */
  cashCommissionBasePaise: number;
  /** 5% cash commission on that base. */
  cashCommissionPaise: number;
  /** 18% GST on the cash commission. */
  cashCommissionGstPaise: number;
  /** cashCommissionPaise + cashCommissionGstPaise, deducted as its own line. */
  cashCommissionTotalPaise: number;
  /**
   * Razorpay fee on the online money that stayed collected after refunds:
   * `onlineNetPaise x RAZORPAY_GATEWAY_FEE_RATE`, charged to the branch. A refund
   * reverses the fee on the refunded amount, so a full refund leaves 0.
   */
  gatewayFeePaise: number;
  /** Courier quote the brand absorbed on free-delivery orders (informational). */
  deliverySubsidyPaise: number;
  onlineOrders: number;
  /** Gross cash collected on completed COD/cash orders, before drawer hand-backs. */
  cashCollectedPaise: number;
  /** COD cash handed back to customers from the drawer, summed per completed cash order. */
  cashRefundedTotalPaise: number;
  cashOrders: number;
  cashPendingOrders: number;
  branchUpiCollectedPaise: number;
  branchUpiOrders: number;
  excludedOrders: number;
  outOfScopeOrders: number;
  ordersScanned: number;
  /** True when the read hit a cap: the totals are a floor, not the full month. */
  truncated: boolean;
  /** Online captures whose gateway time is unknown; payment stays blocked. */
  captureUnresolved: number;
  /**
   * Online orders whose `refundStatus` says FULL refund but whose processed
   * evidence (`settlementProcessedRefunds` / `refundedTotalPaise`) is missing or
   * zero. Counted as fully refunded (net 0) from the status and surfaced on the
   * statement — never left payable from the capture alone.
   */
  refundEvidenceMissingOrders?: number;
  /**
   * Completed cash / branch-UPI rows whose total unit (rupees vs paise) could
   * not be proven against the row's own line/pricing evidence. Their cash is
   * excluded from the totals and flagged on the statement.
   */
  cashAmountAmbiguousOrders?: number;
  /**
   * W2-R5-F1: rows carrying explicit gateway money while also declaring a cash
   * tender (or otherwise unplaceable in either lane). Excluded from both lanes;
   * the statement is incomplete until a human reconciles them.
   */
  onlineLaneAmbiguousOrders?: number;
  /**
   * Rows in the ONLINE lane (capture evidence present) whose amount cannot be
   * read at all (no capture amount, no split total and no priced total). Their
   * money is in no total, so - unlike `excludedOrders` - this count BLOCKS
   * completeness: a statement must never be paid while a marked gateway row's
   * money is missing from it.
   */
  onlineAmountUnreadableOrders?: number;
  manuallyResolvedCaptures?: string[];
  /** The unresolved scan hit its cap; count is a floor, statement incomplete. */
  unresolvedTruncated: boolean;
  /**
   * Money-bearing orders created in the statement month OR the month before it
   * whose `settlementEffectiveAtMs` stamp is missing (or unreadable). They
   * cannot be bucketed, so the month's totals omit them; the service's
   * completeness probe counts them here and the statement stays incomplete
   * until the staging backfill stamps them.
   */
  legacyUnstampedOrders?: number;
  /** The un-stamped probe hit its cap; the count is a floor, statement incomplete. */
  legacyUnstampedTruncated?: boolean;
}

function toMillis(value: unknown): number {
  if (value === null || value === undefined) return NaN;
  const candidate = value as { toMillis?: () => number; toDate?: () => Date; seconds?: number };
  if (typeof candidate?.toMillis === "function") {
    const ms = Number(candidate.toMillis());
    return Number.isFinite(ms) ? ms : NaN;
  }
  if (typeof candidate?.toDate === "function") {
    const date = candidate.toDate();
    return date instanceof Date ? date.getTime() : NaN;
  }
  // Firestore Timestamp shape without its methods (a JSON round trip).
  if (typeof candidate?.seconds === "number" && Number.isFinite(candidate.seconds)) {
    return candidate.seconds * 1000 + Math.round(Number((candidate as any).nanoseconds) || 0) / 1e6;
  }
  if (value instanceof Date) return value.getTime();
  const parsed = new Date(value as any).getTime();
  return Number.isFinite(parsed) ? parsed : NaN;
}

/**
 * M7: the month-bearing instant for one order.
 *
 * There is exactly ONE source: the server-stamped `settlementEffectiveAtMs`
 * (written at capture/creation, or by the reviewed staging backfill). It is
 * shared with the query builder so "write and query the same timestamp" is
 * literally true rather than a naming convention.
 *
 * A row without that stamp is UNKNOWN, never guessed from `createdAt`/
 * `placedAt`: those are placement times, and a cross-midnight capture must
 * belong to the month the customer actually paid. Returning NaN here is what
 * keeps such a row out of a month's payable totals; the service's
 * completeness probe (settlementService.readLegacyUnstampedOrderCount) then
 * counts it for the branch/month and forces `complete: false`, so an
 * un-stamped legacy order can never be silently omitted from a payable
 * statement. The documented staging backfill is the only way to stamp one.
 */
export function settlementEffectiveAtMsOf(order: any): number {
  const stamped = toMillis(order?.[SETTLEMENT_EFFECTIVE_AT_FIELD]);
  if (Number.isFinite(stamped) && stamped > 0) return stamped;
  return NaN;
}

/**
 * True when an order carries NO month stamp AND would move money if it did.
 *
 * The completeness probe uses this so a harmless un-stamped row (a cancelled
 * order, an unpaid online order, a still-pending counter order) cannot block a
 * branch's statement for ever, while every money-bearing legacy row does.
 * The money tests mirror `summarizeSettlementOrders`:
 *  - online: real capture EVIDENCE (channel marker, explicit capture amount or a
 *    paid payment state) and a positive amount, and not `not_captured` — a
 *    merely priced draft is not money (W3-R5-F1);
 *  - cash / branch-UPI: the row is COMPLETED with a positive collected amount.
 */
export function isUnstampedSettlementOrder(order: any): boolean {
  const at = settlementEffectiveAtMsOf(order);
  if (Number.isFinite(at) && at > 0) return false;
  if (statusCodeOf(order).toLowerCase() === "cancelled") return false;
  // W2-R5-F1: an ambiguous online lane carries money we cannot place, so it
  // blocks completeness exactly like a lane we can prove.
  const lane = classifyOnlineLane(order);
  if (lane === "ambiguous") return true;
  if (lane === "online") {
    if (order?.settlementCaptureState === "not_captured") return false;
    // W3-R5-F1: the lane is now evidence-based (see classifyOnlineLane), so a
    // merely PRICED online draft — `createOnlineDraft` writes `pricing.split`
    // and a pending payment before any money moves — is no longer "online".
    // The explicit guard stays: a row that reaches here through split-only
    // pricing without any capture/paid evidence is still not money.
    if (!hasOnlineCaptureEvidence(order)) return false;
    // A lane we can prove carried money, but whose amount cannot be read, is
    // exactly what the probe must block on: excluding it silently let the
    // statement call itself complete while that money was in no total.
    return true;
  }
  if (!isCashCompleted(order)) return false;
  const resolved = resolveBranchUpiAmount(order);
  // An AMBIGUOUS total (evidence that cannot prove rupees-vs-paise) is still
  // money: treating it as zero let an un-stamped cash sale pass the legacy
  // probe, so the statement could be marked complete while its cash
  // commission/GST and courier recovery were never deducted. The stamped path
  // already excludes-and-flags these; the probe must block on them too.
  if ((resolved as { ambiguous?: boolean } | null | undefined)?.ambiguous === true) {
    return true;
  }
  return Math.round(Number(resolved?.paise) || 0) > 0;
}

function statusCodeOf(order: any): string {
  const raw = order?.status;
  const code = typeof raw === "string" ? raw : raw?.code;
  return String(code || "").trim().toUpperCase();
}

/**
 * The server-stamped channel marker is the PRIMARY proof of an online capture.
 * W2-R5-F1: a legacy row can carry real gateway money with NO marker, and
 * dropping it silently made a statement report `complete: true` while omitting
 * collected money. Explicit gateway-capture evidence (the capture amount or the
 * gateway split total) is the second proof; `pricing.grandTotal` alone is NOT,
 * because every cash/counter order carries it too.
 */
type OnlineLane = "online" | "not_online" | "ambiguous";

/** A REAL gateway capture amount — never the bill's own split total. */
function explicitGatewayCapturePaiseOf(order: any): number {
  const captured = Number(order?.payment?.capturedAmountPaise);
  if (Number.isFinite(captured) && captured > 0) return Math.round(captured);
  const nested = Number(order?.["payment.capturedAmountPaise"]);
  if (Number.isFinite(nested) && nested > 0) return Math.round(nested);
  return 0;
}

function gatewayCapturePaiseOf(order: any): number {
  const explicit = explicitGatewayCapturePaiseOf(order);
  if (explicit > 0) return explicit;
  const splitTotal = Number(order?.pricing?.split?.totalAmountPaise);
  if (Number.isFinite(splitTotal) && splitTotal > 0) return Math.round(splitTotal);
  return 0;
}

/**
 * W3-R5-F1: proof that an online row actually took money, as opposed to merely
 * being PRICED.
 *
 * `createOnlineDraft` writes `pricing` (including `split.totalAmountPaise`) and
 * `paymentStatus: "pending"` in the same create — before Razorpay has been
 * touched. Reading that priced total as a collection made an abandoned,
 * never-swept draft a "money-bearing un-stamped order", so the month's
 * completeness probe (`legacyUnstampedOrders`) reported > 0 for ever and the
 * statement could never be marked paid.
 *
 * Evidence, in order:
 *  - the server channel marker `paymentChannel === "razorpay"` (every live
 *    capture/recovery writer stamps it);
 *  - an explicit gateway capture amount (`payment.capturedAmountPaise`) — the
 *    legacy shape that carries real money with no marker;
 *  - a paid payment state (`payment.status` / `paymentStatus` =
 *    completed|captured|paid), which legacy captures wrote without either.
 * `pricing.split` is deliberately NOT evidence: every walk-in order stores it.
 */
function hasOnlineCaptureEvidence(order: any): boolean {
  if (String(order?.paymentChannel ?? "").trim().toLowerCase() === "razorpay") return true;
  if (explicitGatewayCapturePaiseOf(order) > 0) return true;
  return [order?.payment?.status, order?.["payment.status"], order?.paymentStatus]
    .map((status) => String(status ?? "").trim().toLowerCase())
    .some((status) => status === "completed" || status === "captured" || status === "paid");
}

/** A row that identifies as cash / counter-UPI by tender, never as gateway. */
function isCounterTender(order: any): boolean {
  const tender = tenderMethod(order);
  if (tender === "cod" || tender === "cash") return true;
  if (order?.customerId !== WALK_IN_CUSTOMER_ID) return false;
  return !tender || tender === "upi" || tender === "cash" || tender === "cod";
}

function classifyOnlineLane(order: any): OnlineLane {
  const channel = String(order?.paymentChannel ?? "").trim().toLowerCase();
  if (channel === "razorpay") return "online";
  // Any other written channel is a deliberate non-gateway marker.
  if (channel) return "not_online";
  // A cash/counter tender is NEVER gateway money. Every walk-in order stores a
  // `pricing.split.totalAmountPaise`, so the split total alone cannot override
  // the tender — otherwise every counter sale would look "ambiguous". Only a
  // REAL capture amount on a cash tender is contradictory evidence.
  if (isCounterTender(order)) {
    return explicitGatewayCapturePaiseOf(order) > 0 ? "ambiguous" : "not_online";
  }
  // No marker and not a counter tender: the row claims the online lane only
  // when something proves a gateway capture happened — the explicit capture
  // amount or a paid payment state. `pricing.split.totalAmountPaise` alone is
  // just the price it billed: `createOnlineDraft` stores it with
  // `paymentStatus: "pending"` before any money moves (W3-R5-F1).
  return hasOnlineCaptureEvidence(order) ? "online" : "not_online";
}

function tenderMethod(order: any): string {
  return String(
    order?.payment?.method ?? order?.paymentMethod ?? order?.orderPaymentMethod ?? ""
  ).trim().toLowerCase();
}

function isCashCompleted(order: any): boolean {
  return CASH_COMPLETED_STATUSES.has(statusCodeOf(order).toLowerCase());
}

/**
 * Counter-UPI is paid at till entry, so its amount lives in its OWN server
 * stamp (`counterUpiCollectedPaise`) — never in `cashCollectedPaise`. Prefer it
 * for branch-UPI rows; legacy rows without it keep the old cash resolver, so
 * commission, rounding and the cash path are unchanged. A stamped zero is a
 * real zero-due bill, not an ambiguous amount.
 */
function resolveBranchUpiAmount(order: any) {
  const raw = order?.counterUpiCollectedPaise;
  // `Number(null)`/`Number("")` are 0: only a genuine number (or numeric
  // string) may be read as a stamped zero. Null/empty/boolean is "not stamped"
  // and must fall through to the legacy resolver, not book a ₹0 sale.
  const stamped =
    typeof raw === "number" || (typeof raw === "string" && raw.trim() !== "")
      ? Number(raw)
      : NaN;
  if (Number.isFinite(stamped) && stamped >= 0) {
    return { paise: Math.round(stamped), ambiguous: false, source: "counter_upi_stamp" };
  }
  return resolveCashAmount(order);
}

/** The gateway capture amount; falls back to the priced total it billed. */
function collectedPaiseOf(order: any): number {
  const gateway = gatewayCapturePaiseOf(order);
  if (gateway > 0) return gateway;
  const grand = Number(order?.pricing?.grandTotal);
  if (Number.isFinite(grand) && grand > 0) return Math.round(grand * 100);
  return 0;
}

/**
 * The ONE refund-status reader: both stored spellings are read (top-level
 * `refundStatus`, then `payment.refundStatus`), trimmed and lower-cased. Several
 * writers use `payment.refundStatus` (upper-case) while others use the
 * top-level key; reading only one made full-refund detection disagree with the
 * refunded-amount maths on the very same row (W2-R5-F4).
 */
function refundStatusOf(order: any): string {
  const top = String(order?.refundStatus ?? "").trim().toLowerCase();
  if (top) return top;
  return String(order?.payment?.refundStatus ?? "").trim().toLowerCase();
}

/**
 * M7: only refunds the gateway has PROCESSED count. Pending and failed refunds
 * may reserve `refundedTotalPaise` but have not returned money. The canonical
 * map is stamped by both capture and refund paths; legacy orders without it
 * fall back to the cumulative total written by those same paths.
 */
export function refundedPaiseOf(order: any): number {
  // ONLY processed refunds count. A pending or failed refund may reserve
  // `refundedTotalPaise`, but no money has returned to the customer.
  const scalarRaw = Number(order?.refundedTotalPaise);
  const scalar =
    Number.isFinite(scalarRaw) && scalarRaw > 0 ? Math.round(scalarRaw) : 0;

  const processed = order?.settlementProcessedRefunds;
  const hasMap =
    !!processed && typeof processed === "object" && !Array.isArray(processed);
  const mapSum = hasMap
    ? Object.values(processed).reduce((sum: number, v: any) => {
        const n = Number(v);
        return sum + (Number.isFinite(n) && n > 0 ? n : 0);
      }, 0)
    : 0;

  // Legacy scalar receipt (`refundId` + `refundAmount` in rupees), mirroring
  // razorpay.service / cancelRefundObligation.refundedPaiseOf: fold it in
  // ONLY when a real refund id exists and the processed map does not already
  // represent that id — otherwise max(scalar, mapSum + receipt) would
  // double-count the same money. An id-less amount is not a receipt.
  const scalarRefundId =
    typeof order?.refundId === "string" && order.refundId.trim()
      ? order.refundId.trim()
      : null;
  const scalarReceiptPaise =
    typeof order?.refundAmount === "number" &&
    Number.isFinite(order.refundAmount) &&
    order.refundAmount > 0
      ? Math.round(order.refundAmount * 100)
      : 0;
  const unrepresentedScalar =
    !!scalarRefundId &&
    scalarReceiptPaise > 0 &&
    !(hasMap && Object.prototype.hasOwnProperty.call(processed, scalarRefundId))
      ? scalarReceiptPaise
      : 0;

  const refundStatus = refundStatusOf(order);
  // A PENDING gateway refund reserves `refundedTotalPaise` (and the scalar
  // receipt then names the pending id) but has returned no money: both the
  // POST pending echo and a sibling still-reserved refund stamp
  // `refund_pending`/`pending` while leaving the scalar inflated. Only the
  // processed map is proven money here, so neither the scalar excess over
  // the map nor the unrepresented receipt may count while pending. (The
  // empty-map branch below already distrusted the scalar unproven; this
  // extends the same rule to the map-present and legacy no-map shapes.)
  if (refundStatus === "refund_pending" || refundStatus === "pending") {
    return hasMap ? Math.round(mapSum) : 0;
  }

  if (!hasMap) {
    // Legacy orders captured before the processed-refund map existed only carry
    // the cumulative total. The same capture/refund paths write it, and a
    // pending reservation is already excluded above, so it is the best available
    // record of money actually returned. The caller clamps it to the capture.
    return Math.max(scalar, unrepresentedScalar);
  }

  // `refundLedger` keeps processed entries (they are never deleted on processing)
  // alongside non-terminal reservations, which are simply its entries absent from
  // `settlementProcessedRefunds`. Subtract ONLY those unproven ledger entries from
  // the scalar — proven scalar-only legacy refunds have no ledger entry and stay.
  const ledgerRaw = order?.refundLedger;
  const hasLedger =
    !!ledgerRaw && typeof ledgerRaw === "object" && !Array.isArray(ledgerRaw);
  let pendingReservationsPaise = 0;
  if (hasLedger) {
    for (const [id, value] of Object.entries(ledgerRaw as Record<string, unknown>)) {
      if (Object.prototype.hasOwnProperty.call(processed, id)) continue;
      const n = Number(value);
      if (Number.isFinite(n) && n > 0) pendingReservationsPaise += n;
    }
  }
  pendingReservationsPaise = Math.round(pendingReservationsPaise);
  const provenScalar = Math.max(0, scalar - pendingReservationsPaise);
  // A `refundId`/`refundAmount` receipt that IS a ledger entry not in the
  // processed map names that unproven reservation, not a separate receipt.
  const provenUnrepresentedScalar =
    hasLedger &&
    !!scalarRefundId &&
    Object.prototype.hasOwnProperty.call(ledgerRaw, scalarRefundId)
      ? 0
      : unrepresentedScalar;

  if (mapSum > 0) {
    // P1: the cumulative scalar can exceed the map when refunds landed before
    // the map existed (pre-map refunds drop out of the map-only sum, so the
    // branch would be overpaid). Take the larger of the proven scalar and
    // map + proven unrepresented receipt, never their sum.
    return Math.max(
      provenScalar,
      Math.round(mapSum) + provenUnrepresentedScalar
    );
  }

  // An EMPTY map on an order that carries a cumulative total means legacy
  // refunds the map does not represent (the map is created lazily by the
  // next refund). Only a proven SUCCESS status may vouch for that scalar:
  // a failed/pending refund can leave the total non-zero while no money
  // returned. (`refundStatus` is the trimmed/lower-cased value declared above.)
  const provenReturned =
    refundStatus === "refunded" || refundStatus === "partially_refunded";
  return provenReturned
    ? Math.max(provenScalar, provenUnrepresentedScalar)
    : 0;
}

function settlementPricingOf(order: any): any {
  return order?.pricing ?? order?.totals ?? {};
}

/**
 * True for orders priced under the exclusive-GST model (2026-12-16): their
 * stored net food is ALREADY pre-GST. Everything without the stamp is a legacy
 * GST-inclusive order whose net food includes the 5% GST share.
 */
function isExclusiveTaxOrder(order: any): boolean {
  return settlementPricingOf(order)?.taxModel === "exclusive";
}

/**
 * The exact pre-GST commission base for one order's kept share of its net food:
 * used directly for exclusive orders, extracted via `/ (1 + GST_RATE)` only
 * for legacy inclusive orders. Unrounded — the month total rounds once.
 */
function preGstCommissionBasePaise(
  netFoodPaise: number,
  keptRatio: number,
  order: any
): number {
  const kept = netFoodPaise * keptRatio;
  return isExclusiveTaxOrder(order) ? kept : kept / (1 + GST_RATE);
}

/**
 * The net food value the customer actually kept, in paise. Exclusive orders
 * store it pre-GST; legacy orders store it GST-inclusive (the caller extracts
 * the pre-GST share via `preGstCommissionBasePaise`). New orders carry the
 * pricing breakdown (`foodSubtotal - discounts`); legacy orders without a
 * subtotal are reconstructed from `grandTotal - packaging - delivery` (minus
 * the added GST legs as well, for exclusive orders).
 */
function netFoodPaiseOf(order: any): number | null {
  const p = settlementPricingOf(order);
  const food = Number(p.foodSubtotal);
  if (Number.isFinite(food) && food >= 0) {
    const discount = Number(p.discount) || 0;
    const loyalty = Number(p.loyaltyDiscount) || 0;
    return Math.max(0, Math.round((food - discount - loyalty) * 100));
  }
  const grand = Number(p.grandTotal);
  if (Number.isFinite(grand) && grand >= 0) {
    const packaging = Number(p.packagingFee) || 0;
    const delivery = Number(p.deliveryFee) || 0;
    // Exclusive: grandTotal also carries food GST + packaging GST, so remove
    // the stamped total GST too to land on the pre-GST net food.
    const addedGst = isExclusiveTaxOrder(order) ? Number(p.gst) || 0 : 0;
    return Math.max(
      0,
      Math.round((grand - packaging - delivery - addedGst) * 100)
    );
  }
  return null;
}

/** The customer-paid delivery fee the brand keeps; 0 on free-delivery orders. */
function courierFeePaiseOf(order: any): number {
  const p = settlementPricingOf(order);
  const split = Number(p?.split?.courierFeePaise);
  if (Number.isFinite(split) && split >= 0) return Math.round(split);
  const fee = Number(p.deliveryFee);
  return Number.isFinite(fee) && fee >= 0 ? Math.round(fee * 100) : 0;
}

/** The courier quote the brand absorbed on a free-delivery order. */
function deliverySubsidyPaiseOf(order: any): number {
  const p = settlementPricingOf(order);
  const split = Number(p?.split?.deliverySubsidyPaise);
  return Number.isFinite(split) && split > 0 ? Math.round(split) : 0;
}

/**
 * M7: the one authoritative settlement stamp. Never wall-clock: if the gateway
 * capture time is unknown the order is flagged unresolved and must NOT be
 * counted toward a payable month until a human reconciles it.
 */
export function settlementCaptureStamp(capturedAtMs?: unknown): Record<string, unknown> {
  if (typeof capturedAtMs === "number" && Number.isFinite(capturedAtMs) && capturedAtMs > 0) {
    return {
      settlementEffectiveAtMs: Math.round(capturedAtMs),
      settlementCaptureState: "confirmed",
      settlementCaptureUnresolved: false,
    };
  }
  return { settlementCaptureState: "unknown", settlementCaptureUnresolved: true };
}

/** A provider-confirmed capture is terminal: later writers must not downgrade it. */
export function isProviderConfirmedCapture(order: any): boolean {
  return order?.settlementCaptureState === "confirmed" &&
    typeof order?.settlementEffectiveAtMs === "number" &&
    Number.isFinite(order.settlementEffectiveAtMs) &&
    order.settlementEffectiveAtMs > 0 &&
    order?.settlementCaptureUnresolved !== true;
}

export function isManuallyConfirmedCapture(order: any): boolean {
  const instant = order?.settlementEffectiveAtMs;
  return order?.settlementCaptureState === "confirmed_manual" && order.settlementCaptureUnresolved === false &&
    Number.isSafeInteger(instant) && instant > 0;
}

/** Verify / recovery / compensation can only mark the capture PENDING. */
export function settlementCapturePending(): Record<string, unknown> {
  return { settlementCaptureState: "pending", settlementCaptureUnresolved: true };
}

/** A compensated or unproveable capture is UNKNOWN until the provider event lands. */
export function settlementCaptureUnknown(): Record<string, unknown> {
  return { settlementCaptureState: "unknown", settlementCaptureUnresolved: true };
}

/**
 * Razorpay docs /my/webhooks/payments.mdx "Payment Captured": the payment
 * entity has `created_at` (authorisation) and `captured: true`, but there is NO
 * `captured_at` field. The EVENT has its own top-level `created_at`, inside the
 * HMAC-signed body, which is the provider-authenticated capture instant.
 * `payment.authorized` describes authorisation only and is never accepted.
 */
export function providerCapturedAtMs(event: any): number | undefined {
  if (String(event?.event || "") !== "payment.captured") return undefined;
  const raw = event?.created_at;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return undefined;
  return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
}

/**
 * Upsert a gateway refund by ID inside the SAME transaction that writes the
 * refund. Only processed amounts belong in this map; pending/failed refunds
 * are never written here, so a statement never deducts them.
 */
/** Pure map helpers so every writer uses the same terminal-only semantics. */
export function processedRefundMap(currentMap: unknown, refundId: string, amountPaise: number): Record<string, number> {
  const id = String(refundId || "").trim();
  const paise = Math.max(0, Math.round(Number(amountPaise) || 0));
  const map: Record<string, number> = currentMap && typeof currentMap === "object" && !Array.isArray(currentMap)
    ? { ...(currentMap as Record<string, number>) }
    : {};
  if (id && paise > 0) map[id] = paise;
  return map;
}

export function withoutProcessedRefund(currentMap: unknown, refundId: string): Record<string, number> {
  const id = String(refundId || "").trim();
  const map: Record<string, number> = currentMap && typeof currentMap === "object" && !Array.isArray(currentMap)
    ? { ...(currentMap as Record<string, number>) }
    : {};
  if (id) delete map[id];
  return map;
}

export function upsertProcessedRefundInTx(
  tx: any,
  orderRef: any,
  refundId: string,
  amountPaise: number,
  currentMap?: unknown
): void {
  const id = String(refundId || "").trim();
  const paise = Math.max(0, Math.round(Number(amountPaise) || 0));
  if (!id || !(paise > 0)) return;
  const map = processedRefundMap(currentMap, id, paise);
  if (!(paise > 0)) return;
  // Nested object, never a dotted field id: the order doc's canonical shape
  // must stay free of dotted keys for downstream readers.
  tx.set(orderRef, { settlementProcessedRefunds: map }, { merge: true });
}

export function clearProcessedRefundInTx(tx: any, orderRef: any, refundId: string, currentMap?: unknown): void {
  tx.set(
    orderRef,
    { settlementProcessedRefunds: withoutProcessedRefund(currentMap, refundId) },
    { merge: true }
  );
}

/**
 * Month totals for one branch from raw order documents.
 *
 * Online: a resolved capture counts the money the brand collected centrally,
 * whatever the kitchen state — the money is in the brand's account. Refunds
 * come off it. Unpaid online orders are not sales.
 *
 * Cash: only COMPLETED orders count as cash in hand (a counter order still
 * being cooked is a receivable). Cancelled orders count nowhere. On a completed
 * cash delivery the customer-paid courier fee is also accumulated, because the
 * brand paid the courier out of its own account while the branch kept the fee.
 * A completed branch-UPI counter sale is treated the same way: it is cash in the
 * outlet's hands for the counter commission and the courier recovery, while its
 * food money still stays with the branch.
 */
export function summarizeSettlementOrders(
  orders: readonly any[],
  scope: SettlementScope,
  opts?: { truncated?: boolean }
): SettlementOrderSummary {
  let onlineCollectedPaise = 0;
  let onlineRefundedPaise = 0;
  let onlineOrders = 0;
  // Exact (unrounded) month sums. Rounding happens once, after the loop, so a
  // month's commission and courier fee never drift with the order count.
  let courierFeeExactPaise = 0;
  let commissionBaseExactPaise = 0;
  let deliverySubsidyPaise = 0;
  let cashCollectedPaise = 0;
  let cashRefundedTotalPaise = 0;
  let cashOrders = 0;
  let cashPendingOrders = 0;
  // Exact, like the online courier total: rounded once with the month totals.
  let cashCourierFeeExactPaise = 0;
  // Exact pre-GST counter food base (cash + completed branch-UPI): rounded once,
  // after the loop, with the commission on the month total.
  let cashCommissionBaseExactPaise = 0;
  let branchUpiCollectedPaise = 0;
  let branchUpiOrders = 0;
  let excludedOrders = 0;
  let outOfScopeOrders = 0;
  let captureUnresolved = 0;
  let refundEvidenceMissingOrders = 0;
  let cashAmountAmbiguousOrders = 0;
  let onlineLaneAmbiguousOrders = 0;
  let onlineAmountUnreadableOrders = 0;
  const manuallyResolvedCaptures: string[] = [];

  for (const order of orders || []) {
    const branchId = String(order?.branchId || "");
    // M7: the SAME field the query used decides the bucket. A capture that
    // landed just after IST midnight belongs to the new month even when the
    // order was placed the night before.
    const at = settlementEffectiveAtMsOf(order);
    if (branchId !== scope.branchId || !Number.isFinite(at) || at < scope.startMs || at >= scope.endMs) {
      outOfScopeOrders += 1;
      continue;
    }
    // W2-R5-F1: the lane is decided by EVIDENCE, not only by the channel
    // marker. A contradictory row (gateway money + cash tender) fits neither
    // lane; excluding it silently would let the statement claim completeness
    // while money is missing, so it is excluded AND counted as incomplete.
    const lane = classifyOnlineLane(order);
    if (lane === "ambiguous") {
      onlineLaneAmbiguousOrders += 1;
      excludedOrders += 1;
      continue;
    }
    if (lane === "online") {
      if (order.settlementCaptureState === "not_captured") {
        excludedOrders += 1;
        continue;
      }
      // M7: money is money. A cancelled/processing kitchen status does NOT
      // erase a real capture: the brand still holds it. Only an actually
      // booked refund reduces it (captured minus refunded, clamped there), so
      // a cancellation with no refund still counts and a partial refund only
      // removes what went back. A full refund nets to zero and is shown as a
      // collection plus its offset, never silently hidden.
      //
      // Review 5 finding 3: an order whose OWN status says FULL refund but
      // whose processed-refund evidence is absent/zero must not stay payable
      // from the capture alone (the legacy shape that would overpay a branch
      // for money already returned). The status is the only proof left, so the
      // capture is netted to zero and the row is flagged on the statement.
      // Evidence that IS present always wins; a partial refund keeps its exact
      // partial maths.
      const collected = collectedPaiseOf(order);
      if (collected <= 0) {
        // A marked gateway row with no readable amount is money we cannot
        // PLACE - not "not a sale". It is excluded from the totals AND counted
        // as unreadable, which blocks completeness: silently dropping it let a
        // statement be marked complete and paid while that money was missing.
        onlineAmountUnreadableOrders += 1;
        excludedOrders += 1;
        continue;
      }
      if (order?.settlementCaptureUnresolved === true) captureUnresolved += 1;
      if (isManuallyConfirmedCapture(order) && typeof order.id === "string") manuallyResolvedCaptures.push(order.id);
      const evidenceRefunded = Math.min(collected, refundedPaiseOf(order));
      const declaresFullRefund = FULL_REFUND_STATUSES.has(refundStatusOf(order));
      const refundEvidenceMissing = declaresFullRefund && evidenceRefunded <= 0;
      if (refundEvidenceMissing) refundEvidenceMissingOrders += 1;
      const refunded = refundEvidenceMissing ? collected : evidenceRefunded;
      onlineCollectedPaise += collected;
      onlineRefundedPaise += refunded;
      onlineOrders += 1;
      // Commission and the customer-paid courier fee are earned/kept on the
      // money that actually stayed collected: a full refund nets both to zero,
      // and a partial refund scales both by the same ratio. Both shares are
      // accumulated EXACTLY here and rounded once at the statement total —
      // rounding per order (sum-of-rounded) drifts from round-of-sum.
      const netCollected = Math.max(0, collected - refunded);
      const keptRatio = collected > 0 ? netCollected / collected : 0;
      courierFeeExactPaise += courierFeePaiseOf(order) * keptRatio;
      const netFoodPaise = netFoodPaiseOf(order);
      // Exclusive orders are already pre-GST; legacy inclusive orders are
      // extracted by the helper. Either way the base is exact pre-GST food.
      if (netFoodPaise !== null) {
        commissionBaseExactPaise += preGstCommissionBasePaise(
          netFoodPaise,
          keptRatio,
          order
        );
      }
      // Brand cost on free-delivery orders; informational, never a branch debit.
      deliverySubsidyPaise += deliverySubsidyPaiseOf(order);
      continue;
    }
    const tender = tenderMethod(order);
    if (tender === "upi" && order?.customerId === WALK_IN_CUSTOMER_ID) {
      if (isCashCompleted(order)) {
        // Unit-safe: the server's counter-UPI entry stamp wins; a legacy row
        // without it falls back to the existing cash amount resolver.
        const amount = resolveBranchUpiAmount(order);
        // Unreadable (paise === null) is ambiguous for settlement: exclude and
        // flag it, never book 0 and commission the row as if settled.
        const amountAmbiguous = amount.ambiguous || amount.paise === null;
        if (amountAmbiguous) {
          cashAmountAmbiguousOrders += 1;
        } else {
          branchUpiCollectedPaise += amount.paise ?? 0;
        }
        branchUpiOrders += 1;
        // Owner decision 2026-12-06 (r3): a completed branch-UPI counter sale is
        // cash in the outlet's hands for settlement purposes. It shares the cash
        // accumulator so the month is rounded once, and it is commissioned on
        // the same exact pre-GST counter base. A walk-in normally has no
        // delivery fee, but if one ever carried a fee the brand fronted, it is
        // recovered exactly like cash.
        if (!amountAmbiguous) {
          // Same kept-ratio maths as completed cash below: a counter-UPI sale
          // returned at the till (`refundedPaiseOf`) must not be commissioned
          // on money the branch handed back, nor recover the full courier fee.
          // Gross collected stays gross; only the base/fee shares shrink, and
          // both accumulate exactly for the single month-end rounding point.
          // No recorded return keeps ratio 1 — byte-identical maths.
          const collectedBranchUpiPaise = amount.paise ?? 0;
          const branchUpiRefundedPaise = Math.min(
            collectedBranchUpiPaise,
            refundedPaiseOf(order)
          );
          const branchUpiKeptRatio =
            collectedBranchUpiPaise > 0
              ? Math.max(0, collectedBranchUpiPaise - branchUpiRefundedPaise) /
                collectedBranchUpiPaise
              : 1;
          cashCourierFeeExactPaise += courierFeePaiseOf(order) * branchUpiKeptRatio;
          const netFoodPaise = netFoodPaiseOf(order);
          if (netFoodPaise !== null) {
            cashCommissionBaseExactPaise += preGstCommissionBasePaise(
              netFoodPaise,
              branchUpiKeptRatio,
              order
            );
          }
        }
      } else {
        excludedOrders += 1;
      }
      continue;
    }
    if (tender === "cod" || tender === "cash" || (!tender && order?.customerId === WALK_IN_CUSTOMER_ID)) {
      const code = statusCodeOf(order).toLowerCase();
      if (code === "cancelled" || code === "canceled") {
        excludedOrders += 1;
        continue;
      }
      if (isCashCompleted(order)) {
        // Review 5 finding 4: never multiply an ambiguous legacy total by 100.
        // A paise-stored `25900` must stay 25,900 paise, not become ₹25,900.
        const amount = resolveCashAmount(order);
        // Unreadable (paise === null, source "unreadable") must not book 0,
        // commission the food base at ratio 1, or keep the statement payable:
        // count it ambiguous so buildSettlementStatement marks it incomplete.
        if (amount.ambiguous || amount.paise === null) {
          cashAmountAmbiguousOrders += 1;
          cashOrders += 1;
          continue;
        }
        const collectedCashPaise = amount.paise ?? 0;
        cashCollectedPaise += collectedCashPaise;
        // Delivered-COD cash hand-backs (recordCodCashReturn) write the same
        // cumulative `refundedTotalPaise` the online path reads through
        // `refundedPaiseOf` above — a cash order carries no processed-refund
        // map, so that reader's legacy fallback IS the cash-return total. The
        // commission base and the recovered courier fee therefore scale by
        // the SAME kept ratio as a partial online refund, instead of
        // commissioning cash the branch already handed back. Gross collected
        // stays gross (it reports the sale); only the base/fee shares shrink.
        // Orders with no recorded return keep ratio 1 — byte-identical maths.
        const cashRefundedPaise = Math.min(collectedCashPaise, refundedPaiseOf(order));
        cashRefundedTotalPaise += cashRefundedPaise;
        const cashKeptRatio =
          collectedCashPaise > 0
            ? Math.max(0, collectedCashPaise - cashRefundedPaise) / collectedCashPaise
            : 1;
        // The brand paid the courier out of the central courier account; the
        // customer handed the delivery fee to the branch. Recover it here.
        cashCourierFeeExactPaise += courierFeePaiseOf(order) * cashKeptRatio;
        // Owner decision 2026-12-06: completed cash sales carry the same 5% +
        // 18% GST commission as online orders, on the pre-GST food base. It is
        // a separate statement line, accumulated exactly and rounded once below.
        const netFoodPaise = netFoodPaiseOf(order);
        if (netFoodPaise !== null) {
          cashCommissionBaseExactPaise += preGstCommissionBasePaise(
            netFoodPaise,
            cashKeptRatio,
            order
          );
        }
        cashOrders += 1;
      } else {
        cashPendingOrders += 1;
      }
      continue;
    }
    // Unpaid online order: not a sale yet.
    excludedOrders += 1;
  }

  const onlineNetPaise = Math.max(0, onlineCollectedPaise - onlineRefundedPaise);

  // The ONE rounding point: exact month sums become statement-level integers.
  // Receipts keep their own per-order rounded `pricing.split`; this is a
  // different quantity and must not be re-derived from that split.
  const courierFeeCollectedPaise = Math.round(courierFeeExactPaise);
  const cashCourierFeePaise = Math.round(cashCourierFeeExactPaise);
  const statementCommission = brandCommissionForTotalNetFood(commissionBaseExactPaise);
  const brandCommissionPaise = statementCommission.commissionPaise;
  const brandCommissionGstPaise = statementCommission.gstPaise;
  // The SAME helper on the counter base (cash + branch-UPI): one rounding point,
  // same rate, separate line. Both counter tenders ARE pro-rated by recorded
  // returns above (same kept-ratio maths as online refunds): a partially
  // returned sale contributes only its kept share, a fully returned one none.
  const cashStatementCommission = brandCommissionForTotalNetFood(cashCommissionBaseExactPaise);
  const cashCommissionPaise = cashStatementCommission.commissionPaise;
  const cashCommissionGstPaise = cashStatementCommission.gstPaise;
  // Charged on the online money that stayed collected AFTER refunds. A refund
  // returns goods money and reverses the branch's fee on it; rounding once.
  const gatewayFeePaise = Math.round(onlineNetPaise * RAZORPAY_GATEWAY_FEE_RATE);

  return {
    onlineCollectedPaise,
    onlineRefundedPaise,
    onlineNetPaise,
    courierFeeCollectedPaise,
    cashCourierFeePaise,
    brandCommissionPaise,
    brandCommissionGstPaise,
    brandCommissionTotalPaise: brandCommissionPaise + brandCommissionGstPaise,
    cashCommissionBasePaise: cashStatementCommission.basePaise,
    cashCommissionPaise,
    cashCommissionGstPaise,
    cashCommissionTotalPaise: cashCommissionPaise + cashCommissionGstPaise,
    gatewayFeePaise,
    deliverySubsidyPaise,
    onlineOrders,
    cashCollectedPaise,
    cashRefundedTotalPaise,
    cashOrders,
    cashPendingOrders,
    branchUpiCollectedPaise,
    branchUpiOrders,
    excludedOrders,
    outOfScopeOrders,
    onlineAmountUnreadableOrders,
    captureUnresolved,
    refundEvidenceMissingOrders,
    cashAmountAmbiguousOrders,
    onlineLaneAmbiguousOrders,
    ...(manuallyResolvedCaptures.length ? { manuallyResolvedCaptures: manuallyResolvedCaptures.sort() } : {}),
    unresolvedTruncated: false,
    ordersScanned: (orders || []).length,
    truncated: opts?.truncated === true,
  };
}

export type SettlementSource = "scheduler" | "on_demand";
export type SettlementPaidStatus = "unpaid" | "paid";

export interface SettlementPaymentRecord {
  paidAtMs: number;
  reference: string;
  recordedBy: string;
  recordedByEmail: string | null;
  note: string | null;
  /** M6: the signed net this payment settled, for branch/month reconciliation. */
  settledNetPaise: number;
}

export interface BuildSettlementStatementInput {
  branchId: string;
  branchName: string;
  monthKey: string;
  month: SettlementMonthBounds;
  version: number;
  summary: SettlementOrderSummary;
  /**
   * @deprecated The flat/monthly branch fee model is RETIRED (owner decision
   * 2026-11-30): statements are commission-only. Accepted and ignored so
   * existing callers keep compiling; nothing is ever charged from it.
   */
  fee?: SettlementFeeResolution;
  /**
   * @deprecated Retired with the flat fee model; accepted and ignored. The
   * statement no longer reports a fee applicability it does not charge.
   */
  feeApplicable?: BranchFeeApplicability;
  generatedAtMs: number;
  generatedBy: string;
  source: SettlementSource;
  monthClosed: boolean;
  now: number;
  /** M6: prior settled net for this branch/month, from the payment ledger. */
  priorSettledNetPaise?: number;
  /** M6: carried-forward payment history so a regeneration still reads as paid. */
  priorPaymentRecords?: SettlementPaymentRecord[];
}

export interface SettlementStatement {
  id: string;
  branchId: string;
  branchName: string;
  monthKey: string;
  monthStartMs: number;
  monthEndMs: number;
  monthClosed: boolean;
  version: number;
  currency: "INR";
  onlineCollectedPaise: number;
  onlineRefundedPaise: number;
  onlineNetPaise: number;
  /** Customer-paid delivery fees retained by the brand. */
  courierFeePaise: number;
  /**
   * Customer-paid courier fees on completed cash deliveries and branch-UPI
   * counter sales. The brand paid the courier; the outlet collected the fee, so
   * it is deducted from the net payable. Absent (0) on statements written
   * before this column existed.
   */
  cashCourierFeePaise: number;
  /** 5% brand commission on the ONLINE pre-GST net food after refunds. */
  brandCommissionPaise: number;
  /** 18% GST on the online commission. */
  brandCommissionGstPaise: number;
  /**
   * Exact pre-GST food base of the completed cash and branch-UPI counter sales.
   * Absent (0) on statements written before the cash-commission columns existed.
   */
  cashCommissionBasePaise: number;
  /** 5% commission on the completed cash and counter sales — a SEPARATE line. */
  cashCommissionPaise: number;
  /** 18% GST on the cash/counter commission. */
  cashCommissionGstPaise: number;
  /** cashCommissionPaise + cashCommissionGstPaise, deducted from the payable. */
  cashCommissionTotalPaise: number;
  /**
   * Razorpay fee (2.36%) on the online net after refunds, charged to the branch.
   * Absent (0) on statements written before this column existed.
   */
  gatewayFeePaise: number;
  /** Courier quote the brand absorbed on free-delivery orders. */
  deliverySubsidyPaise: number;
  onlineOrders: number;
  /** Gross cash collected; absent-refund legacy statements predate `cashRefundedTotalPaise`. */
  cashCollectedPaise: number;
  /**
   * COD cash handed back from the drawer to customers. Net cash still held by
   * the branch is `max(0, cashCollectedPaise - cashRefundedTotalPaise)`. Absent
   * (0) on statements written before this field existed.
   */
  cashRefundedTotalPaise?: number;
  cashOrders: number;
  cashPendingOrders: number;
  branchUpiCollectedPaise?: number;
  branchUpiOrders?: number;
  /** Signed change to the month total compared with the previous version. */
  netAdjustmentPaise?: number;
  /**
   * LEGACY NAME. The ONLINE commission + its GST only
   * (`brandCommissionPaise + brandCommissionGstPaise`); it is what the retired
   * flat "platform fee" line became. The cash commission has its own field
   * (`cashCommissionTotalPaise`) and is never folded in here.
   */
  platformFeePaise: number;
  /**
   * Always `"commission"`: the money in `platformFeePaise` is the online
   * commission + GST, never a flat fee. Kept for schema/Audit compatibility.
   */
  platformFeeSource: SettlementFeeSource;
  netPayablePaise: number;
  branchOwes: boolean;
  feeNote: string;
  assumptionsVersion: string;
  ordersTruncated: boolean;
  /**
   * The unresolved-capture scan stopped at its page bound, so `unresolvedCaptures`
   * is a floor. Also folded into `complete`; kept separate so an operator can see
   * WHICH scan was partial. Absent on statements written before this field.
   */
  unresolvedTruncated: boolean;
  /** Captures with no provider-confirmed time — payment is blocked. */
  unresolvedCaptures: number;
  /**
   * Money-bearing orders created in the statement month or the month before it
   * with no readable `settlementEffectiveAtMs` stamp. Their month is unknown, so
   * they are not counted in the totals; this field makes the omission visible
   * and blocks payment until the reviewed backfill stamps them. Absent (0) on
   * older statements.
   */
  legacyUnstampedOrders?: number;
  /**
   * Online orders marked fully refunded whose processed-refund evidence was
   * missing/zero; they were netted to zero from the status. Absent (0) on older
   * statements.
   */
  refundEvidenceMissingOrders?: number;
  /**
   * Completed cash / branch-UPI rows excluded because their total unit could
   * not be proven. Absent (0) on older statements.
   */
  cashAmountAmbiguousOrders?: number;
  /**
   * W2-R5-F1: rows carrying explicit gateway money that also declare a cash
   * tender (or otherwise fit neither lane). Excluded from every total; the
   * statement stays incomplete until a human reconciles them.
   */
  onlineLaneAmbiguousOrders?: number;
  /**
   * Online-lane rows (capture evidence present) whose amount could not be read
   * at all. Excluded from every total AND blocks completeness. Absent (0) on
   * older statements.
   */
  onlineAmountUnreadableOrders?: number;
  manuallyResolvedCaptures?: string[];
  notes: string[];
  paidStatus: SettlementPaidStatus;
  paidAtMs: number | null;
  paymentReference: string | null;
  payments: SettlementPaymentRecord[];
  /** Ledger cutover marker: pre-fix statements are void, never payable. */
  ledgerSchema: number;
  /** False for an older version, a truncated scan or an unresolved capture. */
  current: boolean;
  /** M6: branch/month payment ledger — only the delta remains payable. */
  priorSettledNetPaise: number;
  outstandingPaise: number;
  /** False for a truncated scan or an unresolved capture: cannot be marked paid. */
  complete: boolean;
  generatedAtMs: number;
  generatedBy: string;
  source: SettlementSource;
  /** Server-owned: a regeneration always writes a NEW document. */
  immutable: true;
}

/** The one-line commission line, with every fee and its GST spelled out. */
export const SETTLEMENT_FEE_NOTE =
  "Commissions: online 5% of the pre-GST net food value plus 18% GST on the " +
  "commission; completed cash and branch-UPI counter sales carry the same 5% " +
  "plus 18% GST as a separate line. The 2.36% Razorpay gateway fee (2% + 18% " +
  "GST) was confirmed by Aditya Dave 2026-12-07 and is charged to the branch " +
  "on the online net after refunds, so a refund reverses it. See ASSUMPTIONS.md.";

export function settlementStatementId(branchId: string, monthKey: string, version: number): string {
  if (!branchId) throw new Error("settlementStatementId: branchId is required");
  settlementMonthBounds(monthKey);
  if (!Number.isInteger(version) || version < 1) {
    throw new Error(`settlementStatementId: invalid version ${version}`);
  }
  return `${branchId}_${monthKey}_v${String(version).padStart(3, "0")}`;
}

/**
 * The statement document. Amounts are computed here, once, from the summary —
 * never re-derived by a client. The legacy `fee` input is still accepted so old
 * callers keep compiling, but no fee line is applied (see the owner decisions
 * below).
 */
export function buildSettlementStatement(input: BuildSettlementStatementInput): SettlementStatement {
  // Owner decision 2026-11-30: the branch pays the 5% + GST brand commission
  // and does not receive the customer-paid courier fee. The flat monthly fee is
  // replaced by the commission; the `fee` input is kept for legacy callers but
  // is not applied.
  //
  // Owner decision 2026-12-06 (r3): the ONLINE commission keeps this legacy
  // `platformFeePaise` name, and two NEW independent deductions exist — the
  // counter commission on completed cash and branch-UPI sales and the Razorpay
  // gateway fee on the online net after refunds. Each amount is read from the
  // summary, normalised here, and deducted exactly once.
  const feePaise = Math.max(
    0,
    Math.round(Number(input.summary.brandCommissionTotalPaise) || 0)
  );
  const courierFeePaise = Math.max(
    0,
    Math.round(Number(input.summary.courierFeeCollectedPaise) || 0)
  );
  const cashCourierFeePaise = Math.max(
    0,
    Math.round(Number(input.summary.cashCourierFeePaise) || 0)
  );
  const gatewayFeePaise = Math.max(
    0,
    Math.round(Number(input.summary.gatewayFeePaise) || 0)
  );
  const cashCommissionBasePaise = Math.max(
    0,
    Math.round(Number(input.summary.cashCommissionBasePaise) || 0)
  );
  const cashCommissionPaise = Math.max(
    0,
    Math.round(Number(input.summary.cashCommissionPaise) || 0)
  );
  const cashCommissionGstPaise = Math.max(
    0,
    Math.round(Number(input.summary.cashCommissionGstPaise) || 0)
  );
  // Derived from the two lines, not read from the summary total: a fixture can
  // then never deduct a total that disagrees with the lines beside it.
  // `summarizeSettlementOrders` always sets the summary total to this sum.
  const cashCommissionTotalPaise = cashCommissionPaise + cashCommissionGstPaise;
  // The cash commission is its own line but crosses the same statement: when it
  // exceeds the online payable the branch owes the balance (`branchOwes`).
  const netPayablePaise =
    input.summary.onlineNetPaise -
    courierFeePaise -
    cashCourierFeePaise -
    gatewayFeePaise -
    feePaise -
    cashCommissionTotalPaise;
  const priorSettledNetPaise = Number(input.priorSettledNetPaise) || 0;
  // A full-refund status with no processed-refund evidence was netted to zero
  // from the status alone, so the payable rests on a claim the gateway has not
  // been shown to have honoured. It blocks "paid" exactly like an unresolved
  // capture: a human verifies the refund against the gateway first.
  const refundEvidenceMissingOrders = Math.max(
    0,
    Math.round(Number(input.summary.refundEvidenceMissingOrders) || 0)
  );
  // An excluded ambiguous cash row also understates the counter commission, so
  // the statement is not safe to mark paid until a human resolves its unit.
  const cashAmountAmbiguousOrders = Math.max(
    0,
    Math.round(Number(input.summary.cashAmountAmbiguousOrders) || 0)
  );
  // W2-R5-F1: an unplaceable online lane means gateway money may be missing
  // from these totals, so the statement can never claim completeness.
  const onlineLaneAmbiguousOrders = Math.max(
    0,
    Math.round(Number(input.summary.onlineLaneAmbiguousOrders) || 0)
  );
  // An online-lane row (capture evidence present) whose amount is unreadable is
  // money missing from every total. It blocks completeness exactly like an
  // ambiguous lane; being merely "excluded" was a silent under-report.
  const onlineAmountUnreadableOrders = Math.max(
    0,
    Math.round(Number(input.summary.onlineAmountUnreadableOrders) || 0)
  );
  // A legacy row whose month-bearing stamp cannot be read is NOT silently
  // omitted from a payable statement: the statement stays incomplete until the
  // documented backfill stamps it (fail-closed, same as truncation). The count
  // comes from the service's per-(branch, month) completeness probe, because
  // such a row carries no key the month query could match.
  const outOfScopeOrders = Math.max(
    0,
    Math.round(Number(input.summary.outOfScopeOrders) || 0)
  );
  const legacyUnstampedOrders = Math.max(
    0,
    Math.round(Number(input.summary.legacyUnstampedOrders) || 0)
  );
  // M6: outstanding is revised net minus the ledger's settled net. It is a
  // SIGNED delta: a late refund can leave a negative (collect-back) balance.
  const outstandingPaise = netPayablePaise - priorSettledNetPaise;
  const complete =
    !input.summary.truncated &&
    !input.summary.unresolvedTruncated &&
    !input.summary.legacyUnstampedTruncated &&
    input.summary.captureUnresolved === 0 &&
    refundEvidenceMissingOrders === 0 &&
    cashAmountAmbiguousOrders === 0 &&
    onlineLaneAmbiguousOrders === 0 &&
    onlineAmountUnreadableOrders === 0 &&
    outOfScopeOrders === 0 &&
    legacyUnstampedOrders === 0;
  const carried = Array.isArray(input.priorPaymentRecords) ? [...input.priorPaymentRecords] : [];
  // A complete statement with nothing outstanding is settled when either a
  // payment record proves it (`carried`) or the statement never owed anything
  // at all (`netPayablePaise === 0`). A statement whose whole net was offset by
  // prior settled amounts but carries no record stays unpaid: evidence, not
  // arithmetic alone, closes it.
  const paidStatus: SettlementPaidStatus =
    complete && outstandingPaise === 0 && (carried.length > 0 || netPayablePaise === 0)
      ? "paid"
      : "unpaid";

  // The single-rounding rule for these totals is documented in ASSUMPTIONS.md
  // (item 9) and carries this statement's `assumptionsVersion`. It is NOT a
  // per-statement note: branch callers deliberately never see internal notes.
  const notes: string[] = [];
  const manuallyResolvedCaptures = input.summary.manuallyResolvedCaptures ?? [];
  if (manuallyResolvedCaptures.length) {
    notes.push(`${manuallyResolvedCaptures.length} online capture(s) use a manually verified capture time.`);
  }
  if (refundEvidenceMissingOrders > 0) {
    notes.push(
      `${refundEvidenceMissingOrders} online order(s) are marked fully refunded but carry no processed-refund evidence; their captured amount was netted to zero from the refund status — verify against the gateway.`
    );
  }
  if (cashAmountAmbiguousOrders > 0) {
    notes.push(
      `${cashAmountAmbiguousOrders} completed cash/counter order(s) have an ambiguous total unit (rupees vs paise); their cash is excluded from this statement until reviewed.`
    );
  }
  if (onlineLaneAmbiguousOrders > 0) {
    notes.push(
      `${onlineLaneAmbiguousOrders} order(s) carry captured gateway money but also declare a cash tender (or fit neither settlement lane); they are excluded from both totals and payment is blocked until a human reconciles them.`
    );
  }
  if (onlineAmountUnreadableOrders > 0) {
    notes.push(
      `${onlineAmountUnreadableOrders} online order(s) carry gateway capture evidence but no readable amount; they are excluded from every total and payment is blocked until the gateway amount is reconciled.`
    );
  }
  if (input.summary.unresolvedTruncated) {
    notes.push(
      "Unresolved-capture scan hit its page cap, so the unresolved count is a floor; regenerate with a higher scan bound to complete it."
    );
  }
  if (input.summary.captureUnresolved > 0) {
    notes.push(`${input.summary.captureUnresolved} online capture(s) have no known gateway time; payment is blocked.`);
  }
  if (input.summary.legacyUnstampedTruncated) {
    notes.push(
      "The un-stamped legacy-order probe hit its page cap, so its count is a floor; regenerate with a higher scan bound to complete it."
    );
  }
  if (legacyUnstampedOrders > 0) {
    notes.push(
      `${legacyUnstampedOrders} order(s) for this branch carry no settlement month stamp (created in or before this month); their money is not in these totals. Run the reviewed settlement backfill, then regenerate — payment is blocked until then.`
    );
  }
  if (input.summary.truncated) {
    notes.push(
      "Order scan was truncated at its page cap: order totals are a floor (online and cash), not the full month."
    );
  }
  if (input.summary.cashPendingOrders > 0) {
    // W4-R5-F4: a counter cash sale is earned at HAND-OVER, and
    // `cashCompletion` moves `settlementEffectiveAtMs` to the completion instant
    // so the sale is bucketed into the hand-over month. A pending row therefore
    // does NOT back-fill this statement's month when it completes: if it is
    // handed over in a later month, the sale (fee + commission) is reported on
    // THAT month's statement. Regenerating this one cannot pick it up.
    notes.push(
      `${input.summary.cashPendingOrders} cash order(s) are not yet completed and are excluded from this statement: their cash, courier fee and commission are reported in the month the outlet actually hands them over (a cash sale is booked at hand-over), so a later hand-over lands on that month's statement — regenerate that month, not this one.`
    );
  }
  if (priorSettledNetPaise !== 0) {
    notes.push(
      `${rupees(Math.abs(priorSettledNetPaise))} was already settled for this branch/month; only the delta is outstanding.`
    );
  }
  if (outstandingPaise < 0) {
    notes.push("Deductions (online/cash commission, courier recovery, gateway fee) exceed the online money collected, after prior payments: the branch owes the brand.");
  }

  return {
    id: settlementStatementId(input.branchId, input.monthKey, input.version),
    branchId: input.branchId,
    branchName: input.branchName,
    monthKey: input.monthKey,
    monthStartMs: input.month.startMs,
    monthEndMs: input.month.endMs,
    monthClosed: input.monthClosed,
    version: input.version,
    currency: "INR",
    onlineCollectedPaise: input.summary.onlineCollectedPaise,
    onlineRefundedPaise: input.summary.onlineRefundedPaise,
    onlineNetPaise: input.summary.onlineNetPaise,
    courierFeePaise: input.summary.courierFeeCollectedPaise,
    cashCourierFeePaise,
    brandCommissionPaise: input.summary.brandCommissionPaise,
    brandCommissionGstPaise: input.summary.brandCommissionGstPaise,
    cashCommissionBasePaise,
    cashCommissionPaise,
    cashCommissionGstPaise,
    cashCommissionTotalPaise,
    gatewayFeePaise,
    deliverySubsidyPaise: input.summary.deliverySubsidyPaise,
    onlineOrders: input.summary.onlineOrders,
    cashCollectedPaise: input.summary.cashCollectedPaise,
    cashRefundedTotalPaise: input.summary.cashRefundedTotalPaise ?? 0,
    cashOrders: input.summary.cashOrders,
    cashPendingOrders: input.summary.cashPendingOrders,
    branchUpiCollectedPaise: input.summary.branchUpiCollectedPaise,
    branchUpiOrders: input.summary.branchUpiOrders,
    platformFeePaise: feePaise,
    platformFeeSource: "commission",
    netPayablePaise,
    // One definition, shared with the CSV "Branch Owes Brand" column: the
    // signed balance still outstanding after prior payments, not the raw net.
    branchOwes: outstandingPaise < 0,
    feeNote: SETTLEMENT_FEE_NOTE,
    assumptionsVersion: SETTLEMENT_ASSUMPTIONS_VERSION,
    ordersTruncated: input.summary.truncated,
    unresolvedTruncated: input.summary.unresolvedTruncated,
    unresolvedCaptures: input.summary.captureUnresolved,
    ...(legacyUnstampedOrders > 0 ? { legacyUnstampedOrders } : {}),
    refundEvidenceMissingOrders,
    cashAmountAmbiguousOrders,
    onlineLaneAmbiguousOrders,
    ...(onlineAmountUnreadableOrders > 0 ? { onlineAmountUnreadableOrders } : {}),
    ...(manuallyResolvedCaptures.length ? { manuallyResolvedCaptures } : {}),
    notes,
    paidStatus,
    paidAtMs: Number(carried[0]?.paidAtMs) || null,
    paymentReference: carried[0]?.reference ?? null,
    payments: carried,
    ledgerSchema: 1,
    current: true,
    priorSettledNetPaise,
    outstandingPaise,
    complete,
    generatedAtMs: input.generatedAtMs,
    generatedBy: input.generatedBy,
    source: input.source,
    immutable: true,
  };
}

/** One CSV line per statement; amounts in whole rupees with paise preserved. */
export const SETTLEMENT_CSV_HEADERS = [
  "Statement ID",
  "Branch",
  "Branch ID",
  "Month",
  "Version",
  "Online Collected (INR)",
  "Online Refunded (INR)",
  "Online Net (INR)",
  "Online Orders",
  "Courier Fee Retained (INR)",
  "Cash Courier Recovered (INR)",
  "Gateway Fee 2.36% (INR)",
  "Online Commission 5% (INR)",
  "Online Commission GST 18% (INR)",
  "Cash Commission Base (INR)",
  "Cash Commission 5% (INR)",
  "Cash Commission GST 18% (INR)",
  "Cash Commission Total (INR)",
  "Online Commission + GST (INR)",
  "Delivery Subsidy - brand cost (INR)",
  "Cash Collected - gross (INR)",
  "Cash Refunded / Handed Back (INR)",
  "Cash Branch Holds - net (INR)",
  "Cash Orders",
  "Walk-in UPI - branch holds (INR)",
  "Net Payable to Branch (INR)",
  "Outstanding After Prior Payments (INR)",
  "Net Adjustment From Previous Version (INR)",
  "Branch Owes Brand",
  "Paid Status",
  "Generated At",
  "Note",
  // Completeness markers: a blocked/incomplete statement's stored net is a
  // FLOOR. Without these columns a spreadsheet reader treated it as final.
  "Complete",
  "Current",
  "Ledger Schema",
  "Orders Scan Truncated",
  "Unresolved Captures",
] as const;

function rupees(paise: number): string {
  return (Math.round(Number(paise) || 0) / 100).toFixed(2);
}

/**
 * A statement amount that a document written before the column existed does not
 * carry. `asStatement` is a cast, so a legacy row reaches its readers with the
 * field missing; it is read as 0, which is what those statements actually
 * deducted. Applies to the cash-courier, gateway-fee and cash-commission
 * columns added after those statements were written.
 */
export function statementPaiseOf(value: unknown): number {
  return Math.max(0, Math.round(Number(value) || 0));
}

function csvCell(value: unknown): string {
  const text = value === null || value === undefined ? "" : String(value);
  // A leading =, +, -, @ or control whitespace (tab, CR, LF, FF, VT) is a
  // spreadsheet formula vector. ONLY a complete signed number is exempt —
  // `-1+cmd` used to slip through the old `^-\d` exception. Prefix everything
  // else with an apostrophe.
  const pureSignedNumber = /^-?\d+(\.\d+)?$/;
  const needsPrefix =
    /^[=+\-@\t\r\n\f\v]/.test(text) && !pureSignedNumber.test(text);
  const safe = needsPrefix ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
}

export function settlementCsvRow(statement: SettlementStatement): string {
  return [
    statement.id,
    statement.branchName,
    statement.branchId,
    statement.monthKey,
    statement.version,
    rupees(statement.onlineCollectedPaise),
    rupees(statement.onlineRefundedPaise),
    rupees(statement.onlineNetPaise),
    statement.onlineOrders,
    rupees(statement.courierFeePaise),
    rupees(statementPaiseOf(statement.cashCourierFeePaise)),
    rupees(statementPaiseOf(statement.gatewayFeePaise)),
    rupees(statement.brandCommissionPaise),
    rupees(statement.brandCommissionGstPaise),
    rupees(statementPaiseOf(statement.cashCommissionBasePaise)),
    rupees(statementPaiseOf(statement.cashCommissionPaise)),
    rupees(statementPaiseOf(statement.cashCommissionGstPaise)),
    rupees(statementPaiseOf(statement.cashCommissionTotalPaise)),
    rupees(statement.platformFeePaise),
    rupees(statement.deliverySubsidyPaise),
    rupees(statement.cashCollectedPaise),
    rupees(statementPaiseOf(statement.cashRefundedTotalPaise)),
    rupees(Math.max(0, statement.cashCollectedPaise - statementPaiseOf(statement.cashRefundedTotalPaise))),
    statement.cashOrders,
    statement.branchUpiCollectedPaise === undefined ? "" : rupees(statement.branchUpiCollectedPaise),
    rupees(statement.netPayablePaise),
    rupees(statement.outstandingPaise),
    statement.netAdjustmentPaise === undefined ? "" : rupees(statement.netAdjustmentPaise),
    statement.outstandingPaise < 0 ? "yes" : "no",
    statement.outstandingPaise !== 0 ? "unpaid" : statement.paidStatus,
    Number.isFinite(statement.generatedAtMs) && statement.generatedAtMs > 0
      ? new Date(statement.generatedAtMs).toISOString()
      : "",
    Array.isArray(statement.notes) ? statement.notes.join(" ") : "",
    statement.complete === true ? "yes" : "no",
    statement.current === true ? "yes" : "no",
    statement.ledgerSchema,
    statement.ordersTruncated === true ? "yes" : "no",
    Number.isFinite(Number(statement.unresolvedCaptures))
      ? Math.max(0, Math.round(Number(statement.unresolvedCaptures)))
      : 0,
  ]
    .map(csvCell)
    .join(",");
}

export function settlementCsv(
  statements: readonly SettlementStatement[],
  opts?: { header?: boolean }
): string {
  const header = opts?.header === false ? [] : [SETTLEMENT_CSV_HEADERS.map(csvCell).join(",")];
  return [...header, ...statements.map(settlementCsvRow)].join("\r\n");
}
