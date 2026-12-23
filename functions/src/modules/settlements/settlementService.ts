import * as crypto from "node:crypto";
import { FieldPath, FieldValue } from "firebase-admin/firestore";
import { db } from "../../core/firebase";
import { captureErrorSnapshot } from "../../core/errors";
import { withSchedulerLock } from "../../core/schedulerLock";
import { getAllInTx } from "../../core/utils/firestoreBatchReads";
import type { StaffCaller } from "../../core/middleware";
import {
  buildSettlementStatement,
  isUnstampedSettlementOrder,
  previousSettlementMonthKey,
  settlementCsv,
  settlementMonthBounds,
  settlementMonthKeyOf,
  settlementStatementId,
  settlementEffectiveAtMsOf,
  statementPaiseOf,
  summarizeSettlementOrders,
  SETTLEMENT_EFFECTIVE_AT_FIELD,
  type SettlementMonthBounds,
  type SettlementStatement,
  type SettlementSource,
  type SettlementPaymentRecord,
} from "./settlementMath";
import { adminAuditLogExpiresAt } from "../audit/auditLog";
import { captureOpsFailure, opsFailureSnapshotId } from "../ops/opsAlerts";

/**
 * Franchise settlement service (owner decision 2026-11-30, cash courier
 * recovery 2026-12-06).
 *
 * One statement per branch per Asia/Kolkata calendar month:
 *
 *   net payable = online collected
 *               - online refunds
 *               - online customer-paid courier fee (the brand keeps it)
 *               - cash courier recovered: customer-paid courier fees on
 *                 completed cash deliveries and branch-UPI counter sales (the
 *                 brand paid the courier, the outlet collected the fee)
 *               - Razorpay gateway fee (2.36% of the online NET after refunds,
 *                 charged to the branch; a refund reverses the fee)
 *               - online brand commission: 5% of the pre-GST net food value
 *               - 18% GST on that online commission
 *               - counter commission: the same 5% + 18% GST on completed cash
 *                 AND completed branch-UPI counter sales, as its own line
 *
 * Cash food money is reported for information: the branch already holds it. Its
 * completed sales carry the separate commission above, which now also covers
 * completed branch-UPI counter sales (the `cashCommission*` names are kept).
 * A regeneration never rewrites history: it creates the next version.
 *
 * Two distinct money paths, and this module only owns the first:
 *  - "Mark as paid" (`markSettlementPaid`) records a reference + date against
 *    the statement's payment history. It MOVES NO MONEY — it is the manual
 *    record for a transfer made outside the app (bank UTR, cheque, cash
 *    voucher).
 *  - Actual payouts are made through the RazorpayX rail:
 *    `payoutService.initiateSettlementPayout` (`POST /settlements/payout`),
 *    which claims the branch-month ledger via `activePayoutId` before it calls
 *    RazorpayX and refuses while a claim is live, while `payoutBlocked` is set,
 *    or while the statement is incomplete/stale. That claim must therefore be
 *    resolved (settled, released, or its stale claim cleared) before a manual
 *    mark-paid is accepted.
 *
 * Reads are scoped here, in the service, because Firestore rules can only see a
 * document's own fields: a brand role reads every branch, a branch owner only
 * the statement's own branch, and everyone else is refused outright.
 */

export const SETTLEMENT_STATEMENTS = "branch_settlements";
export const SETTLEMENT_VERSIONS = "settlement_versions";
export const SETTLEMENT_AUDIT = "admin_audit_logs";
/** M6: one payment ledger per branch and month, independent of statement versions. */
export const SETTLEMENT_PAYMENTS = "settlement_payments";
/**
 * W9-R5-F2: ONE bank reference is ONE payment across the WHOLE estate.
 *
 * The per-branch-month ledger (`SETTLEMENT_PAYMENTS/{branchId}_{monthKey}`) could
 * only prove a reference was unused inside that ONE ledger, so the same UTR
 * entered against two different branches (or two months) was accepted twice and
 * both branches were credited for money the bank sent once. This collection is
 * the global claim: one document per normalised reference, written in the SAME
 * transaction as the payment row, naming the branch/month/statement/date that
 * owns it. A second attempt anywhere else is a 409.
 *
 * Server-only: every client read/write is denied (see firestore.rules), and a
 * document GET needs no index.
 */
export const SETTLEMENT_PAYMENT_REFERENCES = "settlement_payment_references";
export const CAPTURE_REGENERATION = "settlement_capture_regeneration";

/**
 * W3-R5-F3: how long a pending counter hand-over may keep blocking its
 * branch/month before it is dropped with an ops alert.
 *
 * Every generation already rescans, and a published statement clears the
 * entries it counted. An entry that never becomes countable (its order was
 * deleted, or its stored stamp can no longer be matched) would otherwise block
 * the month for ever. The window is measured from the entry's OWN hand-over
 * instant when readable — never from the month close alone — so a hand-over
 * that legitimately lands mid-generation stays blocking and gets rescanned.
 */
export const SETTLEMENT_PENDING_CORRECTION_STALE_DAYS = 45;

const PENDING_CORRECTION_STALE_MS = SETTLEMENT_PENDING_CORRECTION_STALE_DAYS * 24 * 60 * 60 * 1000;

/**
 * Scan limits are CONFIG, never a buried query literal (2026-12-02). A branch
 * month that legitimately exceeded a hard-coded cap used to be stuck for ever:
 * the statement said `complete: false`, `markSettlementPaid` answered 409, and
 * no rescan could change the outcome. Both scans now page by keyset; these
 * bounds only decide when a scan is declared PARTIAL, and any of them can be
 * raised by env (deployment) or by the caller (one known-large branch) without a
 * code change.
 */
export interface SettlementScanLimits {
  /** Rows requested per page, both scans. */
  pageSize: number;
  /** Month-order scan bound: pageSize × maxOrderPages rows of payable totals. */
  maxOrderPages: number;
  /**
   * Unresolved-capture scan bound. That scan only COUNTS blockers, so a missing
   * in-month row cannot hide and the bound can be far larger than the order
   * scan's: it stops a runaway read, it does not limit a real branch.
   */
  maxUnresolvedPages: number;
}

export const DEFAULT_SETTLEMENT_SCAN_LIMITS: Readonly<SettlementScanLimits> = Object.freeze({
  pageSize: 500,
  maxOrderPages: 8, // 4,000 orders per branch/month
  maxUnresolvedPages: 40, // 20,000 unresolved captures per branch
});

/** A positive safe integer from an env string, else the documented default. */
function positiveIntFromEnv(raw: string | undefined, fallback: number): number {
  const value = Number(raw ?? "");
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

/**
 * The limits in force: defaults, then env, then the caller's explicit override.
 * Invalid values are ignored (never coerced to 0, which would read nothing and
 * silently report an empty month).
 */
export function resolveSettlementScanLimits(
  override?: Partial<SettlementScanLimits> | null
): SettlementScanLimits {
  const resolved: SettlementScanLimits = {
    pageSize: positiveIntFromEnv(
      process.env.SETTLEMENT_SCAN_PAGE_SIZE,
      DEFAULT_SETTLEMENT_SCAN_LIMITS.pageSize
    ),
    maxOrderPages: positiveIntFromEnv(
      process.env.SETTLEMENT_SCAN_MAX_ORDER_PAGES,
      DEFAULT_SETTLEMENT_SCAN_LIMITS.maxOrderPages
    ),
    maxUnresolvedPages: positiveIntFromEnv(
      process.env.SETTLEMENT_SCAN_MAX_UNRESOLVED_PAGES,
      DEFAULT_SETTLEMENT_SCAN_LIMITS.maxUnresolvedPages
    ),
  };
  for (const key of ["pageSize", "maxOrderPages", "maxUnresolvedPages"] as const) {
    const value = override?.[key];
    if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
      resolved[key] = value;
    }
  }
  return resolved;
}

/**
 * `orderBy(documentId())`, or null when the datastore exposes no FieldPath (the
 * hermetic test shims). Firestore's default order for an equality-only query is
 * already document id, so the keyset cursor stays correct either way.
 */
function documentIdOrderValue(): any | null {
  const fieldPath: any = FieldPath;
  return typeof fieldPath?.documentId === "function" ? fieldPath.documentId() : null;
}

/**
 * Walks ONE equality-filtered query in keyset order and hands each document to
 * `onPage` exactly once, resuming after the last document of the previous page.
 *
 * `pageSize + 1` documents are requested: an over-sized page proves more rows
 * exist beyond it, so the scan can be declared partial without a second read.
 * The probe row is NOT handed to `onPage` — it opens the next page — so the
 * caller never counts the same row twice.
 *
 * `exhausted: false` means the page bound was reached with rows still unread:
 * the caller must treat its result as a floor, never as the whole set.
 */
async function forEachSettlementPage(
  buildQuery: (limit: number) => any,
  pageSize: number,
  maxPages: number,
  onPage: (docs: any[]) => void
): Promise<boolean> {
  let cursor: any = null;
  for (let page = 0; page < maxPages; page += 1) {
    let query: any = buildQuery(pageSize + 1);
    if (cursor && typeof query?.startAfter === "function") query = query.startAfter(cursor);
    const snapshot: any = await query.get();
    const docs: any[] = Array.isArray(snapshot?.docs) ? snapshot.docs : [];
    onPage(docs.length > pageSize ? docs.slice(0, pageSize) : docs);
    if (docs.length <= pageSize) return true;
    cursor = docs[pageSize - 1];
  }
  return false;
}

/** Roles that may see every branch and change the paid state. */
const BRAND_ROLES = new Set(["brand_owner", "developer"]);
/** Roles that may read their own branch's statements (nothing more). */
const BRANCH_READ_ROLES = new Set(["branch_owner"]);

export class SettlementError extends Error {
  readonly code: string;
  readonly statusCode: number;
  constructor(code: string, message: string, statusCode: number) {
    super(message);
    this.name = "SettlementError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

interface CallerShape extends StaffCaller {
  branchIds?: string[];
}

function isBrand(caller: CallerShape | null | undefined): boolean {
  if (!caller) return false;
  return !!caller.role && BRAND_ROLES.has(caller.role);
}

export function assertBrand(caller: CallerShape | null | undefined, action: string): void {
  if (!caller || !caller.uid) {
    throw new SettlementError(
      "SETTLEMENT_UNAUTHENTICATED",
      `Forbidden: a signed-in brand owner is required to ${action}`,
      401
    );
  }
  if (!isBrand(caller)) {
    throw new SettlementError(
      "SETTLEMENT_FORBIDDEN",
      `Forbidden: only owner and brand roles may ${action}`,
      403
    );
  }
}

function assertReadable(caller: CallerShape | null | undefined): void {
  if (!caller || !caller.uid) {
    throw new SettlementError(
      "SETTLEMENT_UNAUTHENTICATED",
      "Forbidden: a signed-in user is required to read settlements",
      401
    );
  }
  if (isBrand(caller)) return;
  if (caller.role && BRANCH_READ_ROLES.has(caller.role)) return;
  throw new SettlementError(
    "SETTLEMENT_FORBIDDEN",
    "Forbidden: settlements are not readable for this role",
    403
  );
}

/** Branch ids the caller may read, or null for "every branch". */
function readableBranchScope(caller: CallerShape): string[] | null {
  if (isBrand(caller)) return null;
  const held = Array.isArray(caller.branchIds)
    ? caller.branchIds.filter((b): b is string => typeof b === "string" && !!b)
    : [];
  return held;
}

function millisOf(value: unknown, fallback: number): number {
  const candidate = value as { toMillis?: () => number; toDate?: () => Date };
  if (candidate && typeof candidate.toMillis === "function") {
    const ms = Number(candidate.toMillis());
    if (Number.isFinite(ms)) return ms;
  }
  if (candidate && typeof candidate.toDate === "function") {
    const ms = candidate.toDate().getTime();
    if (Number.isFinite(ms)) return ms;
  }
  const raw = Number(value);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

/**
 * ONE query key: the server-normalised numeric `settlementEffectiveAtMs`.
 * Rows without it are NOT guessed at; the completeness probe below counts them
 * for the month and keeps the statement incomplete until the reviewed staging
 * backfill stamps them. Both bounds are numeric, and the composite index covers
 * (branchId, settlementEffectiveAtMs).
 */
const SETTLEMENT_TIME_FIELD = SETTLEMENT_EFFECTIVE_AT_FIELD;

/**
 * Pages the single canonical field in keyset order, de-duplicates by doc id,
 * filters to the month, and declares the scan partial when the configured page
 * bound is reached with rows still unread. Later-month orders are excluded by
 * the query itself and cannot consume the cap.
 */
async function readBranchMonthOrders(
  branchId: string,
  month: SettlementMonthBounds,
  limits: SettlementScanLimits
): Promise<{ orders: any[]; truncated: boolean }> {
  const byId = new Map<string, any>();
  const orderCap = limits.pageSize * limits.maxOrderPages;

  const exhausted = await forEachSettlementPage(
    (limit) =>
      db
        .collection("orders")
        .where("branchId", "==", branchId)
        .where(SETTLEMENT_TIME_FIELD, ">=", month.startMs)
        .where(SETTLEMENT_TIME_FIELD, "<", month.endMs)
        .orderBy(SETTLEMENT_TIME_FIELD, "asc")
        .limit(limit),
    limits.pageSize,
    limits.maxOrderPages,
    (docs) => {
      for (const doc of docs) {
        if (!byId.has(doc.id)) {
          byId.set(doc.id, { id: doc.id, ...(typeof doc.data === "function" ? doc.data() : {}) });
        }
      }
    }
  );

  const eligible = [...byId.values()].filter((order) => {
    const at = settlementEffectiveAtMsOf(order);
    return Number.isFinite(at) && at >= month.startMs && at < month.endMs;
  });
  return {
    orders: eligible.slice(0, orderCap),
    // Either the page bound was reached with more rows waiting, or the eligible
    // rows themselves overflow the cap. Both mean "a floor, not the month".
    truncated: !exhausted || eligible.length > orderCap,
  };
}

/**
 * M7/R5-F1/F2: the completeness probe for un-stamped legacy orders.
 *
 * The canonical month query can only see rows that carry `settlementEffectiveAtMs`.
 * A legacy row without the stamp is therefore invisible to it — and a statement
 * built only from that query would report `complete: true` while quietly
 * omitting real money. Firestore cannot query "field is missing", so this probe
 * scans `createdAt` windows and counts the money-bearing rows that have no
 * readable stamp. The count is injected into the statement summary and forces
 * `complete: false` with an explicit note.
 *
 * TWO windows (W2-R5-F2):
 *  - the statement month itself (an un-stamped row created in the month);
 *  - the calendar month BEFORE it (a legacy row created then and captured
 *    during the statement month). Without the second window a later month
 *    reported `complete: true` while that money was missing from both the
 *    canonical query and the probe.
 * The prior window is exactly one month, so the scan volume is bounded by a
 * month of orders (the same order of magnitude as the canonical scan). A branch
 * whose monthly volume already overflows the probe bound is a branch the
 * canonical scan truncates too: its statement is incomplete either way.
 *
 * Two encodings per window: `createdAt` is a Firestore Timestamp on
 * server-written rows, but older/migrated rows can carry an ISO string. A single
 * range query can only match one of those types, so both are scanned. The same
 * applies to the `placedAt` FALLBACK for rows that have no `createdAt` at all
 * (a range query on a missing field matches nothing), so `placedAt` is probed
 * with both encodings as well and every hit is de-duplicated by doc id. The same
 * page bound as the unresolved-capture scan applies; hitting it means the count
 * is a floor and the statement stays incomplete.
 */
export async function readLegacyUnstampedOrderCount(
  branchId: string,
  month: SettlementMonthBounds,
  limits: SettlementScanLimits
): Promise<{ count: number; truncated: boolean }> {
  const ids = new Set<string>();

  const probe = async (
    field: "createdAt" | "placedAt",
    lower: string | Date | null,
    upper: string | Date
  ): Promise<boolean> =>
    forEachSettlementPage(
      (limit) => {
        // `lower === null` is the open-ended "created before" bound (Firestore
        // allows a single range field, so it is the only inequality there).
        let query: any = db
          .collection("orders")
          .where("branchId", "==", branchId)
          .where(field, "<", upper);
        if (lower !== null) query = query.where(field, ">=", lower);
        // Firestore requires the FIRST orderBy to be the range field; the
        // implicit document-id tiebreaker keeps the keyset cursor exact across
        // rows that share a millisecond.
        return query.orderBy(field, "asc").limit(limit);
      },
      limits.pageSize,
      limits.maxUnresolvedPages,
      (docs) => {
        for (const doc of docs) {
          const data = typeof doc.data === "function" ? doc.data() : null;
          if (!data) continue;
          if (isUnstampedSettlementOrder({ id: doc.id, ...data })) ids.add(doc.id);
        }
      }
    );

  const monthLower = new Date(month.startMs);
  const monthUpper = new Date(month.endMs);
  const priorLower = new Date(previousSettlementMonthBounds(month).startMs);
  // `placedAt` is probed as well: a range query on `createdAt` silently skips a
  // legacy row that has NO `createdAt` (the canonical unresolved-capture scan
  // already carries exactly this fallback). Rows with neither field are still
  // unprovable - Firestore cannot query "field is missing" - and stay covered
  // by the reviewed settlement backfill.
  const settlements = await Promise.all([
    probe("createdAt", monthLower, monthUpper),
    probe("createdAt", monthLower.toISOString(), monthUpper.toISOString()),
    probe("createdAt", priorLower, monthLower),
    probe("createdAt", priorLower.toISOString(), monthLower.toISOString()),
    probe("placedAt", monthLower, monthUpper),
    probe("placedAt", monthLower.toISOString(), monthUpper.toISOString()),
    probe("placedAt", priorLower, monthLower),
    probe("placedAt", priorLower.toISOString(), monthLower.toISOString()),
  ]);
  return { count: ids.size, truncated: settlements.some((exhausted) => !exhausted) };
}

/** The month before `month`, for the prior-created completeness probe. */
function previousSettlementMonthBounds(month: SettlementMonthBounds): SettlementMonthBounds {
  // Asia/Kolkata months are contiguous, so the prior month ends exactly where
  // this one starts; `startMs` is derived by the same month maths (no DST).
  const startMs = settlementMonthBounds(
    previousSettlementMonthKey(settlementMonthKeyOf(month.startMs + 1))
  ).startMs;
  return { startMs, endMs: month.startMs };
}

/**
 * Unresolved captures carry NO numeric month key, so the canonical month query
 * cannot see them. Count them separately and inject the count into the statement:
 * the statement is never complete (and never payable) while one exists. We never
 * guess a month for these rows.
 *
 * SEMANTICS (honest): this is a BRANCH-WIDE backlog count — every unresolved
 * capture for the branch, whatever its creation month — not a month-bounded
 * one. A month bound would need a numeric creation-month field on the row, and
 * no such field exists; inventing one (a new write path on the hot capture
 * lane) to save reads would trade money truth for cost. The conservative
 * direction is deliberate: a later-month row keeps THIS statement incomplete
 * rather than risking a payable statement on partial money.
 *
 * The count is an aggregation (one read per 1,000 matching index entries),
 * not a materialisation. Datastores without `.count()` keep the previous full
 * keyset scan, which filters to rows created on or before the statement month
 * end in code; the aggregation is a superset of that scan (it also counts
 * later-created rows), which can only make a statement MORE incomplete, never
 * wrongly payable.
 */
export async function readUnresolvedCaptureCount(
  branchId: string,
  month: SettlementMonthBounds,
  limits: SettlementScanLimits
): Promise<{ count: number; truncated: boolean }> {
  const base: any = db
    .collection("orders")
    .where("branchId", "==", branchId)
    .where("settlementCaptureUnresolved", "==", true);
  if (base && typeof base.count === "function") {
    try {
      // CONSERVATIVE: deliberately NO month bound. A `createdAt <` range filter
      // silently excludes legacy rows whose createdAt is a string or missing,
      // while the paged scan below counts those rows. The aggregation could
      // therefore report 0 and make a statement payable with an unresolved
      // capture still open. Counting every unresolved capture for the branch
      // can only keep a statement MORE incomplete, never wrongly payable.
      const aggregate: any = await base.count().get();
      const total = Number(aggregate?.data?.()?.count);
      if (Number.isFinite(total)) {
        return { count: Math.max(0, Math.floor(total)), truncated: false };
      }
    } catch {
      // A failing aggregation falls through to the paged scan below.
    }
  }

  let count = 0;
  const documentId = documentIdOrderValue();

  const exhausted = await forEachSettlementPage(
    (limit) => {
      const query: any = db
        .collection("orders")
        .where("branchId", "==", branchId)
        .where("settlementCaptureUnresolved", "==", true);
      // Keyset order is document id; without an explicit sort a datastore may
      // pick any, and a cursor into a different order skips rows silently.
      return (documentId ? query.orderBy(documentId) : query).limit(limit);
    },
    limits.pageSize,
    limits.maxUnresolvedPages,
    (docs) => {
      for (const doc of docs) {
        const d: any = typeof doc.data === "function" ? doc.data() : null;
        let created = millisOf(d?.createdAt, NaN);
        if (!Number.isFinite(created) && typeof d?.createdAt === "string") {
          created = Date.parse(d.createdAt);
        }
        if (!Number.isFinite(created) && typeof d?.placedAt === "string") {
          created = Date.parse(d.placedAt);
        }
        // Creation month on or before the statement month. Unknown creation is
        // counted conservatively; no month is ever guessed for the capture itself.
        if (!Number.isFinite(created) || created <= 0 || created < month.endMs) count += 1;
      }
    }
  );

  return { count, truncated: !exhausted };
}

/** M6: the branch/month ledger, shared by every statement version. */
export interface PaymentLedger {
  settledNetPaise: number;
  payments: SettlementPaymentRecord[];
}

export async function readPaymentLedger(branchId: string, monthKey: string): Promise<PaymentLedger> {
  const ref = db.collection(SETTLEMENT_PAYMENTS).doc(`${branchId}_${monthKey}`);
  const snap: any = await ref.get();
  const data = snap && snap.exists ? (snap.data() as any) : null;
  return {
    settledNetPaise: Number(data?.settledNetPaise) || 0,
    payments: Array.isArray(data?.payments) ? (data.payments as SettlementPaymentRecord[]) : [],
  };
}

async function nextVersion(branchId: string, monthKey: string): Promise<number> {
  const id = `${branchId}_${monthKey}`;
  const ref = db.collection(SETTLEMENT_VERSIONS).doc(id);
  let version = 0;
  if (db && typeof (db as any).runTransaction === "function") {
    await (db as any).runTransaction(async (tx: any) => {
      const snap = await tx.get(ref);
      const data = (snap && snap.exists ? snap.data() : null) as any;
      version = Math.max(0, Number(data?.latestVersion) || 0) + 1;
      tx.set(
        ref,
        {
          branchId,
          monthKey,
          latestVersion: version,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    });
    return version;
  }
  throw new SettlementError(
    "SETTLEMENT_NO_TRANSACTION",
    "Settlements require a transactional datastore; no statement was written",
    503
  );
}

export interface GenerateSettlementInput {
  branchId: string;
  monthKey: string;
  caller: CallerShape | null | undefined;
  source: SettlementSource;
  now?: number;
  /** Scheduler batches set this; an owner request must not. */
  branchNameHint?: string;
  /**
   * Scheduler batches: a branch with no fee due and no trade in the month gets
   * no document at all (nothing to read, nothing to explain). An explicit
   * owner/brand request always gets its statement, even a zero one.
   */
  omitWhenEmpty?: boolean;
  /**
   * Scan bounds for this run. Defaults come from `DEFAULT_SETTLEMENT_SCAN_LIMITS`
   * (env-overridable); pass an override to raise them for one known-large branch
   * — the recovery path for a month whose totals exceeded the default cap.
   */
  scanLimits?: Partial<SettlementScanLimits>;
}

/** Bounded abort-and-rescan attempts when a hand-over lands mid-generation. */
export const SETTLEMENT_SCAN_RETRY_LIMIT = 3;

/**
 * Classify a versions doc's `pendingCorrections` (cash/counter-UPI hand-overs
 * recorded transactionally in `settlement_versions/{branch}_{month}`) against
 * THIS scan. An entry is included only when the scanned copy of the order
 * already carries the exact completion stamp the hand-over wrote — meaning
 * the scan saw the post-hand-over doc and counted it. Anything else (order
 * absent from the scan, or scanned pre-hand-over) blocks publication: the
 * caller aborts and rescans instead of publishing a statement that silently
 * omits a completed sale with no audit row.
 */
export function classifySettlementPendingCorrections(
  pending: unknown,
  scannedOrders: readonly any[]
): { includedOrderIds: string[]; blockingOrderIds: string[] } {
  const includedOrderIds: string[] = [];
  const blockingOrderIds: string[] = [];
  if (!pending || typeof pending !== "object" || Array.isArray(pending)) {
    return { includedOrderIds, blockingOrderIds };
  }
  const byId = new Map<string, any>();
  for (const order of scannedOrders || []) {
    const id = String((order as any)?.id ?? (order as any)?.orderId ?? "");
    if (id) byId.set(id, order);
  }
  for (const [key, raw] of Object.entries(pending as Record<string, any>)) {
    const entry = raw && typeof raw === "object" ? raw : {};
    const orderId = String(entry.orderId || key || "");
    if (!orderId) continue;
    const stampField = entry.tender === "counter_upi" ? "counterUpiCompletedAtMs" : "cashCompletedAtMs";
    const scanned = byId.get(orderId);
    const scannedStamp = Number(scanned?.[stampField]);
    const entryStamp = Number(entry.completedAtMs);
    if (
      scanned &&
      Number.isFinite(scannedStamp) &&
      scannedStamp > 0 &&
      Number.isFinite(entryStamp) &&
      scannedStamp === entryStamp
    ) {
      includedOrderIds.push(orderId);
    } else {
      blockingOrderIds.push(orderId);
    }
  }
  return { includedOrderIds, blockingOrderIds };
}

/** Outcome of classifying pending hand-overs against one scan, with expiry. */
export interface SettlementPendingResolution {
  /** Entries the scan already counted — discharged by this publication. */
  includedOrderIds: string[];
  /** Entries still blocking: the publication must abort and rescan. */
  blockingOrderIds: string[];
  /** Entries that can never be discharged; cleared with an ops alert. */
  droppedOrderIds: string[];
}

/** The instant a pending entry was recorded, if it carries a readable one. */
function pendingCorrectionRecordedAtMs(entry: any): number {
  const raw = entry?.completedAtMs ?? entry?.createdAtMs;
  const value = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(value) && value > 0 ? value : NaN;
}

/**
 * W3-R5-F3: `classifySettlementPendingCorrections` plus expiry, so a stale
 * entry cannot block a branch/month for ever.
 *
 * An entry is DROPPED (and the caller alerts ops) when:
 *  - its order document no longer exists — no rescan can ever produce it, and a
 *    deleted order carries no money to settle; or
 *  - it is older than `SETTLEMENT_PENDING_CORRECTION_STALE_DAYS`, measured from
 *    its own hand-over stamp (from the month close only when the stamp is
 *    unreadable). A hand-over landing mid-generation has a fresh stamp and
 *    therefore keeps blocking until a rescan counts it.
 *
 * `expireStale: false` (a truncated scan) keeps every existing order's entry:
 * the bounded scan is already flagged incomplete and a wider rescan may still
 * count it. A deleted order is always dropped — it cannot be rescanned.
 */
export async function resolveSettlementPendingCorrections(
  pending: unknown,
  scannedOrders: readonly any[],
  month: { endMs: number },
  now: number,
  orderExists: (orderId: string) => Promise<boolean>,
  opts?: { expireStale?: boolean }
): Promise<SettlementPendingResolution> {
  const { includedOrderIds, blockingOrderIds } =
    classifySettlementPendingCorrections(pending, scannedOrders);
  const resolution: SettlementPendingResolution = {
    includedOrderIds,
    blockingOrderIds: [],
    droppedOrderIds: [],
  };
  if (!pending || typeof pending !== "object" || Array.isArray(pending)) return resolution;
  const expireStale = opts?.expireStale !== false;
  const entriesByOrderId = new Map<string, any>();
  for (const [key, raw] of Object.entries(pending as Record<string, any>)) {
    const orderId = String((raw as any)?.orderId || key || "");
    if (orderId && !entriesByOrderId.has(orderId)) entriesByOrderId.set(orderId, raw);
  }
  for (const orderId of blockingOrderIds) {
    if (!(await orderExists(orderId))) {
      resolution.droppedOrderIds.push(orderId);
      continue;
    }
    if (expireStale && Number.isFinite(now)) {
      const recordedAt = pendingCorrectionRecordedAtMs(entriesByOrderId.get(orderId));
      const windowStart = Number.isFinite(recordedAt) ? recordedAt : Number(month?.endMs) || 0;
      if (windowStart > 0 && now - windowStart > PENDING_CORRECTION_STALE_MS) {
        resolution.droppedOrderIds.push(orderId);
        continue;
      }
    }
    resolution.blockingOrderIds.push(orderId);
  }
  return resolution;
}

// Serialize all publications for the same branch/month, including retries.
// An older scan which began before a capture move must finish before its
// compensating publication; it must not supersede the repaired statement.
export function withSettlementPublicationLock<T>(branchId: string, monthKey: string, run: () => Promise<T>) {
  return withSchedulerLock(`settlement-publish-${branchId}_${monthKey}`, 10 * 60_000, run, "strict-operation");
}

export async function generateSettlementStatementLocked(input: GenerateSettlementInput) {
  assertBrand(input.source === "scheduler" ? { uid: "scheduler", role: "brand_owner" } : input.caller, "generate statements");
  const result = await withSettlementPublicationLock(input.branchId, input.monthKey, () => generateSettlementStatement(input));
  if (!result.ran) throw new SettlementError("SETTLEMENT_PUBLICATION_BUSY", "Statement publication already in progress; retry shortly", 409);
  return result.result ?? null;
}

/**
 * Builds and stores ONE statement for a branch and month. Only brand roles may
 * call it. The month must already have closed (a live month would settle on
 * half-formed numbers). Returns null only in the `omitWhenEmpty` case.
 */
export async function generateSettlementStatement(
  input: GenerateSettlementInput
): Promise<SettlementStatement | null> {
  // A cash/counter-UPI hand-over that lands after the scan but before the
  // publish transaction leaves a pending-correction stamp in the versions doc;
  // the attempt below then aborts with SETTLEMENT_SCAN_CHANGED instead of
  // publishing an omission. Rescan (still under the publication lock when
  // called via generateSettlementStatementLocked) so the retry counts it.
  for (let attempt = 0; attempt < SETTLEMENT_SCAN_RETRY_LIMIT; attempt += 1) {
    try {
      return await generateSettlementStatementAttempt(input);
    } catch (err: any) {
      if (err?.code !== "SETTLEMENT_SCAN_CHANGED" || attempt >= SETTLEMENT_SCAN_RETRY_LIMIT - 1) throw err;
    }
  }
  throw new SettlementError(
    "SETTLEMENT_SCAN_CHANGED",
    "Settlement scan changed mid-generation repeatedly; no statement was written — retry shortly",
    409
  );
}

async function generateSettlementStatementAttempt(
  input: GenerateSettlementInput
): Promise<SettlementStatement | null> {
  const { branchId, monthKey, caller, source } = input;
  const now = typeof input.now === "number" && Number.isFinite(input.now) ? input.now : Date.now();
  const scanLimits = resolveSettlementScanLimits(input.scanLimits);
  assertBrand(source === "scheduler" ? { uid: "scheduler", role: "brand_owner" } : caller, "generate statements");

  if (!branchId) {
    throw new SettlementError("SETTLEMENT_BRANCH_REQUIRED", "branchId is required", 400);
  }
  let month: SettlementMonthBounds;
  try {
    month = settlementMonthBounds(monthKey);
  } catch {
    throw new SettlementError(
      "SETTLEMENT_BAD_MONTH",
      `Cannot settle ${JSON.stringify(monthKey)}: expected a YYYY-MM calendar month`,
      400
    );
  }
  if (now < month.endMs) {
    throw new SettlementError(
      "SETTLEMENT_MONTH_OPEN",
      `${monthKey} has not closed yet — a running month cannot be settled`,
      409
    );
  }

  const branchRef = db.collection("branches").doc(branchId);
  const branchSnap = await branchRef.get();
  if (!branchSnap.exists) {
    throw new SettlementError(
      "SETTLEMENT_BRANCH_UNKNOWN",
      `Cannot settle branch ${branchId}: no such branch`,
      404
    );
  }
  const branchData = (branchSnap.data() || {}) as any;

  const { orders, truncated } = await readBranchMonthOrders(branchId, month, scanLimits);
  const summary = summarizeSettlementOrders(orders, { branchId, ...month }, { truncated });
  const unresolved = await readUnresolvedCaptureCount(branchId, month, scanLimits);
  summary.captureUnresolved = unresolved.count;
  summary.unresolvedTruncated = unresolved.truncated;
  // R5-F1: un-stamped legacy rows are invisible to the canonical month query.
  // Count them for this branch/month so the statement can never claim to be
  // complete while their money is missing.
  const legacyUnstamped = await readLegacyUnstampedOrderCount(branchId, month, scanLimits);
  summary.legacyUnstampedOrders = legacyUnstamped.count;
  summary.legacyUnstampedTruncated = legacyUnstamped.truncated;

  // W2-R5-F5: the flat/monthly branch fee model is retired — statements charge
  // commission only. No fee is resolved here, so no branch/monthly fee is read
  // and no uncharged "fee applicability" is reported on the statement.
  const traded = summary.onlineOrders > 0 || summary.cashOrders > 0 || summary.branchUpiOrders > 0;

  // Mid-flight hand-over guard (cheap single-doc peek): a pending correction
  // whose stamp this scan does not carry must rescan, never publish/omit.
  // The publish transaction below re-checks authoritatively under contention.
  const pendingPeekRef = db.collection(SETTLEMENT_VERSIONS).doc(`${branchId}_${monthKey}`);
  const pendingPeekSnap: any = await pendingPeekRef.get();
  const pendingPeekData = pendingPeekSnap?.exists ? (pendingPeekSnap.data() as any) : null;
  const readPeekOrderExists = async (orderId: string): Promise<boolean> => {
    const snap: any = await db.collection("orders").doc(orderId).get();
    return !!(snap && snap.exists);
  };
  const peekClass = await resolveSettlementPendingCorrections(
    pendingPeekData?.pendingCorrections,
    orders,
    month,
    now,
    readPeekOrderExists,
    { expireStale: !truncated }
  );
  // A truncated scan cannot be fixed by rescanning with the same bounds: the
  // blocking hand-over may sit beyond the cap forever. Publish the honest
  // incomplete floor instead (truncation already blocks payment) and retain
  // the pending entry below for a later, wider rescan — never abort forever.
  if (peekClass.blockingOrderIds.length > 0 && !truncated) {
    throw new SettlementError(
      "SETTLEMENT_SCAN_CHANGED",
      `A counter hand-over completed during generation for ${branchId} ${monthKey} (orders ${peekClass.blockingOrderIds.join(", ")}); rescanning before publishing`,
      409
    );
  }

  // A truncated scan is a floor, never proof of an empty month: trades beyond
  // the cap are unseen, so omitting here would silently skip the branch. An
  // un-stamped legacy row (or a truncated probe) is the same hazard: the branch
  // has money in the month even though the canonical query saw no order.
  //
  // W4-R5-F1: an ambiguous row is a blocker that contributes to NO trade
  // counter (an unplaceable online lane increments neither `onlineOrders` nor
  // `cashOrders`/`branchUpiOrders`; an unreadable cash total is excluded from
  // the totals). If the month's only row is ambiguous, `traded` is false and
  // omitting would file nothing at all — the scheduler would record `null` as
  // "no blocker" and the money would never reach a statement or ops. Both
  // ambiguity counts therefore force the (incomplete) statement to publish.
  const ambiguousBlocker =
    Math.max(0, Number(summary.onlineLaneAmbiguousOrders) || 0) > 0 ||
    Math.max(0, Number(summary.onlineAmountUnreadableOrders) || 0) > 0 ||
    Math.max(0, Number(summary.cashAmountAmbiguousOrders) || 0) > 0;
  if (
    input.omitWhenEmpty &&
    !truncated &&
    !traded &&
    !ambiguousBlocker &&
    !unresolved.count &&
    !unresolved.truncated &&
    !legacyUnstamped.count &&
    !legacyUnstamped.truncated
  ) {
    return null;
  }

  // The ledger, version counter, statement and previous-version `current`
  // flags are all published in ONE transaction. A payment that lands between
  // the read and the write therefore cannot be silently overwritten.
  const ledgerRef = db.collection(SETTLEMENT_PAYMENTS).doc(`${branchId}_${monthKey}`);
  const versionsRef = db.collection(SETTLEMENT_VERSIONS).doc(`${branchId}_${monthKey}`);
  let statement: SettlementStatement | undefined;
  // Stale entries cleared by this publication (the transaction cannot alert).
  let droppedPendingOrderIds: string[] = [];
  await (db as any).runTransaction(async (tx: any) => {
    const [ledgerSnap, versionsSnap]: any[] = await Promise.all([
      tx.get(ledgerRef),
      tx.get(versionsRef),
    ]);
    const ledgerData = ledgerSnap && ledgerSnap.exists ? (ledgerSnap.data() as any) : null;
    const versionsData = versionsSnap?.exists ? (versionsSnap.data() as any) : null;
    // Authoritative mid-flight check: this transaction already read the
    // versions doc, so a hand-over committing after the peek changes it and
    // Firestore retries this callback onto the fresh snapshot — which then
    // aborts here (before any write) and the wrapper rescans with the sale
    // counted. Included entries are cleared below in the same publish write.
    const pendingClass = await resolveSettlementPendingCorrections(
      versionsData?.pendingCorrections,
      orders,
      month,
      now,
      async (orderId: string) => {
        const snap: any = await tx.get(db.collection("orders").doc(orderId));
        return !!(snap && snap.exists);
      },
      { expireStale: !truncated }
    );
    // Same truncation rule as the peek above: on a truncated scan, publish the
    // flagged incomplete floor and retain the entry (remainingPending) rather
    // than aborting every rescan with the same bounds.
    if (pendingClass.blockingOrderIds.length > 0 && !truncated) {
      throw new SettlementError(
        "SETTLEMENT_SCAN_CHANGED",
        `A counter hand-over completed during generation for ${branchId} ${monthKey} (orders ${pendingClass.blockingOrderIds.join(", ")}); rescanning before publishing`,
        409
      );
    }
    const dischargedOrderIds = new Set(pendingClass.includedOrderIds);
    const droppedOrderIds = new Set(pendingClass.droppedOrderIds);
    droppedPendingOrderIds = pendingClass.droppedOrderIds;
    const remainingPending: Record<string, unknown> = {};
    if (versionsData?.pendingCorrections && typeof versionsData.pendingCorrections === "object") {
      for (const [pendingId, pendingEntry] of Object.entries(versionsData.pendingCorrections)) {
        // W3-R5-F3: match on the ENTRY's orderId (what the classifier reports),
        // never on the map key alone — a legacy entry keyed by a different id
        // was never cleared and blocked its month for ever.
        const entryOrderId = String((pendingEntry as any)?.orderId || pendingId || "");
        if (dischargedOrderIds.has(entryOrderId)) continue;
        if (droppedOrderIds.has(entryOrderId)) continue;
        remainingPending[pendingId] = pendingEntry;
      }
    }
    const version =
      Math.max(0, Number(versionsSnap?.exists ? (versionsSnap.data() as any)?.latestVersion : 0) || 0) + 1;
    statement = buildSettlementStatement({
      branchId,
      branchName: String(branchData?.name || "").trim() || input.branchNameHint || branchId,
      monthKey,
      month,
      version,
      summary,
      generatedAtMs: now,
      generatedBy: String(caller?.email || caller?.uid || input.source),
      source,
      monthClosed: true,
      now,
      priorSettledNetPaise: Number(ledgerData?.settledNetPaise) || 0,
      priorPaymentRecords: Array.isArray(ledgerData?.payments) ? ledgerData.payments : [],
    });
    if (pendingClass.droppedOrderIds.length > 0) {
      // W3-R5-F3: the entry was cleared rather than left blocking for ever.
      // The statement still publishes; the dropped ids go to ops (below).
      statement.notes.push(
        `${pendingClass.droppedOrderIds.length} pending counter hand-over(s) could not be matched to a scanned order and were cleared from this month's pending list; reconcile the affected orders manually.`
      );
    }
    // ALL reads first: Firestore rejects any tx.get() after a tx.set().
    // The cycle-9 500 was exactly this error when a month had prior versions.
    // Prior versions are retired by known document id in ONE batched read,
    // not one tx.get() per version inside the money transaction.
    const priorRefs: any[] = [];
    for (let prior = 1; prior < version; prior += 1) {
      priorRefs.push(db.collection(SETTLEMENT_STATEMENTS).doc(settlementStatementId(branchId, monthKey, prior)));
    }
    const priorSnaps = await getAllInTx(tx, priorRefs);
    const priorToRetire: any[] = [];
    for (let index = 0; index < priorSnaps.length; index += 1) {
      const priorSnap: any = priorSnaps[index];
      const priorNet = priorSnap?.data?.()?.netPayablePaise;
      if (index === priorRefs.length - 1 && Number.isSafeInteger(priorNet)) {
        statement.netAdjustmentPaise = statement.netPayablePaise - (priorNet as number);
      }
      if (priorSnap && priorSnap.exists && (priorSnap.data() as any)?.current !== false) {
        priorToRetire.push(priorRefs[index]);
      }
    }
    tx.set(versionsRef, {
      branchId,
      monthKey,
      latestVersion: version,
      updatedAt: FieldValue.serverTimestamp(),
      // Pending hand-overs this scan already counted are discharged by this
      // publication; anything else stays for the next attempt/generation.
      ...(versionsData?.pendingCorrections ? { pendingCorrections: remainingPending } : {}),
    }, { merge: true });
    tx.set(db.collection(SETTLEMENT_STATEMENTS).doc(statement.id), statement);
    // Retire earlier versions deterministically by known document IDs.
    for (const priorRef of priorToRetire) {
      tx.set(priorRef, { current: false }, { merge: true });
    }
  });

  await writeSettlementAudit(caller, "settlement_generated", statement!.id, {
    branchId,
    monthKey,
    version: statement!.version,
    netPayablePaise: statement!.netPayablePaise,
    outstandingPaise: statement!.outstandingPaise,
    source,
  });
  if (droppedPendingOrderIds.length > 0) {
    // Best effort and never throws: the statement is already published, and a
    // failed alert must not turn a completed settlement into an error.
    await captureOpsFailure({
      snapshotId: opsFailureSnapshotId(
        "settlement_pending_correction_dropped",
        `${branchId}_${monthKey}`
      ),
      message:
        `${droppedPendingOrderIds.length} pending counter hand-over(s) for ${branchId} ${monthKey} ` +
        "could not be matched to a scanned order and were cleared; reconcile the orders manually",
      context: {
        branchId,
        monthKey,
        orderIds: droppedPendingOrderIds.slice(0, 20),
        staleAfterDays: SETTLEMENT_PENDING_CORRECTION_STALE_DAYS,
      },
      severity: "high",
    });
  }
  return statement!;
}

async function writeSettlementAudit(
  caller: CallerShape | null | undefined,
  action: string,
  statementId: string,
  metadata: Record<string, unknown>
): Promise<void> {
  try {
    await db.collection(SETTLEMENT_AUDIT).add({
      actorUid: caller?.uid ?? null,
      actorEmail: caller?.email ?? null,
      action,
      targetType: "settlement",
      targetId: statementId,
      metadata,
      createdAt: FieldValue.serverTimestamp(),
      expiresAt: adminAuditLogExpiresAt(),
    });
  } catch (err: any) {
    // The statement is already stored; a logging failure must not undo it.
    console.warn("[Settlements] audit write failed:", err?.message || err);
  }
}

export function asStatement(data: any): SettlementStatement | null {
  if (!data || typeof data !== "object") return null;
  if (!data.id || !data.branchId || !data.monthKey) return null;
  // A stored document, not a built statement: rows written before a column
  // existed carry no such field, and every reader must see 0 rather than
  // undefined (or NaN, once a CSV or a sum touches it). Those statements
  // deducted nothing for the missing line, so 0 is the true figure — including
  // for the 2026-12-06 cash-commission and gateway-fee columns. The stored
  // `netPayablePaise` is NOT recomputed: an immutable statement keeps the net
  // it was issued with.
  return {
    ...data,
    cashCourierFeePaise: statementPaiseOf(data.cashCourierFeePaise),
    gatewayFeePaise: statementPaiseOf(data.gatewayFeePaise),
    cashCommissionBasePaise: statementPaiseOf(data.cashCommissionBasePaise),
    cashCommissionPaise: statementPaiseOf(data.cashCommissionPaise),
    cashCommissionGstPaise: statementPaiseOf(data.cashCommissionGstPaise),
    cashCommissionTotalPaise: statementPaiseOf(data.cashCommissionTotalPaise),
    // Legacy minimal docs were accepted without these; default safely so CSV
    // and other readers never throw on `new Date(undefined)` / `notes.join`.
    generatedAtMs: millisOf(data.generatedAtMs, 0),
    notes: Array.isArray(data.notes) ? data.notes : [],
  } as SettlementStatement;
}

async function* pages(query: FirebaseFirestore.Query, size = 500) {
  // Firestore's default order without an explicit sort is document ID.
  const base = query.limit(size);
  let cursor: FirebaseFirestore.QueryDocumentSnapshot | undefined;
  do {
    const { docs } = await (cursor ? base.startAfter(cursor) : base).get();
    yield* docs;
    cursor = docs.length === size ? docs[docs.length - 1] : undefined;
  } while (cursor);
}

function branchSafe(statement: SettlementStatement): SettlementStatement {
  const { manuallyResolvedCaptures: _internal, ...rest } = statement;
  return {
    ...rest,
    generatedBy: "Brand team",
    notes: statement.complete === false ? ["This statement is under review. Contact the brand team for details."] : [],
    payments: (statement.payments ?? []).map(({ reference, paidAtMs, settledNetPaise }) => ({
      reference, paidAtMs, settledNetPaise, recordedBy: "Brand team", recordedByEmail: null, note: null,
    })),
  };
}

export interface ListSettlementsInput {
  caller: CallerShape | null | undefined;
  monthKey: string;
  branchId?: string;
  allVersions?: boolean;
}

/**
 * Statements for a month, newest version per branch unless `allVersions`.
 * A branch owner sees only their own branches; a brand role sees every branch.
 */
export async function listSettlements(
  input: ListSettlementsInput
): Promise<SettlementStatement[]> {
  assertReadable(input.caller);
  const caller = input.caller!;
  try {
    settlementMonthBounds(input.monthKey);
  } catch {
    throw new SettlementError(
      "SETTLEMENT_BAD_MONTH",
      `Cannot list ${JSON.stringify(input.monthKey)}: expected a YYYY-MM calendar month`,
      400
    );
  }

  const scope = readableBranchScope(caller);
  if (scope !== null && scope.length === 0) {
    throw new SettlementError(
      "SETTLEMENT_FORBIDDEN",
      "Forbidden: this account holds no branch, so there is nothing to settle",
      403
    );
  }
  if (scope !== null && input.branchId && !scope.includes(input.branchId)) {
    throw new SettlementError(
      "SETTLEMENT_FORBIDDEN",
      "Forbidden: that branch is outside your assigned branches",
      403
    );
  }

  const query = db.collection(SETTLEMENT_STATEMENTS).where("monthKey", "==", input.monthKey);
  const byBranch = new Map<string, SettlementStatement[]>();
  for await (const doc of pages(query)) {
    const statement = asStatement(typeof doc.data === "function" ? doc.data() : null);
    if (!statement) continue;
    if (scope !== null && !scope.includes(statement.branchId)) continue;
    if (input.branchId && statement.branchId !== input.branchId) continue;
    const list = byBranch.get(statement.branchId) || [];
    if (input.allVersions || !list.length || Number(statement.version) > Number(list[0].version)) {
      if (!input.allVersions) list.length = 0;
      list.push(scope === null ? statement : branchSafe(statement));
    }
    byBranch.set(statement.branchId, list);
  }

  const selected: SettlementStatement[] = [];
  for (const [, list] of byBranch) {
    list.sort((a, b) => Number(b.version) - Number(a.version));
    if (input.allVersions) selected.push(...list);
    else if (list.length > 0) selected.push(list[0]);
  }

  return selected.sort(
    (a, b) => a.branchName.localeCompare(b.branchName) || Number(b.version) - Number(a.version)
  );
}

export interface MarkSettlementPaidInput {
  statementId: string;
  reference: string;
  paidOn: string;
  note?: string;
  /**
   * M6: the signed net this payment settles. Defaults to the statement's net
   * payable, which is what "mark as paid" has always meant. Override only for a
   * true part-payment so a regeneration exposes exactly the unpaid delta.
   */
  settledNetPaise?: number;
  caller: CallerShape | null | undefined;
  now?: number;
}

/**
 * W8-R5-F2: a bank reference is typed by a human and echoed by the bank, so
 * case, inner spacing and surrounding padding do not make it a DIFFERENT
 * payment. Two rows that normalise to the same key are the same money.
 */
export function normalisePaymentReference(value: unknown): string {
  // Remove ALL whitespace, not just collapse it: "UTR 1234 5678" (pasted from
  // a bank statement) and "UTR12345678" are the same money. Collapsing kept
  // one inner space, so the same UTR normalised to two keys and could be
  // claimed/credited twice (per-branch ledger AND the estate-wide claim).
  return String(value ?? "")
    .replace(/\s+/g, "")
    .toUpperCase();
}

/** `ms` → `YYYY-MM-DD` at Asia/Kolkata, used in operator-facing refusals. */
export function istDateKey(ms: number): string {
  if (!Number.isFinite(ms)) return "an unknown date";
  return new Date(ms + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/**
 * W9-R5-F2: the global claim's document id for a normalised bank reference.
 *
 * A Firestore document id is a PATH SEGMENT, so a reference containing `/`
 * (NEFT/AXIS/123 is a normal operator free-text shape) would silently address a
 * different document — or fail — instead of claiming the reference. Percent
 * encoding keeps the key deterministic and collision-free, and the `.`/`..`
 * guard covers the two reserved ids.
 *
 * W34-R5-F3: Firestore also reserves every id matching `__.*__` for its own
 * use, and a perfectly ordinary operator reference such as `__NEFT__` encodes
 * to itself. Writing it would fail the whole payment transaction with a 500
 * that no retry can record, so the reserved shape gets a prefix.
 *
 * Alias fix (R5-P3-2): a plain `ref` prefix aliased `__NEFT__` onto
 * `ref__NEFT__`, which is exactly what the ordinary reference `ref__NEFT__`
 * already encodes to — two different references shared one claim id and broke
 * one-reference-one-claim identity. Firestore-reserved shapes now get `ref%2E`
 * instead; `.`/`..` keep their historical `ref.`/`ref..` ids. No ordinary
 * `encodeURIComponent` output can contain a literal `%2E` (text containing
 * `%2E` encodes to `%252E`), so the prefixed namespace cannot collide with any
 * encoded reference.
 */
export function settlementReferenceClaimId(referenceKey: string): string {
  const encoded = encodeURIComponent(referenceKey);
  if (encoded === "." || encoded === "..") return `ref${encoded}`;
  if (/^__.*__$/.test(encoded)) return `ref%2E${encoded}`;
  return encoded;
}

/**
 * W33-R5-F1 / W34-R6-F3: the deterministic `unmatched_payments` row id for a
 * bank reference that a payout credited twice. Shared by the writer
 * (`payoutService`) and the admin resolver so both address the same row.
 */
export function settlementReferenceConflictDocId(
  referenceKey: string,
  payoutId: string
): string {
  const digest = crypto
    .createHash("sha256")
    .update(`${normalisePaymentReference(referenceKey)}:${payoutId}`)
    .digest("hex")
    .slice(0, 24);
  return `ump_payout_ref_${digest}`;
}

/**
 * The shape of one `settlement_payment_references/{referenceKey}` claim. It
 * names the branch/month/statement/date that OWNS the bank reference, so a
 * second entry anywhere in the estate can be refused with the recorded owner in
 * the message. `settledNetPaise` is kept so an amount mismatch can still be
 * proven from the claim alone when its ledger row is missing.
 */
export function claimRecordFor(
  payment: { reference?: string; paidAtMs: number; settledNetPaise?: number },
  scope: { id?: string; statementId?: string; branchId: string; monthKey: string },
  recordedBy: string,
  referenceKey: string,
  /**
   * W33-R5-F1: extra provenance for a non-manual writer (e.g. `payoutId` for
   * a RazorpayX settlement). Spread FIRST so it can never shadow the canonical
   * owner fields below.
   */
  extras?: Record<string, unknown>
): Record<string, any> {
  return {
    ...(extras || {}),
    referenceKey,
    reference: String(payment.reference || ""),
    branchId: scope.branchId,
    monthKey: scope.monthKey,
    statementId: String(scope.statementId ?? scope.id ?? ""),
    paidAtMs: Number(payment.paidAtMs),
    settledNetPaise: Number(payment.settledNetPaise) || 0,
    recordedBy,
    createdAt: FieldValue.serverTimestamp(),
  };
}

/**
 * W33-R5-F1: true when an existing claim names exactly this branch-month.
 * Shared by the manual rail and the RazorpayX settlement so both read the
 * claim's owner the same way.
 */
export function claimNamesBranchMonth(
  claim: { branchId?: unknown; monthKey?: unknown } | null | undefined,
  branchId: string,
  monthKey: string
): boolean {
  return (
    !!claim &&
    String(claim.branchId || "") === String(branchId) &&
    String(claim.monthKey || "") === String(monthKey)
  );
}

/** `YYYY-MM-DD` in Asia/Kolkata → epoch ms at 00:00 IST, or NaN. */
export function istDateToMs(value: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || "").trim());
  if (!match) return NaN;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return NaN;
  const ms = Date.UTC(year, month - 1, day) - 5.5 * 60 * 60 * 1000;
  // Reject a date that rolls (31 Feb → 3 Mar).
  const check = new Date(ms + 5.5 * 60 * 60 * 1000);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() + 1 !== month || check.getUTCDate() !== day) {
    return NaN;
  }
  return ms;
}

/**
 * Records that the brand paid the branch. Reference and date are required; the
 * entry is appended to the statement's payment history. This moves NO money and
 * never alters an amount.
 */
export async function markSettlementPaid(
  input: MarkSettlementPaidInput
): Promise<{ statement: SettlementStatement; reused: boolean }> {
  assertBrand(input.caller, "record a settlement payment");
  const caller = input.caller!;
  const now = typeof input.now === "number" && Number.isFinite(input.now) ? input.now : Date.now();

  const reference = String(input.reference || "").trim();
  if (!reference) {
    throw new SettlementError(
      "SETTLEMENT_INVALID_REFERENCE",
      "A payment reference (bank UTR / cheque / cash voucher number) is required",
      400
    );
  }
  if (reference.length > 120) {
    throw new SettlementError(
      "SETTLEMENT_INVALID_REFERENCE",
      "Payment reference is too long (max 120 characters)",
      400
    );
  }
  const paidAtMs = istDateToMs(input.paidOn);
  if (!Number.isFinite(paidAtMs)) {
    throw new SettlementError(
      "SETTLEMENT_INVALID_PAID_ON",
      `paidOn must be a real YYYY-MM-DD date, got ${JSON.stringify(input.paidOn)}`,
      400
    );
  }
  if (paidAtMs > now) {
    throw new SettlementError(
      "SETTLEMENT_INVALID_PAID_ON",
      "paidOn cannot be in the future",
      400
    );
  }

  const ref = db.collection(SETTLEMENT_STATEMENTS).doc(String(input.statementId || ""));
  // W9-R5-F2: the estate-wide claim for this bank reference. Read FIRST in the
  // transaction so the claim and the payment row are decided against the same
  // snapshot; the claim is written in this same transaction, so an interleaved
  // attempt on another branch/month either sees the claim or loses the race.
  const referenceKey = normalisePaymentReference(reference);
  const claimRef = db
    .collection(SETTLEMENT_PAYMENT_REFERENCES)
    .doc(settlementReferenceClaimId(referenceKey));
  const update = async (): Promise<{ statement: SettlementStatement; reused: boolean }> =>
    (db as any).runTransaction(async (tx: any) => {
      const claimSnap: any = await tx.get(claimRef);
      const claim = claimSnap && claimSnap.exists ? (claimSnap.data() as any) : null;
      const snap = await tx.get(ref);
      if (!snap.exists) {
        throw new SettlementError(
          "SETTLEMENT_NOT_FOUND",
          `No settlement statement ${input.statementId}`,
          404
        );
      }
      const current = asStatement(snap.data());
      if (!current) {
        throw new SettlementError(
          "SETTLEMENT_CORRUPT",
          `Settlement ${input.statementId} is not a readable statement; refusing to mark it paid`,
          409
        );
      }
      const pending = await tx.get(db.collection(CAPTURE_REGENERATION).doc(`${current.branchId}_${current.monthKey}`));
      if (pending.exists) {
        throw new SettlementError("SETTLEMENT_REGENERATION_PENDING", "Settlement money changed this month; wait for a corrected version before recording payment", 409);
      }
      // M6 cutover: a statement written before the payment ledger existed has
      // no verified balance. It is VOID — never payable, no data step needed.
      if (current.ledgerSchema !== 1 || typeof current.outstandingPaise !== "number") {
        throw new SettlementError(
          "SETTLEMENT_VOID",
          `Settlement ${input.statementId} predates the payment ledger and is void; regenerate the month before recording a payment`,
          409
        );
      }
      // M6: an incomplete statement is never actionable. A truncated order
      // scan means the totals are a floor; marking it paid would over-pay on
      // numbers we know are wrong.
      if (current.ordersTruncated === true || current.complete === false) {
        throw new SettlementError(
          "SETTLEMENT_INCOMPLETE",
          `Settlement ${input.statementId} has an incomplete scan (order totals or unresolved captures); regenerate with a higher scan bound before marking it paid`,
          409
        );
      }
      // M6: verify this is still the current version. A stale paid version
      // hides a regenerated delta behind an old "paid" badge.
      const versionsSnap: any = await tx.get(
        db.collection(SETTLEMENT_VERSIONS).doc(`${current.branchId}_${current.monthKey}`)
      );
      const latestVersion = Number(versionsSnap?.exists ? (versionsSnap.data() as any)?.latestVersion : 0) || 0;
      if (current.current === false || latestVersion > Number(current.version || 0)) {
        throw new SettlementError(
          "SETTLEMENT_STALE_VERSION",
          `Settlement ${input.statementId} is no longer the current version (latest v${latestVersion}); mark the current statement paid instead`,
          409
        );
      }

      // M6: read the ledger INSIDE this transaction, then compute the signed
      // delta against the fresh value. A payment interleaved with regeneration
      // can never add the same net twice.
      const ledgerRef = db
        .collection(SETTLEMENT_PAYMENTS)
        .doc(`${current.branchId}_${current.monthKey}`);
      const ledgerSnap: any = await tx.get(ledgerRef);
      const ledgerData = ledgerSnap && ledgerSnap.exists ? (ledgerSnap.data() as any) : null;
      // A RazorpayX payout claims this ledger via activePayoutId. Recording a
      // manual "mark paid" while that claim is live would later add the full
      // payout amount on top of the manual payment (double credit). Refuse
      // until the payout is terminal.
      // A blocked ledger is a manual-review hold from a late RazorpayX settle
      // (money may already have moved). A manual "mark paid" on top would pay
      // the branch twice, so it must be refused exactly like a live claim.
      if (ledgerData?.payoutBlocked === true) {
        throw new SettlementError(
          "SETTLEMENT_PAYOUT_REVIEW_REQUIRED",
          `Payouts for this branch-month are blocked for manual review (${String(
            ledgerData.payoutBlockedReason || "late settle conflict"
          )}). Resolve the RazorpayX payout before recording a manual payment.`,
          409
        );
      }
      const activePayoutId = ledgerData?.activePayoutId;
      if (activePayoutId) {
        const payoutSnap: any = await tx.get(
          db.collection(SETTLEMENT_PAYMENTS).doc(String(activePayoutId))
        );
        const payoutStatus = String(
          (payoutSnap?.exists ? (payoutSnap.data() as any)?.status : "") || ""
        ).toLowerCase();
        if (
          payoutSnap?.exists &&
          !["processed", "failed", "reversed"].includes(payoutStatus)
        ) {
          throw new SettlementError(
            "SETTLEMENT_PAYOUT_IN_PROGRESS",
            `Payout ${activePayoutId} is ${payoutStatus || "in progress"} for this branch-month. Wait for it to finish (or fail) before recording a manual payment.`,
            409
          );
        }
      }
      const ledgerNet = Number(ledgerData?.settledNetPaise) || 0;
      const ledgerPayments: SettlementPaymentRecord[] = Array.isArray(ledgerData?.payments)
        ? ledgerData.payments
        : [];
      const payments = Array.isArray(current.payments) ? [...current.payments] : [];
      // Replay identity is (normalised reference, paid date): a retyped
      // reference in a different case or with different spacing is the SAME
      // payment, and re-posting it must not add a second row.
      const already = ledgerPayments.find(
        (p) =>
          normalisePaymentReference(p.reference) === referenceKey &&
          Number(p.paidAtMs) === paidAtMs
      );
      if (already) {
        if (input.settledNetPaise !== undefined && input.settledNetPaise !== already.settledNetPaise) {
          throw new SettlementError("SETTLEMENT_REFERENCE_CONFLICT", "This reference and date were recorded with a different amount", 409);
        }
        // W33-R5-F1: the ledger row proves the reference was used HERE, but
        // the estate-wide claim is the authority on WHO owns it. A claim that
        // names another branch/month/date means this ledger row is a second
        // credit of one bank transfer: reporting it as a harmless replay would
        // hide the double payment for ever. Refuse (writing nothing) and name
        // the recorded owner so a human can reconcile.
        if (claim) {
          const claimedBranchId = String(claim.branchId || "");
          const claimedMonthKey = String(claim.monthKey || "");
          const claimedPaidAtMs = Number(claim.paidAtMs);
          if (
            claimedBranchId !== current.branchId ||
            claimedMonthKey !== current.monthKey ||
            claimedPaidAtMs !== paidAtMs
          ) {
            throw new SettlementError(
              "SETTLEMENT_REFERENCE_CONFLICT",
              `Bank reference ${reference} is already claimed by ${
                claimedBranchId || "an unknown branch"
              } / ${claimedMonthKey || "an unknown month"} on ${istDateKey(
                claimedPaidAtMs
              )} (statement ${String(
                claim.statementId || "unknown"
              )}); this branch-month's ledger row cannot be replayed against another owner. Reconcile the ledger before recording anything.`,
              409
            );
          }
          // Exact same owner: a true replay. The claim is never rewritten.
          return { statement: current, reused: true };
        }
        // W9-R5-F2: a payment recorded before this claim collection existed has
        // its ledger row but no global claim. Backfill it here — same
        // transaction, same idempotence — so the reference is instantly
        // estate-wide protected instead of depending on the offline script.
        tx.set(
          claimRef,
          claimRecordFor(
            already,
            current,
            String(already.recordedBy || caller.uid),
            referenceKey
          )
        );
        return { statement: current, reused: true };
      }
      // W8-R5-F2: ONE bank UTR is ONE payment. Keying the replay on
      // (reference, date) let the same UTR be re-entered with a different
      // `paidOn` — on a partially paid statement that credited the branch for
      // money the bank never sent. Any existing row carrying this reference on
      // another date is therefore a CONFLICT, not a new payment. No override
      // exists for it: a genuinely distinct transfer has its own UTR.
      const sameReferenceOtherDate = ledgerPayments.find(
        (p) =>
          normalisePaymentReference(p.reference) === referenceKey &&
          Number(p.paidAtMs) !== paidAtMs
      );
      if (sameReferenceOtherDate) {
        throw new SettlementError(
          "SETTLEMENT_REFERENCE_CONFLICT",
          `Bank reference ${reference} was already recorded for this branch-month on ${istDateKey(
            Number(sameReferenceOtherDate.paidAtMs)
          )}; this entry names ${istDateKey(
            paidAtMs
          )}. The same reference can only be recorded once — a second date would credit this statement twice. Use the transfer's own reference for a separate payment.`,
          409
        );
      }
      // W9-R5-F2: the per-branch-month ledger above can only prove the
      // reference is unused HERE. The global claim proves it is unused in the
      // estate. Same branch+month+date is the replay shape and was already
      // answered from the ledger; anything else (another branch, another month,
      // another date) means the bank sent this money ONCE and a second
      // statement would be credited for it.
      if (claim) {
        const claimedBranchId = String(claim.branchId || "");
        const claimedMonthKey = String(claim.monthKey || "");
        const claimedPaidAtMs = Number(claim.paidAtMs);
        const sameTuple =
          claimedBranchId === current.branchId &&
          claimedMonthKey === current.monthKey &&
          claimedPaidAtMs === paidAtMs;
        if (!sameTuple) {
          throw new SettlementError(
            "SETTLEMENT_REFERENCE_CONFLICT",
            `Bank reference ${reference} is already recorded against ${claimedBranchId} / ${claimedMonthKey} on ${istDateKey(
              claimedPaidAtMs
            )} (statement ${String(
              claim.statementId || "unknown"
            )}). One bank transfer can settle only ONE branch-month — this entry names ${current.branchId} / ${current.monthKey} on ${istDateKey(
              paidAtMs
            )}. Use the transfer's own reference for a separate payment.`,
            409
          );
        }
        // Identical branch/month/date but no matching ledger row: the claim and
        // its journal disagree (the row was deleted or a write was lost). Never
        // re-credit on that inconsistency — refuse and let a human reconcile.
        if (
          Number(claim.settledNetPaise) &&
          input.settledNetPaise !== undefined &&
          Number(claim.settledNetPaise) !== input.settledNetPaise
        ) {
          throw new SettlementError(
            "SETTLEMENT_REFERENCE_CONFLICT",
            "This reference and date were recorded with a different amount",
            409
          );
        }
        throw new SettlementError(
          "SETTLEMENT_REFERENCE_CONFLICT",
          `Bank reference ${reference} is already claimed for ${current.branchId} / ${current.monthKey} on ${istDateKey(
            claimedPaidAtMs
          )}, but its payment row is missing from this branch-month ledger. Reconcile the ledger before recording anything.`,
          409
        );
      }
      const residual = current.netPayablePaise - ledgerNet;
      // A statement can never be over-settled: `residual` is the signed
      // difference between this version's net payable and the FRESH ledger
      // total, so a payment is accepted only while it is nonzero and is capped
      // at it. Split / partial payouts are not an exception: each earlier
      // payment lowers the residual and a further payment is accepted only
      // while money is still outstanding. Once the residual is zero there is
      // nothing left to record, ever — there is no "additional payment"
      // override, because a top-up beyond the statement's net would restate it.
      //
      // Two distinct "nothing left" cases:
      //  - this same document was already settled (its build-time
      //    priorSettledNetPaise is the ledger total BEFORE that payment, so it
      //    differs from the fresh ledger) → the audited ALREADY_PAID refusal;
      //  - a regenerated version was already fully covered at build time
      //    (priorSettledNetPaise === ledgerNet) → ZERO_DELTA, nothing to add.
      if (residual === 0 && current.paidStatus === "paid" && current.priorSettledNetPaise !== ledgerNet) {
        throw new SettlementError("SETTLEMENT_ALREADY_PAID", "This version has already been paid", 409);
      }
      if (residual === 0) {
        throw new SettlementError(
          "SETTLEMENT_ZERO_DELTA",
          `Settlement ${input.statementId} has no outstanding delta; nothing to record`,
          409
        );
      }
      const settledNetPaise = input.settledNetPaise ?? residual;
      if (!Number.isSafeInteger(settledNetPaise) || settledNetPaise === 0 || Math.sign(settledNetPaise) !== Math.sign(residual) || Math.abs(settledNetPaise) > Math.abs(residual)) {
        throw new SettlementError("SETTLEMENT_INVALID_AMOUNT", "The amount must match the direction and not exceed the outstanding balance", 400);
      }
      const outstandingPaise = residual - settledNetPaise;
      const paidStatus = outstandingPaise === 0 ? "paid" : "unpaid";
      const record: SettlementPaymentRecord = {
        paidAtMs,
        reference,
        recordedBy: String(caller.uid),
        recordedByEmail: caller.email ? String(caller.email) : null,
        note: input.note ? String(input.note).trim().slice(0, 500) : null,
        settledNetPaise,
      };
      tx.set(
        ledgerRef,
        {
          branchId: current.branchId,
          monthKey: current.monthKey,
          // Explicit new total (not increment): retry-safe after a fresh read.
          settledNetPaise: ledgerNet + settledNetPaise,
          payments: [...ledgerPayments, record],
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      // W9-R5-F2: the estate-wide claim commits WITH the payment row. Either
      // the reference is claimed by exactly this branch-month or by none, so no
      // other branch/month can ever accept the same bank reference.
      tx.set(claimRef, claimRecordFor(record, current, String(caller.uid), referenceKey));
      // The FIRST payment is the one that settles the statement; any later row
      // is further history for a split payout. Overwriting
      // `paymentReference`/`paidAtMs` on a later payment would silently restate
      // when the statement was settled.
      const settledAtMs = ledgerPayments[0]?.paidAtMs ?? paidAtMs;
      const settledReference = ledgerPayments[0]?.reference ?? reference;
      const paid = {
        ...current,
        paidStatus,
        paidAtMs: settledAtMs,
        paymentReference: settledReference,
        payments: [...payments, record],
        outstandingPaise,
      };
      tx.set(
        ref,
        {
          paidStatus,
          paidAtMs: settledAtMs,
          paymentReference: settledReference,
          // The transaction already read the current list, so writing the full
          // array is the same read-modify-write Firestore's arrayUnion would do,
          // and it keeps the stored history in one canonical order.
          payments: paid.payments,
          outstandingPaise,
          paidUpdatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      return { statement: paid, reused: false };
    });

  const result = await update();
  if (!result.reused) {
    await writeSettlementAudit(caller, "settlement_marked_paid", input.statementId, {
      branchId: result.statement.branchId,
      monthKey: result.statement.monthKey,
      reference,
      paidAtMs,
      settledNetPaise: result.statement.payments.at(-1)?.settledNetPaise,
      outstandingPaise: result.statement.outstandingPaise,
    });
  }
  return result;
}

/**
 * Rebuilds the pre-existing recovery marker that a duplicate-reference hold
 * superseded. Newer markers carry an exact `previousMarker` snapshot; legacy
 * markers only preserved `previousReason` + debt fields, so reconstruct the
 * debt marker from those (stripping every duplicate-conflict field).
 */
function restoredRecoveryMarkerAfterDuplicate(marker: Record<string, any> | null): Record<string, any> | null {
  if (!marker || typeof marker !== "object" || Array.isArray(marker)) return null;
  if (String(marker.reason || "") !== "duplicate_payment_reference") return marker;
  const previousReason = String(marker.previousReason || "").trim();
  if (!previousReason || previousReason === "duplicate_payment_reference") return null;

  const snapshot =
    marker.previousMarker &&
    typeof marker.previousMarker === "object" &&
    !Array.isArray(marker.previousMarker)
      ? (marker.previousMarker as Record<string, any>)
      : null;
  if (
    snapshot &&
    String(snapshot.reason || "") &&
    String(snapshot.reason) !== "duplicate_payment_reference"
  ) {
    return {
      ...snapshot,
      statementId: String(snapshot.statementId || marker.statementId || ""),
      branchId: String(snapshot.branchId || marker.branchId || ""),
      monthKey: String(snapshot.monthKey || marker.monthKey || ""),
      reason: previousReason,
    };
  }

  const preserved: Record<string, any> = { ...marker };
  for (const field of [
    "payoutId",
    "detectedAtMs",
    "conflictingAmountPaise",
    "claimedBranchId",
    "claimedMonthKey",
    "claimedStatementId",
    "claimedPaidAtMs",
    "foreignClaimedBranchId",
    "foreignClaimedMonthKey",
    "foreignClaimedStatementId",
    "foreignClaimedPaidAtMs",
    "referenceKey",
    "reference",
    "previousReason",
    "previousMarker",
    "note",
  ]) {
    delete preserved[field];
  }
  const owed = Math.abs(Number(preserved.amountOwedByBranchPaise) || 0);
  const restored: Record<string, any> = {
    ...preserved,
    statementId: String(preserved.statementId || marker.statementId || ""),
    branchId: String(preserved.branchId || marker.branchId || ""),
    monthKey: String(preserved.monthKey || marker.monthKey || ""),
    amountOwedByBranchPaise: Number.isFinite(Number(preserved.amountOwedByBranchPaise))
      ? Number(preserved.amountOwedByBranchPaise)
      : owed,
    surfacedAtMs: Number.isFinite(Number(preserved.surfacedAtMs))
      ? Number(preserved.surfacedAtMs)
      : Number(marker.detectedAtMs ?? marker.surfacedAtMs) || 0,
    reason: previousReason,
  };
  if (previousReason === "negative_outstanding") {
    if (owed > 0) restored.outstandingPaise = -owed;
  }
  if (!Number.isFinite(Number(restored.outstandingPaise))) {
    restored.outstandingPaise = Number(marker.outstandingPaise) || 0;
  }
  return restored;
}

export interface ResolveReferenceConflictInput {
  /** The payout record whose bank reference was already claimed elsewhere. */
  payoutId: string;
  /** Why the brand considers the duplicate reconciled (kept in the audit row). */
  reason: string;
  /** Explicit acknowledgement; must be exactly `true`. */
  confirm: unknown;
  caller: CallerShape | null | undefined;
  now?: number;
}

export interface ResolveReferenceConflictResult {
  /** True when THIS call cleared the hold (false on an idempotent replay). */
  resolved: boolean;
  /** True when the same hold had already been resolved by an earlier call. */
  alreadyResolved: boolean;
  payoutId: string;
  branchId: string;
  monthKey: string;
  referenceKey: string;
  conflictDocId: string;
}

/**
 * W34-R6-F3: brand-only, audited release of a `duplicate_payment_reference`
 * hold written when a payout credited a branch-month with a bank reference that
 * another branch-month already owned. The money moved, so the credit stands;
 * the hold only stops further payouts/manual mark-paid until a human has
 * reconciled the two ledgers.
 *
 * The transaction is compare-and-clear: it reads the ledger fresh and only
 * clears the marker while it still names THIS payout and reference. A marker
 * that names another payout (a newer conflict superseded this one) is refused
 * instead of being wiped, so resolving an old row can never silence a live
 * duplicate. The conflict row is marked resolved in the same transaction, and
 * the audit row is written after the commit.
 */
export async function resolveSettlementReferenceConflict(
  input: ResolveReferenceConflictInput
): Promise<ResolveReferenceConflictResult> {
  assertBrand(input.caller, "resolve a settlement reference conflict");
  const caller = input.caller!;
  const now = typeof input.now === "number" && Number.isFinite(input.now) ? input.now : Date.now();
  const payoutId = String(input.payoutId || "").trim();
  if (!payoutId) {
    throw new SettlementError(
      "SETTLEMENT_RESOLVE_PAYOUT_REQUIRED",
      "payoutId is required to resolve a reference conflict",
      400
    );
  }
  if (input.confirm !== true) {
    throw new SettlementError(
      "SETTLEMENT_RESOLVE_CONFIRM_REQUIRED",
      "Resolving a reference conflict requires confirm: true after reconciling the two ledgers",
      400
    );
  }
  const reason = String(input.reason || "").trim();
  if (!reason) {
    throw new SettlementError(
      "SETTLEMENT_RESOLVE_REASON_REQUIRED",
      "A reason is required to resolve a reference conflict",
      400
    );
  }
  if (reason.length > 500) {
    throw new SettlementError(
      "SETTLEMENT_RESOLVE_REASON_REQUIRED",
      "The resolution reason is too long (max 500 characters)",
      400
    );
  }

  const payoutRef = db.collection(SETTLEMENT_PAYMENTS).doc(payoutId);
  const outcome = await (db as any).runTransaction(async (tx: any) => {
    const payoutSnap: any = await tx.get(payoutRef);
    if (!payoutSnap?.exists) {
      throw new SettlementError("SETTLEMENT_PAYOUT_NOT_FOUND", `No payout ${payoutId}`, 404);
    }
    const payout = payoutSnap.data() as any;
    if (payout?.recordType !== "payout") {
      throw new SettlementError("SETTLEMENT_PAYOUT_NOT_FOUND", `No payout ${payoutId}`, 404);
    }
    const branchId = String(payout.branchId || "");
    const monthKey = String(payout.monthKey || "");
    if (!branchId || !monthKey) {
      throw new SettlementError(
        "SETTLEMENT_PAYOUT_CORRUPT",
        `Payout ${payoutId} does not name a branch-month; refusing to resolve`,
        409
      );
    }
    // R5-P3: a late UTR can replace the reference a hold was keyed on (settle
    // with no UTR keyed the duplicate hold on the gateway payout id; later
    // payout.updated fills in the real bank UTR). Collect every normalised
    // reference the payout legitimately carries and resolve against the one
    // the marker actually names instead of only `utr || razorpayPayoutId`.
    const candidateKeys: string[] = [];
    const seenKeys = new Set<string>();
    for (const raw of [payout.utr, payout.razorpayPayoutId, payout.id, payoutId]) {
      const key = normalisePaymentReference(raw);
      if (key && !seenKeys.has(key)) {
        seenKeys.add(key);
        candidateKeys.push(key);
      }
    }
    if (candidateKeys.length === 0) {
      throw new SettlementError(
        "SETTLEMENT_PAYOUT_CORRUPT",
        `Payout ${payoutId} has no bank reference to resolve`,
        409
      );
    }
    const ledgerRef = db
      .collection(SETTLEMENT_PAYMENTS)
      .doc(`${branchId}_${monthKey}`);
    const conflictRefsByKey = new Map<string, any>();
    for (const key of candidateKeys) {
      conflictRefsByKey.set(
        key,
        db
          .collection("unmatched_payments")
          .doc(settlementReferenceConflictDocId(key, payoutId))
      );
    }
    // ALL READS FIRST: ledger + every candidate conflict row.
    const ledgerSnap: any = await tx.get(ledgerRef);
    const conflictSnapsByKey = new Map<string, any>();
    for (const key of candidateKeys) {
      conflictSnapsByKey.set(key, await tx.get(conflictRefsByKey.get(key)));
    }
    const ledger = ledgerSnap?.exists ? (ledgerSnap.data() as any) : null;
    const conflictRowByKey = new Map<string, any>();
    for (const key of candidateKeys) {
      const snap = conflictSnapsByKey.get(key);
      conflictRowByKey.set(key, snap?.exists ? snap.data() : null);
    }
    const marker =
      ledger?.manualRecoveryRequired &&
      typeof ledger.manualRecoveryRequired === "object" &&
      !Array.isArray(ledger.manualRecoveryRequired)
        ? (ledger.manualRecoveryRequired as Record<string, any>)
        : null;

    if (ledger?.payoutBlocked !== true) {
      // Idempotent replay: this payout's conflict row was already resolved,
      // under ANY of its legitimate reference keys (e.g. the gateway id key
      // the hold was originally opened on before the late UTR arrived).
      for (const key of candidateKeys) {
        const conflictRow = conflictRowByKey.get(key);
        if (
          String(conflictRow?.status || "") === "resolved" &&
          String(conflictRow?.resolvedPayoutId || "") === payoutId &&
          String(conflictRow?.referenceKey || "") === key
        ) {
          return {
            resolved: false,
            alreadyResolved: true,
            payoutId,
            branchId,
            monthKey,
            referenceKey: key,
            conflictDocId: settlementReferenceConflictDocId(key, payoutId),
            marker: null as Record<string, any> | null,
          };
        }
      }
      throw new SettlementError(
        "SETTLEMENT_REFERENCE_CONFLICT_STALE",
        `No open reference-conflict hold names payout ${payoutId}; refusing to resolve a stale marker`,
        409
      );
    }
    if (String(ledger?.payoutBlockedReason || "") !== "duplicate_payment_reference") {
      throw new SettlementError(
        "SETTLEMENT_REFERENCE_CONFLICT_STALE",
        `The hold on ${branchId} / ${monthKey} is for ${String(
          ledger?.payoutBlockedReason || "an unnamed reason"
        )}, not a duplicate payment reference`,
        409
      );
    }
    const markerPayoutId = String(marker?.payoutId || "");
    if (String(marker?.reason || "") !== "duplicate_payment_reference" || markerPayoutId !== payoutId) {
      throw new SettlementError(
        "SETTLEMENT_REFERENCE_CONFLICT_STALE",
        `The hold on ${branchId} / ${monthKey} names ${
          markerPayoutId || "no payout"
        } (${String(marker?.reason || "no reason")}), not payout ${payoutId}; refresh before resolving`,
        409
      );
    }
    const markerReferenceKey = String(marker?.referenceKey || "");
    if (!markerReferenceKey || !candidateKeys.includes(markerReferenceKey)) {
      throw new SettlementError(
        "SETTLEMENT_REFERENCE_CONFLICT_STALE",
        `The hold on ${branchId} / ${monthKey} names reference ${
          markerReferenceKey || "none"
        }, which does not match payout ${payoutId}'s references (${candidateKeys.join(", ")}); refresh before resolving`,
        409
      );
    }
    // Resolve under the marker's actual key so audit/resolution name what the
    // hold was opened against.
    const referenceKey = markerReferenceKey;
    const conflictDocId = settlementReferenceConflictDocId(referenceKey, payoutId);
    const conflictRef = conflictRefsByKey.get(referenceKey);
    const conflictRow = conflictRowByKey.get(referenceKey);
    const conflictRowPayoutId = String(conflictRow?.payoutRecordId || conflictRow?.payoutId || "");
    if (
      !conflictRow ||
      String(conflictRow.referenceKey || "") !== referenceKey ||
      conflictRowPayoutId !== payoutId
    ) {
      throw new SettlementError(
        "SETTLEMENT_REFERENCE_CONFLICT_STALE",
        `The parked conflict row for ${referenceKey} / ${payoutId} is missing or names another reference or payout; refusing to resolve`,
        409
      );
    }
    if (String(conflictRow.status || "") === "resolved") {
      throw new SettlementError(
        "SETTLEMENT_REFERENCE_CONFLICT_STALE",
        `The conflict row for ${referenceKey} / ${payoutId} is already resolved but the ledger hold remains; reconcile manually`,
        409
      );
    }

    // ALL WRITES AFTER ALL READS.
    tx.set(
      conflictRef,
      {
        status: "resolved",
        resolvedAtMs: now,
        resolvedAt: FieldValue.serverTimestamp(),
        resolvedByUid: String(caller.uid),
        resolvedByEmail: caller.email ? String(caller.email) : null,
        resolutionReason: reason,
        resolvedPayoutId: payoutId,
        referenceKey,
        branchId,
        monthKey,
      },
      { merge: true }
    );
    // Clear the duplicate-reference hold fields, but do NOT erase a recovery
    // marker this hold superseded (e.g. a pre-existing negative_outstanding
    // debt): restore the preserved prior marker instead.
    const restoredMarker = restoredRecoveryMarkerAfterDuplicate(marker);
    tx.set(
      ledgerRef,
      {
        payoutBlocked: FieldValue.delete(),
        payoutBlockedReason: FieldValue.delete(),
        payoutBlockedAtMs: FieldValue.delete(),
        manualRecoveryRequired: restoredMarker
          ? restoredMarker
          : FieldValue.delete(),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    return {
      resolved: true,
      alreadyResolved: false,
      payoutId,
      branchId,
      monthKey,
      referenceKey,
      conflictDocId,
      marker,
    };
  });

  if (outcome.resolved) {
    await writeSettlementAudit(
      caller,
      "settlement_reference_conflict_resolved",
      String(outcome.marker?.statementId || `${outcome.branchId}_${outcome.monthKey}`),
      {
        payoutId: outcome.payoutId,
        branchId: outcome.branchId,
        monthKey: outcome.monthKey,
        referenceKey: outcome.referenceKey,
        conflictDocId: outcome.conflictDocId,
        reason,
        previousMarker: outcome.marker,
      }
    );
  }

  return {
    resolved: outcome.resolved,
    alreadyResolved: outcome.alreadyResolved,
    payoutId: outcome.payoutId,
    branchId: outcome.branchId,
    monthKey: outcome.monthKey,
    referenceKey: outcome.referenceKey,
    conflictDocId: outcome.conflictDocId,
  };
}

export interface ExportSettlementsInput {
  caller: CallerShape | null | undefined;
  monthKey: string;
  branchId?: string;
}

/** CSV of the month's latest statements, scoped exactly like the list view. */
export async function exportSettlementsCsv(
  input: ExportSettlementsInput
): Promise<{ filename: string; csv: string; count: number }> {
  const statements = await listSettlements({
    caller: input.caller,
    monthKey: input.monthKey,
    branchId: input.branchId,
    allVersions: false,
  });
  if (statements.length === 0) {
    throw new SettlementError(
      "SETTLEMENT_NONE",
      `No settlement statements exist for ${input.monthKey} in your scope`,
      404
    );
  }
  return {
    filename: `settlements-${input.monthKey}.csv`,
    csv: settlementCsv(statements),
    count: statements.length,
  };
}

export interface SchedulerInput {
  /** Defaults to now; the tests pass a fixed instant. */
  now?: number;
  caller?: CallerShape | null;
  /** Only these branches (tests / a targeted re-run). */
  branchIds?: string[];
  /** Force a specific month (tests / an operator re-run of an older month). */
  monthKey?: string;
}

/**
 * The 1st-of-month job: settle the previous Asia/Kolkata month for every active
 * branch. Idempotent — a branch that already has a statement for the month is
 * skipped, so a scheduler retry (or a second run in the same minute) never
 * spawns a version.
 */
export async function runMonthlySettlementScheduler(
  input: SchedulerInput = {}
): Promise<{
  monthKey: string;
  generated: SettlementStatement[];
  skipped: string[];
  failed: Array<{ branchId: string; error: string }>;
}> {
  const now = typeof input.now === "number" && Number.isFinite(input.now) ? input.now : Date.now();
  let monthKey = input.monthKey && input.monthKey.trim()
    ? input.monthKey.trim()
    : previousSettlementMonthKey(istMonthKeyLocal(now));
  if (!monthKey) {
    throw new SettlementError("SETTLEMENT_BAD_MONTH", "Cannot resolve the previous month", 500);
  }
  const wanted = input.branchIds && input.branchIds.length > 0 ? new Set(input.branchIds) : null;
  const targetMonthKey = monthKey;

  // Resume an ABANDONED older month — but ROTATE, do not pin to the oldest,
  // and materialise every month that passed while a run was stuck. Pinning to
  // the oldest let one failing branch block later months forever; a synthetic
  // target with timestamp 0 would instead starve the stale month. Candidates:
  //   • every incomplete run,
  //   • every month BETWEEN an incomplete run and the current target (a month
  //     swept past while an older run was stuck otherwise gets no run doc),
  //   • the current target when it has not completed.
  // Pick the least-recently-attempted; the attempt stamps lastAttemptAtMs.
  if (!wanted && !input.monthKey) {
    try {
      const staleSnap: any = await db
        .collection("settlement_runs")
        .where("completed", "==", false)
        .limit(20)
        .get();
      const candidates = new Map<
        string,
        { monthKey: string; lastAttemptAtMs: number }
      >();
      const gapKeys = new Set<string>();
      const monthAfter = (key: string): string => {
        const [y, m] = key.split("-").map(Number);
        const d = new Date(Date.UTC(y, m, 1));
        return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
      };
      for (const d of Array.isArray(staleSnap?.docs) ? staleSnap.docs : []) {
        const data = typeof d?.data === "function" ? d.data() : d;
        const key = String(data?.monthKey || "");
        if (!/^\d{4}-\d{2}$/.test(key)) continue;
        const lastAttemptAtMs = Number(data?.lastAttemptAtMs) || 0;
        if (key <= targetMonthKey) {
          candidates.set(key, { monthKey: key, lastAttemptAtMs });
        }
        // Backfill the gap this stuck run created (bounded to 36 months).
        let next = key;
        for (let i = 0; i < 36; i++) {
          next = monthAfter(next);
          if (next >= targetMonthKey) break;
          gapKeys.add(next);
        }
      }
      // A gap month that ALREADY completed must not be re-added with a fake
      // timestamp 0 — that would win every rotation and no-op forever. Read
      // each gap run doc (bounded) and only queue the unfinished/absent ones.
      if (gapKeys.size > 0) {
        const keys = [...gapKeys];
        const refs = keys.map((k) => db.collection("settlement_runs").doc(k));
        const snaps: any[] =
          typeof (db as any).getAll === "function"
            ? await (db as any).getAll(...refs)
            : await Promise.all(refs.map((r) => r.get().catch(() => null)));
        snaps.forEach((snap, i) => {
          const data = snap?.exists ? snap.data() : null;
          if (!data || data.completed !== true) {
            candidates.set(keys[i], {
              monthKey: keys[i],
              lastAttemptAtMs: Number((data as any)?.lastAttemptAtMs) || 0,
            });
          }
        });
      }
      const targetSnap: any = await db
        .collection("settlement_runs")
        .doc(targetMonthKey)
        .get()
        .catch(() => null);
      const targetData = targetSnap?.exists ? targetSnap.data() : null;
      if (!targetData || targetData.completed !== true) {
        candidates.set(targetMonthKey, {
          monthKey: targetMonthKey,
          lastAttemptAtMs: Number(targetData?.lastAttemptAtMs) || 0,
        });
      }
      const picked = [...candidates.values()].sort(
        (a, b) =>
          a.lastAttemptAtMs - b.lastAttemptAtMs ||
          a.monthKey.localeCompare(b.monthKey)
      )[0];
      if (picked && picked.monthKey < monthKey) monthKey = picked.monthKey;
    } catch (err: any) {
      // A datastore hiccup must not block the current month's settlement.
      console.warn(
        "[Settlement] abandoned-run lookup failed:",
        (err as any)?.message || err
      );
    }
  }

  // Durable progress for the scheduler lane. A 540s function can be killed
  // mid-pass; without this the branches after the cutoff were never settled for
  // that month, and the next monthly tick targeted a different month. The daily
  // schedule now retries until this document says completed.
  const progressRef = db.collection("settlement_runs").doc(monthKey);
  let resumeAfter: string | null = null;
  let failedBranchIds = new Set<string>();
  if (!wanted) {
    const progressSnap = await progressRef.get().catch(() => null);
    const progress = (progressSnap?.data?.() || null) as any;
    if (progress?.completed === true) {
      // A completed gap month can be re-added by the backfill with timestamp 0.
      // Stamp the rotation clock before returning, otherwise every tick picks
      // this finished month and the scheduler never reaches the real target.
      await progressRef
        .set(
          { lastAttemptAtMs: now, updatedAt: FieldValue.serverTimestamp() },
          { merge: true }
        )
        .catch(() => undefined);
      return { monthKey, generated: [], skipped: [], failed: [] };
    }
    const priorFailed: string[] = Array.isArray(progress?.failedBranchIds)
      ? progress.failedBranchIds.filter((id: unknown): id is string => typeof id === "string")
      : [];
    failedBranchIds = new Set(priorFailed);
    // A resumed pass must revisit earlier failures, not skip past them: a
    // checkpoint after a failed branch used to lose that failure permanently
    // (the final pass only saw its own list). Restart the scan when any are
    // outstanding; already-generated statements are skipped, so this is safe.
    resumeAfter =
      priorFailed.length > 0
        ? null
        : typeof progress?.lastBranchId === "string" && progress.lastBranchId
          ? progress.lastBranchId
          : null;
    if (!progressSnap?.exists) {
      await progressRef
        .set(
          {
            monthKey,
            lastBranchId: null,
            completed: false,
            lastAttemptAtMs: now,
            startedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        )
        .catch(() => undefined);
    } else {
      // Rotation clock: the next tick picks the least recently attempted month.
      await progressRef
        .set(
          { lastAttemptAtMs: now, updatedAt: FieldValue.serverTimestamp() },
          { merge: true }
        )
        .catch(() => undefined);
    }
  }

  const already = new Set<string>();
  for await (const doc of pages(db.collection(SETTLEMENT_STATEMENTS).where("monthKey", "==", monthKey))) {
    const data = (typeof doc.data === "function" ? doc.data() : null) as any;
    if (data?.branchId) already.add(String(data.branchId));
  }

  const generated: SettlementStatement[] = [];
  const skipped: string[] = [];
  const failed: Array<{ branchId: string; error: string }> = [];

  let branchQuery: FirebaseFirestore.Query = db.collection("branches");
  if (resumeAfter) {
    const cursor = await db.collection("branches").doc(resumeAfter).get();
    if (cursor.exists) branchQuery = branchQuery.startAfter(cursor);
  }

  let processed = 0;
  let lastProcessedId: string | null = null;
  for await (const doc of pages(branchQuery)) {
    const branchId = doc.id;
    processed++;
    if (!wanted && processed > 1 && (processed - 1) % 10 === 0 && lastProcessedId) {
      // Checkpoint the branch we finished, not the one we are about to touch:
      // a kill after this point re-processes at most nine idempotent branches.
      await progressRef
        .set(
          {
            monthKey,
            lastBranchId: lastProcessedId,
            completed: false,
            // Failures recorded before a kill must survive the checkpoint;
            // otherwise the resumed pass never revisits them.
            failedBranchIds: [...failedBranchIds],
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        )
        .catch(() => undefined);
    }
    lastProcessedId = branchId;
    if (wanted && !wanted.has(branchId)) continue;
    if (already.has(branchId)) {
      skipped.push(branchId);
      continue;
    }
    const branchData = (typeof doc.data === "function" ? doc.data() : {}) as any;
    try {
      const statement = await generateSettlementStatementLocked({
        branchId,
        monthKey,
        caller: input.caller ?? { uid: "settlement-scheduler", role: "brand_owner" },
        source: "scheduler",
        now,
        branchNameHint: branchData?.name,
        omitWhenEmpty: true,
      });
      if (!statement) {
        // No trade and no blocker: nothing is owed, so nothing is filed.
        skipped.push(branchId);
        continue;
      }
      generated.push(statement);
    } catch (err: any) {
      if (err instanceof SettlementError && err.code === "SETTLEMENT_MONTH_OPEN") throw err;
      failed.push({ branchId, error: String(err?.message || err) });
      failedBranchIds.add(branchId);
      await captureErrorSnapshot({
        source: "system",
        severity: "high",
        message: `Settlement generation failed for ${branchId} ${monthKey}: ${String(
          err?.message || err
        )}`,
        branchId,
      }).catch(() => undefined);
    }
  }

  if (!wanted) {
    // Only a fully successful pass writes `completed`. A pass with failed
    // branches must stay retryable: the old code wrote completed:true even when
    // failed[] was non-empty, so the next daily tick short-circuited and that
    // branch silently missed its statement for the month.
    // This pass rescanned from the start whenever earlier failures existed, so
    // its `failed` list is the definitive outstanding set. Replacing (not
    // unioning) is what lets the month reach completed after a retry fixes the
    // branch; a union kept completed:false forever.
    const finalFailedIds = failed.map((f) => f.branchId);
    const hadFailures = finalFailedIds.length > 0;
    await progressRef
      .set(
        {
          monthKey,
          lastBranchId: null,
          completed: !hadFailures,
          failedBranchIds: finalFailedIds,
          ...(hadFailures
            ? { lastFailedAt: FieldValue.serverTimestamp() }
            : { completedAt: FieldValue.serverTimestamp() }),
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      )
      .catch(() => undefined);
  }

  return { monthKey, generated, skipped, failed };
}

/** `YYYY-MM` for Asia/Kolkata, from a fixed UTC+05:30 offset (no DST). */
function istMonthKeyLocal(ms: number): string {
  const shifted = new Date(ms + 5.5 * 60 * 60 * 1000);
  return `${shifted.getUTCFullYear()}-${String(shifted.getUTCMonth() + 1).padStart(2, "0")}`;
}
