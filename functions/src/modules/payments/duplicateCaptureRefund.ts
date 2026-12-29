import { db } from "../../core/firebase";
import { captureErrorSnapshot } from "../../core/errors";
import { config } from "../../config/env";
import { getRazorpayClient } from "./razorpayClient";
import { buildTerminalCaptureParkPayload } from "./reconciliation";

/**
 * Automatic full refund of a FOREIGN second capture on an order whose FIRST
 * capture was already compensated (gate record keyed to a different payment).
 *
 * Why this lane exists and how it differs from `lateCaptureRefund` / `autoRefund`:
 *  - The order's primary payment (`order.payment.razorpayPaymentId` and the
 *    capture gate's `captureFulfillment.paymentId`) belongs to the FIRST
 *    capture. The order's `refundLedger`, `refundedTotalPaise`,
 *    `settlementProcessedRefunds`, `refundStatus`, coupon slot and lifecycle are
 *    NEVER touched here — a foreign capture's money is separate from the order's
 *    own money truth.
 *  - Money is returned by refunding the SPECIFIC second payment id via
 *    `POST /v1/payments/{P2}/refund` (`postRefundWithIdempotency`) with header
 *    `X-Refund-Idempotency: dupcap_<paymentId>` and the FULL authoritative
 *    `payment.amount` read from Razorpay (`payments.fetch`), never a caller- or
 *    client-asserted amount. Partial refunds of a foreign duplicate charge are
 *    never issued: an extra charge is returned in full.
 *
 * Proof & idempotency contract (fail-safe — any doubt parks for a human with NO
 * refund POST, never a partial refund):
 *  1. Identity gates: `orderId` and `razorpayPaymentId` non-empty doc-safe ids,
 *     and `razorpayPaymentId` must NOT equal the order's stamped primary payment
 *     id NOR the gate claim's `paymentId`.
 *  2. Authoritative `payments.fetch` proof:
 *     - `payment.id` (when present) must equal `razorpayPaymentId`;
 *     - `payment.status === "captured"` (an `authorized` hold has NOT been
 *       captured — never refund it here; parked visibly so a later capture
 *       event or human can act);
 *     - `payment.amount` positive safe integer paise;
 *     - no prior partial refund (`amount_refunded` 0 and no active `refund_status`)
 *       and currency INR (when stated);
 *     - ownership bound to THIS internal order by server truth: the gateway
 *       order id (`payment.order_id`, also checked against caller's
 *       `razorpayOrderId` when both present) must appear on the order's own
 *       `payment.razorpayOrderId` / `paymentAttempt.razorpayOrderId` / intent
 *       record, or on a `payment_intents` document whose `orderId` equals THIS
 *       `orderId` and whose `razorpayOrderId` equals the payment's gateway order
 *       id. Loose `notes` are never ownership proof.
 *  3. Atomic per-payment Firestore claim BEFORE any refund POST, in collection
 *     `duplicate_capture_refunds/{razorpayPaymentId}` (unmatched in
 *     `firestore.rules`, so default-deny to clients; Admin SDK only):
 *     - existing `processed` / `pending` → return that state, NO second POST;
 *     - existing `claiming` with unexpired 5-minute lease → return `claiming`,
 *       NO second POST (concurrent webhook + verify + retry collapse onto one
 *       owner);
 *     - existing `manual_required` (an earlier automatic POST attempt failed,
 *       threw, or was refused by the gateway) → return `manual_required`, NO
 *       further automatic POST (a human owns that refund now; staff must never
 *       be raced by an automatic retry after they refund manually);
 *     - cross-order claim conflict (doc already bound to a DIFFERENT `orderId`)
 *       → fail closed to manual review, NO POST;
 *     - otherwise mint/refresh `state: 'claiming'` + `leaseUntilMs` inside the
 *       transaction and proceed.
 *     Even if a process crashes and its 5-minute lease expires mid-POST, the
 *     takeover re-POSTs with the SAME `dupcap_<paymentId>` idempotency key and
 *     identical body, which Razorpay replays rather than duplicating.
 *  4. Bounded automatic retry: ONE automatic POST attempt per claim lifecycle.
 *     Only gateway `status === "processed"` is reported as `refundProven: true`;
 *     `status === "pending"` is gateway-accepted and reported as `pending`
 *     (`refundProven: false`, never settled-claim copy, never coupon release).
 *     On a thrown error, non-accepted/unexpected status, or `failed` status:
 *     claim becomes `manual_required`, `unmatched_payments/ump_term_<paymentId>`
 *     is written/merged with `status: 'needs_review'`, `autoRefundState:
 *     'manual_required'`, `autoRefundAttempted` and a bounded error CODE (never
 *     raw error text that could echo credentials), and a HIGH-severity snapshot
 *     pages staff to refund manually. Money is never silently dropped.
 *  5. Audit row `ump_term_<paymentId>` on gateway acceptance is merged with
 *     resolved status (`auto_refunded` when processed, `refund_pending` when
 *     pending — never left as an open `needs_review` manual to-do), `refundId` /
 *     `autoRefundId`, and `staffAction: null` so ops never refunds it a second
 *     time on top of ours. Pre-existing parked `ump_term` rows from before this
 *     lane existed are NEVER touched by a sweep or retro-auto-refunded here.
 */

export const DUPLICATE_CAPTURE_REFUND_COLLECTION = "duplicate_capture_refunds";
export const DUPLICATE_CAPTURE_CLAIM_LEASE_MS = 5 * 60_000;
export const DUPLICATE_CAPTURE_PARK_REASON = "duplicate_capture_on_compensated_order";

export type DuplicateCaptureRefundState =
  | "processed"
  | "pending"
  | "claiming"
  | "manual_required";

export interface DuplicateCaptureRefundResult {
  state: DuplicateCaptureRefundState;
  /** Gateway refund id when known. */
  refundId: string | null;
  /** Authoritative captured amount refunded/attempted (paise). */
  amountPaise: number | null;
  /** TRUE only for THIS payment's refund with gateway status `processed`. */
  refundProven: boolean;
  /** TRUE when gateway accepted the refund (`processed` or `pending`). */
  acceptedByGateway: boolean;
  /** TRUE when a manual refund is required (parked in `unmatched_payments`). */
  manualRequired: boolean;
  /** Bounded machine code (never raw gateway error text). */
  reasonCode?: string;
  reused?: boolean;
}

export interface DuplicateCaptureRefundDeps {
  fetchPayment?: (paymentId: string) => Promise<any>;
  postRefund?: (
    paymentId: string,
    refundPayload: Record<string, any>,
    idempotencyKey: string
  ) => Promise<any>;
  nowMs?: () => number;
}

export interface AutoRefundSecondCaptureArgs {
  orderId: string;
  razorpayPaymentId: string;
  /** Gate record's `paymentId` — refused if equal to `razorpayPaymentId`. */
  gateClaimPaymentId?: string | null;
  /** Explicit primary payment id (also read from `orderData.payment`). */
  primaryPaymentId?: string | null;
  orderData?: Record<string, any> | null;
  razorpayOrderId?: string | null;
  /** Caller-observed paise — cross-check only, never the refund authority. */
  capturedAmountPaise?: number | null;
  source?: string;
}

let testDepsOverride: DuplicateCaptureRefundDeps | null = null;

/** Test seam: inject fake gateway fetch/POST so tests never touch the network. */
export function __setDuplicateCaptureRefundDepsForTests(
  deps: DuplicateCaptureRefundDeps | null
): void {
  testDepsOverride = deps;
}

/** Deterministic Razorpay X-Refund-Idempotency header for this payment's dup refund. */
export function duplicateCaptureIdempotencyKey(razorpayPaymentId: string): string {
  const clean = String(razorpayPaymentId || "").replace(/[^A-Za-z0-9_-]/g, "");
  return `dupcap_${clean}`.slice(0, 128);
}

function isSafeDocIdPart(value: string): boolean {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 300 &&
    !value.includes("/") &&
    value !== "." &&
    value !== ".."
  );
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Bounded machine error code — NEVER stores raw error messages. */
function boundedErrorCode(err: any): string {
  const status = Number(err?.statusCode ?? err?.gatewayStatus ?? err?.status);
  if (Number.isInteger(status) && status >= 100 && status <= 599) return `http_${status}`;
  const code = typeof err?.code === "string" ? err.code : "";
  if (/^[A-Za-z0-9_]{1,40}$/.test(code)) return code.toLowerCase();
  const msg = typeof err?.message === "string" ? err.message.toLowerCase() : "";
  if (msg.includes("timeout") || msg.includes("timed out")) return "timeout";
  return "refund_post_error";
}

function resolveGatewayDeps(callDeps?: DuplicateCaptureRefundDeps): {
  fetchPayment: ((paymentId: string) => Promise<any>) | null;
  postRefund:
    | ((paymentId: string, body: Record<string, any>, key: string) => Promise<any>)
    | null;
  nowMs: () => number;
} {
  const merged: DuplicateCaptureRefundDeps = {
    ...testDepsOverride,
    ...(callDeps || {}),
  };
  let fetchPayment = merged.fetchPayment || null;
  let postRefund = merged.postRefund || null;
  // Fail-closed against accidental live network calls from tests or mock mode:
  // default gateway dependencies are ONLY wired outside Vitest and outside
  // mock-gateway mode. Unit tests exercising this lane inject BOTH seams.
  const offlineContext = process.env.VITEST === "true" || config.mock.paymentGateway;
  if (offlineContext && (!merged.fetchPayment || !merged.postRefund)) {
    return { fetchPayment: null, postRefund: null, nowMs: merged.nowMs || (() => Date.now()) };
  }
  if (!fetchPayment) {
    fetchPayment = (paymentId: string) => getRazorpayClient().payments.fetch(paymentId);
  }
  if (!postRefund) {
    postRefund = async (paymentId, body, key) => {
      // Lazy import avoids a static cycle: razorpay.service.ts imports captureFulfillment.ts.
      const mod = await import("./razorpay.service");
      return mod.postRefundWithIdempotency(paymentId, body, key);
    };
  }
  return { fetchPayment, postRefund, nowMs: merged.nowMs || (() => Date.now()) };
}

/**
 * Reads the per-payment duplicate-capture refund claim, or `null` when absent
 * (or when a caller's datastore cannot serve the read — callers then fall back
 * to their pre-existing safe behaviour). Never throws.
 */
export async function readDuplicateCaptureRefundClaim(
  paymentId: string
): Promise<{ ref: any; data: Record<string, any> } | null> {
  if (!isSafeDocIdPart(paymentId)) return null;
  try {
    const ref = db.collection(DUPLICATE_CAPTURE_REFUND_COLLECTION).doc(paymentId);
    const snap = await ref.get();
    if (!snap || !snap.exists) return null;
    return { ref, data: (snap.data() || {}) as Record<string, any> };
  } catch {
    return null;
  }
}

function baseParkPayload(args: AutoRefundSecondCaptureArgs, amountPaise: number | null) {
  return buildTerminalCaptureParkPayload({
    orderId: args.orderId,
    razorpayPaymentId: args.razorpayPaymentId,
    razorpayOrderId: args.razorpayOrderId || null,
    amountPaise,
    reason: DUPLICATE_CAPTURE_PARK_REASON,
    source: args.source || "duplicate_capture_refund",
  });
}

async function mergeParkRow(
  args: AutoRefundSecondCaptureArgs,
  patch: Record<string, any>
): Promise<void> {
  await db
    .collection("unmatched_payments")
    .doc(`ump_term_${args.razorpayPaymentId}`)
    .set(patch, { merge: true });
}

/** Merges a resolved (auto_refunded / refund_pending) row so staff never re-refund. */
async function writeResolvedParkRow(
  args: AutoRefundSecondCaptureArgs,
  input: {
    state: "processed" | "pending";
    refundId: string | null;
    amountPaise: number;
    nowMs: number;
  }
): Promise<void> {
  const status = input.state === "processed" ? "auto_refunded" : "refund_pending";
  await mergeParkRow(args, {
    ...baseParkPayload(args, input.amountPaise),
    reason: DUPLICATE_CAPTURE_PARK_REASON,
    amount: input.amountPaise / 100,
    status,
    resolutionState: status,
    autoRefundState: input.state,
    autoRefundAttempted: true,
    autoRefundAccepted: true,
    refundId: input.refundId || null,
    autoRefundId: input.refundId || null,
    staffAction: null,
    gatewayRefundStatus: input.state,
    ...(input.state === "processed" ? { refundedAt: input.nowMs } : {}),
    updatedAtMs: input.nowMs,
  });
}

/** Writes/merges the manual review park + HIGH staff alert (never drops money). */
async function parkManualFallback(
  args: AutoRefundSecondCaptureArgs,
  input: {
    amountPaise: number | null;
    attempted: boolean;
    code: string;
    nowMs: number;
    refundId?: string | null;
    detail: string;
  }
): Promise<void> {
  const patch: Record<string, any> = {
    ...baseParkPayload(args, input.amountPaise),
    reason: DUPLICATE_CAPTURE_PARK_REASON,
    status: "needs_review",
    autoRefundState: "manual_required",
    autoRefundAttempted: input.attempted,
    autoRefundErrorCode: input.code,
    staffAction: "refund_second_capture",
    detail: input.detail,
    updatedAtMs: input.nowMs,
  };
  if (typeof input.amountPaise === "number" && Number.isFinite(input.amountPaise)) {
    patch.amount = input.amountPaise / 100;
  }
  if (input.refundId) {
    patch.refundId = input.refundId;
    patch.autoRefundId = input.refundId;
  }
  try {
    await mergeParkRow(args, patch);
  } catch (err: any) {
    console.warn(
      `[DuplicateCaptureRefund] manual park write failed for ${args.razorpayPaymentId}:`,
      err?.message || err
    );
  }
  await captureErrorSnapshot({
    source: "payments",
    severity: "high",
    message:
      `Second capture ${args.razorpayPaymentId} on compensated order ${args.orderId} — ` +
      `automatic refund ${input.attempted ? "attempted and failed" : "not executed"} (${input.code}); ` +
      `manual refund required`,
    orderId: args.orderId,
    razorpayPaymentId: args.razorpayPaymentId,
  }).catch(() => undefined);
}

function primaryPaymentIdOf(args: AutoRefundSecondCaptureArgs): string | null {
  const order = args.orderData || {};
  return (
    nonEmptyString((order as any)?.payment?.razorpayPaymentId) ||
    nonEmptyString((order as any)?.["payment.razorpayPaymentId"]) ||
    nonEmptyString(args.primaryPaymentId)
  );
}

/** Server-truth ownership check binding `gatewayOrderId` to this internal order. */
async function gatewayOrderBoundToOrder(
  orderId: string,
  gatewayOrderId: string,
  orderData: Record<string, any>
): Promise<boolean> {
  const recorded =
    nonEmptyString(orderData?.payment?.razorpayOrderId) ||
    nonEmptyString(orderData?.["payment.razorpayOrderId"]);
  if (recorded && recorded === gatewayOrderId) return true;
  const attemptOrder = nonEmptyString(orderData?.paymentAttempt?.razorpayOrderId);
  if (attemptOrder && attemptOrder === gatewayOrderId) return true;

  // Coupon-intent document named on the order.
  const couponIntentId = nonEmptyString(orderData?.couponIntentId);
  if (couponIntentId && isSafeDocIdPart(couponIntentId)) {
    try {
      const snap = await db.collection("payment_intents").doc(couponIntentId).get();
      const data = snap?.exists ? snap.data() : null;
      if (
        data &&
        data.orderId === orderId &&
        data.razorpayOrderId === gatewayOrderId
      ) {
        return true;
      }
    } catch {
      // Fall through to the orderId query below.
    }
  }

  // All payment_intents minted for this internal order (covers a re-minted
  // gateway order after the first attempt failed/was compensated). Re-checked in
  // memory on BOTH fields so an unfiltered/loose adapter can never widen scope.
  try {
    const collection = db.collection("payment_intents");
    if (typeof (collection as any).where !== "function") return false;
    let query: any = collection.where("orderId", "==", orderId);
    if (typeof query.limit === "function") query = query.limit(50);
    const snap = await query.get();
    const docs = Array.isArray(snap?.docs) ? snap.docs : [];
    return docs.some((doc: any) => {
      const data = (typeof doc?.data === "function" ? doc.data() : doc) || {};
      return data.orderId === orderId && data.razorpayOrderId === gatewayOrderId;
    });
  } catch {
    return false;
  }
}

type ClaimTxDecision =
  | { kind: "proceed"; attempts: number }
  | { kind: "return"; result: DuplicateCaptureRefundResult }
  | { kind: "conflict" };

function resultFromClaimDoc(data: Record<string, any>): DuplicateCaptureRefundResult | null {
  const state = data.state as string;
  const refundId = typeof data.refundId === "string" && data.refundId ? data.refundId : null;
  const amountPaise =
    typeof data.amountPaise === "number" && Number.isFinite(data.amountPaise)
      ? data.amountPaise
      : null;
  if (state === "processed") {
    return {
      state: "processed",
      refundId,
      amountPaise,
      refundProven: true,
      acceptedByGateway: true,
      manualRequired: false,
      reused: true,
    };
  }
  if (state === "pending") {
    return {
      state: "pending",
      refundId,
      amountPaise,
      refundProven: false,
      acceptedByGateway: true,
      manualRequired: false,
      reused: true,
    };
  }
  if (state === "manual_required") {
    return {
      state: "manual_required",
      refundId,
      amountPaise,
      refundProven: false,
      acceptedByGateway: false,
      manualRequired: true,
      reasonCode:
        typeof data.lastErrorCode === "string" && data.lastErrorCode
          ? data.lastErrorCode
          : "manual_required",
      reused: true,
    };
  }
  return null;
}

/**
 * Claims the right to make the ONE automatic refund POST for this payment, or
 * returns the already-settled/in-flight outcome without POSTing. Atomic via a
 * Firestore transaction so concurrent webhook + verify + sweep callers collapse
 * onto a single owner.
 */
async function acquireClaim(args: {
  orderId: string;
  razorpayPaymentId: string;
  amountPaise: number;
  nowMs: number;
}): Promise<ClaimTxDecision> {
  if (!db || typeof (db as any).runTransaction !== "function") {
    return { kind: "conflict" };
  }
  const claimRef = db
    .collection(DUPLICATE_CAPTURE_REFUND_COLLECTION)
    .doc(args.razorpayPaymentId);

  return (await (db as any).runTransaction(async (tx: any) => {
    const snap = await tx.get(claimRef);
    const existing = snap && snap.exists ? (snap.data() || {}) : null;
    if (existing) {
      if (
        existing.orderId &&
        existing.orderId !== args.orderId
      ) {
        return { kind: "conflict" } as const;
      }
      const settledOrManual = resultFromClaimDoc(existing);
      if (settledOrManual) {
        return { kind: "return", result: settledOrManual } as const;
      }
      if (
        existing.state === "claiming" &&
        Number(existing.leaseUntilMs) > args.nowMs
      ) {
        return {
          kind: "return",
          result: {
            state: "claiming",
            refundId:
              typeof existing.refundId === "string" && existing.refundId
                ? existing.refundId
                : null,
            amountPaise:
              typeof existing.amountPaise === "number"
                ? existing.amountPaise
                : args.amountPaise,
            refundProven: false,
            acceptedByGateway: false,
            manualRequired: false,
            reasonCode: "claim_in_progress",
          },
        } as const;
      }
    }
    const priorAttempts = Math.max(0, Math.floor(Number(existing?.attempts) || 0));
    tx.set(
      claimRef,
      {
        orderId: args.orderId,
        razorpayPaymentId: args.razorpayPaymentId,
        amountPaise: args.amountPaise,
        state: "claiming",
        refundId: typeof existing?.refundId === "string" ? existing.refundId : null,
        attempts: priorAttempts + 1,
        leaseUntilMs: args.nowMs + DUPLICATE_CAPTURE_CLAIM_LEASE_MS,
        lastErrorCode: null,
        createdAtMs:
          typeof existing?.createdAtMs === "number" ? existing.createdAtMs : args.nowMs,
        updatedAtMs: args.nowMs,
      },
      { merge: true }
    );
    return { kind: "proceed", attempts: priorAttempts + 1 } as const;
  })) as ClaimTxDecision;
}

/**
 * Records gateway acceptance on the claim WITHOUT ever downgrading an already
 * `processed` claim (e.g. `refund.processed` webhook beat our POST response).
 * Returns the effective state so the caller's park row and result agree.
 */
async function recordAcceptedOnClaim(args: {
  razorpayPaymentId: string;
  gatewayStatus: "processed" | "pending";
  refundId: string | null;
  amountPaise: number;
  nowMs: number;
}): Promise<"processed" | "pending"> {
  const claimRef = db
    .collection(DUPLICATE_CAPTURE_REFUND_COLLECTION)
    .doc(args.razorpayPaymentId);
  const patchFor = (state: "processed" | "pending", existingRefundId?: string | null) => ({
    state,
    refundId: existingRefundId || args.refundId || null,
    amountPaise: args.amountPaise,
    leaseUntilMs: null,
    updatedAtMs: args.nowMs,
  });
  try {
    if (typeof (db as any).runTransaction === "function") {
      return await (db as any).runTransaction(async (tx: any) => {
        const snap = await tx.get(claimRef);
        const cur = snap && snap.exists ? snap.data() : null;
        const effective: "processed" | "pending" =
          cur?.state === "processed" || args.gatewayStatus === "processed"
            ? "processed"
            : "pending";
        tx.set(claimRef, patchFor(effective, cur?.refundId), { merge: true });
        return effective;
      });
    }
  } catch (err: any) {
    console.warn(
      `[DuplicateCaptureRefund] claim tx update failed for ${args.razorpayPaymentId}:`,
      err?.message || err
    );
  }
  try {
    const snap = await claimRef.get();
    const cur = snap?.exists ? snap.data() : null;
    const effective: "processed" | "pending" =
      cur?.state === "processed" || args.gatewayStatus === "processed"
        ? "processed"
        : "pending";
    await claimRef.set(patchFor(effective, cur?.refundId), { merge: true });
    return effective;
  } catch {
    // Non-fatal for claim bookkeeping: `ump_term` still carries the gateway
    // refund id and resolved status, and the idempotency key protects replay.
    return args.gatewayStatus;
  }
}

/**
 * Marks the claim `manual_required` after a failed/thrown attempt — UNLESS a
 * concurrent gateway callback already proved money moved (`processed` or
 * `pending` with a refundId). Never turns accepted money back into an open
 * manual refund that staff could pay twice.
 */
async function recordFailedOnClaim(
  razorpayPaymentId: string,
  code: string,
  nowMs: number
): Promise<boolean> {
  const claimRef = db
    .collection(DUPLICATE_CAPTURE_REFUND_COLLECTION)
    .doc(razorpayPaymentId);
  const apply = async (tx?: any): Promise<boolean> => {
    const snap = tx ? await tx.get(claimRef) : await claimRef.get();
    const cur = snap && snap.exists ? snap.data() : null;
    if (cur && (cur.state === "processed" || cur.state === "pending")) {
      return false;
    }
    const write = {
      state: "manual_required",
      lastErrorCode: code,
      leaseUntilMs: null,
      updatedAtMs: nowMs,
    };
    if (tx) tx.set(claimRef, write, { merge: true });
    else await claimRef.set(write, { merge: true });
    return true;
  };
  try {
    if (typeof (db as any).runTransaction === "function") {
      return await (db as any).runTransaction((tx: any) => apply(tx));
    }
  } catch {
    // Fall through to non-transactional guarded write.
  }
  try {
    return await apply();
  } catch {
    // Even if claim bookkeeping failed, `parkManualFallback` below records
    // the owed money in `unmatched_payments` and pages staff.
    return true;
  }
}

/**
 * Refunds a FOREIGN second capture in FULL to its own payment id, once, and
 * parks/updates `unmatched_payments/ump_term_<paymentId>` to match. Never writes
 * the order's status, primary payment binding, refund ledger, or coupon slot.
 */
export async function autoRefundSecondCapture(
  rawArgs: AutoRefundSecondCaptureArgs,
  callDeps?: DuplicateCaptureRefundDeps
): Promise<DuplicateCaptureRefundResult> {
  const orderId = nonEmptyString(rawArgs.orderId) || "";
  const paymentId = nonEmptyString(rawArgs.razorpayPaymentId) || "";
  const args: AutoRefundSecondCaptureArgs = {
    ...rawArgs,
    orderId,
    razorpayPaymentId: paymentId,
  };
  const deps = resolveGatewayDeps(callDeps);
  const now = () => deps.nowMs();

  const manualReturn = (
    code: string,
    extra?: Partial<DuplicateCaptureRefundResult>
  ): DuplicateCaptureRefundResult => ({
    state: "manual_required",
    refundId: extra?.refundId ?? null,
    amountPaise: extra?.amountPaise ?? null,
    refundProven: false,
    acceptedByGateway: false,
    manualRequired: true,
    reasonCode: code,
    ...(extra?.reused !== undefined ? { reused: extra.reused } : {}),
  });

  if (!isSafeDocIdPart(orderId) || !isSafeDocIdPart(paymentId)) {
    return manualReturn("invalid_id");
  }

  const primaryId = primaryPaymentIdOf(args);
  const gatePaymentId = nonEmptyString(args.gateClaimPaymentId);
  if ((primaryId && paymentId === primaryId) || (gatePaymentId && paymentId === gatePaymentId)) {
    // The order's OWN capture must never go through the foreign-capture lane.
    // Nothing is written here: its own gate/compensation lane owns it.
    return manualReturn("primary_payment_refused");
  }

  const orderData = args.orderData || {};

  // Fail-closed when gateway proof cannot be obtained (tests without seams or
  // mock mode): still park the foreign capture visibly for a human, no POST.
  if (!deps.fetchPayment || !deps.postRefund) {
    await parkManualFallback(args, {
      amountPaise:
        typeof args.capturedAmountPaise === "number" &&
        Number.isSafeInteger(args.capturedAmountPaise) &&
        args.capturedAmountPaise > 0
          ? args.capturedAmountPaise
          : null,
      attempted: false,
      code: "gateway_proof_unavailable",
      nowMs: now(),
      detail:
        "Foreign second capture parked — live gateway proof unavailable in this context; manual refund required",
    });
    return manualReturn("gateway_proof_unavailable", {
      amountPaise:
        typeof args.capturedAmountPaise === "number" &&
        Number.isSafeInteger(args.capturedAmountPaise)
          ? args.capturedAmountPaise
          : null,
    });
  }

  // 1. Authoritative fetch + payment-level proof BEFORE claiming/POSTing.
  let payment: any;
  try {
    payment = await deps.fetchPayment(paymentId);
  } catch {
    await parkManualFallback(args, {
      amountPaise: null,
      attempted: false,
      code: "payment_fetch_failed",
      nowMs: now(),
      detail:
        "Foreign second capture — Razorpay payment lookup failed; manual review and refund required",
    });
    return manualReturn("payment_fetch_failed");
  }

  if (!payment || typeof payment !== "object") {
    await parkManualFallback(args, {
      amountPaise: null,
      attempted: false,
      code: "payment_fetch_invalid",
      nowMs: now(),
      detail: "Foreign second capture — Razorpay payment record unreadable; manual refund required",
    });
    return manualReturn("payment_fetch_invalid");
  }

  const fetchedId = nonEmptyString(payment.id);
  if (fetchedId && fetchedId !== paymentId) {
    await parkManualFallback(args, {
      amountPaise: null,
      attempted: false,
      code: "payment_id_mismatch",
      nowMs: now(),
      detail: "Foreign capture lookup returned a different payment id — manual review required",
    });
    return manualReturn("payment_id_mismatch");
  }

  const paymentStatus = String(payment.status || "").trim().toLowerCase();
  const amount = payment.amount;
  const amountPaise =
    typeof amount === "number" && Number.isSafeInteger(amount) && amount > 0 ? amount : null;
  const priorRefundedRaw = Number(payment.amount_refunded ?? 0);
  const refundStatusText = String(payment.refund_status ?? "").trim().toLowerCase();
  const alreadyPartiallyRefunded =
    (Number.isFinite(priorRefundedRaw) && priorRefundedRaw > 0) ||
    (refundStatusText !== "" && refundStatusText !== "null" && refundStatusText !== "none");
  const currency = nonEmptyString(payment.currency)?.toUpperCase() || "INR";

  const parkIneligible = async (code: string, detail: string) => {
    await parkManualFallback(args, {
      amountPaise,
      attempted: false,
      code,
      nowMs: now(),
      detail,
    });
    return manualReturn(code, { amountPaise });
  };

  if (paymentStatus !== "captured") {
    return parkIneligible(
      `payment_${paymentStatus || "status_unknown"}`,
      `Foreign second capture has gateway status '${paymentStatus || "unknown"}' (not captured) — parked for review; no automatic refund posted`
    );
  }
  if (currency !== "INR") {
    return parkIneligible("non_inr_payment", "Foreign capture currency is not INR — manual review required");
  }
  if (amountPaise === null) {
    return parkIneligible(
      "invalid_payment_amount",
      "Foreign capture amount is not a positive integer in paise — manual review required"
    );
  }
  if (alreadyPartiallyRefunded) {
    return parkIneligible(
      "already_partially_refunded",
      "Foreign capture already carries a partial refund — manual review of remainder required (never full-amount double refund)"
    );
  }

  // 2. Gateway-order ownership binding to THIS internal order.
  const callerGatewayOrderId = nonEmptyString(args.razorpayOrderId);
  const paymentGatewayOrderId = nonEmptyString(payment.order_id);
  if (
    paymentGatewayOrderId &&
    callerGatewayOrderId &&
    paymentGatewayOrderId !== callerGatewayOrderId
  ) {
    return parkIneligible(
      "gateway_order_mismatch",
      "Fetched payment's gateway order id does not match the capture event's gateway order id — manual review required"
    );
  }
  const gatewayOrderId = paymentGatewayOrderId || callerGatewayOrderId;
  if (!gatewayOrderId) {
    return parkIneligible(
      "ownership_unproven",
      "Foreign capture carries no gateway order id binding to this order — manual review required"
    );
  }
  if (!(await gatewayOrderBoundToOrder(orderId, gatewayOrderId, orderData))) {
    return parkIneligible(
      "ownership_unproven",
      `Gateway order ${gatewayOrderId} is not bound to order ${orderId} in server records — manual review required`
    );
  }

  // 3. Atomic per-payment claim BEFORE any external refund POST.
  let decision: ClaimTxDecision;
  try {
    decision = await acquireClaim({
      orderId,
      razorpayPaymentId: paymentId,
      amountPaise,
      nowMs: now(),
    });
  } catch {
    await parkManualFallback(args, {
      amountPaise,
      attempted: false,
      code: "claim_transaction_failed",
      nowMs: now(),
      detail: "Could not persist atomic duplicate-refund claim — manual review required",
    });
    return manualReturn("claim_transaction_failed", { amountPaise });
  }

  if (decision.kind === "conflict") {
    return parkIneligible(
      "claim_conflict",
      "Duplicate-capture refund claim is bound to a different order — manual reconciliation required"
    );
  }
  if (decision.kind === "return") {
    const r = decision.result;
    if (r.state === "processed" || r.state === "pending") {
      // Self-heal the staff queue row if an earlier crash left it `needs_review`
      // after the claim already recorded gateway acceptance.
      try {
        await writeResolvedParkRow(args, {
          state: r.state,
          refundId: r.refundId,
          amountPaise: r.amountPaise ?? amountPaise,
          nowMs: now(),
        });
      } catch {
        // Best-effort bookkeeping; claim doc already prevents a second POST.
      }
    }
    return r;
  }

  // 4. ONE external refund POST for the full authoritative captured amount,
  //    with deterministic X-Refund-Idempotency `dupcap_<paymentId>`.
  const body = {
    amount: amountPaise,
    speed: "normal",
    notes: {
      orderId,
      reason: "Duplicate charge refunded automatically (foreign second capture)",
    },
  };
  const idempotencyKey = duplicateCaptureIdempotencyKey(paymentId);

  let refundResult: any;
  try {
    refundResult = await deps.postRefund(paymentId, body, idempotencyKey);
  } catch (err: any) {
    const code = boundedErrorCode(err);
    const ts = now();
    const stillOwed = await recordFailedOnClaim(paymentId, code, ts);
    if (!stillOwed) {
      // A concurrent callback already proved gateway acceptance — report that.
      const current = await readDuplicateCaptureRefundClaim(paymentId);
      if (current?.data.state === "processed" || current?.data.state === "pending") {
        const acceptedState = current.data.state;
        const rid = current.data.refundId || null;
        await writeResolvedParkRow(args, {
          state: acceptedState,
          refundId: rid,
          amountPaise,
          nowMs: ts,
        }).catch(() => undefined);
        return {
          state: acceptedState,
          refundId: rid,
          amountPaise,
          refundProven: acceptedState === "processed",
          acceptedByGateway: true,
          manualRequired: false,
        };
      }
    }
    await parkManualFallback(args, {
      amountPaise,
      attempted: true,
      code,
      nowMs: ts,
      detail: `Automatic refund of second capture failed (${code}) — manual refund of this payment required`,
    });
    return manualReturn(code, { amountPaise });
  }

  const gatewayStatus = String(refundResult?.status || "").trim().toLowerCase();
  const refundId = nonEmptyString(refundResult?.id);

  if (gatewayStatus === "processed" || gatewayStatus === "pending") {
    const ts = now();
    const effectiveState = await recordAcceptedOnClaim({
      razorpayPaymentId: paymentId,
      gatewayStatus,
      refundId,
      amountPaise,
      nowMs: ts,
    });
    const claimAfter = await readDuplicateCaptureRefundClaim(paymentId);
    const finalRefundId =
      refundId ||
      (typeof claimAfter?.data?.refundId === "string" ? claimAfter.data.refundId : null) ||
      null;
    try {
      await writeResolvedParkRow(args, {
        state: effectiveState,
        refundId: finalRefundId,
        amountPaise,
        nowMs: ts,
      });
    } catch (err: any) {
      console.warn(
        `[DuplicateCaptureRefund] resolved park update failed for ${paymentId}:`,
        err?.message || err
      );
    }
    await captureErrorSnapshot({
      source: "payments",
      severity: "medium",
      message:
        effectiveState === "processed"
          ? `Second capture ${paymentId} on compensated order ${orderId} automatically refunded in full (refund ${finalRefundId || "id-pending"})`
          : `Second capture ${paymentId} on compensated order ${orderId} — refund ${finalRefundId || "id-pending"} accepted as PENDING at the gateway`,
      orderId,
      razorpayPaymentId: paymentId,
    }).catch(() => undefined);
    return {
      state: effectiveState,
      refundId: finalRefundId,
      amountPaise,
      refundProven: effectiveState === "processed",
      acceptedByGateway: true,
      manualRequired: false,
      reused: false,
    };
  }

  // Gateway returned `failed` or an unrecognised non-accepted status.
  const code = gatewayStatus ? `refund_status_${gatewayStatus}` : "refund_status_missing";
  const ts = now();
  await recordFailedOnClaim(paymentId, code, ts);
  await parkManualFallback(args, {
    amountPaise,
    attempted: true,
    code,
    nowMs: ts,
    refundId,
    detail: `Gateway did not accept duplicate-capture refund (${code}) — manual refund of this payment required`,
  });
  return manualReturn(code, { amountPaise, refundId });
}
