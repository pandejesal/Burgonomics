import * as crypto from "node:crypto";
import { FieldPath, FieldValue } from "firebase-admin/firestore";
import { assertPayoutsConfigured, config } from "../../config/env";
import { captureErrorSnapshot } from "../../core/errors";
import { db as defaultDb } from "../../core/firebase";
import { isSafeDocId } from "../../core/security";
import type { StaffCaller } from "../../core/middleware";
import { BRANCH_SECRETS } from "../branches/branchSecrets";
import {
  isUnstampedSettlementOrder,
  previousSettlementMonthKey,
  settlementEffectiveAtMsOf,
  settlementMonthBounds,
  settlementStatementId,
  statementPaiseOf,
  type SettlementPaymentRecord,
  type SettlementStatement,
} from "../settlements/settlementMath";
import {
  assertBrand,
  CAPTURE_REGENERATION,
  claimNamesBranchMonth,
  claimRecordFor,
  normalisePaymentReference,
  SETTLEMENT_AUDIT,
  SETTLEMENT_PAYMENT_REFERENCES,
  SETTLEMENT_PAYMENTS,
  SETTLEMENT_STATEMENTS,
  SETTLEMENT_VERSIONS,
  settlementReferenceClaimId,
  settlementReferenceConflictDocId,
  SettlementError,
} from "../settlements/settlementService";
import { adminAuditLogExpiresAt } from "../audit/auditLog";
import { captureOpsFailure, opsFailureSnapshotId } from "../ops/opsAlerts";
import {
  computeBankFingerprint,
  ensureBranchFundAccount,
  FundAccountError,
  maskAccountNumber,
  type BeneficiarySnapshot,
} from "./fundAccounts";
import {
  classifyPayoutFailure,
  createRazorpayXPayoutClient,
  type RazorpayXPayoutEntity,
  type RazorpayXPayoutMode,
  type RazorpayXTransport,
} from "./payoutClient";

export const SETTLEMENT_CORRECTIONS = "settlement_corrections";
const REFUNDS_COLLECTION = "refunds";

/**
 * Payout record statuses stored in `settlement_payments/payout_*`.
 *
 * Non-terminal: `claimed` | `processing` | `uncertain`
 * Terminal:     `processed` | `failed` | `reversed`
 */
export type PayoutRecordStatus =
  | "claimed"
  | "processing"
  | "uncertain"
  | "processed"
  | "failed"
  | "reversed";

export const NON_TERMINAL_PAYOUT_STATUSES = new Set<PayoutRecordStatus>([
  "claimed",
  "processing",
  "uncertain",
]);

/**
 * Bound for the payout guard's refund/correction history scans. They run INSIDE
 * the payout transaction, so an unbounded read over a long-lived branch risks
 * the transaction read limit and aborts every payout. Overflow fails CLOSED
 * (PAYOUT_AUDIT_SCAN_OVERFLOW) rather than silently checking part of the
 * history.
 */
export const PAYOUT_AUDIT_SCAN_LIMIT = 500;

/**
 * How long a claim may sit without a gateway payout id before the probe marks
 * it for MANUAL recovery. The by-reference listing is the only proof available
 * here, and a missed listing would let a retry mint a new gateway identity and
 * pay twice — so crossing this window pages ops; it never auto-releases.
 */
export const STALE_CLAIM_RELEASE_MS = 30 * 60 * 1000;

/**
 * Fraud window after a branch bank-account edit during which automated
 * RazorpayX payouts (Contact/Fund Account creation + /v1/payouts) are blocked.
 * Manual `markSettlementPaid` and statement reads are unaffected.
 */
export const PAYOUT_BANK_CHANGE_COOLING_OFF_MS = 24 * 60 * 60 * 1000;

const TERMINAL_REFUND_STATUSES = new Set([
  "COMPLETED",
  "FAILED",
  "REJECTED",
  "WITHDRAWN",
  "CANCELLED",
]);

/** Gateway statuses that `applyGatewayPayoutEntity` treats as settled/failed. */
const TERMINAL_GATEWAY_STATUSES = new Set([
  "processed",
  "reversed",
  "failed",
  "rejected",
  "cancelled",
]);

/** RazorpayX IMPS ceiling is Rs. 5,00,000 (50,000,000 paise); larger payouts use NEFT. */
const IMPS_MAX_PAISE = 50_000_000;

export interface PayoutRecord {
  recordType: "payout";
  id: string;
  branchId: string;
  branchName: string;
  monthKey: string;
  statementId: string;
  statementVersion: number;
  amountPaise: number;
  currency: "INR";
  mode: RazorpayXPayoutMode;
  purpose: "payout";
  idempotencyKey: string;
  attemptNumber: number;
  status: PayoutRecordStatus;
  gatewayStatus: string | null;
  razorpayPayoutId: string | null;
  utr: string | null;
  failureReason: string | null;
  beneficiary: BeneficiarySnapshot;
  sourceAccountNumberLast4: string;
  initiatedBy: string;
  initiatedByEmail: string | null;
  claimedAtMs: number;
  updatedAtMs: number;
  settledAtMs?: number | null;
  failedAtMs?: number | null;
  reversedAtMs?: number | null;
  uncertainAtMs?: number | null;
  lastProbedAtMs?: number | null;
  probeCount?: number;
  staleClaimDetectedAtMs?: number | null;
  /**
   * W36-F36-F1: explicit evidence of whether this payout's settlement added a
   * ledger credit. `false` means the settle was a same-ledger duplicate and
   * deliberately skipped `settledNetPaise`/`payments`; a later `payout.reversed`
   * must then NOT subtract a credit that never existed.
   */
  ledgerCreditApplied?: boolean;
  /** W36-F36-F1: why the settle skipped the ledger credit (e.g. duplicate_payment_reference). */
  creditSkippedReason?: string | null;
  /** W36-F36-F1: a reversal left the ledger untouched because the settle never credited it. */
  reversedWithoutLedgerCredit?: boolean;
  /**
   * W33-R5-F1: set on the in-memory result when this settlement credited the
   * ledger with a bank reference already claimed by ANOTHER branch-month.
   * Persisted on the payout document too, and mirrored on the ledger as a
   * `payoutBlocked` / `manualRecoveryRequired` marker.
   */
  referenceConflict?: PayoutReferenceConflict | null;
}

/**
 * W33-R5-F1: a RazorpayX payout settled with a bank reference (UTR, else the
 * gateway payout id) that an earlier payment already claimed in a DIFFERENT
 * branch-month. The gateway money moved for this branch, but two ledgers now
 * count the same transfer. The claim is never moved and the settle is never
 * refused (the money already left): a human reconciles.
 */
export interface PayoutReferenceConflict {
  referenceKey: string;
  reference: string;
  claimedBranchId: string;
  claimedMonthKey: string;
  claimedStatementId: string;
  claimedPaidAtMs: number | null;
  detectedAtMs: number;
  /**
   * W36-F36-F1: when a same-ledger duplicate ALSO collides with an estate-wide
   * claim owned by another branch-month, the local ledger owner stays in the
   * primary `claimed*` fields and the foreign owner is carried here so neither
   * is hidden from the marker, conflict row or alert.
   */
  foreignClaimedBranchId?: string;
  foreignClaimedMonthKey?: string;
  foreignClaimedStatementId?: string;
  foreignClaimedPaidAtMs?: number | null;
}

export interface ManualRecoveryMarker {
  statementId: string;
  branchId: string;
  monthKey: string;
  outstandingPaise: number;
  amountOwedByBranchPaise: number;
  surfacedAtMs: number;
  reason: "negative_outstanding" | "stale_payout_claim" | "duplicate_payment_reference";
  payoutId?: string;
  detectedAtMs?: number;
  note?: string;
  /** W33-R5-F1: amount credited by the payout whose reference was already claimed elsewhere. */
  conflictingAmountPaise?: number;
  /** W33-R5-F1: the branch-month that already owns the bank reference. */
  claimedBranchId?: string;
  /** W33-R5-F1: the month that already owns the bank reference. */
  claimedMonthKey?: string;
  /** W33-R5-F1: reason of the marker this conflict superseded on the ledger, if any. */
  previousReason?: string;
  /** W34-R6-F3: the normalised bank reference this hold is about (resolver compare-and-clear). */
  referenceKey?: string;
  /** W34-R6-F3: the reference as recorded, for operator-facing notes. */
  reference?: string;
  /** W36-F36-F1: foreign estate-wide owner when a local duplicate also exists. */
  foreignClaimedBranchId?: string;
  foreignClaimedMonthKey?: string;
  foreignClaimedStatementId?: string;
  foreignClaimedPaidAtMs?: number | null;
  /**
   * Snapshot of the recovery marker this duplicate-reference hold superseded
   * (e.g. a `negative_outstanding` debt hold), so resolving the duplicate
   * conflict restores the prior recovery obligation instead of erasing it.
   */
  previousMarker?: Partial<ManualRecoveryMarker> & Record<string, unknown>;
}

/** The gateway amount is usable only when it is an actual finite paise number. */
function finiteGatewayAmountPaise(raw: unknown): number | null {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : null;
}

/**
 * Captures the marker being superseded by a duplicate-reference hold. A
 * pre-existing duplicate marker carries its own prior snapshot forward.
 */
function previousRecoveryMarkerSnapshot(
  prior: Partial<ManualRecoveryMarker> | null | undefined
): Partial<ManualRecoveryMarker> | undefined {
  if (!prior || typeof prior !== "object" || Array.isArray(prior)) return undefined;
  const source = prior as Partial<ManualRecoveryMarker>;
  if (source.reason === "duplicate_payment_reference") {
    const inherited = (source as any).previousMarker;
    return inherited && typeof inherited === "object" && !Array.isArray(inherited)
      ? inherited
      : undefined;
  }
  if (!source.reason) return undefined;
  return { ...source };
}

type ReferenceConflictForeignFields = Pick<
  PayoutReferenceConflict,
  | "foreignClaimedBranchId"
  | "foreignClaimedMonthKey"
  | "foreignClaimedStatementId"
  | "foreignClaimedPaidAtMs"
>;

/** W36-F36-F1: conditionally spreadable foreign-owner fields for marker/row/alert. */
function referenceConflictForeignFields(
  conflict: PayoutReferenceConflict | null | undefined
): Partial<ReferenceConflictForeignFields> {
  if (!conflict || !conflict.foreignClaimedBranchId) return {};
  return {
    foreignClaimedBranchId: conflict.foreignClaimedBranchId,
    foreignClaimedMonthKey: conflict.foreignClaimedMonthKey ?? "",
    foreignClaimedStatementId: conflict.foreignClaimedStatementId ?? "",
    foreignClaimedPaidAtMs: conflict.foreignClaimedPaidAtMs ?? null,
  };
}

function hasForeignClaim(conflict: PayoutReferenceConflict | null | undefined): boolean {
  return !!conflict?.foreignClaimedBranchId;
}

/**
 * W36-F36-F1: builds the merged `duplicate_payment_reference` marker while
 * preserving any pre-existing recovery debt / previousReason / foreign-owner
 * evidence. Used by both the settle duplicate path and the late-UTR path.
 */
function buildDuplicateReferenceMarker(params: {
  existingLedgerMarker: Partial<ManualRecoveryMarker> | null;
  existing: PayoutRecord;
  referenceConflict: PayoutReferenceConflict;
  now: number;
  outstandingPaise: number;
  note: string;
}): ManualRecoveryMarker {
  const { existingLedgerMarker, existing, referenceConflict, now, outstandingPaise, note } = params;
  const prior = existingLedgerMarker || {};
  const previousReason =
    prior.previousReason ??
    (prior.reason && prior.reason !== "duplicate_payment_reference"
      ? String(prior.reason)
      : undefined);
  const previousMarker = previousRecoveryMarkerSnapshot(prior as Partial<ManualRecoveryMarker>);
  return {
    ...prior,
    statementId: existing.statementId,
    branchId: existing.branchId,
    monthKey: existing.monthKey,
    outstandingPaise,
    amountOwedByBranchPaise: prior.amountOwedByBranchPaise ?? 0,
    surfacedAtMs: now,
    reason: "duplicate_payment_reference",
    payoutId: existing.id,
    detectedAtMs: now,
    conflictingAmountPaise: existing.amountPaise,
    claimedBranchId: referenceConflict.claimedBranchId,
    claimedMonthKey: referenceConflict.claimedMonthKey,
    referenceKey: referenceConflict.referenceKey,
    reference: referenceConflict.reference,
    ...(previousReason ? { previousReason } : {}),
    ...(previousMarker ? { previousMarker } : {}),
    ...referenceConflictForeignFields(referenceConflict),
    note,
  };
}

/** W36-F36-F1: never clobber another payout's active lock while reversing. */
function activePayoutReversalFields(
  ledgerData: any,
  payoutId: string
): Record<string, unknown> {
  const activeId = ledgerData?.activePayoutId;
  if (activeId === payoutId) {
    return { activePayoutId: null, activePayoutStatus: "reversed" };
  }
  if (activeId === null || activeId === undefined) {
    return { activePayoutStatus: "reversed" };
  }
  return {};
}

export class PayoutError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly details?: Record<string, unknown>;
  constructor(
    code: string,
    message: string,
    statusCode: number,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = "PayoutError";
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

export function payoutErrorResponse(err: any): {
  status: number;
  body: Record<string, any>;
} {
  if (err instanceof PayoutError) {
    return {
      status: err.statusCode,
      body: {
        code: err.code,
        error: err.message,
        ...(err.details ? { details: err.details } : {}),
      },
    };
  }
  if (err instanceof FundAccountError || err instanceof SettlementError) {
    return {
      status: err.statusCode,
      body: { code: err.code, error: err.message },
    };
  }
  const msg = String(err?.message || "");
  if (msg.startsWith("PAYOUTS_DISABLED:") || msg.startsWith("FATAL: missing RazorpayX")) {
    return {
      status: 503,
      body: {
        code: msg.startsWith("PAYOUTS_DISABLED:")
          ? "PAYOUTS_DISABLED"
          : "PAYOUTS_NOT_CONFIGURED",
        error: msg,
      },
    };
  }
  return {
    status: 500,
    body: { error: "Payout request failed" },
  };
}

function toMillis(value: unknown): number {
  if (value === null || value === undefined) return NaN;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value instanceof Date) return value.getTime();
  const candidate = value as {
    toMillis?: () => number;
    toDate?: () => Date;
    seconds?: number;
    _seconds?: number;
  };
  if (typeof candidate?.toMillis === "function") {
    const ms = Number(candidate.toMillis());
    return Number.isFinite(ms) ? ms : NaN;
  }
  if (typeof candidate?.toDate === "function") {
    const ms = candidate.toDate().getTime();
    return Number.isFinite(ms) ? ms : NaN;
  }
  if (typeof candidate?.seconds === "number" && Number.isFinite(candidate.seconds)) {
    return Math.round(candidate.seconds * 1000);
  }
  if (typeof candidate?._seconds === "number" && Number.isFinite(candidate._seconds)) {
    return Math.round(candidate._seconds * 1000);
  }
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : NaN;
}

/**
 * Refuses automated RazorpayX disbursement inside the 24h bank-change window.
 * Legacy documents without a parseable `bankUpdatedAt` are not blocked here.
 */
function assertBankChangeCoolingOff(
  secrets: Record<string, unknown> | null | undefined,
  nowMs: number
): void {
  const raw = secrets?.bankUpdatedAt;
  if (raw === undefined || raw === null) return;
  const bankUpdatedMs = toMillis(raw);
  if (!Number.isFinite(bankUpdatedMs)) return;
  const remainingMs = PAYOUT_BANK_CHANGE_COOLING_OFF_MS - (nowMs - bankUpdatedMs);
  if (remainingMs <= 0) return;
  const remainingHours = (remainingMs / (60 * 60 * 1000)).toFixed(1);
  throw new PayoutError(
    "BANK_CHANGE_COOLING_OFF",
    `Payout blocked for 24 hours after bank account change — ${remainingHours} h remaining to protect against unauthorised bank changes`,
    409,
    { remainingMs }
  );
}

function asStatement(data: any): SettlementStatement | null {
  if (!data || typeof data !== "object") return null;
  if (!data.id || !data.branchId || !data.monthKey) return null;
  return {
    ...data,
    cashCourierFeePaise: statementPaiseOf(data.cashCourierFeePaise),
    gatewayFeePaise: statementPaiseOf(data.gatewayFeePaise),
    cashCommissionBasePaise: statementPaiseOf(data.cashCommissionBasePaise),
    cashCommissionPaise: statementPaiseOf(data.cashCommissionPaise),
    cashCommissionGstPaise: statementPaiseOf(data.cashCommissionGstPaise),
    cashCommissionTotalPaise: statementPaiseOf(data.cashCommissionTotalPaise),
  } as SettlementStatement;
}

function payoutModeForAmount(amountPaise: number): RazorpayXPayoutMode {
  return amountPaise <= IMPS_MAX_PAISE ? "IMPS" : "NEFT";
}

function buildPayoutIdempotencyKey(payoutRecordId: string): string {
  return `pyx_${crypto.createHash("sha256").update(payoutRecordId).digest("hex").slice(0, 32)}`;
}

function buildNarration(monthKey: string): string {
  return `Burgonomics ${monthKey}`.replace(/[^A-Za-z0-9 ]/g, " ").trim().slice(0, 30);
}

function mapGatewayPayoutFailureReason(entity: RazorpayXPayoutEntity | null | undefined, fallback: string): string {
  const fromDetails =
    entity?.status_details?.description ||
    entity?.status_details?.reason ||
    entity?.failure_reason;
  const text = typeof fromDetails === "string" && fromDetails.trim() ? fromDetails.trim() : fallback;
  return text.slice(0, 400);
}

async function writePayoutAudit(
  firestore: any,
  caller: StaffCaller | { uid: string; email?: string | null } | null | undefined,
  action: string,
  targetId: string,
  metadata: Record<string, unknown>
): Promise<void> {
  try {
    await firestore.collection(SETTLEMENT_AUDIT).add({
      actorUid: caller?.uid ?? null,
      actorEmail: caller?.email ?? null,
      action,
      targetType: "settlement_payout",
      targetId,
      metadata,
      createdAt: FieldValue.serverTimestamp(),
      expiresAt: adminAuditLogExpiresAt(),
    });
  } catch (err: any) {
    console.warn("[Payouts] audit write failed:", err?.message || err);
  }
}

async function recordManualRecoveryRequired(params: {
  firestore: any;
  branchId: string;
  monthKey: string;
  statementId: string;
  outstandingPaise: number;
  now: number;
}): Promise<ManualRecoveryMarker> {
  const { firestore, branchId, monthKey, statementId, outstandingPaise, now } = params;
  const marker: ManualRecoveryMarker = {
    statementId,
    branchId,
    monthKey,
    outstandingPaise,
    amountOwedByBranchPaise: Math.abs(outstandingPaise),
    surfacedAtMs: now,
    reason: "negative_outstanding",
  };
  await firestore
    .collection(SETTLEMENT_PAYMENTS)
    .doc(`${branchId}_${monthKey}`)
    .set(
      {
        branchId,
        monthKey,
        manualRecoveryRequired: marker,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
  return marker;
}

/**
 * Reads the current bank fingerprint from `branch_secrets`, using the exact
 * normalisation applied by `ensureBranchFundAccount` (IFSC uppercased, account
 * whitespace stripped). Returns null when the secrets are missing/unreadable.
 */
async function readBankFingerprint(
  firestore: any,
  branchId: string,
  tx?: any
): Promise<string | null> {
  const ref = firestore.collection(BRANCH_SECRETS).doc(branchId);
  const snap = tx ? await tx.get(ref) : await ref.get();
  if (!snap?.exists) return null;
  const secrets = (snap.data?.() || null) as Record<string, any> | null;
  if (!secrets) return null;
  return computeBankFingerprint(
    typeof secrets.ifsc === "string" ? secrets.ifsc : "",
    typeof secrets.accountNumber === "string"
      ? secrets.accountNumber.replace(/\s+/g, "").trim()
      : ""
  );
}

/**
 * Checks that NO non-terminal refund request exists for `(branchId, monthKey)`
 * and no pending settlement correction exists. Fails closed if a non-terminal
 * refund's month cannot be proven to belong to a different month.
 */
export async function assertNoNonTerminalRefundsForBranchMonth(params: {
  branchId: string;
  monthKey: string;
  db?: any;
  /** When supplied, every read is made through the open Firestore transaction. */
  tx?: any;
}): Promise<void> {
  const { branchId, monthKey } = params;
  const firestore = params.db ?? defaultDb;
  const month = settlementMonthBounds(monthKey);
  const read = (ref: any): Promise<any> =>
    params.tx ? params.tx.get(ref) : ref.get();

  // 1. Check `refunds` rows for this branch.
  //    BOUNDED: this runs inside the payout transaction, where an unbounded
  //    read over a branch's full refund history risks the transaction read
  //    limit and aborts every payout. An over-limit scan fails CLOSED instead
  //    of silently checking only part of the history.
  const refundsSnap = await read(
    firestore
      .collection(REFUNDS_COLLECTION)
      .where("branchId", "==", branchId)
      .limit(PAYOUT_AUDIT_SCAN_LIMIT + 1)
  );
  const refundDocs: any[] = Array.isArray(refundsSnap?.docs) ? refundsSnap.docs : [];
  if (refundDocs.length > PAYOUT_AUDIT_SCAN_LIMIT) {
    throw new PayoutError(
      "PAYOUT_AUDIT_SCAN_OVERFLOW",
      `Cannot pay out ${branchId} for ${monthKey}: refund audit scan exceeded ${PAYOUT_AUDIT_SCAN_LIMIT} rows — reconcile older refunds first`,
      409
    );
  }
  for (const doc of refundDocs) {
    const data = (typeof doc.data === "function" ? doc.data() : {}) || {};
    const status = String(data.status || "").trim().toUpperCase();
    if (TERMINAL_REFUND_STATUSES.has(status)) {
      continue;
    }
    // Non-terminal refund row — verify whether it belongs to this month.
    const explicitMonth = typeof data.monthKey === "string" ? data.monthKey.trim() : "";
    if (explicitMonth) {
      if (explicitMonth === monthKey) {
        throw new PayoutError(
          "PAYOUT_REFUND_NON_TERMINAL",
          `Cannot pay out ${branchId} for ${monthKey}: refund request ${doc.id} is non-terminal (${status || "unknown"})`,
          409,
          { refundId: doc.id, refundStatus: status || "UNKNOWN" }
        );
      }
      continue;
    }

    let resolvedMs = NaN;
    const orderId = typeof data.orderId === "string" ? data.orderId.trim() : "";
    if (orderId) {
      const orderSnap = await read(firestore.collection("orders").doc(orderId));
      if (orderSnap?.exists) {
        const orderData = typeof orderSnap.data === "function" ? orderSnap.data() : {};
        resolvedMs = settlementEffectiveAtMsOf(orderData);
        if (!Number.isFinite(resolvedMs)) {
          resolvedMs = toMillis(orderData?.createdAt ?? orderData?.placedAt);
        }
      }
    }
    if (!Number.isFinite(resolvedMs)) {
      resolvedMs = toMillis(data.createdAt);
    }

    const inThisMonth =
      !Number.isFinite(resolvedMs) ||
      (resolvedMs >= month.startMs && resolvedMs < month.endMs);
    if (inThisMonth) {
      throw new PayoutError(
        "PAYOUT_REFUND_NON_TERMINAL",
        `Cannot pay out ${branchId} for ${monthKey}: refund request ${doc.id} is non-terminal (${status || "unknown"})`,
        409,
        { refundId: doc.id, refundStatus: status || "UNKNOWN" }
      );
    }
  }

  // 2. Check in-month orders for an in-flight refund claim/pending state
  // (covers direct POST /payments/refund calls that did not originate from a `refunds` doc).
  const orderHasInFlightRefund = (order: any): boolean => {
    const topRefundStatus = String(order.refundStatus || "").toLowerCase();
    const nestedRefundStatus = String(order.payment?.refundStatus || "").toUpperCase();
    const obligationStatus = String(order.refundObligation?.status || "").toUpperCase();
    const hasActiveRefundClaim =
      (order.refundActiveClaim &&
        typeof order.refundActiveClaim === "object" &&
        !Array.isArray(order.refundActiveClaim)) ||
      (typeof order.refundClaimedAt === "number" &&
        Number.isFinite(order.refundClaimedAt) &&
        order.refundClaimedAt > 0);
    return Boolean(
      hasActiveRefundClaim ||
        topRefundStatus === "refunding" ||
        topRefundStatus === "refund_pending" ||
        nestedRefundStatus === "PENDING_APPROVAL" ||
        nestedRefundStatus === "PENDING" ||
        nestedRefundStatus === "REFUNDING" ||
        obligationStatus === "QUEUED" ||
        obligationStatus === "PENDING" ||
        obligationStatus === "IN_FLIGHT"
    );
  };
  const blockInFlightOrder = (orderId: string): never => {
    throw new PayoutError(
      "PAYOUT_REFUND_NON_TERMINAL",
      `Cannot pay out ${branchId} for ${monthKey}: order ${orderId} has a non-terminal refund in flight`,
      409,
      { orderId }
    );
  };
  const ordersSnap = await read(
    firestore
      .collection("orders")
      .where("branchId", "==", branchId)
      .where("settlementEffectiveAtMs", ">=", month.startMs)
      .where("settlementEffectiveAtMs", "<", month.endMs)
  );
  const orderDocs: any[] = Array.isArray(ordersSnap?.docs) ? ordersSnap.docs : [];
  for (const doc of orderDocs) {
    const order = (typeof doc.data === "function" ? doc.data() : {}) || {};
    if (orderHasInFlightRefund(order)) blockInFlightOrder(doc.id);
  }

  // 2b. Legacy rows carry no `settlementEffectiveAtMs` stamp, so the range
  // query above never returns them. The statement completeness probe blocks
  // payment for such rows, but this payout guard must not depend on statement
  // generation having run: scan `createdAt` inside the month (both Firestore
  // Timestamp and legacy ISO-string shapes) and block on any money-bearing
  // un-stamped row with an in-flight refund. A truncated scan fails closed.
  const LEGACY_ORDER_SCAN_LIMIT = 500;
  const seenLegacyOrderIds = new Set<string>();
  let legacyScanTruncated = false;
  const probeLegacyOrders = async (lower: string | Date, upper: string | Date): Promise<void> => {
    const snap: any = await read(
      firestore
        .collection("orders")
        .where("branchId", "==", branchId)
        .where("createdAt", ">=", lower)
        .where("createdAt", "<", upper)
        // limit+1: a page of EXACTLY the cap is not truncation. Reading only
        // `limit` rows and treating a full page as truncated blocked payouts
        // forever for any month with >=500 orders, even with zero refunds.
        .limit(LEGACY_ORDER_SCAN_LIMIT + 1)
    );
    const docs: any[] = Array.isArray(snap?.docs) ? snap.docs : [];
    if (docs.length > LEGACY_ORDER_SCAN_LIMIT) legacyScanTruncated = true;
    for (const doc of docs) {
      if (seenLegacyOrderIds.has(doc.id)) continue;
      const order = (typeof doc.data === "function" ? doc.data() : {}) || {};
      if (!isUnstampedSettlementOrder({ id: doc.id, ...order })) continue;
      seenLegacyOrderIds.add(doc.id);
      if (orderHasInFlightRefund(order)) blockInFlightOrder(doc.id);
    }
  };
  await probeLegacyOrders(new Date(month.startMs), new Date(month.endMs));
  await probeLegacyOrders(
    new Date(month.startMs).toISOString(),
    new Date(month.endMs).toISOString()
  );
  if (legacyScanTruncated) {
    throw new PayoutError(
      "PAYOUT_REFUND_NON_TERMINAL",
      `Cannot pay out ${branchId} for ${monthKey}: legacy un-stamped order scan was truncated; reconcile before paying out`,
      409
    );
  }

  // 3. Check pending settlement corrections for this branch/month (both
  // deterministic `${branchId}_${monthKey}` docs and job-keyed docs created
  // by `settlementCaptureRecovery.ts`).
  const corrSnap = await read(
    firestore.collection(SETTLEMENT_CORRECTIONS).doc(`${branchId}_${monthKey}`)
  );
  if (corrSnap?.exists) {
    const corrData = (typeof corrSnap.data === "function" ? corrSnap.data() : {}) || {};
    const corrStatus = String(corrData.status || "").toLowerCase();
    if (
      corrData.regenerationPending === true ||
      (corrStatus !== "applied" && corrStatus !== "completed" && corrStatus !== "resolved")
    ) {
      throw new PayoutError(
        "PAYOUT_CORRECTION_PENDING",
        `Cannot pay out ${branchId} for ${monthKey}: a settlement correction is pending`,
        409
      );
    }
  }
  const corrQuerySnap = await read(
    firestore
      .collection(SETTLEMENT_CORRECTIONS)
      .where("branchId", "==", branchId)
      .limit(PAYOUT_AUDIT_SCAN_LIMIT + 1)
  );
  const corrDocs: any[] = Array.isArray(corrQuerySnap?.docs) ? corrQuerySnap.docs : [];
  if (corrDocs.length > PAYOUT_AUDIT_SCAN_LIMIT) {
    throw new PayoutError(
      "PAYOUT_AUDIT_SCAN_OVERFLOW",
      `Cannot pay out ${branchId} for ${monthKey}: settlement-correction audit scan exceeded ${PAYOUT_AUDIT_SCAN_LIMIT} rows — reconcile older corrections first`,
      409
    );
  }
  for (const doc of corrDocs) {
    const corrData = (typeof doc.data === "function" ? doc.data() : {}) || {};
    if (corrData.monthKey !== monthKey) continue;
    const corrStatus = String(corrData.status || "").toLowerCase();
    const isPendingFlag = corrData.regenerationPending === true;
    const isNonTerminalStatus =
      corrData.status !== undefined &&
      corrStatus !== "applied" &&
      corrStatus !== "completed" &&
      corrStatus !== "resolved";
    if (isPendingFlag || isNonTerminalStatus) {
      throw new PayoutError(
        "PAYOUT_CORRECTION_PENDING",
        `Cannot pay out ${branchId} for ${monthKey}: settlement correction ${doc.id} is pending`,
        409,
        { correctionId: doc.id }
      );
    }
  }
}

export interface InitiatePayoutInput {
  statementId: string;
  caller: StaffCaller | { uid: string; role?: string; email?: string | null } | null | undefined;
  transport?: RazorpayXTransport;
  db?: any;
  now?: number;
  /** Internal test hook invoked immediately after claim tx commits and before HTTP POST. */
  onAfterClaim?: (record: PayoutRecord) => Promise<void> | void;
}

export interface InitiatePayoutResult {
  payout: PayoutRecord;
  reused: boolean;
}

/**
 * Initiates an automated RazorpayX payout for a settlement statement.
 *
 * Strict ordering (claim-then-pay):
 *  1. Fail closed unless RazorpayX is enabled & configured (`assertPayoutsConfigured`).
 *  2. Verify brand-only caller, statement completeness, version freshness, no pending
 *     regeneration, and no non-terminal refunds for `(branchId, monthKey)`.
 *  3. Check `outstandingPaise` (NEVER `netPayablePaise`). If negative, surface for
 *     manual recovery and refuse without auto-debiting.
 *  4. Ensure Contact + Fund Account in `branch_secrets/{branchId}`.
 *  5. Atomically create the `claimed` payout record + lock `activePayoutId` in ONE
 *     Firestore transaction BEFORE any HTTP call to RazorpayX.
 *  6. Execute `POST /v1/payouts` with `X-Payout-Idempotency`.
 *  7. Settle immediately if `processed`, release if definitely not created (4xx /
 *     pre-request), or lock as `uncertain` on 5xx/409/timeout so a probe resolves it.
 */
export async function initiateSettlementPayout(
  input: InitiatePayoutInput
): Promise<InitiatePayoutResult> {
  assertBrand(input.caller as any, "initiate a franchise payout");
  assertPayoutsConfigured();

  const firestore = input.db ?? defaultDb;
  const now = typeof input.now === "number" && Number.isFinite(input.now) ? input.now : Date.now();
  const statementId = String(input.statementId || "").trim();
  if (!statementId) {
    throw new PayoutError("PAYOUT_STATEMENT_REQUIRED", "statementId is required", 400);
  }

  // Pre-flight read of statement + version + regen + ledger.
  const stmtRef = firestore.collection(SETTLEMENT_STATEMENTS).doc(statementId);
  const stmtSnap = await stmtRef.get();
  if (!stmtSnap?.exists) {
    throw new PayoutError(
      "PAYOUT_STATEMENT_NOT_FOUND",
      `No settlement statement ${statementId}`,
      404
    );
  }
  const preStatement = asStatement(stmtSnap.data?.());
  if (!preStatement) {
    throw new PayoutError(
      "PAYOUT_STATEMENT_CORRUPT",
      `Settlement ${statementId} is unreadable`,
      409
    );
  }
  if (preStatement.ledgerSchema !== 1 || typeof preStatement.outstandingPaise !== "number") {
    throw new PayoutError(
      "PAYOUT_STATEMENT_VOID",
      `Settlement ${statementId} predates the payment ledger and cannot be paid`,
      409
    );
  }
  if (preStatement.ordersTruncated === true || preStatement.unresolvedTruncated === true || preStatement.complete === false) {
    throw new PayoutError(
      "PAYOUT_STATEMENT_INCOMPLETE",
      `Settlement ${statementId} is incomplete; regenerate with a higher scan bound before paying out`,
      409
    );
  }

  const branchMonthKey = `${preStatement.branchId}_${preStatement.monthKey}`;
  const [versionsSnap, regenSnap, ledgerSnap] = await Promise.all([
    firestore.collection(SETTLEMENT_VERSIONS).doc(branchMonthKey).get(),
    firestore.collection(CAPTURE_REGENERATION).doc(branchMonthKey).get(),
    firestore.collection(SETTLEMENT_PAYMENTS).doc(branchMonthKey).get(),
  ]);

  if (regenSnap?.exists) {
    throw new PayoutError(
      "PAYOUT_REGENERATION_PENDING",
      `Settlement money changed for ${branchMonthKey}; wait for regeneration before paying out`,
      409
    );
  }
  const preLatestVersion =
    Number(versionsSnap?.exists ? (versionsSnap.data?.() as any)?.latestVersion : 0) || 0;
  if (preStatement.current === false || preLatestVersion > Number(preStatement.version || 0)) {
    throw new PayoutError(
      "PAYOUT_STATEMENT_STALE",
      `Settlement ${statementId} is stale (latest v${preLatestVersion}); pay the current statement instead`,
      409
    );
  }

  const preLedger = (ledgerSnap?.exists ? ledgerSnap.data?.() : null) as any;
  if (preLedger?.activePayoutId) {
    const activeSnap = await firestore
      .collection(SETTLEMENT_PAYMENTS)
      .doc(String(preLedger.activePayoutId))
      .get();
    const activeData = (activeSnap?.exists ? activeSnap.data?.() : null) as PayoutRecord | null;
    if (activeData && NON_TERMINAL_PAYOUT_STATUSES.has(activeData.status)) {
      throw new PayoutError(
        activeData.status === "uncertain"
          ? "PAYOUT_RECONCILIATION_REQUIRED"
          : "PAYOUT_IN_PROGRESS",
        activeData.status === "uncertain"
          ? `Payout ${activeData.id} has an uncertain outcome and must be probed before any new payout`
          : `Payout ${activeData.id} is already ${activeData.status} for ${branchMonthKey}`,
        409,
        { payoutId: activeData.id, payoutStatus: activeData.status }
      );
    }
  }

  const preLedgerNet = Number(preLedger?.settledNetPaise) || 0;
  const preResidual = preStatement.netPayablePaise - preLedgerNet;
  if (preResidual < 0 || preStatement.outstandingPaise < 0) {
    const negativePaise = preResidual < 0 ? preResidual : preStatement.outstandingPaise;
    const marker = await recordManualRecoveryRequired({
      firestore,
      branchId: preStatement.branchId,
      monthKey: preStatement.monthKey,
      statementId: preStatement.id,
      outstandingPaise: negativePaise,
      now,
    });
    throw new PayoutError(
      "PAYOUT_NEGATIVE_OUTSTANDING",
      `Statement ${statementId} has a negative outstanding balance (${negativePaise} paise) — manual recovery required; automated debit refused`,
      409,
      { manualRecoveryRequired: marker }
    );
  }
  if (preResidual === 0 || preStatement.outstandingPaise === 0) {
    throw new PayoutError(
      "PAYOUT_NOTHING_OUTSTANDING",
      `Statement ${statementId} has zero outstanding balance`,
      409
    );
  }

  // Non-terminal refund guard for this branch and month.
  await assertNoNonTerminalRefundsForBranchMonth({
    branchId: preStatement.branchId,
    monthKey: preStatement.monthKey,
    db: firestore,
  });

  // Bank-change cooling-off BEFORE Contact / Fund Account creation or any claim:
  // a freshly replaced account gets a 24h window for fraud detection first.
  const bankSecretsRef = firestore.collection(BRANCH_SECRETS).doc(preStatement.branchId);
  const preBankSecretsSnap = await bankSecretsRef.get();
  assertBankChangeCoolingOff(
    preBankSecretsSnap?.exists ? (preBankSecretsSnap.data?.() as Record<string, unknown>) : null,
    now
  );

  // Ensure Contact & Fund Account exist for current bank details in branch_secrets.
  const client = createRazorpayXPayoutClient({ transport: input.transport });
  const ensured = await ensureBranchFundAccount({
    branchId: preStatement.branchId,
    client,
    db: firestore,
    now,
  });

  const ledgerRef = firestore.collection(SETTLEMENT_PAYMENTS).doc(branchMonthKey);
  const versionsRef = firestore.collection(SETTLEMENT_VERSIONS).doc(branchMonthKey);
  const regenRef = firestore.collection(CAPTURE_REGENERATION).doc(branchMonthKey);

  // CLAIM TRANSACTION (BEFORE HTTP POST /v1/payouts).
  const claimOutcome = await (firestore as any).runTransaction(async (tx: any) => {
    // 1. ALL READS FIRST.
    const [txStmtSnap, txVersionsSnap, txRegenSnap, txLedgerSnap, txBankSecretsSnap] =
      await Promise.all([
        tx.get(stmtRef),
        tx.get(versionsRef),
        tx.get(regenRef),
        tx.get(ledgerRef),
        tx.get(bankSecretsRef),
      ]);
    const txLedgerData = (txLedgerSnap?.exists ? txLedgerSnap.data?.() : null) as any;
    // A blocked ledger is a manual-review hold (late-settle conflict). No new
    // claim may be made until an operator resolves the marker.
    if (txLedgerData?.payoutBlocked === true) {
      throw new PayoutError(
        "PAYOUT_REVIEW_REQUIRED",
        `Payouts for ${branchMonthKey} are blocked for manual review (${String(
          txLedgerData.payoutBlockedReason || "late settle conflict"
        )})`,
        409,
        { branchMonthKey, reason: txLedgerData.payoutBlockedReason || null }
      );
    }
    const txActiveSnap = txLedgerData?.activePayoutId
      ? await tx.get(
          firestore.collection(SETTLEMENT_PAYMENTS).doc(String(txLedgerData.activePayoutId))
        )
      : null;

    if (!txStmtSnap?.exists) {
      throw new PayoutError("PAYOUT_STATEMENT_NOT_FOUND", `No settlement statement ${statementId}`, 404);
    }
    const current = asStatement(txStmtSnap.data?.());
    if (!current || current.ledgerSchema !== 1 || typeof current.outstandingPaise !== "number") {
      throw new PayoutError("PAYOUT_STATEMENT_VOID", `Settlement ${statementId} is void`, 409);
    }
    if (txRegenSnap?.exists) {
      throw new PayoutError(
        "PAYOUT_REGENERATION_PENDING",
        `Settlement money changed for ${branchMonthKey}; wait for regeneration`,
        409
      );
    }
    if (current.ordersTruncated === true || current.unresolvedTruncated === true || current.complete === false) {
      throw new PayoutError(
        "PAYOUT_STATEMENT_INCOMPLETE",
        `Settlement ${statementId} is incomplete; refusing payout`,
        409
      );
    }
    const latestVersion =
      Number(txVersionsSnap?.exists ? (txVersionsSnap.data?.() as any)?.latestVersion : 0) || 0;
    if (current.current === false || latestVersion > Number(current.version || 0)) {
      throw new PayoutError(
        "PAYOUT_STATEMENT_STALE",
        `Settlement ${statementId} is no longer current (latest v${latestVersion})`,
        409
      );
    }

    const activeData = (txActiveSnap?.exists ? txActiveSnap.data?.() : null) as PayoutRecord | null;
    if (activeData && NON_TERMINAL_PAYOUT_STATUSES.has(activeData.status)) {
      throw new PayoutError(
        activeData.status === "uncertain"
          ? "PAYOUT_RECONCILIATION_REQUIRED"
          : "PAYOUT_IN_PROGRESS",
        `Payout ${activeData.id} is already ${activeData.status} for ${branchMonthKey}`,
        409,
        { payoutId: activeData.id, payoutStatus: activeData.status }
      );
    }

    // Re-check the pre-flight guards against the transaction snapshot. The
    // refund/correction and bank rows can change after the fast-path reads and
    // after ensureBranchFundAccount() POSTed the fund account; paying a stale
    // snapshot would settle a refunded month or an obsolete beneficiary.
    // Every read below MUST precede every tx.set/tx.update in this transaction.
    await assertNoNonTerminalRefundsForBranchMonth({
      branchId: current.branchId,
      monthKey: current.monthKey,
      db: firestore,
      tx,
    });

    // Re-verify the bank-change cooling-off on the transactional snapshot too,
    // so an edit committed between pre-check and claim cannot slip through.
    assertBankChangeCoolingOff(
      txBankSecretsSnap?.exists
        ? (txBankSecretsSnap.data?.() as Record<string, unknown>)
        : null,
      now
    );
    const txBankFingerprint = await readBankFingerprint(firestore, current.branchId, tx);
    if (txBankFingerprint !== ensured.bankFingerprint) {
      throw new PayoutError(
        "PAYOUT_BANK_CHANGED_RETRY",
        `Bank details for ${current.branchId} changed while the payout was being claimed; retry to use the current fund account`,
        409,
        { branchId: current.branchId }
      );
    }

    const ledgerNet = Number(txLedgerData?.settledNetPaise) || 0;
    // Pay outstandingPaise (netPayablePaise - settledNetPaise), NEVER netPayablePaise.
    const residual = current.netPayablePaise - ledgerNet;
    if (residual < 0 || current.outstandingPaise < 0) {
      const negativePaise = residual < 0 ? residual : current.outstandingPaise;
      const marker: ManualRecoveryMarker = {
        statementId: current.id,
        branchId: current.branchId,
        monthKey: current.monthKey,
        outstandingPaise: negativePaise,
        amountOwedByBranchPaise: Math.abs(negativePaise),
        surfacedAtMs: now,
        reason: "negative_outstanding",
      };
      tx.set(
        ledgerRef,
        {
          branchId: current.branchId,
          monthKey: current.monthKey,
          manualRecoveryRequired: marker,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      return { action: "negative_outstanding" as const, marker };
    }
    if (residual === 0 || current.outstandingPaise === 0) {
      throw new PayoutError(
        "PAYOUT_NOTHING_OUTSTANDING",
        `Statement ${statementId} has no outstanding balance`,
        409
      );
    }

    const attemptNumber = Math.max(0, Number(txLedgerData?.payoutAttemptCount) || 0) + 1;
    const payoutRecordId = `payout_${current.id}_a${attemptNumber}`;
    const idempotencyKey = buildPayoutIdempotencyKey(payoutRecordId);
    const mode = payoutModeForAmount(residual);
    const sourceLast4 = maskAccountNumber(config.razorpayX.accountNumber).last4;

    const record: PayoutRecord = {
      recordType: "payout",
      id: payoutRecordId,
      branchId: current.branchId,
      branchName: current.branchName,
      monthKey: current.monthKey,
      statementId: current.id,
      statementVersion: current.version,
      amountPaise: residual,
      currency: "INR",
      mode,
      purpose: "payout",
      idempotencyKey,
      attemptNumber,
      status: "claimed",
      gatewayStatus: null,
      razorpayPayoutId: null,
      utr: null,
      failureReason: null,
      beneficiary: ensured.beneficiary,
      sourceAccountNumberLast4: sourceLast4,
      initiatedBy: String(input.caller?.uid || "unknown"),
      initiatedByEmail: input.caller?.email ? String(input.caller.email) : null,
      claimedAtMs: now,
      updatedAtMs: now,
    };

    const existingPayoutIds = Array.isArray(txLedgerData?.payoutIds)
      ? txLedgerData.payoutIds.filter((id: unknown): id is string => typeof id === "string")
      : [];

    // 2. ALL WRITES AFTER ALL READS.
    tx.set(firestore.collection(SETTLEMENT_PAYMENTS).doc(payoutRecordId), {
      ...record,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    tx.set(
      ledgerRef,
      {
        branchId: current.branchId,
        monthKey: current.monthKey,
        activePayoutId: payoutRecordId,
        activePayoutStatus: "claimed",
        payoutAttemptCount: attemptNumber,
        payoutIds: [...existingPayoutIds, payoutRecordId],
        manualRecoveryRequired: FieldValue.delete(),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    return { action: "claimed" as const, record };
  });

  if (claimOutcome.action === "negative_outstanding") {
    throw new PayoutError(
      "PAYOUT_NEGATIVE_OUTSTANDING",
      `Statement ${statementId} has a negative outstanding balance (${claimOutcome.marker.outstandingPaise} paise) — manual recovery required; automated debit refused`,
      409,
      { manualRecoveryRequired: claimOutcome.marker }
    );
  }

  const claimedRecord = claimOutcome.record;
  if (input.onAfterClaim) {
    await input.onAfterClaim(claimedRecord);
  }

  // The claim snapshots the beneficiary, but a bank edit between the claim
  // commit and the POST would still pay the stale fundAccountId. Re-read the
  // same fingerprint here and fail as definitely-not-created on divergence.
  const currentBankFingerprint = await readBankFingerprint(
    firestore,
    claimedRecord.branchId
  );
  if (currentBankFingerprint !== ensured.bankFingerprint) {
    await failPayoutRecord({
      payoutRecordId: claimedRecord.id,
      razorpayPayoutId: null,
      gatewayStatus: "rejected",
      failureReason:
        "PAYOUT_BANK_CHANGED_RETRY: bank details changed after claim; no payout was created",
      db: firestore,
      now: Date.now(),
    });
    throw new PayoutError(
      "PAYOUT_BANK_CHANGED_RETRY",
      `Bank details for ${claimedRecord.branchId} changed after the payout was claimed; retry to use the current fund account`,
      409,
      { payoutId: claimedRecord.id, branchId: claimedRecord.branchId }
    );
  }

  // Execute RazorpayX POST /v1/payouts with idempotency header AFTER claim commits.
  let gwPayout: RazorpayXPayoutEntity;
  try {
    gwPayout = await client.createPayout(
      {
        account_number: config.razorpayX.accountNumber,
        fund_account_id: claimedRecord.beneficiary.fundAccountId,
        amount: claimedRecord.amountPaise,
        currency: "INR",
        mode: claimedRecord.mode,
        purpose: "payout",
        queue_if_low_balance: false,
        reference_id: claimedRecord.id,
        narration: buildNarration(claimedRecord.monthKey),
        notes: {
          branchId: claimedRecord.branchId,
          monthKey: claimedRecord.monthKey,
          statementId: claimedRecord.statementId,
          payoutRecordId: claimedRecord.id,
        },
      },
      claimedRecord.idempotencyKey
    );
  } catch (err: any) {
    const classified = classifyPayoutFailure(err);
    if (classified.definiteNotCreated) {
      await failPayoutRecord({
        payoutRecordId: claimedRecord.id,
        razorpayPayoutId: null,
        gatewayStatus: "rejected",
        failureReason: `${classified.reason}: ${String(err?.message || err)}`.slice(0, 400),
        db: firestore,
        now: Date.now(),
      });
      await writePayoutAudit(firestore, input.caller, "payout_rejected", claimedRecord.id, {
        branchId: claimedRecord.branchId,
        monthKey: claimedRecord.monthKey,
        statementId: claimedRecord.statementId,
        amountPaise: claimedRecord.amountPaise,
        reason: classified.reason,
      });
      throw new PayoutError(
        "PAYOUT_GATEWAY_REJECTED",
        "RazorpayX refused the payout and no money moved",
        502,
        { payoutId: claimedRecord.id, reason: classified.reason }
      );
    }

    // UNCERTAIN OUTCOME: keep activePayoutId locked, mark uncertain, alert ops.
    await markPayoutUncertain({
      payoutRecordId: claimedRecord.id,
      reason: `${classified.reason}: ${String(err?.message || err)}`.slice(0, 400),
      db: firestore,
      now: Date.now(),
    });
    await captureErrorSnapshot({
      source: "payments",
      severity: "high",
      message: `Uncertain RazorpayX payout outcome for ${claimedRecord.id} (${claimedRecord.branchId} ${claimedRecord.monthKey}): ${classified.reason} — probe required, never retry with a new key`,
      branchId: claimedRecord.branchId,
    }).catch(() => undefined);
    await writePayoutAudit(firestore, input.caller, "payout_uncertain", claimedRecord.id, {
      branchId: claimedRecord.branchId,
      monthKey: claimedRecord.monthKey,
      statementId: claimedRecord.statementId,
      amountPaise: claimedRecord.amountPaise,
      reason: classified.reason,
    });
    throw new PayoutError(
      "PAYOUT_OUTCOME_UNCERTAIN",
      `Payout ${claimedRecord.id} outcome is uncertain (${classified.reason}) — run reconciliation probe before any retry`,
      503,
      { payoutId: claimedRecord.id, reason: classified.reason }
    );
  }

  // Gateway answered 2xx with an id — but the returned entity must agree with
  // the amount this record locked. The webhook and the probe both park a
  // divergence; the synchronous response path used to book whatever the
  // provider echoed. Never settle an unverifiable or mismatched amount.
  const gatewayAmountPaise = finiteGatewayAmountPaise((gwPayout as any)?.amount);
  if (gatewayAmountPaise === null || gatewayAmountPaise !== claimedRecord.amountPaise) {
    const mismatchReason =
      gatewayAmountPaise === null
        ? `gateway amount missing/non-numeric: expected ${claimedRecord.amountPaise}, got ${String(
            (gwPayout as any)?.amount
          )}`.slice(0, 400)
        : `gateway amount mismatch: expected ${claimedRecord.amountPaise}, got ${gatewayAmountPaise}`.slice(
            0,
            400
          );
    await markPayoutUncertain({
      payoutRecordId: claimedRecord.id,
      reason: mismatchReason,
      db: firestore,
      now: Date.now(),
    });
    await captureErrorSnapshot({
      source: "payments",
      severity: "high",
      message: `RazorpayX payout amount mismatch for ${claimedRecord.id} (${claimedRecord.branchId} ${claimedRecord.monthKey}): ${mismatchReason} — probe required`,
      branchId: claimedRecord.branchId,
    }).catch(() => undefined);
    await writePayoutAudit(firestore, input.caller, "payout_uncertain", claimedRecord.id, {
      branchId: claimedRecord.branchId,
      monthKey: claimedRecord.monthKey,
      statementId: claimedRecord.statementId,
      amountPaise: claimedRecord.amountPaise,
      reason: "amount_mismatch",
    });
    throw new PayoutError(
      "PAYOUT_AMOUNT_MISMATCH",
      "RazorpayX returned a different or unverifiable payout amount — reconciliation required before retrying",
      503,
      { payoutId: claimedRecord.id, reason: "amount_mismatch" }
    );
  }

  // Gateway answered 2xx with an id — apply its returned state.
  const gwStatus = String(gwPayout.status || "").trim().toLowerCase();
  const resolved = await applyGatewayPayoutEntity({
    payoutRecordId: claimedRecord.id,
    entity: gwPayout,
    source: "api_sync",
    db: firestore,
    now: Date.now(),
  });

  await writePayoutAudit(
    firestore,
    input.caller,
    gwStatus === "processed" ? "payout_settled" : "payout_initiated",
    claimedRecord.id,
    {
      branchId: claimedRecord.branchId,
      monthKey: claimedRecord.monthKey,
      statementId: claimedRecord.statementId,
      amountPaise: claimedRecord.amountPaise,
      razorpayPayoutId: gwPayout.id,
      status: resolved.status,
    }
  );

  return { payout: resolved, reused: false };
}

async function markPayoutUncertain(params: {
  payoutRecordId: string;
  reason: string;
  db?: any;
  now?: number;
}): Promise<PayoutRecord> {
  const firestore = params.db ?? defaultDb;
  const now = params.now ?? Date.now();
  const payoutRef = firestore.collection(SETTLEMENT_PAYMENTS).doc(params.payoutRecordId);

  return await (firestore as any).runTransaction(async (tx: any) => {
    const snap = await tx.get(payoutRef);
    if (!snap?.exists) {
      throw new PayoutError("PAYOUT_NOT_FOUND", `Payout ${params.payoutRecordId} not found`, 404);
    }
    const existing = snap.data() as PayoutRecord;
    if (existing.status === "processed" || existing.status === "failed" || existing.status === "reversed") {
      return existing;
    }
    const ledgerRef = firestore
      .collection(SETTLEMENT_PAYMENTS)
      .doc(`${existing.branchId}_${existing.monthKey}`);
    const ledgerSnap = await tx.get(ledgerRef);
    const ledgerData = (ledgerSnap?.exists ? ledgerSnap.data() : null) as any;

    const updated: PayoutRecord = {
      ...existing,
      status: "uncertain",
      failureReason: params.reason,
      uncertainAtMs: existing.uncertainAtMs ?? now,
      updatedAtMs: now,
    };
    tx.set(
      payoutRef,
      {
        status: "uncertain",
        failureReason: params.reason,
        uncertainAtMs: updated.uncertainAtMs,
        updatedAtMs: now,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    if (!ledgerData || ledgerData.activePayoutId === existing.id) {
      tx.set(
        ledgerRef,
        {
          activePayoutId: existing.id,
          activePayoutStatus: "uncertain",
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    }
    return updated;
  });
}

async function markPayoutProcessing(params: {
  payoutRecordId: string;
  razorpayPayoutId: string;
  gatewayStatus: string;
  db?: any;
  now?: number;
}): Promise<PayoutRecord> {
  const firestore = params.db ?? defaultDb;
  const now = params.now ?? Date.now();
  const payoutRef = firestore.collection(SETTLEMENT_PAYMENTS).doc(params.payoutRecordId);

  return await (firestore as any).runTransaction(async (tx: any) => {
    const snap = await tx.get(payoutRef);
    if (!snap?.exists) {
      throw new PayoutError("PAYOUT_NOT_FOUND", `Payout ${params.payoutRecordId} not found`, 404);
    }
    const existing = snap.data() as PayoutRecord;
    if (existing.status === "processed" || existing.status === "failed" || existing.status === "reversed") {
      return existing;
    }
    const ledgerRef = firestore
      .collection(SETTLEMENT_PAYMENTS)
      .doc(`${existing.branchId}_${existing.monthKey}`);
    const ledgerSnap = await tx.get(ledgerRef);
    const ledgerData = (ledgerSnap?.exists ? ledgerSnap.data() : null) as any;

    const updated: PayoutRecord = {
      ...existing,
      status: "processing",
      razorpayPayoutId: params.razorpayPayoutId,
      gatewayStatus: params.gatewayStatus,
      failureReason: null,
      updatedAtMs: now,
    };
    tx.set(
      payoutRef,
      {
        status: "processing",
        razorpayPayoutId: params.razorpayPayoutId,
        gatewayStatus: params.gatewayStatus,
        failureReason: null,
        updatedAtMs: now,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    if (!ledgerData || ledgerData.activePayoutId === existing.id) {
      tx.set(
        ledgerRef,
        {
          activePayoutId: existing.id,
          activePayoutStatus: "processing",
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    }
    return updated;
  });
}

/**
 * Resolves the CURRENT statement for a branch-month inside a transaction so
 * settle/reverse can keep its stored outstanding/paidStatus in step with the
 * ledger even when the payout's own statement version was superseded after
 * the claim. Returns nulls when the record's statement is still current (or
 * the versions doc is unreadable), meaning "update only the record's statement".
 */
async function readCurrentStatementInTx(params: {
  firestore: any;
  tx: any;
  branchMonthKey: string;
  recordStatementId: string;
}): Promise<{ ref: any; data: any } | null> {
  const versionsRef = params.firestore
    .collection(SETTLEMENT_VERSIONS)
    .doc(params.branchMonthKey);
  const versionsSnap = await params.tx.get(versionsRef);
  const latestVersion = Number(
    versionsSnap?.exists ? (versionsSnap.data?.() as any)?.latestVersion : 0
  ) || 0;
  if (!Number.isInteger(latestVersion) || latestVersion < 1) return null;
  let currentId: string;
  try {
    currentId = settlementStatementId(
      String(params.branchMonthKey).slice(0, params.branchMonthKey.lastIndexOf("_")),
      String(params.branchMonthKey).slice(params.branchMonthKey.lastIndexOf("_") + 1),
      latestVersion
    );
  } catch {
    return null;
  }
  if (currentId === params.recordStatementId) return null;
  const ref = params.firestore.collection(SETTLEMENT_STATEMENTS).doc(currentId);
  const snap = await params.tx.get(ref);
  if (!snap?.exists) return null;
  return { ref, data: snap.data() };
}

/**
 * W34-R5-F1: a LATER gateway event (`payout.updated`, or a terminal replay)
 * can carry the real bank UTR after the payout already settled on the gateway
 * payout id. Claim the UTR exactly like a first settle would, but never credit
 * the ledger again and never move a foreign claim: the credit already happened,
 * and replaying it would pay the branch twice.
 *
 * Runs inside `settlePayoutRecord`'s transaction: every read here precedes
 * every write, and the deterministic conflict-row id makes a replay a no-op.
 */
async function recordLateUtrInTx(params: {
  tx: any;
  firestore: any;
  payoutRef: any;
  existing: PayoutRecord;
  incomingUtr: string;
  now: number;
}): Promise<{ record: PayoutRecord; referenceConflictDetected: boolean }> {
  const { tx, firestore, payoutRef, existing, incomingUtr, now } = params;
  const referenceKey = normalisePaymentReference(incomingUtr);
  const branchMonthKey = `${existing.branchId}_${existing.monthKey}`;
  const claimRef = firestore
    .collection(SETTLEMENT_PAYMENT_REFERENCES)
    .doc(settlementReferenceClaimId(referenceKey));
  const ledgerRef = firestore.collection(SETTLEMENT_PAYMENTS).doc(branchMonthKey);
  const stmtRef = firestore.collection(SETTLEMENT_STATEMENTS).doc(existing.statementId);
  // ALL READS FIRST: the claim, the branch-month ledger and the statement are
  // needed to detect a same-ledger duplicate before any write below.
  const [claimSnap, ledgerSnap, stmtSnap] = await Promise.all([
    tx.get(claimRef),
    tx.get(ledgerRef),
    tx.get(stmtRef),
  ]);
  const claim = claimSnap?.exists ? (claimSnap.data() as any) : null;
  const ledgerData = ledgerSnap?.exists ? ledgerSnap.data() : null;
  const stmtData = stmtSnap?.exists ? stmtSnap.data() : null;
  const ledgerPayments: SettlementPaymentRecord[] = Array.isArray(ledgerData?.payments)
    ? ledgerData.payments
    : [];
  const ledgerNet = Number(ledgerData?.settledNetPaise) || 0;
  const claimOwnedHere = claimNamesBranchMonth(claim, existing.branchId, existing.monthKey);
  const foreignReferenceConflict: PayoutReferenceConflict | null =
    claim && !claimOwnedHere
      ? {
          referenceKey,
          reference: incomingUtr,
          claimedBranchId: String(claim.branchId || ""),
          claimedMonthKey: String(claim.monthKey || ""),
          claimedStatementId: String(claim.statementId || ""),
          claimedPaidAtMs: Number.isFinite(Number(claim.paidAtMs))
            ? Number(claim.paidAtMs)
            : null,
          detectedAtMs: now,
        }
      : null;

  // R5-P2: the late bank UTR may ALREADY exist as a manual ledger row in this
  // same branch-month. The late path never credits again, but it must still
  // surface the duplicate and hold the branch-month exactly like a duplicate
  // settle. Exclude this payout's own original settlement row (reference =
  // gateway payout id / payout id recorded by `razorpayx-payout`).
  const ownSettleReferenceKeys = new Set<string>();
  for (const raw of [existing.razorpayPayoutId, existing.id]) {
    const key = normalisePaymentReference(raw);
    if (key) ownSettleReferenceKeys.add(key);
  }
  const duplicateLedgerPayment =
    referenceKey.length > 0
      ? ledgerPayments.find((p) => {
          if (normalisePaymentReference(p.reference) !== referenceKey) return false;
          const recordedBy = String(p.recordedBy || "");
          if (ownSettleReferenceKeys.has(referenceKey) && (recordedBy === "razorpayx-payout" || !recordedBy)) {
            return false;
          }
          return true;
        }) || null
      : null;
  const duplicateConflict: PayoutReferenceConflict | null = duplicateLedgerPayment
    ? {
        referenceKey,
        reference: incomingUtr,
        claimedBranchId: existing.branchId,
        claimedMonthKey: existing.monthKey,
        claimedStatementId: existing.statementId,
        claimedPaidAtMs:
          typeof duplicateLedgerPayment.paidAtMs === "number" &&
          Number.isFinite(duplicateLedgerPayment.paidAtMs)
            ? duplicateLedgerPayment.paidAtMs
            : null,
        detectedAtMs: now,
        ...(foreignReferenceConflict
          ? {
              foreignClaimedBranchId: foreignReferenceConflict.claimedBranchId,
              foreignClaimedMonthKey: foreignReferenceConflict.claimedMonthKey,
              foreignClaimedStatementId: foreignReferenceConflict.claimedStatementId,
              foreignClaimedPaidAtMs: foreignReferenceConflict.claimedPaidAtMs,
            }
          : {}),
      }
    : null;
  const referenceConflict = duplicateConflict ?? foreignReferenceConflict;
  const sameBranchMonthConflict =
    !!referenceConflict &&
    referenceConflict.claimedBranchId === existing.branchId &&
    referenceConflict.claimedMonthKey === existing.monthKey;

  // The hold's reads are already done above; every write follows below.
  const nextOutstandingPaise = stmtData
    ? Number(stmtData.netPayablePaise) - ledgerNet
    : 0;

  const latePayment: SettlementPaymentRecord = {
    paidAtMs: Number.isFinite(Number(existing.settledAtMs))
      ? Number(existing.settledAtMs)
      : now,
    reference: incomingUtr,
    recordedBy: "razorpayx-payout",
    recordedByEmail: null,
    note: `Late bank UTR ${incomingUtr} for RazorpayX payout ${existing.razorpayPayoutId || existing.id}`,
    settledNetPaise: existing.amountPaise,
  };

  // WRITES. The payout keeps its one ledger credit; only its UTR is filled in.
  tx.set(
    payoutRef,
    {
      utr: incomingUtr,
      updatedAtMs: now,
      updatedAt: FieldValue.serverTimestamp(),
      ...(referenceConflict ? { referenceConflict, referenceConflictAtMs: now } : {}),
    },
    { merge: true }
  );
  // The claim commits with the UTR write: absent -> this branch-month claims
  // the bank reference (from the existing manual row when it is a duplicate);
  // owned here -> nothing to do; foreign -> never touched.
  if (!claim) {
    if (duplicateLedgerPayment && duplicateConflict) {
      const claimPayment = {
        ...duplicateLedgerPayment,
        paidAtMs:
          duplicateConflict.claimedPaidAtMs ??
          (Number.isFinite(Number(duplicateLedgerPayment.paidAtMs))
            ? Number(duplicateLedgerPayment.paidAtMs)
            : now),
      };
      const claimRecordedBy =
        duplicateLedgerPayment.recordedBy
          ? String(duplicateLedgerPayment.recordedBy)
          : `razorpayx-payout:${existing.id}`;
      tx.set(
        claimRef,
        claimRecordFor(
          claimPayment,
          {
            statementId: existing.statementId,
            branchId: existing.branchId,
            monthKey: existing.monthKey,
          },
          claimRecordedBy,
          referenceKey,
          {
            payoutId: existing.id,
            source: "razorpayx_payout_late_utr_duplicate_reference",
          }
        )
      );
    } else {
      tx.set(
        claimRef,
        claimRecordFor(
          latePayment,
          {
            statementId: existing.statementId,
            branchId: existing.branchId,
            monthKey: existing.monthKey,
          },
          `razorpayx-payout:${existing.id}`,
          referenceKey,
          { payoutId: existing.id, source: "razorpayx_payout_late_utr" }
        )
      );
    }
  }

  if (referenceConflict) {
    const existingMarkerRaw = ledgerData?.manualRecoveryRequired;
    const existingLedgerMarker: Partial<ManualRecoveryMarker> | null =
      existingMarkerRaw &&
      typeof existingMarkerRaw === "object" &&
      !Array.isArray(existingMarkerRaw)
        ? (existingMarkerRaw as Partial<ManualRecoveryMarker>)
        : null;
    const foreignSuffix = hasForeignClaim(referenceConflict)
      ? ` It is also claimed by ${referenceConflict.foreignClaimedBranchId} / ${referenceConflict.foreignClaimedMonthKey} (statement ${referenceConflict.foreignClaimedStatementId || "unknown"}).`
      : "";
    const note = sameBranchMonthConflict
      ? `Late bank UTR ${incomingUtr} for payout ${existing.id} is already recorded in the same branch-month ledger ${existing.branchId} / ${existing.monthKey} (statement ${referenceConflict.claimedStatementId || existing.statementId || "unknown"}).${foreignSuffix} The payout was already settled at the gateway; reconcile the duplicate ledger entry before paying further.`
      : `Late bank UTR ${incomingUtr} for payout ${existing.id} is already claimed by ${referenceConflict.claimedBranchId} / ${referenceConflict.claimedMonthKey} (statement ${referenceConflict.claimedStatementId || "unknown"}).${foreignSuffix} ${existing.branchId} / ${existing.monthKey} was already credited for this payout; reconcile before paying further.`;
    const marker = buildDuplicateReferenceMarker({
      existingLedgerMarker,
      existing,
      referenceConflict,
      now,
      outstandingPaise: nextOutstandingPaise,
      note,
    });
    tx.set(
      ledgerRef,
      {
        payoutBlocked: true,
        payoutBlockedReason: "duplicate_payment_reference",
        payoutBlockedAtMs: now,
        manualRecoveryRequired: marker,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    tx.set(
      firestore
        .collection("unmatched_payments")
        .doc(settlementReferenceConflictDocId(referenceKey, existing.id)),
      {
        eventId: null,
        event: "payout:late-utr",
        payoutRecordId: existing.id,
        razorpayPayoutId: existing.razorpayPayoutId ?? existing.id,
        branchId: existing.branchId,
        monthKey: existing.monthKey,
        statementId: existing.statementId,
        reference: incomingUtr,
        referenceKey,
        claimedBranchId: referenceConflict.claimedBranchId,
        claimedMonthKey: referenceConflict.claimedMonthKey,
        claimedStatementId: referenceConflict.claimedStatementId,
        claimedPaidAtMs: referenceConflict.claimedPaidAtMs,
        creditedAmountPaise: existing.amountPaise,
        receivedAt: FieldValue.serverTimestamp(),
        status: "needs_review",
        reason: "settlement_reference_conflict",
        ...referenceConflictForeignFields(referenceConflict),
      },
      { merge: true }
    );
  }

  return {
    record: {
      ...existing,
      utr: incomingUtr,
      updatedAtMs: now,
      ...(referenceConflict ? { referenceConflict } : {}),
    },
    referenceConflictDetected: !!referenceConflict,
  };
}

/**
 * Settles a payout record (`status -> "processed"`), credits `settlement_payments`
 * ledger (`settledNetPaise` + `payments[]`), updates the statement's
 * `outstandingPaise` / `paidStatus`, and releases `activePayoutId`.
 * Idempotent: re-settling an already-processed payout is a safe no-op.
 */
export async function settlePayoutRecord(params: {
  payoutRecordId: string;
  razorpayPayoutId: string | null;
  utr?: string | null;
  gatewayStatus?: string;
  source?: string;
  db?: any;
  now?: number;
}): Promise<PayoutRecord> {
  const firestore = params.db ?? defaultDb;
  const now = params.now ?? Date.now();
  const payoutRef = firestore.collection(SETTLEMENT_PAYMENTS).doc(params.payoutRecordId);

  const settledPayout = await (firestore as any).runTransaction(async (tx: any) => {
    const payoutSnap = await tx.get(payoutRef);
    if (!payoutSnap?.exists) {
      throw new PayoutError("PAYOUT_NOT_FOUND", `Payout ${params.payoutRecordId} not found`, 404);
    }
    const existing = payoutSnap.data() as PayoutRecord;
    const incomingUtr =
      typeof params.utr === "string" && params.utr.trim() ? params.utr.trim() : null;
    if (existing.status === "processed" || existing.status === "reversed") {
      const storedUtr =
        typeof existing.utr === "string" && existing.utr.trim()
          ? existing.utr.trim()
          : null;
      // A terminal record is normally a replay no-op. It is NOT one when a
      // later event finally carries the bank UTR the settling event lacked:
      // that UTR was never claimed, so a manual entry could count the same
      // bank transfer again on another branch-month.
      if (incomingUtr && !storedUtr) {
        return await recordLateUtrInTx({
          tx,
          firestore,
          payoutRef,
          existing,
          incomingUtr,
          now,
        });
      }
      return { record: existing, referenceConflictDetected: false };
    }
    // A late `processed` for a payout we already failed must not credit the
    // ledger: the failure was a proven terminal gateway state. The only failure
    // that may still settle is our own stale-claim release (no gateway payout
    // existed at release time), where a late success means the money DID move.
    if (existing.status === "failed") {
      const releasedClaim = String(existing.failureReason || "").startsWith(
        "PAYOUT_STALE_CLAIM_NO_GATEWAY_PAYOUT"
      );
      if (!releasedClaim) {
        return { record: existing, referenceConflictDetected: false };
      }
    }

    const branchMonthKey = `${existing.branchId}_${existing.monthKey}`;
    const ledgerRef = firestore.collection(SETTLEMENT_PAYMENTS).doc(branchMonthKey);
    const stmtRef = firestore.collection(SETTLEMENT_STATEMENTS).doc(existing.statementId);
    const [ledgerSnap, stmtSnap] = await Promise.all([tx.get(ledgerRef), tx.get(stmtRef)]);
    // If this payout's statement was superseded after the claim, the current
    // statement must move with the ledger too — otherwise its stored
    // outstandingPaise keeps the pre-settle value and misstates the balance.
    const currentStmt = await readCurrentStatementInTx({
      firestore,
      tx,
      branchMonthKey,
      recordStatementId: existing.statementId,
    });

    const ledgerData = (ledgerSnap?.exists ? ledgerSnap.data() : null) as any;
    const ledgerNet = Number(ledgerData?.settledNetPaise) || 0;
    const ledgerPayments: SettlementPaymentRecord[] = Array.isArray(ledgerData?.payments)
      ? ledgerData.payments
      : [];

    // LATE SETTLE OF A MANUALLY RELEASED STALE CLAIM. The release freed
    // activePayoutId so a RETRY could be claimed and paid. If that retry has
    // already settled (or is active), crediting this old record on top pays the
    // branch twice. Block instead of crediting; the webhook retries and offers
    // remain visible.
    if (
      existing.status === "failed" &&
      String(existing.failureReason || "").startsWith(
        "PAYOUT_STALE_CLAIM_NO_GATEWAY_PAYOUT"
      )
    ) {
      const stmtData = stmtSnap?.exists ? stmtSnap.data() : null;
      const stmtNet = Number((stmtData as any)?.netPayablePaise) || 0;
      const activeOther =
        !!ledgerData?.activePayoutId && ledgerData.activePayoutId !== existing.id;
      const wouldExceed = stmtNet > 0 && ledgerNet + existing.amountPaise > stmtNet;
      // `lastSettledPayoutId` is NOT a conflict signal: it is set by every
      // settlement, including a PARTIAL paid BEFORE this claim. Blocking on it
      // refused a legitimate late settle and then left the residual payable —
      // the scheduler could pay it again. The only safe blocks are a retry
      // currently in flight or a credit that would exceed the statement.
      if (activeOther || wouldExceed) {
        const reason = activeOther ? "retry_in_flight" : "would_exceed_statement";
        // Do NOT throw without a trace: park the money and the branch-month so
        // no later attempt can pay the same residual again. The webhook answers
        // 200 with the failed record; ops sees the marker.
        tx.set(
          payoutRef,
          {
            lateSettleBlockedAtMs: now,
            lateSettleReason: reason,
            manualRecoveryRequired: {
              reason: "late_settle_conflict",
              payoutId: existing.id,
              amountPaise: existing.amountPaise,
              statementId: existing.statementId,
              detectedAtMs: now,
            },
            updatedAtMs: now,
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
        tx.set(
          ledgerRef,
          {
            payoutBlocked: true,
            payoutBlockedReason: reason,
            payoutBlockedAtMs: now,
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
        return {
          record: {
            ...existing,
            lateSettleBlockedAtMs: now,
            lateSettleReason: reason,
          } as PayoutRecord,
          referenceConflictDetected: false,
        };
      }
    }

    const resolvedGatewayId = params.razorpayPayoutId ?? existing.razorpayPayoutId ?? existing.id;
    const utr = typeof params.utr === "string" && params.utr.trim() ? params.utr.trim() : null;
    const reference = utr || resolvedGatewayId;
    // W33-R5-F1: the estate-wide claim for this bank reference, read in the
    // SAME transaction as the ledger credit it protects (all reads precede
    // every write below). A payout moves real money, so a foreign claim never
    // blocks the settle and is NEVER overwritten: the claim records whose
    // branch-month the bank transfer belongs to, and moving it would silently
    // steal that owner's payment. It is surfaced as a durable conflict for
    // manual reconciliation instead.
    const referenceKey = normalisePaymentReference(reference);
    const claimRef = firestore
      .collection(SETTLEMENT_PAYMENT_REFERENCES)
      .doc(settlementReferenceClaimId(referenceKey));
    const claimSnap = await tx.get(claimRef);
    const claim = claimSnap?.exists ? (claimSnap.data() as any) : null;
    const claimOwnedHere = claimNamesBranchMonth(claim, existing.branchId, existing.monthKey);
    const foreignReferenceConflict: PayoutReferenceConflict | null =
      claim && !claimOwnedHere
        ? {
            referenceKey,
            reference,
            claimedBranchId: String(claim.branchId || ""),
            claimedMonthKey: String(claim.monthKey || ""),
            claimedStatementId: String(claim.statementId || ""),
            claimedPaidAtMs: Number.isFinite(Number(claim.paidAtMs))
              ? Number(claim.paidAtMs)
              : null,
            detectedAtMs: now,
          }
        : null;

    // R5-P3-1: a released-stale-claim late settle can carry a UTR that was
    // ALREADY recorded manually in THIS branch-month ledger. The estate-wide
    // claim is owned here (or absent), so the check above sees no conflict,
    // yet crediting the payout would count the same bank transfer twice. Any
    // existing ledger row whose normalised reference equals this settle's
    // reference is a duplicate: never credit it again, still persist the
    // payout as processed (terminal + UTR durable), and hold the branch-month
    // for manual reconciliation with a deterministic conflict row.
    const duplicateLedgerPayment =
      referenceKey.length > 0
        ? ledgerPayments.find(
            (p) => normalisePaymentReference(p.reference) === referenceKey
          ) || null
        : null;
    const duplicateConflict: PayoutReferenceConflict | null = duplicateLedgerPayment
      ? {
          referenceKey,
          reference,
          claimedBranchId: existing.branchId,
          claimedMonthKey: existing.monthKey,
          claimedStatementId: existing.statementId,
          claimedPaidAtMs:
            typeof duplicateLedgerPayment.paidAtMs === "number" &&
            Number.isFinite(duplicateLedgerPayment.paidAtMs)
              ? duplicateLedgerPayment.paidAtMs
              : null,
          detectedAtMs: now,
          ...(foreignReferenceConflict
            ? {
                foreignClaimedBranchId: foreignReferenceConflict.claimedBranchId,
                foreignClaimedMonthKey: foreignReferenceConflict.claimedMonthKey,
                foreignClaimedStatementId: foreignReferenceConflict.claimedStatementId,
                foreignClaimedPaidAtMs: foreignReferenceConflict.claimedPaidAtMs,
              }
            : {}),
        }
      : null;
    // Same-ledger duplicate takes precedence: it is the conflict that forbids
    // the credit. A foreign-claim-only conflict keeps its existing behaviour
    // (credit stands, hold written). When BOTH exist, the foreign owner is
    // carried on the local duplicate's `foreignClaimed*` fields (R5-P3).
    const referenceConflict = duplicateConflict ?? foreignReferenceConflict;
    const skipCredit = !!duplicateConflict;
    const sameBranchMonthConflict =
      !!referenceConflict &&
      referenceConflict.claimedBranchId === existing.branchId &&
      referenceConflict.claimedMonthKey === existing.monthKey;

    const paymentEntry: SettlementPaymentRecord = {
      paidAtMs: now,
      reference,
      recordedBy: "razorpayx-payout",
      recordedByEmail: null,
      note: `RazorpayX payout ${resolvedGatewayId}${utr ? ` (UTR ${utr})` : ""}`,
      settledNetPaise: existing.amountPaise,
    };

    const nextLedgerNet = skipCredit ? ledgerNet : ledgerNet + existing.amountPaise;
    const nextLedgerPayments = skipCredit ? ledgerPayments : [...ledgerPayments, paymentEntry];
    // Outstanding after this credit, for the manual-recovery marker. The
    // payout's own statement is authoritative; a superseded one still names
    // the branch-month, so its current version is the fallback.
    const markerStatement: SettlementStatement | undefined = stmtSnap?.exists
      ? (stmtSnap.data() as SettlementStatement)
      : ((currentStmt?.data as SettlementStatement | undefined) ?? undefined);
    const nextOutstandingPaise = markerStatement
      ? Number(markerStatement.netPayablePaise) - nextLedgerNet
      : 0;
    const existingLedgerMarker =
      ledgerData?.manualRecoveryRequired &&
      typeof ledgerData.manualRecoveryRequired === "object" &&
      !Array.isArray(ledgerData.manualRecoveryRequired)
        ? (ledgerData.manualRecoveryRequired as Partial<ManualRecoveryMarker>)
        : null;

    const updatedPayout: PayoutRecord = {
      ...existing,
      status: "processed",
      razorpayPayoutId: resolvedGatewayId,
      utr,
      gatewayStatus: params.gatewayStatus || "processed",
      failureReason: null,
      settledAtMs: now,
      updatedAtMs: now,
      // W36-F36-F1: durable evidence of whether this settle credited the
      // ledger, so a later reversal never subtracts a skipped duplicate credit.
      ledgerCreditApplied: !skipCredit,
      creditSkippedReason: skipCredit ? "duplicate_payment_reference" : null,
      ...(referenceConflict ? { referenceConflict } : {}),
    };

    tx.set(
      payoutRef,
      {
        status: "processed",
        razorpayPayoutId: resolvedGatewayId,
        utr,
        gatewayStatus: updatedPayout.gatewayStatus,
        failureReason: null,
        settledAtMs: now,
        updatedAtMs: now,
        updatedAt: FieldValue.serverTimestamp(),
        ledgerCreditApplied: !skipCredit,
        creditSkippedReason: skipCredit ? "duplicate_payment_reference" : null,
        // Durable on the payout record too: a later reader of this payout can
        // see the reference was double-claimed without walking the ledger.
        ...(referenceConflict
          ? { referenceConflict, referenceConflictAtMs: now }
          : {}),
      },
      { merge: true }
    );

    tx.set(
      ledgerRef,
      {
        branchId: existing.branchId,
        monthKey: existing.monthKey,
        // A same-ledger duplicate never touches the credit: settledNetPaise
        // and payments keep their existing values (keys omitted on merge).
        ...(skipCredit
          ? {}
          : { settledNetPaise: nextLedgerNet, payments: nextLedgerPayments }),
        ...(ledgerData?.activePayoutId === existing.id
          ? { activePayoutId: null, activePayoutStatus: "processed" }
          : {}),
        lastSettledPayoutId: existing.id,
        // W33-R5-F1: the same UTR credited a second branch-month. The money
        // moved, so the credit stands, but every further payout AND manual
        // mark-paid for this branch-month is held until a human reconciles.
        // R5-P3-1: in the same-ledger duplicate case the credit was skipped
        // for the same hold/marker/conflict-row shape.
        ...(referenceConflict
          ? {
              payoutBlocked: true,
              payoutBlockedReason: "duplicate_payment_reference",
              payoutBlockedAtMs: now,
              manualRecoveryRequired: buildDuplicateReferenceMarker({
                existingLedgerMarker,
                existing,
                referenceConflict,
                now,
                outstandingPaise: nextOutstandingPaise,
                note: (() => {
                  const foreignSuffix = hasForeignClaim(referenceConflict)
                    ? ` The bank reference is also claimed by ${referenceConflict.foreignClaimedBranchId} / ${referenceConflict.foreignClaimedMonthKey} (statement ${referenceConflict.foreignClaimedStatementId || "unknown"}).`
                    : "";
                  return sameBranchMonthConflict
                    ? `Bank reference ${reference} is already recorded in ${existing.branchId} / ${existing.monthKey} (statement ${referenceConflict.claimedStatementId || existing.statementId || "unknown"}).${foreignSuffix} This payout was NOT credited again; reconcile the duplicate ledger entry before paying further.`
                    : `Bank reference ${reference} is already claimed by ${referenceConflict.claimedBranchId} / ${referenceConflict.claimedMonthKey} (statement ${referenceConflict.claimedStatementId || "unknown"}). This payout credited ${existing.branchId} / ${existing.monthKey} for the same transfer; reconcile before paying further.`;
                })(),
              }),
            }
          : {}),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    // The claim commits WITH the ledger credit: absent -> this branch-month
    // claims the reference; owned here -> nothing to do; owned elsewhere ->
    // never touched (the conflict marker above names the owner).
    // In the same-ledger duplicate case the reference already belongs here via
    // the existing ledger row: when no claim exists yet, create it from THAT
    // row (its date/amount/recorder, not this uncredited payout entry) so a
    // legacy manual payment becomes estate-wide protected without misstating
    // what the payout credited. An existing claim owned here stays untouched.
    if (!claim) {
      const claimPayment =
        skipCredit && duplicateLedgerPayment
          ? {
              ...duplicateLedgerPayment,
              paidAtMs: duplicateConflict?.claimedPaidAtMs ?? now,
            }
          : paymentEntry;
      const claimRecordedBy =
        skipCredit && duplicateLedgerPayment && duplicateLedgerPayment.recordedBy
          ? String(duplicateLedgerPayment.recordedBy)
          : `razorpayx-payout:${existing.id}`;
      tx.set(
        claimRef,
        claimRecordFor(
          claimPayment,
          {
            statementId: existing.statementId,
            branchId: existing.branchId,
            monthKey: existing.monthKey,
          },
          claimRecordedBy,
          referenceKey,
          {
            payoutId: existing.id,
            source: skipCredit
              ? "razorpayx_payout_duplicate_reference"
              : "razorpayx_payout",
          }
        )
      );
    }

    if (referenceConflict) {
      // Deterministic id: a retried settle can never mint a second conflict
      // row, and the merge keeps the first detection's fields.
      const conflictDocId = settlementReferenceConflictDocId(referenceKey, existing.id);
      tx.set(
        firestore.collection("unmatched_payments").doc(conflictDocId),
        {
          eventId: null,
          event: "payout:settle",
          payoutRecordId: existing.id,
          razorpayPayoutId: resolvedGatewayId,
          branchId: existing.branchId,
          monthKey: existing.monthKey,
          statementId: existing.statementId,
          reference,
          referenceKey,
          claimedBranchId: referenceConflict.claimedBranchId,
          claimedMonthKey: referenceConflict.claimedMonthKey,
          claimedStatementId: referenceConflict.claimedStatementId,
          claimedPaidAtMs: referenceConflict.claimedPaidAtMs,
          creditedAmountPaise: existing.amountPaise,
          receivedAt: FieldValue.serverTimestamp(),
          status: "needs_review",
          reason: "settlement_reference_conflict",
          ...referenceConflictForeignFields(referenceConflict),
        },
        { merge: true }
      );
    }

    // A same-ledger duplicate never touches the statement's payment history,
    // outstandingPaise or paidStatus: the manual row already moved the balance.
    if (!skipCredit && stmtSnap?.exists) {
      const stmt = stmtSnap.data() as SettlementStatement;
      const stmtPayments = Array.isArray(stmt.payments) ? [...stmt.payments] : [];
      const nextOutstanding = stmt.netPayablePaise - nextLedgerNet;
      const nextPaidStatus = nextOutstanding === 0 ? "paid" : "unpaid";
      const firstPaidAtMs = stmt.paidAtMs ?? nextLedgerPayments[0]?.paidAtMs ?? now;
      const firstReference = stmt.paymentReference ?? nextLedgerPayments[0]?.reference ?? reference;
      tx.set(
        stmtRef,
        {
          paidStatus: nextPaidStatus,
          paidAtMs: firstPaidAtMs,
          paymentReference: firstReference,
          payments: [...stmtPayments, paymentEntry],
          outstandingPaise: nextOutstanding,
          paidUpdatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    }

    if (!skipCredit && currentStmt) {
      const curStmt = currentStmt.data as SettlementStatement;
      const curPayments = Array.isArray(curStmt.payments) ? [...curStmt.payments] : [];
      const curOutstanding = curStmt.netPayablePaise - nextLedgerNet;
      tx.set(
        currentStmt.ref,
        {
          paidStatus: curOutstanding === 0 ? "paid" : "unpaid",
          paidAtMs: curStmt.paidAtMs ?? nextLedgerPayments[0]?.paidAtMs ?? now,
          paymentReference:
            curStmt.paymentReference ?? nextLedgerPayments[0]?.reference ?? reference,
          payments: [...curPayments, paymentEntry],
          outstandingPaise: curOutstanding,
          paidUpdatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    }

    return { record: updatedPayout, referenceConflictDetected: !!referenceConflict };
  });

  // HIGH alert AFTER the commit: the ledger conflict row and markers are
  // already durable even if the alert transport fails, and a transaction retry
  // can never page twice (deterministic snapshot id). Only a settle that
  // actually detected the conflict alerts: a replay returns early inside the
  // transaction and never reaches this branch.
  if (settledPayout.referenceConflictDetected && settledPayout.record.referenceConflict) {
    const conflict = settledPayout.record.referenceConflict;
    const sameBranchMonth =
      conflict.claimedBranchId === settledPayout.record.branchId &&
      conflict.claimedMonthKey === settledPayout.record.monthKey;
    const foreignOwner = hasForeignClaim(conflict)
      ? `${conflict.foreignClaimedBranchId} / ${conflict.foreignClaimedMonthKey} (statement ${conflict.foreignClaimedStatementId || "unknown"})`
      : "";
    const conflictMessage = sameBranchMonth
      ? hasForeignClaim(conflict)
        ? `Settlement reference conflict: RazorpayX payout ${settledPayout.record.id} for ${settledPayout.record.branchId} ${settledPayout.record.monthKey} used bank reference ${conflict.reference}, already recorded in the same branch-month ledger (statement ${conflict.claimedStatementId || "unknown"}) AND also claimed by ${foreignOwner}. The payout was NOT credited again; payouts for this branch-month are blocked until both owners are reconciled.`
        : `Settlement reference conflict: RazorpayX payout ${settledPayout.record.id} for ${settledPayout.record.branchId} ${settledPayout.record.monthKey} used bank reference ${conflict.reference}, already recorded in the same branch-month ledger (statement ${conflict.claimedStatementId || "unknown"}). The payout was NOT credited again; payouts for this branch-month are blocked until reconciled.`
      : `Settlement reference conflict: RazorpayX payout ${settledPayout.record.id} for ${settledPayout.record.branchId} ${settledPayout.record.monthKey} used bank reference ${conflict.reference}, already claimed by ${conflict.claimedBranchId} / ${conflict.claimedMonthKey}. Two branch-months count the same transfer; payouts for this branch-month are blocked until reconciled.`;
    await captureOpsFailure({
      snapshotId: opsFailureSnapshotId(
        "settlement_reference_conflict",
        `${conflict.referenceKey}_${settledPayout.record.id}`
      ),
      message: conflictMessage,
      context: {
        payoutId: settledPayout.record.id,
        branchId: settledPayout.record.branchId,
        monthKey: settledPayout.record.monthKey,
        referenceKey: conflict.referenceKey,
        claimedBranchId: conflict.claimedBranchId,
        claimedMonthKey: conflict.claimedMonthKey,
        claimedStatementId: conflict.claimedStatementId,
        claimedPaidAtMs: conflict.claimedPaidAtMs,
        sameBranchMonth,
        ...referenceConflictForeignFields(conflict),
      },
      severity: "high",
    });
  }
  return settledPayout.record;
}

/**
 * Marks a payout record as `failed` and releases `activePayoutId` so a new
 * payout attempt can be initiated. Never downgrades `processed` or `reversed`.
 */
export async function failPayoutRecord(params: {
  payoutRecordId: string;
  razorpayPayoutId?: string | null;
  gatewayStatus?: string;
  failureReason: string;
  db?: any;
  now?: number;
  /** Manual release: refuse when a gateway id appeared after the caller's check. */
  requireNoGatewayPayout?: boolean;
  /** Manual release: refuse unless the record is still in one of these states. */
  expectedStatusIn?: string[];
}): Promise<PayoutRecord> {
  const firestore = params.db ?? defaultDb;
  const now = params.now ?? Date.now();
  const payoutRef = firestore.collection(SETTLEMENT_PAYMENTS).doc(params.payoutRecordId);

  return await (firestore as any).runTransaction(async (tx: any) => {
    const payoutSnap = await tx.get(payoutRef);
    if (!payoutSnap?.exists) {
      throw new PayoutError("PAYOUT_NOT_FOUND", `Payout ${params.payoutRecordId} not found`, 404);
    }
    const existing = payoutSnap.data() as PayoutRecord;
    // COMPARE-AND-SET for the manual release: a probe/webhook may have moved
    // this record to `processing` with a real gateway id AFTER the caller's
    // read. Failing it here would clear the lock and let a retry be paid while
    // the first payout is live.
    if (
      params.requireNoGatewayPayout &&
      (existing.razorpayPayoutId ||
        (params.expectedStatusIn &&
          !params.expectedStatusIn.includes(existing.status)))
    ) {
      throw new PayoutError(
        "PAYOUT_RELEASE_RECHECK",
        `Payout ${params.payoutRecordId} changed since the release check (status ${existing.status}) — refresh before releasing`,
        409,
        { payoutId: params.payoutRecordId, payoutStatus: existing.status }
      );
    }
    if (existing.status === "processed" || existing.status === "reversed" || existing.status === "failed") {
      return existing;
    }

    const ledgerRef = firestore
      .collection(SETTLEMENT_PAYMENTS)
      .doc(`${existing.branchId}_${existing.monthKey}`);
    const ledgerSnap = await tx.get(ledgerRef);
    const ledgerData = (ledgerSnap?.exists ? ledgerSnap.data() : null) as any;

    const resolvedGatewayId = params.razorpayPayoutId ?? existing.razorpayPayoutId ?? null;
    const updated: PayoutRecord = {
      ...existing,
      status: "failed",
      razorpayPayoutId: resolvedGatewayId,
      gatewayStatus: params.gatewayStatus || "failed",
      failureReason: params.failureReason.slice(0, 400),
      failedAtMs: now,
      updatedAtMs: now,
    };

    tx.set(
      payoutRef,
      {
        status: "failed",
        razorpayPayoutId: resolvedGatewayId,
        gatewayStatus: updated.gatewayStatus,
        failureReason: updated.failureReason,
        failedAtMs: now,
        updatedAtMs: now,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    if (!ledgerData || ledgerData.activePayoutId === existing.id) {
      tx.set(
        ledgerRef,
        {
          activePayoutId: null,
          activePayoutStatus: "failed",
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    }
    return updated;
  });
}

/**
 * Handles `payout.reversed`: marks the payout record `reversed`, reverses any
 * ledger credit if the payout had previously settled as `processed`, and
 * restores the statement's `outstandingPaise` so the branch can be paid again.
 */
export async function reversePayoutRecord(params: {
  payoutRecordId: string;
  razorpayPayoutId?: string | null;
  failureReason?: string;
  db?: any;
  now?: number;
}): Promise<PayoutRecord> {
  const firestore = params.db ?? defaultDb;
  const now = params.now ?? Date.now();
  const payoutRef = firestore.collection(SETTLEMENT_PAYMENTS).doc(params.payoutRecordId);

  type UncreditedReversalContext = {
    referenceKey: string;
    conflictDocId: string;
    claimedBranchId: string;
    claimedMonthKey: string;
    claimedStatementId: string;
    claimedPaidAtMs: number | null;
    foreignClaimedBranchId?: string;
    foreignClaimedMonthKey?: string;
    foreignClaimedStatementId?: string;
    foreignClaimedPaidAtMs?: number | null;
  };
  type ReversePayoutOutcome = {
    record: PayoutRecord;
    wasSettled: boolean;
    reversedUncredited: boolean;
    uncreditedReversal?: UncreditedReversalContext;
  };

  const reversed = await (firestore as any).runTransaction(
    async (tx: any): Promise<ReversePayoutOutcome> => {
      const payoutSnap = await tx.get(payoutRef);
      if (!payoutSnap?.exists) {
        throw new PayoutError("PAYOUT_NOT_FOUND", `Payout ${params.payoutRecordId} not found`, 404);
      }
      const existing = payoutSnap.data() as PayoutRecord;
      if (existing.status === "reversed") {
        return { record: existing, wasSettled: false, reversedUncredited: false };
      }

      const branchMonthKey = `${existing.branchId}_${existing.monthKey}`;
      const ledgerRef = firestore.collection(SETTLEMENT_PAYMENTS).doc(branchMonthKey);
      const stmtRef = firestore.collection(SETTLEMENT_STATEMENTS).doc(existing.statementId);
      const [ledgerSnap, stmtSnap] = await Promise.all([tx.get(ledgerRef), tx.get(stmtRef)]);
      const ledgerData = (ledgerSnap?.exists ? ledgerSnap.data() : null) as any;
      // Keep the CURRENT statement in step with the ledger when this payout's
      // statement was superseded: without this its stored outstandingPaise
      // stays at the pre-reversal value (e.g. 0 after a full settle), which
      // blocks re-payout of the restored residual as "nothing outstanding".
      const currentStmt = await readCurrentStatementInTx({
        firestore,
        tx,
        branchMonthKey,
        recordStatementId: existing.statementId,
      });

      const resolvedGatewayId = params.razorpayPayoutId ?? existing.razorpayPayoutId ?? existing.id;
      const reason = (params.failureReason || "RazorpayX payout reversed").slice(0, 400);
      const existingConflict = existing.referenceConflict ?? null;
      const sameBranchLegacyConflict =
        !!existingConflict &&
        existingConflict.claimedBranchId === existing.branchId &&
        existingConflict.claimedMonthKey === existing.monthKey;
      // R5-P1: a duplicate-reference settle persisted the payout as processed
      // WITHOUT crediting the ledger. Reversing that payout must never subtract
      // a credit that was never made. Legacy records (missing the flag) with a
      // same-branch conflict fail closed into the uncredited path.
      const isProcessed = existing.status === "processed";
      const creditWasSkipped =
        isProcessed &&
        (existing.ledgerCreditApplied === false ||
          existing.creditSkippedReason === "duplicate_payment_reference" ||
          (typeof existing.ledgerCreditApplied !== "boolean" && sameBranchLegacyConflict));
      const wasSettled = isProcessed && !creditWasSkipped;
      const reversedUncredited = isProcessed && creditWasSkipped;

      const updated: PayoutRecord = {
        ...existing,
        status: "reversed",
        razorpayPayoutId: resolvedGatewayId,
        gatewayStatus: "reversed",
        failureReason: reason,
        reversedAtMs: now,
        updatedAtMs: now,
      };

      if (reversedUncredited) {
        // ALL remaining reads BEFORE any write: the deterministic conflict row
        // is annotated (and restored to needs_review) with the reversal.
        const existingMarkerRaw = ledgerData?.manualRecoveryRequired;
        const existingMarker: Partial<ManualRecoveryMarker> | null =
          existingMarkerRaw &&
          typeof existingMarkerRaw === "object" &&
          !Array.isArray(existingMarkerRaw)
            ? (existingMarkerRaw as Partial<ManualRecoveryMarker>)
            : null;
        const rawReferenceKey =
          existingConflict?.referenceKey ||
          existingMarker?.referenceKey ||
          normalisePaymentReference(existing.utr || resolvedGatewayId || existing.id);
        const referenceKey =
          normalisePaymentReference(rawReferenceKey) || normalisePaymentReference(existing.id);
        const referenceDisplay =
          existingConflict?.reference ||
          existingMarker?.reference ||
          existing.utr ||
          resolvedGatewayId ||
          existing.id;
        const claimedBranchId =
          existingConflict?.claimedBranchId ||
          existingMarker?.claimedBranchId ||
          existing.branchId;
        const claimedMonthKey =
          existingConflict?.claimedMonthKey ||
          existingMarker?.claimedMonthKey ||
          existing.monthKey;
        const claimedStatementId = existingConflict?.claimedStatementId || existing.statementId;
        const claimedPaidAtMs = existingConflict ? existingConflict.claimedPaidAtMs : null;
        const foreignFields = hasForeignClaim(existingConflict)
          ? referenceConflictForeignFields(existingConflict)
          : existingMarker?.foreignClaimedBranchId
            ? {
                foreignClaimedBranchId: existingMarker.foreignClaimedBranchId,
                foreignClaimedMonthKey: existingMarker.foreignClaimedMonthKey ?? "",
                foreignClaimedStatementId: existingMarker.foreignClaimedStatementId ?? "",
                foreignClaimedPaidAtMs: existingMarker.foreignClaimedPaidAtMs ?? null,
              }
            : {};
        const conflictDocId = settlementReferenceConflictDocId(referenceKey, existing.id);
        const conflictRef = firestore.collection("unmatched_payments").doc(conflictDocId);
        const conflictSnap = await tx.get(conflictRef);
        const existingConflictRow = conflictSnap?.exists ? conflictSnap.data() : null;

        const ledgerNet = Number(ledgerData?.settledNetPaise) || 0;
        const markerStatement: SettlementStatement | undefined = stmtSnap?.exists
          ? (stmtSnap.data() as SettlementStatement)
          : ((currentStmt?.data as SettlementStatement | undefined) ?? undefined);
        const outstandingPaise = markerStatement
          ? Number(markerStatement.netPayablePaise) - ledgerNet
          : (existingMarker?.outstandingPaise ?? 0);
        const prior = existingMarker || {};
        const previousReason =
          prior.previousReason ??
          (prior.reason && prior.reason !== "duplicate_payment_reference"
            ? String(prior.reason)
            : undefined);
        const previousMarker = previousRecoveryMarkerSnapshot(
          prior as Partial<ManualRecoveryMarker>
        );
        const foreignNote = hasForeignClaim(existingConflict)
          ? ` The same reference is also claimed by ${existingConflict?.foreignClaimedBranchId} / ${existingConflict?.foreignClaimedMonthKey} (statement ${existingConflict?.foreignClaimedStatementId || "unknown"}).`
          : "";
        const marker: ManualRecoveryMarker = {
          ...prior,
          statementId: existing.statementId,
          branchId: existing.branchId,
          monthKey: existing.monthKey,
          outstandingPaise,
          amountOwedByBranchPaise: prior.amountOwedByBranchPaise ?? 0,
          surfacedAtMs: now,
          reason: "duplicate_payment_reference",
          payoutId: existing.id,
          detectedAtMs: now,
          conflictingAmountPaise: existing.amountPaise,
          claimedBranchId,
          claimedMonthKey,
          referenceKey,
          reference: referenceDisplay,
          ...(previousReason ? { previousReason } : {}),
          ...(previousMarker ? { previousMarker } : {}),
          ...foreignFields,
          note: `RazorpayX payout ${existing.id} was reversed after a duplicate-reference settle; no ledger credit was applied or reversed, and statement balances are unchanged. Manual recovery hold remains for bank reference ${referenceDisplay}${
            claimedBranchId === existing.branchId && claimedMonthKey === existing.monthKey
              ? ` (already recorded in ${existing.branchId} / ${existing.monthKey})`
              : ` (claimed by ${claimedBranchId} / ${claimedMonthKey})`
          }.${foreignNote} Reconcile before paying further.`,
        };

        const uncreditedUpdated: PayoutRecord = {
          ...updated,
          ledgerCreditApplied: false,
          creditSkippedReason:
            existing.creditSkippedReason || "duplicate_payment_reference",
          reversedWithoutLedgerCredit: true,
          ...(existingConflict ? { referenceConflict: existingConflict } : {}),
        };

        const reversalConflictPayload: Record<string, any> = {
          status: "needs_review",
          payoutReversed: true,
          payoutReversedAtMs: now,
          payoutRecordId: existing.id,
          referenceKey,
          ...foreignFields,
          ...(existingConflictRow
            ? {}
            : {
                eventId: null,
                event: "payout:reversed_uncredited",
                razorpayPayoutId: resolvedGatewayId,
                branchId: existing.branchId,
                monthKey: existing.monthKey,
                statementId: existing.statementId,
                reference: referenceDisplay,
                claimedBranchId,
                claimedMonthKey,
                claimedStatementId,
                claimedPaidAtMs,
                creditedAmountPaise: existing.amountPaise,
                receivedAt: FieldValue.serverTimestamp(),
                reason: "settlement_reference_conflict",
              }),
        };

        // WRITES. No ledger credit/statement mutation: only the reversal
        // markers, the hold (preserving any existing recovery debt/reason)
        // and the annotated conflict row.
        tx.set(
          payoutRef,
          {
            status: "reversed",
            razorpayPayoutId: resolvedGatewayId,
            gatewayStatus: "reversed",
            failureReason: reason,
            reversedAtMs: now,
            updatedAtMs: now,
            updatedAt: FieldValue.serverTimestamp(),
            ledgerCreditApplied: false,
            creditSkippedReason: uncreditedUpdated.creditSkippedReason,
            reversedWithoutLedgerCredit: true,
            ...(existingConflict ? { referenceConflict: existingConflict } : {}),
          },
          { merge: true }
        );
        tx.set(
          ledgerRef,
          {
            payoutBlocked: true,
            payoutBlockedReason: "duplicate_payment_reference",
            payoutBlockedAtMs:
              typeof ledgerData?.payoutBlockedAtMs === "number" &&
              Number.isFinite(ledgerData.payoutBlockedAtMs)
                ? ledgerData.payoutBlockedAtMs
                : now,
            manualRecoveryRequired: marker,
            ...activePayoutReversalFields(ledgerData, existing.id),
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
        tx.set(conflictRef, reversalConflictPayload, { merge: true });

        return {
          record: uncreditedUpdated,
          wasSettled: false,
          reversedUncredited: true,
          uncreditedReversal: {
            referenceKey,
            conflictDocId,
            claimedBranchId,
            claimedMonthKey,
            claimedStatementId,
            claimedPaidAtMs,
            ...foreignFields,
          },
        };
      }

      tx.set(
        payoutRef,
        {
          status: "reversed",
          razorpayPayoutId: resolvedGatewayId,
          gatewayStatus: "reversed",
          failureReason: reason,
          reversedAtMs: now,
          updatedAtMs: now,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );

      if (wasSettled) {
        const ledgerNet = Number(ledgerData?.settledNetPaise) || 0;
        const ledgerPayments: SettlementPaymentRecord[] = Array.isArray(ledgerData?.payments)
          ? ledgerData.payments
          : [];
        const reversalEntry: SettlementPaymentRecord = {
          paidAtMs: now,
          reference: `REV:${resolvedGatewayId}`,
          recordedBy: "razorpayx-payout-reversal",
          recordedByEmail: null,
          note: `Reversal of RazorpayX payout ${resolvedGatewayId}: ${reason}`,
          settledNetPaise: -existing.amountPaise,
        };
        const nextLedgerNet = ledgerNet - existing.amountPaise;
        const nextLedgerPayments = [...ledgerPayments, reversalEntry];

        tx.set(
          ledgerRef,
          {
            settledNetPaise: nextLedgerNet,
            payments: nextLedgerPayments,
            ...activePayoutReversalFields(ledgerData, existing.id),
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );

        if (stmtSnap?.exists) {
          const stmt = stmtSnap.data() as SettlementStatement;
          const stmtPayments = Array.isArray(stmt.payments) ? [...stmt.payments] : [];
          const nextOutstanding = stmt.netPayablePaise - nextLedgerNet;
          tx.set(
            stmtRef,
            {
              paidStatus: nextOutstanding === 0 ? "paid" : "unpaid",
              payments: [...stmtPayments, reversalEntry],
              outstandingPaise: nextOutstanding,
              paidUpdatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
        }

        if (currentStmt) {
          const curStmt = currentStmt.data as SettlementStatement;
          const curPayments = Array.isArray(curStmt.payments) ? [...curStmt.payments] : [];
          const curOutstanding = curStmt.netPayablePaise - nextLedgerNet;
          tx.set(
            currentStmt.ref,
            {
              paidStatus: curOutstanding === 0 ? "paid" : "unpaid",
              payments: [...curPayments, reversalEntry],
              outstandingPaise: curOutstanding,
              paidUpdatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
        }
      } else if (!ledgerData || ledgerData.activePayoutId === existing.id) {
        tx.set(
          ledgerRef,
          {
            activePayoutId: null,
            activePayoutStatus: "reversed",
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      }

      return { record: updated, wasSettled, reversedUncredited: false };
    }
  );

  if (reversed.reversedUncredited) {
    // Exactly ONE deterministic HIGH alert on the first transition to reversed;
    // a replay returns early inside the transaction with no flags.
    const detail = reversed.uncreditedReversal;
    await captureOpsFailure({
      snapshotId: opsFailureSnapshotId(
        "settlement_reversal_of_uncredited_payout",
        reversed.record.id
      ),
      message: `RazorpayX payout ${reversed.record.id} (${reversed.record.razorpayPayoutId || "unknown"}) was reversed after a duplicate-reference settle for ${reversed.record.branchId} ${reversed.record.monthKey}; no ledger credit existed to reverse and statement balances are unchanged. The manual recovery hold remains for bank reference ${detail?.referenceKey || "unknown"}; reconcile before paying further.`,
      context: {
        payoutId: reversed.record.id,
        branchId: reversed.record.branchId,
        monthKey: reversed.record.monthKey,
        referenceKey: detail?.referenceKey ?? null,
        conflictDocId: detail?.conflictDocId ?? null,
        claimedBranchId: detail?.claimedBranchId ?? null,
        claimedMonthKey: detail?.claimedMonthKey ?? null,
        claimedStatementId: detail?.claimedStatementId ?? null,
        claimedPaidAtMs: detail?.claimedPaidAtMs ?? null,
        ...(detail?.foreignClaimedBranchId
          ? {
              foreignClaimedBranchId: detail.foreignClaimedBranchId,
              foreignClaimedMonthKey: detail.foreignClaimedMonthKey,
              foreignClaimedStatementId: detail.foreignClaimedStatementId,
              foreignClaimedPaidAtMs: detail.foreignClaimedPaidAtMs,
            }
          : {}),
      },
      severity: "high",
    });
  } else if (reversed.wasSettled) {
    await captureErrorSnapshot({
      source: "payments",
      severity: "high",
      message: `RazorpayX payout ${reversed.record.id} (${reversed.record.razorpayPayoutId || "unknown"}) was REVERSED after settlement for ${reversed.record.branchId} ${reversed.record.monthKey} — ledger restored to unpaid`,
      branchId: reversed.record.branchId,
    }).catch(() => undefined);
  }

  return reversed.record;
}

/**
 * Parks a gateway/record amount divergence for human review. Shared by the
 * webhook and the reconciliation probe so both write the identical park row.
 * Never settles or mutates the payout record.
 */
export async function parkPayoutAmountMismatch(params: {
  firestore: any;
  parkDocId: string;
  context: string;
  eventId: string | null;
  payoutRecord: Pick<PayoutRecord, "id" | "branchId" | "amountPaise">;
  razorpayPayoutId: string;
  gatewayAmountPaise: number | null;
}): Promise<void> {
  const { firestore, parkDocId, context, eventId, payoutRecord } = params;
  const gatewayLabel =
    params.gatewayAmountPaise === null
      ? "missing/non-numeric"
      : `${params.gatewayAmountPaise}pa`;
  await captureErrorSnapshot({
    source: "payments",
    severity: "high",
    message: `RazorpayX ${context} amount mismatch for ${payoutRecord.id}: gateway=${gatewayLabel} vs record=${payoutRecord.amountPaise}pa — parked`,
    branchId: payoutRecord.branchId,
  }).catch(() => undefined);
  await firestore.collection("unmatched_payments").doc(parkDocId).set(
    {
      eventId,
      event: context,
      payoutRecordId: payoutRecord.id,
      razorpayPayoutId: params.razorpayPayoutId,
      gatewayAmountPaise: params.gatewayAmountPaise,
      expectedAmountPaise: payoutRecord.amountPaise,
      receivedAt: FieldValue.serverTimestamp(),
      status: "needs_review",
      reason: "payout_amount_mismatch",
    },
    { merge: true }
  );
}

export async function applyGatewayPayoutEntity(params: {
  payoutRecordId: string;
  entity: RazorpayXPayoutEntity;
  source: string;
  db?: any;
  now?: number;
  /** Signed terminal webhook event status; outranks a non-terminal entity snapshot. */
  eventStatus?: string;
}): Promise<PayoutRecord> {
  const { payoutRecordId, entity, source } = params;
  const firestore = params.db ?? defaultDb;
  const now = params.now ?? Date.now();
  const entityStatus = String(entity?.status || "").trim().toLowerCase();
  // `payout.updated` (empty eventStatus) has no terminal authority of its own:
  // its entity status decides, so a late UTR on an already-processed payout is
  // routed to the settle path (which claims it) instead of being read as a
  // failure.
  const eventStatus = String(params.eventStatus || "").trim().toLowerCase();
  const status =
    !TERMINAL_GATEWAY_STATUSES.has(entityStatus) && TERMINAL_GATEWAY_STATUSES.has(eventStatus)
      ? eventStatus
      : entityStatus;

  // A signed terminal event that CONTRADICTS a terminal entity status is
  // anomalous data (e.g. payout.failed carrying a "processed" entity): never
  // settle/fail/reverse on one half of it. Park as uncertain so the probe —
  // which fetches a fresh entity, with no competing event — resolves it.
  // failed/rejected/cancelled are one failure class, not a contradiction.
  const terminalClass = (s: string): string =>
    s === "processed" ? "processed" : s === "reversed" ? "reversed" : "failed";
  if (
    TERMINAL_GATEWAY_STATUSES.has(entityStatus) &&
    TERMINAL_GATEWAY_STATUSES.has(eventStatus) &&
    terminalClass(entityStatus) !== terminalClass(eventStatus)
  ) {
    return await markPayoutUncertain({
      payoutRecordId,
      reason: `gateway status conflict: entity=${entityStatus} event=${eventStatus} source=${source}`,
      db: firestore,
      now,
    });
  }

  if (status === "processed") {
    return await settlePayoutRecord({
      payoutRecordId,
      razorpayPayoutId: entity.id,
      utr: entity.utr ?? null,
      gatewayStatus: status,
      source,
      db: firestore,
      now,
    });
  }
  if (status === "reversed") {
    return await reversePayoutRecord({
      payoutRecordId,
      razorpayPayoutId: entity.id,
      failureReason: mapGatewayPayoutFailureReason(entity, "RazorpayX payout reversed"),
      db: firestore,
      now,
    });
  }
  if (status === "failed" || status === "rejected" || status === "cancelled") {
    return await failPayoutRecord({
      payoutRecordId,
      razorpayPayoutId: entity.id,
      gatewayStatus: status,
      failureReason: mapGatewayPayoutFailureReason(entity, `RazorpayX payout ${status}`),
      db: firestore,
      now,
    });
  }
  return await markPayoutProcessing({
    payoutRecordId,
    razorpayPayoutId: entity.id,
    gatewayStatus: status || "processing",
    db: firestore,
    now,
  });
}

/**
 * Reconciliation probe: resolves an uncertain or in-flight payout by fetching
 * it from RazorpayX by id (or by `reference_id` when the original `POST`
 * timed out before returning a gateway payout id). Never creates a new payout
 * record and never retries with a new idempotency key.
 */
export async function probeSettlementPayout(params: {
  payoutRecordId: string;
  transport?: RazorpayXTransport;
  db?: any;
  now?: number;
}): Promise<{ payout: PayoutRecord; resolved: boolean; probeSource: "by_id" | "by_reference" | "already_terminal" }> {
  assertPayoutsConfigured();
  const firestore = params.db ?? defaultDb;
  const now = params.now ?? Date.now();
  const payoutRef = firestore.collection(SETTLEMENT_PAYMENTS).doc(params.payoutRecordId);
  const snap = await payoutRef.get();
  if (!snap?.exists) {
    throw new PayoutError(
      "PAYOUT_NOT_FOUND",
      `Payout record ${params.payoutRecordId} not found`,
      404
    );
  }
  const record = snap.data() as PayoutRecord;
  if (!NON_TERMINAL_PAYOUT_STATUSES.has(record.status)) {
    return { payout: record, resolved: true, probeSource: "already_terminal" };
  }
  const nextProbeCount = (Number(record.probeCount) || 0) + 1;

  const client = createRazorpayXPayoutClient({ transport: params.transport });

  let entity: RazorpayXPayoutEntity | null = null;
  let probeSource: "by_id" | "by_reference" = "by_id";

  if (record.razorpayPayoutId) {
    entity = await client.fetchPayoutById(record.razorpayPayoutId);
  } else {
    probeSource = "by_reference";
    const matches = await client.fetchPayoutsByReferenceId(
      config.razorpayX.accountNumber,
      record.id
    );
    entity = matches.find((item) => item && typeof item.id === "string") ?? null;
  }

  if (!entity) {
    // A claim whose POST never reached RazorpayX has no gateway payout to
    // find. The old code only bumped probeCount, so `activePayoutId` stayed
    // set forever. Auto-releasing it would be worse: the by-reference listing
    // is the ONLY proof, and if it misses an existing payout the retry mints a
    // new gateway identity and pays twice. Keep the lock, page ops, and let a
    // human confirm no payout exists before releasing.
    const claimedAtMs =
      typeof record.claimedAtMs === "number" && Number.isFinite(record.claimedAtMs)
        ? record.claimedAtMs
        : null;
    const releasableStatus = record.status === "claimed" || record.status === "uncertain";
    // The reference lookup used the CURRENT account number. A rotated source
    // account would make a real payout invisible, so absence proves nothing
    // unless the claim was made against the same account.
    const sourceLast4 = String(record.sourceAccountNumberLast4 || "").trim();
    const currentLast4 = maskAccountNumber(config.razorpayX.accountNumber).last4;
    const lookupAccountMatches = Boolean(sourceLast4) && sourceLast4 === currentLast4;
    const staleUnverified =
      !record.razorpayPayoutId &&
      releasableStatus &&
      lookupAccountMatches &&
      claimedAtMs !== null &&
      now - claimedAtMs >= STALE_CLAIM_RELEASE_MS;
    if (staleUnverified) {
      const ledgerRef = firestore
        .collection(SETTLEMENT_PAYMENTS)
        .doc(`${record.branchId}_${record.monthKey}`);
      const ledgerSnap = await ledgerRef.get();
      const existingMarkerRaw = ledgerSnap?.exists
        ? ledgerSnap.data()?.manualRecoveryRequired
        : null;
      const existingMarker: Partial<ManualRecoveryMarker> =
        existingMarkerRaw &&
        typeof existingMarkerRaw === "object" &&
        !Array.isArray(existingMarkerRaw)
          ? existingMarkerRaw
          : {};
      const staleNote =
        "Claim has no gateway payout id and no reference match. Confirm in the RazorpayX dashboard that no payout exists, then release it before retrying.";
      const completeMarker: ManualRecoveryMarker = {
        statementId: record.statementId,
        branchId: record.branchId,
        monthKey: record.monthKey,
        outstandingPaise:
          typeof record.amountPaise === "number" && Number.isFinite(record.amountPaise)
            ? record.amountPaise
            : 0,
        amountOwedByBranchPaise: 0,
        surfacedAtMs: now,
        reason: "stale_payout_claim",
        payoutId: record.id,
        detectedAtMs: now,
        note: staleNote,
      };
      // Preserve every field of an existing marker (e.g. a negative-outstanding
      // marker) while guaranteeing a complete ManualRecoveryMarker shape;
      // the stale-claim fields themselves always reflect this probe.
      const existingReason =
        typeof (existingMarker as any).reason === "string"
          ? ((existingMarker as any).reason as string)
          : "";
      if (existingReason === "duplicate_payment_reference") {
        // A settle/late-UTR hold names the payout that OWNS this reference.
        // Overwriting its payoutId with this stale claim while its referenceKey
        // still belongs to the other payout makes the hold unresolvable (both
        // `resolveSettlementReferenceConflict(A)` and `(B)` refuse) - only a
        // hand edit could clear it. Leave that hold exactly as written.
        await captureErrorSnapshot({
          source: "payments",
          severity: "high",
          message: `Stale payout claim ${record.id} found, but the ledger's duplicate-payment reference hold belongs to another payout - leaving it intact`,
          branchId: record.branchId,
        }).catch(() => undefined);
      } else {
        const marker: ManualRecoveryMarker = {
          ...completeMarker,
          ...existingMarker,
          payoutId: record.id,
          detectedAtMs: now,
          note: staleNote,
        };
        await ledgerRef.set(
          {
            manualRecoveryRequired: marker,
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
        await captureErrorSnapshot({
          source: "payments",
          severity: "high",
          message: `Stale payout claim ${record.id} (${record.branchId} ${record.monthKey}) has no gateway payout id or reference match - locked for MANUAL release; do not retry until confirmed in RazorpayX`,
          branchId: record.branchId,
        }).catch(() => undefined);
      }
    }

    await payoutRef.set(
      {
        lastProbedAtMs: now,
        probeCount: nextProbeCount,
        updatedAtMs: now,
        updatedAt: FieldValue.serverTimestamp(),
        ...(staleUnverified ? { staleClaimDetectedAtMs: now } : {}),
      },
      { merge: true }
    );
    return {
      payout: {
        ...record,
        lastProbedAtMs: now,
        probeCount: nextProbeCount,
        ...(staleUnverified ? { staleClaimDetectedAtMs: now } : {}),
      },
      resolved: false,
      probeSource,
    };
  }

  // Same fail-closed amount check as the webhook: a diverged OR unverifiable
  // (missing/non-numeric) gateway amount must never be booked under the
  // record's amount.
  const gatewayAmountPaise = finiteGatewayAmountPaise((entity as any)?.amount);
  if (gatewayAmountPaise === null || gatewayAmountPaise !== record.amountPaise) {
    const parkDocId = `ump_payout_mismatch_${crypto
      .createHash("sha256")
      .update(`${record.id}:${entity.id}`)
      .digest("hex")
      .slice(0, 24)}`;
    await parkPayoutAmountMismatch({
      firestore,
      parkDocId,
      context: `probe:${probeSource}`,
      eventId: null,
      payoutRecord: record,
      razorpayPayoutId: entity.id,
      gatewayAmountPaise,
    });
    await payoutRef.set(
      {
        lastProbedAtMs: now,
        probeCount: nextProbeCount,
        updatedAtMs: now,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    return {
      payout: { ...record, lastProbedAtMs: now, probeCount: nextProbeCount },
      resolved: false,
      probeSource,
    };
  }

  const updated = await applyGatewayPayoutEntity({
    payoutRecordId: record.id,
    entity,
    source: `probe:${probeSource}`,
    db: firestore,
    now,
  });
  await payoutRef.set(
    {
      lastProbedAtMs: now,
      probeCount: nextProbeCount,
    },
    { merge: true }
  );

  return {
    payout: {
      ...updated,
      lastProbedAtMs: now,
      probeCount: nextProbeCount,
    },
    resolved: !NON_TERMINAL_PAYOUT_STATUSES.has(updated.status),
    probeSource,
  };
}

export interface ReleaseStalePayoutClaimInput {
  caller: StaffCaller | { uid: string; role?: string; email?: string | null } | null | undefined;
  payoutId?: string;
  payoutRecordId?: string;
  confirm?: unknown;
  transport?: RazorpayXTransport;
  db?: any;
  now?: number;
}

export interface ReleaseStalePayoutClaimResult {
  payout: PayoutRecord;
  released: true;
}

/**
 * MANUAL release of a stale claim — the only path that frees `activePayoutId`
 * when no gateway payout can be found. Deliberately NOT automatic: a missed
 * by-reference listing would mint a new gateway identity on retry and pay
 * twice, so a brand caller must pass `confirm: true` (they have checked the
 * RazorpayX dashboard), and the by-reference lookup is re-run here at release
 * time. Any payout found refuses the release; only an empty lookup fails the
 * claim (via `failPayoutRecord`, which releases the lock). The probe's
 * auto-release stays disabled.
 */
export async function releaseStaleSettlementPayoutClaim(
  input: ReleaseStalePayoutClaimInput
): Promise<ReleaseStalePayoutClaimResult> {
  assertBrand(input.caller as any, "release a stale payout claim");
  const payoutRecordId = String(input.payoutRecordId || input.payoutId || "").trim();
  if (input.confirm !== true) {
    throw new PayoutError(
      "PAYOUT_STALE_CLAIM_CONFIRM_REQUIRED",
      "Releasing a stale payout claim requires confirm: true after checking RazorpayX for an existing payout",
      400,
      { payoutId: payoutRecordId || null }
    );
  }
  if (!payoutRecordId) {
    throw new PayoutError("PAYOUT_ID_REQUIRED", "payoutId is required", 400);
  }
  // A slash/odd character in a document id makes the Admin SDK throw an
  // argument error, which surfaced as a 500 for a caller mistake.
  if (!isSafeDocId(payoutRecordId)) {
    throw new PayoutError("PAYOUT_ID_INVALID", "payoutId is not a valid record id", 400);
  }
  assertPayoutsConfigured();

  const firestore = input.db ?? defaultDb;
  const now = typeof input.now === "number" && Number.isFinite(input.now) ? input.now : Date.now();
  const payoutRef = firestore.collection(SETTLEMENT_PAYMENTS).doc(payoutRecordId);
  const snap = await payoutRef.get();
  if (!snap?.exists) {
    throw new PayoutError("PAYOUT_NOT_FOUND", `Payout record ${payoutRecordId} not found`, 404);
  }
  const record = snap.data() as PayoutRecord;

  const refuse = (code: string, message: string, details?: Record<string, unknown>): never => {
    throw new PayoutError(code, message, 409, { payoutId: record.id, payoutStatus: record.status, ...details });
  };
  if (!NON_TERMINAL_PAYOUT_STATUSES.has(record.status)) {
    refuse("PAYOUT_STALE_CLAIM_NOT_RELEASABLE", `Payout ${record.id} is already ${record.status}; nothing to release`);
  }
  if (record.status !== "claimed" && record.status !== "uncertain") {
    refuse("PAYOUT_STALE_CLAIM_NOT_RELEASABLE", `Payout ${record.id} is ${record.status} with a gateway payout in flight; probe it by id instead`);
  }
  if (record.razorpayPayoutId) {
    refuse("PAYOUT_STALE_CLAIM_NOT_RELEASABLE", `Payout ${record.id} already has gateway payout ${record.razorpayPayoutId}; probe it by id instead`, {
      razorpayPayoutId: record.razorpayPayoutId,
    });
  }
  // Absence in a lookup against the CURRENT account proves nothing about a
  // claim made from a rotated source account (same guard as the probe).
  const sourceLast4 = String(record.sourceAccountNumberLast4 || "").trim();
  const currentLast4 = maskAccountNumber(config.razorpayX.accountNumber).last4;
  if (!sourceLast4 || sourceLast4 !== currentLast4) {
    refuse("PAYOUT_STALE_CLAIM_ACCOUNT_MISMATCH", `Payout ${record.id} was claimed from source account …${sourceLast4 || "unknown"}, not the current account; a lookup here cannot prove it absent`);
  }
  const claimedAtMs =
    typeof record.claimedAtMs === "number" && Number.isFinite(record.claimedAtMs) ? record.claimedAtMs : null;
  if (claimedAtMs === null || now - claimedAtMs < STALE_CLAIM_RELEASE_MS) {
    refuse("PAYOUT_STALE_CLAIM_NOT_STALE", `Payout ${record.id} is not yet stale (claimed ${claimedAtMs ? new Date(claimedAtMs).toISOString() : "at an unknown time"}); probe it again after ${STALE_CLAIM_RELEASE_MS}ms`, {
      claimedAtMs,
      staleAfterMs: STALE_CLAIM_RELEASE_MS,
    });
  }

  // Re-run the by-reference lookup at release time; a lookup failure throws
  // and leaves the claim locked (fail-closed).
  const client = createRazorpayXPayoutClient({ transport: input.transport });
  const matches = await client.fetchPayoutsByReferenceId(config.razorpayX.accountNumber, record.id);
  const existing = (Array.isArray(matches) ? matches : []).find(
    (item) => item && typeof item.id === "string" && item.id.trim()
  );
  if (existing) {
    refuse("PAYOUT_STALE_CLAIM_GATEWAY_PAYOUT_EXISTS", `Payout ${record.id} exists at RazorpayX as ${existing.id}; refusing to release — probe it instead`, {
      razorpayPayoutId: existing.id,
      gatewayStatus: typeof existing.status === "string" ? existing.status : null,
    });
  }

  // Guard the lookup→fail gap: a webhook landing in between must not be failed.
  const freshSnap = await payoutRef.get();
  if (!freshSnap?.exists) {
    throw new PayoutError("PAYOUT_NOT_FOUND", `Payout record ${payoutRecordId} not found`, 404);
  }
  const fresh = freshSnap.data() as PayoutRecord;
  if (fresh.razorpayPayoutId || (fresh.status !== "claimed" && fresh.status !== "uncertain")) {
    refuse("PAYOUT_STALE_CLAIM_NOT_RELEASABLE", `Payout ${record.id} changed while releasing (now ${fresh.status}${fresh.razorpayPayoutId ? `, gateway ${fresh.razorpayPayoutId}` : ""}); refusing to release`);
  }

  const failed = await failPayoutRecord({
    payoutRecordId: record.id,
    razorpayPayoutId: null,
    gatewayStatus: "failed",
    failureReason:
      "PAYOUT_STALE_CLAIM_NO_GATEWAY_PAYOUT: brand-confirmed manual release after by-reference lookup found no RazorpayX payout",
    db: firestore,
    now,
    // Enforced INSIDE the transaction: the outside read above is only a fast
    // refusal. A probe/webhook can add a gateway id in the gap, and failing
    // that record would free the lock for a second real payout.
    requireNoGatewayPayout: true,
    expectedStatusIn: ["claimed", "uncertain"],
  });
  if (failed.status !== "failed") {
    refuse("PAYOUT_STALE_CLAIM_NOT_RELEASABLE", `Payout ${record.id} is ${failed.status}; refusing to release`);
  }

  // Clear this claim's stale marker (if the probe parked one) now it is
  // released. Compare-and-clear INSIDE a transaction: a non-atomic read+delete
  // could erase a newer marker merged concurrently (e.g. another stale claim
  // or a duplicate-reference hold that superseded this one).
  const ledgerRef = firestore.collection(SETTLEMENT_PAYMENTS).doc(`${record.branchId}_${record.monthKey}`);
  await (firestore as any).runTransaction(async (tx: any) => {
    const ledgerSnap = await tx.get(ledgerRef);
    const marker = ledgerSnap?.exists ? (ledgerSnap.data() as any)?.manualRecoveryRequired : null;
    if (
      marker &&
      typeof marker === "object" &&
      marker.reason === "stale_payout_claim" &&
      marker.payoutId === record.id
    ) {
      tx.set(
        ledgerRef,
        { manualRecoveryRequired: FieldValue.delete(), updatedAt: FieldValue.serverTimestamp() },
        { merge: true }
      );
    }
  });

  await writePayoutAudit(firestore, input.caller, "payout_stale_claim_released", record.id, {
    branchId: record.branchId,
    monthKey: record.monthKey,
    statementId: record.statementId,
    amountPaise: record.amountPaise,
    confirmedByBrand: true,
  });
  return { payout: failed, released: true };
}

/** Alias matching the route name (`POST /settlements/payout/releaseStaleClaim`). */
export const releaseStalePayoutClaim = releaseStaleSettlementPayoutClaim;

/**
 * Probes all non-terminal (`claimed`, `processing`, `uncertain`) payouts in
 * `settlement_payments` without ever issuing a new POST or new idempotency key.
 */
export async function reconcileUncertainPayouts(params: {
  transport?: RazorpayXTransport;
  db?: any;
  now?: number;
  /** Test/lane override for the per-run row ceiling (default 2000). */
  maxTotal?: number;
  /** Test/lane override for the page size (default 500). */
  pageSize?: number;
} = {}): Promise<{
  scanned: number;
  resolved: number;
  stillPending: number;
  failed: Array<{ payoutId: string; error: string }>;
  /**
   * The walk stopped BEFORE the end of the non-terminal range: the tail is
   * probed on the NEXT run (the persisted cursor resumes after the last id).
   */
  truncated: boolean;
}> {
  assertPayoutsConfigured();
  const firestore = params.db ?? defaultDb;
  const now = params.now ?? Date.now();

  // Filter non-terminal statuses SERVER-SIDE and cap the scan. This used to
  // read every historical payout record (terminal included) on every tick and
  // discard them in memory — an unbounded, ever-growing read.
  const nonTerminalStatuses = Array.from(NON_TERMINAL_PAYOUT_STATUSES);
  // Page the reconciliation window by document id. A single fixed `limit(500)`
  // re-probed the FIRST 500 non-terminal rows on every tick: with >=500 stuck
  // records, anything later was never probed and its branch-month stayed
  // blocked forever. A bounded cursor pass reaches later records while keeping
  // each run's read cost predictable.
  const RECONCILE_PAGE_SIZE = Math.max(
    1,
    Math.min(500, Math.floor(Number(params.pageSize) || 500))
  );
  const RECONCILE_MAX_TOTAL = Math.max(
    1,
    Math.min(2000, Math.floor(Number(params.maxTotal) || 2000))
  );
  // The walk must be RESUMABLE: a fixed 2,000-document pass restarted from the
  // first id on every tick, so a backlog larger than the cap was re-probed at
  // the head forever and the tail never was. The last reached id is persisted
  // and the next run continues AFTER it; a completed pass clears it (bounded
  // wrap-around), so every stuck row is eventually probed.
  const RECONCILE_CURSOR_COLLECTION = "scheduler_locks";
  const RECONCILE_CURSOR_DOC = "payout-reconcile-cursor";
  const cursorRef = firestore.collection(RECONCILE_CURSOR_COLLECTION).doc(RECONCILE_CURSOR_DOC);
  let persistedCursorId = "";
  try {
    const cursorSnap = await cursorRef.get();
    const raw = cursorSnap?.exists ? cursorSnap.data()?.lastPayoutDocId : null;
    persistedCursorId = typeof raw === "string" ? raw : "";
  } catch {
    // Unreadable cursor: start from the head (still bounded this run).
    persistedCursorId = "";
  }
  const docs: any[] = [];
  let reconcileCursor: any = persistedCursorId ? persistedCursorId : null;
  let lastReachedId = persistedCursorId;
  let truncated = false;
  while (docs.length < RECONCILE_MAX_TOTAL) {
    let pageQuery: any = firestore
      .collection(SETTLEMENT_PAYMENTS)
      .where("recordType", "==", "payout");
    if (nonTerminalStatuses.length > 0 && nonTerminalStatuses.length <= 10) {
      pageQuery = pageQuery.where("status", "in", nonTerminalStatuses);
    }
    if (typeof pageQuery?.orderBy === "function") {
      // Document-id ordering is what makes startAfter progress. The admin SDK's
      // sentinel is FieldPath.documentId(); a shim that does not project it
      // still accepts the equivalent "__name__" magic field.
      const fieldPathApi: any = FieldPath as any;
      pageQuery = pageQuery.orderBy(
        fieldPathApi && typeof fieldPathApi.documentId === "function"
          ? fieldPathApi.documentId()
          : "__name__"
      );
    }
    if (reconcileCursor && typeof pageQuery?.startAfter === "function") {
      pageQuery = pageQuery.startAfter(reconcileCursor);
    }
    if (typeof pageQuery?.limit === "function") pageQuery = pageQuery.limit(RECONCILE_PAGE_SIZE);
    const pageSnap = await pageQuery.get();
    const pageDocs: any[] = Array.isArray(pageSnap?.docs) ? pageSnap.docs : [];
    docs.push(...pageDocs);
    const lastDoc = pageDocs[pageDocs.length - 1];
    if (lastDoc) lastReachedId = String(lastDoc.id ?? lastReachedId);
    // A short page is the END of the range: the next run wraps to the head.
    if (pageDocs.length < RECONCILE_PAGE_SIZE) break;
    if (!lastDoc || typeof pageQuery?.startAfter !== "function") {
      truncated = true;
      break;
    }
    reconcileCursor = lastDoc;
    if (docs.length >= RECONCILE_MAX_TOTAL) {
      // The cap stopped the walk BEFORE the end of the range.
      truncated = true;
      break;
    }
  }
  // Persist AFTER the walk: continue from the last reached id on truncation,
  // otherwise clear so the next run restarts from the head.
  try {
    await cursorRef.set(
      { lastPayoutDocId: truncated ? lastReachedId : "", updatedAt: FieldValue.serverTimestamp() },
      { merge: true }
    );
  } catch (err: any) {
    console.warn("[Payouts] reconcile cursor write failed:", err?.message || err);
  }
  const candidates = docs
    .map((d) => (typeof d.data === "function" ? d.data() : null) as PayoutRecord | null)
    .filter((r): r is PayoutRecord => !!r && NON_TERMINAL_PAYOUT_STATUSES.has(r.status));

  let resolved = 0;
  let stillPending = 0;
  const failed: Array<{ payoutId: string; error: string }> = [];

  for (const candidate of candidates) {
    try {
      const outcome = await probeSettlementPayout({
        payoutRecordId: candidate.id,
        transport: params.transport,
        db: firestore,
        now,
      });
      if (outcome.resolved) resolved += 1;
      else stillPending += 1;
    } catch (err: any) {
      failed.push({ payoutId: candidate.id, error: String(err?.message || err) });
    }
  }

  return { scanned: candidates.length, resolved, stillPending, failed, truncated };
}

export interface GetPayoutStatusInput {
  caller: StaffCaller | { uid: string; role?: string; email?: string | null } | null | undefined;
  statementId?: string;
  branchId?: string;
  monthKey?: string;
  payoutId?: string;
  db?: any;
}

export async function getPayoutStatus(input: GetPayoutStatusInput): Promise<{
  enabled: boolean;
  schedulerEnabled: boolean;
  configured: boolean;
  scheduleCron: string;
  statementId: string | null;
  branchId: string | null;
  monthKey: string | null;
  settledNetPaise: number;
  outstandingPaise: number | null;
  activePayoutId: string | null;
  activePayoutStatus: PayoutRecordStatus | null;
  manualRecoveryRequired: ManualRecoveryMarker | null;
  payouts: PayoutRecord[];
}> {
  assertBrand(input.caller as any, "read payout status");
  const firestore = input.db ?? defaultDb;
  const configured =
    Boolean(config.razorpayX.keyId.trim()) &&
    Boolean(config.razorpayX.keySecret.trim()) &&
    Boolean(config.razorpayX.webhookSecret.trim()) &&
    Boolean(config.razorpayX.accountNumber.trim());

  let statement: SettlementStatement | null = null;
  let branchId = input.branchId ? String(input.branchId).trim() : null;
  let monthKey = input.monthKey ? String(input.monthKey).trim() : null;
  // Ids reach `doc(...)`: a slash makes the Admin SDK throw (an internal 500
  // for a caller mistake). Validate before any Firestore call.
  if (input.statementId !== undefined && !isSafeDocId(String(input.statementId).trim())) {
    throw new PayoutError("PAYOUT_ID_INVALID", "statementId is not a valid record id", 400);
  }
  if (input.payoutId !== undefined && !isSafeDocId(String(input.payoutId).trim())) {
    throw new PayoutError("PAYOUT_ID_INVALID", "payoutId is not a valid record id", 400);
  }

  if (input.statementId) {
    const snap = await firestore
      .collection(SETTLEMENT_STATEMENTS)
      .doc(String(input.statementId).trim())
      .get();
    if (!snap?.exists) {
      throw new PayoutError(
        "PAYOUT_STATEMENT_NOT_FOUND",
        `No settlement statement ${input.statementId}`,
        404
      );
    }
    statement = asStatement(snap.data?.());
    if (statement) {
      branchId = statement.branchId;
      monthKey = statement.monthKey;
    }
  }

  if (input.payoutId) {
    const pSnap = await firestore
      .collection(SETTLEMENT_PAYMENTS)
      .doc(String(input.payoutId).trim())
      .get();
    if (!pSnap?.exists) {
      throw new PayoutError("PAYOUT_NOT_FOUND", `No payout ${input.payoutId}`, 404);
    }
    const payout = pSnap.data() as PayoutRecord;
    branchId = branchId || payout.branchId;
    monthKey = monthKey || payout.monthKey;
    const ledgerSnap = await firestore
      .collection(SETTLEMENT_PAYMENTS)
      .doc(`${payout.branchId}_${payout.monthKey}`)
      .get();
    const ledger = (ledgerSnap?.exists ? ledgerSnap.data() : null) as any;
    return {
      enabled: config.razorpayX.enabled,
      schedulerEnabled: config.razorpayX.schedulerEnabled,
      configured,
      scheduleCron: config.razorpayX.scheduleCron,
      statementId: statement?.id ?? payout.statementId,
      branchId,
      monthKey,
      settledNetPaise: Number(ledger?.settledNetPaise) || 0,
      outstandingPaise: statement ? statement.netPayablePaise - (Number(ledger?.settledNetPaise) || 0) : null,
      activePayoutId: ledger?.activePayoutId ?? null,
      activePayoutStatus: ledger?.activePayoutStatus ?? null,
      manualRecoveryRequired: ledger?.manualRecoveryRequired ?? null,
      payouts: [payout],
    };
  }

  if (!branchId || !monthKey) {
    throw new PayoutError(
      "PAYOUT_QUERY_INVALID",
      "Provide statementId, payoutId, or both branchId and monthKey",
      400
    );
  }
  // W9-R5-F4: `settlementMonthBounds` throws a plain Error for a malformed
  // month (`2026-13`, `july`). That escaped this service untyped, so the route's
  // `payoutErrorResponse` answered 500 for what is purely a bad QUERY — an
  // operator typo looked like a server fault and paged nobody useful. Re-throw
  // as the typed 400 so the client can correct the month.
  try {
    settlementMonthBounds(monthKey);
  } catch {
    throw new PayoutError(
      "PAYOUT_QUERY_INVALID",
      `monthKey must be a real YYYY-MM month, got ${JSON.stringify(monthKey)}`,
      400,
      { field: "monthKey", value: String(monthKey) }
    );
  }

  const ledgerSnap = await firestore
    .collection(SETTLEMENT_PAYMENTS)
    .doc(`${branchId}_${monthKey}`)
    .get();
  const ledger = (ledgerSnap?.exists ? ledgerSnap.data() : null) as any;
  const payoutIds: string[] = (Array.isArray(ledger?.payoutIds) ? ledger.payoutIds : []).filter(
    (id: unknown): id is string => typeof id === "string" && id.length > 0
  );
  const payoutRefs = payoutIds.map((id) =>
    firestore.collection(SETTLEMENT_PAYMENTS).doc(id)
  );
  // Batch the per-payout reads in one round trip (order-preserving); fall back
  // to concurrent reads only for Firestore doubles without `getAll`.
  const payoutSnaps: any[] =
    payoutRefs.length === 0
      ? []
      : typeof firestore.getAll === "function"
        ? await firestore.getAll(...payoutRefs)
        : await Promise.all(payoutRefs.map((ref: any) => ref.get()));
  const payouts: PayoutRecord[] = payoutSnaps
    .filter((pSnap) => pSnap?.exists)
    .map((pSnap) => pSnap.data() as PayoutRecord);
  const settledNetPaise = Number(ledger?.settledNetPaise) || 0;

  return {
    enabled: config.razorpayX.enabled,
    schedulerEnabled: config.razorpayX.schedulerEnabled,
    configured,
    scheduleCron: config.razorpayX.scheduleCron,
    statementId: statement?.id ?? null,
    branchId,
    monthKey,
    settledNetPaise,
    outstandingPaise: statement ? statement.netPayablePaise - settledNetPaise : null,
    activePayoutId: ledger?.activePayoutId ?? null,
    activePayoutStatus: ledger?.activePayoutStatus ?? null,
    manualRecoveryRequired: ledger?.manualRecoveryRequired ?? null,
    payouts,
  };
}

function istMonthKeyLocal(ms: number): string {
  const shifted = new Date(ms + 5.5 * 60 * 60 * 1000);
  return `${shifted.getUTCFullYear()}-${String(shifted.getUTCMonth() + 1).padStart(2, "0")}`;
}

export interface ScheduledPayoutsWorkerInput {
  now?: number;
  monthKey?: string;
  branchIds?: string[];
  transport?: RazorpayXTransport;
  db?: any;
}

/** Per-month statement scan ceiling: refuse a partial payout run above this cap. */
const MAX_STATEMENT_SCAN = 500;

export interface ScheduledPayoutsWorkerResult {
  enabled: boolean;
  skipped: boolean;
  reason?: string;
  monthKey?: string;
  /** Months this tick examined (primary first). Older months are catch-up. */
  monthsAttempted?: string[];
  paid: string[];
  inFlight: string[];
  manualRecovery: ManualRecoveryMarker[];
  skippedStatements: Array<{ statementId: string; reason: string }>;
  failed: Array<{ statementId: string; error: string }>;
  /** Known statements left unstarted because the wall-clock budget ran out. */
  deferred?: number;
  /** True when the loop stopped starting new payouts on its wall-clock budget. */
  budgetExhausted?: boolean;
}

/**
 * Scheduled franchise payout worker. DISABLED by default: returns immediately
 * with zero Firestore or HTTP activity unless `RAZORPAYX_PAYOUT_SCHEDULER_ENABLED`
 * is explicitly `"true"` AND `assertPayoutsConfigured()` passes.
 */
export async function runScheduledPayoutsWorker(
  input: ScheduledPayoutsWorkerInput = {}
): Promise<ScheduledPayoutsWorkerResult> {
  const startedAt = Date.now();
  const BUDGET_MS = 420_000;
  if (!config.razorpayX.schedulerEnabled) {
    // New payouts stay disabled, but an interrupted claim is a permanent
    // deadlock: the record sits `claimed`, its branch-month answers
    // PAYOUT_IN_PROGRESS forever, and this worker is the only automatic probe.
    // Probe recovery, then return the disabled result.
    try {
      assertPayoutsConfigured();
      const disabledReconcile = await reconcileUncertainPayouts({
        transport: input.transport,
        db: input.db ?? defaultDb,
        now:
          typeof input.now === "number" && Number.isFinite(input.now) ? input.now : Date.now(),
      });
      if (disabledReconcile.truncated) {
        // The tail resumes on the next run via the persisted cursor; say so.
        console.warn(
          `[Payouts] recovery probe truncated at ${disabledReconcile.scanned} row(s) - the rest resumes next run`
        );
      }
    } catch (err: any) {
      console.warn("[Payouts] recovery probe skipped:", err?.message || err);
    }
    return {
      enabled: false,
      skipped: true,
      reason: "scheduler_disabled",
      paid: [],
      inFlight: [],
      manualRecovery: [],
      skippedStatements: [],
      failed: [],
      deferred: 0,
      budgetExhausted: false,
    };
  }

  assertPayoutsConfigured();

  const firestore = input.db ?? defaultDb;
  const now = typeof input.now === "number" && Number.isFinite(input.now) ? input.now : Date.now();
  const monthKey = input.monthKey || previousSettlementMonthKey(istMonthKeyLocal(now));
  if (!monthKey) {
    throw new PayoutError("PAYOUT_BAD_MONTH", "Cannot resolve target payout month", 500);
  }

  // Reconcile any uncertain/in-flight payouts before starting new payouts.
  const reconcileResult = await reconcileUncertainPayouts({
    transport: input.transport,
    db: firestore,
    now,
  });
  if (reconcileResult.truncated) {
    // Bounded pass: the tail resumes on the next run (persisted cursor).
    console.warn(
      `[Payouts] reconciliation truncated at ${reconcileResult.scanned} row(s) - the rest resumes next run`
    );
  }

  const wantedBranches =
    input.branchIds && input.branchIds.length > 0 ? new Set(input.branchIds) : null;

  const paid: string[] = [];
  const inFlight: string[] = [];
  const manualRecovery: ManualRecoveryMarker[] = [];
  const skippedStatements: Array<{ statementId: string; reason: string }> = [];
  const failed: Array<{ statementId: string; error: string }> = [];

  // CATCH-UP. The cron fires once a month with no retry configured, so a
  // skipped/late tick used to strand a month's payable statements forever: the
  // next tick only ever looked at "the month before now". An explicit monthKey
  // still means exactly that month; the scheduled path also revisits the two
  // months before it. A month whose statements do not exist yet is simply
  // empty, and an already-paid branch-month is refused by its ledger - so this
  // can never double-pay.
  const monthsToAttempt: string[] = [];
  monthsToAttempt.push(monthKey);
  if (!input.monthKey) {
    let older = monthKey;
    for (let i = 0; i < 2; i += 1) {
      const prev = previousSettlementMonthKey(older);
      if (!prev || monthsToAttempt.includes(prev)) break;
      monthsToAttempt.push(prev);
      older = prev;
    }
  }

  let deferred = 0;
  let budgetExhausted = false;

  for (const attemptMonth of monthsToAttempt) {
    const baseQuery = firestore
      .collection(SETTLEMENT_STATEMENTS)
      .where("monthKey", "==", attemptMonth);
    const query = typeof baseQuery.limit === "function"
      ? baseQuery.limit(MAX_STATEMENT_SCAN + 1)
      : baseQuery;
    const snap = await query.get();
    const docs: any[] = Array.isArray(snap?.docs) ? snap.docs : [];
    if (docs.length > MAX_STATEMENT_SCAN) {
      console.error(
        `[Payouts] statement scan for ${attemptMonth} returned ${docs.length} rows (> ${MAX_STATEMENT_SCAN}); refusing partial payout run`
      );
      throw new PayoutError(
        "PAYOUT_STATEMENT_SCAN_TRUNCATED",
        `Settlement statement scan for ${attemptMonth} exceeded the ${MAX_STATEMENT_SCAN}-row cap; refusing partial payout run`,
        500,
        { monthKey: attemptMonth, maxStatementScan: MAX_STATEMENT_SCAN, scanned: docs.length }
      );
    }
    const latestByBranch = new Map<string, SettlementStatement>();
    for (const doc of docs) {
      const stmt = asStatement(typeof doc.data === "function" ? doc.data() : null);
      if (!stmt) continue;
      if (wantedBranches && !wantedBranches.has(stmt.branchId)) continue;
      const prev = latestByBranch.get(stmt.branchId);
      if (!prev || Number(stmt.version) > Number(prev.version)) {
        latestByBranch.set(stmt.branchId, stmt);
      }
    }

    const statements = Array.from(latestByBranch.values());
    for (let i = 0; i < statements.length; i += 1) {
      // Never abandon a payout mid-flight: check strictly BEFORE initiating the next one.
      if (Date.now() - startedAt > BUDGET_MS) {
        deferred += statements.length - i;
        budgetExhausted = true;
        console.warn(
          `[Payouts] wall-clock budget exhausted after ${Math.round((Date.now() - startedAt) / 1000)}s; deferring ${deferred} statement(s) to the next tick`
        );
        break;
      }
      const statement = statements[i];
      try {
        const outcome = await initiateSettlementPayout({
          statementId: statement.id,
          caller: { uid: "payout-scheduler", role: "brand_owner" },
          transport: input.transport,
          db: firestore,
          now,
        });
        if (outcome.payout.status === "processed") paid.push(statement.id);
        else inFlight.push(statement.id);
      } catch (err: any) {
        if (err instanceof PayoutError) {
          if (err.code === "PAYOUT_NEGATIVE_OUTSTANDING" && err.details?.manualRecoveryRequired) {
            manualRecovery.push(err.details.manualRecoveryRequired as ManualRecoveryMarker);
            continue;
          }
          if (
            err.code === "PAYOUT_NOTHING_OUTSTANDING" ||
            err.code === "PAYOUT_IN_PROGRESS" ||
            err.code === "PAYOUT_RECONCILIATION_REQUIRED" ||
            err.code === "PAYOUT_STATEMENT_INCOMPLETE" ||
            err.code === "PAYOUT_STATEMENT_STALE" ||
            err.code === "PAYOUT_REGENERATION_PENDING" ||
            err.code === "PAYOUT_REFUND_NON_TERMINAL" ||
            err.code === "PAYOUT_CORRECTION_PENDING"
          ) {
            skippedStatements.push({ statementId: statement.id, reason: err.code });
            continue;
          }
        }
        failed.push({ statementId: statement.id, error: String(err?.message || err) });
      }
    }
    if (budgetExhausted) break;
  }

  return {
    enabled: true,
    skipped: false,
    monthKey,
    monthsAttempted: monthsToAttempt,
    paid,
    inFlight,
    manualRecovery,
    skippedStatements,
    failed,
    deferred,
    budgetExhausted,
  };
}
