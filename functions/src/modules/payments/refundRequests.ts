import { FieldValue } from "firebase-admin/firestore";
import { db } from "../../core/firebase";
import { serviceError } from "../../core/errors";
import {
  assertOrderBranchAccess,
  isBrandAdminClaim,
  resolveOrderBranchId,
  STAFF_ROLES,
  type StaffCaller,
} from "../../core/middleware";

/** Canonical refund statuses the partner console renders (plus its UNKNOWN quarantine). */
const DISPLAY_STATUSES = new Set([
  "PENDING",
  "COMPLETED",
  "FAILED",
  "REJECTED",
  "WITHDRAWN",
  "UNKNOWN",
]);

export interface RefundListRow {
  id: string;
  orderId: string;
  branchId: string | null;
  status: string;
  amountPaise: number | null;
  channel: string | null;
  settlementMethod: string | null;
  gatewayStatus: string;
  reason: string;
  createdAt: string;
  /** Server-confirmed till receipt — never a claim that a gateway paid out. */
  counterReturn?: {
    /** Only parsed amounts surface; an unreadable/legacy field is omitted, never 0. */
    outstandingBeforePaise?: number;
    returnedPaise?: number;
    outstandingPaise?: number;
    fullyReturned: boolean;
    /** HOW the money went back (customer's choice); absent on legacy rows. */
    returnMethod?: "upi" | "cash";
  };
  /**
   * True for a machine-cut cancellation refund: only brand/support may dispose
   * it, so the console must not offer a branch role a Reject that 403s.
   */
  requiresBrandDispose?: boolean;
}

export interface ListRefundsParams {
  caller?: StaffCaller;
  branchId?: string;
  status?: string;
  /** Multi-status filter (e.g. the actionable PENDING+FAILED set). */
  statuses?: string[];
  limit?: number;
  /** Opaque pagination cursor: the last scanned refund document id. */
  cursor?: string;
}

/** Docs scanned per Firestore batch while filling one result page. */
const REFUND_SCAN_BATCH_SIZE = 100;
/** Hard per-request scan bound; `nextCursor` lets the caller continue past it. */
const REFUND_MAX_SCAN_PER_REQUEST = 500;

/**
 * Normalise the status filter into display statuses. `status` (singular) and
 * `statuses` (multi) are both accepted; `statuses` wins when both are given.
 * Invalid entries fail closed (400) instead of silently widening the scan.
 */
function requestedStatusSet(params: ListRefundsParams): Set<string> | null {
  const rawList: unknown[] = Array.isArray(params.statuses) && params.statuses.length > 0
    ? params.statuses
    : params.status
      ? [params.status]
      : [];
  if (rawList.length === 0) return null;
  if (rawList.length > DISPLAY_STATUSES.size) {
    throw serviceError("REFUND_LIST_INVALID_STATUS", "Invalid refund status filter.", 400);
  }
  const statuses = new Set<string>();
  for (const raw of rawList) {
    if (typeof raw !== "string") {
      throw serviceError("REFUND_LIST_INVALID_STATUS", "Invalid refund status filter.", 400);
    }
    const display = displayStatus(raw);
    // displayStatus quarantines unknown values as UNKNOWN; a filter naming an
    // unrecognized status is a caller error, not a silent empty page.
    if (safeText(raw).toUpperCase() !== "PENDING_APPROVAL" && display === "UNKNOWN") {
      throw serviceError("REFUND_LIST_INVALID_STATUS", "Invalid refund status filter.", 400);
    }
    statuses.add(display);
  }
  return statuses;
}

/** True for a machine-cut cancellation row (the settlement-sensitive class). */
function isMachineRefund(row: Record<string, any>): boolean {
  return row.ownership === "machine" || row.source === "order_cancel";
}

/** Brand admins and support are global (no branch scope); every other staff role is branch-scoped. */
function isGlobalRefundStaff(caller: StaffCaller | undefined): boolean {
  return isBrandAdminClaim(caller) || caller?.role === "support";
}

function isScopeRefusal(err: unknown): boolean {
  const message = String((err as { message?: unknown } | null)?.message ?? "");
  return message.startsWith("Forbidden") || message.startsWith("Unauthorized");
}

function safePaise(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.round(value) : null;
}

function safeText(value: unknown): string {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

/** Firestore Timestamp / Date / epoch / string -> the ISO string the console renders. */
function displayTimestamp(value: unknown): string {
  try {
    if (value instanceof Date && Number.isFinite(value.getTime())) return value.toISOString();
    if (value && typeof value === "object") {
      const candidate = value as Record<string, any>;
      if (typeof candidate.toDate === "function") {
        const date = candidate.toDate();
        if (date instanceof Date && Number.isFinite(date.getTime())) return date.toISOString();
      }
      if (typeof candidate.toMillis === "function") {
        const millis = candidate.toMillis();
        if (typeof millis === "number" && Number.isFinite(millis)) return new Date(millis).toISOString();
      }
      const seconds = candidate.seconds ?? candidate._seconds;
      if (typeof seconds === "number" && Number.isFinite(seconds)) {
        const nanos = candidate.nanoseconds ?? candidate._nanoseconds;
        const extra = typeof nanos === "number" && Number.isFinite(nanos) ? nanos / 1e6 : 0;
        return new Date(seconds * 1000 + extra).toISOString();
      }
    }
    if (typeof value === "number" && Number.isFinite(value)) {
      return new Date(value < 1e11 ? value * 1000 : value).toISOString();
    }
    if (typeof value === "string" && value.trim()) {
      const parsed = Date.parse(value);
      if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
    }
  } catch {
    // A corrupt timestamp must quarantine its own row, not abort the ledger.
  }
  return "Unknown";
}

function displayStatus(value: unknown): string {
  const status = safeText(value).toUpperCase();
  if (status === "PENDING_APPROVAL") return "PENDING";
  return DISPLAY_STATUSES.has(status) ? status : "UNKNOWN";
}

function displayCounterReturn(
  value: unknown,
  fallbackMethod?: unknown
): RefundListRow["counterReturn"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const row = value as Record<string, any>;
  // Only the two recorded methods may surface; a corrupt/legacy value is
  // omitted (the console renders nothing) rather than guessed at. The
  // top-level refund field is the same write's mirror, used as fallback.
  const returnMethod =
    row.returnMethod === "upi" || row.returnMethod === "cash"
      ? row.returnMethod
      : fallbackMethod === "upi" || fallbackMethod === "cash"
        ? fallbackMethod
        : undefined;
  // Never fabricate ₹0 for an unreadable/legacy amount: a till receipt
  // showing outstandingPaise 0 while cash is still owed hides the debt.
  // Emit only parsed amounts; omit the receipt entirely when none parse.
  const outstandingBeforePaise = safePaise(row.outstandingBeforePaise);
  const returnedPaise = safePaise(row.returnedPaise);
  const outstandingPaise = safePaise(row.outstandingPaise);
  if (
    outstandingBeforePaise === null &&
    returnedPaise === null &&
    outstandingPaise === null
  ) {
    return undefined;
  }
  return {
    ...(outstandingBeforePaise !== null ? { outstandingBeforePaise } : {}),
    ...(returnedPaise !== null ? { returnedPaise } : {}),
    ...(outstandingPaise !== null ? { outstandingPaise } : {}),
    fullyReturned: row.fullyReturned === true,
    ...(returnMethod ? { returnMethod } : {}),
  };
}

/**
 * Branch-scoped refund ledger for the staff console. The `refunds` collection
 * stays brand-only in Firestore rules: this Admin-SDK route is the ONLY way a
 * till operator can see the counter-return row they have to close.
 *
 * Scope is re-proved per row against the LINKED ORDER with the same guard money
 * writes use (`assertOrderBranchAccess`); a `branchId` in the body is a filter,
 * never a grant, so a cross-branch request simply returns nothing. No gateway
 * id is ever included — a manual counter return carries none by design.
 * Orphan rows (missing/unresolvable order) are listed only for global
 * brand/support staff, with `branchId: null`, so they can be disposed.
 */
export async function listRefundsForStaff(
  params: ListRefundsParams
): Promise<{ refunds: RefundListRow[]; nextCursor: string | null }> {
  const { caller } = params;
  if (!caller?.uid || !caller.role || !STAFF_ROLES.includes(caller.role)) {
    throw serviceError(
      "REFUND_LIST_FORBIDDEN",
      "Forbidden: staff authentication required",
      403
    );
  }

  const limit =
    typeof params.limit === "number" && Number.isSafeInteger(params.limit) && params.limit > 0
      ? Math.min(params.limit, 200)
      : 50;
  const requestedBranch = safeText(params.branchId);
  const requestedStatuses = requestedStatusSet(params);
  const cursorId = safeText(params.cursor);
  if (cursorId.length > 512) {
    throw serviceError("REFUND_LIST_INVALID_CURSOR", "Invalid refund list cursor.", 400);
  }

  // Deterministic paging on a single-field index: `createdAt desc` needs no
  // composite index (none exists for status+createdAt on `refunds`), and the
  // snapshot cursor resumes exactly after the last scanned doc even when
  // timestamps tie. Status/branch scope stays an in-memory row filter — the
  // per-row branch guard needs the linked order anyway — but the scan now
  // CONTINUES across batches/pages instead of stopping at one fixed window:
  // rows skipped by a filter no longer hide later actionable rows, because
  // the caller follows `nextCursor`. Per-request scanning stays bounded.
  let query: any = db.collection("refunds").orderBy("createdAt", "desc");
  if (cursorId) {
    const cursorSnap = await db.collection("refunds").doc(cursorId).get();
    if (!cursorSnap?.exists) {
      throw serviceError("REFUND_LIST_INVALID_CURSOR", "Invalid refund list cursor.", 400);
    }
    query = query.startAfter(cursorSnap);
  }

  const orderBranches = new Map<string, string | null>();
  const refunds: RefundListRow[] = [];
  let scanned = 0;
  let exhausted = false;
  let lastScannedId: string | null = null;

  while (refunds.length < limit && scanned < REFUND_MAX_SCAN_PER_REQUEST) {
    const batchLimit = Math.min(
      REFUND_SCAN_BATCH_SIZE,
      REFUND_MAX_SCAN_PER_REQUEST - scanned
    );
    const snapshot = await query.limit(batchLimit).get();
    const docs: any[] = snapshot.docs || [];
    if (docs.length === 0) {
      exhausted = true;
      break;
    }
    let stoppedEarly = false;
    for (const doc of docs) {
      if (refunds.length >= limit) {
        stoppedEarly = true;
        break;
      }
      scanned += 1;
      lastScannedId = safeText(doc.id) || lastScannedId;
      const raw = ((doc as any).data?.() || {}) as Record<string, any>;
      const orderId = safeText(raw.orderId);
      const status = displayStatus(raw.status);
      if (requestedStatuses && !requestedStatuses.has(status)) continue;

      // Resolve the order branch through the SAME guard refund writes use. A
      // foreign/corrupt row is skipped instead of failing the whole ledger;
      // unexpected I/O errors still propagate.
      //
      // Orphans (no orderId, missing order doc, or an order whose branch
      // cannot be resolved) are the exception: `assertOrderBranchAccess`
      // throws on an unresolvable branch BEFORE its brand/support bypass, so
      // relying on it would hide these rows from the very roles who must
      // dispose of them. Global staff (brand/support) therefore pass an
      // explicit scoped-role check here, with branchId null; branch-scoped
      // roles never see them.
      let branchId: string | null | undefined;
      const globalStaff = isGlobalRefundStaff(caller);
      try {
        if (!orderId) {
          if (!globalStaff) continue;
          branchId = null;
        } else {
          const orderSnap = await db.collection("orders").doc(orderId).get();
          const order = orderSnap?.exists ? ((orderSnap.data() || {}) as Record<string, any>) : null;
          if (!order) {
            if (!globalStaff) continue;
            branchId = null;
          } else {
            if (!orderBranches.has(orderId)) {
              orderBranches.set(orderId, await resolveOrderBranchId(order));
            }
            const resolvedBranchId = orderBranches.get(orderId);
            if (!resolvedBranchId) {
              if (!globalStaff) continue;
              branchId = null;
            } else {
              await assertOrderBranchAccess(caller, order);
              branchId = resolvedBranchId;
            }
          }
        }
      } catch (err) {
        if (isScopeRefusal(err)) continue;
        throw err;
      }
      if (requestedBranch && branchId !== requestedBranch) continue;

      const counterReturn = displayCounterReturn(raw.counterReturn, raw.returnMethod);
      refunds.push({
        id: safeText((doc as any).id) || safeText(raw.id),
        orderId,
        branchId: branchId ?? null,
        status,
        amountPaise: safePaise(raw.amountPaise),
        channel: safeText(raw.channel) || null,
        settlementMethod: safeText(raw.settlementMethod) || null,
        gatewayStatus: safeText(raw.gatewayStatus),
        reason: safeText(raw.reason) || safeText(raw.detail),
        createdAt: displayTimestamp(raw.createdAt),
        ...(counterReturn ? { counterReturn } : {}),
        // The console cannot tell a machine-cut cancellation refund (which
        // only brand/support may dispose) from a human row without this flag;
        // it used to offer Reject to branch roles and then 403.
        requiresBrandDispose: isMachineRefund(raw),
      });
    }
    if (!stoppedEarly && docs.length < batchLimit) exhausted = true;
    if (exhausted || refunds.length >= limit || scanned >= REFUND_MAX_SCAN_PER_REQUEST) break;
    query = query.startAfter(docs[docs.length - 1]);
  }

  return { refunds, nextCursor: exhausted ? null : lastScannedId };
}

export interface DisposeRefundParams {
  refundId: string;
  reason: string;
  decidedBy?: string;
  /** Authenticated staff caller — branch-scoped when present. */
  caller?: StaffCaller;
}

/**
 * Records a staff rejection of a refund request (Loop 7/120 — closes the
 * Loop 5 carryover that left the partner reject path with no server API).
 *
 * Fail-closed: the request must exist (404) and be PENDING (409 on anything
 * else — no double disposition, no rewriting COMPLETED/FAILED rows).
 * Approval never flows through here; money release is autoRefund only.
 * Writes via Admin SDK — client rules deny all direct writes to `refunds`.
 *
 * ATOMIC check-and-set: an autoRefund can complete this request between a
 * plain read and a plain update, and the blind update then rewrote a settled
 * COMPLETED row to REJECTED. The status read and the write live in ONE
 * transaction, so Firestore re-runs the callback on contention and the check
 * always judges the version being committed. Every read (refund, order,
 * store) happens before the update, as transactions require.
 */
export async function disposeRefundRequest(params: DisposeRefundParams) {
  const { refundId, reason, decidedBy, caller } = params;
  const ref = db.collection("refunds").doc(refundId);

  return await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) {
      const missing: any = serviceError(
        "REFUND_REQUEST_NOT_FOUND",
        `Cannot dispose refund request ${refundId}: not found.`,
        404
      );
      throw missing;
    }
    const data = (snap.data() || {}) as any;
    // A machine-cut cancel refund is the capture the branch will be PAID for.
    // A branch rejection leaves it undeducted (and for counter-UPI the till
    // keeps the cash), so only brand/support may dispose that class. A branch
    // operator may still add a note through the counter-return path, but never
    // a rejection here. Human-created rows keep their existing role matrix.
    if (
      caller &&
      isMachineRefund(data) &&
      !isBrandAdminClaim(caller) &&
      caller.role !== "support"
    ) {
      throw serviceError(
        "REFUND_DISPOSE_BRAND_ONLY",
        "Forbidden: only brand or support staff may dispose an automatic cancellation refund. Record a note instead.",
        403
      );
    }
    // Staff boundary: resolve the linked order and confine the decision to
    // the caller's branches. Passed the transaction so the branch resolution
    // reads the same consistent view as the decision below.
    //
    // Orphans need an explicit check BEFORE the generic guard:
    // `assertOrderBranchAccess` throws on a missing/unresolvable branch
    // before its brand/support bypass, which made orphan rows undisposable
    // by anyone. Global staff (brand/support) may dispose them; scoped
    // roles fail closed with 403.
    const orderId = typeof data.orderId === "string" && data.orderId ? data.orderId : null;
    const orderRef = orderId ? db.collection("orders").doc(orderId) : null;
    // Read the order even without a caller: the terminal disposition below
    // must clear the order markers this row's queue stamped (server-owned),
    // still before any write in this transaction.
    let orderSnap: any = orderRef ? await tx.get(orderRef) : null;
    if (caller) {
      const order = orderSnap && orderSnap.exists ? orderSnap.data()! : null;
      const resolvedBranchId = order ? await resolveOrderBranchId(order, tx) : null;
      if (!resolvedBranchId) {
        if (!isGlobalRefundStaff(caller)) {
          throw serviceError(
            "REFUND_DISPOSE_ORPHAN_FORBIDDEN",
            "Forbidden: only brand or support staff may dispose a refund whose order is missing or has no resolvable branch.",
            403
          );
        }
      } else {
        await assertOrderBranchAccess(caller, order!, tx);
      }
    }
    if (data.status !== "PENDING") {
      const conflict: any = serviceError(
        "REFUND_REQUEST_NOT_PENDING",
        `Cannot dispose refund request ${refundId}: status is ${data.status || "unknown"}, only PENDING requests can be rejected.`,
        409
      );
      throw conflict;
    }
    tx.update(ref, {
      status: "REJECTED",
      disposition: {
        decision: "rejected",
        reason,
        decidedBy: decidedBy || "staff",
        decidedAt: FieldValue.serverTimestamp(),
      },
      updatedAt: FieldValue.serverTimestamp(),
    });
    // Terminal disposition must also retire the order markers the queue
    // stamped (`payment.refundStatus = PENDING_APPROVAL`,
    // `refundObligation.status = QUEUED`): left behind, payoutService blocks
    // the branch forever on a row that is already REJECTED. Only markers that
    // reference THIS row (or carry no refundId) and still read as live are
    // rewritten to the terminal REJECTED marker payout accepts; markers owned
    // by another request are left untouched.
    //
    // Each marker heals on its OWN staleness (mirrors the heal in
    // cancelRefundObligation): a stale payment marker must never clobber a
    // live IN_FLIGHT obligation, and a stale obligation must never clobber a
    // REFUNDING payment marker — both mean money is moving for a refund, and
    // payoutService must keep blocking on the surviving marker. The old
    // combined write relabelled BOTH markers whenever either was stale, so
    // rejecting a queued row also erased the in-flight marker of the gateway
    // refund behind it and let payout proceed over money still moving.
    if (orderRef && orderSnap?.exists) {
      const order = (orderSnap.data() || {}) as Record<string, any>;
      const obligation =
        order.refundObligation && typeof order.refundObligation === "object" && !Array.isArray(order.refundObligation)
          ? order.refundObligation
          : null;
      const obligationRefundId = typeof obligation?.refundId === "string" ? obligation.refundId : "";
      const obligationStatus = String(obligation?.status || "").toUpperCase();
      const paymentStatus = String(order.payment?.refundStatus || "").toUpperCase();
      const paymentStale =
        paymentStatus === "PENDING_APPROVAL" || paymentStatus === "PENDING";
      const obligationStale =
        obligationStatus === "QUEUED" || obligationStatus === "PENDING";
      if (
        (paymentStale || obligationStale) &&
        (obligationRefundId === "" || obligationRefundId === refundId)
      ) {
        const healPatch: Record<string, any> = {};
        if (paymentStale) {
          healPatch.payment = { refundStatus: "REJECTED" };
        }
        // An empty obligation status carries no live claim, so it heals
        // alongside a stale payment marker; a non-empty live status
        // (IN_FLIGHT/SETTLED/…) is never relabelled.
        if (obligationStale || (paymentStale && obligationStatus === "")) {
          healPatch.refundObligation = {
            status: "REJECTED",
            refundId,
            reason,
            updatedAt: FieldValue.serverTimestamp(),
          };
        }
        if (Object.keys(healPatch).length > 0) {
          tx.set(orderRef, healPatch, { merge: true });
        }
      }
    }
    return { id: refundId, status: "REJECTED" as const };
  });
}
