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
    outstandingBeforePaise: number;
    returnedPaise: number;
    outstandingPaise: number;
    fullyReturned: boolean;
  };
}

export interface ListRefundsParams {
  caller?: StaffCaller;
  branchId?: string;
  status?: string;
  limit?: number;
}

/** True for a machine-cut cancellation row (the settlement-sensitive class). */
function isMachineRefund(row: Record<string, any>): boolean {
  return row.ownership === "machine" || row.source === "order_cancel";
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

function displayCounterReturn(value: unknown): RefundListRow["counterReturn"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const row = value as Record<string, any>;
  return {
    outstandingBeforePaise: safePaise(row.outstandingBeforePaise) ?? 0,
    returnedPaise: safePaise(row.returnedPaise) ?? 0,
    outstandingPaise: safePaise(row.outstandingPaise) ?? 0,
    fullyReturned: row.fullyReturned === true,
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
 */
export async function listRefundsForStaff(
  params: ListRefundsParams
): Promise<{ refunds: RefundListRow[] }> {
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
  // One bounded scan, no composite index; the row filters run in memory and
  // the result is capped so a busy brand cannot stream an unbounded ledger.
  const scanLimit = Math.min(500, Math.max(100, limit * 10));
  const requestedBranch = safeText(params.branchId);
  const requestedStatus = safeText(params.status).toUpperCase();

  const snapshot = await db.collection("refunds").limit(scanLimit).get();
  const orderBranches = new Map<string, string | null>();
  const refunds: RefundListRow[] = [];

  for (const doc of snapshot.docs || []) {
    if (refunds.length >= limit) break;
    const raw = ((doc as any).data?.() || {}) as Record<string, any>;
    const orderId = safeText(raw.orderId);
    if (!orderId) continue;
    const status = displayStatus(raw.status);
    if (requestedStatus && status !== requestedStatus) continue;

    // Resolve the order branch through the SAME guard refund writes use. A
    // foreign/corrupt row is skipped instead of failing the whole ledger;
    // unexpected I/O errors still propagate.
    let branchId: string | null | undefined;
    try {
      const orderSnap = await db.collection("orders").doc(orderId).get();
      const order = orderSnap?.exists ? ((orderSnap.data() || {}) as Record<string, any>) : null;
      if (!order) continue;
      await assertOrderBranchAccess(caller, order);
      if (!orderBranches.has(orderId)) {
        orderBranches.set(orderId, await resolveOrderBranchId(order));
      }
      branchId = orderBranches.get(orderId);
    } catch (err) {
      if (isScopeRefusal(err)) continue;
      throw err;
    }
    if (requestedBranch && branchId !== requestedBranch) continue;

    const counterReturn = displayCounterReturn(raw.counterReturn);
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
    });
  }

  return { refunds };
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
    // the caller's branches. Docs without a resolvable order fail closed for
    // scoped roles (brand admins and support pass). Passed the transaction so
    // the branch resolution reads the same consistent view as the decision below.
    if (caller) {
      const orderId = typeof data.orderId === "string" ? data.orderId : null;
      const orderSnap = orderId ? await tx.get(db.collection("orders").doc(orderId)) : null;
      await assertOrderBranchAccess(
        caller,
        orderSnap && orderSnap.exists ? orderSnap.data()! : {},
        tx
      );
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
    return { id: refundId, status: "REJECTED" as const };
  });
}
